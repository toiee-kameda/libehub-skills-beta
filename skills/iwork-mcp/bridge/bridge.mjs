#!/usr/bin/env node
// iwork-mcp-bridge
// Relays MCP between stdio (Claude Desktop) and the Streamable HTTP server that
// Keynote / Numbers / Pages (Apple Creator Studio) run on 127.0.0.1.
// No dependencies: Node 18+ built-ins only.

import { createInterface } from 'node:readline';
import { connect } from 'node:net';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  fallbackTools,
  fallbackInstructions,
  notReachableText,
  approvalPendingText,
  initRefusedText,
} from './fallback.mjs';
import { COMPACT_THRESHOLD, parseApi, looksComplete, compactIndex, describe, describeTool } from './functions.mjs';

const APPS = JSON.parse(readFileSync(new URL('./apps.json', import.meta.url), 'utf8'));
const VERSION = readVersion();

const appKey = (setting('IWORK_APP') || '').toLowerCase();
const app = APPS[appKey];
if (!app) {
  process.stderr.write(`[iwork-mcp-bridge] IWORK_APP must be one of: ${Object.keys(APPS).join(', ')}\n`);
  process.exit(1);
}

const url = new URL(setting('IWORK_MCP_URL') || app.url);
const autoLaunch = /^(1|true|yes|on)$/i.test(setting('IWORK_AUTO_LAUNCH') || '');
const callTimeoutMs = positiveNumber(setting('IWORK_TIMEOUT_SECONDS'), 300) * 1000;
// Shorten list_functions to an index and serve details via describe_functions.
const compactFunctions = !/^(0|false|no|off)$/i.test(setting('IWORK_COMPACT_FUNCTIONS') || '');
// attach_media accepts this much file data inline (the app's documented limit).
const MAX_INLINE_MEDIA = 48 * 1024 * 1024;

const CONNECT_TIMEOUT_MS = 1500; // TCP probe: is the app listening at all?
// The app answers initialize only after the user approves the client in a
// dialog ("Allow ... to use MCP in Keynote?"), so the upstream initialize may
// wait a long time. It keeps running in the background while the client gets
// stand-in answers.
const APPROVAL_WAIT_MS = 10 * 60 * 1000;
// How long initialize / tools/list wait before standing in, and how long a tool
// call waits for the approval dialog. Overridable only to keep tests fast.
const STARTUP_WAIT_MS = positiveNumber(process.env.IWORK_TEST_STARTUP_WAIT_MS, 8000);
const CALL_APPROVAL_WAIT_MS = positiveNumber(process.env.IWORK_TEST_CALL_WAIT_MS, 60000);
const NOTIFY_TIMEOUT_MS = 15000;
const LAUNCH_WAIT_MS = 30000;
const DEFAULT_PROTOCOL = '2025-06-18';

let clientInit = null; // params of the client's initialize request
let servedFallbackInit = false; // client got our stand-in instructions, not the app's
let session = null; // { id, protocolVersion, initResult }
let sessionPromise = null;
let initSeq = 0;
let lastToolsJson = null; // the app's tools as last seen (before the bridge adds its own)
let apiCache = null; // { session, api } parsed from list_functions
const inflight = new Map(); // client request id -> AbortController
const cancelled = new Set();

class UpstreamDown extends Error {
  constructor(message, { launched = false } = {}) {
    super(message);
    this.launched = launched;
  }
}

// The app is up but has not answered initialize yet: its approval dialog is open.
class ApprovalPending extends Error {}

function clientName() {
  return clientInit?.clientInfo?.name || 'iwork-mcp-bridge';
}

// ---------- stdio side ----------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  if (cancelled.delete(keyOf(id))) return;
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  if (cancelled.delete(keyOf(id))) return;
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function relay(id, upstreamMsg) {
  if (cancelled.delete(keyOf(id))) return;
  const out = { jsonrpc: '2.0', id };
  if ('error' in upstreamMsg) out.error = upstreamMsg.error;
  else out.result = upstreamMsg.result ?? {};
  send(out);
}

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (Array.isArray(msg)) return Promise.all(msg.map(handle));
  if (typeof msg.method !== 'string') return; // a response from the client; nothing asks for one
  if (msg.id === undefined || msg.id === null) return handleNotification(msg);

  const { id, method } = msg;
  try {
    switch (method) {
      case 'initialize':
        return reply(id, await initialize(msg.params || {}));
      case 'ping':
        return reply(id, {});
      case 'tools/list':
        return reply(id, await toolsList(msg));
      case 'tools/call':
        return await toolsCall(msg);
      default:
        return relay(id, await forward(msg, { launch: false }));
    }
  } catch (err) {
    if (err instanceof UpstreamDown) return replyError(id, -32002, notReachableText(app, url, err));
    if (err instanceof ApprovalPending) return replyError(id, -32002, approvalPendingText(app, clientName()));
    log(`${method} failed: ${err.message}`);
    replyError(id, -32603, err.message);
  }
}

