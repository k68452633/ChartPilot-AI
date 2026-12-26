// getCliAccount with a mocked chrome.runtime.connectNative: success, error reply, disconnect, timeout. Run: node --test tests/ext/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeChrome, tick } from './fake-native.mjs';

const { getCliAccount } = await import('../../src/lib/cli-account.js');

test('success: sends one account request, resolves with email/org/plan/source, then disconnects', async () => {
  const ports = installFakeChrome((p) => {
    p.onSend = (m) => {
      if (m.type === 'account') {
        p.emit({ type: 'accountResult', ok: true, email: 'a@example.test', org: 'Org A', plan: 'pro', source: 'cli', code: '', reason: '', accessToken: 'SHOULD-NOT-PASS' });
      }
    };
  });
  const r = await getCliAccount();
  assert.deepEqual(r, { ok: true, email: 'a@example.test', org: 'Org A', plan: 'pro', source: 'cli', code: '', reason: '' });
  assert.equal(ports.length, 1);
  assert.equal(ports[0].name, 'com.chartpilot.helper');
  assert.deepEqual(ports[0].sent, [{ v: 1, type: 'account', vendor: 'claude' }]);
  assert.equal(ports[0].disconnected, true);
});

test('no cache: every call opens a new connection and returns the current answer', async () => {
  let n = 0;
  const ports = installFakeChrome((p) => {
    p.onSend = () => p.emit({ type: 'accountResult', ok: true, email: `u${++n}@example.test`, org: '', plan: 'max', source: 'file' });
  });
  assert.equal((await getCliAccount()).email, 'u1@example.test');
  assert.equal((await getCliAccount()).email, 'u2@example.test');
  assert.equal(ports.length, 2);
});

test('failure reply (ok:false) -> ok:false with the helper reason and code', async () => {
  installFakeChrome((p) => {
    p.onSend = () => p.emit({ type: 'accountResult', ok: false, code: 'NOT_SIGNED_IN', reason: '尚未登入' });
  });
  const r = await getCliAccount();
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NOT_SIGNED_IN');
  assert.equal(r.reason, '尚未登入');
  assert.equal(r.email, '');
});

test('error reply (type:error) -> ok:false with its code and message', async () => {
  installFakeChrome((p) => {
    p.onSend = () => p.emit({ type: 'error', code: 'BAD_REQUEST', message: '壞請求', detail: 'x' });
  });
  const r = await getCliAccount();
  assert.equal(r.ok, false);
  assert.equal(r.code, 'BAD_REQUEST');
  assert.equal(r.reason, '壞請求');
});

test('ok reply without an email is treated as a failure', async () => {
  installFakeChrome((p) => {
    p.onSend = () => p.emit({ type: 'accountResult', ok: true, email: '' });
  });
  const r = await getCliAccount();
  assert.equal(r.ok, false);
  assert.ok(r.reason);
});

test('disconnect: helper not installed -> HELPER_MISSING', async () => {
  installFakeChrome((p) => {
    p.onSend = () => p.drop('Specified native messaging host not found.');
  });
  const r = await getCliAccount();
  assert.equal(r.ok, false);
  assert.equal(r.code, 'HELPER_MISSING');
  assert.ok(r.reason);
});

test('disconnect: helper exits with no message -> HELPER_ERROR', async () => {
  installFakeChrome((p) => {
    p.onSend = () => p.drop('Native host has exited.');
  });
  const r = await getCliAccount();
  assert.equal(r.ok, false);
  assert.equal(r.code, 'HELPER_ERROR');
});

test('timeout: helper never answers -> TIMEOUT and the port is closed', async () => {
  const ports = installFakeChrome(() => {});
  const r = await getCliAccount({ timeoutMs: 30 });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'TIMEOUT');
  assert.equal(ports[0].disconnected, true);
});

test('a reply that arrives after the timeout is ignored', async () => {
  const ports = installFakeChrome(() => {});
  const r = await getCliAccount({ timeoutMs: 20 });
  assert.equal(r.code, 'TIMEOUT');
  ports[0].emit({ type: 'accountResult', ok: true, email: 'late@example.test' });
  await tick(5);
  assert.equal(r.ok, false);
});

test('connectNative missing or throwing -> ok:false, never throws', async () => {
  globalThis.chrome = { runtime: {} };
  let r = await getCliAccount();
  assert.equal(r.ok, false);
  assert.equal(r.code, 'EXT_RELOAD_NEEDED');
  globalThis.chrome = {
    runtime: {
      connectNative() {
        throw new Error('Access to the specified native messaging host is forbidden.');
      },
    },
  };
  r = await getCliAccount();
  assert.equal(r.ok, false);
  assert.equal(r.code, 'HELPER_FORBIDDEN');
});

test('postMessage throwing -> ok:false', async () => {
  installFakeChrome((p) => {
    p.port.postMessage = () => {
      throw new Error('Attempting to use a disconnected port object');
    };
  });
  const r = await getCliAccount();
  assert.equal(r.ok, false);
  assert.ok(r.code);
});
