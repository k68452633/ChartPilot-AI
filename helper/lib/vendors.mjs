// Vendor table: one entry per CLI. A new vendor = a new entry here (no gemini: its CLI refuses personal accounts).
// Each entry: { name, label, bin, npmPkg, defaultModel, buildCommand(opts), newState(opts), parseEvent(obj, state) }.
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const MCP_SERVER = 'chartpilot';
export const MCP_PREFIX = 'mcp__chartpilot__';
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const STRIPPED_ENV = /^(ANTHROPIC|OPENAI|CODEX)_(API_KEY|AUTH_TOKEN|BASE_URL)$/;

const MAX_DETAIL = 2000;
const SYSTEM_NOTE =
  '\n\n【ChartPilot 注意事項】工具名稱可能帶有前綴 mcp__chartpilot__，只能使用這些工具，不得使用任何內建工具（Bash、檔案、網頁搜尋等）。請使用繁體中文回覆。';

export class VendorError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function clip(text, max = MAX_DETAIL) {
  const s = String(text ?? '');
  return s.length > max ? s.slice(0, max) : s;
}

// Env for the CLI: drop API-key variables (forces the subscription login), disable colours.
export function cleanEnv(base = process.env, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (!STRIPPED_ENV.test(k) && v !== undefined) env[k] = v;
  }
  env.NO_COLOR = '1';
  return { ...env, ...extra };
}

// First match wins.
export function classify(text, status) {
  const t = String(text ?? '');
  const st = Number(status);
  // Anthropic usage-policy classifier, e.g. "API Error: Opus 5.5's safeguards flagged this message (https://www.anthropic.com/legal/aup)"
  if (/safeguards? flagged|anthropic\.com\/legal\/aup/i.test(t)) return 'SAFEGUARD_FLAGGED';
  if (
    /rate.?limit|usage limit|session limit|weekly limit|(?:5-hour|hourly|daily|weekly|session|usage) limit|quota|\b429\b|billing_error|too many requests/i.test(t) ||
    st === 429
  )
    return 'QUOTA';
  // CLI too old for the chosen model, e.g. "Claude Code 2.1.201 does not support this model; version 2.1.280 or newer is required"
  if (/or newer is required|requires? a newer version|please (?:update|upgrade) (?:the )?(?:cli|claude|codex)|run .?claude update/i.test(t))
    return 'CLI_OUTDATED';
  if (/model_not_found|not supported when using codex|selected model|model .{0,60}(does not exist|not found)/i.test(t) || st === 404)
    return 'MODEL_UNAVAILABLE';
  if (
    /authentication_failed|not (?:logged|signed) in|\/login|codex login|\b401\b|unauthori[sz]ed|invalid api key|log in to continue/i.test(t) ||
    st === 401
  )
    return 'NOT_SIGNED_IN';
  return 'CLI_ERROR';
}

export function messageFor(code, vendor, extra = '') {
  const v = vendor?.label ?? 'CLI';
  switch (code) {
    case 'CLI_MISSING':
      return `找不到 ${v} 指令列工具，請先安裝並登入後再試。`;
    case 'NOT_SIGNED_IN':
      return `${v} 尚未登入，請先在終端機執行 ${vendor?.loginHint ?? v} 完成登入後再試。`;
    case 'QUOTA':
      return `${v} 的訂閱額度已用完或被限流，請稍後再試。`;
    case 'CLI_OUTDATED':
      return `${v} 版本太舊，不支援所選模型。請在終端機執行 ${vendor?.updateHint ?? `${v} 的更新指令`} 後再試，或在設定中改選其他模型。`;
    case 'MODEL_UNAVAILABLE':
      return `此帳號無法使用所選模型，請在設定中改選其他模型或留空使用預設值。`;
    case 'BUILTIN_TOOL_BLOCKED':
      return `${v} 嘗試使用內建工具${extra ? `（${extra}）` : ''}，為了安全已中止本次分析。`;
    case 'SAFEGUARD_FLAGGED':
      return `${v} 的安全機制擋下了這則訊息（可能是誤判）。`;
    case 'TIMEOUT':
      return `${v} 執行逾時，已中止本次分析。`;
    case 'BAD_REQUEST':
      return `請求格式不正確${extra ? `：${extra}` : ''}。`;
    default:
      return `${v} 執行失敗${extra ? `：${extra}` : ''}。`;
  }
}

