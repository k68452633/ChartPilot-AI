// One turn (or test) = one CLI process. Owns the turnDir, the pipe bridge, the limits and cleanup.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { resolveCli, resolveNpm, getVersion } from './resolve-cli.mjs';
import { splitText } from './framing.mjs';
import { startBridge, pipeName, newSecret } from './mcp-server.mjs';
import { TurnLog } from './turn-log.mjs';
import {
  getVendor,
  cleanEnv,
  makeError,
  clip,
  classify,
  EFFORTS,
  SYSTEM_NOTE,
  VendorError,
  decideProxyBypass,
  planUpdate,
  versionStatus,
  parseVersion,
} from './vendors.mjs';

export const DEFAULT_LIMITS = { maxToolCalls: 3000, turnTimeoutMs: 86_400_000, toolTimeoutMs: 300_000 }; // 24 h, matches CLI_LIMITS
const MAX_ARGS_BYTES = 900_000;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const TOOL_RE = /^[A-Za-z0-9_-]{1,64}$/;
const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
export const MAX_IMAGES = 20;
// Inbound native-messaging frames are capped at 64 MiB (framing.mjs); leave room for the rest of the message.
export const MAX_IMAGES_BASE64_BYTES = 48 * 1024 * 1024;
export const MAX_INJECT_TEXT_CHARS = 300_000; // same as the panel's prompt cap (MAX_PROMPT_CHARS)
// After a `result` with an injected line the CLI has not echoed yet: how long to wait for the echo.
export const REPLAY_TIMEOUT_MS = 60_000;

export function tmpBase(env = process.env) {
  return path.join(env.TEMP || env.TMP || os.tmpdir(), 'chartpilot');
}

function posInt(v, dflt) {
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : dflt;
}

// Returns { ok:true, req } or { ok:false, message }.
export function validateStart(msg) {
  if (!msg || typeof msg !== 'object') return { ok: false, message: 'not an object' };
  if (!ID_RE.test(String(msg.turnId ?? ''))) return { ok: false, message: 'bad turnId' };
  if (!getVendor(msg.vendor)) return { ok: false, message: `unknown vendor ${String(msg.vendor).slice(0, 40)}` };
  if (msg.effort && !EFFORTS.includes(msg.effort)) return { ok: false, message: 'bad effort' };
  if (typeof msg.prompt !== 'string' || !msg.prompt) return { ok: false, message: 'empty prompt' };
  const tools = Array.isArray(msg.tools) ? msg.tools : [];
  for (const t of tools) {
    if (!t || !TOOL_RE.test(String(t.name ?? ''))) return { ok: false, message: 'bad tool name' };
  }
  const images = Array.isArray(msg.images) ? msg.images : [];
  const badImages = checkImages(images);
  if (badImages) return { ok: false, message: badImages };
  const l = msg.limits ?? {};
  return {
    ok: true,
    req: {
      turnId: msg.turnId,
      vendor: getVendor(msg.vendor),
      model: typeof msg.model === 'string' ? msg.model : '',
      effort: msg.effort || '',
      bypassLocalProxy: msg.bypassLocalProxy !== false, // default on: skip a loopback ANTHROPIC_BASE_URL (claude only)
      systemPrompt: typeof msg.systemPrompt === 'string' ? msg.systemPrompt : '',
      prompt: msg.prompt,
      images,
      tools: tools.map((t) => ({
        name: t.name,
        description: String(t.description ?? ''),
        inputSchema: t.parameters && typeof t.parameters === 'object' ? t.parameters : { type: 'object', properties: {} },
      })),
      limits: {
        maxToolCalls: Number.isFinite(l.maxToolCalls) && l.maxToolCalls >= 0 ? Math.floor(l.maxToolCalls) : DEFAULT_LIMITS.maxToolCalls,
        turnTimeoutMs: posInt(l.turnTimeoutMs, DEFAULT_LIMITS.turnTimeoutMs),
        toolTimeoutMs: posInt(l.toolTimeoutMs, DEFAULT_LIMITS.toolTimeoutMs),
        replayTimeoutMs: posInt(l.replayTimeoutMs, REPLAY_TIMEOUT_MS),
      },
    },
  };
}

