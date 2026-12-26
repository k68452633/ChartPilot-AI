// Messages sent while a claude turn runs: open stdin, replay echo -> `injected`, second result.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startHelper, startMsg, rmTmp, alive, waitUntil } from './helpers.mjs';
import { VENDORS } from '../lib/vendors.mjs';
import { validateInject, MAX_INJECT_TEXT_CHARS } from '../lib/turn.mjs';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpUygAAAABJRU5ErkJggg==';
const turnDirOf = (h, id) => path.join(h.tmp, 'chartpilot', id);
const injectMsg = (turnId, id, text, images) => ({ type: 'inject', turnId, id, text, ...(images ? { images } : {}) });
const textOfAll = (h) => h.messages.filter((m) => m.type === 'textDelta').map((m) => m.text).join('');
const injectedIds = (h) => h.messages.filter((m) => m.type === 'injected').map((m) => m.id);
const terminals = (h) => h.messages.filter((m) => m.type === 'done' || m.type === 'error');

async function withHelper(opts, fn) {
  const h = startHelper(opts);
  try {
    await fn(h);
    assert.equal(h.state.frameError, null);
  } finally {
    await h.close();
    rmTmp(h.tmp);
  }
}

async function cliGone(h, turnId) {
  const pid = h.log()[0].pid;
  assert.ok(await waitUntil(() => !alive(pid), 8000), 'CLI process is gone');
  assert.ok(await waitUntil(() => !fs.existsSync(turnDirOf(h, turnId)), 8000), 'turnDir removed');
}

test('J1 buildCommand: a claude turn with tools keeps stdin open; one-shot turns are unchanged', () => {
  const o = {
    turnDir: 'C:\\t', systemPrompt: 'SYS', prompt: 'hi', hasTools: true, toolNames: ['a'],
    model: '', effort: '', images: [], nodePath: 'C:\\node.exe', helperPath: 'C:\\h\\helper.mjs', env: {},
  };
  const c = VENDORS.claude.buildCommand(o);
  assert.equal(c.inject, true);
  assert.deepEqual(c.args.slice(-3), ['--input-format', 'stream-json', '--replay-user-messages']);
  const line = JSON.parse(c.stdin);
  assert.match(line.uuid, /^[0-9a-f-]{36}$/);
  assert.deepEqual(line.message.content, [{ type: 'text', text: 'hi' }]);
  const one = VENDORS.claude.buildCommand({ ...o, hasTools: false, toolNames: [] });
  assert.equal(one.inject, false);
  assert.equal(one.stdin, 'hi');
  assert.ok(!one.args.includes('--input-format') && !one.args.includes('--replay-user-messages'));
  const img = VENDORS.claude.buildCommand({ ...o, hasTools: false, toolNames: [], images: [{ mediaType: 'image/png', base64: PNG }] });
  assert.ok(!img.args.includes('--replay-user-messages'));
  assert.ok(!('uuid' in JSON.parse(img.stdin)), 'one-shot image line as before');
});

test('J1 ready.inject only for claude turns with tools', async () => {
  for (const [vendor, scenario, over, expected] of [
    ['claude', 'tools', {}, true],
    ['claude', 'text', { tools: [] }, undefined],
    ['codex', 'tools', {}, undefined],
  ]) {
    await withHelper({ scenario }, async (h) => {
      h.send(startMsg(vendor, over));
      assert.equal((await h.terminal()).type, 'done');
      assert.equal(h.messages.find((m) => m.type === 'ready').inject, expected, `${vendor}/${scenario}`);
      assert.deepEqual(h.log()[0].problems, []);
    });
  }
});

test('J3 during a tool: equal texts and an image are each confirmed once, one result', async () => {
  const msg = startMsg('claude');
  let h;
  const opts = {
    scenario: 'inject-tool',
    env: { CHARTPILOT_MOCK_INJECTS: '3' },
    onToolCall: () => {
      h.send(injectMsg(msg.turnId, 'inj-1', 'same words'));
      h.send(injectMsg(msg.turnId, 'inj-2', 'same words'));
      h.send(injectMsg(msg.turnId, 'inj-2', 'same words')); // repeated id: not written twice
      h.send(injectMsg(msg.turnId, 'inj-3', '', [{ mediaType: 'image/png', base64: PNG }]));
      return { isError: false, result: '42' };
    },
  };
  h = startHelper(opts);
  try {
    h.send(msg);
    const done = await h.terminal();
    assert.equal(done.type, 'done');
    assert.deepEqual(done.usage, { inputTokens: 10, outputTokens: 5 });
    assert.deepEqual(injectedIds(h), ['inj-1', 'inj-2', 'inj-3']);
    assert.equal(textOfAll(h), 'final:same words|same words|請分析附加內容');
    const lines = h.log().find((e) => e.event === 'injects').lines;
    assert.equal(new Set(lines.map((l) => l.uuid)).size, 3);
    assert.equal(lines[2].images, 1);
    assert.deepEqual(h.log()[0].problems, []);
    await cliGone(h, msg.turnId);
  } finally {
    await h.close();
    rmTmp(h.tmp);
  }
});