export function makeError(code, vendor, detail, extra = '') {
  return { type: 'error', code, message: messageFor(code, vendor, extra), detail: clip(detail) };
}

// ---------------------------------------------------------------- CLI versions
// Minimum CLI version per model (keep this table the only place). The server's own
// "version X or newer is required" text wins when present (requiredVersionFrom).
export const MODEL_MIN_VERSIONS = {
  claude: {
    'claude-opus-5-5': '2.1.280',
    'claude-sonnet-5-5': '2.1.280',
    'claude-haiku-5-5': '2.1.280',
  },
};

/** First x.y.z in a text ("2.1.341 (Claude Code)" -> "2.1.341"), else ''. */
export function parseVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ''));
  return m ? `${m[1]}.${m[2]}.${m[3]}` : '';
}

/** -1 / 0 / 1, or null when either side has no x.y.z. */
export function compareVersions(a, b) {
  const pa = parseVersion(a).split('.').map(Number);
  const pb = parseVersion(b).split('.').map(Number);
  if (pa.length !== 3 || pb.length !== 3 || pa.some(Number.isNaN) || pb.some(Number.isNaN)) return null;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

/** Table lookup: exact model id, else the longest table key the model id starts with. '' when unknown. */
export function minVersionFor(vendorName, model) {
  const t = MODEL_MIN_VERSIONS[vendorName];
  const m = String(model ?? '').trim();
  if (!t || !m) return '';
  if (t[m]) return t[m];
  const key = Object.keys(t)
    .filter((k) => m.startsWith(`${k}-`) || m.startsWith(`${k}[`))
    .sort((x, y) => y.length - x.length)[0];
  return key ? t[key] : '';
}

/** "...; version 2.1.280 or newer is required" -> "2.1.280", else ''. */
export function requiredVersionFrom(text) {
  const m = /version\s+v?(\d+\.\d+\.\d+)\s+or\s+newer/i.exec(String(text ?? ''));
  return m ? m[1] : '';
}

/** { version, minVersion, outdated } for a CLI version text and a model. outdated only when both are known. */
export function versionStatus(vendorName, model, cliVersionText, serverText = '') {
  const version = parseVersion(cliVersionText);
  const minVersion = requiredVersionFrom(serverText) || minVersionFor(vendorName, model);
  return { version, minVersion, outdated: !!version && !!minVersion && compareVersions(version, minVersion) === -1 };
}

// ---------------------------------------------------------------- CLI update plan
/** True when the CLI file lives inside the npm package folder (npm global install). */
export function isNpmGlobalInstall(vendor, cliPath) {
  const pkg = String(vendor?.npmPkg ?? '').toLowerCase();
  if (!pkg.startsWith('@')) return false; // scoped packages only (agy's npmPkg is a placeholder)
  return String(cliPath ?? '').replace(/\\/g, '/').toLowerCase().includes(`/node_modules/${pkg}/`);
}

/**
 * Fixed, whitelisted update commands (no user input is ever interpolated):
 *   claude: npm global install -> npm install -g <pkg>@latest ; native install -> `claude update`
 *   codex : npm install -g @openai/codex@latest
 *   agy   : `agy update`
 * Returns { kind: 'npm' | 'cli', args, display }.
 */
export function planUpdate(vendor, cli) {
  const viaNpm = vendor?.name === 'codex' || (vendor?.name === 'claude' && isNpmGlobalInstall(vendor, cli?.path));
  if (viaNpm) {
    const pkg = `${vendor.npmPkg}@latest`;
    return { kind: 'npm', args: ['install', '-g', pkg], display: `npm install -g ${pkg}` };
  }
  return { kind: 'cli', args: ['update'], display: `${vendor?.bin ?? 'cli'} update` };
}

// ---------------------------------------------------------------- local dev proxy bypass
export const ANTHROPIC_DIRECT_URL = 'https://api.anthropic.com';

/** host[:port] when the URL points at this machine (127.x, localhost, ::1), else ''. Credentials are never returned. */
export function loopbackHost(url) {
  let u;
  try {
    u = new URL(String(url ?? ''));
  } catch {
    return '';
  }
  const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loop = h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
  return loop ? u.host : '';
}

/** Read-only: env.ANTHROPIC_BASE_URL from ~/.claude/settings.json ('' when absent). Nothing else is read or kept. */
export function readSettingsBaseUrl(home = os.homedir()) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    const v = j?.env?.ANTHROPIC_BASE_URL;
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

/**
 * Should the claude call be pinned to api.anthropic.com?
 * The CLI re-applies env from ~/.claude/settings.json (it wins over the process env, which cleanEnv strips anyway).
 * Returns { apply, host, reason }: reason 'loopback' (apply), 'off' (loopback but user turned it off),
 * 'remote' (non-loopback gateway: left alone), 'none'.
 */
export function decideProxyBypass({ env = process.env, home, enabled = true, readBaseUrl = readSettingsBaseUrl } = {}) {
  const url = readBaseUrl(home ?? os.homedir()) || env?.ANTHROPIC_BASE_URL || '';
  if (!url) return { apply: false, host: '', reason: 'none' };
  const host = loopbackHost(url);
  if (!host) return { apply: false, host: '', reason: 'remote' };
  if (enabled === false) return { apply: false, host, reason: 'off' };
  return { apply: true, host, reason: 'loopback' };
}

function blocked(vendor, what) {
  return { ...makeError('BUILTIN_TOOL_BLOCKED', vendor, `blocked: ${what}`, what), kill: true };
}

const fwd = (p) => String(p).replace(/\\/g, '/');

// ---------------------------------------------------------------- claude
const claude = {
  name: 'claude',
  label: 'Claude Code',
  bin: 'claude',
  npmPkg: '@anthropic-ai/claude-code',
  loginHint: 'claude（再輸入 /login）',
  updateHint: 'claude update',
  defaultModel: '',

  // opts: { turnDir, systemPrompt, hasTools, toolNames, model, effort, images: [{ path, mediaType, base64 }], nodePath, helperPath }
  buildCommand(o) {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--strict-mcp-config'];
    const files = {};
    if (o.proxyBypass?.apply) {
      // The CLI re-applies env from ~/.claude/settings.json; flag settings win (probed 2026-12-10), so pin the base URL.
      files['bypass-settings.json'] = JSON.stringify({ env: { ANTHROPIC_BASE_URL: ANTHROPIC_DIRECT_URL } });
      args.push('--settings', path.join(o.turnDir, 'bypass-settings.json'));
    }
    if (o.hasTools) {
      args.push('--mcp-config', path.join(o.turnDir, 'mcp.json'));
      files['mcp.json'] = JSON.stringify({
        mcpServers: { [MCP_SERVER]: { command: o.nodePath, args: [o.helperPath, '--mcp', o.turnDir] } },
      });
    }
    args.push('--tools', '');
    if (o.hasTools) args.push('--allowedTools', o.toolNames.map((n) => MCP_PREFIX + n).join(','));
    args.push('--no-session-persistence');
    if (o.systemPrompt) {
      if (o.systemPrompt.length <= 20000) {
        args.push('--system-prompt', o.systemPrompt.startsWith('-') ? `\n${o.systemPrompt}` : o.systemPrompt);
      } else {
        args.push('--system-prompt-file', path.join(o.turnDir, 'system.md'));
      }
    }
    if (o.env?.CHARTPILOT_CLAUDE_ISOLATE === '1') args.push('--setting-sources', 'project');
    if (o.effort) args.push('--effort', o.effort);
    if (o.model) args.push('--model', o.model);
    // Turns with tools (probed with Claude Code 2.1.341): stream-json input, stdin stays open, so a later user line is
    // read after the running tool ends; --replay-user-messages echoes each line (with our uuid) once the model has it.
    // One-shot turns: the plain prompt, or with images one stream-json line (not echoed back); stdin is closed at once.
    const inject = !!o.hasTools;
    let stdin = o.prompt;
    const images = o.images ?? [];
    if (inject || images.length) {
      args.push('--input-format', 'stream-json');
      if (inject) args.push('--replay-user-messages');
      stdin = claude.userLine(o.prompt, images, inject ? crypto.randomUUID() : undefined);
    }
    return { args, env: { MCP_TOOL_TIMEOUT: '600000' }, files, stdin, imageDropped: false, inject };
  },

  // One stream-json input line: text block first, then one base64 image block per image.
  // Text that starts with '/' would run as a CLI command and never reach the model (probed 2026-12-26, 2.1.341).
  userLine(text, images = [], uuid) {
    const plain = /^\s*\//.test(text) ? `使用者訊息：\n${text}` : text;
    return (
      JSON.stringify({
        type: 'user',
        ...(uuid ? { uuid } : {}),
        message: {
          role: 'user',
          content: [
            { type: 'text', text: plain },
            ...images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mediaType, data: im.base64 } })),
          ],
        },
      }) + '\n'
    );
  },

  newState(o) {
    return { hasTools: !!o.hasTools, toolNames: new Set(o.toolNames ?? []), curMsg: null, streamed: new Set() };
  },

  parseEvent(obj, st) {
    const out = [];
    if (!obj || typeof obj !== 'object') return out;
    if (obj.type === 'system' && obj.subtype === 'init') {
      if (st.hasTools) {
        const srv = (obj.mcp_servers ?? []).find((s) => s.name === MCP_SERVER);
        if (!srv || srv.status !== 'connected') {
          out.push(
            makeError('CLI_ERROR', claude, `MCP server chartpilot status=${srv?.status ?? 'missing'}; tools=${JSON.stringify(obj.tools ?? [])}`, 'ChartPilot 工具橋接無法連線'),
          );
          out[0].kill = true;
        }
      }
      return out;
    }
    if (obj.type === 'stream_event' && obj.event) {
      const ev = obj.event;
      if (ev.type === 'message_start') st.curMsg = ev.message?.id ?? null;
      if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
        const bad = checkClaudeTool(ev.content_block.name, st);
        if (bad) out.push(bad);
        // 進度：模型開始產生工具參數（例如整份 Pine 程式碼），這段期間沒有文字輸出
        st.toolName = String(ev.content_block.name ?? '').replace(`mcp__${MCP_SERVER}__`, '');
        st.toolChars = 0;
        out.push({ type: 'progress', stage: 'tool_input', name: st.toolName, chars: 0 });
      } else if (ev.type === 'content_block_start' && /thinking/.test(String(ev.content_block?.type ?? ''))) {
        // 進度：思考區塊開始（有些模型不回傳思考文字，只有這個訊號）
        out.push({ type: 'progress', stage: 'thinking' });
      }
      if (ev.type === 'content_block_delta') {
        const d = ev.delta ?? {};
        if (d.type === 'text_delta' && d.text) {
          if (st.curMsg) st.streamed.add(st.curMsg);
          out.push({ type: 'textDelta', text: d.text });
        } else if (d.type === 'thinking_delta' && d.thinking) {
          out.push({ type: 'thinkingDelta', text: d.thinking });
        } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
          st.toolChars = (st.toolChars ?? 0) + d.partial_json.length;
          out.push({ type: 'progress', stage: 'tool_input', name: st.toolName ?? '', chars: st.toolChars });
        }
      }
      return out;
    }
    if (obj.type === 'assistant') {
      const msg = obj.message ?? {};
      for (const c of msg.content ?? []) {
        if (c.type === 'tool_use') {
          const bad = checkClaudeTool(c.name, st);
          if (bad) out.push(bad);
        } else if (c.type === 'text' && c.text && !st.streamed.has(msg.id) && msg.model !== '<synthetic>') {
          out.push({ type: 'textDelta', text: c.text }); // fallback when no partial deltas arrived
        }
      }
      return out;
    }
    if (obj.type === 'user' && obj.isReplay === true && typeof obj.uuid === 'string') {
      out.push({ type: 'replay', uuid: obj.uuid }); // the model now has the input line with this uuid
      return out;
    }
    if (obj.type === 'result') {
      const text = String(obj.result ?? '');
      if (obj.subtype === 'error_max_turns') {
        out.push({ type: 'done', stopReason: 'max_turns', ...usageOf(obj.usage) });
      } else if (obj.is_error || (obj.subtype && obj.subtype !== 'success')) {
        const detail = text || JSON.stringify(obj.errors ?? obj.subtype ?? '');
        out.push(makeError(classify(`${text} ${obj.subtype ?? ''}`, obj.api_error_status), claude, detail));
      } else {
        out.push({ type: 'done', stopReason: 'end_turn', ...usageOf(obj.usage) });
      }
    }
    return out;
  },
};

