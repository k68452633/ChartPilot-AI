// 模型清單：來源（C1）、整理（C2）、升級規則（C3）、Claude CLI 實測（C4）、快取與自動切換（C5）。
// Run: node --test tests/ext/model-catalog.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

let store = {};
let nativeReply = null; // (msg) => reply | 'disconnect'
const nativeSent = [];
const storage = {
  get: async (k) => (k in store ? { [k]: structuredClone(store[k]) } : {}),
  set: async (o) => { Object.assign(store, structuredClone(o)); },
};
globalThis.chrome = {
  storage: { local: storage },
  runtime: {
    id: 'a'.repeat(32),
    connectNative: () => {
      let onMsg = () => {};
      let onGone = () => {};
      return {
        onMessage: { addListener: (f) => { onMsg = f; } },
        onDisconnect: { addListener: (f) => { onGone = f; } },
        disconnect() {},
        postMessage(m) {
          nativeSent.push(m);
          const r = nativeReply(m);
          queueMicrotask(() => (r === 'disconnect' ? onGone() : onMsg(r)));
        },
      };
    },
  },
};
const S = await import('../../src/lib/storage.js');
const C = await import('../../src/lib/model-catalog.js');

/** routes: (url) => body | {status} ；記下每個請求 */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, headers: { ...init.headers }, redirect: init.redirect });
    const body = routes(url);
    if (!body || body.status) return { ok: false, status: body?.status || 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => body };
  };
  fn.calls = calls;
  return fn;
}
const or = (...ids) => ({ data: ids.map((id, i) => ({ id, name: id, created: 1000 + i })) });
const ids = (r) => r.models.map((m) => m.id);
const target = (providerId, patch = {}) => {
  const p = S.PROVIDER_PRESETS[providerId];
  return C.catalogTarget({
    activeProvider: providerId,
    profiles: { [providerId]: { protocol: p.protocol, baseUrl: p.defaultBaseUrl, apiKey: '', model: p.defaultModel, ...patch } },
  });
};

test('C1 openai-compatible: {base}/models with Bearer, key only to its own base, no redirects', async () => {
  const f = fakeFetch(() => or('m-1', 'm-2'));
  const r = await C.fetchApiModels(target('custom', { baseUrl: 'https://proxy.example/v1/', apiKey: 'K1' }), { fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'api');
  assert.deepEqual(f.calls, [{ url: 'https://proxy.example/v1/models', headers: { Authorization: 'Bearer K1' }, redirect: 'error' }]);
});

test('C1 anthropic: headers and after_id paging', async () => {
  const f = fakeFetch((u) => (u.includes('after_id=claude-opus-5-6')
    ? { data: [{ id: 'claude-haiku-5-5', created_at: '2026-01-01T00:00:00Z' }], has_more: false }
    : { data: [{ id: 'claude-opus-5-6', created_at: '2026-09-01T00:00:00Z' }], has_more: true, last_id: 'claude-opus-5-6' }));
  const r = await C.fetchApiModels(target('anthropic', { apiKey: 'AK' }), { fetchImpl: f });
  assert.deepEqual(ids(r), ['claude-opus-5-6', 'claude-haiku-5-5']);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls[0].url.startsWith('https://api.anthropic.com/v1/models?'));
  assert.equal(f.calls[0].headers['x-api-key'], 'AK');
  assert.equal(f.calls[0].headers['anthropic-version'], '2023-06-01');
  assert.equal(f.calls[0].headers['anthropic-dangerous-direct-browser-access'], 'true');
});

