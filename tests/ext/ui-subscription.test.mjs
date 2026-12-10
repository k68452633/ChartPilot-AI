// ui11: subscription-mode storage/effort/error-text harness (U2, U4, U5, U6, U7) + helper-error mapping (K1).
// Run: node --test tests/ext/
import test from 'node:test';
import assert from 'node:assert/strict';

let store = {};
globalThis.chrome = {
  storage: { local: { get: async () => ({ ...store }), set: async (o) => { Object.assign(store, o); } } },
  runtime: { id: 'a'.repeat(32) },
};
const S = await import('../../src/lib/storage.js');
const B = await import('../../src/lib/cli-bridge.js');

const KEY = S.STORAGE_KEYS.API_CONFIG;

test('U2 per-vendor model/effort survive a vendor switch', async () => {
  store = {};
  const cfg = await S.getApiConfig();
  cfg.activeProvider = 'cli';
  cfg.profiles.cli.cliVendor = 'claude';
  cfg.profiles.cli.models.claude = 'claude-sonnet-5-5';
  cfg.profiles.cli.efforts.claude = 'max';
  cfg.profiles.cli.cliVendor = 'agy';
  cfg.profiles.cli.models.agy = 'my-custom-model';
  cfg.profiles.cli.efforts.agy = 'none';
  await S.saveApiConfig(cfg);
  const back = await S.getApiConfig();
  assert.equal(back.profiles.cli.models.claude, 'claude-sonnet-5-5');
  assert.equal(back.profiles.cli.efforts.claude, 'max');
  assert.equal(back.profiles.cli.models.agy, 'my-custom-model');
  assert.equal(back.profiles.cli.efforts.agy, 'none');
  assert.equal(back.profiles.cli.models.codex, 'gpt-5.6-luna');
  const ep = S.getActiveEndpoint(back);
  assert.equal(ep.cliVendor, 'agy');
  assert.equal(ep.model, 'my-custom-model');
  assert.equal(ep.reasoningEffort, 'none');
  back.profiles.cli.cliVendor = 'claude';
  const ep2 = S.getActiveEndpoint(back);
  assert.equal(ep2.model, 'claude-sonnet-5-5');
  assert.equal(ep2.reasoningEffort, 'max');
});