// Returns '' when the images are acceptable, else the reason.
function checkImages(images) {
  if (images.length > MAX_IMAGES) return `at most ${MAX_IMAGES} images per turn (got ${images.length})`;
  let imageChars = 0;
  for (const im of images) {
    if (!im || !IMAGE_EXT[im.mediaType] || typeof im.base64 !== 'string') return 'bad image';
    imageChars += im.base64.length;
  }
  if (imageChars > MAX_IMAGES_BASE64_BYTES) {
    return `images too large: ${Math.ceil(imageChars / 1048576)} MiB base64 (limit ${MAX_IMAGES_BASE64_BYTES / 1048576} MiB)`;
  }
  return '';
}

// {type:'inject', turnId, id, text, images?}: a message the user sends while the turn runs.
export function validateInject(msg) {
  if (!ID_RE.test(String(msg?.id ?? ''))) return { ok: false, message: 'bad id' };
  const text = typeof msg.text === 'string' ? msg.text : '';
  if (text.length > MAX_INJECT_TEXT_CHARS) return { ok: false, message: 'text too long' };
  const images = Array.isArray(msg.images) ? msg.images : [];
  const badImages = checkImages(images);
  if (badImages) return { ok: false, message: badImages };
  if (!text.trim() && !images.length) return { ok: false, message: 'empty' };
  return { ok: true, id: String(msg.id), text: text.trim() ? text : '請分析附加內容', images };
}

function addUsage(a, b) {
  if (!a) return b;
  if (!b) return a;
  return { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens };
}

// Kill a process tree by the PID we spawned (never by name).
export function killTree(child) {
  return new Promise((resolve) => {
    const pid = child?.pid;
    if (!pid || child.exitCode !== null || child.signalCode) return resolve();
    if (process.platform === 'win32') {
      const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', shell: false });
      k.on('error', () => resolve());
      k.on('exit', () => resolve());
    } else {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
      resolve();
    }
  });
}

// Remove turn dirs older than maxAgeMs under <tmp>\chartpilot (startup sweep).
export function sweepOld(base, maxAgeMs = 48 * 3600 * 1000) { // > turnTimeoutMs (24 h), so a running turn dir is never swept
  let names = [];
  try {
    names = fs.readdirSync(base);
  } catch {
    return 0;
  }
  let n = 0;
  for (const name of names) {
    const p = path.join(base, name);
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (Date.now() - st.mtimeMs > maxAgeMs) {
        fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        n++;
      }
    } catch {
      /* ignore */
    }
  }
  return n;
}

export class Turn {
  // ctx: { send(obj), helperPath, nodePath?, env?, tmpBase? }
  constructor(req, ctx) {
    this.req = req;
    this.ctx = ctx;
    this.turnId = req.turnId;
    this.vendor = req.vendor;
    this.env = ctx.env ?? process.env;
    this.base = ctx.tmpBase ?? tmpBase(this.env);
    this.turnDir = path.join(this.base, this.turnId);
    this.toolNames = new Set(req.tools.map((t) => t.name));
    this.hasTools = req.tools.length > 0;
    this.finished = false;
    this.pending = new Map();
    this.callCount = 0;
    this.seq = 0;
    this.stderrTail = '';
    this.noise = '';
    this.sawText = false;
    this.imageDropped = false;
    this.child = null;
    this.bridge = null;
    this.timer = null;
    this.log = null; // TurnLog (null = logging off for this turn)
    this.t0 = 0;
    this.exitCode = null;
    this.exitSignal = null;
    this.cmdArgs = null;
    this.sysChars = null;
    this.canInject = false; // claude turn with tools: stdin stays open
    this.injects = new Map(); // line uuid -> inject id, not yet echoed by the CLI
    this.injectIds = new Set();
    this.held = null; // `done` of an earlier result, while the CLI still owes an answer to an injected line
    this.replayTimer = null;
    this.needGap = false; // blank line before the next answer's text
    this.usage = undefined;
    this.donePromise = new Promise((r) => (this._resolve = r));
  }