test('C1 gemini: generateContent only, models/ stripped, paging, key in header not URL', async () => {
  const gm = (name, methods = ['generateContent']) => ({ name: `models/${name}`, supportedGenerationMethods: methods });
  const f = fakeFetch((u) => (u.includes('pageToken=p2')
    ? { models: [gm('gemini-4-neon')] }
    : { models: [gm('gemini-4-carbon'), gm('gemini-count-only', ['countTokens'])], nextPageToken: 'p2' }));
  const r = await C.fetchApiModels(target('gemini', { apiKey: 'GK' }), { fetchImpl: f });
  assert.deepEqual(ids(r).sort(), ['gemini-4-carbon', 'gemini-4-neon']);
  assert.ok(f.calls[0].url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?'));
  assert.equal(f.calls[0].headers['x-goog-api-key'], 'GK');
  assert.ok(f.calls.every((c) => !c.url.includes('GK')));
});

test('C1 no key: direct vendors use the public OpenRouter list, converted to vendor ids', async () => {
  const body = or('openai/gpt-6.3-astra', 'anthropic/claude-opus-5.6', 'google/gemini-4-carbon', 'deepseek/deepseek-v4.1-flash');
  for (const [pid, want] of [['openai', 'gpt-6.3-astra'], ['anthropic', 'claude-opus-5-6'], ['gemini', 'gemini-4-carbon'], ['deepseek', 'deepseek-v4.1-flash']]) {
    const f = fakeFetch(() => body);
    const r = await C.fetchApiModels(target(pid), { fetchImpl: f });
    assert.deepEqual(ids(r), [want], pid);
    assert.equal(r.source, 'openrouter');
    assert.deepEqual(f.calls, [{ url: 'https://openrouter.ai/api/v1/models', headers: {}, redirect: undefined }]);
  }
});

test('C1 OpenRouter / OrcaRouter default lists are fetched without the key', async () => {
  for (const [pid, url] of [['openrouter', 'https://openrouter.ai/api/v1/models'], ['orcarouter', 'https://api.orcarouter.ai/v1/models']]) {
    const f = fakeFetch(() => or('a/b-1'));
    await C.fetchApiModels(target(pid, { apiKey: 'SECRET' }), { fetchImpl: f });
    assert.deepEqual(f.calls, [{ url, headers: {}, redirect: undefined }]);
  }
});

test('C1 failures never reject and never echo the key', async () => {
  const bad = await C.fetchApiModels(target('openai', { apiKey: 'SECRET' }), { fetchImpl: fakeFetch(() => ({ status: 401 })) });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'HTTP_401');
  const net = await C.fetchApiModels(target('openai', { apiKey: 'SECRET' }), { fetchImpl: async () => { throw new Error('SECRET'); } });
  assert.equal(net.ok, false);
  assert.doesNotMatch(net.reason + bad.reason, /SECRET/);
});

test('C1 CLI: models request shape, old helper, disconnect', async () => {
  nativeReply = () => ({ type: 'modelsResult', ok: true, vendor: 'codex', models: [{ id: 'gpt-6-luna', label: 'Luna' }] });
  assert.deepEqual(ids(await C.requestCliModels('codex')), ['gpt-6-luna']);
  assert.deepEqual(nativeSent.at(-1), { v: 1, type: 'models', vendor: 'codex' });
  nativeReply = () => ({ type: 'error', code: 'BAD_REQUEST', message: 'unknown type' });
  const old = await C.requestCliModels('agy');
  assert.equal(old.code, 'HELPER_OUTDATED');
  assert.match(old.reason, /helper 版本太舊/);
  nativeReply = () => 'disconnect';
  assert.equal((await C.requestCliModels('agy')).ok, false);
});

test('C2 non-chat, batch, variants, duplicates removed; newest first', () => {
  const raw = ['text-embedding-3-large', 'gpt-image-2', 'dall-e-3', 'gpt-4o-audio-preview', 'tts-1', 'whisper-1',
    'gpt-4o-transcribe', 'gpt-realtime', 'omni-moderation-latest', 'sora-2', 'veo-3', 'lyria-2', 'music-1',
    'x-video-1', 'gpt-6.3-astra:batch', 'gpt-6.3-astra:free', 'gpt-6-luna', 'gpt-6.3-astra', 'gpt-6-luna'].map((id) => ({ id }));
  assert.deepEqual(C.cleanModelList(raw, { direct: true }).map((m) => m.id), ['gpt-6.3-astra', 'gpt-6-luna']);
  // 非直連（例如 Ollama / OpenRouter）保留 ':' 變體，但 :batch 一樣丟
  assert.deepEqual(C.cleanModelList([{ id: 'llama3:8b' }, { id: 'a/b:batch' }]).map((m) => m.id), ['llama3:8b']);
  assert.deepEqual(C.cleanModelList([{ id: 'old', created: 1 }, { id: 'new', created: 2 }]).map((m) => m.id), ['new', 'old']);
});