test('U4/U6 effort sets per vendor; stale values clamp to the vendor default (high)', () => {
  assert.deepEqual(S.CLI_VENDORS.claude.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(S.CLI_VENDORS.codex.efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(S.CLI_VENDORS.agy.efforts, ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(S.clampCliEffort('codex', 'max'), 'high');
  assert.equal(S.clampCliEffort('claude', 'none'), 'high');
  assert.equal(S.clampCliEffort('agy', 'none'), 'none');
  assert.equal(S.clampCliEffort('claude', 'weird'), 'high');
  for (const v of Object.keys(S.CLI_VENDORS)) {
    const ep = S.getActiveEndpoint({ activeProvider: 'cli', reasoningEffort: 'max', profiles: { cli: { cliVendor: v, efforts: { [v]: 'bogus' } } } });
    assert.ok(S.CLI_VENDORS[v].efforts.includes(ep.reasoningEffort), `${v}: ${ep.reasoningEffort}`);
  }
  const codex = S.getActiveEndpoint({ activeProvider: 'cli', reasoningEffort: 'max', profiles: { cli: { cliVendor: 'codex' } } });
  assert.equal(codex.reasoningEffort, 'high');
});

test('U5 old cp_api_config loads; API effort unchanged; legacy cli aliases migrate', async () => {
  store = {
    [KEY]: {
      activeProvider: 'openai',
      temperature: 0.4,
      reasoningEffort: 'xhigh',
      profiles: {
        openai: { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'gpt-x' },
        cli: { protocol: 'cli', baseUrl: '', apiKey: '', model: 'opus', cliVendor: 'claude' },
      },
    },
  };
  const cfg = await S.getApiConfig();
  assert.equal(cfg.reasoningEffort, 'xhigh');
  assert.equal(cfg.temperature, 0.4);
  const ep = S.getActiveEndpoint(cfg);
  assert.equal(ep.providerId, 'openai');
  assert.equal(ep.reasoningEffort, 'xhigh');
  assert.equal(ep.model, 'gpt-x');
  assert.equal(cfg.profiles.cli.models.claude, 'claude-opus-5-5', 'opus alias migrated');
  assert.equal(cfg.profiles.cli.efforts.claude, 'xhigh', 'global effort carried into cli vendor');
  assert.equal(cfg.profiles.cli.efforts.codex, 'xhigh');
  assert.equal(S.REASONING_EFFORT_LEVELS.join(), 'low,medium,high,xhigh,max');
  store = {};
});

test('U7 every error code maps to zh-TW text; unknown falls back', () => {
  const codes = ['CLI_MISSING', 'NOT_SIGNED_IN', 'QUOTA', 'MODEL_UNAVAILABLE', 'BUILTIN_TOOL_BLOCKED', 'TIMEOUT', 'HELPER_MISSING', 'HELPER_FORBIDDEN', 'HELPER_ERROR', 'EXT_RELOAD_NEEDED'];
  for (const c of codes) {
    const t = B.cliErrorText(c, 'codex', 'm1', 'raw english');
    assert.match(t, /[一-鿿]/, c);
    assert.doesNotMatch(t, /raw english|\{[a-z]+\}/, c);
  }
  assert.match(B.cliErrorText('NOT_SIGNED_IN', 'codex', '', ''), /codex login/);
  assert.match(B.cliErrorText('NOT_SIGNED_IN', 'agy', '', ''), /agy\.exe/);
  assert.match(B.cliErrorText('MODEL_UNAVAILABLE', 'claude', 'zzz', ''), /「zzz」/);
  assert.match(B.cliErrorText('CLI_MISSING', 'agy', '', ''), /Antigravity/);
  assert.equal(B.cliErrorText('WEIRD_CODE', 'claude', '', 'raw english'), 'raw english');
  assert.equal(B.cliErrorText('toString', 'claude', '', 'fb'), 'fb', 'no prototype lookup');
  assert.equal(B.cliErrorText('', 'claude', '', ''), '');
});

test('K1 disconnectError: real Chrome lastError strings; no Node-version claim', () => {
  const cases = [
    ['Specified native messaging host not found.', 'HELPER_MISSING'],
    ['Access to the specified native messaging host is forbidden.', 'HELPER_FORBIDDEN'],
    ['Native host has exited.', 'HELPER_ERROR'],
    ['Error when communicating with the native messaging host.', 'HELPER_ERROR'],
    ['chrome.runtime.connectNative is not a function', 'EXT_RELOAD_NEEDED'],
    ['', 'HELPER_ERROR'],
    [undefined, 'HELPER_ERROR'],
  ];
  for (const [msg, code] of cases) {
    const e = B.disconnectError(msg);
    assert.equal(e.code, code, String(msg));
    assert.doesNotMatch(e.message, /Node/i, String(msg));
    assert.equal(e.detail, String(msg || ''), 'raw detail kept');
  }
  assert.match(B.disconnectError('chrome.runtime.connectNative is not a function').message, /chrome:\/\/extensions/);
  assert.match(B.disconnectError('Native host has exited.').message, /helper 未啟動或異常結束/);
});

test('K1 connectNative undefined -> EXT_RELOAD_NEEDED; test path carries detail', async () => {
  const saved = globalThis.chrome;
  try {
    globalThis.chrome = { runtime: { id: 'a'.repeat(32) } }; // no connectNative
    const r = await B.testCliConnection({ cliVendor: 'claude', model: 'claude-opus-5-5' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'EXT_RELOAD_NEEDED');
    assert.match(r.error, /重新載入/);
    assert.ok(r.detail.includes('connectNative'));
    await assert.rejects(
      B.runCliToolLoop({ endpoint: { cliVendor: 'claude', model: '', reasoningEffort: 'high' }, systemPrompt: '', history: [{ role: 'user', text: 'x' }], executeTool: async () => ({}) }),
      (e) => e.code === 'EXT_RELOAD_NEEDED'
    );

    globalThis.chrome = {
      runtime: {
        id: 'a'.repeat(32),
        lastError: undefined,
        connectNative() {
          const dl = [];
          const p = {
            postMessage() { queueMicrotask(() => { globalThis.chrome.runtime.lastError = { message: 'Specified native messaging host not found.' }; dl.forEach((f) => f()); }); },
            disconnect() {},
            onMessage: { addListener() {} },
            onDisconnect: { addListener: (f) => dl.push(f) },
          };
          return p;
        },
      },
    };
    const r2 = await B.testCliConnection({ cliVendor: 'codex', model: '' });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'HELPER_MISSING');
    assert.doesNotMatch(r2.error, /Node/);
    assert.equal(r2.detail, 'Specified native messaging host not found.');
  } finally {
    globalThis.chrome = saved;
  }
});
