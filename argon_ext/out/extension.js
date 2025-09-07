"use strict";
// src/extension.ts
// Argon VS Code Extension (fast inline + vertical chat)
//
// Inline completion: strictly single-line with very low latency.
// Chat UI: vertical (single scrollbar), fenced-code bubbles with no prose leak.
// - On seeing ``` the code bubble STARTS; optional language header is used.
// - On the next ``` the code bubble ENDS; text outside is formatted markdown.
//
// NOTE: this file contains NO raw triple-fence literals inside the HTML template.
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
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
const node_child_process_1 = require("node:child_process");
const node_util_1 = require("node:util");
const http = __importStar(require("http"));
const https = __importStar(require("https"));
const url_1 = require("url");
const path = __importStar(require("node:path"));
const os = __importStar(require("node:os"));
const pExecFile = (0, node_util_1.promisify)(node_child_process_1.execFile);
// ------------------------------- Logging ---------------------------------------
const out = vscode.window.createOutputChannel('Argon');
const info = (m) => out.appendLine(`[INFO] ${m}`);
// Keep-alive agents (reduce latency)
const HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 8 });
const HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 8 });
// -------------------------------- Config --------------------------------------
const CFG = {
    endpoint: () => vscode.workspace.getConfiguration('argon').get('endpoint') ??
        'http://localhost:11434',
    configuredModel: () => vscode.workspace.getConfiguration('argon').get('model') ?? '',
    temperature: () => vscode.workspace.getConfiguration('argon').get('temperature') ??
        0.15,
    topK: () => vscode.workspace.getConfiguration('argon').get('topK') ?? 40,
    topP: () => vscode.workspace.getConfiguration('argon').get('topP') ?? 0.9,
    numPredict: () => vscode.workspace.getConfiguration('argon').get('numPredict') ?? 96,
    debounceMs: () => vscode.workspace.getConfiguration('argon').get('debounceMs') ??
        60, // snappier autos
    contextLines: () => vscode.workspace.getConfiguration('argon').get('contextLines') ??
        120, // smaller prefix
    contextBudget: () => vscode.workspace.getConfiguration('argon').get('contextBudget') ??
        4000, // faster request payload
    // lightweight repo search (for context in chat)
    indexMaxFiles: () => vscode.workspace.getConfiguration('argon').get('indexMaxFiles') ??
        2500,
    indexChunkChars: () => vscode.workspace
        .getConfiguration('argon')
        .get('indexChunkChars') ?? 2000,
    excludeGlobs: () => vscode.workspace
        .getConfiguration('argon')
        .get('excludeGlobs') ?? [
        '**/node_modules/**',
        '**/.git/**',
        '**/dist/**',
        '**/build/**',
        '**/*.min.*',
        '**/*.lock',
        '**/*.svg',
        '**/*.png',
        '**/*.jpg',
        '**/*.jpeg',
        '**/*.gif',
        '**/*.pdf'
    ],
    // ---------- Inline speed/shape controls ----------
    inlineMode: () => 'line', // force single-line for speed & determinism
    inlineMinChars: () => vscode.workspace.getConfiguration('argon').get('inlineMinChars') ??
        2,
    inlineFastNumPredict: () => vscode.workspace
        .getConfiguration('argon')
        .get('inlineFastNumPredict') ?? 32,
    inlineManualNumPredict: () => vscode.workspace
        .getConfiguration('argon')
        .get('inlineManualNumPredict') ?? 64,
    inlineTimeoutMs: () => vscode.workspace
        .getConfiguration('argon')
        .get('inlineTimeoutMs') ?? 2400,
    inlineMaxLines: () => vscode.workspace
        .getConfiguration('argon')
        .get('inlineMaxLines') ?? 6,
    inlineCtxCandidates: () => (vscode.workspace
        .getConfiguration('argon')
        .get('inlineCtxCandidates') ?? [4096, 2048])
};
// -------- Context + memory (chat) --------
const CTX_CANDIDATES = [128000, 65536, 32768, 16384, 8192, 4096];
const CHARS_PER_TOKEN = 4;
const CHAT_MEMORY_BUDGET = 128000 * CHARS_PER_TOKEN;
const SYSTEM_RULES = [
    'System:',
    '• When code is asked, emit a fenced code block immediately and stream it.',
    '• Explanations follow after the code.',
    '• Provide complete, runnable code (no placeholders).',
    '• Use pip3/python3 in run instructions when needed.'
].join('\n');
const GS_SELECTED_MODEL_KEY = 'argon.selectedModel';
const GS_ACTIVE_ENDPOINT_KEY = 'argon.activeEndpoint';
let activeEndpoint = null;
let statusItem;
// -------------------------------- HTTP helpers --------------------------------
function httpMod(u) {
    return u.protocol === 'https:' ? https : http;
}
function agentFor(u) {
    return u.protocol === 'https:' ? HTTPS_AGENT : HTTP_AGENT;
}
function getJson(urlStr, ms = 2000) {
    return new Promise((resolve, reject) => {
        const u = new url_1.URL(urlStr);
        const mod = httpMod(u);
        const req = mod.request({
            method: 'GET',
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            headers: { accept: 'application/json' },
            agent: agentFor(u)
        }, (res) => {
            const chunks = [];
            res.on('data', (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d))));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                try {
                    resolve(JSON.parse(text));
                }
                catch {
                    resolve(text);
                }
            });
        });
        req.on('error', reject);
        req.setTimeout(ms, () => req.destroy(new Error('timeout')));
        req.end();
    });
}
function postJson(urlStr, body, ms = 6000, // default
abort) {
    const u = new url_1.URL(urlStr);
    const mod = httpMod(u);
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    return new Promise((resolve, reject) => {
        const req = mod.request({
            method: 'POST',
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            headers: {
                'content-type': 'application/json',
                'content-length': payload.length
            },
            agent: agentFor(u)
        }, (res) => {
            const chunks = [];
            res.on('data', (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d))));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try {
                    json = text ? JSON.parse(text) : null;
                }
                catch { }
                resolve({
                    ok: (res.statusCode ?? 0) >= 200 &&
                        (res.statusCode ?? 0) < 300,
                    status: res.statusCode ?? 0,
                    json
                });
            });
        });
        req.on('error', reject);
        req.setTimeout(ms, () => req.destroy(new Error('timeout')));
        abort?.addEventListener('abort', () => {
            try {
                req.destroy(new Error('aborted'));
            }
            catch { }
        });
        req.write(payload);
        req.end();
    });
}
function streamJsonLines(urlStr, body, onLine) {
    const u = new url_1.URL(urlStr);
    const mod = httpMod(u);
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    return new Promise((resolve, reject) => {
        const req = mod.request({
            method: 'POST',
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            headers: {
                'content-type': 'application/json',
                'content-length': payload.length
            },
            agent: agentFor(u)
        }, (res) => {
            if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
                reject(new Error(`HTTP ${res.statusCode}`));
                res.resume();
                return;
            }
            let buf = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                buf += chunk;
                const parts = buf.split('\n');
                buf = parts.pop() || '';
                for (const p of parts) {
                    const s = p.trim();
                    if (!s)
                        continue;
                    try {
                        onLine(JSON.parse(s));
                    }
                    catch { }
                }
            });
            res.on('end', () => {
                const s = buf.trim();
                if (s) {
                    try {
                        onLine(JSON.parse(s));
                    }
                    catch { }
                }
                resolve();
            });
        });
        req.on('error', reject);
        req.write(payload);
        req.end();
    });
}
// ----------------------- Endpoint & model autodetection ------------------------
const uniq = (a) => Array.from(new Set(a));
function setActiveEndpoint(ctx, ep) {
    activeEndpoint = ep;
    ctx.globalState.update(GS_ACTIVE_ENDPOINT_KEY, ep);
    refreshStatusBar(ctx);
    info(`Active endpoint set to: ${ep}`);
}
function getActiveEndpoint(ctx) {
    return (activeEndpoint ||
        (ctx.globalState.get(GS_ACTIVE_ENDPOINT_KEY) ?? '') ||
        process.env.OLLAMA_HOST ||
        CFG.endpoint());
}
async function tryTags(ep) {
    info(`Probing /api/tags @ ${ep}`);
    const tags = await getJson(`${ep}/api/tags`, 1500);
    if (tags && typeof tags === 'object' && Array.isArray(tags.models)) {
        const names = tags.models.map((m) => m?.name).filter(Boolean);
        info(`HTTP tags OK (${names.length})`);
        return names;
    }
    if (Array.isArray(tags)) {
        return tags.filter((x) => typeof x === 'string');
    }
    return [];
}
function winExeCandidates() {
    const list = [];
    const user = process.env.USERPROFILE || '';
    const local = process.env.LOCALAPPDATA || '';
    list.push('ollama.exe', 'ollama');
    if (user)
        list.push(path.join(user, 'scoop', 'apps', 'ollama', 'current', 'ollama.exe'));
    list.push(path.join('C:\\ProgramData', 'chocolatey', 'bin', 'ollama.exe'));
    if (local)
        list.push(path.join(local, 'Programs', 'Ollama', 'ollama.exe'));
    list.push('C:\\Program Files\\Ollama\\ollama.exe');
    list.push('C:\\Program Files\\Ollama\\bin\\ollama.exe');
    return uniq(list);
}
async function findOllamaExePathsWindows() {
    const found = new Set();
    async function add(arg) {
        try {
            (await pExecFile('where', [arg])).stdout
                .trim()
                .split(/\r?\n/)
                .filter(Boolean)
                .forEach((p) => found.add(p.trim()));
        }
        catch { }
    }
    await add('ollama.exe');
    await add('ollama');
    for (const c of winExeCandidates())
        found.add(c);
    return Array.from(found);
}
async function execListJSON(exe) {
    try {
        const out = (await pExecFile(exe, ['list', '--json'])).stdout.trim();
        if (!out)
            return [];
        return out
            .split(/\r?\n/)
            .map((l) => {
            try {
                return JSON.parse(l)?.name;
            }
            catch {
                return '';
            }
        })
            .filter(Boolean);
    }
    catch {
        return [];
    }
}
async function execListTable(exe) {
    try {
        const out = (await pExecFile(exe, ['list'])).stdout.trim();
        if (!out)
            return [];
        const lines = out.split(/\r?\n/);
        const startIdx = /^\s*NAME\s+/i.test(lines[0]) ? 1 : 0;
        return lines
            .slice(startIdx)
            .map((l) => l.trim().split(/\s+/)[0])
            .filter(Boolean);
    }
    catch {
        return [];
    }
}
let triedServe = false;
function tryStartServe(exe) {
    if (triedServe)
        return;
    try {
        const cp = (0, node_child_process_1.spawn)(exe, ['serve'], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true
        });
        cp.unref();
    }
    catch { }
    triedServe = true;
}
async function listViaCLIWindows() {
    let started = false;
    const paths = await findOllamaExePathsWindows();
    for (const exe of paths) {
        let names = await execListJSON(exe);
        if (!names.length)
            names = await execListTable(exe);
        if (names.length)
            return { models: uniq(names), started };
        if (!started) {
            tryStartServe(exe);
            started = true;
            await new Promise((r) => setTimeout(r, 800));
            names = await execListJSON(exe);
            if (!names.length)
                names = await execListTable(exe);
            if (names.length)
                return { models: uniq(names), started };
        }
    }
    if (os.platform() === 'win32') {
        try {
            const outWsl = (await pExecFile('wsl.exe', [
                '-e',
                'bash',
                '-lc',
                'ollama list --json || true'
            ])).stdout.trim();
            const names = outWsl
                .split(/\r?\n/)
                .map((l) => {
                try {
                    return JSON.parse(l)?.name;
                }
                catch {
                    return '';
                }
            })
                .filter(Boolean);
            if (names.length)
                return { models: uniq(names), started };
        }
        catch { }
    }
    return { models: [], started };
}
async function autodetectEndpointAndModels(ctx) {
    out.show(true);
    const httpCandidates = uniq([
        process.env.OLLAMA_HOST,
        CFG.endpoint(),
        'http://127.0.0.1:11434',
        'http://localhost:11434',
        'http://[::1]:11434',
        'http://host.docker.internal:11434'
    ].filter(Boolean));
    info(`HTTP candidates: ${httpCandidates.join(' | ')}`);
    for (const ep of httpCandidates) {
        try {
            const ms = await tryTags(ep);
            if (ms.length) {
                setActiveEndpoint(ctx, ep);
                return { endpoint: ep, models: ms };
            }
        }
        catch { }
    }
    const { models, started } = await listViaCLIWindows();
    if (models.length) {
        if (started) {
            for (const ep of httpCandidates) {
                try {
                    const ms = await tryTags(ep);
                    if (ms.length) {
                        setActiveEndpoint(ctx, ep);
                        return { endpoint: ep, models: ms };
                    }
                }
                catch { }
            }
        }
        if (!activeEndpoint)
            setActiveEndpoint(ctx, CFG.endpoint());
        return { endpoint: null, models };
    }
    return { endpoint: null, models: [] };
}
// --------- Ollama generate helpers ---------
function baseGenOptions(numPredict) {
    const o = {
        temperature: CFG.temperature(),
        top_k: CFG.topK(),
        top_p: CFG.topP(),
        repeat_penalty: 1.15,
        repeat_last_n: 256
    };
    if (typeof numPredict === 'number')
        o.num_predict = numPredict;
    return o;
}
async function generateWithCtxFallbackOnce(ep, model, prompt, numPredict, stops, numCtx, timeoutMs, signal) {
    const body = {
        model,
        prompt,
        stream: false,
        options: { ...baseGenOptions(numPredict), num_ctx: numCtx, stop: stops }
    };
    const { ok, status, json } = await postJson(`${ep}/api/generate`, body, timeoutMs, signal);
    if (!ok)
        throw new Error(`Ollama error ${status}`);
    return (json?.response ?? '');
}
async function generateNonStreamWithCtxFallback(ctx, prompt, model, signal, numPredict, stops, ctxLadder, perTryTimeoutMs) {
    let lastErr = new Error('failed');
    const ep = getActiveEndpoint(ctx);
    const ladder = ctxLadder && ctxLadder.length ? ctxLadder : CTX_CANDIDATES;
    const tmo = typeof perTryTimeoutMs === 'number' ? perTryTimeoutMs : 12000;
    for (const numCtx of ladder) {
        try {
            const text = await generateWithCtxFallbackOnce(ep, model, prompt, numPredict, stops ?? [], numCtx, tmo, signal);
            return text;
        }
        catch (e) {
            lastErr = e;
        }
    }
    throw lastErr;
}
async function streamWithCtxFallback(ctx, model, prompt, numPredict, onChunk) {
    let lastErr = new Error('failed');
    const ep = getActiveEndpoint(ctx);
    for (const numCtx of CTX_CANDIDATES) {
        try {
            const body = {
                model,
                prompt,
                stream: true,
                options: { ...baseGenOptions(numPredict), num_ctx: numCtx }
            };
            await streamJsonLines(`${ep}/api/generate`, body, (j) => {
                const chunk = j?.response ?? '';
                if (chunk)
                    onChunk(chunk);
            });
            return;
        }
        catch (e) {
            lastErr = e;
        }
    }
    throw lastErr;
}
const INDEX_VERSION = 1;
function wsRoot() {
    const f = vscode.workspace.workspaceFolders;
    return f && f.length ? f[0] : undefined;
}
function relFromRootOrName(root, uri) {
    if (root)
        return path.relative(root, uri.fsPath).replace(/\\/g, '/');
    if (uri.scheme === 'untitled')
        return `untitled-${path.basename(uri.path) || '1'}`;
    return path.basename(uri.fsPath);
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
async function rebuildIndex(ctx, progress) {
    const root = wsRoot();
    const rootPath = root?.uri.fsPath;
    const chunks = [];
    let processed = 0;
    if (root) {
        const exclude = CFG.excludeGlobs();
        const maxFiles = CFG.indexMaxFiles();
        const chunkChars = CFG.indexChunkChars();
        const files = await vscode.workspace.findFiles('**/*', `{${exclude.join(',')}}`, maxFiles);
        for (const f of files) {
            try {
                const buf = await vscode.workspace.fs.readFile(f);
                const txt = Buffer.from(buf).toString('utf8');
                if (!txt.trim())
                    continue;
                if (txt.length > 500000)
                    continue;
                let start = 0;
                while (start < txt.length) {
                    const endTarget = Math.min(start + chunkChars, txt.length);
                    let end = endTarget;
                    const slice = txt.slice(start, end);
                    const lastNL = slice.lastIndexOf('\n');
                    if (lastNL > 300 && start + lastNL + 1 < txt.length)
                        end = start + lastNL + 1;
                    const chunkText = txt.slice(start, end);
                    const before = txt.slice(0, start);
                    const startLine = before.split('\n').length;
                    const endLine = startLine + chunkText.split('\n').length - 1;
                    chunks.push({
                        file: relFromRootOrName(rootPath, f),
                        start,
                        end,
                        text: chunkText,
                        lines: [startLine + 1, endLine + 1]
                    });
                    start = end;
                }
                processed++;
                progress?.report?.({
                    message: `Reading files (${processed}/${files.length})`
                });
            }
            catch { }
        }
    }
    const df = {};
    const tok = (s) => s
        .toLowerCase()
        .replace(/[^\w]+/g, ' ')
        .split(/\s+/)
        .filter(Boolean);
    for (const c of chunks) {
        const seen = new Set();
        for (const t of tok(c.text))
            seen.add(t);
        for (const t of seen)
            df[t] = (df[t] ?? 0) + 1;
    }
    const idf = {};
    const N = chunks.length || 1;
    for (const [t, n] of Object.entries(df))
        idf[t] = Math.log((N + 1) / (n + 1)) + 1;
    await saveIndex(ctx, {
        version: INDEX_VERSION,
        createdAt: Date.now(),
        workspaceFolder: rootPath || '',
        chunks,
        idf
    });
}
async function ensureIndex(ctx) {
    return (await readIndex(ctx)) || (await rebuildIndex(ctx), await readIndex(ctx));
}
function editorBeside(panel) {
    const all = vscode.window.visibleTextEditors;
    if (!all.length)
        return vscode.window.activeTextEditor ?? null;
    const chatCol = panel.viewColumn ?? vscode.ViewColumn.Beside;
    const preferredCol = typeof chatCol === 'number' ? chatCol - 1 : undefined;
    let pick = all.find((e) => e.viewColumn === preferredCol) ||
        all.find((e) => e.viewColumn !== chatCol);
    return pick || vscode.window.activeTextEditor || null;
}
function visibleSnippetFromEditor(ed) {
    const doc = ed.document;
    const root = wsRoot()?.uri.fsPath;
    let startLine = 0;
    let endLine = Math.max(0, doc.lineCount - 1);
    if (ed.visibleRanges && ed.visibleRanges.length > 0) {
        const r = ed.visibleRanges[0];
        startLine = r.start.line;
        endLine = Math.min(r.end.line, doc.lineCount - 1);
    }
    const start = new vscode.Position(startLine, 0);
    const end = new vscode.Position(endLine, doc.lineAt(endLine).text.length);
    const text = doc.getText(new vscode.Range(start, end));
    return {
        file: relFromRootOrName(root, doc.uri),
        lines: [startLine + 1, endLine + 1],
        text,
        score: 1
    };
}
async function gatherFromAdjacent(panel) {
    const ed = editorBeside(panel) ?? vscode.window.activeTextEditor;
    if (!ed)
        return { citations: [], contextBlock: '' };
    const s = visibleSnippetFromEditor(ed);
    const clip = (u) => (u.length > 1200 ? u.slice(0, 1200) + '\n…' : u);
    const ctxText = `[1] ${s.file}:${s.lines[0]}-${s.lines[1]}\n${clip(s.text)}`;
    return { citations: [{ id: 1, file: s.file, lines: s.lines }], contextBlock: `Active editor context:\n${ctxText}` };
}
async function searchSnippets(ctx, query, k = 8) {
    const idx = await ensureIndex(ctx);
    if (!idx)
        return [];
    const toks = query.toLowerCase().replace(/[^\w]+/g, ' ').split(/\s+/).filter(Boolean);
    const idf = idx.idf ?? {};
    const tf = (text) => {
        const bag = {};
        for (const t of text.toLowerCase().replace(/[^\w]+/g, ' ').split(/\s+/).filter(Boolean))
            bag[t] = (bag[t] ?? 0) + 1;
        let s = 0;
        for (const t of toks)
            s += (bag[t] ?? 0) * (idf[t] ?? 1);
        return s;
    };
    const scored = idx.chunks.map(c => ({ c, score: tf(c.text) })).sort((a, b) => b.score - a.score).slice(0, k);
    const uniqBy = new Set();
    const res = [];
    for (const { c, score } of scored) {
        const key = `${c.file}:${c.lines[0]}-${c.lines[1]}`;
        if (!uniqBy.has(key)) {
            uniqBy.add(key);
            res.push({ file: c.file, lines: c.lines, text: c.text, score });
        }
    }
    return res;
}
async function gatherFallback(ctx, userText) {
    const top = await searchSnippets(ctx, userText, 6);
    const clip = (s) => (s.length > 1200 ? s.slice(0, 1200) + '\n…' : s);
    const ctxText = top.map((s, i) => `[${i + 1}] ${s.file}:${s.lines[0]}-${s.lines[1]}\n${clip(s.text)}`).join('\n\n');
    return { citations: top.map((s, i) => ({ id: i + 1, file: s.file, lines: s.lines })), contextBlock: ctxText ? `Relevant repository context:\n${ctxText}\n\nUse these snippets when answering and cite them as [n].` : '' };
}
// -------------------------------- Activate ------------------------------------
function activate(context) {
    out.show(true);
    activeEndpoint = context.globalState.get(GS_ACTIVE_ENDPOINT_KEY) ?? null;
    context.subscriptions.push(vscode.commands.registerCommand('argon.openOllamaPanel', () => openChatPanel(context)), vscode.commands.registerCommand('argon.triggerInline', async () => {
        const enabled = vscode.workspace
            .getConfiguration('editor')
            .get('inlineSuggest.enabled') ?? false;
        if (!enabled) {
            const pick = await vscode.window.showInformationMessage('Editor inline suggestions are disabled. Enable them?', 'Enable', 'Later');
            if (pick === 'Enable') {
                await vscode.workspace
                    .getConfiguration('editor')
                    .update('inlineSuggest.enabled', true, true);
            }
        }
        await vscode.commands.executeCommand('editor.action.inlineSuggest.trigger');
    }), vscode.commands.registerCommand('argon.rebuildIndex', async () => {
        await vscode.window.withProgress({ title: 'Argon Indexing', location: vscode.ProgressLocation.Notification }, async (progress) => {
            await rebuildIndex(context, progress);
        });
    }));
    statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 1);
    statusItem.name = 'Argon';
    statusItem.tooltip = 'Argon chat & inline completion';
    statusItem.command = 'argon.openOllamaPanel';
    refreshStatusBar(context);
    context.subscriptions.push(statusItem);
    // ALL languages (file + untitled)
    const selector = [{ scheme: 'file' }, { scheme: 'untitled' }];
    context.subscriptions.push(vscode.languages.registerInlineCompletionItemProvider(selector, new ArgonInlineCompletionProvider(context)));
    vscode.workspace.fs
        .createDirectory(context.globalStorageUri)
        .then(() => void 0);
    autodetectEndpointAndModels(context)
        .then(({ endpoint, models }) => {
        if (endpoint)
            setActiveEndpoint(context, endpoint);
        // Auto-select first model if none chosen yet
        if (!currentModel(context) && models.length) {
            setCurrentModel(context, models[0]);
        }
        info(`Initial models: ${models.length}`);
    })
        .catch(() => void 0);
}
function deactivate() { }
// ---------------------------- Model helpers -----------------------------------
function currentModel(ctx) {
    return ((ctx.globalState.get(GS_SELECTED_MODEL_KEY) ?? '') ||
        CFG.configuredModel());
}
function setCurrentModel(ctx, model) {
    if (model)
        ctx.globalState.update(GS_SELECTED_MODEL_KEY, model);
    refreshStatusBar(ctx);
}
function refreshStatusBar(ctx) {
    if (!statusItem)
        return;
    const m = currentModel(ctx);
    const ep = getActiveEndpoint(ctx);
    const host = (() => {
        try {
            const u = new url_1.URL(ep);
            return u.host;
        }
        catch {
            return ep;
        }
    })();
    statusItem.text = m ? `$(sparkle) Argon: ${m} @ ${host}` : `$(sparkle) Argon @ ${host}`;
    statusItem.show();
}
// ---------------------- Inline Completion Provider ----------------------------
class ArgonInlineCompletionProvider {
    constructor(ctx) {
        this.ctx = ctx;
    }
    async provideInlineCompletionItems(doc, pos, context, token) {
        if (!currentModel(this.ctx)) {
            return new vscode.InlineCompletionList([
                new vscode.InlineCompletionItem('// Select a model in Argon chat or settings.', new vscode.Range(pos, pos))
            ]);
        }
        // Avoid firing too early on a nearly empty line
        const currentLineText = doc.lineAt(pos.line).text.slice(0, pos.character);
        if (currentLineText.trim().length < CFG.inlineMinChars()) {
            return;
        }
        const isAuto = context.triggerKind === vscode.InlineCompletionTriggerKind.Automatic;
        if (isAuto) {
            if (this.timer)
                clearTimeout(this.timer);
            return await new Promise((resolve) => {
                this.timer = setTimeout(async () => {
                    resolve(await this.run(doc, pos, token, CFG.inlineFastNumPredict(), CFG.inlineTimeoutMs()));
                }, CFG.debounceMs());
            });
        }
        return this.run(doc, pos, token, CFG.inlineManualNumPredict(), CFG.inlineTimeoutMs() + 1200);
    }
    async run(doc, pos, token, numPredict, timeoutMs) {
        this.lastCtrl?.abort();
        const controller = new AbortController();
        const kill = setTimeout(() => controller.abort(), timeoutMs);
        token.onCancellationRequested(() => controller.abort());
        this.lastCtrl = controller;
        const { prompt, leftIndent, suffix, cacheId, mode, lang, currentLine } = buildInlinePrompt(this.ctx, doc, pos);
        // Quick cache for super-fast repeats
        const hit = INLINE_CACHE.get(cacheId);
        const now = Date.now();
        if (hit && now - hit.at < INLINE_CACHE_TTL_MS) {
            const cleaned = shapeInlineOutput(hit.text, suffix, leftIndent, mode, lang, currentLine);
            if (cleaned) {
                clearTimeout(kill);
                return new vscode.InlineCompletionList([
                    new vscode.InlineCompletionItem(cleaned, new vscode.Range(pos, pos))
                ]);
            }
        }
        // Strict single-line stops for speed & shape
        const stops = buildStopsForInline(suffix);
        try {
            const raw = await generateNonStreamWithCtxFallback(this.ctx, prompt, currentModel(this.ctx), controller.signal, numPredict, stops, CFG.inlineCtxCandidates(), // small ladder for speed
            timeoutMs // short per-try timeout
            );
            INLINE_CACHE.set(cacheId, { at: now, text: raw });
            const cleaned = shapeInlineOutput(raw, suffix, leftIndent, mode, lang, currentLine);
            if (!cleaned) {
                clearTimeout(kill);
                return;
            }
            clearTimeout(kill);
            return new vscode.InlineCompletionList([
                new vscode.InlineCompletionItem(cleaned, new vscode.Range(pos, pos))
            ]);
        }
        catch {
            clearTimeout(kill);
            return;
        }
    }
}
function buildInlinePrompt(ctx, doc, pos) {
    const startLine = Math.max(0, pos.line - CFG.contextLines());
    const range = new vscode.Range(new vscode.Position(startLine, 0), pos);
    let prefix = doc.getText(range);
    if (prefix.length > CFG.contextBudget())
        prefix = prefix.slice(-CFG.contextBudget());
    const endLine = Math.min(pos.line + 6, doc.lineCount - 1);
    const suffixRange = new vscode.Range(pos, new vscode.Position(endLine, doc.lineAt(endLine).text.length));
    const suffix = doc.getText(suffixRange).slice(0, 200);
    const lang = doc.languageId;
    const leftIndent = doc.lineAt(pos.line).text.match(/^\s*/)?.[0] ?? '';
    const currentLine = doc.lineAt(pos.line).text;
    const mode = 'line'; // hard-force single-line completions
    const system = `You are a ${lang} code completion engine. ` +
        `Return ONLY the next SINGLE line at the cursor — no explanations, no backticks, no blank lines. ` +
        `Never duplicate any text that already appears after the cursor. Keep indentation and style.`;
    const user = `Language: ${lang}\n` +
        `Mode: single-line continuation\n` +
        (suffix
            ? `Do NOT duplicate the upcoming suffix (starts with):\n${suffix.slice(0, 120)}\n`
            : ``) +
        `---\n${prefix}`;
    const cacheId = cacheKey(currentModel(ctx), lang, prefix);
    return {
        prompt: `${system}\n\n${user}`,
        leftIndent,
        suffix,
        cacheId,
        mode,
        lang,
        currentLine
    };
}
function buildStopsForInline(suffix) {
    const stops = ['\n', '\r\n']; // strict single-line cutoff
    const sufHead = (suffix || '').replace(/^\s+/, '').slice(0, 10);
    if (sufHead)
        stops.unshift(sufHead);
    return uniq(stops.filter(Boolean));
}
function shapeInlineOutput(raw, suffix, _leftIndent, _mode, _lang, _currentLine) {
    let text = (raw || '')
        .replace(/^```[\w-]*\s*/g, '') // safety if server returns fenced
        .replace(/```$/g, '');
    // Never allow multi-line: take only first line before any newline
    const nl = text.indexOf('\n');
    if (nl >= 0)
        text = text.slice(0, nl);
    // Remove duplication against suffix head
    const sufHead = (suffix || '').slice(0, Math.max(8, Math.min(24, suffix.length)));
    if (sufHead && text && sufHead.startsWith(text))
        return '';
    text = text.replace(/[ \t]+$/g, '');
    if (!text || /\n/.test(text))
        return '';
    return text;
}
const INLINE_CACHE = new Map();
const INLINE_CACHE_TTL_MS = 2500;
function cacheKey(model, lang, prefix) {
    const tail = prefix.slice(-2000);
    return `${model}::${lang}::${tail}`;
}
function buildChatPrompt(history, userText, contextBlock) {
    const preamble = `${SYSTEM_RULES}\n\n`;
    const items = [...history, { role: 'user', content: userText }];
    const acc = [];
    let total = 0;
    for (let i = items.length - 1; i >= 0; i--) {
        const len = items[i].content.length + 12;
        if (total + len > CHAT_MEMORY_BUDGET)
            break;
        acc.push(items[i]);
        total += len;
    }
    acc.reverse();
    let prompt = preamble;
    if (contextBlock)
        prompt += `Context:\n${contextBlock}\n\n`;
    for (const m of acc) {
        const tag = m.role === 'user' ? 'User' : 'Assistant';
        prompt += `${tag}:\n${m.content}\n\n`;
    }
    prompt += 'Assistant:\n';
    return prompt;
}
async function openChatPanel(context) {
    const panel = vscode.window.createWebviewPanel('argonChat', 'Argon Ollama Chat', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { enableScripts: true, retainContextWhenHidden: true });
    const nonce = getNonce();
    const csp = panel.webview.cspSource;
    ensureIndex(context).then(() => void 0);
    const models = await (async () => {
        const { models } = await autodetectEndpointAndModels(context);
        return models;
    })().catch(() => []);
    const selected = currentModel(context);
    panel.webview.html = getHtml({ nonce, csp, models, selected });
    panel.webview.postMessage({ type: 'models', models, selected });
    let cancel = null;
    const history = [];
    panel.webview.onDidReceiveMessage(async (msg) => {
        if (msg?.type === 'ready') {
            const ms = await (async () => {
                const { models } = await autodetectEndpointAndModels(context);
                return models;
            })().catch(() => []);
            if (!currentModel(context) && ms.length)
                setCurrentModel(context, ms[0]);
            panel.webview.postMessage({
                type: 'models',
                models: ms,
                selected: currentModel(context)
            });
            return;
        }
        if (msg?.type === 'ask') {
            const { text, model } = msg;
            if (model)
                setCurrentModel(context, model);
            let gathered = await gatherFromAdjacent(panel);
            if (!gathered.contextBlock)
                gathered = await gatherFallback(context, text);
            const prompt = buildChatPrompt(history, text, gathered.contextBlock);
            let stopped = false;
            cancel = () => {
                stopped = true;
                panel.webview.postMessage({ type: 'end' });
            };
            history.push({ role: 'user', content: text });
            let assistantAccum = '';
            try {
                await streamWithCtxFallback(context, model || currentModel(context), prompt, 4096, (chunk) => {
                    if (stopped)
                        return;
                    assistantAccum += chunk;
                    panel.webview.postMessage({ type: 'chunk', text: chunk });
                });
            }
            catch (e) {
                panel.webview.postMessage({
                    type: 'error',
                    text: `Request failed: ${e?.message ?? e}`
                });
            }
            finally {
                if (assistantAccum.trim())
                    history.push({ role: 'assistant', content: assistantAccum });
                panel.webview.postMessage({
                    type: 'sourcesReplace',
                    sources: gathered.citations
                });
                panel.webview.postMessage({ type: 'end' });
                cancel = null;
            }
        }
        else if (msg?.type === 'stop' && cancel) {
            cancel();
            cancel = null;
        }
        else if (msg?.type === 'modelChanged') {
            setCurrentModel(context, msg.model);
        }
        else if (msg?.type === 'refreshModels') {
            const ms = await (async () => {
                const { models } = await autodetectEndpointAndModels(context);
                return models;
            })().catch(() => []);
            panel.webview.postMessage({
                type: 'models',
                models: ms,
                selected: currentModel(context)
            });
        }
    });
}
// ------------------------------ HTML Template ---------------------------------
function getHtml({ nonce, csp, models, selected }) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="
    default-src 'none';
    img-src ${csp} data:;
    style-src 'nonce-${nonce}';
    script-src 'nonce-${nonce}';
    connect-src ${csp} http: https:;
  " />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Argon</title>
  <style nonce="${nonce}">
    :root{
      --bg: var(--vscode-editor-background);
      --fg: var(--vscode-editor-foreground);
      --muted: var(--vscode-descriptionForeground);
      --panel: var(--vscode-editorWidget-background);
      --border: var(--vscode-editorWidget-border);
      --btn: var(--vscode-button-background);
      --btn-fg: var(--vscode-button-foreground);
      --input-bg: var(--vscode-input-background);
      --input-fg: var(--vscode-input-foreground);
      --input-border: var(--vscode-input-border);
      --bubble-user: rgba(88,101,242,.95);
      --bubble-user-fg: #fff;
      --bubble-bot: var(--vscode-editor-background);

      --code-bg: #0f111a;
      --code-fg: #e6edf3;
      --code-border: rgba(255,255,255,.08);
      --code-shadow: 0 6px 18px rgba(0,0,0,.35);
      --gutter-fg: rgba(230,237,243,.45);
    }
    *{box-sizing:border-box}
    html,body{height:100%}
    body{margin:0;background:var(--bg);color:var(--fg);display:flex;justify-content:center;min-height:100vh;}
    .container{width:100%;max-width:960px;display:flex;flex-direction:column;height:100vh;}

    #chat{
      flex:1;
      overflow-y:auto;
      overflow-x:hidden;
      padding:16px;
      background:var(--panel);
      border-bottom:1px solid var(--border);
      white-space:normal;
    }
    .msg{display:block;margin:10px 0;}
    .me{display:flex;justify-content:flex-end}
    .bot{display:flex;justify-content:flex-start}

    .bubble{padding:10px 12px;border-radius:14px;max-width:820px;box-shadow:0 1px 0 rgba(0,0,0,.08);}
    .me .bubble{background:var(--bubble-user);color:var(--bubble-user-fg)}
    .bot .bubble{background:var(--bubble-bot);border:1px solid var(--border)}

    .md { line-height:1.6; }
    .md p{margin:.6em 0}
    .md h1,.md h2,.md h3{margin:.8em 0 .4em 0}
    .md h1{font-size:1.35rem}
    .md h2{font-size:1.2rem}
    .md h3{font-size:1.05rem}
    .md ul,.md ol{margin:.4em 0 .6em 1.1em;padding-left:1.1em}
    .md li{margin:.25em 0}
    .md a{color:inherit;text-decoration:underline dotted}
    .md code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:rgba(127,127,127,.12);padding:0 .35em;border-radius:4px}

    .codewrap{position:relative;border:1px solid var(--code-border);border-radius:12px;background:var(--code-bg);color:var(--code-fg);box-shadow:var(--code-shadow);overflow:hidden;max-width:100%;display:block;}
    .codehdr{display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid var(--code-border);background:linear-gradient(180deg,rgba(255,255,255,.05),rgba(255,255,255,.02));}
    .tag{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;opacity:.85;border:1px solid var(--code-border);padding:2px 8px;border-radius:999px;letter-spacing:.2px;}
    .codeactions{display:flex;gap:6px}
    .copybtn,.wrapbtn,.savebtn{height:26px;padding:0 10px;border-radius:6px;border:1px solid var(--border);background:var(--btn);color:var(--btn-fg);cursor:pointer;opacity:.95;}
    .copybtn:hover,.wrapbtn:hover,.savebtn:hover{opacity:1}
    .copied{opacity:.85}

    .codegrid{display:grid;grid-template-columns:auto 1fr;}
    .gutter{user-select:none;color:var(--gutter-fg);padding:14px 6px 14px 10px;border-right:1px solid var(--code-border);white-space:pre;text-align:right;min-width:2.5em;background:var(--code-bg);overflow-y:hidden;overflow-x:hidden;}
    .codewrap pre{margin:0;padding:14px 12px;border:none;border-radius:0;white-space:pre;overflow-y:visible;overflow-x:auto;background:var(--code-bg);}
    .codewrap code{display:block;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.8px;line-height:1.45;letter-spacing:.2px;tab-size:4;color:var(--code-fg);}

    #bar{position:sticky;bottom:0;z-index:2;background:linear-gradient(180deg,rgba(0,0,0,0) 0%,var(--bg) 40%);padding:14px 10px;}
    .bar-inner{display:flex;gap:8px;align-items:flex-end;background:var(--bubble-bot);border:1px solid var(--border);border-radius:12px;padding:8px;}
    #model{min-width:180px;max-width:280px;height:32px;background:var(--input-bg);color:var(--input-fg);border:1px solid var(--input-border);border-radius:8px;padding:0 8px;}
    #q{flex:1;max-height:160px;min-height:40px;resize:vertical;background:var(--input-bg);color:var(--input-fg);border:1px solid var(--input-border);border-radius:10px;padding:10px 12px;line-height:1.35;white-space:pre-wrap;overflow-wrap:anywhere;}
    .btn{height:32px;padding:0 14px;border-radius:8px;border:1px solid var(--border);background:var(--btn);color:var(--btn-fg);cursor:pointer;}
    .btn.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);}

    .sources{margin:8px 0 0 0; padding:8px 10px; border-left:3px solid var(--border); color:var(--muted); font-size:12.5px; display:block;}
  </style>
