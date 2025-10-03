// src/extension.ts
// ACECodex VS Code Extension (fast inline + vertical chat)
//
// Additions in this revision:
// - Toggle to include/exclude active editor file as chat context (persisted in `ace.importEditorContext`).
// - File chip (small width, filename only) beside model selector when inclusion is ON.
// - Composer auto-expands up to 8 lines; resets after send. When file is included, bar height increases symmetrically.
// - Settings menu: checkbox "Include active file" + "Clear Chat".
// - Live chip updates on active editor / visible range change.
// - Model switching: stop previous model via CLI and warm new model.
// - **UI:** single floating button INSIDE the composer. It shows an arrow (send) when idle and a stop square during streaming.
// - Keeps robust inline completion behavior & repo indexing.

import * as vscode from 'vscode';
import { XYZ } from './utils';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import * as path from 'node:path';
import * as os from 'node:os';

type InlineMode = 'line' | 'block';


const pExecFile = promisify(execFile);

// ------------------------------- Logging ---------------------------------------
const out = vscode.window.createOutputChannel('ACE-Codex');
const info = (m: string) => out.appendLine(`[INFO] ${m}`);

// Keep-alive agents (reduce latency)
const HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 8 });
const HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 8 });

// -------------------------------- Config --------------------------------------
const CFG = {
  endpoint: () =>
    vscode.workspace.getConfiguration('ace').get<string>('endpoint') ??
    'http://localhost:11434',
  configuredModel: () =>
    vscode.workspace.getConfiguration('ace').get<string>('model') ?? '',
  temperature: () =>
    vscode.workspace.getConfiguration('ace').get<number>('temperature') ??
    0.2,
  topK: () =>
    vscode.workspace.getConfiguration('ace').get<number>('topK') ?? 40,
  topP: () =>
    vscode.workspace.getConfiguration('ace').get<number>('topP') ?? 0.9,

  // ---------- Inline mode / budgets ----------
  completionMode: () =>
    (vscode.workspace.getConfiguration('ace').get<'line'|'block'>('completionMode')) ?? 'line',
  inlineBlockNumPredict: () =>
    vscode.workspace.getConfiguration('ace').get<number>('inlineBlockNumPredict') ?? 256,
  inlineBlockMaxLines: () =>
    vscode.workspace.getConfiguration('ace').get<number>('inlineBlockMaxLines') ?? 32,

  // ---------- SPEED TUNING ----------
  debounceMs: () =>
    vscode.workspace.getConfiguration('ace').get<number>('debounceMs') ?? 40,

  // ---------- Repo search (chat context) ----------
  indexMaxFiles: () =>
    vscode.workspace.getConfiguration('ace').get<number>('indexMaxFiles') ??
    2500,
  indexChunkChars: () =>
    vscode.workspace
      .getConfiguration('ace')
      .get<number>('indexChunkChars') ?? 2000,
  excludeGlobs: () =>
    vscode.workspace
      .getConfiguration('ace')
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
    vscode.workspace.getConfiguration('ace').get<number>('inlineMinChars') ??
    1,
  inlineNumPredict: () =>
    vscode.workspace
      .getConfiguration('ace')
      .get<number>('inlineNumPredict') ?? 96,
  inlineCtxCandidates: () =>
    (vscode.workspace
      .getConfiguration('ace')
      .get<number[]>('inlineCtxCandidates') ?? [128_000, 65_536, 32_768, 16_384, 8_192, 4_096]) as number[],

  // -------- New: Import editor context toggle --------
  importEditorContext: () =>
    vscode.workspace.getConfiguration('ace').get<boolean>('importEditorContext') ?? true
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

const GS_SELECTED_MODEL_KEY = 'ace.selectedModel';
const GS_ACTIVE_ENDPOINT_KEY = 'ace.activeEndpoint';
let activeEndpoint: string | null = null;

let statusItem: vscode.StatusBarItem | undefined;

// -------------------------------- HTTP helpers --------------------------------
function httpMod(u: URL) {
  return u.protocol === 'https:' ? https : http;
}
function agentFor(u: URL) {
  return u.protocol === 'https:' ? HTTPS_AGENT : HTTP_AGENT;
}

function applyBaseIndent(text: string, editor: vscode.TextEditor): string {
  const pos = editor.selection.active;
  const lineText = editor.document.lineAt(pos.line).text;

  // leading whitespace of the current line (tabs/spaces preserved)
  const leading = (lineText.match(/^\s*/) || [''])[0];

  if (!leading) return text;

  const lines = text.split('\n');

  // If cursor is within the indentation, VS Code would insert at column = pos.character,
  // which is still inside the indent block. In that case we must prefix the FIRST line too.
  const shouldPrefixFirstLine = pos.character <= leading.length;

  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length === 0) continue; // keep blank lines empty
    if (i === 0 && !shouldPrefixFirstLine) continue; // first line already starts at cursor column
    lines[i] = leading + lines[i];
  }

  return lines.join('\n');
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
  list.push('/opt/homebrew/bin/ollama');
  list.push('/usr/local/bin/ollama');
  list.push('/usr/bin/ollama');
  list.push('/opt/ollama/bin/ollama');
  list.push('ollama');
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

// Stop a running model via CLI (best-effort)
async function cliStopModel(name: string): Promise<void> {
  if (!name) return;
  try {
    const exe = os.platform() === 'win32' ? 'ollama.exe' : 'ollama';
    await pExecFile(exe, ['stop', name], { timeout: 4000 }).catch(() => void 0);
    info(`Requested stop for model "${name}" via CLI`);
  } catch (e: any) {
    info(`Stop model error (ignored): ${e?.message ?? e}`);
  }
}

// Warm a model through the API
async function apiWarmModel(ctx: vscode.ExtensionContext, model: string): Promise<void> {
  if (!model) return;
  const ep = getActiveEndpoint(ctx);
  try {
    await postJsonNoTimeout(`${ep}/api/generate`, {
      model,
      prompt: ' ',
      stream: false,
      options: { ...baseGenOptions(1), num_ctx: 4096 }
    });
    info(`Warmed model "${model}" via API.`);
  } catch (e: any) {
    info(`Warm model failed (non-fatal): ${e?.message ?? e}`);
  }
}

// Readiness checks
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