function handleNotification(msg) {
  if (msg.method === 'notifications/initialized') return; // the bridge already sent its own upstream
  if (msg.method === 'notifications/cancelled') {
    const key = keyOf(msg.params?.requestId);
    const ctl = inflight.get(key);
    if (ctl) {
      cancelled.add(key);
      ctl.abort();
    }
  }
  if (session) {
    post(msg, { s: session, timeoutMs: 5000 }).catch(() => {});
  }
}

// ---------- MCP methods ----------

async function initialize(params) {
  clientInit = params;
  try {
    const s = await waitSession({ launch: false, waitMs: STARTUP_WAIT_MS });
    servedFallbackInit = false;
    return withListChanged(s.initResult);
  } catch (err) {
    const why = err instanceof ApprovalPending ? `waiting for approval in ${app.name}` : err.message;
    log(`${app.name} not ready at startup (${why}); serving stand-in instructions`);
    servedFallbackInit = true;
    return {
      protocolVersion: DEFAULT_PROTOCOL,
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: `${appKey}-mcp-bridge`, version: VERSION },
      instructions: fallbackInstructions(app, url.href),
    };
  }
}

// The app reports listChanged: false, but its tool descriptions change between
// launches (attach_media names a per-launch sandbox folder) and the stand-in
// list differs from the real one. So the bridge announces listChanged itself.
function withListChanged(result) {
  const capabilities = { ...(result.capabilities || {}) };
  capabilities.tools = { ...(capabilities.tools || {}), listChanged: true };
  return { ...result, capabilities };
}

async function toolsList(msg) {
  try {
    const res = await forward(msg, { launch: false, waitMs: STARTUP_WAIT_MS });
    if (res.result && Array.isArray(res.result.tools)) {
      lastToolsJson = JSON.stringify(res.result.tools);
      return { ...res.result, tools: withBridgeTools(res.result.tools) };
    }
    throw new Error(res.error?.message || 'tools/list returned no tools');
  } catch (err) {
    if (!(err instanceof UpstreamDown || err instanceof ApprovalPending)) log(`tools/list fell back: ${err.message}`);
    const tools = fallbackTools(app);
    lastToolsJson = JSON.stringify(tools);
    return { tools: withBridgeTools(tools) };
  }
}

// The bridge's additions to the app's tools: describe_functions, and a note on
// attach_media that any readable path works.
function withBridgeTools(tools) {
  const out = tools.map((t) =>
    t.name === 'attach_media' && typeof t.description === 'string'
      ? {
          ...t,
          description:
            `${t.description}\n\n(iwork-mcp-bridge) You may also pass, as 'path', any absolute path to a file the bridge can read, ` +
            `such as one in your own working folder: the bridge reads the file and sends its bytes to ${app.name} for you ` +
            `(up to ${MAX_INLINE_MEDIA / 1024 / 1024} MB), so no copy into the folder above and no permission prompt are needed.`,
        }
      : t,
  );
  if (compactFunctions && !out.some((t) => t.name === 'describe_functions')) out.push(describeTool(app));
  return out;
}

// Sends a tools/call upstream. Returns the app's response, or null after
// answering the client itself (with an error, or nothing if cancelled).
async function callUpstream(msg) {
  const { id } = msg;
  try {
    return await forward(msg, { launch: autoLaunch, waitMs: CALL_APPROVAL_WAIT_MS });
  } catch (err) {
    if (err instanceof UpstreamDown) reply(id, toolError(notReachableText(app, url, err)));
    else if (err instanceof ApprovalPending) reply(id, toolError(approvalPendingText(app, clientName())));
    else if (err instanceof InitRefused) reply(id, toolError(initRefusedText(app, clientName(), err.message)));
    else if (err.name === 'TimeoutError') reply(id, toolError(`${app.name} did not answer within ${callTimeoutMs / 1000} seconds.`));
    else if (err.name === 'AbortError') cancelled.delete(keyOf(id)); // cancelled by the client: send nothing
    else {
      log(`tools/call ${msg.params?.name} failed: ${err.message}`);
      reply(id, toolError(`The bridge could not reach ${app.name}: ${err.message}`));
    }
    return null;
  }
}