  // Per-turn log (see turn-log.mjs). Never throws: a log problem must not touch the turn.
  _openLog() {
    try {
      this.t0 = Date.now();
      const log = new TurnLog({ env: this.env, home: this.ctx.home, turnId: this.turnId, vendorName: this.vendor.name });
      if (!log.open()) return;
      this.log = log;
      log.text('prompt.md', this.req.prompt);
      log.touchStreams();
      this._logRequest();
    } catch {
      this.log = null;
    }
  }

  _logRequest() {
    try {
      const { req } = this;
      this.log?.setRequest({
        vendor: this.vendor.name,
        model: req.model,
        effort: req.effort,
        cliVersion: this.cliVersion ?? null,
        cli: this.cli ? { command: this.cli.command, path: this.cli.path } : null,
        args: this.cmdArgs, // arguments only: no environment values
        proxy: this.proxy ?? null,
        bypassLocalProxy: req.bypassLocalProxy,
        promptChars: req.prompt.length,
        systemChars: this.sysChars,
        images: req.images.map((im) => ({
          mediaType: im.mediaType,
          bytes: Math.floor((im.base64.length * 3) / 4) - (im.base64.endsWith('==') ? 2 : im.base64.endsWith('=') ? 1 : 0),
        })),
        hasTools: this.hasTools,
        toolNames: [...this.toolNames],
        limits: req.limits,
      });
    } catch {
      /* ignore */
    }
  }

  _logResult(final) {
    try {
      this.log?.result({
        ...final,
        durationMs: Date.now() - this.t0,
        exitCode: this.child?.exitCode ?? this.exitCode,
        signal: this.child?.signalCode ?? this.exitSignal,
      });
    } catch {
      /* ignore */
    }
  }

  run() {
    this._openLog();
    this.timer = setTimeout(
      () => this.finish(makeError('TIMEOUT', this.vendor, `turn exceeded ${this.req.limits.turnTimeoutMs} ms`)),
      this.req.limits.turnTimeoutMs,
    );
    this._start().catch((e) => this.finish(makeError('CLI_ERROR', this.vendor, e?.stack ?? String(e))));
    return this.donePromise;
  }

  _send(o) {
    try {
      this.ctx.send(o);
    } catch {
      /* host gone */
    }
  }

  async _start() {
    const { vendor, req } = this;
    this.cli = resolveCli(vendor, { env: this.env, nodePath: this.ctx.nodePath });
    if (!this.cli) return this.finish(makeError('CLI_MISSING', vendor, `${vendor.bin} not found`));
    const baseEnv = cleanEnv(this.env);
    this.cliVersion = await getVersion(this.cli, baseEnv);
    if (this.finished) return;
    this.proxy =
      vendor.name === 'claude'
        ? decideProxyBypass({ env: this.env, home: this.ctx.home, enabled: req.bypassLocalProxy })
        : { apply: false, host: '', reason: 'none' };

    fs.mkdirSync(this.turnDir, { recursive: true });
    let sys = req.systemPrompt + (this.hasTools ? SYSTEM_NOTE : '');
    if (!sys.trim()) sys = '請使用繁體中文簡潔回答。';
    fs.writeFileSync(path.join(this.turnDir, 'system.md'), sys, 'utf8');
    this.sysChars = sys.length;
    this.log?.text('system.md', sys);

    // every image goes to the turn dir; vendors get { path, mediaType, base64 } per image
    const images = req.images.map((im, i) => {
      const p = path.join(this.turnDir, `img${i}.${IMAGE_EXT[im.mediaType]}`);
      fs.writeFileSync(p, Buffer.from(im.base64, 'base64'));
      return { path: p, mediaType: im.mediaType, base64: im.base64 };
    });

    if (this.hasTools) {
      const pipe = pipeName(this.turnId, this.turnDir);
      const secret = newSecret();
      fs.writeFileSync(
        path.join(this.turnDir, 'bridge.json'),
        JSON.stringify({ v: 1, pipe, secret, tools: req.tools }),
        'utf8',
      );
      this.bridge = startBridge({ pipe, secret, onCall: (name, args) => this._onCall(name, args) });
      await this.bridge.ready;
      if (this.finished) return;
    }

    let cmd;
    try {
      cmd = vendor.buildCommand({
        turnDir: this.turnDir,
        systemPrompt: sys,
        prompt: req.prompt,
        hasTools: this.hasTools,
        toolNames: [...this.toolNames],
        model: req.model,
        effort: req.effort,
        images,
        nodePath: this.ctx.nodePath ?? process.execPath,
        helperPath: this.ctx.helperPath,
        env: this.env,
        proxyBypass: this.proxy,
      });
    } catch (e) {
      if (e instanceof VendorError) return this.finish(makeError(e.code, vendor, e.message));
      throw e;
    }
    for (const [name, content] of Object.entries(cmd.files)) {
      const file = path.join(this.turnDir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true }); // agy: .agents\mcp_config.json
      fs.writeFileSync(file, content, 'utf8');
    }
    this.imageDropped = !!cmd.imageDropped;
    this.state = vendor.newState({ hasTools: this.hasTools, toolNames: [...this.toolNames] });
    this.cmdArgs = [...this.cli.prefixArgs, ...cmd.args];
    this._logRequest();

