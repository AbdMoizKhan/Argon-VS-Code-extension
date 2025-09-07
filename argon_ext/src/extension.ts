// src/extension.ts
// Argon VS Code Extension (fast inline + vertical chat)
//
// ROBUST COMPLETION (kept):
// - Whole-file + ⟦CURSOR⟧; predicts even on a blank new line.
// - 3-pass prompt strategy (strict → aggressive → last-try).
// - No timeouts; abort only on user typing/moving.
// - Trim/echo/suffix shaping; newline stops when appropriate.
//
// UI FIXES in this revision:
// - Webview JS: removed TypeScript-only cast that broke the script (causing "loading models…" hang).
// - Only the code bubbles are dark; the prompt bar uses normal editor colors.
// - Copy button fully works; free scrolling during streaming; resilient model refresh.

import * as vscode from 'vscode';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import * as path from 'node:path';
import * as os from 'node:os';

const pExecFile = promisify(execFile);

// ------------------------------- Logging ---------------------------------------
const out = vscode.window.createOutputChannel('Argon');
const info = (m: string) => out.appendLine(`[INFO] ${m}`);

// Keep-alive agents (reduce latency)
const HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 8 });
const HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 8 });

// -------------------------------- Config --------------------------------------
const CFG = {
  endpoint: () =>
    vscode.workspace.getConfiguration('argon').get<string>('endpoint') ??
    'http://localhost:11434',
  configuredModel: () =>
    vscode.workspace.getConfiguration('argon').get<string>('model') ?? '',
  temperature: () =>
    vscode.workspace.getConfiguration('argon').get<number>('temperature') ??
    0.15,
  topK: () =>
    vscode.workspace.getConfiguration('argon').get<number>('topK') ?? 40,
  topP: () =>
    vscode.workspace.getConfiguration('argon').get<number>('topP') ?? 0.9,

  // ---------- SPEED TUNING ----------
  debounceMs: () =>
    vscode.workspace.getConfiguration('argon').get<number>('debounceMs') ?? 40,

  // ---------- Repo search (chat context) ----------
  indexMaxFiles: () =>
    vscode.workspace.getConfiguration('argon').get<number>('indexMaxFiles') ??
    2500,
  indexChunkChars: () =>
    vscode.workspace
      .getConfiguration('argon')
      .get<number>('indexChunkChars') ?? 2000,
  excludeGlobs: () =>
    vscode.workspace
      .getConfiguration('argon')
      .get<string[]>('excludeGlobs') ?? [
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

  // ---------- Inline controls ----------
  inlineMode: () => ('line' as 'line' | 'smart-block'),
  inlineMinChars: () =>
    vscode.workspace.getConfiguration('argon').get<number>('inlineMinChars') ??
    1,
  inlineNumPredict: () =>
    vscode.workspace
      .getConfiguration('argon')
      .get<number>('inlineNumPredict') ?? 48,
  inlineCtxCandidates: () =>
    (vscode.workspace
      .getConfiguration('argon')
      .get<number[]>('inlineCtxCandidates') ?? [128_000, 65_536, 32_768, 16_384, 8_192, 4_096]) as number[]
};

// -------- Context + memory (chat) --------
const CTX_CANDIDATES = [128_000, 65_536, 32_768, 16_384, 8_192, 4_096];
const CHARS_PER_TOKEN = 4;
const CHAT_MEMORY_BUDGET = 128_000 * CHARS_PER_TOKEN;

const SYSTEM_RULES = [
  'System:',
  '• When code is asked, emit a fenced code block immediately and stream it.',
  '• Explanations follow after the code.',
  '• Provide complete, runnable code (no placeholders).',
  '• Use pip3/python3 in run instructions when needed.'
].join('\n');

const GS_SELECTED_MODEL_KEY = 'argon.selectedModel';
const GS_ACTIVE_ENDPOINT_KEY = 'argon.activeEndpoint';
let activeEndpoint: string | null = null;

let statusItem: vscode.StatusBarItem | undefined;

// -------------------------------- HTTP helpers --------------------------------
function httpMod(u: URL) {
  return u.protocol === 'https:' ? https : http;
}
function agentFor(u: URL) {
  return u.protocol === 'https:' ? HTTPS_AGENT : HTTP_AGENT;
}

// NO-TIMEOUT POST: for completion we never set a socket timeout.
function postJsonNoTimeout(
  urlStr: string,
  body: any,
  abort?: AbortSignal
): Promise<{ ok: boolean; status: number; json: any }> {
  const u = new URL(urlStr);
  const mod = httpMod(u);
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        method: 'POST',
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + u.search,
        headers: {
          'content-type': 'application/json',
          'content-length': payload.length
        },
        agent: agentFor(u)
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (d) =>
          chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d)))
        );
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try { json = text ? JSON.parse(text) : null; } catch {}
          resolve({
            ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
            status: res.statusCode ?? 0,
            json
          });
        });
      }
    );
    req.on('error', reject);
    if (abort) {
      const onAbort = () => { try { req.destroy(new Error('aborted')); } catch {} };
      if (abort.aborted) onAbort(); else abort.addEventListener('abort', onAbort, { once: true });
    }
    req.write(payload);
    req.end();
  });
}

// ----------------------- Endpoint & model autodetection ------------------------
const uniq = <T,>(a: T[]) => Array.from(new Set(a));

function setActiveEndpoint(ctx: vscode.ExtensionContext, ep: string) {
  activeEndpoint = ep;
  ctx.globalState.update(GS_ACTIVE_ENDPOINT_KEY, ep);
  refreshStatusBar(ctx);
  info(`Active endpoint set to: ${ep}`);
}
function getActiveEndpoint(ctx: vscode.ExtensionContext): string {
  return (
    activeEndpoint ||
    (ctx.globalState.get<string>(GS_ACTIVE_ENDPOINT_KEY) ?? '') ||
    process.env.OLLAMA_HOST ||
    CFG.endpoint()
  );
}

async function tryTags(ep: string): Promise<string[]> {
  try {
    const list = await new Promise<any>((resolve) => {
      const u = new URL(`${ep}/api/tags`);
      const mod = httpMod(u);
      const req = mod.request(
        { method: 'GET', hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, headers: { accept: 'application/json' }, agent: agentFor(u) },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', d => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d))));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            try { resolve(JSON.parse(text)); } catch { resolve(text); }
          });
        }
      );
      req.on('error', () => resolve([]));
      req.end();
    });
    if (list && typeof list === 'object' && Array.isArray((list as any).models)) {
      return (list as any).models.map((m: any) => m?.name).filter(Boolean) as string[];
    }
    if (Array.isArray(list)) {
      return (list as any[]).map(x => typeof x === 'string' ? x : (x as any)?.name).filter(Boolean) as string[];
    }
  } catch {}
  try {
    const { ok, json } = await postJsonNoTimeout(`${ep}/api/tags`, {});
    if (ok && json && Array.isArray(json.models)) {
      return (json.models as any[]).map((m: any) => m?.name).filter(Boolean);
    }
  } catch {}
  return [];
}

