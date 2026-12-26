// B1, B2 (storage part), B3. Run: node --test tests/ext/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

globalThis.chrome = { storage: { local: { get: async () => ({}), set: async () => {} } }, runtime: { id: 'a'.repeat(32) } };
const S = await import('../../src/lib/storage.js');
const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/old-storage.json', import.meta.url), 'utf8'));

test('B1 manifest: nativeMessaging + unlimitedStorage added to permissions', () => {
  const m = JSON.parse(fs.readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(m.permissions, ['storage', 'activeTab', 'clipboardWrite', 'sidePanel', 'nativeMessaging', 'unlimitedStorage']);
  assert.equal(m.key, undefined, 'no "key" in manifest (plan.md P1)');
  assert.deepEqual(m.host_permissions, ['https://*/*', 'http://*/*']);
});

test('B2 old providers: getActiveEndpoint / isEndpointConfigured equal pre-change fixtures', () => {
  assert.ok(fx.cases.length >= 25);
  for (const c of fx.cases) {
    const ep = S.getActiveEndpoint(c.config);
    assert.deepEqual(ep, c.endpoint, c.name);
    assert.equal('cliVendor' in ep, false, `${c.name}: no cliVendor on old providers`);
    assert.equal(S.isEndpointConfigured(ep), c.configured, c.name);
  }
});

test('B2 old providers: preset objects and default profiles unchanged', async () => {
  for (const id of fx.oldIds) {
    assert.deepEqual(S.PROVIDER_PRESETS[id], fx.presets[id], id);
    const cfg = await S.getApiConfig();
    assert.deepEqual(cfg.profiles[id], fx.defaultConfig.profiles[id], id);
  }
  assert.equal(Object.keys(S.PROVIDER_PRESETS).at(-1), 'cli', 'cli preset is last');
});

test('B3 cli preset + vendors (claude, codex, agy)', async () => {
  const p = S.PROVIDER_PRESETS.cli;
  assert.equal(p.protocol, 'cli');
  assert.equal(p.keyOptional, true);
  assert.equal(p.name, '訂閱制（本機 CLI）');
  assert.deepEqual(Object.keys(S.CLI_VENDORS), ['claude', 'codex', 'agy']);
  assert.equal(S.CLI_VENDORS.claude.defaultModel, 'claude-opus-5-6');
  assert.equal(S.CLI_VENDORS.codex.defaultModel, 'gpt-6-luna');
  assert.equal(S.CLI_VENDORS.agy.defaultModel, 'gemini-4-hydrogen');
  assert.deepEqual(S.CLI_VENDORS.claude.models, ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5']);
  assert.deepEqual(S.CLI_VENDORS.codex.models, ['gpt-6-luna', 'gpt-5.6-luna']);
  const cfg = await S.getApiConfig();
  assert.equal(cfg.profiles.cli.cliVendor, 'claude');
});

test('B3 cli is configured without URL/key; default vendor claude; unknown -> claude, legacy gemini -> agy', () => {
  const ep = S.getActiveEndpoint({ activeProvider: 'cli', profiles: { cli: { protocol: 'cli', baseUrl: '', apiKey: '', model: '' } } });
  assert.equal(ep.protocol, 'cli');
  assert.equal(ep.baseUrl, '');
  assert.equal(ep.apiKey, '');
  assert.equal(ep.cliVendor, 'claude');
  assert.equal(S.isEndpointConfigured(ep), true);

  const g = S.getActiveEndpoint({ activeProvider: 'cli', profiles: { cli: { cliVendor: 'gemini' } } });
  assert.equal(g.cliVendor, 'agy');
  assert.equal(g.model, 'gemini-4-hydrogen');
  assert.equal(S.isEndpointConfigured(g), true);
  const u = S.getActiveEndpoint({ activeProvider: 'cli', profiles: { cli: { cliVendor: 'nonsense' } } });
  assert.equal(u.cliVendor, 'claude');

  const x = S.getActiveEndpoint({ activeProvider: 'cli', profiles: { cli: { cliVendor: 'codex', model: ' gpt-6-luna ' } } });
  assert.equal(x.cliVendor, 'codex');
  assert.equal(x.model, 'gpt-6-luna');

  // a stored profile without the vendor field at all
  assert.equal(S.getActiveEndpoint({ activeProvider: 'cli' }).cliVendor, 'claude');
  // direct guard
  assert.equal(S.isEndpointConfigured({ protocol: 'cli', cliVendor: 'gemini' }), false);
  assert.equal(S.isEndpointConfigured({ protocol: 'cli', cliVendor: 'codex' }), true);
});

test('B1 bypassLocalProxy: defaults true (also for old profiles), explicit false is kept, other protocols unaffected', () => {
  const on = S.getActiveEndpoint({ activeProvider: 'cli', profiles: { cli: { cliVendor: 'claude' } } });
  assert.equal(on.bypassLocalProxy, true);
  const off = S.getActiveEndpoint({ activeProvider: 'cli', profiles: { cli: { cliVendor: 'claude', bypassLocalProxy: false } } });
  assert.equal(off.bypassLocalProxy, false);
  const api = S.getActiveEndpoint({ activeProvider: 'custom', profiles: { custom: { protocol: 'openai', baseUrl: 'http://x/v1', apiKey: 'k', model: 'm' } } });
  assert.equal(api.protocol, 'openai');
});