</head>
<body>
  <div class="container">
    <div id="chat"></div>
    <div id="bar">
      <div class="bar-inner">
        <select id="model" title="Model"><option>(loading models…)</option></select>
        <textarea id="q" rows="1" placeholder="Ask about your code…"></textarea>
        <button id="send" class="btn">Send</button>
        <button id="stop" class="btn secondary" style="display:none">Stop</button>
      </div>
    </div>
  </div>

  <script nonce="${nonce}">
    // ---------- Markdown (only prose; fenced code handled by stream parser) ----------
    function esc(str){return String(str).replace(/[&<>"']/g,function(c){return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])});}
    function renderMD(md){
      md = (md||'').replace(/\\r/g,'');
      // remove orphaned triple fences so they don't show as raw ticks
      md = md.replace(/(^|\\n)\\s*\\\`\\\`\\\`\\s*(\\n|$)/g,'$1$2');
      const lines = md.split('\\n');
      let html = '', inUL=false, inOL=false;
      function closeLists(){ if(inUL){html+='</ul>';inUL=false;} if(inOL){html+='</ol>';inOL=false;} }
      for(let raw of lines){
        if(/^\\s*$/.test(raw)){ closeLists(); continue; }
        let line = esc(raw);

        // headings
        let m = line.match(/^\\s*(#{1,6})\\s+(.+)$/);
        if(m){ closeLists(); var lvl=m[1].length; html+='<h'+lvl+'>'+m[2]+'</h'+lvl+'>'; continue; }

        // lists
        if(/^\\s*[-*+]\\s+/.test(line)){ if(!inUL){ closeLists(); html+='<ul>'; inUL=true; } html+='<li>'+line.replace(/^\\s*[-*+]\\s+/, '')+'</li>'; continue; }
        if(/^\\s*\\d+\\.\\s+/.test(line)){ if(!inOL){ closeLists(); html+='<ol>'; inOL=true; } html+='<li>'+line.replace(/^\\s*\\d+\\.\\s+/, '')+'</li>'; continue; }

        closeLists();

        // links
        line = line.replace(/\\[([^\\]]+)\\]\\(([^)\\s]+)(?:\\s+"[^"]*")?\\)/g,'<a href="$2" target="_blank" rel="noreferrer noopener">$1</a>');

        // emphasis
        line = line.replace(/\\*\\*([^*]+)\\*\\*/g,'<strong>$1</strong>').replace(/__([^_]+)__/g,'<strong>$1</strong>');
        line = line.replace(/(?<!\\*)\\*([^*]+)\\*(?!\\*)/g,'<em>$1</em>').replace(/(?<!_)_([^_]+)_(?!_)/g,'<em>$1</em>');

        // inline code
        var BT = String.fromCharCode(96);
        var inline = new RegExp(BT+'([^'+BT+'\\\\n]+)'+BT,'g');
        line = line.replace(inline,'<code>$1</code>');

        html += '<p>'+line+'</p>';
      }
      closeLists();
      return html || '<p></p>';
    }

    function codePanelHtml(idCode,idPre,idGut,lang,initial){
      var tag = '<span class="tag">'+(lang?esc(lang):'code')+'</span>';
      return '<div class="codewrap" data-lang="'+esc(lang||'')+'">'+
        '<div class="codehdr"><div>'+tag+'</div>'+
        '<div class="codeactions">'+
          '<button class="copybtn" data-target="'+idCode+'">Copy</button>'+
          '<button class="wrapbtn" data-wrap="'+idCode+'">Wrap</button>'+
          '<button class="savebtn" data-save="'+idCode+'">Save</button>'+
        '</div></div>'+
        '<div class="codegrid">'+
          '<div class="gutter" id="'+idGut+'">1</div>'+
          '<pre id="'+idPre+'"><code id="'+idCode+'">'+esc(initial||'')+'</code></pre>'+
        '</div>'+
      '</div>';
    }

    var vscode=acquireVsCodeApi();
    var chat=document.getElementById('chat');
    var modelSel=document.getElementById('model');
    var q=document.getElementById('q');
    var sendBtn=document.getElementById('send');
    var stopBtn=document.getElementById('stop');

    // Auto-follow (vertical): follow only when scrolled near bottom
    var autoFollow = true;
    chat.addEventListener('scroll', function(){
      var nearBottom = (chat.scrollTop + chat.clientHeight) >= (chat.scrollHeight - 20);
      autoFollow = nearBottom;
    });
    function scrollToEnd(){ if(autoFollow) chat.scrollTop = chat.scrollHeight; }

    (function init(){
      var provided=${JSON.stringify(models)}; var selected=${JSON.stringify(selected)};
      if(provided&&provided.length){
        modelSel.innerHTML=provided.map(function(m){var s=m===selected?' selected':'';return '<option'+s+'>'+esc(m)+'</option>';}).join('');
      } else {
        modelSel.innerHTML='<option value="">(no models found)</option>';
      }
      vscode.postMessage({type:'ready'});
    })();

    var streaming=false;

    // ------------- Text bubble (keeps raw so we can re-render cleanly) -------------
    var state='text', buf='', textNode=null, textRaw='', codeNode=null, codePre=null, codeGut=null, codeAccum='', codeLang=null;

    function ensureText(){
      if(textNode) return;
      var wrap=document.createElement('div'); wrap.className='msg bot';
      var bubble=document.createElement('div'); bubble.className='bubble md'; bubble.innerHTML='';
      wrap.appendChild(bubble); chat.appendChild(wrap); textNode=bubble; textRaw='';
    }
    function appendText(seg){ if(!seg) return; ensureText(); textRaw += seg; textNode.innerHTML = renderMD(textRaw); scrollToEnd(); }

    function startCode(lang){
      var msg=document.createElement('div'); msg.className='msg bot';
      var idC='code_'+Math.random().toString(36).slice(2), idP='pre_'+Math.random().toString(36).slice(2), idG='gut_'+Math.random().toString(36).slice(2);
      msg.innerHTML = codePanelHtml(idC,idP,idG,lang,'');
      chat.appendChild(msg);
      codeNode=document.getElementById(idC);
      codePre=document.getElementById(idP);
      codeGut=document.getElementById(idG);
      codeAccum=''; codeLang=lang||'';
      updateGutter();
      scrollToEnd();
      // reset active text bubble so further prose after code starts in a fresh bubble
      textNode=null; textRaw='';
    }
    function updateGutter(){ if(!codeGut) return; var n=(codeAccum.split('\\n').length)||1; var s=''; for(var i=1;i<=n;i++){ s+=i+(i===n?'':'\\n'); } codeGut.textContent=s; }
    function appendCode(seg){
      if(!seg) return;
      if(!codeNode) startCode(codeLang||'');
      seg = seg.replace(/[“”‘’•…]+/g, function(ch){ var map={"“":'"',"”":'"',"‘":"'","’":"'","•":"*","…":"..."}; return map[ch] || ch; });
      codeAccum+=seg; codeNode.textContent=codeAccum; updateGutter(); scrollToEnd();
    }
    function endCode(){ codeNode=null; codePre=null; codeGut=null; codeAccum=''; codeLang=null; }

    // ---------------- Fenced code streaming (exact fence start/stop) ----------------
    var BT=String.fromCharCode(96), FENCE=BT+BT+BT;

    function processDelta(d){
      buf += d;
      while(true){
        if(state==='text'){
          var open = buf.indexOf(FENCE);
          if(open !== -1){
            // Emit text before the opening fence (strip any orphan fences in that segment)
            var before = buf.slice(0, open).replace(/(^|\\n)\\s*\\\`\\\`\\\`\\s*(?=\\n|$)/g,'$1');
            appendText(before);

            // Parse optional language word after the fence up to newline
            var j=open+FENCE.length;
            var nl=buf.indexOf('\\n', j);
            var header = (nl===-1) ? buf.slice(j) : buf.slice(j, nl);
            var lang = String(header||'').trim().split(/[\\s{]/)[0].toLowerCase();

            // Start code bubble with language header tag
            startCode(lang);

            if(nl===-1){
              buf=''; state='codeHeader'; break;
            }
            buf = buf.slice(nl+1);
            state='code';
            continue;
          } else {
            // No fence yet; render as text (strip orphan fences so they never show)
            appendText(buf.replace(/(^|\\n)\\s*\\\`\\\`\\\`\\s*(?=\\n|$)/g,'$1'));
            buf='';
            break;
          }
        } else if(state==='codeHeader'){
          // We already captured language; move to code lines after header
          var nl=buf.indexOf('\\n'); if(nl===-1) break; buf=buf.slice(nl+1); state='code';
        } else { // state === 'code'
          var close = buf.indexOf(FENCE);
          if(close !== -1){
            // Emit code until fence, then end bubble
            appendCode(buf.slice(0, close));

            // Advance after closing fence and drop at most one newline
            var after = buf.slice(close + FENCE.length);
            if(after.indexOf("\\r\\n")===0) after = after.slice(2);
            else if(after.indexOf("\\n")===0) after = after.slice(1);
            buf = after;

            endCode();
            state='text';
            continue;
          } else {
            // No closing fence in buffer yet -> emit what we have (code) and wait
            if(buf){ appendCode(buf); buf=''; }
            break;
          }
        }
      }
    }

    function finalizeStream(){
      if(state==='text'){
        if(buf){
          // make sure no dangling fence markers appear
          appendText(buf.replace(/(^|\\n)\\s*\\\`\\\`\\\`\\s*(?=\\n|$)/g,'$1'));
          buf='';
        }
        return;
      }
      if(state==='codeHeader'){ state='code'; }
      if(state==='code'){
        // Stream ended without a closing fence: finish code with remaining buffer
        if(buf){ appendCode(buf); }
        buf='';
        endCode();
      }
    }

    // ---------------- UI events ----------------
    function setStreaming(b){streaming=b;sendBtn.style.display=b?'none':'inline-block';stopBtn.style.display=b?'inline-block':'none';}

    var modelChangedByUser=false;

    function send(){
      if(streaming) return;
      var text=q.value.trim(); if(!text) return;
      var model=modelSel.value||''; q.value='';

      var user=document.createElement('div'); user.className='msg me';
      user.innerHTML='<div class="bubble md">'+renderMD(text)+'</div>'; chat.appendChild(user);

      state='text'; buf=''; textNode=null; textRaw=''; endCode();
      setStreaming(true);
      vscode.postMessage({ type:'ask', text, model });
      if(!modelChangedByUser && model){ vscode.postMessage({ type:'modelChanged', model }); }
    }

    q.addEventListener('keydown', function(e){ if(e.key==='Enter' && !e.shiftKey){ e.preventDefault(); send(); } });
    document.getElementById('send').addEventListener('click', send);
    document.getElementById('stop').addEventListener('click', function(){ vscode.postMessage({ type:'stop' }); });
    modelSel.addEventListener('change', function(){ modelChangedByUser=true; vscode.postMessage({ type:'modelChanged', model:modelSel.value }); });
    q.addEventListener('input', function(){ q.style.height='auto'; q.style.height=Math.min(q.scrollHeight,160)+'px'; });

    document.addEventListener('click', function(e){
      var t = e.target;
      if(!t || !('classList' in t)) return;
      var el = t;

      if(el.classList.contains('copybtn')){
        var id=el.getAttribute('data-target'); if(!id) return;
        var node=document.getElementById(id); if(!node) return;
        var txt=node.textContent||'';
        if(navigator.clipboard){
          navigator.clipboard.writeText(txt).then(function(){
            var old=el.textContent; el.textContent='Copied'; el.classList.add('copied');
            setTimeout(function(){ el.textContent=old||'Copy'; el.classList.remove('copied'); }, 1200);
          });
        }
        return;
      }
      if(el.classList.contains('wrapbtn')){
        var id=el.getAttribute('data-wrap'); if(!id) return;
        var node=document.getElementById(id); if(!node) return;
        var wrap=node.closest('.codewrap'); if(!wrap) return;
        if(wrap.classList.contains('wrap')){ wrap.classList.remove('wrap'); el.textContent='Wrap'; }
        else { wrap.classList.add('wrap'); el.textContent='Unwrap'; }
        return;
      }
      if(el.classList.contains('savebtn')){
        var id=el.getAttribute('data-save'); if(!id) return;
        var node=document.getElementById(id); if(!node) return;
        var txt=node.textContent||'';
        var wrap=node.closest('.codewrap'); var lang=(wrap?wrap.getAttribute('data-lang'):'')||'';
        var ext='txt'; var map={python:'py',javascript:'js',typescript:'ts',ts:'ts',js:'js',json:'json',bash:'sh',sh:'sh',shell:'sh',go:'go',rust:'rs',java:'java',c:'c',cpp:'cpp',csharp:'cs',kotlin:'kt',php:'php',ruby:'rb',swift:'swift',lua:'lua',markdown:'md'};
        if((map)[lang]) ext=(map)[lang];
        var blob=new Blob([txt],{type:'text/plain'});
        var a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download='snippet.'+ext; a.style.display='none';
        document.body.appendChild(a); a.click(); setTimeout(function(){ URL.revokeObjectURL(a.href); a.remove(); }, 0);
        return;
      }
    });

    // --- Single "Sources" bar per answer (replace, not append)
    function setSourcesBar(arr){
      var olds = document.querySelectorAll('.sources');
      olds.forEach(function(n){ n.remove(); });
      if(!arr || !arr.length) return;
      var s = document.createElement('div'); s.className='sources';
      var html = '<strong>Sources:</strong> ';
      html += arr.map(function(r){ return '['+r.id+'] '+esc(r.file)+':'+r.lines[0]+'-'+r.lines[1]; }).join(' · ');
      s.innerHTML = html;
      chat.appendChild(s);
      scrollToEnd();
    }

    // Receive messages
    window.addEventListener('message', function(e){
      var msg=e.data||{};
      if(msg.type==='models'){
        var list=msg.models||[], sel=msg.selected||'';
        if(list.length){
          modelSel.innerHTML=list.map(function(m){var s=m===sel?' selected':''; return '<option'+s+'>'+esc(m)+'</option>';}).join('');
        } else {
          modelSel.innerHTML='<option value="">(no models found)</option>';
        }
      }
      if(msg.type==='chunk'){ processDelta(msg.text||''); }
      if(msg.type==='end'){
        finalizeStream();
        setStreaming(false);
        state='text'; textNode=null; textRaw=''; endCode(); buf='';
      }
      if(msg.type==='error'){
        setStreaming(false);
        var err=document.createElement('div'); err.className='msg bot';
        err.innerHTML='<div class="bubble md"><span class="muted">'+(msg.text||'Error')+'</span></div>';
        chat.appendChild(err);
        state='text'; buf=''; textNode=null; textRaw=''; endCode();
      }
      if(msg.type==='sourcesReplace'){ setSourcesBar(msg.sources||[]); }
    });
  </script>
</body>
</html>`;
}
// -------------------------------- Helpers -------------------------------------
function getNonce() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let v = '';
    for (let i = 0; i < 16; i++)
        v += chars.charAt(Math.floor(Math.random() * chars.length));
    return v;
}
//# sourceMappingURL=extension.js.map