// ----- Windows exe discovery -----
function winExeCandidates(): string[] {
  const list: string[] = [];
  const user = process.env.USERPROFILE || '';
  const local = process.env.LOCALAPPDATA || '';
  list.push('ollama.exe', 'ollama');
  if (user)
    list.push(path.join(user, 'scoop', 'apps', 'ollama', 'current', 'ollama.exe'));
  list.push(path.join('C:\\ProgramData', 'chocolatey', 'bin', 'ollama.exe'));
  if (local) list.push(path.join(local, 'Programs', 'Ollama', 'ollama.exe'));
  list.push('C:\\Program Files\\Ollama\\ollama.exe');
  list.push('C:\\Program Files\\Ollama\\bin\\ollama.exe');
  return uniq(list);
}
async function findOllamaExePathsWindows(): Promise<string[]> {
  const found = new Set<string>();
  async function add(arg: string) {
    try {
      (await pExecFile('where', [arg])).stdout
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .forEach((p) => found.add(p.trim()));
    } catch {}
  }
  await add('ollama.exe');
  await add('ollama');
  for (const c of winExeCandidates()) found.add(c);
  return Array.from(found);
}

// ----- POSIX exe discovery (macOS/Linux) -----
function posixExeCandidates(): string[] {
  const list: string[] = [];
  list.push('/opt/homebrew/bin/ollama'); // Apple Silicon Homebrew
  list.push('/usr/local/bin/ollama');   // Intel mac / common Linux
  list.push('/usr/bin/ollama');
  list.push('/opt/ollama/bin/ollama');
  list.push('ollama');                  // PATH
  return uniq(list);
}
async function findOllamaExePathsPosix(): Promise<string[]> {
  const found = new Set<string>();
  try {
    const whichOut = (await pExecFile('which', ['-a', 'ollama'])).stdout.trim();
    if (whichOut) for (const p of whichOut.split(/\r?\n/)) if (p) found.add(p.trim());
  } catch {}
  for (const c of posixExeCandidates()) found.add(c);
  return Array.from(found);
}