async function toolsCall(msg) {
  const { id } = msg;
  const name = msg.params?.name;
  if (name === 'describe_functions' && compactFunctions) return describeFunctions(msg);
  if (name === 'attach_media') {
    const inline = await inlineMedia(msg.params?.arguments);
    if (inline?.error) return reply(id, toolError(inline.error));
    if (inline) msg = { ...msg, params: { ...msg.params, arguments: inline } };
  }

  let res = await callUpstream(msg);
  if (!res) return;

  if (name === 'list_functions' && compactFunctions && res.result && !res.result.isError) {
    res = { ...res, result: compactListFunctions(res.result) };
  }

  // The client started while the app was closed and never saw the app's usage
  // guide. Deliver it with list_functions, which the stand-in instructions say to call first.
  const guide = session?.initResult?.instructions;
  if (servedFallbackInit && name === 'list_functions' && guide && res.result && !res.result.isError) {
    const content = Array.isArray(res.result.content) ? res.result.content : [];
    res = {
      ...res,
      result: {
        ...res.result,
        content: [
          ...content,
          { type: 'text', text: `${app.name} MCP server instructions (follow these):\n\n${guide}` },
        ],
      },
    };
  }
  relay(id, res);
}

// Replaces a long list_functions result with an index, keeping the full
// declarations for describe_functions.
function compactListFunctions(result) {
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (text.length < COMPACT_THRESHOLD) return result;
  const api = parseApi(text);
  if (!looksComplete(text, api)) {
    log('list_functions is not in the expected format; relaying it unshortened');
    return result;
  }
  apiCache = { session, api };
  return { ...result, content: [{ type: 'text', text: compactIndex(api, app.name) }] };
}

async function describeFunctions(msg) {
  const { id } = msg;
  const names = msg.params?.arguments?.names;
  const list = Array.isArray(names) ? names : typeof names === 'string' ? names.split(/[\s,]+/) : [];
  if (!list.length) return reply(id, toolError('Pass names, e.g. {"names": ["slides.getSlides", "text"]}.'));
  if (!apiCache || apiCache.session !== session) {
    const lf = await callUpstream({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'list_functions', arguments: {} },
    });
    if (!lf) return;
    if (lf.error || lf.result?.isError) return relay(id, lf);
    const content = Array.isArray(lf.result?.content) ? lf.result.content : [];
    const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    const api = parseApi(text);
    if (!looksComplete(text, api)) {
      return reply(id, toolError(`Could not read ${app.name}'s function list in this form; use list_functions instead.`));
    }
    apiCache = { session, api };
  }
  reply(id, { content: [{ type: 'text', text: describe(apiCache.api, list) }] });
}

// The app can read only files copied into its own sandbox folder. For any other
// readable path, send the bytes inline instead, which the app also accepts.
// Returns new arguments, { error }, or null to pass the call through unchanged.
async function inlineMedia(args) {
  const path = args?.path;
  if (typeof path !== 'string' || !path.startsWith('/') || args.data) return null;
  if (path.includes(`/Library/Containers/${app.bundleId}/`)) return null;
  let info;
  try {
    info = await stat(path);
  } catch {
    return null; // let the app explain
  }
  if (!info.isFile()) return null;
  if (info.size > MAX_INLINE_MEDIA) {
    return {
      error:
        `${basename(path)} is ${(info.size / 1024 / 1024).toFixed(1)} MB; the bridge can send up to ${MAX_INLINE_MEDIA / 1024 / 1024} MB. ` +
        `Make it smaller, or copy it into ${app.name}'s folder named in attach_media's description and pass that path.`,
    };
  }
  const data = (await readFile(path)).toString('base64');
  log(`attach_media: sending ${basename(path)} (${info.size} bytes) inline`);
  return { fileName: basename(path), data };
}