// --------- Completion helpers ---------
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
      if ((signal as any)?.aborted) break;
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
  const uri = vscode.Uri.joinPath(ctx.globalStorageUri, 'ace-index.json');
  await vscode.workspace.fs.createDirectory(ctx.globalStorageUri);
  await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(idx)));
}
async function readIndex(
  ctx: vscode.ExtensionContext
): Promise<IndexData | null> {
  try {
    const uri = vscode.Uri.joinPath(ctx.globalStorageUri, 'ace-index.json');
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
    file: relFromRootOrName(root, ed.document.uri),
    lines: [startLine + 1, endLine + 1],
    text,
    score: 1
  };
}
async function gatherFromAdjacent(panel: vscode.WebviewPanel): Promise<{ citations: Citation[]; contextBlock: string; file?: string }> {
  const ed = editorBeside(panel) ?? vscode.window.activeTextEditor;
  if (!ed) return { citations: [], contextBlock: '' };
  const s = visibleSnippetFromEditor(ed);
  const clip = (u: string) => (u.length > 1200 ? u.slice(0, 1200) + '\n…' : u);
  const ctxText = `[1] ${s.file}:${s.lines[0]}-${s.lines[1]}\n${clip(s.text)}`;
  return { citations: [{ id: 1, file: s.file, lines: s.lines }], contextBlock: `Active editor context:\n${ctxText}`, file: s.file };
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
    vscode.commands.registerCommand('ace.openOllamaPanel', () =>
      openChatPanel(context)
    ),
  );

  statusItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    1
  );
  statusItem.name = 'ACE-Codex';
  statusItem.tooltip = `ACE-Codex chat & inline completion
Mode: ${CFG.completionMode()}`;
  statusItem.command = 'ace.openOllamaPanel';
  refreshStatusBar(context);
  context.subscriptions.push(statusItem);

  // ALL languages (file + untitled)
  const selector: vscode.DocumentSelector = [{ scheme: 'file' }, { scheme: 'untitled' }];
  context.subscriptions.push(
    vscode.languages.registerInlineCompletionItemProvider(
      selector,
      new ACECodexInlineCompletionProvider(context)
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
        await apiWarmModel(context, models[0]);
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
  statusItem.text = m ? `$(sparkle) ACE-Codex: ${m} @ ${host}` : `$(sparkle) ACE-Codex @ ${host}`;
  statusItem.tooltip = `ACE-Codex chat & inline completion
Mode: ${CFG.completionMode()}`;
  statusItem.show();
}

// ---------------------- Inline Completion Provider ----------------------------
class ACECodexInlineCompletionProvider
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
  new vscode.InlineCompletionItem(cleaned1, replaceRange)
]);


    }

    // Allow on blank lines; otherwise gate on inlineMinChars
    const lineText = doc.lineAt(pos.line).text;
    const left = lineText.slice(0, pos.character);
    const wholeLineBlank = lineText.trim().length === 0;
    if (!wholeLineBlank && left.trim().length < CFG.inlineMinChars()) {
      return;
    }

    // Debounce automatic triggers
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

    // MODE-AWARE
    const mode = CFG.completionMode();
    let firstPredict = CFG.inlineNumPredict();
    if (mode === 'block') {
      firstPredict = Math.max(CFG.inlineBlockNumPredict(), wholeLineBlank ? 512 : 256);
    } else {
      firstPredict = wholeLineBlank ? Math.max(CFG.inlineNumPredict(), 120) : CFG.inlineNumPredict();
    }

  const { prompt, suffix, cacheId, lang, currentLeft } =
  buildWholeFileLinePrompt(this.ctx, doc, pos, wholeLineBlank, false, mode);



    if (token.isCancellationRequested) return;

const shapeOut = (raw: string) =>
  mode === 'block'
    ? shapeInlineOutputBlock(raw, suffix, lang, currentLeft, pos.character)
    : shapeInlineOutput(raw, suffix, lang, currentLeft, pos.character);