// ----- CLI helpers -----
async function execListJSON(exe: string): Promise<string[]> {
  try {
    const out = (await pExecFile(exe, ['list', '--json'])).stdout.trim();
    if (!out) return [];
    return out
      .split(/\r?\n/)
      .map((l) => {
        try {
          return JSON.parse(l)?.name as string;
        } catch {
          return '';
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}
async function execListTable(exe: string): Promise<string[]> {
  try {
    const out = (await pExecFile(exe, ['list'])).stdout.trim();
    if (!out) return [];
    const lines = out.split(/\r?\n/);
    const startIdx = /^\s*NAME\s+/i.test(lines[0]) ? 1 : 0;
    return lines
      .slice(startIdx)
      .map((l) => l.trim().split(/\s+/)[0])
      .filter(Boolean);
  } catch {
    return [];
  }
}

let triedServe = false;
function tryStartServe(exe: string) {
  if (triedServe) return;
  try {
    const cp = spawn(exe, ['serve'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    cp.unref();
    info(`Attempted to start daemon via "${exe} serve"`);
  } catch (e: any) {
    info(`Failed to spawn "${exe} serve": ${e?.message ?? e}`);
  }
  triedServe = true;
}

async function listViaCLIWindows(): Promise<{ models: string[]; started: boolean }> {
  let started = false;
  const paths = await findOllamaExePathsWindows();
  for (const exe of paths) {
    let names = await execListJSON(exe);
    if (!names.length) names = await execListTable(exe);
    if (names.length) return { models: uniq(names), started };
    if (!started) {
      tryStartServe(exe);
      started = true;
      await new Promise((r) => setTimeout(r, 2500));
      names = await execListJSON(exe);
      if (!names.length) names = await execListTable(exe);
      if (names.length) return { models: uniq(names), started };
    }
  }
  if (os.platform() === 'win32') {
    try {
      const outWsl = (
        await pExecFile('wsl.exe', [
          '-e',
          'bash',
          '-lc',
          'ollama list --json || true'
        ])
      ).stdout.trim();
      const names = outWsl
        .split(/\r?\n/)
        .map((l) => {
          try {
            return JSON.parse(l)?.name as string;
          } catch {
            return '';
          }
        })
        .filter(Boolean);
      if (names.length) return { models: uniq(names), started };
    } catch {}
  }
  return { models: [], started };
}

async function listViaCLINonWindows(): Promise<{ models: string[]; started: boolean }> {
  let started = false;
  const paths = await findOllamaExePathsPosix();
  for (const exe of paths) {
    let names = await execListJSON(exe);
    if (!names.length) names = await execListTable(exe);
    if (names.length) return { models: uniq(names), started };
    if (!started) {
      tryStartServe(exe);
      started = true;
      await new Promise((r) => setTimeout(r, 2500));
      names = await execListJSON(exe);
      if (!names.length) names = await execListTable(exe);
      if (names.length) return { models: uniq(names), started };
    }
  }
  return { models: [], started };
}

// Readiness checks (non-critical; no hard timeouts used here)
async function pingVersion(ep: string): Promise<boolean> {
  try {
    const u = new URL(`${ep}/api/version`);
    const mod = httpMod(u);
    const ok = await new Promise<boolean>((resolve) => {
      const req = mod.request(
        { method: 'GET', hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, headers: { accept: 'application/json' }, agent: agentFor(u) },
        (res) => { resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 500); }
      );
      req.on('error', () => resolve(false));
      req.end();
    });
    return ok;
  } catch { return false; }
}

async function waitForOllamaReady(ep: string, tries = 6, delayMs = 350): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (await pingVersion(ep)) return true;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

async function autodetectEndpointAndModels(
  ctx: vscode.ExtensionContext
): Promise<{ endpoint: string | null; models: string[] }> {
  const httpCandidates = uniq(
    [
      process.env.OLLAMA_HOST,
      CFG.endpoint(),
      'http://127.0.0.1:11434',
      'http://localhost:11434',
      'http://host.docker.internal:11434'
    ].filter(Boolean) as string[]
  );
  info(`HTTP candidates: ${httpCandidates.join(' | ')}`);

  for (const ep of httpCandidates) {
    try {
      const ready = await waitForOllamaReady(ep);
      if (!ready) continue;
      const ms = await tryTags(ep);
      if (ms.length) {
        setActiveEndpoint(ctx, ep);
        return { endpoint: ep, models: ms };
      }
    } catch {}
  }

  const isWin = os.platform() === 'win32';
  const viaCli = isWin ? await listViaCLIWindows() : await listViaCLINonWindows();
  const { models, started } = viaCli;

  if (models.length) {
    if (started) {
      for (const ep of httpCandidates) {
        try {
          const ready = await waitForOllamaReady(ep, 10, 350);
          if (!ready) continue;
          const ms = await tryTags(ep);
          if (ms.length) {
            setActiveEndpoint(ctx, ep);
            return { endpoint: ep, models: ms };
          }
        } catch {}
      }
    }
    if (!activeEndpoint) setActiveEndpoint(ctx, CFG.endpoint());
    return { endpoint: null, models };
  }

  return { endpoint: null, models: [] };
}

// --------- Completion helpers (NO TIMEOUTS) ---------
function baseGenOptions(numPredict?: number) {
  const o: any = {
    temperature: CFG.temperature(),
    top_k: CFG.topK(),
    top_p: CFG.topP(),
    repeat_penalty: 1.15,
    repeat_last_n: 256,
    mirostat: 0
  };
  if (typeof numPredict === 'number') o.num_predict = numPredict;
  return o;
}

async function ollamaGenerateNoTimeoutOnce(
  ep: string,
  model: string,
  prompt: string,
  numPredict: number,
  stops: string[] | undefined,
  numCtx: number,
  signal?: AbortSignal
) {
  const opts: any = { ...baseGenOptions(numPredict), num_ctx: numCtx };
  if (stops && stops.length) opts.stop = stops;
  const body = { model, prompt, stream: false, options: opts };
  const { ok, status, json } = await postJsonNoTimeout(`${ep}/api/generate`, body, signal);
  if (!ok) throw new Error(`Ollama error ${status}`);
  return (json?.response ?? '') as string;
}

async function generateNoTimeoutWithCtxFallback(
  ctx: vscode.ExtensionContext,
  prompt: string,
  model: string,
  signal: AbortSignal,
  numPredict: number,
  stops?: string[] | undefined,
  ctxLadder?: number[]
) {
  let lastErr: any = new Error('failed');
  const ep = getActiveEndpoint(ctx);
  const ladder = ctxLadder && ctxLadder.length ? ctxLadder : CTX_CANDIDATES;
  for (const numCtx of ladder) {
    try {
      const text = await ollamaGenerateNoTimeoutOnce(
        ep, model, prompt, numPredict, stops, numCtx, signal
      );
      return text;
    } catch (e) {
      lastErr = e;
      if ((signal as any)?.aborted) break; // user moved/typed
    }
  }
  throw lastErr;
}

// --------------------- Simple repository index (chat context) ------------------
type Chunk = {
  file: string;
  start: number;
  end: number;
  text: string;
  lines: [number, number];
};
type IndexData = {
  version: number;
  createdAt: number;
  workspaceFolder: string;
  chunks: Chunk[];
  idf?: Record<string, number>;
};
const INDEX_VERSION = 1;

function wsRoot(): vscode.WorkspaceFolder | undefined {
  const f = vscode.workspace.workspaceFolders;
  return f && f.length ? f[0] : undefined;
}
function relFromRootOrName(root: string | undefined, uri: vscode.Uri): string {
  if (root) return path.relative(root, uri.fsPath).replace(/\\/g, '/');
  if (uri.scheme === 'untitled')
    return `untitled-${path.basename(uri.path) || '1'}`;
  return path.basename(uri.fsPath);
}
async function saveIndex(ctx: vscode.ExtensionContext, idx: IndexData) {
  const uri = vscode.Uri.joinPath(ctx.globalStorageUri, 'argon-index.json');
  await vscode.workspace.fs.createDirectory(ctx.globalStorageUri);
  await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(idx)));
}
async function readIndex(
  ctx: vscode.ExtensionContext
): Promise<IndexData | null> {
  try {
    const uri = vscode.Uri.joinPath(ctx.globalStorageUri, 'argon-index.json');
    const buf = await vscode.workspace.fs.readFile(uri);
    const obj = JSON.parse(Buffer.from(buf).toString('utf8'));
    if (obj?.version === INDEX_VERSION) return obj as IndexData;
  } catch {}
  return null;
}
async function rebuildIndex(
  ctx: vscode.ExtensionContext,
  progress?: vscode.Progress<{ message?: string; increment?: number }>
) {
  const root = wsRoot();
  const rootPath = root?.uri.fsPath;
  const chunks: Chunk[] = [];
  let processed = 0;

  if (root) {
    const exclude = CFG.excludeGlobs();
    const maxFiles = CFG.indexMaxFiles();
    const chunkChars = CFG.indexChunkChars();
    const files = await vscode.workspace.findFiles(
      '**/*',
      `{${exclude.join(',')}}`,
      maxFiles
    );

    for (const f of files) {
      try {
        const buf = await vscode.workspace.fs.readFile(f);
        const txt = Buffer.from(buf).toString('utf8');
        if (!txt.trim()) continue;
        if (txt.length > 500_000) continue;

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
      } catch {}
    }
  }

  const df: Record<string, number> = {};
  const tok = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\w]+/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
  for (const c of chunks) {
    const seen = new Set<string>();
    for (const t of tok(c.text)) seen.add(t);
    for (const t of seen) df[t] = (df[t] ?? 0) + 1;
  }
  const idf: Record<string, number> = {};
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
async function ensureIndex(ctx: vscode.ExtensionContext) {
  return (await readIndex(ctx)) || (await rebuildIndex(ctx), await readIndex(ctx));
}

// -------------------- Editor beside chat (single capture per ask) --------------
type Snippet = { file: string; lines: [number, number]; text: string; score: number };
type Citation = { id: number; file: string; lines: [number, number] };

function editorBeside(panel: vscode.WebviewPanel): vscode.TextEditor | null {
  const all = vscode.window.visibleTextEditors;
  if (!all.length) return vscode.window.activeTextEditor ?? null;
  const chatCol = panel.viewColumn ?? vscode.ViewColumn.Beside;
  const preferredCol = typeof chatCol === 'number' ? chatCol - 1 : undefined;
  let pick =
    all.find((e) => e.viewColumn === preferredCol) ||
    all.find((e) => e.viewColumn !== chatCol);
  return pick || vscode.window.activeTextEditor || null;
}
function visibleSnippetFromEditor(ed: vscode.TextEditor): Snippet {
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
  const end = new vscode.Position(
    endLine,
    doc.lineAt(endLine).text.length
  );
  const text = doc.getText(new vscode.Range(start, end));
  return {
    file: relFromRootOrName(root, doc.uri),
    lines: [startLine + 1, endLine + 1],
    text,
    score: 1
  };
}
async function gatherFromAdjacent(panel: vscode.WebviewPanel): Promise<{ citations: Citation[]; contextBlock: string }> {
  const ed = editorBeside(panel) ?? vscode.window.activeTextEditor;
  if (!ed) return { citations: [], contextBlock: '' };
  const s = visibleSnippetFromEditor(ed);
  const clip = (u: string) => (u.length > 1200 ? u.slice(0, 1200) + '\n…' : u);
  const ctxText = `[1] ${s.file}:${s.lines[0]}-${s.lines[1]}\n${clip(s.text)}`;
  return { citations: [{ id: 1, file: s.file, lines: s.lines }], contextBlock: `Active editor context:\n${ctxText}` };
}
async function searchSnippets(ctx: vscode.ExtensionContext, query: string, k = 8): Promise<Snippet[]> {
  const idx = await ensureIndex(ctx); if (!idx) return [];
  const toks = query.toLowerCase().replace(/[^\w]+/g, ' ').split(/\s+/).filter(Boolean);
  const idf = idx.idf ?? {};
  const tf = (text: string) => {
    const bag: Record<string, number> = {};
    for (const t of text.toLowerCase().replace(/[^\w]+/g, ' ').split(/\s+/).filter(Boolean)) bag[t] = (bag[t] ?? 0) + 1;
    let s = 0; for (const t of toks) s += (bag[t] ?? 0) * (idf[t] ?? 1); return s;
  };
  const scored = idx.chunks.map(c => ({ c, score: tf(c.text) })).sort((a,b)=>b.score-a.score).slice(0,k);
  const uniqBy = new Set<string>();
  const res: Snippet[] = [];
  for (const { c } of scored) {
    const key = `${c.file}:${c.lines[0]}-${c.lines[1]}`;
    if (!uniqBy.has(key)) { uniqBy.add(key); res.push({ file: c.file, lines: c.lines, text: c.text, score: 1 }); }
  }
  return res;
}
async function gatherFallback(ctx: vscode.ExtensionContext, userText: string): Promise<{ citations: Citation[]; contextBlock: string }> {
  const top = await searchSnippets(ctx, userText, 6);
  const clip = (s: string) => (s.length > 1200 ? s.slice(0, 1200) + '\n…' : s);
  const ctxText = top.map((s,i)=>`[${i+1}] ${s.file}:${s.lines[0]}-${s.lines[1]}\n${clip(s.text)}`).join('\n\n');
  return { citations: top.map((s,i)=>({ id:i+1, file:s.file, lines:s.lines })), contextBlock: ctxText ? `Relevant repository context:\n${ctxText}\n\nUse these snippets when answering and cite them as [n].` : '' };
}

// -------------------------------- Activate ------------------------------------
export function activate(context: vscode.ExtensionContext) {
  out.show(true);
  activeEndpoint = context.globalState.get<string>(GS_ACTIVE_ENDPOINT_KEY) ?? null;

  // Ensure inline suggestions are enabled
  (async () => {
    const cfg = vscode.workspace.getConfiguration('editor');
    const enabled = cfg.get<boolean>('inlineSuggest.enabled') ?? false;
    if (!enabled) await cfg.update('inlineSuggest.enabled', true, true);
  })();

  context.subscriptions.push(
    vscode.commands.registerCommand('argon.openOllamaPanel', () =>
      openChatPanel(context)
    ),
  );

  statusItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    1
  );
  statusItem.name = 'Argon';
  statusItem.tooltip = 'Argon chat & inline completion';
  statusItem.command = 'argon.openOllamaPanel';
  refreshStatusBar(context);
  context.subscriptions.push(statusItem);

  // ALL languages (file + untitled)
  const selector: vscode.DocumentSelector = [{ scheme: 'file' }, { scheme: 'untitled' }];
  context.subscriptions.push(
    vscode.languages.registerInlineCompletionItemProvider(
      selector,
      new ArgonInlineCompletionProvider(context)
    )
  );

  vscode.workspace.fs.createDirectory(context.globalStorageUri).then(() => void 0);

  // Background autodetect (no UI block)
  (async () => {
    try {
      const { endpoint, models } = await autodetectEndpointAndModels(context);
      if (endpoint) setActiveEndpoint(context, endpoint);
      if (!currentModel(context) && models.length) {
        setCurrentModel(context, models[0]);
        info(`Selected default model: ${models[0]}`);
      }
      info(`Initial models detected: ${models.length}`);
    } catch (e: any) {
      info(`Autodetect failed: ${e?.message ?? e}`);
    }
  })();
}

export function deactivate() {}

// ---------------------------- Model helpers -----------------------------------
function currentModel(ctx: vscode.ExtensionContext) {
  return (
    (ctx.globalState.get<string>(GS_SELECTED_MODEL_KEY) ?? '') ||
    CFG.configuredModel()
  );
}
function setCurrentModel(ctx: vscode.ExtensionContext, model: string) {
  if (model) ctx.globalState.update(GS_SELECTED_MODEL_KEY, model);
  refreshStatusBar(ctx);
}
function refreshStatusBar(ctx: vscode.ExtensionContext) {
  if (!statusItem) return;
  const m = currentModel(ctx);
  const ep = getActiveEndpoint(ctx);
  const host = (() => {
    try {
      const u = new URL(ep);
      return u.host;
    } catch {
      return ep;
    }
  })();
  statusItem.text = m ? `$(sparkle) Argon: ${m} @ ${host}` : `$(sparkle) Argon @ ${host}`;
  statusItem.show();
}

// ---------------------- Inline Completion Provider ----------------------------
class ArgonInlineCompletionProvider
  implements vscode.InlineCompletionItemProvider
{
  private lastCtrl?: AbortController;
  private lastSig?: string;
  private timer?: NodeJS.Timeout;
  constructor(private ctx: vscode.ExtensionContext) {}

  async provideInlineCompletionItems(
    doc: vscode.TextDocument,
    pos: vscode.Position,
    _context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken
  ): Promise<vscode.InlineCompletionList | undefined> {
    if (doc.languageId === 'plaintext') return;

    const model = currentModel(this.ctx);
    if (!model) {
      return new vscode.InlineCompletionList([
        new vscode.InlineCompletionItem(
          '// Select a model in Argon (status bar) to enable completions.',
          new vscode.Range(pos, pos)
        )
      ]);
    }

    // Allow on blank lines; otherwise gate on inlineMinChars
    const lineText = doc.lineAt(pos.line).text;
    const left = lineText.slice(0, pos.character);
    const wholeLineBlank = lineText.trim().length === 0;
    if (!wholeLineBlank && left.trim().length < CFG.inlineMinChars()) {
      return;
    }

    // Debounce automatic triggers via VS Code's own cadence (manual triggers come straight through)
    if (_context.triggerKind === vscode.InlineCompletionTriggerKind.Automatic) {
      if (this.timer) clearTimeout(this.timer);
      return await new Promise<vscode.InlineCompletionList | undefined>(
        (resolve) => {
          this.timer = setTimeout(async () => {
            resolve(await this.run(doc, pos, token, wholeLineBlank));
          }, CFG.debounceMs());
        }
      );
    }

    return this.run(doc, pos, token, wholeLineBlank);
  }

  private async run(
    doc: vscode.TextDocument,
    pos: vscode.Position,
    token: vscode.CancellationToken,
    wholeLineBlank: boolean
  ): Promise<vscode.InlineCompletionList | undefined> {
    // Cancel previous request only if caret/doc signature changed
    const sig = `${doc.uri.toString()}@${doc.version}:${pos.line}:${pos.character}`;
    if (this.lastSig && this.lastSig !== sig) {
      this.lastCtrl?.abort();
    }
    this.lastSig = sig;

    const controller = new AbortController();
    token.onCancellationRequested(() => controller.abort());
    this.lastCtrl = controller;

    const firstPredict = wholeLineBlank
      ? Math.max(CFG.inlineNumPredict(), 120)
      : CFG.inlineNumPredict();

    const { prompt, suffix, cacheId, lang, currentLeft } =
      buildWholeFileLinePrompt(this.ctx, doc, pos, wholeLineBlank, /*aggressive*/ false);

    if (token.isCancellationRequested) return;

    // Try cache first
    const hit = INLINE_CACHE.get(cacheId);
    const now = Date.now();
    if (hit && now - hit.at < INLINE_CACHE_TTL_MS) {
      const cleaned = shapeInlineOutput(hit.text, suffix, lang, currentLeft);
      if (cleaned) {
        return new vscode.InlineCompletionList([
          new vscode.InlineCompletionItem(cleaned, new vscode.Range(pos, pos))
        ]);
      }
    }

    // Pass 1: strict
    const stopsPass1 = wholeLineBlank ? undefined : buildStopsForInline();
    try {
      const raw1 = await generateNoTimeoutWithCtxFallback(
        this.ctx,
        prompt,
        currentModel(this.ctx),
        controller.signal,
        firstPredict,
        stopsPass1,
        CFG.inlineCtxCandidates()
      );
      INLINE_CACHE.set(cacheId, { at: now, text: raw1 });
      const cleaned1 = shapeInlineOutput(raw1, suffix, lang, currentLeft);
      if (cleaned1) {
        return new vscode.InlineCompletionList([
          new vscode.InlineCompletionItem(cleaned1, new vscode.Range(pos, pos))
        ]);
      }
    } catch (e: any) {
      const msg = String(e?.message ?? e ?? '');
      if (!controller.signal.aborted && !/aborted/i.test(msg)) {
        info(`Inline request failed: ${msg}`);
      }
    }
    if (controller.signal.aborted) return;

    // Pass 2: aggressive (no stops)
    try {
      const { prompt: prompt2 } = buildWholeFileLinePrompt(
        this.ctx,
        doc,
        pos,
        wholeLineBlank,
        /*aggressive*/ true
      );
      const raw2 = await generateNoTimeoutWithCtxFallback(
        this.ctx,
        prompt2,
        currentModel(this.ctx),
        controller.signal,
        Math.max(firstPredict, 144),
        undefined,
        CFG.inlineCtxCandidates()
      );
      INLINE_CACHE.set(cacheId, { at: now, text: raw2 });
      const cleaned2 = shapeInlineOutput(raw2, suffix, lang, currentLeft);
      if (cleaned2) {
        return new vscode.InlineCompletionList([
          new vscode.InlineCompletionItem(cleaned2, new vscode.Range(pos, pos))
        ]);
      }
    } catch (e: any) {
      const msg = String(e?.message ?? e ?? '');
      if (!controller.signal.aborted && !/aborted/i.test(msg)) {
        info(`Inline pass2 failed: ${msg}`);
      }
    }
    if (controller.signal.aborted) return;

    // Pass 3: last-try, more tokens, no stops
    try {
      const raw3 = await generateNoTimeoutWithCtxFallback(
        this.ctx,
        prompt,
        currentModel(this.ctx),
        controller.signal,
        Math.max(firstPredict, 196),
        undefined,
        CFG.inlineCtxCandidates()
      );
      INLINE_CACHE.set(cacheId, { at: now, text: raw3 });
      const cleaned3 = shapeInlineOutput(raw3, suffix, lang, currentLeft);
      if (cleaned3) {
        return new vscode.InlineCompletionList([
          new vscode.InlineCompletionItem(cleaned3, new vscode.Range(pos, pos))
        ]);
      }
    } catch (e: any) {
      const msg = String(e?.message ?? e ?? '');
      if (!controller.signal.aborted && !/aborted/i.test(msg)) {
        info(`Inline pass3 failed: ${msg}`);
      }
    }

    return;
  }
}

// ---------- Whole-file prompt (cursor-marked), stops, shaping ----------
const CURSOR_MARK = '⟦CURSOR⟧';

function buildWholeFileLinePrompt(
  ctx: vscode.ExtensionContext,
  doc: vscode.TextDocument,
  pos: vscode.Position,
  wholeLineBlank: boolean,
  aggressive: boolean
) {
  const lang = doc.languageId;

  // Build full file with a hard cursor marker
  const fullText = doc.getText();
  const offset = doc.offsetAt(pos);
  const withCursor =
    fullText.slice(0, offset) + CURSOR_MARK + fullText.slice(offset);

  const currentLine = doc.lineAt(pos.line).text;
  const currentLeft = currentLine.slice(0, pos.character);

  // Suffix for overlap-avoidance
  const endLine = new vscode.Position(pos.line, currentLine.length);
  const suffixRange = new vscode.Range(pos, endLine);
  const suffix = doc.getText(suffixRange);

  // Previous non-empty line hint
  let prevNonEmpty = '';
  for (let L = pos.line - 1; L >= Math.max(0, pos.line - 12); L--) {
    const t = doc.lineAt(L).text;
    if (t.trim().length > 0) { prevNonEmpty = t; break; }
  }

  const system =
    `You are a ${lang} code completion engine. ` +
    `You will receive the ENTIRE file with a cursor marker ${CURSOR_MARK}. ` +
    `Return only the characters needed to complete the CURRENT LINE after the cursor. ` +
    `No backticks. No explanations. Do not repeat characters already before the cursor, ` +
    `and do not duplicate text that already exists after the cursor on the same line.`;

  const user =
    `LANGUAGE: ${lang}\n` +
    (prevNonEmpty ? `PREVIOUS NON-EMPTY LINE: ${prevNonEmpty}\n` : '') +
    `TASK: Output ONLY the rest of the current line after ${CURSOR_MARK}. Do not include newline characters.\n` +
    (aggressive
      ? `AGGRESSIVE MODE: If your first token would be a newline, emit the first meaningful code tokens for this new line (still no newline in output).\n`
      : ``) +
    (wholeLineBlank
      ? `NOTE: The current line is empty. Propose the next likely code tokens for this file/language on this new line (no newline in output).\n`
      : ``) +
    (suffix ? `UPCOMING TEXT ON THIS LINE (do not duplicate):\n${suffix}\n` : '') +
    `---\nFILE CONTENTS WITH CURSOR:\n${withCursor}`;

  const cacheId = cacheKey(
    currentModel(ctx),
    lang,
    withCursor.slice(Math.max(0, offset - 1500), offset) +
      '|' + currentLeft +
      (wholeLineBlank ? '|BLANK' : '') +
      (aggressive ? '|AGG' : '')
  );

  return {
    prompt: `${system}\n\n${user}`,
    suffix,
    cacheId,
    lang,
    currentLeft
  };
}

function buildStopsForInline(): string[] {
  return ['\r\n', '\n', '\u2028', '\u2029'];
}

function lcp(a: string, b: string): string {
  const L = Math.min(a.length, b.length);
  let i = 0;
  while (i < L && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return a.slice(0, i);
}
function stripEcho(left: string, suggestion: string): string {
  const max = Math.min(64, left.length, suggestion.length);
  for (let k = max; k > 0; k--) {
    const suf = left.slice(-k);
    if (suggestion.startsWith(suf)) return suggestion.slice(k);
  }
  return suggestion;
}
function normalizeWeirdQuotes(s: string): string {
  if (/[“”‘’•…]/.test(s)) {
    return s.replace(/[“”‘’•…]/g, (ch) => ({ '“':'"', '”':'"', '‘':"'", '’':"'", '•':'*', '…':'...' } as any)[ch] || ch);
  }
  return s;
}
function shapeInlineOutput(
  raw: string,
  suffix: string,
  _lang: string,
  currentLeft: string
) {
  let text = (raw || '')
    .replace(/^```[\w-]*\s*/g, '')
    .replace(/```$/g, '');

  text = text.replace(/^[\r\n]+/, '');

  const nl = text.indexOf('\n');
  if (nl >= 0) text = text.slice(0, nl);

  text = normalizeWeirdQuotes(text);

  text = stripEcho(currentLeft, text);

  const trimmedEnd = text.replace(/[ \t]+$/g, '');
  const overlap = lcp(trimmedEnd, (suffix || '').trimStart());
  if (overlap.length >= trimmedEnd.length) return '';

  if (!trimmedEnd || /\n/.test(trimmedEnd)) return '';
  return trimmedEnd;
}

// ---------- Small inline cache ----------
type CacheEntry = { at: number; text: string };
const INLINE_CACHE = new Map<string, CacheEntry>();
const INLINE_CACHE_TTL_MS = 2000;
function cacheKey(model: string, lang: string, sig: string): string {
  const tail = sig.slice(-2000);
  return `${model}::${lang}::${tail}`;
}

// ------------------------------- Chat Webview ---------------------------------
type ChatTurn = { role: 'user' | 'assistant'; content: string };

function buildChatPrompt(
  history: ChatTurn[],
  userText: string,
  contextBlock: string
): string {
  const preamble = `${SYSTEM_RULES}\n\n`;
  const items: ChatTurn[] = [...history, { role: 'user', content: userText }];
  const acc: ChatTurn[] = [];
  let total = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const len = items[i].content.length + 12;
    if (total + len > CHAT_MEMORY_BUDGET) break;
    acc.push(items[i]);
    total += len;
  }
  acc.reverse();

  let prompt = preamble;
  if (contextBlock) prompt += `Context:\n${contextBlock}\n\n`;
  for (const m of acc) {
    const tag = m.role === 'user' ? 'User' : 'Assistant';
    prompt += `${tag}:\n${m.content}\n\n`;
  }
  prompt += 'Assistant:\n';
  return prompt;
}

// ------------------------------ HTML Template ---------------------------------
// IMPORTANT: there are NO raw "```" sequences below; fences are built dynamically.
function getHtml({
  nonce,
  csp,
  models,
  selected
}: {
  nonce: string;
  csp: string;
  models: string[];
  selected: string;
}) {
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
      --bubble-bot: var(--vscode-editor-background); /* restored */

      /* Code palette (for code + assistant code panels only) */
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

    /* Chat list area */
    #chat{
      flex:1; overflow-y:auto; overflow-x:hidden; padding:16px;
      background:var(--panel); border-bottom:1px solid var(--border); white-space:normal;
    }

    /* Bubbles (restored colors) */
    .msg{display:block; margin:10px 0;}
    .me{display:flex; justify-content:flex-end;}
    .bot{display:flex; justify-content:flex-start;}

    .bubble{
      padding:10px 12px; border-radius:14px; max-width:820px;
      box-shadow:0 1px 0 rgba(0,0,0,.08);
      overflow-wrap:anywhere; word-break:break-word;
    }

    /* User bubble = bluish (original) */
    .me .bubble{
      background:var(--bubble-user);
      color:var(--bubble-user-fg);
    }

    /* Assistant bubble = editor background (original), not black */
    .bot .bubble{
      background:var(--bubble-bot);
      border:1px solid var(--border);
      color:var(--fg);
    }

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
    .codehdr{display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid var(--code-border);background:transparent;}
    .hdr-left{display:flex;gap:6px;align-items:center;}
    .tag{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;opacity:.85;border:1px solid var(--code-border);padding:2px 8px;border-radius:999px;letter-spacing:.2px;}
    .codeactions{display:flex;gap:6px}
    .copybtn{height:26px;padding:0 10px;border-radius:6px;border:1px solid var(--code-border);background:transparent;color:var(--code-fg);cursor:pointer;opacity:.95;}
    .copybtn:hover{opacity:1}

    .codegrid{display:grid;grid-template-columns:max-content 1fr;}
    .gutter{
      user-select:none;
      color:var(--gutter-fg);
      padding:14px 10px 14px 12px;
      border-right:1px solid var(--code-border);
      white-space:pre;
      text-align:right;
      min-width:2.5em;
      background:var(--code-bg);
      overflow-y:hidden;overflow-x:hidden;
      font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
      font-size:12.8px;
      line-height:1.45;
      letter-spacing:.2px;
    }
    .codewrap pre {
      margin:0;
      padding:14px 12px;
      border:none;
      border-radius:0;
      white-space:pre;
      overflow:auto;
      background:transparent;  /* remove grey fill */
    }

    .codewrap code{display:block;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.8px;line-height:1.45;letter-spacing:.2px;tab-size:4;color:var(--code-fg);}

    #bar{position:sticky;bottom:0;z-index:2;background:linear-gradient(180deg,rgba(0,0,0,0) 0%,var(--bg) 40%);padding:14px 10px;}
    /* Prompt bar uses editor colors (not black) */
    .bar-inner{display:flex;gap:8px;align-items:flex-end;background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:8px;}
    #model{min-width:180px;max-width:280px;height:32px;background:var(--input-bg);color:var(--input-fg);border:1px solid var(--input-border);border-radius:8px;padding:0 8px;}
    #q{flex:1;max-height:160px;min-height:40px;resize:vertical;background:var(--input-bg);color:var(--input-fg);border:1px solid var(--input-border);border-radius:10px;padding:10px 12px;line-height:1.35;white-space:pre-wrap;overflow-wrap:anywhere;}
    .btn{height:32px;padding:0 14px;border-radius:8px;border:1px solid var(--border);background:var(--btn);color:var(--btn-fg);cursor:pointer;}
    .btn.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);}

    .sources{margin:8px 0 0 0; padding:8px 10px; border-left:3px solid var(--code-border); color:var(--gutter-fg); font-size:12.5px; display:block;}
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
    function esc(str){return String(str).replace(/[&<>"']/g,function(c){return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])});}
    function mdStrong(s){ s = s.replace(/\\*\\*([^\\n*][\\s\\S]*?)\\*\\*/g,'<strong>$1</strong>'); s = s.replace(/__([^\\n_][\\s\\S]*?)__/g,'<strong>$1</strong>'); return s; }
    function mdEm(s){ s = s.replace(/(^|[^*])\\*([^\\s*][^*]*?)\\*(?!\\*)/g,'$1<em>$2</em>'); s = s.replace(/(^|[^_])_([^\\s_][^_]*?)_(?!_)/g,'$1<em>$2</em>'); return s; }
    function mdInlineCode(s){ var BT=String.fromCharCode(96); var re=new RegExp(BT+'([^'+BT+'\\\\n]+)'+BT,'g'); return s.replace(re,'<code>$1</code>'); }
    function applyInline(s){ return mdInlineCode(mdEm(mdStrong(s))); }

    function codePanelHtml(idCode,idPre,idGut,lang,initial){
      var chips = '<span class="tag">code</span>' + (lang ? ' <span class="tag">'+esc(lang)+'</span>' : '');
      return '<div class="codewrap" data-lang="'+esc(lang||'')+'">'+
        '<div class="codehdr"><div class="hdr-left">'+chips+'</div>'+
        '<div class="codeactions">'+
          '<button class="copybtn" data-target="'+idCode+'">Copy</button>'+
        '</div></div>'+
        '<div class="codegrid">'+
          '<div class="gutter" id="'+idGut+'">1</div>'+
          '<pre id="'+idPre+'"><code id="'+idCode+'">'+esc(initial||'')+'</code></pre>'+
        '</div>'+
      '</div>';
    }

    // Ordered-list rendering with preserved numbering
    function renderMD(md){
      md = (md||'').replace(/\\r/g,'');
      const lines = md.split('\\n');
      let html = '';
      let inOL=false, inUL=false, olLiOpen=false, currentStart=1;

      function closeUL(){ if(inUL){ html+='</ul>'; inUL=false; } }
      function closeOL(){
        if(olLiOpen){ html+='</li>'; olLiOpen=false; }
        if(inOL){ html+='</ol>'; inOL=false; currentStart=1; }
      }

      for(let raw of lines){
        if(/^\\s*$/.test(raw)){
          if(inOL && olLiOpen){ html+='<br>'; }
          continue;
        }

        let m = raw.match(/^\\s*(#{1,6})\\s+(.+)$/);
        if(m){
          closeOL(); closeUL();
          var lvl=m[1].length;
          html+='<h'+lvl+'>'+applyInline(esc(m[2]))+'</h'+lvl+'>';
          continue;
        }

        m = raw.match(/^\\s*(\\d+)\\.\\s+(.+)$/);
        if(m){
          const n = parseInt(m[1],10);
          const body = m[2];
          closeUL();

          if(!inOL){
            currentStart = n || 1;
            html += (currentStart !== 1) ? '<ol start="'+currentStart+'">' : '<ol>';
            inOL = true;
          }

          if(olLiOpen){ html+='</li>'; }
          html += '<li value="'+n+'">'+applyInline(esc(body));
          olLiOpen = true;
          continue;
        }

        m = raw.match(/^\\s*[-*+•]\\s+(.+)$/);
        if(m){
          closeOL();
          if(!inUL){ html+='<ul>'; inUL=true; }
          html += '<li>'+applyInline(esc(m[1]))+'</li>';
          continue;
        }

        closeOL(); closeUL();
        html += '<p>'+applyInline(esc(raw))+'</p>';
      }

      closeOL(); closeUL();
      return html || '<p></p>';
    }

    var vscode=acquireVsCodeApi();
    var chat=document.getElementById('chat');
    var modelSel=document.getElementById('model');
    var q=document.getElementById('q');
    var sendBtn=document.getElementById('send');
    var stopBtn=document.getElementById('stop');

    // ---- Free scroll: only auto-follow when user stays near bottom ----
    var autoFollow = true;
    function computeAutoFollow(){
      var nearBottom = (chat.scrollTop + chat.clientHeight) >= (chat.scrollHeight - 24);
      autoFollow = nearBottom;
    }
    chat.addEventListener('scroll', computeAutoFollow);
    function scrollToEnd(){ if(autoFollow) chat.scrollTop = chat.scrollHeight; }

    (function init(){
      var provided=${JSON.stringify(models)}; var selected=${JSON.stringify(selected)};
      if(provided&&provided.length){
        modelSel.innerHTML=provided.map(function(m){var s=m===selected?' selected':'';return '<option'+s+'>'+esc(m)+'</option>';}).join('');
      } else {
        modelSel.innerHTML='<option value="">(loading models…)</option>';
      }
      vscode.postMessage({type:'ready'});
      // If models still not injected, ask again a couple times.
      var tries=0; var iv=setInterval(function(){
        tries++; if(tries>6) { clearInterval(iv); return; }
        vscode.postMessage({ type: 'refreshModels' });
      }, 700);
      setTimeout(function(){ clearInterval(iv); }, 5000);
    })();

    var state='text', buf='';
    var textNode=null, textRaw='';
    var codeNode=null, codePre=null, codeGut=null, codeAccum='', codeLang='';
    var BT=String.fromCharCode(96), FENCE=BT+BT+BT;

    function fencePrefixAtEnd(s){
      var n=0,L=s.length;
      if (L>=1 && s.charCodeAt(L-1)===96) n=1;
      if (L>=2 && s.charCodeAt(L-1)===96 && s.charCodeAt(L-2)===96) n=2;
      return n;
    }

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
      textNode=null; textRaw='';
    }
    function updateGutter(){
      if(!codeGut) return;
      var n=(codeAccum.split('\\n').length)||1;
      var s=''; for(var i=1;i<=n;i++){ s+=i+(i===n?'':'\\n'); }
      codeGut.textContent=s;
    }
    function appendCode(seg){
      if(!seg) return;
      if(!codeNode) startCode(codeLang||'');
      seg = seg.replace(/[“”‘’•…]+/g, function(ch){ var map={"“":'"',"”":'"',"‘":"'","’":"'","•":"*","…":"..."}; return map[ch] || ch; });
      codeAccum+=seg; codeNode.textContent=codeAccum; updateGutter(); scrollToEnd();
    }
    function endCode(){ codeNode=null; codePre=null; codeGut=null; codeAccum=''; codeLang=''; }

    function processTextState(){
      var open = buf.indexOf(FENCE);
      if(open !== -1){
        var before = buf.slice(0, open);
        appendText(before);

        var j=open+FENCE.length;
        var nl=buf.indexOf('\\n', j);
        var header = (nl===-1) ? buf.slice(j) : buf.slice(j, nl);
        var lang = String(header||'').trim().split(/[\\s{]/)[0].toLowerCase();

        startCode(lang);

        if(nl===-1){
          buf=''; state='codeHeader'; return true;
        }
        buf = buf.slice(nl+1);
        state='code'; return true;
      }
      var hold = fencePrefixAtEnd(buf);
      if (buf.length - hold > 0){
        appendText(buf.slice(0, buf.length - hold));
        buf = buf.slice(buf.length - hold);
      }
      return false;
    }

    function processCodeHeaderState(){
      var nl=buf.indexOf('\\n');
      if(nl===-1) return false;
      buf = buf.slice(nl+1);
      state='code';
      return true;
    }

    function processCodeState(){
      var close = buf.indexOf(FENCE);
      if(close !== -1){
        appendCode(buf.slice(0, close));
        var after = buf.slice(close + FENCE.length);
        if(after.indexOf("\\r\\n")===0) after = after.slice(2);
        else if(after.indexOf("\\n")===0) after = after.slice(1);
        buf = after;
        endCode();
        state='text';
        return true;
      }
      var hold = fencePrefixAtEnd(buf);
      if (buf.length - hold > 0){
        appendCode(buf.slice(0, buf.length - hold));
        buf = buf.slice(buf.length - hold);
      }
      return false;
    }

    function processDelta(d){
      buf += d;
      for(;;){
        if(state==='text'){
          if(!processTextState()) break;
        } else if(state==='codeHeader'){
          if(!processCodeHeaderState()) break;
        } else {
          if(!processCodeState()) break;
        }
      }
    }

    function finalizeStream(){
      for(;;){
        if(state==='text'){
          if(buf){ appendText(buf); buf=''; }
          break;
        } else if(state==='codeHeader'){
          state='code';
        } else {
          var close = buf.indexOf(FENCE);
          if(close !== -1){
            appendCode(buf.slice(0, close));
            var after = buf.slice(close + FENCE.length);
            if(after.indexOf("\\r\\n")===0) after = after.slice(2);
            else if(after.indexOf("\\n")===0) after = after.slice(1);
            endCode();
            state='text';
            buf = after;
            continue;
          } else {
            if(buf){ appendCode(buf); buf=''; }
            endCode();
            state='text';
            continue;
          }
        }
      }
    }

    var streaming=false;
    function setStreaming(b){streaming=b;sendBtn.style.display=b?'none':'inline-block';stopBtn.style.display=b?'inline-block':'none';}

    function send(){
      if(streaming) return;
      var text=q.value.trim(); if(!text) return;
      var model=modelSel.value||''; q.value='';

      var user=document.createElement('div'); user.className='msg me';
      user.innerHTML='<div class="bubble md">'+renderMD(text)+'</div>'; chat.appendChild(user);

      state='text'; buf=''; textNode=null; textRaw=''; endCode();
      setStreaming(true);
      vscode.postMessage({ type:'ask', text, model });
      // follow only if you're already near bottom
      computeAutoFollow(); scrollToEnd();
    }

    q.addEventListener('keydown', function(e){ if(e.key==='Enter' && !e.shiftKey){ e.preventDefault(); send(); } });
    document.getElementById('send').addEventListener('click', send);
    document.getElementById('stop').addEventListener('click', function(){ vscode.postMessage({ type:'stop' }); });

    modelSel.addEventListener('change', function(){ vscode.postMessage({ type:'modelChanged', model:modelSel.value }); });
    q.addEventListener('input', function(){ q.style.height='auto'; q.style.height=Math.min(q.scrollHeight,160)+'px'; });

    // --- WORKING COPY BUTTON (no TS-only casts) ---
    document.addEventListener('click', function(e){
      var t = e.target;
      if(!t || !('classList' in t)) return;
      var el = t;
      if(el.classList.contains('copybtn')){
        var id=el.getAttribute('data-target'); if(!id) return;
        var node=document.getElementById(id); if(!node) return;
        var txt=node.textContent||'';
        if(navigator.clipboard && typeof navigator.clipboard.writeText==='function'){
          navigator.clipboard.writeText(txt).then(function(){
            var old=el.textContent; el.textContent='Copied'; el.classList.add('copied');
            setTimeout(function(){ el.textContent=old||'Copy'; el.classList.remove('copied'); }, 1200);
          }).catch(function(){
            var ta=document.createElement('textarea'); ta.value=txt; ta.style.position='fixed'; ta.style.left='-9999px'; document.body.appendChild(ta);
            ta.select(); try{ document.execCommand('copy'); }catch{} document.body.removeChild(ta);
          });
        }
      }
    });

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

    window.addEventListener('message', function(e){
      var msg=e.data||{};
      if(msg.type==='models'){
        var list=msg.models||[], sel=msg.selected||'';
        if(list.length){
          modelSel.innerHTML=list.map(function(m){var s=m===sel?' selected':''; return '<option'+s+'>'+esc(m)+'</option>';}).join('');
        } else {
          modelSel.innerHTML='<option value="">(no models found – is Ollama running on localhost:11434?)</option>';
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

// ------------------------------- Chat host ------------------------------------
async function openChatPanel(context: vscode.ExtensionContext) {
  const panel = vscode.window.createWebviewPanel(
    'argonChat',
    'Argon Ollama Chat',
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    { enableScripts: true, retainContextWhenHidden: true }
  );

  const nonce = getNonce();
  const csp = panel.webview.cspSource;

  void ensureIndex(context);

  const selected = currentModel(context) || '';
  panel.webview.html = getHtml({ nonce, csp, models: [], selected });

  (async () => {
    try {
      const { models } = await autodetectEndpointAndModels(context);
      if (!currentModel(context) && models.length) setCurrentModel(context, models[0]);
      panel.webview.postMessage({
        type: 'models',
        models,
        selected: currentModel(context)
      });
    } catch {}
  })();

  let cancel: (() => void) | null = null;
  const history: ChatTurn[] = [];

  panel.webview.onDidReceiveMessage(async (msg) => {
    if (msg?.type === 'ready') {
      (async () => {
        const { models } = await autodetectEndpointAndModels(context).catch(() => ({ models: [] }));
        if (!currentModel(context) && models.length) setCurrentModel(context, models[0]);
        panel.webview.postMessage({
          type: 'models',
          models,
          selected: currentModel(context)
        });
      })();
      return;
    }

    if (msg?.type === 'ask') {
      const { text, model } = msg;
      if (model) setCurrentModel(context, model);

      let gathered = await gatherFromAdjacent(panel);
      if (!gathered.contextBlock) gathered = await gatherFallback(context, text);

      const prompt = buildChatPrompt(history, text, gathered.contextBlock);

      let stopped = false;
      cancel = () => {
        stopped = true;
        panel.webview.postMessage({ type: 'end' });
      };

      history.push({ role: 'user', content: text });

      let assistantAccum = '';
      try {
        let lastErr: any = null;
        const modelToUse = model || currentModel(context);
        const ep = getActiveEndpoint(context);
        for (const numCtx of CTX_CANDIDATES) {
          try {
            const body = { model: modelToUse, prompt, stream: true, options: { ...baseGenOptions(4096), num_ctx: numCtx } };
            const u = new URL(`${ep}/api/generate`);
            const mod = u.protocol === 'https:' ? https : http;
            await new Promise<void>((resolve, reject) => {
              const req = mod.request(
                {
                  method: 'POST',
                  hostname: u.hostname,
                  port: u.port || (u.protocol === 'https:' ? 443 : 80),
                  path: u.pathname + u.search,
                  headers: { 'content-type': 'application/json' },
                  agent: agentFor(u)
                },
                (res) => {
                  if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
                    reject(new Error(`HTTP ${res.statusCode}`));
                    res.resume(); return;
                  }
                  res.setEncoding('utf8');
                  res.on('data', (chunk: string) => {
                    try {
                      const parts = chunk.split('\n');
                      for (const p of parts) {
                        const s = p.trim();
                        if (!s) continue;
                        const j = JSON.parse(s);
                        const delta = j?.response ?? '';
                        if (stopped) return;
                        if (delta) {
                          assistantAccum += delta;
                          panel.webview.postMessage({ type: 'chunk', text: delta });
                        }
                      }
                    } catch {}
                  });
                  res.on('end', resolve);
                }
              );
              req.on('error', reject);
              req.write(Buffer.from(JSON.stringify(body), 'utf8'));
              req.end();
            });
            lastErr = null;
            break; // streamed OK
          } catch (e) {
            lastErr = e;
          }
        }
        if (lastErr) throw lastErr;
      } catch (e: any) {
        panel.webview.postMessage({
          type: 'error',
          text: `Request failed: ${e?.message ?? e}`
        });
      } finally {
        if (assistantAccum.trim())
          history.push({ role: 'assistant', content: assistantAccum });
        panel.webview.postMessage({
          type: 'sourcesReplace',
          sources: gathered.citations
        });
        panel.webview.postMessage({ type: 'end' });
        cancel = null;
      }
    } else if (msg?.type === 'stop' && cancel) {
      cancel();
      cancel = null;
    } else if (msg?.type === 'modelChanged') {
      setCurrentModel(context, msg.model);
    } else if (msg?.type === 'refreshModels') {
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

// -------------------------------- Helpers -------------------------------------
function getNonce() {
  const chars =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let v = '';
  for (let i = 0; i < 16; i++)
    v += chars.charAt(Math.floor(Math.random() * chars.length));
  return v;
}