function usageOf(u) {
  if (!u || typeof u !== 'object') return {};
  const inTok = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  return { usage: { inputTokens: inTok, outputTokens: u.output_tokens ?? 0 } };
}

function checkClaudeTool(name, st) {
  const n = String(name ?? '');
  if (n.startsWith(MCP_PREFIX) && st.toolNames.has(n.slice(MCP_PREFIX.length))) return null;
  return blocked(claude, n || '(unknown)');
}

// ---------------------------------------------------------------- codex
const codex = {
  name: 'codex',
  label: 'Codex',
  bin: 'codex',
  npmPkg: '@openai/codex',
  loginHint: 'codex login',
  updateHint: 'npm install -g @openai/codex@latest',
  defaultModel: 'gpt-5.6-luna',

  buildCommand(o) {
    const sys = fwd(path.join(o.turnDir, 'system.md'));
    const node = fwd(o.nodePath);
    const helper = fwd(o.helperPath);
    const dir = fwd(o.turnDir);
    for (const p of [sys, node, helper, dir]) {
      if (p.includes('"')) throw new VendorError('CLI_ERROR', 'path contains a double quote');
    }
    const args = [
      'exec', '--json', '--skip-git-repo-check', '--ephemeral',
      '-m', o.model || codex.defaultModel,
      '--disable', 'shell_tool',
      '-c', `model_instructions_file="${sys}"`,
    ];
    if (o.hasTools) {
      args.push(
        '-c', `mcp_servers.${MCP_SERVER}.command="${node}"`,
        '-c', `mcp_servers.${MCP_SERVER}.args=["${helper}","--mcp","${dir}"]`,
        '-c', `mcp_servers.${MCP_SERVER}.default_tools_approval_mode="approve"`,
        '-c', `mcp_servers.${MCP_SERVER}.tool_timeout_sec=600`,
      );
    }
    if (o.env?.CHARTPILOT_CODEX_EXTRAS === '1') {
      // unverified flags, opt-in only
      args.push('-s', 'read-only', '-c', 'web_search="disabled"');
      if (o.effort) args.push('-c', `model_reasoning_effort="${o.effort}"`);
    }
    // prompt comes from stdin (no positional argument). -i <FILE>... takes many values, so the -i flags go last;
    // one -i per image (codex exec --help, 0.175.0).
    for (const im of o.images ?? []) args.push('-i', im.path);
    return { args, env: {}, files: {}, stdin: o.prompt, imageDropped: false };
  },

  newState() {
    return { lastError: '' };
  },

  parseEvent(obj, st) {
    const out = [];
    if (!obj || typeof obj !== 'object') return out;
    switch (obj.type) {
      case 'item.started':
      case 'item.completed': {
        const it = obj.item ?? {};
        if (it.type === 'mcp_tool_call') {
          if (it.server !== MCP_SERVER) out.push(blocked(codex, `${it.server}/${it.tool}`));
        } else if (it.type === 'command_execution' || it.type === 'file_change' || it.type === 'web_search') {
          out.push(blocked(codex, it.type));
        } else if (it.type === 'agent_message' && obj.type === 'item.completed' && it.text) {
          out.push({ type: 'textDelta', text: String(it.text) });
        }
        // item type "error" is a non-fatal warning: ignored
        break;
      }
      case 'error':
        st.lastError = String(obj.message ?? '');
        break;
      case 'turn.failed': {
        const msg = String(obj.error?.message ?? st.lastError ?? '');
        out.push(makeError(classify(msg), codex, msg));
        break;
      }
      case 'turn.completed': {
        const u = obj.usage;
        out.push({
          type: 'done',
          stopReason: 'end_turn',
          ...(u ? { usage: { inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0 } } : {}),
        });
        break;
      }
      default:
    }
    return out;
  },
};

