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
exports.getJson = getJson;
exports.postJson = postJson;
exports.streamJsonLines = streamJsonLines;
exports.listModels = listModels;
exports.generate = generate;
exports.generateStream = generateStream;
exports.embedBatch = embedBatch;
const http = __importStar(require("http"));
const https = __importStar(require("https"));
const url_1 = require("url");
function getHttpModule(u) { return u.protocol === 'https:' ? https : http; }
function getJson(url) {
    const u = new url_1.URL(url);
    const mod = getHttpModule(u);
    return new Promise((resolve, reject) => {
        const req = mod.request({
            method: 'GET',
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            headers: { accept: 'application/json' }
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
        req.end();
    });
}
function postJson(urlStr, body, abort) {
    const u = new url_1.URL(urlStr);
    const mod = getHttpModule(u);
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    return new Promise((resolve, reject) => {
        const req = mod.request({
            method: 'POST',
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            headers: { 'content-type': 'application/json', 'content-length': payload.length }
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
                resolve({ ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300, status: res.statusCode ?? 0, json });
            });
        });
        req.on('error', reject);
        abort?.addEventListener('abort', () => { try {
            req.destroy(new Error('aborted'));
        }
        catch { } });
        req.write(payload);
        req.end();
    });
}
async function streamJsonLines(urlStr, body, onLine) {
    const u = new url_1.URL(urlStr);
    const mod = getHttpModule(u);
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    return new Promise((resolve, reject) => {
        const req = mod.request({
            method: 'POST',
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search,
            headers: { 'content-type': 'application/json', 'content-length': payload.length }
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
async function listModels(endpoint) {
    try {
        const tags = await getJson(`${endpoint}/api/tags`);
        if (tags && typeof tags === 'object' && Array.isArray(tags.models)) {
            const names = tags.models.map((m) => m?.name).filter(Boolean);
            if (names.length)
                return names;
        }
        if (Array.isArray(tags)) {
            const names = tags.filter((x) => typeof x === 'string');
            if (names.length)
                return names;
        }
    }
    catch { }
    return [];
}
async function generate(endpoint, opts, abort) {
    const res = await postJson(`${endpoint}/api/generate`, { ...opts, stream: false }, abort);
    if (!res.ok)
        throw new Error(`Ollama error ${res.status}`);
    return (res.json?.response ?? '');
}
async function generateStream(endpoint, opts, onChunk) {
    await streamJsonLines(`${endpoint}/api/generate`, { ...opts, stream: true }, (j) => {
        const chunk = j?.response ?? '';
        if (chunk)
            onChunk(chunk);
    });
}
async function embedBatch(endpoint, req) {
    const res = await postJson(`${endpoint}/api/embeddings`, req);
    if (!res.ok)
        throw new Error(`Embeddings error ${res.status}`);
    return (res.json?.embeddings ?? []);
}
//# sourceMappingURL=ollamaClient.js.map