test('C3 upgrade rule', () => {
  const up = (cur, list) => C.pickUpgrade(cur, list);
  assert.equal(C.parseModelId('claude-opus-5-5').family, 'claude-opus');
  assert.equal(C.parseModelId('gpt-6.2-astra').family, 'gpt-astra');
  assert.equal(C.parseModelId('anthropic/claude-opus-5.5').family, 'anthropic/claude-opus');
  assert.equal(up('claude-opus-5-5', ['claude-fable-6', 'claude-opus-5-6', 'claude-opus-5', 'claude-sonnet-6']), 'claude-opus-5-6');
  assert.equal(up('gpt-6.2-astra', ['gpt-6.4-astra-pro', 'gpt-6.3-astra']), 'gpt-6.3-astra');
  assert.equal(up('anthropic/claude-opus-5.5', ['claude-opus-6', 'anthropic/claude-opus-5.6']), 'anthropic/claude-opus-5.6');
  // preview / exp / 帶日期：只有目前也是時才算
  assert.equal(up('gemini-3-pro', ['gemini-4-pro-preview', 'gemini-4-pro-exp', 'gemini-4-pro-20261201']), 'gemini-3-pro');
  assert.equal(up('gemini-3-pro-preview', ['gemini-4-pro-preview']), 'gemini-4-pro-preview');
  assert.equal(up('claude-haiku-4-5-20251001', ['claude-haiku-5-5-20260801']), 'claude-haiku-5-5-20260801');
  // 別名與沒有同系列的保持不動；永不降級
  assert.equal(up('deepseek-flash', ['deepseek-v4.1-flash']), 'deepseek-flash');
  assert.equal(up('gemini-helium', ['gemini-4-carbon']), 'gemini-helium');
  assert.equal(up('orcarouter/auto', ['orcarouter/auto-2']), 'orcarouter/auto');
  assert.equal(up('my-local-model', ['gpt-9']), 'my-local-model');
  assert.equal(up('claude-opus-6', ['claude-opus-5-6']), 'claude-opus-6');
  assert.equal(up('claude-3-5-sonnet-20241022', ['claude-sonnet-5-6']), 'claude-sonnet-5-6');
  assert.equal(up('qwen/qwen-3:free', ['qwen/qwen-4']), 'qwen/qwen-3:free');
  assert.equal(up('llama-3.1-8b', ['llama-3.3-70b']), 'llama-3.1-8b');
});

const claudeHelper = async () => ({ ok: true, models: [{ id: 'claude-opus-5-5' }, { id: 'claude-sonnet-5-5' }] });
const claudeRouter = () => fakeFetch(() => or('anthropic/claude-opus-5.6', 'anthropic/claude-opus-5.5', 'anthropic/claude-fable-6'));

function claudeCfg(model = 'claude-opus-5-5') {
  return {
    activeProvider: 'cli', reasoningEffort: 'high',
    profiles: { cli: { cliVendor: 'claude', models: { claude: model }, model } },
  };
}

test('C4 claude: OpenRouter-only newer ids are switched to only after a test; result kept 7 days', async () => {
  store = {};
  let cfg = claudeCfg();
  let t = 1_000_000;
  let ok = false;
  const tested = [];
  const run = () => C.runModelSync({
    loadConfig: async () => structuredClone(cfg), saveConfig: async (c) => { cfg = c; },
    testModel: async (_t, id) => { tested.push(id); return { ok, code: ok ? '' : 'MODEL_UNAVAILABLE' }; },
    storage, now: () => t, listCli: claudeHelper, fetchImpl: claudeRouter(),
  });
  const first = await run();
  assert.deepEqual(first.entry.models.filter((m) => m.unverified).map((m) => m.id), ['claude-opus-5-6']);
  assert.equal(first.switched, null);
  assert.equal(cfg.profiles.cli.models.claude, 'claude-opus-5-5');
  t += C.TEST_TTL_MS - 1;
  ok = true;
  await run();
  assert.equal(tested.length, 1, 'failure not retried before 7 days');
  t += 2;
  const third = await run();
  assert.equal(tested.length, 2);
  assert.deepEqual(third.switched, { key: 'cli:claude', from: 'claude-opus-5-5', to: 'claude-opus-5-6' });
  assert.equal(cfg.profiles.cli.model, 'claude-opus-5-6');
});

test('C4 helper-connection errors are not recorded as a test verdict', async () => {
  store = {};
  const entry = { models: [{ id: 'claude-opus-5-6', unverified: true }] };
  const r = await C.chooseUpgrade('claude-opus-5-5', entry, { testModel: async () => ({ ok: false, code: 'HELPER_MISSING' }), storage });
  assert.equal(r, null);
  assert.equal(store[C.CATALOG_KEY], undefined);
});

test('C4 temporary failures (quota, signed out, timeout) are retried, a real rejection is kept', async () => {
  const entry = { models: [{ id: 'claude-opus-5-6', unverified: true }] };
  for (const code of ['QUOTA', 'NOT_SIGNED_IN', 'TIMEOUT', 'CLI_MISSING']) {
    store = {};
    assert.equal(await C.chooseUpgrade('claude-opus-5-5', entry, { testModel: async () => ({ ok: false, code }), storage }), null);
    assert.equal(await C.chooseUpgrade('claude-opus-5-5', entry, { testModel: async () => ({ ok: true }), storage }), 'claude-opus-5-6', code);
  }
  store = {};
  let n = 0;
  const reject = async () => { n++; return { ok: false, code: 'MODEL_UNAVAILABLE' }; };
  await C.chooseUpgrade('claude-opus-5-5', entry, { testModel: reject, storage });
  await C.chooseUpgrade('claude-opus-5-5', entry, { testModel: reject, storage });
  assert.equal(n, 1);
});