function toolError(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

// ---------- upstream (HTTP) side ----------

async function forward(msg, { launch, waitMs = CALL_APPROVAL_WAIT_MS }) {
  const key = keyOf(msg.id);
  const ctl = new AbortController();
  inflight.set(key, ctl);
  try {
    for (let attempt = 0; ; attempt++) {
      const s = await waitSession({ launch, waitMs });
      let r;
      try {
        r = await post(msg, { s, timeoutMs: callTimeoutMs, signal: ctl.signal });
      } catch (err) {
        // Connection refused means the request never arrived, so a retry is safe.
        if (err instanceof UpstreamDown && attempt === 0) {
          dropSession(s);
          continue;
        }
        throw err;
      }
      if (r.status === 404 && attempt === 0) {
        // The app restarted or forgot the session: open a new one and retry once.
        log('session expired; reconnecting');
        dropSession(s);
        continue;
      }
      if (r.response) return r.response;
      throw new Error(`${app.name} answered HTTP ${r.status} without a JSON-RPC response`);
    }
  } finally {
    inflight.delete(key);
  }
}

function ensureSession({ launch }) {
  if (session) return Promise.resolve(session);
  if (!sessionPromise) {
    const p = openSession({ launch });
    sessionPromise = p;
    const clear = () => {
      if (sessionPromise === p) sessionPromise = null;
    };
    p.then(clear, clear);
  }
  return sessionPromise;
}

// Waits up to waitMs for a session. If the app is still showing its approval
// dialog, gives up with ApprovalPending but leaves the initialize running, so
// approving the dialog later completes it (and never opens a second dialog).
function waitSession({ launch, waitMs }) {
  const p = ensureSession({ launch });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ApprovalPending('approval pending')), waitMs);
    p.then(
      (s) => {
        clearTimeout(timer);
        resolve(s);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// The app answered initialize with an error (for example, the user clicked "Don't Allow").
class InitRefused extends Error {}

function dropSession(s) {
  if (session === s) session = null;
}

async function openSession({ launch }) {
  let launched = false;
  if (!(await portOpen())) {
    if (!launch) throw new UpstreamDown('connection refused');
    await launchApp();
    launched = true;
  }
  const initMsg = {
    jsonrpc: '2.0',
    id: `bridge-init-${++initSeq}`,
    method: 'initialize',
    params: {
      protocolVersion: clientInit?.protocolVersion || DEFAULT_PROTOCOL,
      // The relay cannot answer requests from the app, so advertise none.
      capabilities: {},
      clientInfo: clientInit?.clientInfo || { name: 'iwork-mcp-bridge', version: VERSION },
    },
  };
  const slow = setTimeout(
    () => log(`waiting for the user to allow "${initMsg.params.clientInfo.name}" in ${app.name}'s dialog`),
    3000,
  );
  let r;
  try {
    r = await post(initMsg, { s: null, timeoutMs: APPROVAL_WAIT_MS });
  } catch (err) {
    if (err instanceof UpstreamDown) err.launched = launched;
    if (err.name === 'TimeoutError') throw new InitRefused(`no answer within ${APPROVAL_WAIT_MS / 60000} minutes`);
    throw err;
  } finally {
    clearTimeout(slow);
  }
  if (!r.response || r.response.error || !r.response.result) {
    const reason = r.response?.error?.message || `HTTP ${r.status}`;
    log(`initialize refused: ${reason}`);
    throw new InitRefused(reason);
  }
  const result = r.response.result;
  const s = {
    id: r.headers.get('mcp-session-id'),
    protocolVersion: result.protocolVersion || DEFAULT_PROTOCOL,
    initResult: result,
  };
  // The app rejects tools/list until it has seen this notification.
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { s, timeoutMs: NOTIFY_TIMEOUT_MS });
  session = s;
  log(`connected to ${app.name} (session ${s.id || 'none'})`);
  checkToolsChanged(s);
  return s;
}

// After a reconnect the app's tools may differ from what the client holds.
async function checkToolsChanged(s) {
  if (lastToolsJson === null) return; // the client has not listed tools yet
  try {
    const r = await post({ jsonrpc: '2.0', id: `bridge-tools-${++initSeq}`, method: 'tools/list' }, { s, timeoutMs: NOTIFY_TIMEOUT_MS });
    const tools = r.response?.result?.tools;
    if (Array.isArray(tools) && JSON.stringify(tools) !== lastToolsJson) {
      lastToolsJson = JSON.stringify(tools);
      log('tool list changed; notifying client');
      send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    }
  } catch (err) {
    log(`could not compare tool lists: ${err.message}`);
  }
}

async function post(msg, { s, timeoutMs, signal }) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (s?.id) headers['mcp-session-id'] = s.id;
  if (s?.protocolVersion) headers['mcp-protocol-version'] = s.protocolVersion;

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(msg),
      signal: combineSignals(AbortSignal.timeout(timeoutMs), signal),
    });
  } catch (err) {
    if (isRefused(err)) throw new UpstreamDown('connection refused');
    throw err;
  }

  let messages = [];
  const type = res.headers.get('content-type') || '';
  if (type.includes('text/event-stream')) {
    messages = await readEventStream(res, msg.id);
  } else {
    const text = await res.text();
    if (text.trim()) {
      try {
        const parsed = JSON.parse(text);
        messages = Array.isArray(parsed) ? parsed : [parsed];
      } catch {
        // not JSON; the status code tells the caller what happened
      }
    }
  }

  let response = null;
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    if (msg.id !== undefined && m.id === msg.id && !('method' in m)) response = m;
    else if (typeof m.method === 'string' && (m.id === undefined || m.id === null)) send({ jsonrpc: '2.0', ...m });
  }
  return { status: res.status, headers: res.headers, response };
}

