"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.rebuildIndex = rebuildIndex;
exports.ensureIndex = ensureIndex;
exports.searchSnippets = searchSnippets;
const vscode = __importStar(require("vscode"));
const path = __importStar(require("node:path"));
const ollamaClient_1 = require("./ollamaClient");
const INDEX_VERSION = 1;
function cfg(k, def) {
    return vscode.workspace.getConfiguration('argon').get(k) ?? def;
}
function workspaceRoot() {
    const folders = vscode.workspace.workspaceFolders;
    return folders && folders.length ? folders[0] : undefined;
}
function rel(p) {
    const root = workspaceRoot()?.uri.fsPath ?? '';
    return path.relative(root, p.fsPath).replace(/\\/g, '/');
}
async function rebuildIndex(ctx, progress) {
    const root = workspaceRoot();
    if (!root) {
        vscode.window.showWarningMessage('Argon: No workspace folder is open to index.');
        return;
    }
    const exclude = cfg('excludeGlobs', []);
    const maxFiles = cfg('indexMaxFiles', 2500);
    const chunkChars = cfg('indexChunkChars', 2000);
    const embeddingModel = cfg('embeddingModel', 'nomic-embed-text');
    const endpoint = cfg('endpoint', 'http://localhost:11434');
    const files = await vscode.workspace.findFiles('**/*', `{${exclude.join(',')}}`, maxFiles);
    const chunks = [];
    let processed = 0;
    for (const f of files) {
        try {
            const buf = await vscode.workspace.fs.readFile(f);
            const txt = Buffer.from(buf).toString('utf8');
            if (!txt.trim())
                continue;
            if (txt.length > 500_000)
                continue;
            let start = 0;
            while (start < txt.length) {
                const endTarget = Math.min(start + chunkChars, txt.length);
                let end = endTarget;
                const slice = txt.slice(start, end);
                const lastNL = slice.lastIndexOf('\n');
                if (lastNL > 300 && start + lastNL + 1 < txt.length) {
                    end = start + lastNL + 1;
                }
                const chunkText = txt.slice(start, end);
                const before = txt.slice(0, start);
                const startLine = before.split('\n').length;
                const endLine = startLine + chunkText.split('\n').length - 1;
                chunks.push({ file: rel(f), start, end, text: chunkText, lines: [startLine, endLine] });
                start = end;
            }
            processed++;
            progress?.report({ message: `Reading files (${processed}/${files.length})` });
        }
        catch { /* skip file errors */ }
    }
    const df = {};
    const tokenizer = (s) => s.toLowerCase().replace(/[^\w]+/g, ' ').split(/\s+/).filter(Boolean);
    for (const c of chunks) {
        const seen = new Set();
        for (const t of tokenizer(c.text))
            seen.add(t);
        for (const t of seen)
            df[t] = (df[t] ?? 0) + 1;
    }
    const idf = {};
    const N = chunks.length || 1;
    for (const [t, n] of Object.entries(df))
        idf[t] = Math.log((N + 1) / (n + 1)) + 1;
    const batchSize = 32;
    for (let i = 0; i < chunks.length; i += batchSize) {
        const batch = chunks.slice(i, i + batchSize);
        try {
            const vecs = await (0, ollamaClient_1.embedBatch)(endpoint, { model: embeddingModel, input: batch.map(b => b.text) });
            if (Array.isArray(vecs) && vecs.length === batch.length) {
                for (let j = 0; j < batch.length; j++)
                    batch[j].vec = vecs[j];
            }
        }
        catch { /* embeddings optional */ }
        progress?.report({ message: `Embedding chunks (${Math.min(i + batch.length, chunks.length)}/${chunks.length})` });
    }
    const index = {
        version: INDEX_VERSION,
        createdAt: Date.now(),
        workspaceFolder: root.uri.fsPath,
        chunks,
        idf
    };
    await saveIndex(ctx, index);
    vscode.window.setStatusBarMessage(`Argon: Indexed ${chunks.length} chunks from ${processed} files.`, 4000);
}
async function saveIndex(ctx, idx) {
    const uri = vscode.Uri.joinPath(ctx.globalStorageUri, 'argon-index.json');
    await vscode.workspace.fs.createDirectory(ctx.globalStorageUri);
    await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(idx)));
}
async function readIndex(ctx) {
    try {
        const uri = vscode.Uri.joinPath(ctx.globalStorageUri, 'argon-index.json');
        const buf = await vscode.workspace.fs.readFile(uri);
        const obj = JSON.parse(Buffer.from(buf).toString('utf8'));
        if (obj?.version === INDEX_VERSION)
            return obj;
    }
    catch { }
    return null;
}
async function ensureIndex(ctx) {
    const idx = await readIndex(ctx);
    if (idx)
        return idx;
    await rebuildIndex(ctx);
    return await readIndex(ctx);
}
async function searchSnippets(ctx, query, k = 8) {
    const idx = await ensureIndex(ctx);
    if (!idx)
        return [];
    const chunks = idx.chunks;
    const toks = query.toLowerCase().replace(/[^\w]+/g, ' ').split(/\s+/).filter(Boolean);
    const idf = idx.idf ?? {};
    const tfScore = (text) => {
        const bag = {};
        for (const t of text.toLowerCase().replace(/[^\w]+/g, ' ').split(/\s+/).filter(Boolean))
            bag[t] = (bag[t] ?? 0) + 1;
        let s = 0;
        for (const t of toks)
            s += (bag[t] ?? 0) * (idf[t] ?? 1);
        return s;
    };
    const scored = chunks.map(c => {
        const tf = tfScore(c.text);
        return { c, score: tf + (c.file.endsWith('.md') ? 0.1 : 0) };
    });
    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, k).map(({ c, score }) => ({ file: c.file, lines: c.lines, text: c.text, score }));
    const unique = [];
    const seen = new Set();
    for (const s of top) {
        const key = `${s.file}:${s.lines[0]}-${s.lines[1]}`;
        if (!seen.has(key)) {
            seen.add(key);
            unique.push(s);
        }
    }
    return unique;
}
//# sourceMappingURL=indexer.js.map