    this._send({
      type: 'ready',
      turnId: this.turnId,
      logDir: this.log?.dir ?? '',
      vendor: vendor.name,
      cliVersion: this.cliVersion,
      cliPath: this.cli.path,
      proxyBypassed: this.proxy.apply ? this.proxy.host : '',
      ...(cmd.inject ? { inject: true } : {}),
    });

    const child = spawn(this.cli.command, [...this.cli.prefixArgs, ...cmd.args], {
      cwd: this.turnDir,
      env: cleanEnv(this.env, cmd.env),
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.on('error', (e) => {
      const code = e.code === 'ENOENT' ? 'CLI_MISSING' : 'CLI_ERROR';
      this.finish(makeError(code, vendor, `spawn failed: ${e.message}`));
    });
    child.stdin.on('error', () => {});
    if (cmd.inject) {
      this.canInject = true;
      child.stdin.write(cmd.stdin, 'utf8'); // stays open for injected messages until the turn ends
    } else {
      child.stdin.end(cmd.stdin ?? '', 'utf8');
    }

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      this.stderrTail = (this.stderrTail + d).slice(-4096);
      this.log?.stderr(d);
    });
    const dec = new StringDecoder('utf8');
    let buf = '';
    child.stdout.on('data', (d) => {
      const s = dec.write(d);
      buf += s;
      if (!s.includes('\n')) return; // an echoed line with images spans many chunks
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) this._logEvent(line);
        this._line(line);
      }
    });
    child.stdout.on('end', () => {
      buf += dec.end();
      if (buf.trim()) this._logEvent(buf);
      if (buf.trim()) this._line(buf);
      buf = '';
    });
    child.on('close', (code, signal) => this._onClose(code, signal));
  }

  // Echoed input lines carry the images as base64: keep those out of the log.
  _logEvent(line) {
    const echo = line.includes('"isReplay"');
    this.log?.event(echo ? line.replace(/("data":\s*")[A-Za-z0-9+/=]{64,}"/g, '$1<omitted>"') : line);
  }

  // A message from the user while the CLI works. Unknown, finished or invalid: ignored, the turn goes on
  // (the panel never gets `injected` for it and sends it as the next message).
  inject(m) {
    if (this.finished || !this.canInject || m?.turnId !== this.turnId) return;
    const v = validateInject(m);
    if (!v.ok || this.injectIds.has(v.id)) return;
    const uuid = crypto.randomUUID();
    this.injectIds.add(v.id);
    this.injects.set(uuid, v.id);
    this.child.stdin.write(this.vendor.userLine(v.text, v.images, uuid), 'utf8');
  }

  _onReplay(uuid) {
    const id = this.injects.get(uuid);
    if (id === undefined) return; // the echo of the first prompt
    this.injects.delete(uuid);
    clearTimeout(this.replayTimer);
    this._send({ type: 'injected', turnId: this.turnId, id });
  }

  // A successful result. With stdin open it ends the turn only when the CLI has echoed every injected line;
  // otherwise the CLI answers those lines next, and that answer's result comes through here again.
  _onResult(m) {
    if (!this.canInject) return this.finish(m);
    this.usage = addUsage(this.usage, m.usage);
    const done = this.usage ? { ...m, usage: this.usage } : m;
    if (m.stopReason !== 'end_turn' || !this.injects.size) return this.finish(done);
    this.held = done;
    this.needGap = this.sawText;
    clearTimeout(this.replayTimer);
    this.replayTimer = setTimeout(() => this.finish(this.held), this.req.limits.replayTimeoutMs);
  }

  _line(line) {
    if (this.finished || !line.trim()) return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      this.noise = (this.noise + line + '\n').slice(-2048);
      return;
    }
    for (const m of this.vendor.parseEvent(obj, this.state)) {
      if (this.finished) return;
      if (m.type === 'textDelta' || m.type === 'thinkingDelta') {
        if (m.type === 'textDelta') {
          this.sawText = true;
          if (this.needGap) {
            this.needGap = false;
            this._send({ type: 'textDelta', turnId: this.turnId, text: '\n\n' });
          }
        }
        for (const part of splitText(m.text)) this._send({ type: m.type, turnId: this.turnId, text: part });
      } else if (m.type === 'progress') {
        // 進度訊號：階段改變立即送出，同一階段最多每 500 ms 送一次
        const key = `${m.stage}:${m.name ?? ''}`;
        const now = Date.now();
        if (key !== this.progressKey || now - (this.progressAt ?? 0) >= 500) {
          this.progressKey = key;
          this.progressAt = now;
          this._send({ type: 'progress', turnId: this.turnId, stage: m.stage, name: m.name ?? '', chars: m.chars ?? 0 });
        }
      } else if (m.type === 'replay') {
        this._onReplay(m.uuid);
      } else if (m.type === 'done') {
        this._onResult(m);
      } else if (m.type === 'error') {
        this.finish(m);
      }
    }
  }

  _onClose(code, signal) {
    this.exitCode = code;
    this.exitSignal = signal ?? null;
    if (this.finished) return;
    if (code === 0 && this.held) return this.finish(this.held); // CLI left without answering the injected line
    const lastErr = this.state?.lastError ?? '';
    const detail = [lastErr, this.stderrTail.trim(), this.noise.trim()].filter(Boolean).join('\n');
    if (code === 0 && this.sawText) return this.finish({ type: 'done', stopReason: 'end_turn' });
    const text = `exit ${code ?? signal}${detail ? `: ${detail}` : ''}`;
    const errCode = code === 0 ? 'CLI_ERROR' : (this.vendor.classify ?? classify)(detail);
    this.finish(makeError(errCode, this.vendor, text));
  }

  async _onCall(name, args) {
    if (this.finished) return { isError: true, text: 'turn already ended' };
    if (!this.toolNames.has(name)) return { isError: true, text: `unknown tool: ${name}` };
    this.callCount++;
    this.needGap = false; // the panel adds its own blank line after a tool call
    if (this.callCount > this.req.limits.maxToolCalls) {
      setImmediate(() => this.finish({ type: 'done', stopReason: 'max_tool_calls' }));
      return { isError: true, text: `tool call limit reached (${this.req.limits.maxToolCalls})` };
    }
    if (Buffer.byteLength(JSON.stringify(args)) > MAX_ARGS_BYTES) {
      return { isError: true, text: 'tool arguments too large (> 900 KB)' };
    }
    const callId = `c${++this.seq}`;
    const ms = this.req.limits.toolTimeoutMs;
    const p = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(callId);
        resolve({ isError: true, text: `tool timed out after ${ms} ms` });
      }, ms);
      this.pending.set(callId, { resolve, timer });
    });
    this._send({ type: 'toolCall', turnId: this.turnId, callId, name, args });
    return p;
  }

  toolResult(m) {
    const p = this.pending.get(m?.callId);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(m.callId);
    let text = typeof m.result === 'string' ? m.result : JSON.stringify(m.result);
    if (text === undefined) text = '';
    p.resolve({ isError: !!m.isError, text });
  }

  cancel() {
    return this.finish({ type: 'done', stopReason: 'cancelled' });
  }

  // Host disconnected (stdin EOF): no message, just stop everything.
  abort() {
    return this.finish(null);
  }

  async finish(msg) {
    if (this.finished) return this.donePromise;
    this.finished = true;
    clearTimeout(this.timer);
    clearTimeout(this.replayTimer);
    this.canInject = false;
    this.child?.stdin?.end();
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve({ isError: true, text: 'turn ended' });
    }
    this.pending.clear();
    let final = { type: 'aborted', turnId: this.turnId }; // abort(): the host went away, nothing is sent
    if (msg) {
      const out = { ...msg, turnId: this.turnId };
      delete out.kill;
      if (out.type === 'done') out.imageDropped = this.imageDropped;
      if (out.type === 'error') out.detail = clip(out.detail);
      if (out.type === 'error' && this.log?.dir) out.logDir = this.log.dir;
      if (out.type === 'error' && out.code === 'CLI_OUTDATED') {
        // The panel offers a one-click update: tell it which CLI, which version, what is needed and the exact command.
        const st = versionStatus(this.vendor.name, this.req.model, this.cliVersion, out.detail);
        Object.assign(out, {
          vendor: this.vendor.name,
          cliVersion: st.version,
          requiredVersion: st.minVersion,
          updateCommand: planUpdate(this.vendor, this.cli).display,
        });
      }
      final = out;
    }
    this._logRequest();
    this._logResult(final); // written before the message goes out, so the file exists when the panel shows the path
    if (msg) this._send(final);
    try {
      await killTree(this.child);
      await this.bridge?.close();
      await this._removeDir();
    } catch {
      /* best effort */
    }
    this._logResult(final); // again: now with the exit code of the killed CLI
    this.log?.close();
    this._resolve();
    return this.donePromise;
  }

  async _removeDir() {
    const rel = path.relative(this.base, this.turnDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return; // S1: only inside <tmp>\chartpilot
    await fs.promises.rm(this.turnDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

// ------------------------------------------------------------------ test
// Returns a handle { promise, toolResult, cancel, abort } like a Turn. Always ends with one testResult.
export function startTest(msg, ctx) {
  const vendor = getVendor(msg?.vendor);
  const t0 = Date.now();
  const result = (o) =>
    ctx.send({
      type: 'testResult',
      ok: false,
      code: 'CLI_ERROR',
      message: '',
      vendor: msg?.vendor ?? '',
      cliPath: '',
      cliVersion: '',
      proxyBypassed: '',
      reply: '',
      latencyMs: Date.now() - t0,
      ...o,
    });
  if (!vendor) {
    result({ code: 'BAD_REQUEST', message: makeError('BAD_REQUEST', null, '', '未知的供應商').message });
    return { promise: Promise.resolve(), toolResult() {}, cancel() {}, abort() {} };
  }
  const id = `test-${crypto.randomBytes(6).toString('hex')}`;
  const v = validateStart({
    turnId: id,
    vendor: vendor.name,
    model: typeof msg.model === 'string' ? msg.model : '',
    effort: 'low',
    bypassLocalProxy: msg.bypassLocalProxy,
    systemPrompt: '',
    prompt: 'Reply OK',
    tools: [],
    limits: { maxToolCalls: 0, turnTimeoutMs: 60_000, toolTimeoutMs: 60_000 },
  });
  let reply = '';
  let info = { cliPath: '', cliVersion: '', proxyBypassed: '' };
  let sent = false;
  const turn = new Turn(v.req, {
    ...ctx,
    send(m) {
      if (m.type === 'ready') info = { cliPath: m.cliPath ?? '', cliVersion: m.cliVersion ?? '', proxyBypassed: m.proxyBypassed ?? '' };
      else if (m.type === 'textDelta') reply += m.text;
      else if (m.type === 'done' || m.type === 'error') {
        if (sent) return;
        sent = true;
        if (m.type === 'done' && m.stopReason === 'end_turn') {
          result({ ok: true, code: 'OK', message: `${vendor.label} 連線成功`, vendor: vendor.name, reply: clip(reply.trim(), 2000), ...info });
        } else if (m.type === 'done') {
          result({ code: 'CLI_ERROR', message: makeError('CLI_ERROR', vendor, '', '測試未正常結束').message, vendor: vendor.name, ...info });
        } else {
          result({ code: m.code, message: m.message, detail: clip(m.detail ?? '', 2000), vendor: vendor.name, reply: clip(reply.trim(), 2000), ...info, ...(m.code === 'CLI_OUTDATED' ? { requiredVersion: m.requiredVersion ?? '', updateCommand: m.updateCommand ?? '' } : {}) });
        }
      }
    },
  });
  return {
    promise: turn.run(),
    toolResult() {},
    cancel: () => turn.cancel(),
    abort: () => turn.abort(),
  };
}

// ------------------------------------------------------------------ version check (no model call)
export const UPDATE_TIMEOUT_MS = 300_000;
const MAX_PROGRESS_LINES = 400;
const NO_PROXY = { apply: false, host: '', reason: 'none' };

// ctx: { send, env?, home?, nodePath?, resolveCli?, getVersion? } (the last two are test seams)
// msg: { vendor, model?, bypassLocalProxy? }. Always ends with one versionResult.
export function startVersion(msg, ctx) {
  const vendor = getVendor(msg?.vendor);
  const base = {
    type: 'versionResult',
    ok: false,
    vendor: vendor?.name ?? '',
    code: '',
    message: '',
    cliPath: '',
    cliVersion: '',
    version: '',
    minVersion: '',
    outdated: false,
    updateCommand: '',
    proxyBypassed: '',
    proxyHost: '',
    proxyReason: 'none',
  };
  const send = (o) => {
    try {
      ctx.send({ ...base, ...o });
    } catch {
      /* host gone */
    }
  };
  const run = async () => {
    if (!vendor) return send({ code: 'BAD_REQUEST', message: makeError('BAD_REQUEST', null, '', '未知的供應商').message });
    const env = ctx.env ?? process.env;
    const cli = (ctx.resolveCli ?? resolveCli)(vendor, { env, nodePath: ctx.nodePath });
    if (!cli) return send({ code: 'CLI_MISSING', message: makeError('CLI_MISSING', vendor, `${vendor.bin} not found`).message });
    const text = await (ctx.getVersion ?? getVersion)(cli, cleanEnv(env));
    const model = typeof msg.model === 'string' ? msg.model : '';
    const st = versionStatus(vendor.name, model, text);
    const proxy = vendor.name === 'claude' ? decideProxyBypass({ env, home: ctx.home, enabled: msg.bypassLocalProxy }) : NO_PROXY;
    send({
      ok: true,
      code: 'OK',
      cliPath: cli.path,
      cliVersion: text,
      version: st.version,
      minVersion: st.minVersion,
      outdated: st.outdated,
      updateCommand: planUpdate(vendor, cli).display,
      proxyBypassed: proxy.apply ? proxy.host : '',
      proxyHost: proxy.host,
      proxyReason: proxy.reason,
    });
  };
  const promise = run().catch((e) => send({ code: 'CLI_ERROR', message: makeError('CLI_ERROR', vendor, e?.message ?? String(e)).message }));
  return { promise, toolResult() {}, cancel() {}, abort() {} };
}

// ------------------------------------------------------------------ update (fixed whitelisted commands only)
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g; // eslint-disable-line no-control-regex

// ctx: { send, env?, nodePath?, spawn?, resolveCli?, resolveNpm?, getVersion?, updateTimeoutMs? } (spawn/resolve*/getVersion: test seams)
// msg: { vendor }. Nothing else from the message is used. Emits updateProgress lines, then exactly one updateResult.
export function startUpdate(msg, ctx) {
  const vendor = getVendor(msg?.vendor);
  const env = ctx.env ?? process.env;
  const spawnFn = ctx.spawn ?? spawn;
  const timeoutMs = ctx.updateTimeoutMs ?? UPDATE_TIMEOUT_MS;
  const getVer = ctx.getVersion ?? getVersion;
  const base = {
    type: 'updateResult',
    ok: false,
    vendor: vendor?.name ?? '',
    command: '',
    oldVersion: '',
    newVersion: '',
    unchanged: false,
    code: '',
    error: '',
    detail: '',
  };
  let child = null;
  let timer = null;
  let finished = false;
  let resolveDone;
  const donePromise = new Promise((r) => (resolveDone = r));
  const send = (o) => {
    try {
      ctx.send(o);
    } catch {
      /* host gone */
    }
  };
  const finish = (o) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    send({ ...base, ...o });
    resolveDone();
  };

  async function run() {
    if (!vendor) return finish({ code: 'BAD_REQUEST', error: makeError('BAD_REQUEST', null, '', '未知的供應商').message });
    const cli = (ctx.resolveCli ?? resolveCli)(vendor, { env, nodePath: ctx.nodePath });
    if (!cli) return finish({ code: 'CLI_MISSING', error: makeError('CLI_MISSING', vendor, `${vendor.bin} not found`).message });
    const oldVersion = parseVersion(await getVer(cli, cleanEnv(env)));
    if (finished) return;
    const plan = planUpdate(vendor, cli);
    let exec;
    if (plan.kind === 'npm') {
      const npm = (ctx.resolveNpm ?? resolveNpm)({ env, nodePath: ctx.nodePath });
      if (!npm) {
        return finish({
          code: 'NPM_MISSING',
          command: plan.display,
          oldVersion,
          error: `找不到 npm（請先安裝 Node.js）。請改在終端機手動執行：${plan.display}`,
        });
      }
      exec = { command: npm.command, args: [...npm.prefixArgs, ...plan.args] };
    } else {
      exec = { command: cli.command, args: [...cli.prefixArgs, ...plan.args] };
    }

    let tail = '';
    let sent = 0;
    const carry = { out: '', err: '' };
    const feed = (key, chunk) => {
      const text = String(chunk);
      tail = (tail + text).slice(-4096);
      carry[key] += text.replace(ANSI_RE, '');
      const lines = carry[key].split(/\r\n|\n|\r/);
      carry[key] = lines.pop() ?? '';
      for (const l of lines) {
        if (!l.trim() || sent >= MAX_PROGRESS_LINES) continue;
        sent++;
        send({ type: 'updateProgress', vendor: vendor.name, line: clip(l.trim(), 300) });
      }
    };

    try {
      child = spawnFn(exec.command, exec.args, {
        cwd: os.tmpdir(),
        env: cleanEnv(env),
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return finish({ code: 'UPDATE_FAILED', command: plan.display, oldVersion, error: `無法啟動更新指令：${e?.message ?? e}。請改在終端機手動執行：${plan.display}` });
    }
    timer = setTimeout(() => {
      void killTree(child);
      finish({ code: 'TIMEOUT', command: plan.display, oldVersion, error: `更新逾時（超過 ${Math.round(timeoutMs / 60000)} 分鐘），已中止。請改在終端機手動執行：${plan.display}`, detail: clip(tail.trim(), 2000) });
    }, timeoutMs);
    child.on('error', (e) => {
      const missing = e?.code === 'ENOENT';
      finish({
        code: missing ? 'CLI_MISSING' : 'UPDATE_FAILED',
        command: plan.display,
        oldVersion,
        error: `無法啟動更新指令（${e?.message ?? e}）。請改在終端機手動執行：${plan.display}`,
      });
    });
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', (d) => feed('out', d));
    child.stderr?.on('data', (d) => feed('err', d));
    child.on('close', async (code, signal) => {
      if (finished) return;
      if (code !== 0) {
        return finish({
          code: 'UPDATE_FAILED',
          command: plan.display,
          oldVersion,
          error: `更新失敗（結束碼 ${code ?? signal}）。若出現權限錯誤請以系統管理員身分開啟終端機，並手動執行：${plan.display}`,
          detail: clip(tail.trim(), 2000),
        });
      }
      let newVersion = '';
      try {
        const after = (ctx.resolveCli ?? resolveCli)(vendor, { env, nodePath: ctx.nodePath });
        if (after) newVersion = parseVersion(await getVer(after, cleanEnv(env)));
      } catch {
        /* version after update is best effort */
      }
      finish({ ok: true, code: 'OK', command: plan.display, oldVersion, newVersion, unchanged: !!newVersion && newVersion === oldVersion });
    });
  }

  const stop = async () => {
    if (finished) return;
    await killTree(child);
    finish({ code: 'CANCELLED', error: '已取消更新。' });
  };
  void run().catch((e) => finish({ code: 'CLI_ERROR', error: makeError('CLI_ERROR', vendor, e?.message ?? String(e)).message }));
  return { promise: donePromise, toolResult() {}, cancel: stop, abort: stop };
}