function shapeInlineOutput(
  raw: string,
  suffix: string,
  lang: string,
  currentLeft: string,
  cursorCol: number

) {
  // Keep it simple and safe for single-line suggestions
  let text = (raw || '')
    .replace(/^```[\w-]*\s*/g, '')
    .replace(/```$/g, '')
    .replace(/\r/g, '')
    .replace(/^\s+/, '');

      text = normalizeOddSpaces(text);

  // kill any accidental newlines; line mode must not insert a newline
  const nl = text.indexOf('\n');
  if (nl >= 0) text = text.slice(0, nl);

    text = text.replace(/^\s+/, ''); // trim accidental leading ws
  text = normalizeWeirdQuotes(text);

  // De-dup echoed characters that already exist to the right of the cursor (same-line)
  // trimOverlapWithSuffix is already defined in your file
  text = stripEcho(currentLeft, text);

    text = normalizeBoundarySpaces(currentLeft, text);

  text = trimOverlapWithSuffix(text, suffix);

  return text.trimEnd();
}


    // Try cache first
    const hit = INLINE_CACHE.get(cacheId);
    const now = Date.now();
    if (hit && now - hit.at < INLINE_CACHE_TTL_MS) {
      const cleaned = shapeOut(hit.text);
      if (cleaned) {
        const overlapLen = computeOverlapLen(cleaned, suffix);
        const replaceEnd = doc.positionAt(doc.offsetAt(pos) + overlapLen);
        const replaceRange = new vscode.Range(pos, replaceEnd);
        return new vscode.InlineCompletionList([
          new vscode.InlineCompletionItem(cleaned, replaceRange)
        ]);
      }

    }

    // Pass 1: strict
    const stopsPass1 = (mode === 'line' && !wholeLineBlank) ? buildStopsForInline() : undefined;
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
      const cleaned1 = shapeOut(raw1);
      if (cleaned1) {
        const overlapLen = computeOverlapLen(cleaned1, suffix);
        const replaceEnd = doc.positionAt(doc.offsetAt(pos) + overlapLen);
        const replaceRange = new vscode.Range(pos, replaceEnd);
        return new vscode.InlineCompletionList([
          new vscode.InlineCompletionItem(cleaned1, replaceRange)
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
        Math.max(firstPredict, mode === 'block' ? 196 : 144),
        undefined,
        CFG.inlineCtxCandidates()
      );
      INLINE_CACHE.set(cacheId, { at: now, text: raw2 });
      const cleaned2 = shapeOut(raw2);
      if (cleaned2) {
        const overlapLen = computeOverlapLen(cleaned2, suffix); // ← correct
        const replaceEnd = doc.positionAt(doc.offsetAt(pos) + overlapLen);
        const replaceRange = new vscode.Range(pos, replaceEnd);
        return new vscode.InlineCompletionList([
          new vscode.InlineCompletionItem(cleaned2, replaceRange)
        ]);
      }


    } catch (e: any) {
      const msg = String(e?.message ?? e ?? '');
      if (!controller.signal.aborted && !/aborted/i.test(msg)) {
        info(`Inline pass2 failed: ${msg}`);
      }
    }
    if (controller.signal.aborted) return;

    // Pass 3: last-try
    try {
      const raw3 = await generateNoTimeoutWithCtxFallback(
        this.ctx,
        prompt,
        currentModel(this.ctx),
        controller.signal,
        Math.max(firstPredict, mode === 'block' ? 256 : 196),
        undefined,
        CFG.inlineCtxCandidates()
      );
      INLINE_CACHE.set(cacheId, { at: now, text: raw3 });
      const cleaned3 = shapeOut(raw3);
      if (cleaned3) {
        const overlapLen = computeOverlapLen(cleaned3, suffix); // ← correct
        const replaceEnd = doc.positionAt(doc.offsetAt(pos) + overlapLen);
        const replaceRange = new vscode.Range(pos, replaceEnd);
        return new vscode.InlineCompletionList([
          new vscode.InlineCompletionItem(cleaned3, replaceRange)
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
  aggressive: boolean,
  mode: InlineMode
): {
  prompt: string;
  suffix: string;
  cacheId: string;
  lang: string;
  currentLeft: string;
} {

  const lang = doc.languageId;

  const fullText = doc.getText();
  const offset = doc.offsetAt(pos);
  const withCursor =
    fullText.slice(0, offset) + CURSOR_MARK + fullText.slice(offset);

  const currentLine = doc.lineAt(pos.line).text;
  const currentLeft = currentLine.slice(0, pos.character);

  const endLine = new vscode.Position(pos.line, currentLine.length);
  const suffixRange = new vscode.Range(pos, endLine);
  const suffixLine = doc.getText(suffixRange);

  const tailRange = new vscode.Range(pos, doc.positionAt(fullText.length));
  const suffix = (mode === 'block') ? doc.getText(tailRange) : suffixLine;



  let prevNonEmpty = '';
  for (let L = pos.line - 1; L >= Math.max(0, pos.line - 12); L--) {
    const t = doc.lineAt(L).text;
    if (t.trim().length > 0) { prevNonEmpty = t; break; }
    
  }
  
let system, user;

  if (mode === 'block') {
    system =
      `You are a ${lang} code completion engine. ` +
      `You will receive the ENTIRE file with a cursor marker ${CURSOR_MARK}. ` +
      `Generate the COMPLETE logical code block that would follow at the cursor position. ` +
      `Maintain consistent indentation with the surrounding code. ` +
      `Complete ALL necessary lines to form a coherent code unit (entire functions, loops, conditions, etc.). ` +
      `Do not include any explanations, comments (unless they were already in the code), or any other text. ` +
      `Include all necessary code structure (braces, indentation, etc.) and ensure it's a complete logical unit.`;

    // Add Python-specific instructions
    if (lang === 'python') {
      system += 
        '\n• For Python, ensure proper indentation with 4 spaces per level' +
        '\n• Include complete function definitions with proper colon placement' +
        '\n• Always complete the entire logical block including function calls if appropriate' +
        '\n• NEVER add explanations or comments after the code';
    }

    user =
      `LANGUAGE: ${lang}\n` +
      (prevNonEmpty ? `PREVIOUS NON-EMPTY LINE: ${prevNonEmpty}\n` : '') +
      `TASK: Output ONLY the code that would logically follow at ${CURSOR_MARK}. Do not include any explanations, comments (unless they were in the original code), or any other text. Include all necessary code to form a complete logical unit.\n` +
      (aggressive
        ? `AGGRESSIVE MODE: If unsure, provide a reasonable code block that could follow. Still, do not include any explanations.\n`
        : ``) +
      (wholeLineBlank
        ? `NOTE: The current line is empty. Propose a complete code structure.\n`
        : ``) +
      (suffix ? `UPCOMING TEXT ON THIS LINE (do not duplicate):\n${suffix}\n` : '') +
      `---\nFILE CONTENTS WITH CURSOR:\n${withCursor}`;

} else {
  system =
    `You are a ${lang} code completion engine. ` +
    `You will receive the ENTIRE file with a cursor marker ${CURSOR_MARK}. ` +
    `Return only the characters needed to complete the CURRENT LINE after the cursor. ` +
    `No backticks. No explanations. Do not repeat characters already before the cursor, ` +
    `and do not duplicate text that already exists after the cursor on the same line.`;

  user =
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
}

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
// --- Helper utilities (clean, single definitions) ---

// Left-side echo remover: drop any prefix of suggestion that repeats the *end* of what's on the left
function stripEcho(left: string, suggestion: string): string {
  if (!left || !suggestion) return suggestion;
  const max = Math.min(128, left.length, suggestion.length);
  for (let k = max; k > 0; k--) {
    const suf = left.slice(-k);
    if (suggestion.startsWith(suf)) return suggestion.slice(k);
  }
  return suggestion;
}

// Normalize curly quotes/bullets/dashes to plain ASCII
function normalizeWeirdQuotes(s: string): string {
  if (!s) return s;
  return s.replace(/[“”]/g, '"')
          .replace(/[‘’]/g, "'")
          .replace(/[•]/g, '*')
          .replace(/[…]/g, '...')
          .replace(/[–—]/g, '-');
}

// Replace odd/unicode whitespace (NBSP, thin spaces, etc.) with normal spaces
function normalizeOddSpaces(s: string): string {
  if (!s) return s;
  return s.replace(/[\u00A0\u2000-\u200B\u202F\u205F\u3000]/g, ' ');
}

// Clean boundary spaces at the join between already-typed text (left) and suggestion
// - compress any run of leading spaces in the suggestion
// - keep exactly one space only if the left side doesn't already end with whitespace
function normalizeBoundarySpaces(left: string, sug: string): string {
  if (!sug) return sug;
  sug = normalizeOddSpaces(sug);
  const m = sug.match(/^[ \t]+/);
  if (m) {
    const leftEndsWithWS = /\s$/.test(left);
    const keep = leftEndsWithWS ? '' : ' ';
    sug = keep + sug.slice(m[0].length);
  }
  return sug;
}

// Keep your existing definitions of:
//   - trimOverlapWithSuffix(s: string, suf: string): string
//   - computeOverlapLen(s: string, suf: string): number
// (Do NOT duplicate them here if you already have them.)

function trimOverlapWithSuffix(s: string, suf: string): string {
  if (!s || !suf) return s;
  const n = Math.min(s.length, suf.length);
  let i = 0;
  while (i < n && s.charCodeAt(i) === suf.charCodeAt(i)) i++;
  return s.slice(i);
}

function computeOverlapLen(s: string, suf: string): number {
  if (!s || !suf) return 0;
  const n = Math.min(s.length, suf.length);
  let i = 0;
  while (i < n && s.charCodeAt(i) === suf.charCodeAt(i)) i++;
  return i;
}

function shapeInlineOutputBlock(
  raw: string,
  suffix: string,       // use the real suffix
  lang: string,
  currentLeft: string,  // keep signature aligned with callers
  cursorCol: number

) {
  // Local, self-contained de-dup helper — avoids missing-symbol issues
  const trimOverlapWithSuffix = (s: string, suf: string): string => {
    if (!s || !suf) return s;
    const n = Math.min(s.length, suf.length);
    let i = 0;
    // drop any prefix of s that exactly matches the start of suf
    while (i < n && s.charCodeAt(i) === suf.charCodeAt(i)) i++;
    return s.slice(i);
  };

  let text = (raw || '')
    // strip fenced code blocks like ```ts ... ```
    .replace(/^```[\w-]*\s*/g, '')
    .replace(/```$/g, '');

  // Remove any explanations that might be present
  const explanationPatterns = [
    /Explanation:.*$/s,
    /# Explanation:.*$/s,
    /# Note:.*$/s,
    /# Example usage:.*$/s
  ];
  for (const pattern of explanationPatterns) {
    text = text.replace(pattern, '');
  }

// Normalize leading/trailing whitespace and line endings
text = text.replace(/^\s*[\r\n]+/, '').replace(/\r/g, '');
text = normalizeOddSpaces(text);
text = normalizeWeirdQuotes(text);

// Handle half-typed token at the cursor boundary and fix boundary spaces
text = stripEcho(currentLeft, text);
text = normalizeBoundarySpaces(currentLeft, text);

if (lang === 'python') {
  // Format Python code first
  // Format Python code first
  text = formatPythonCode(text);

  // Apply base indentation correctly
  const baseIndent = (currentLeft.match(/^\s*/) || [''])[0];
  if (baseIndent) {
    const linesArr = text.split('\n');

    // 1) First line: do NOT add baseIndent again (caret is already after it).
    //    Also trim any accidental leading whitespace the model produced.
    if (linesArr.length > 0) {
      linesArr[0] = linesArr[0].replace(/^\s+/, '');
    }

    // 2) Subsequent lines: ensure they start with baseIndent.
    for (let i = 1; i < linesArr.length; i++) {
      const line = linesArr[i];
      if (line.length === 0) continue; // keep blank lines blank
      const lineIndent = (line.match(/^\s*/) || [''])[0];
      if (!lineIndent.startsWith(baseIndent)) {
        linesArr[i] = baseIndent + line.trimStart();
      }
    }

    text = linesArr.join('\n');
  }


} else {
  // For other languages, balance incomplete trailing structures
  const lines = text.split('\n');
  const balanced = balanceCodeStructure(lines.join('\n'));

  const maxLines = CFG.inlineBlockMaxLines();
  if (lines.length > maxLines) {
    text = lines.slice(0, maxLines).join('\n');
    // Rebalance after truncation
    text = balanceCodeStructure(text);
  } else {
    text = balanced;
  }
}

// De-dup any echoed prefix against what's already ahead of the cursor
text = trimOverlapWithSuffix(text, suffix);

return text.trimEnd();

}



function formatPythonCode(code: string): string {
  const lines = code.split('\n');
  const formattedLines: string[] = [];
  let indentLevel = 0;
  let inMultilineString = false;
  let multilineToken = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmedLine = line.trim();

    if (!trimmedLine) {
      formattedLines.push('');
      continue;
    }

    // Handle multiline strings
    if (inMultilineString) {
      formattedLines.push(line); // Keep original indentation in strings
      if (trimmedLine.includes(multilineToken)) {
        const cnt = (trimmedLine.match(new RegExp(multilineToken, 'g')) || []).length;
        if (cnt % 2 === 1) {
          inMultilineString = false;
          multilineToken = '';
        }
      }
      continue;
    }

    // Check for multiline string start
    if (trimmedLine.startsWith(`"""`) || trimmedLine.startsWith(`'''`)) {
      inMultilineString = true;
      multilineToken = trimmedLine.slice(0, 3);
      formattedLines.push('    '.repeat(indentLevel) + trimmedLine);
      if (trimmedLine.length >= 6 && trimmedLine.endsWith(multilineToken) && trimmedLine !== multilineToken) {
        inMultilineString = false;
        multilineToken = '';
      }
      continue;
    }

    // Handle dedent keywords
    if (trimmedLine.startsWith('elif ') || 
        trimmedLine.startsWith('else:') || 
        trimmedLine.startsWith('except ') || 
        trimmedLine.startsWith('except:') ||
        trimmedLine.startsWith('finally:')) {
      indentLevel = Math.max(0, indentLevel - 1);
    }

    // For the first line, preserve any existing indentation
    if (i === 0 && line.startsWith(' ')) {
      formattedLines.push(line);
    } else {
      formattedLines.push('    '.repeat(indentLevel) + trimmedLine);
    }

    // Increase indent after colons
    if (trimmedLine.endsWith(':') && 
        !trimmedLine.startsWith('#') && 
        !trimmedLine.startsWith('"""') && 
        !trimmedLine.startsWith("'''")) {
      indentLevel += 1;
    }
    
    // Decrease indent after return/break/continue/pass
    if (trimmedLine === 'return' || 
        trimmedLine.startsWith('return ') ||
        trimmedLine === 'break' || 
        trimmedLine === 'continue' ||
        trimmedLine === 'pass') {
      indentLevel = Math.max(0, indentLevel - 1);
    }
  }

  return formattedLines.join('\n');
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
function getHtml({
  nonce,
  csp,
  models,
  selected,
  completionMode,
  includeFile,
  activeFileName
}: {
  nonce: string;
  csp: string;
  models: string[];
  selected: string;
  completionMode: 'line' | 'block';
  includeFile: boolean;
  activeFileName: string | null;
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
  <title>ACE-Codex</title>
  <style nonce="${nonce}">
    :root{
      --bg: var(--vscode-editor-background);
      --fg: var(--vscode-editor-foreground);
      --muted: var(--vscode-descriptionForeground);
      --panel: var(--vscode-editorWidget-background);
      --border: var(--vscode-editorWidget-border);

      /* Bubble colors (outer = darker, inner = lighter) */
      --bubble-outer: #1a1e28;
      --bubble-inner: #202636;

      --btn: var(--vscode-button-background);
      --btn-fg: var(--vscode-button-foreground);
      --input-bg: var(--vscode-input-background);
      --input-fg: var(--vscode-input-foreground);
      --input-border: var(--vscode-input-border);

      --bubble-user-outer: rgba(88,101,242,.95);
      --bubble-user-inner: rgba(88,101,242,.92);

      --code-bg: #0f111a;
      --code-fg: #e6edf3;
      --code-border: rgba(255,255,255,.10);
      --code-shadow: 0 6px 18px rgba(0,0,0,.35);
      --gutter-fg: rgba(230,237,243,.45);
    }
    *{box-sizing:border-box}
    html,body{height:100%}
    body{margin:0;background:var(--bg);color:var(--fg);display:flex;justify-content:center;min-height:100vh;}
    .container{width:100%;max-width:960px;display:flex;flex-direction:column;height:100vh;position:relative;}

    #chat{
      flex:1; overflow-y:auto; overflow-x:hidden; padding:16px;
      background:var(--panel); border-bottom:1px solid var(--border); white-space:normal;
    }

    .msg{display:block; margin:10px 0;}
    .me{display:flex; justify-content:flex-end;}
    .bot{display:flex; justify-content:flex-start;}

    .bubble{
      padding:10px 12px; border-radius:14px; max-width:820px;
      box-shadow:0 1px 0 rgba(0,0,0,.08);
      overflow-wrap:anywhere; word-break:break-word;
      background:var(--bubble-inner); border:1px solid var(--bubble-outer);
    }
    .me .bubble{
      background:var(--bubble-user-inner); border:1px solid var(--bubble-user-outer); color:#fff;
    }

    .md { line-height:1.6; }
    .md p{margin:.6em 0; white-space:pre-line;} /* preserve single \n as visual line breaks */
    .md h1,.md h2,.md h3{margin:.8em 0 .4em 0}
    .md h1{font-size:1.35rem}
    .md h2{font-size:1.2rem}
    .md h3{font-size:1.05rem}
    .md ul,.md ol{margin:.4em 0 .6em 1.1em;padding-left:1.1em}
    .md li{margin:.25em 0}
    .md a{color:inherit;text-decoration:underline dotted}
    .md :not(pre)>code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;background:rgba(127,127,127,.12);padding:0 .35em;border-radius:4px}
    /* Markdown tables */
    .md table{border-collapse:collapse;width:100%;margin:.6em 0}

    .md thead th{background:rgba(127,127,127,.12)}
    .md th,.md td{border:1px solid var(--code-border);padding:.4em .6em;text-align:left;vertical-align:top}

    .codewrap{position:relative;border:1px solid var(--code-border);border-radius:12px;background:var(--code-bg);color:var(--code-fg);box-shadow:var(--code-shadow);overflow:hidden;max-width:100%;display:block;}
    .codehdr{display:flex;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid var(--code-border);background:transparent;}
    .hdr-left{display:flex;gap:6px;align-items:center;}
    .tag{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;opacity:.85;border:1px solid var(--code-border);padding:2px 8px;border-radius:999px;letter-spacing:.2px;}
    .codeactions{display:flex;gap:6px}
    .copybtn{height:26px;padding:0 10px;border-radius:6px;border:1px solid var(--code-border);background:transparent;color:var(--code-fg);cursor:pointer;opacity:.95;}
    .copybtn:hover{opacity:1}

    .codegrid{display:grid;grid-template-columns:max-content 1fr;}
    .gutter{
      user-select:none;color:var(--gutter-fg);padding:14px 10px 14px 12px;border-right:1px solid var(--code-border);
      white-space:pre;text-align:right;min-width:2.5em;background:var(--code-bg);overflow:hidden;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.8px;line-height:1.45;letter-spacing:.2px;
    }
       .codewrap code{
      display:block;
      font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;
      font-size:12.8px;
      line-height:1.45;
      letter-spacing:.2px;
      tab-size:4;
      color:var(--code-fg);
      /* kill the inner grey bubble completely */
      background:none !important;
      padding:0 !important;
      border-radius:0 !important;
      box-shadow:none !important;
    }


    #bar{position:sticky;bottom:0;z-index:2;background:linear-gradient(180deg,rgba(0,0,0,0) 0%,var(--bg) 40%);padding:14px 10px;}
    .bar-inner{
      display:flex; flex-direction:column; gap:8px;
      background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:10px;
    }
    .bar-row{ display:flex; gap:8px; align-items:center; }
    #model{min-width:160px; max-width:210px; height:30px; background:var(--input-bg); color:var(--input-fg); border:1px solid var(--input-border); border-radius:8px; padding:0 8px;}
    .file-chip{
      max-width:200px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
      padding:4px 10px; border-radius:999px; border:1px solid var(--border);
      background:var(--bg); color:var(--fg); font-size:12px;
      display:none;
    }

    .composer{ position:relative; flex:1; }
    #q{
      width:100%;
      min-height:40px;
      max-height:calc(var(--lineH, 20px) * 8 + 12px);
      resize:none;
      background:var(--input-bg); color:var(--input-fg); border:1px solid var(--input-border); border-radius:10px;
      padding:10px 48px 10px 12px;
      line-height:var(--lineH, 20px); white-space:pre-wrap; overflow-wrap:anywhere;
      overflow-y:hidden;
      scrollbar-width: none;
    }
    #q.showbars{ overflow-y:auto; scrollbar-width: thin; }
    #q::-webkit-scrollbar{ width:0; height:0; }
    #q.showbars::-webkit-scrollbar{ width:8px; height:8px; }
    #q.showbars::-webkit-scrollbar-thumb{ background:var(--border); border-radius:8px; }

    #go{
      position:absolute; right:8px; bottom:8px;
      width:34px; height:34px; border-radius:999px;
      display:flex; align-items:center; justify-content:center;
      border:1px solid var(--border); background:var(--btn); color:var(--btn-fg);
      cursor:pointer; user-select:none; font-size:16px; line-height:1;
    }
    #go.stop{
      background:var(--vscode-button-secondaryBackground);
      color:var(--vscode-button-secondaryForeground);
    }

    .sources{margin:8px 0 0 0; padding:8px 10px; border-left:3px solid var(--code-border); color:var(--gutter-fg); font-size:12.5px; display:block;}

    .gear-wrap{ position:absolute; top:10px; right:10px; z-index:3; }
    .icon-btn{ height:32px; padding:0 10px; border-radius:8px; border:1px solid var(--border); background:var(--panel); color:var(--fg); cursor:pointer; }
    .settings-menu{ position:absolute; top:40px; right:0; background:var(--panel); border:1px solid var(--border); border-radius:10px; padding:8px 10px; min-width:240px; box-shadow:0 8px 24px rgba(0,0,0,.18); }
    .menu-title{ font-weight:600; margin-bottom:6px; }
    .menu-row{ display:flex; gap:8px; align-items:center; padding:6px 0; }
    .menu-sep{ height:1px; background:var(--border); margin:8px 0; }

    /* Thinking dropdown (no bubble) */
    .think{ margin:8px 0; }
    .think > summary{
      list-style:none; cursor:pointer; user-select:none; color:var(--muted); outline:none;
      padding:6px 8px; border:1px dashed var(--border); border-radius:8px; background:transparent;
    }
    .think > summary::-webkit-details-marker{ display:none; }
    .think .think-body{
      margin-top:6px; padding:10px 12px; border-radius:8px; border:1px dashed var(--border);
      color:var(--muted); opacity:.75; font-style:italic; white-space:pre-wrap; overflow-wrap:anywhere;
      background:transparent;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="gear-wrap">
      <button id="settingsBtn" title="Settings" class="icon-btn" aria-label="Settings">⚙</button>
      <div id="settingsMenu" class="settings-menu" style="display:none">
        <div class="menu-title">Inline Completion</div>
        <label class="menu-row">
          <input type="radio" name="ace-mode" value="line" id="modeLine"> Single line
        </label>
        <label class="menu-row">
          <input type="radio" name="ace-mode" value="block" id="modeBlock"> Whole code
        </label>
        <div class="menu-sep"></div>
        <label class="menu-row">
          <input type="checkbox" id="optIncludeFile">
          Include active file
        </label>
        <div class="menu-sep"></div>
        <button id="clearChat" class="icon-btn" style="width:100%;text-align:center;">Clear Chat</button>
      </div>
    </div>

    <div id="chat"></div>
    <div id="bar">
      <div class="bar-inner">
        <div class="bar-row">
          <select id="model" title="Model"><option>(loading models…)</option></select>
          <div id="fileChip" class="file-chip" title="Active file"></div>
          <div style="flex:1"></div>
        </div>
        <div class="bar-row">
          <div class="composer">
            <textarea id="q" rows="1" placeholder="Ask about your code…"></textarea>
            <button id="go" title="Send" aria-label="Send">↑</button>
          </div>
        </div>
      </div>
    </div>
  </div>

  <script nonce="${nonce}">
    // Acquire VS Code API exactly once (available to all code below)
    var vscode = window.vscode || acquireVsCodeApi();
    window.vscode = vscode;

    // Bubble errors to host (uses window.vscode if present)
    (function(){
      try{
        function post(msg){
          try{
            if (window.vscode && typeof window.vscode.postMessage === 'function') {
              window.vscode.postMessage(msg);
            }
          }catch{}
        }
        window.addEventListener('error', function(ev){
          post({ type:'error', text: 'Webview JS error: ' + (ev.message || ev.error) });
        });
        window.addEventListener('unhandledrejection', function(ev){
          post({ type:'error', text: 'Webview promise rejection: ' + (ev.reason || '') });
        });
      }catch{}
    })();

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

    function renderMD(md){
      md = (md == null ? '' : String(md)).replace(/\\r/g,''); /* guard */
      const lines = md.split('\\n');
      let html = '';

      // list state
      let inOL=false, inUL=false, olLiOpen=false, currentStart=1;

      // table state
      let inTable=false, tableRows=[];

      function closeUL(){ if(inUL){ html+='</ul>'; inUL=false; } }
      function closeOL(){
        if(olLiOpen){ html+='</li>'; olLiOpen=false; }
        if(inOL){ html+='</ol>'; inOL=false; currentStart=1; }
      }
      function flushTable(){
        if(!inTable) return;
        if(!tableRows.length){ inTable=false; return; }
        const rows = tableRows.slice();
        tableRows = []; inTable=false;

        // header sep detection (second row like |---|:|---|)
        let hasHeadSep = rows.length>1 && /^\\s*\\|?\\s*:?-{3,}\\s*(\\|\\s*:?-{3,}\\s*)+\\|?\\s*$/.test(rows[1]);
        const cellsOf = (row) => row.trim().replace(/^\\|/,'').replace(/\\|$/,'').split('|').map(s=>applyInline(esc(s.trim())));
        const head = cellsOf(rows[0]);
        let bodyRows;
        if(hasHeadSep){
          bodyRows = rows.slice(2).map(r => cellsOf(r));
        }else{
          bodyRows = rows.slice(1).map(r => cellsOf(r));
        }
        html += '<table class="md-table">';
        if(head.length){
          html += '<thead><tr>'+head.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead>';
        }
        if(bodyRows.length){
          html += '<tbody>'+bodyRows.map(r=>'<tr>'+r.map(c=>'<td>'+c+'</td>').join('')+'</tr>').join('')+'</tbody>';
        }
        html += '</table>';
      }

      for(let raw of lines){
        // table line?
        if(/^\\s*\\|.*\\|\\s*$/.test(raw)){
          closeOL(); closeUL();
          inTable = true;
          tableRows.push(raw);
          continue;
        }else if(inTable){
          // end of table block when a non-table line appears
          flushTable();
        }

        // blank line
        if(/^\\s*$/.test(raw)){
          if (inTable) { flushTable(); } /* NEW: close table on blank line */
          if(inOL && olLiOpen){ html+='<br>'; } // keep multi-para list items readable
          continue;
        }

        // ATX heading
        let m = raw.match(/^\\s*(#{1,6})\\s+(.+)$/);
        if(m){
          closeOL(); closeUL();
          html+='<h'+m[1].length+'>'+applyInline(esc(m[2]))+'</h'+m[1].length+'>';
          continue;
        }

        // ordered list: "1. item"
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

        // unordered list
        m = raw.match(/^\\s*[-*+•]\\s+(.+)$/);
        if(m){
          closeOL();
          if(!inUL){ html+='<ul>'; inUL=true; }
          html += '<li>'+applyInline(esc(m[1]))+'</li>';
          continue;
        }

        // plain paragraph line
        closeOL(); closeUL();
        html += '<p>'+applyInline(esc(raw))+'</p>';
      }

      // close trailing structures
      flushTable();
      closeOL(); closeUL();

      return html || '<p></p>';
    }

    var chat=document.getElementById('chat');
    var modelSel=document.getElementById('model');
    var q=document.getElementById('q');
    var go=document.getElementById('go');
    var fileChip=document.getElementById('fileChip');

    // Settings
    var settingsBtn = document.getElementById('settingsBtn');
    var settingsMenu = document.getElementById('settingsMenu');
    var modeLine = document.getElementById('modeLine');
    var modeBlock = document.getElementById('modeBlock');
    var clearChatBtn = document.getElementById('clearChat');
    var optIncludeFile = document.getElementById('optIncludeFile');

    // Initial state from host:
    var initMode = ${JSON.stringify(completionMode)};
    var includeFile = ${JSON.stringify(includeFile)};
    var activeFileName = ${JSON.stringify(activeFileName)};

    function hideMenu(){ settingsMenu.style.display='none'; }
    function showMenu(){ settingsMenu.style.display='block'; }

    hideMenu();
    if (initMode === 'block') { modeBlock.checked = true; } else { modeLine.checked = true; }
    optIncludeFile.checked = !!includeFile;

    function updateFileChip(){
      if (includeFile && activeFileName){
        var base = activeFileName.replace(/^.*[\\\\\\/]/,'');
        fileChip.textContent = base;
        fileChip.style.display = 'inline-flex';
      } else {
        fileChip.textContent = '';
        fileChip.style.display = 'none';
      }
    }
    updateFileChip();

    function setLineHeightVar(){
      var cs = window.getComputedStyle(q);
      var lh = parseFloat(cs.lineHeight) || 20;
      document.documentElement.style.setProperty('--lineH', lh + 'px');
    }
    setLineHeightVar();

    settingsBtn.addEventListener('click', function(ev){
      ev.stopPropagation();
      if (settingsMenu.style.display === 'none') showMenu(); else hideMenu();
    });
    document.addEventListener('click', function(ev){
      if (settingsMenu.style.display !== 'none' && !settingsMenu.contains(ev.target) && ev.target !== settingsBtn){
        hideMenu();
      }
    });
    function setMode(mode){
      vscode.postMessage({ type: 'setCompletionMode', mode: mode });
    }
    modeLine.addEventListener('change', function(){ if(modeLine.checked){ setMode('line'); } });
    modeBlock.addEventListener('change', function(){ if(modeBlock.checked){ setMode('block'); } });
    optIncludeFile.addEventListener('change', function(){
      includeFile = !!optIncludeFile.checked;
      vscode.postMessage({ type:'setImportContext', value: includeFile });
      updateFileChip();
    });
    clearChatBtn.addEventListener('click', function(){
      chat.innerHTML='';
      vscode.postMessage({ type:'clearChat' });
      hideMenu();
    });

    // Free scroll
    var autoFollow = true;
    function computeAutoFollow(){
      var nearBottom = (chat.scrollTop + chat.clientHeight) >= (chat.scrollHeight - 24);
      autoFollow = nearBottom;
    }
    chat.addEventListener('scroll', computeAutoFollow);
    function scrollToEnd(){ if(autoFollow) chat.scrollTop = chat.scrollHeight; }

    function baseComposer(){
      q.style.height = '';
      var cs = window.getComputedStyle(q);
      var lh = parseFloat(cs.lineHeight) || 20;
      q.style.height = (lh + 12) + 'px';
    }
    baseComposer();

    function autoresize(){
      q.style.height = 'auto';
      var cs = window.getComputedStyle(q);
      var lh = parseFloat(cs.lineHeight) || 20;
      var maxH = lh * 8 + 12;
      q.style.height = Math.min(q.scrollHeight, maxH) + 'px';
    }
    q.addEventListener('input', autoresize); /* ensure smooth typing */

    var sbTimer=null;
    function showBarsTemp(){
      if(!q.classList.contains('showbars')) q.classList.add('showbars');
      if(sbTimer) clearTimeout(sbTimer);
      sbTimer = setTimeout(function(){ q.classList.remove('showbars'); }, 700);
    }
    q.addEventListener('wheel', showBarsTemp, { passive: true });
    q.addEventListener('scroll', showBarsTemp, { passive: true });

    function send(){
      if(streaming) { vscode.postMessage({ type:'stop' }); return; }
      var text=q.value.trim(); if(!text) return;
      var model=modelSel.value||'';
      q.value=''; baseComposer();

      var user=document.createElement('div'); user.className='msg me';
      user.innerHTML='<div class="bubble md">'+renderMD(text)+'</div>'; chat.appendChild(user);

      setStreaming(true);

      // new round
      state='text'; buf=''; textNode=null; textRaw=''; endCode(); endThink();
      vscode.postMessage({ type:'ask', text, model, includeFile: includeFile });
      computeAutoFollow(); scrollToEnd();
    }

    // Streaming toggle (send/stop)
    var streaming=false;
    function setStreaming(b){
      streaming=b;
      if(b){
        go.classList.add('stop'); go.textContent='■'; go.title='Stop'; go.setAttribute('aria-label','Stop');
      }else{
        go.classList.remove('stop'); go.textContent='↑'; go.title='Send'; go.setAttribute('aria-label','Send');
      }
    }

    go.addEventListener('click', send);
    q.addEventListener('keydown', function(e){
      if(e.key==='Enter' && !e.shiftKey){ e.preventDefault(); send(); }
    });

    // Model selector change → notify host
    modelSel.addEventListener('change', function(){
      var next = modelSel.value || '';
      vscode.postMessage({ type:'modelChanged', model: next });
    });

    // One capture for all Code “Copy” buttons
    document.addEventListener('click', function(e){
      var t = e.target; if (!t || !t.classList) return;
      if (t.classList.contains('copybtn')) {
        var id = t.getAttribute('data-target'); if (!id) return;
        var node = document.getElementById(id);  if (!node) return;
        var txt = node.textContent || '';
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(txt).catch(function(){
            var ta = document.createElement('textarea');
            ta.value = txt; ta.style.position='fixed'; ta.style.left='-9999px';
            document.body.appendChild(ta);
            ta.select(); try { document.execCommand('copy'); } catch {}
            document.body.removeChild(ta);
          });
        }
      }
    });

    // Text streaming + code/thinking rendering
    var state='text', buf='';
    var textNode=null, textRaw='';

    var codeHost=null, codeNode=null, codePre=null, codeGut=null, codeAccum='', codeLang='';
    var BT=String.fromCharCode(96), FENCE=BT+BT+BT;

    var THINK_OPEN = '<think>', THINK_CLOSE='</think>';
    var thinkHost=null, thinkBody=null, thinkAccum='';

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
      codeHost=msg;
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
      codeAccum+=seg; if(codeNode) codeNode.textContent=codeAccum; updateGutter(); scrollToEnd();
    }
    function endCode(){ codeHost=null; codeNode=null; codePre=null; codeGut=null; codeAccum=''; codeLang=''; }

    function startThink(){
      var msg=document.createElement('div'); msg.className='msg';
      msg.innerHTML = '<details class="think"><summary>Thinking</summary><div class="think-body"></div></details>';
      chat.appendChild(msg);
      thinkHost=msg;
      thinkBody=msg.querySelector('.think-body');
      thinkAccum='';
      scrollToEnd();
    }
    function appendThink(seg){ if(!seg) return; thinkAccum += seg; if(thinkBody) thinkBody.textContent = thinkAccum; scrollToEnd(); }
    function endThink(){ thinkHost=null; thinkBody=null; thinkAccum=''; }

    function isLikelyRealCode(s){
      var t = (s||'').trim();
      if (!t) return false;
      if (t.length < 12 && t.indexOf('\\n') === -1) return false;
      var re=/[{}();=:<>\\[\\]]|^\\s*(def |class |#include |import |from |function |var |let |const |print\\s*\\(|console\\.)/m;
      return re.test(t);
    }
    function maybeDemoteTinyCodeBlock(){
      var t = (codeAccum||'').trim();
      if (!codeHost) return;
      if (!isLikelyRealCode(t)){
        codeHost.innerHTML = '<div class="bubble md"><code>'+esc(t||'')+'</code></div>';
      }
    }

    function processTextState(){
      // Next token: FENCE (\u0060\u0060\u0060) or <think>
      var openFence = buf.indexOf(FENCE);
      var openThink = buf.indexOf(THINK_OPEN);

      if (openFence !== -1 && (openThink === -1 || openFence < openThink)){
        var before = buf.slice(0, openFence);
        appendText(before);

        var j=openFence+FENCE.length;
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
      else if (openThink !== -1){
        var beforeT = buf.slice(0, openThink);
        appendText(beforeT);
        buf = buf.slice(openThink + THINK_OPEN.length);
        startThink();
        state='think'; return true;
      }

      // Hold trailing partial FENCE so a split fence is caught across chunks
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
        maybeDemoteTinyCodeBlock();
        var cut = after;
        if(cut.indexOf("\\r\\n")===0) cut = cut.slice(2);
        else if(cut.indexOf("\\n")===0) cut = cut.slice(1);
        endCode();
        state = 'text';
        buf = cut;
        return true;
      } else {
        // Hold trailing partial FENCE to detect fence across chunks
        var hold = fencePrefixAtEnd(buf);
        if (buf.length - hold > 0) { appendCode(buf.slice(0, buf.length - hold)); }
        buf = buf.slice(buf.length - hold);
        return false;
      }
    }

    function processThinkState(){
      var close = buf.indexOf(THINK_CLOSE);
      if (close !== -1){
        appendThink(buf.slice(0, close));
        buf = buf.slice(close + THINK_CLOSE.length);
        endThink();
        state='text';
        return true;
      } else {
        appendThink(buf);
        buf='';
        return false;
      }
    }

    function processDelta(d){
      buf += d;
      for(;;){
        if(state==='text'){
          if(!processTextState()) break;
        }else if(state==='codeHeader'){
          if(!processCodeHeaderState()) break;
        }else if(state==='code'){
          if(!processCodeState()) break;
        }else if(state==='think'){
          if(!processThinkState()) break;
        }else{
          break;
        }
      }
    }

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

    function finalizeStream(){
      for(;;){
        if(state==='text'){
          if(buf){ appendText(buf); buf=''; }
          break;
        } else if(state==='codeHeader'){
          state='code';
        } else if(state==='code'){
          var close = buf.indexOf(FENCE);
          if(close !== -1){
            appendCode(buf.slice(0, close));
            var after = buf.slice(close + FENCE.length);
            maybeDemoteTinyCodeBlock();
            if(after.indexOf("\\r\\n")===0) after = after.slice(2);
            else if(after.indexOf("\\n")===0) after = after.slice(1);
            endCode();
            state='text';
            buf = after;
            continue;
          } else {
            if(buf){ appendCode(buf); buf=''; }
            maybeDemoteTinyCodeBlock();
            endCode();
            state='text';
            continue;
          }
        } else if(state==='think'){
          if (buf){ appendThink(buf); buf=''; }
          endThink();
          state='text';
          continue;
        } else {
          break;
        }
      }
      setStreaming(false);
      baseComposer();
      state='text'; textNode=null; textRaw=''; endCode(); endThink(); buf='';
    }

    window.addEventListener('message', function(e){
      var msg=e.data||{};

      if(msg.type==='models'){
        var list = Array.isArray(msg.models) ? msg.models : [];
        var sel = msg.selected || '';
        if(list.length){
          var current = modelSel.value || '';
          var pick = list.indexOf(current) !== -1 ? current : (list.indexOf(sel)!==-1 ? sel : list[0]);
          modelSel.innerHTML = list.map(function(m){
            var s = (m===pick) ? ' selected' : '';
            return '<option value="'+esc(m)+'"'+s+'>'+esc(m)+'</option>';
          }).join('');
          modelSel.value = pick;
          // Confirm back so the host can stop retrying
          try { vscode.postMessage({ type:'modelReady', model: pick }); } catch {}
        } else {
          modelSel.innerHTML='<option value="">(no models found – is Ollama running on localhost:11434?)</option>';
        }
      }

      if(msg.type==='chunk'){ processDelta(msg.text||''); }
      if(msg.type==='end'){ finalizeStream(); }
      if(msg.type==='error'){
        setStreaming(false);
        var err=document.createElement('div'); err.className='msg bot';
        err.innerHTML='<div class="bubble md"><span class="muted">'+esc(msg.text||'Error')+'</span></div>';
        chat.appendChild(err);
        state='text'; buf=''; textNode=null; textRaw=''; endCode(); endThink();
      }
      if(msg.type==='sourcesReplace'){ setSourcesBar(msg.sources||[]); }
      if(msg.type==='contextInfo'){
        includeFile = !!msg.include;
        optIncludeFile.checked = includeFile;
        activeFileName = msg.file || null;
        updateFileChip();
      }
      if(msg.type==='modelReady'){
        if(msg.model){ modelSel.value = msg.model; }
      }
    });

    // Pre-seed with whatever host embedded, then handshake-refresh
    (function init(){
      var provided=${JSON.stringify(models)}; var embeddedSel=${JSON.stringify(selected)};
      if(provided && provided.length){
        modelSel.innerHTML=provided.map(function(m){
          var s=(m===embeddedSel)?' selected':'';
          return '<option value="'+esc(m)+'"'+s+'>'+esc(m)+'</option>';
        }).join('');
      } else {
        modelSel.innerHTML='<option value="">(loading models…)</option>';
      }
      vscode.postMessage({type:'ready'});
      // Keep asking until we get a non-empty list and confirm back
      var tries=0; var iv=setInterval(function(){
        tries++; if(tries>12) { clearInterval(iv); return; }
        vscode.postMessage({ type: 'refreshModels' });
      }, 700);
      setTimeout(function(){ clearInterval(iv); }, 12000);
    })();
  </script>
</body>
</html>`;
}


// ------------------------------- Chat host ---------------------------------
async function openChatPanel(context: vscode.ExtensionContext) {
  const panel = vscode.window.createWebviewPanel(
    'aceChat',
    'ACE-Codex',
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    { enableScripts: true, retainContextWhenHidden: true }
  );

  const nonce = getNonce();
  const csp = panel.webview.cspSource;

  // Build (or refresh) index quietly
  void ensureIndex(context);

  const includeByCfg = CFG.importEditorContext();

  // Active file for chip
  const { file: initialFile } = await (async () => {
    const g = await gatherFromAdjacent(panel);
    return { file: g.file ?? null };
  })();

  // **** PRELOAD MODELS BEFORE RENDERING ****
  const detected = await autodetectEndpointAndModels(context).catch(() => ({
    endpoint: null,
    models: [] as string[],
  }));
  if (detected.endpoint) setActiveEndpoint(context, detected.endpoint);
  if (!currentModel(context) && detected.models.length) {
    setCurrentModel(context, detected.models[0]);
    await apiWarmModel(context, detected.models[0]).catch(() => void 0);
  }
  const selectedNow = currentModel(context) || '';

  // Paint with embedded list so the dropdown isn't empty on first paint
  panel.webview.html = getHtml({
    nonce,
    csp,
    models: detected.models,
    selected: selectedNow,
    completionMode: CFG.completionMode(),
    includeFile: includeByCfg,
    activeFileName: initialFile ?? null
  });

  // Keep the active-file chip up to date
  const pushContextInfo = async () => {
    const g = await gatherFromAdjacent(panel);
    panel.webview.postMessage({
      type: 'contextInfo',
      include: CFG.importEditorContext(),
      file: g.file ?? null
    });
  };
  const sub1 = vscode.window.onDidChangeActiveTextEditor(() => { pushContextInfo().catch(()=>void 0); });
  const sub2 = vscode.window.onDidChangeTextEditorVisibleRanges(() => { pushContextInfo().catch(()=>void 0); });
  panel.onDidDispose(() => { sub1.dispose(); sub2.dispose(); });

  let cancel: (() => void) | null = null;
  let history: ChatTurn[] = [];
  let inflightAbort: (() => void) | null = null;
  let streamingModel: string | null = null;

  // Helper: push models repeatedly until the webview acknowledges
  let modelsPushTimer: NodeJS.Timeout | null = null;
  const pushModelsOnce = async () => {
    const { models } = await autodetectEndpointAndModels(context).catch(() => ({ models: [] as string[] }));
    if (!currentModel(context) && models.length) setCurrentModel(context, models[0]);
    panel.webview.postMessage({ type: 'models', models, selected: currentModel(context) });
  };
  const beginModelRefreshLoop = () => {
    if (modelsPushTimer) clearInterval(modelsPushTimer);
    let tries = 0;
    modelsPushTimer = setInterval(() => {
      tries++;
      if (tries > 20) { if (modelsPushTimer) clearInterval(modelsPushTimer); modelsPushTimer = null; return; }
      void pushModelsOnce();
    }, 700);
  };

  panel.webview.onDidReceiveMessage(async (msg) => {
    if (msg?.type === 'ready') {
  await pushModelsOnce();             // send once immediately
  beginModelRefreshLoop();            // then keep refreshing until ack
  await pushContextInfo();
  return;
}

    if (msg?.type === 'modelReady') {
      // Webview has a list; stop the refresh loop
      if (modelsPushTimer) { clearInterval(modelsPushTimer); modelsPushTimer = null; }
      return;
    }

    if (msg?.type === 'refreshModels') {
      await pushModelsOnce();
      return;
    }

    if (msg?.type === 'ask') {
      const { text, model, includeFile } = msg as {
        text: string;
        model: string;
        includeFile: boolean;
      };
      if (model) setCurrentModel(context, model);

      const importOn = includeFile ?? CFG.importEditorContext();
      let gathered = importOn
        ? await gatherFromAdjacent(panel)
        : { citations: [] as Citation[], contextBlock: '' };
      if (importOn && !gathered.contextBlock) {
        gathered = await gatherFallback(context, text);
      }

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
        streamingModel = modelToUse; // used by STOP

        for (const numCtx of CTX_CANDIDATES) {
          try {
            const body = {
              model: modelToUse,
              prompt,
              stream: true,
              options: { ...baseGenOptions(4096), num_ctx: numCtx }
            };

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
        inflightAbort = null;
        reject(new Error('HTTP ' + String(res.statusCode)));
        res.resume();
        return;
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
      res.on('end', () => {
        inflightAbort = null;
        resolve();
      });
    }
  );

  // Make the HTTP call abortable from the Stop button
  inflightAbort = () => { try { req.destroy(new Error('aborted')); } catch {} };

  req.on('error', (err) => {
    inflightAbort = null;
    reject(err);
  });

  req.write(Buffer.from(JSON.stringify(body), 'utf8'));
  req.end();
});


            lastErr = null;
            break;
          } catch (e) {
            lastErr = e;
          }
        }

        if (lastErr) throw lastErr;
      } catch (e: any) {
        panel.webview.postMessage({ type: 'error', text: 'Request failed: ' + String(e?.message ?? e) });

      } finally {
        if (assistantAccum.trim()) history.push({ role: 'assistant', content: assistantAccum });
        panel.webview.postMessage({ type: 'sourcesReplace', sources: gathered.citations });
        panel.webview.postMessage({ type: 'end' });
        cancel = null;
      }
      } else if (msg?.type === 'stop') {
        // 1) abort the HTTP request immediately
        try { inflightAbort?.(); } catch {}

        // 2) tell Ollama to stop the running model
        try { await cliStopModel(streamingModel || currentModel(context)); } catch {}

        // 3) finalize the UI stream
        if (cancel) { try { cancel(); } catch {} cancel = null; }

        // 4) clear trackers
        streamingModel = null;
        inflightAbort = null;
    } else if (msg?.type === 'modelChanged') {
      const prev = currentModel(context);
      const next = String((msg as any).model || '').trim();

      if (cancel) { try { cancel(); } catch {} cancel = null; }

      if (next && next !== prev) {
        try {
          await cliStopModel(prev).catch(() => void 0);
          setCurrentModel(context, next);
          await apiWarmModel(context, next);
         info('Switched model: "' + prev + '" → "' + next + '"');

        } catch (e: any) {
          info('Model switch error (non-fatal): ' + String(e?.message ?? e));

        }
      }

      await pushModelsOnce();
      panel.webview.postMessage({ type: 'modelReady', model: currentModel(context) });
    } else if (msg?.type === 'setCompletionMode') {
      const mode = msg.mode === 'block' ? 'block' : 'line';
      await vscode.workspace.getConfiguration('ace').update('completionMode', mode, true);
      refreshStatusBar(context);
    } else if (msg?.type === 'clearChat') {
      history = [];
    } else if (msg?.type === 'setImportContext') {
      const val = !!msg.value;
      await vscode.workspace.getConfiguration('ace').update('importEditorContext', val, true);
      await pushContextInfo();
    } else if (msg?.type === 'error') {
      // surface webview errors in the Output channel for debugging
      info(String((msg as any).text || 'webview error'));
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

// Helper function to ensure code structure is balanced
// Replace the existing balanceCodeStructure function with this improved version
function balanceCodeStructure(code: string): string {
    const stack: string[] = [];
    const lines = code.split('\n');
    let balancedLines = [];

    for (const line of lines) {
        balancedLines.push(line);
        
        // Check for Python-specific structure
        if (line.trim().endsWith(':') && !line.trim().startsWith('#')) {
            stack.push('block');
        }
        
        // Check for dedent patterns
        if (line.trim().startsWith('return ') || 
            line.trim().startsWith('pass') || 
            line.trim().startsWith('break') || 
            line.trim().startsWith('continue')) {
            if (stack.length > 0) stack.pop();
        }
    }

    // Add missing dedents for Python
    while (stack.length > 0) {
        balancedLines.push('    '.repeat(stack.length - 1) + 'pass');
        stack.pop();
    }

    return balancedLines.join('\n');
}