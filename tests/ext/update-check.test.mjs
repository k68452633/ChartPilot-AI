// update check (fork WilliamFangCA/ChartPilot-AI): U2. Run: node --test tests/ext/update-check.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UPDATE_REPO, UPDATE_STORAGE_KEY, UPDATE_INTERVAL_MS,
  compareVersions, checkForUpdate, getUpdateStatus, readCachedUpdate,
} from '../../src/lib/update-check.js';

const API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
const RAW = `https://raw.githubusercontent.com/${UPDATE_REPO}/main/manifest.json`;

const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** routes: { [url]: body | {status, body} | Error | Function } ; records calls */
function mockFetch(routes) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    if (!(url in routes)) return jsonRes(404, {});
    const r = routes[url];
    if (r instanceof Error) throw r;
    if (typeof r === 'function') return r(init);
    if (r && typeof r === 'object' && 'status' in r) return jsonRes(r.status, r.body);
    return jsonRes(200, r);
  };
  f.calls = calls;
  return f;
}

function fakeStorage(initial = {}) {
  const store = { ...initial };
  return {
    store,
    get: async (k) => (k in store ? { [k]: JSON.parse(JSON.stringify(store[k])) } : {}),
    set: async (o) => { for (const [k, v] of Object.entries(o)) store[k] = JSON.parse(JSON.stringify(v)); },
  };
}

test('repo constant points to the fork', () => {
  assert.equal(UPDATE_REPO, 'WilliamFangCA/ChartPilot-AI');
});

test('compareVersions: numeric dotted, missing parts = 0, junk = not newer', () => {
  assert.equal(compareVersions('1.5.3', '1.5.2'), 1);
  assert.equal(compareVersions('1.5.2', '1.5.2'), 0);
  assert.equal(compareVersions('1.5.1', '1.5.2'), -1);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1); // numeric, not lexical
  assert.equal(compareVersions('1.6', '1.6.0'), 0);
  assert.equal(compareVersions('2', '1.9.9'), 1);
  assert.equal(compareVersions('v1.6.0', '1.5.2'), 1);
  assert.equal(compareVersions('abc', '1.5.2'), 0);
  assert.equal(compareVersions('1.6.0-beta', '1.5.2'), 0);
  assert.equal(compareVersions('', '1.5.2'), 0);
  assert.equal(compareVersions(null, '1.5.2'), 0);
});

test('newer release -> hasUpdate, source release, uses html_url', async () => {
  const f = mockFetch({ [API]: { tag_name: '1.6.0', html_url: `https://github.com/${UPDATE_REPO}/releases/tag/1.6.0` } });
  const r = await checkForUpdate({ currentVersion: '1.5.2', fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(r.hasUpdate, true);
  assert.equal(r.latest, '1.6.0');
  assert.equal(r.current, '1.5.2');
  assert.equal(r.source, 'release');
  assert.equal(r.url, `https://github.com/${UPDATE_REPO}/releases/tag/1.6.0`);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].init.headers.Accept, 'application/vnd.github+json');
  assert.equal(f.calls[0].init.method, 'GET');
  assert.equal(f.calls[0].init.headers.Authorization, undefined); // no token
});