test('C1 no key but a custom base URL: ask that endpoint, never OpenRouter', async () => {
  const f = fakeFetch(() => or('claude-opus-5-5'));
  const tg = target('anthropic', { baseUrl: 'http://127.0.0.1:8787/v1' });
  const r = await C.fetchApiModels(tg, { fetchImpl: f });
  assert.equal(r.source, 'api');
  assert.ok(f.calls.length > 0 && f.calls.every((c) => c.url.startsWith('http://127.0.0.1:8787/v1/')));
  assert.notEqual(tg.sig, 'openrouter');
});

test('C2 non-chat ids are dropped, open instruct chat models stay', () => {
  const list = C.cleanModelList(['gemini-4-computer-use-preview', 'gpt-6-search-api', 'gpt-3.5-turbo-instruct', 'llama-4-70b-instruct', 'gpt-6-luna'].map((id) => ({ id })));
  assert.deepEqual(list.map((m) => m.id).sort(), ['gpt-6-luna', 'llama-4-70b-instruct']);
});

test('C5 cache 24 h; failure keeps the last good list; endpoint change drops it', async () => {
  store = {};
  let t = 5_000;
  const tg = target('openai', { apiKey: 'SECRET' });
  const good = fakeFetch(() => or('gpt-6.3-astra'));
  await C.refreshCatalog(tg, { storage, now: () => t, fetchImpl: good });
  t += C.CATALOG_TTL_MS - 1;
  await C.refreshCatalog(tg, { storage, now: () => t, fetchImpl: good });
  assert.equal(good.calls.length, 1);
  t += 2;
  const failed = await C.refreshCatalog(tg, { storage, now: () => t, fetchImpl: fakeFetch(() => ({ status: 500 })) });
  assert.deepEqual(ids(failed), ['gpt-6.3-astra']);
  assert.equal(failed.fetchedAt, 5_000);
  assert.match(C.catalogStatusText(failed), /更新失敗.*HTTP 500.*沿用/);
  assert.doesNotMatch(JSON.stringify(store), /SECRET/);
  const moved = target('openai', { apiKey: 'SECRET', baseUrl: 'https://other.example/v1' });
  const other = await C.refreshCatalog(moved, { storage, now: () => t, fetchImpl: fakeFetch(() => ({ status: 500 })) });
  assert.deepEqual(other.models, []);
});

test('C5 switch waits for idle and applies to the config saved at that moment; auto off / changed model respected', async () => {
  store = {};
  let cfg = { activeProvider: 'openai', profiles: { openai: { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'gpt-6.2-astra' } } };
  let busy = 3;
  const saves = [];
  const base = {
    loadConfig: async () => structuredClone(cfg), saveConfig: async (c) => { saves.push(c); cfg = c; },
    storage, fetchImpl: fakeFetch(() => or('gpt-6.3-astra')),
  };
  const r = await C.runModelSync({
    ...base, isIdle: () => busy === 0,
    sleep: async () => { assert.equal(saves.length, 0); busy -= 1; if (!busy) cfg.temperature = 0.9; },
  });
  assert.equal(r.switched.to, 'gpt-6.3-astra');
  assert.equal(saves[0].temperature, 0.9);

  // 等待期間使用者自己換了模型：不套用
  cfg.profiles.openai.model = 'gpt-6.2-astra';
  let wait = true;
  const r2 = await C.runModelSync({
    ...base, isIdle: () => !wait,
    sleep: async () => { wait = false; cfg.profiles.openai.model = 'my-model'; },
  });
  assert.equal(r2.switched, null);
  assert.equal(cfg.profiles.openai.model, 'my-model');

  cfg.profiles.openai.model = 'gpt-6.2-astra';
  cfg.profiles.openai.autoLatest = false;
  assert.equal((await C.runModelSync(base)).switched, null);
  assert.equal(cfg.profiles.openai.model, 'gpt-6.2-astra');
});

test('C5 runModelSync never rejects', async () => {
  const r = await C.runModelSync({ loadConfig: async () => { throw new Error('boom'); }, saveConfig: async () => {}, storage });
  assert.deepEqual(r, { entry: null, switched: null });
});

test('C6 merge: max 12, current always visible; autoLatest defaults on and survives load', async () => {
  const models = Array.from({ length: 30 }, (_, i) => ({ id: `m-${30 - i}` }));
  const list = C.mergeModelList({ models, builtins: ['x-1'], current: 'hand-typed' });
  assert.equal(list.length, C.MAX_CHIPS);
  assert.ok(list.includes('hand-typed'));
  store = {};
  const cfg = await S.getApiConfig();
  const t = C.catalogTarget(cfg, 'cli');
  assert.equal(C.isAutoLatest(cfg, t), true);
  C.setAutoLatest(cfg, t, false);
  await S.saveApiConfig(cfg);
  assert.equal(C.isAutoLatest(await S.getApiConfig(), t), false);
});