// ---------------------------------------------------------------- agy (Google Antigravity CLI, Gemini subscription)
// Facts probed on this PC with agy 1.5.27. The model has no system-prompt flag (GEMINI.md in the cwd is used),
// MCP servers come from <cwd>\.agents\mcp_config.json, and MCP tools are lazy: the model first reads
// ~\.gemini\antigravity-cli\mcp\chartpilot\<tool>.json with the built-in read_file, then calls the built-in call_mcp_tool.
const AGY_MAX_ARG_PROMPT = 24000; // longer prompts go through --input-format stream-json on stdin
const AGY_DENY = [
  'run_command(*)', 'send_command_input(*)', 'write_to_file(*)', 'replace_file_content(*)',
  'multi_replace_file_content(*)', 'sed_file(*)', 'notebook_edit(*)', 'notebook_execution(*)',
  'read_url_content(*)', 'search_web(*)', 'open_browser_url(*)', 'execute_browser_javascript(*)',
  'browser_subagent(*)', 'invoke_subagent(*)',
]; // documented as Deny > Ask > Allow but untested: the event guard below is the real barrier

function agyMcpDir(home) {
  return path.join(home, '.gemini', 'antigravity-cli', 'mcp', MCP_SERVER);
}

// Only absolute paths strictly inside <home>\.gemini\antigravity-cli\mcp\chartpilot\ may be read.
function agyReadAllowed(target, home) {
  if (typeof target !== 'string' || !path.isAbsolute(target)) return false;
  const rel = path.relative(path.resolve(agyMcpDir(home)), path.resolve(target));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function checkAgyTool(name, params, st) {
  const n = String(name ?? '');
  const p = params && typeof params === 'object' ? params : {};
  if (st.hasTools && n === 'call_mcp_tool' && p.ServerName === MCP_SERVER) return null;
  if (st.hasTools && n === 'read_file' && agyReadAllowed(p.Path ?? p.path, st.home)) return null;
  if (n === 'call_mcp_tool') return blocked(agy, `call_mcp_tool ${String(p.ServerName ?? '(none)')}/${String(p.ToolName ?? '')}`);
  if (n === 'read_file') return blocked(agy, `read_file ${String(p.Path ?? p.path ?? '(none)')}`);
  return blocked(agy, n || '(unknown)');
}

// Quota / sign-in wording of agy is UNKNOWN (not probed): generic patterns first, then these guesses (ASSUMED).
function classifyAgy(text, status) {
  const base = classify(text, status);
  if (base !== 'CLI_ERROR') return base;
  const t = String(text ?? '');
  if (/invalid model selection/i.test(t)) return 'MODEL_UNAVAILABLE';
  if (/limit reached|exhausted/i.test(t)) return 'QUOTA';
  if (/sign.?in|log.?in|unauthenticated/i.test(t)) return 'NOT_SIGNED_IN';
  return 'CLI_ERROR';
}

const agy = {
  name: 'agy',
  label: 'Antigravity',
  bin: 'agy',
  npmPkg: 'agy',
  loginHint: 'agy',
  updateHint: 'agy update',
  defaultModel: 'gemini-4-hydrogen',

  // agy.exe is usually not on PATH: %LOCALAPPDATA%\agy\bin is the last place resolveCli looks.
  extraDirs(env = process.env) {
    return env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'agy', 'bin')] : [];
  },
  classify: classifyAgy,

  buildCommand(o) {
    const home = o.home ?? os.homedir();
    const prompt = String(o.prompt ?? '');
    const args = [];
    let stdin = '';
    if (prompt.length <= AGY_MAX_ARG_PROMPT) {
      args.push('-p', prompt.startsWith('-') ? `\n${prompt}` : prompt);
    } else {
      args.push('--input-format', 'stream-json');
      stdin = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
    }
    args.push('--output-format', 'stream-json', '--model', o.model || agy.defaultModel);
    if (o.effort) args.push('--effort', o.effort);
    const permissions = { deny: AGY_DENY };
    if (o.hasTools) permissions.allow = [`mcp(${MCP_SERVER}/*)`];
    args.push('--settings', JSON.stringify({ permissions }));

    const files = {};
    let sys = String(o.systemPrompt ?? '');
    if (o.hasTools) {
      sys +=
        `\n\n【Antigravity 工具用法】要使用 ${MCP_SERVER} 工具：先用內建 read_file 讀取 ${agyMcpDir(home)}\\<工具名稱>.json 取得參數說明，` +
        `再用內建 call_mcp_tool（ServerName 填 ${MCP_SERVER}）呼叫。這兩個動作是唯一允許的內建工具用法，其餘內建工具一律不得使用。`;
      files['.agents/mcp_config.json'] = JSON.stringify({
        mcpServers: { [MCP_SERVER]: { command: o.nodePath, args: [o.helperPath, '--mcp', o.turnDir], timeoutSeconds: 600 } },
      });
    }
    files['GEMINI.md'] = sys;
    // image input is unverified: images are dropped (done.imageDropped = true).
    return { args, env: {}, files, stdin, imageDropped: (o.images ?? []).length > 0 };
  },

  newState(o = {}) {
    return { hasTools: !!o.hasTools, toolNames: new Set(o.toolNames ?? []), home: o.home ?? os.homedir() };
  },

  parseEvent(obj, st) {
    const out = [];
    if (!obj || typeof obj !== 'object') return out;
    if (obj.event === 'step_update') {
      const s = obj.step_update ?? {};
      const name = s.tool_info?.name ?? s.tool_name;
      if (s.step_type === 'tool' || name) {
        const bad = checkAgyTool(name, s.tool_info?.parameters, st);
        if (bad) out.push(bad);
      } else if (s.step_type === 'agent_response' && typeof s.text_delta === 'string' && s.text_delta !== '') {
        out.push({ type: 'textDelta', text: s.text_delta }); // deltas are incremental; there is no thinking text
      }
      return out;
    }
    if (obj.event === 'result') {
      const r = obj.result ?? {};
      const denied = Array.isArray(r.denied_actions) ? r.denied_actions : [];
      if (r.status === 'ERROR' || r.error) {
        const text = String(r.error || r.response || '');
        out.push(makeError(classifyAgy(text), agy, text));
      } else if (denied.length) {
        const names = denied.map((d) => d?.display_name ?? d?.action ?? '?').join(', ');
        out.push(makeError('CLI_ERROR', agy, `denied_actions: ${JSON.stringify(denied)}`, `權限被拒：${names}`));
      } else {
        const u = r.usage;
        out.push({
          type: 'done',
          stopReason: 'end_turn',
          ...(u ? { usage: { inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0 } } : {}),
        });
      }
    }
    return out;
  },
};

export const VENDORS = { claude, codex, agy };

export function getVendor(name) {
  return Object.hasOwn(VENDORS, name) ? VENDORS[name] : null;
}

export { SYSTEM_NOTE };