test('same version -> no update', async () => {
  const f = mockFetch({ [API]: { tag_name: '1.5.2', html_url: `https://github.com/${UPDATE_REPO}/releases/tag/1.5.2` } });
  const r = await checkForUpdate({ currentVersion: '1.5.2', fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(r.hasUpdate, false);
});

test('older release -> no update', async () => {
  const f = mockFetch({ [API]: { tag_name: '1.4.9', html_url: `https://github.com/${UPDATE_REPO}/releases/tag/1.4.9` } });
  const r = await checkForUpdate({ currentVersion: '1.5.2', fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(r.hasUpdate, false);
  assert.equal(r.latest, '1.4.9');
});

test('tag with v prefix is stripped', async () => {
  const f = mockFetch({ [API]: { tag_name: 'v1.5.3', html_url: `https://github.com/${UPDATE_REPO}/releases/tag/v1.5.3` } });
  const r = await checkForUpdate({ currentVersion: 'v1.5.2', fetchImpl: f });
  assert.equal(r.latest, '1.5.3');
  assert.equal(r.current, '1.5.2');
  assert.equal(r.hasUpdate, true);
});

test('html_url outside the fork is not trusted', async () => {
  const f = mockFetch({ [API]: { tag_name: '1.6.0', html_url: 'https://evil.example/x' } });
  const r = await checkForUpdate({ currentVersion: '1.5.2', fetchImpl: f });
  assert.equal(r.url, `https://github.com/${UPDATE_REPO}`);
});

test('404 on releases -> fallback to main manifest.json', async () => {
  const f = mockFetch({ [API]: { status: 404, body: { message: 'Not Found' } }, [RAW]: { name: 'x', version: '1.5.3' } });
  const r = await checkForUpdate({ currentVersion: '1.5.2', fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'manifest');
  assert.equal(r.hasUpdate, true);
  assert.equal(r.latest, '1.5.3');
  assert.equal(r.url, `https://github.com/${UPDATE_REPO}`);
  assert.equal(r.downloadUrl, `https://github.com/${UPDATE_REPO}/archive/refs/heads/main.zip`);
  assert.deepEqual(f.calls.map((c) => c.url), [API, RAW]);
});

test('404 fallback with same version -> no update', async () => {
  const f = mockFetch({ [API]: { status: 404, body: {} }, [RAW]: { version: '1.5.2' } });
  const r = await checkForUpdate({ currentVersion: '1.5.2', fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(r.hasUpdate, false);
  assert.equal(r.source, 'manifest');
});

test('non-404 HTTP error (e.g. 403) does not fall back, returns ok:false', async () => {
  const f = mockFetch({ [API]: { status: 403, body: {} } });
  const r = await checkForUpdate({ currentVersion: '1.5.2', fetchImpl: f });
  assert.equal(r.ok, false);
  assert.equal(r.hasUpdate, false);
  assert.match(r.error, /403/);
  assert.equal(f.calls.length, 1);
});

test('network error -> ok:false, never throws', async () => {
  const f = mockFetch({ [API]: new TypeError('Failed to fetch') });
  const r = await checkForUpdate({ currentVersion: '1.5.2', fetchImpl: f });
  assert.equal(r.ok, false);
  assert.equal(r.hasUpdate, false);
  assert.ok(r.error);
});

test('fallback also failing -> ok:false', async () => {
  const f = mockFetch({ [API]: { status: 404, body: {} }, [RAW]: new TypeError('offline') });
  const r = await checkForUpdate({ currentVersion: '1.5.2', fetchImpl: f });
  assert.equal(r.ok, false);
});

test('timeout (abort) -> ok:false, never throws', async () => {
  const hang = (init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => {
      const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
    });
  });
  const f = mockFetch({ [API]: hang });
  const t0 = Date.now();
  const r = await checkForUpdate({ currentVersion: '1.5.2', fetchImpl: f, timeoutMs: 30 });
  assert.equal(r.ok, false);
  assert.equal(r.error, '連線逾時');
  assert.ok(Date.now() - t0 < 2000);
});

test('junk remote version / junk current version -> ok:false', async () => {
  const f1 = mockFetch({ [API]: { tag_name: 'nightly', html_url: '' } });
  assert.equal((await checkForUpdate({ currentVersion: '1.5.2', fetchImpl: f1 })).ok, false);
  const f2 = mockFetch({ [API]: { tag_name: '1.6.0' } });
  const r2 = await checkForUpdate({ currentVersion: '', fetchImpl: f2 });
  assert.equal(r2.ok, false);
  assert.equal(f2.calls.length, 0);
});

test('24 h cache: second call inside window does not hit network', async () => {
  const storage = fakeStorage();
  const f = mockFetch({ [API]: { tag_name: '1.6.0', html_url: `https://github.com/${UPDATE_REPO}/releases/tag/1.6.0` } });
  const t0 = 1_700_000_000_000;
  const a = await getUpdateStatus({ currentVersion: '1.5.2', storage, fetchImpl: f, now: t0 });
  assert.equal(a.hasUpdate, true);
  assert.equal(a.fromCache, false);
  assert.equal(storage.store[UPDATE_STORAGE_KEY].checkedAt, t0);
  const b = await getUpdateStatus({ currentVersion: '1.5.2', storage, fetchImpl: f, now: t0 + UPDATE_INTERVAL_MS - 1000 });
  assert.equal(b.fromCache, true);
  assert.equal(b.hasUpdate, true);
  assert.equal(b.latest, '1.6.0');
  assert.equal(f.calls.length, 1);
});

test('24 h cache: expired -> network again; force bypasses cache', async () => {
  const storage = fakeStorage();
  const f = mockFetch({ [API]: { tag_name: '1.6.0', html_url: `https://github.com/${UPDATE_REPO}/releases/tag/1.6.0` } });
  const t0 = 1_700_000_000_000;
  await getUpdateStatus({ currentVersion: '1.5.2', storage, fetchImpl: f, now: t0 });
  await getUpdateStatus({ currentVersion: '1.5.2', storage, fetchImpl: f, now: t0 + UPDATE_INTERVAL_MS + 1 });
  assert.equal(f.calls.length, 2);
  const forced = await getUpdateStatus({ currentVersion: '1.5.2', storage, fetchImpl: f, now: t0 + UPDATE_INTERVAL_MS + 2, force: true });
  assert.equal(forced.fromCache, false);
  assert.equal(f.calls.length, 3);
});

test('cache is re-evaluated against the current version (user already updated)', async () => {
  const storage = fakeStorage();
  const f = mockFetch({ [API]: { tag_name: '1.6.0', html_url: `https://github.com/${UPDATE_REPO}/releases/tag/1.6.0` } });
  const t0 = 1_700_000_000_000;
  await getUpdateStatus({ currentVersion: '1.5.2', storage, fetchImpl: f, now: t0 });
  const b = await getUpdateStatus({ currentVersion: '1.6.0', storage, fetchImpl: f, now: t0 + 1000 });
  assert.equal(b.fromCache, true);
  assert.equal(b.hasUpdate, false);
  const c = await readCachedUpdate({ currentVersion: '1.5.2', storage });
  assert.equal(c.hasUpdate, true);
});

test('failed check is not cached (next open retries)', async () => {
  const storage = fakeStorage();
  const bad = mockFetch({ [API]: new TypeError('offline') });
  const t0 = 1_700_000_000_000;
  const a = await getUpdateStatus({ currentVersion: '1.5.2', storage, fetchImpl: bad, now: t0 });
  assert.equal(a.ok, false);
  assert.equal(UPDATE_STORAGE_KEY in storage.store, false);
  const good = mockFetch({ [API]: { tag_name: '1.5.2', html_url: `https://github.com/${UPDATE_REPO}/releases/tag/1.5.2` } });
  const b = await getUpdateStatus({ currentVersion: '1.5.2', storage, fetchImpl: good, now: t0 + 5 });
  assert.equal(b.ok, true);
  assert.equal(good.calls.length, 1);
});

test('storage that throws does not break the check', async () => {
  const storage = { get: async () => { throw new Error('boom'); }, set: async () => { throw new Error('boom'); } };
  const f = mockFetch({ [API]: { tag_name: '1.6.0', html_url: `https://github.com/${UPDATE_REPO}/releases/tag/1.6.0` } });
  const r = await getUpdateStatus({ currentVersion: '1.5.2', storage, fetchImpl: f });
  assert.equal(r.ok, true);
  assert.equal(r.hasUpdate, true);
});
