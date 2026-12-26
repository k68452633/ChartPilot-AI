// Model list request: startModels against the fake CLIs in mock-cli/models.mjs (real resolveCli, real processes).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startModels, MODELS_TIMEOUT_MS } from '../lib/models.mjs';
import { ROOT, mkTmp, rmTmp, readLog, alive, waitUntil } from './helpers.mjs';

const MOCK = path.join(ROOT, 'mock-cli', 'models.mjs');
const VENDORS = ['claude', 'codex', 'agy'];

// One request; returns { replies, handle, log(), started() } and cleans its temp folder through `t`.
function request(t, vendor, { scenario = 'ok', env = {}, ...ctx } = {}) {
  const dir = mkTmp('models');
  const logFile = path.join(dir, 'mock.jsonl');
  const replies = [];
  const handle = startModels(
    { v: 1, type: 'models', vendor },
    {
      send: (o) => replies.push(o),
      env: {
        ...process.env,
        [`CHARTPILOT_${String(vendor).toUpperCase()}_CLI`]: MOCK,
        CHARTPILOT_MOCK_SCENARIO: scenario,
        CHARTPILOT_MOCK_LOG: logFile,
        ...env,
      },
      ...ctx,
    },
  );
  const started = () => readLog(logFile).find((e) => e.pid);
  t.after(async () => {
    await handle.abort();
    rmTmp(dir);
  });
  return { replies, handle, started, log: () => readLog(logFile) };
}

async function gone(entry) {
  assert.ok(entry?.pid, 'the fake CLI started');
  assert.ok(await waitUntil(() => !alive(entry.pid)), `CLI ${entry.pid} still alive`);
  if (entry.grandchild) assert.ok(await waitUntil(() => !alive(entry.grandchild)), `grandchild ${entry.grandchild} still alive`);
}

function assertFailure(replies, vendor, code) {
  assert.equal(replies.length, 1);
  const { reason, ...rest } = replies[0];
  assert.deepEqual(rest, { type: 'modelsResult', ok: false, vendor, models: [], code });
  assert.match(reason, /[\u4e00-\u9fff]/);
}

const EXPECTED = {
  claude: [
    { id: 'claude-opus-9', label: 'Opus', isDefault: true, efforts: ['low', 'high'] },
    { id: 'claude-haiku-9', label: 'Haiku', isDefault: false, efforts: [] },
  ],
  codex: [
    { id: 'gpt-9', label: 'GPT-9', isDefault: true, efforts: ['low', 'high'] },
    { id: 'gpt-8', label: 'GPT-8', isDefault: false, efforts: ['low', 'high'] },
  ],
  agy: [
    { id: 'gemini-9-pro', label: 'Gemini 9 Pro', isDefault: false, efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'plain-model', label: 'Plain Model', isDefault: false, efforts: [] },
  ],
};

for (const vendor of VENDORS) {
  test(`models ${vendor}: list, clean env, temp cwd, process tree ended`, async (t) => {
    const r = request(t, vendor, { env: { ANTHROPIC_API_KEY: 'x', OPENAI_API_KEY: 'x', ANTHROPIC_BASE_URL: 'x' } });
    await r.handle.promise;
    assert.deepEqual(r.replies, [{ type: 'modelsResult', ok: true, vendor, models: EXPECTED[vendor], code: '', reason: '' }]);
    const s = r.started();
    assert.equal(fs.realpathSync(s.cwd), fs.realpathSync(os.tmpdir()));
    assert.equal(s.env.ANTHROPIC_API_KEY, null);
    assert.equal(s.env.OPENAI_API_KEY, null);
    assert.equal(s.env.ANTHROPIC_BASE_URL, null);
    await gone(s);
    if (vendor === 'claude') {
      assert.deepEqual(r.log().filter((e) => e.received).map((e) => e.received.type), ['control_request']); // no user message
    }
  });

  for (const [scenario, code] of [
    ['notsigned', 'NOT_SIGNED_IN'],
    ['garbage', 'BAD_OUTPUT'],
    ['crash', 'CLI_ERROR'],
    ['huge', 'BAD_OUTPUT'],
  ]) {
    test(`models ${vendor}: ${scenario} -> ${code}`, async (t) => {
      const r = request(t, vendor, { scenario });
      await r.handle.promise;
      assertFailure(r.replies, vendor, code);
      await gone(r.started());
    });
  }

  test(`models ${vendor}: timeout ends the process tree`, async (t) => {
    const r = request(t, vendor, { scenario: 'silent', timeoutMs: 1500 });
    await r.handle.promise;
    assertFailure(r.replies, vendor, 'TIMEOUT');
    await gone(r.started());
  });

  for (const how of ['cancel', 'abort']) {
    test(`models ${vendor}: ${how} ends the process tree, one reply`, async (t) => {
      const r = request(t, vendor, { scenario: 'silent' });
      assert.ok(await waitUntil(() => r.started()));
      await Promise.all([r.handle[how](), r.handle[how]()]);
      assertFailure(r.replies, vendor, 'CANCELLED');
      await gone(r.started());
    });
  }

  test(`models ${vendor}: CLI not installed -> CLI_MISSING`, async (t) => {
    const r = request(t, vendor, { env: { [`CHARTPILOT_${vendor.toUpperCase()}_CLI`]: path.join(ROOT, 'no-such-cli') } });
    await r.handle.promise;
    assertFailure(r.replies, vendor, 'CLI_MISSING');
  });

  test(`models ${vendor}: spawn errors (thrown and emitted)`, async (t) => {
    const thrown = request(t, vendor, {
      spawn: () => {
        throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' });
      },
    });
    await thrown.handle.promise;
    assertFailure(thrown.replies, vendor, 'CLI_ERROR');

    const missing = path.join(ROOT, 'no-such.exe');
    const emitted = request(t, vendor, { resolveCli: () => ({ command: missing, prefixArgs: [], path: missing }), spawn });
    await emitted.handle.promise;
    assertFailure(emitted.replies, vendor, 'CLI_MISSING');
  });
}

test('models codex: a CLI that never answers account/read still lists', async (t) => {
  const r = request(t, 'codex', { scenario: 'noaccount' });
  await r.handle.promise;
  assert.deepEqual(r.replies[0].models, EXPECTED.codex);
});

test('models codex: follows nextCursor for 5 pages at most', async (t) => {
  const r = request(t, 'codex', { scenario: 'endless' });
  await r.handle.promise;
  assert.equal(r.replies[0].models.length, 5);
  assert.equal(r.log().filter((e) => e.received?.method === 'model/list').length, 5);
});

test('models: unknown vendor -> BAD_REQUEST; default timeout is 30 s', async (t) => {
  for (const vendor of ['nope', 'constructor']) {
    const r = request(t, vendor);
    await r.handle.promise;
    assertFailure(r.replies, vendor, 'BAD_REQUEST');
  }
  assert.equal(MODELS_TIMEOUT_MS, 30_000);
});