test('J2 sent while the answer streams: two answers, one done, usage added up, images not logged', async () => {
  await withHelper({ scenario: 'inject-text', env: { CHARTPILOT_MOCK_INJECTS: '2' } }, async (h) => {
    const msg = startMsg('claude', { images: [{ mediaType: 'image/png', base64: PNG }] });
    h.send(msg);
    await h.waitFor((m) => m.type === 'textDelta');
    h.send(injectMsg(msg.turnId, 'a', 'one'));
    h.send(injectMsg(msg.turnId, 'b', 'two', [{ mediaType: 'image/png', base64: PNG }]));
    const done = await h.terminal();
    assert.equal(done.type, 'done');
    assert.equal(done.stopReason, 'end_turn');
    assert.deepEqual(done.usage, { inputTokens: 30, outputTokens: 12 });
    assert.equal(textOfAll(h), 'first answer\n\nsecond:one|two');
    assert.deepEqual(injectedIds(h), ['a', 'b']);
    assert.equal(terminals(h).length, 1);
    await cliGone(h, msg.turnId);
    const logDir = h.messages.find((m) => m.type === 'ready').logDir;
    const events = fs.readFileSync(path.join(logDir, 'events.jsonl'), 'utf8');
    assert.ok(events.includes('"isReplay"') && events.includes('<omitted>'));
    assert.ok(!events.includes(PNG));
  });
});

test('J2 no echo: the wait is bounded, done without injected, process ended', async () => {
  await withHelper({ scenario: 'inject-noreplay' }, async (h) => {
    const msg = startMsg('claude', { limits: { replayTimeoutMs: 700 } });
    h.send(msg);
    await h.waitFor((m) => m.type === 'textDelta');
    h.send(injectMsg(msg.turnId, 'a', 'one'));
    const done = await h.terminal();
    assert.equal(done.type, 'done');
    assert.deepEqual(injectedIds(h), []);
    assert.deepEqual(done.usage, { inputTokens: 10, outputTokens: 5 });
    await cliGone(h, msg.turnId);
  });
});

test('J2 error result, crash and clean exit after the first result', async () => {
  for (const [scenario, type, code] of [
    ['inject-error', 'error', 'QUOTA'],
    ['inject-crash', 'error', 'CLI_ERROR'],
    ['inject-exit0', 'done', undefined],
  ]) {
    await withHelper({ scenario }, async (h) => {
      const msg = startMsg('claude');
      h.send(msg);
      await h.waitFor((m) => m.type === 'textDelta');
      h.send(injectMsg(msg.turnId, 'a', 'one'));
      const end = await h.terminal();
      assert.equal(end.type, type, scenario);
      if (code) assert.equal(end.code, code, scenario);
      assert.equal(terminals(h).length, 1);
      await cliGone(h, msg.turnId);
    });
  }
});

test('J2 cancel, turn timeout and disconnect while waiting leave no process', async () => {
  for (const how of ['cancel', 'timeout', 'disconnect']) {
    await withHelper({ scenario: how === 'timeout' ? 'inject-noreplay' : 'inject-hang' }, async (h) => {
      const msg = startMsg('claude', { limits: how === 'timeout' ? { turnTimeoutMs: 4000 } : {} });
      h.send(msg);
      await h.waitFor((m) => m.type === 'textDelta');
      h.send(injectMsg(msg.turnId, 'a', 'one'));
      if (how === 'disconnect') {
        await h.waitFor((m) => m.type === 'textDelta' && m.text === 'second started');
        h.proc.stdin.end();
      } else {
        if (how === 'cancel') {
          await h.waitFor((m) => m.type === 'injected');
          h.send({ type: 'cancel', turnId: msg.turnId });
        }
        const end = await h.terminal();
        assert.equal(how === 'cancel' ? end.stopReason : end.code, how === 'cancel' ? 'cancelled' : 'TIMEOUT');
      }
      await cliGone(h, msg.turnId);
    });
  }
});

test('J3 invalid, foreign and late injects are ignored without ending the turn', async () => {
  await withHelper({ scenario: 'inject-text' }, async (h) => {
    const msg = startMsg('claude');
    h.send(injectMsg(msg.turnId, 'early', 'no turn yet'));
    h.send(msg);
    await h.waitFor((m) => m.type === 'textDelta');
    h.send(injectMsg('other-turn', 'x', 'wrong turn'));
    h.send(injectMsg(msg.turnId, 'bad id!', 'bad id'));
    h.send(injectMsg(msg.turnId, 'empty', '   '));
    h.send(injectMsg(msg.turnId, 'img', 'x', [{ mediaType: 'image/bmp', base64: 'AA==' }]));
    h.send(injectMsg(msg.turnId, 'ok', 'good'));
    const done = await h.terminal();
    assert.equal(done.type, 'done');
    assert.deepEqual(injectedIds(h), ['ok']);
    h.send(injectMsg(msg.turnId, 'late', 'after done'));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(h.messages.some((m) => m.type === 'error'), false);
  });
});

test('J3 validateInject limits match start', () => {
  const img = { mediaType: 'image/png', base64: PNG };
  assert.equal(validateInject({ id: 'a', text: 'x'.repeat(MAX_INJECT_TEXT_CHARS + 1) }).ok, false);
  assert.equal(validateInject({ id: 'a', text: 'x', images: Array(21).fill(img) }).ok, false);
  assert.equal(validateInject({ id: 'a', text: '', images: [img] }).ok, true);
  assert.equal(validateInject({ text: 'x' }).ok, false);
});

test('a message that starts with / is sent as text, not as a CLI command', () => {
  const textOf = (t) => JSON.parse(VENDORS.claude.userLine(t, [], 'u')).message.content[0].text;
  assert.equal(textOf('/clear'), '使用者訊息：\n/clear');
  assert.equal(textOf('  /cost'), '使用者訊息：\n  /cost');
  assert.equal(textOf('a / b'), 'a / b');
});