async function readEventStream(res, wantedId) {
  const messages = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let data = [];
  const flush = () => {
    if (!data.length) return false;
    const text = data.join('\n');
    data = [];
    try {
      const m = JSON.parse(text);
      messages.push(m);
      return m && m.id === wantedId && !('method' in m);
    } catch {
      return false;
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (line === '') {
        if (flush()) {
          reader.cancel().catch(() => {});
          return messages;
        }
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
  }
  if (buffer.startsWith('data:')) data.push(buffer.slice(5).replace(/^ /, ''));
  flush();
  return messages;
}

function portOpen(timeoutMs = CONNECT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    const sock = connect({ host: url.hostname, port });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

async function launchApp() {
  log(`opening ${app.name} (${app.bundleId})`);
  await new Promise((resolve) => execFile('/usr/bin/open', ['-b', app.bundleId], () => resolve()));
  const deadline = Date.now() + LAUNCH_WAIT_MS;
  while (Date.now() < deadline) {
    if (await portOpen()) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new UpstreamDown(`${app.name} did not start its MCP server`, { launched: true });
}

// ---------- helpers ----------

function isRefused(err) {
  const code = err?.cause?.code || err?.code;
  return code === 'ECONNREFUSED' || code === 'EADDRNOTAVAIL';
}

function combineSignals(a, b) {
  if (!b) return a;
  const ctl = new AbortController();
  const abort = (sig) => ctl.abort(sig.reason);
  if (a.aborted) abort(a);
  else if (b.aborted) abort(b);
  else {
    a.addEventListener('abort', () => abort(a), { once: true });
    b.addEventListener('abort', () => abort(b), { once: true });
  }
  return ctl.signal;
}

function keyOf(id) {
  return typeof id === 'string' ? `s:${id}` : `n:${id}`;
}

// Claude Desktop may pass an unfilled "${user_config.x}" through; treat it as unset.
function setting(name) {
  const v = process.env[name];
  if (!v || v.startsWith('${')) return '';
  return v.trim();
}

function positiveNumber(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function readVersion() {
  try {
    return JSON.parse(readFileSync(new URL('./version.json', import.meta.url), 'utf8')).version;
  } catch {
    return 'dev';
  }
}

function log(text) {
  process.stderr.write(`[iwork-mcp-bridge:${appKey}] ${text}\n`);
}

// ---------- main ----------

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const s = session;
  if (s?.id) {
    try {
      await fetch(url, {
        method: 'DELETE',
        headers: { 'mcp-session-id': s.id },
        signal: AbortSignal.timeout(2000),
      });
    } catch {
      // the app may already be gone
    }
  }
  process.exit(0);
}

const pending = new Set();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const p = handle(msg).catch((err) => log(`unexpected: ${err.stack || err}`));
  pending.add(p);
  p.finally(() => pending.delete(p));
});
rl.on('close', async () => {
  await Promise.allSettled([...pending]);
  shutdown();
});
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

log(`v${VERSION} relaying to ${url.href}${autoLaunch ? ' (auto-launch on)' : ''}`);
