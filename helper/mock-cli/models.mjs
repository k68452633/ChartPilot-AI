// Fake claude / codex / agy for the model-list request (tests only). Which one it plays follows from the arguments.
import { spawn } from 'node:child_process';
import { SCENARIO, envReport, log } from './common.mjs';

const argv = process.argv.slice(2);
const vendor = argv[0] === 'app-server' ? 'codex' : argv[0] === 'models' ? 'agy' : 'claude';

// A detached grandchild: only a tree kill (not the death of this process alone) takes it down.
// Only for runs where this CLI stays alive until it is killed; `agy models` normally exits on its own.
let grandchild = null;
if (SCENARIO === 'silent' || SCENARIO === 'huge' || (vendor !== 'agy' && SCENARIO !== 'crash')) {
  grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore', windowsHide: true });
  grandchild.unref();
}
log({ vendor, argv, cwd: process.cwd(), pid: process.pid, grandchild: grandchild?.pid ?? null, env: envReport() });
setTimeout(() => process.exit(9), 60_000); // never outlive a broken test for long

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

if (SCENARIO === 'crash') {
  process.stderr.write('something broke\n');
  process.exit(3);
} else if (SCENARIO === 'huge') {
  process.stdout.write('x'.repeat(3 * 1024 * 1024));
} else if (SCENARIO === 'silent') {
  process.stdin.resume();
} else if (vendor === 'agy') {
  runAgy();
} else {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      log({ received: msg });
      (vendor === 'codex' ? onCodex : onClaude)(msg);
    }
  });
}

function runAgy() {
  if (SCENARIO === 'notsigned') {
    process.stderr.write('You are not signed in. Please sign in by running agy.\n');
    process.exitCode = 1;
  } else if (SCENARIO === 'garbage') {
    process.stdout.write('<html>oops</html>\n');
  } else {
    process.stdout.write(
      'Fetching available models...\n' +
        'gemini-9-pro-high\tGemini 9 Pro (High)\r\n' +
        'gemini-9-pro-low\tGemini 9 Pro (Low)\n' +
        'gemini-9-pro-xhigh\tGemini 9 Pro (XHigh)\n' +
        'gemini-9-pro-medium  Gemini 9 Pro (Medium)\n' +
        'plain-model\tPlain Model\n',
    );
  }
  process.stdin.resume();
  process.stdin.on('end', () => process.stdout.write('', () => process.exit()));
}

function onClaude(msg) {
  if (msg.type !== 'control_request') return;
  if (SCENARIO === 'garbage') return out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
  const levels = ['low', 'high'];
  const account =
    SCENARIO === 'notsigned' ? { tokenSource: 'none', apiProvider: 'firstParty' } : { email: 'fake@example.test', apiProvider: 'firstParty' };
  out({ type: 'system', subtype: 'hook_started' });
  out({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: msg.request_id,
      response: {
        account,
        models: [
          { value: 'default', resolvedModel: 'claude-opus-9', displayName: 'Default (recommended)', supportedEffortLevels: levels },
          { value: 'opus[1m]', resolvedModel: 'claude-opus-9[1m]', displayName: 'Opus (1M)', supportedEffortLevels: levels },
          { value: 'opus', resolvedModel: 'claude-opus-9', displayName: 'Opus', supportedEffortLevels: levels },
          { value: 'haiku', resolvedModel: 'claude-haiku-9', displayName: 'Haiku' },
        ],
      },
    },
  });
}

function onCodex(msg) {
  if (msg.id === 1) return out({ id: 1, result: {} });
  if (msg.method === 'account/read') {
    if (SCENARIO === 'noaccount') return undefined; // a CLI that never answers this one
    const account = SCENARIO === 'notsigned' ? null : { type: 'chatgpt' };
    return out({ id: msg.id, result: { account, requiresOpenaiAuth: true } });
  }
  if (msg.method !== 'model/list') return undefined;
  if (SCENARIO === 'garbage') return out({ id: msg.id, result: {} });
  const row = (model, over = {}) => ({
    id: model,
    model,
    displayName: model.toUpperCase(),
    hidden: false,
    isDefault: false,
    supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
    ...over,
  });
  out({ method: 'some/notification', params: {} });
  if (SCENARIO === 'endless') {
    const n = msg.id;
    return out({ id: msg.id, result: { data: [row(`gpt-page-${n}`)], nextCursor: `c${n}` } });
  }
  if (!msg.params.cursor) return out({ id: msg.id, result: { data: [row('gpt-9', { isDefault: true }), row('gpt-secret', { hidden: true })], nextCursor: 'two' } });
  return out({ id: msg.id, result: { data: [row('gpt-8')], nextCursor: null } });
}
