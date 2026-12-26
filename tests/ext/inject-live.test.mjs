// Claude CLI mode: a message sent while the AI works goes to the running CLI at once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installFakeChrome, endpointOf } from './fake-native.mjs';
import {
  createInjectQueue,
  createLiveInject,
  injectChipLabel,
  mergeInjectedIntoHistory,
} from '../../src/lib/inject-queue.js';
import { runAgentTurn } from '../../src/lib/agent.js';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

test('J4 channel: waits for attach, keeps sent items until confirmed, confirms once', () => {
  const q = createInjectQueue();
  const sent = [];
  const done = [];
  const live = createLiveInject({ queue: q, onInjected: (it) => done.push(it.id) });
  const a = q.push({ text: 'a' });
  live.flush();
  assert.equal(sent.length, 0, 'nothing goes out before ready');
  assert.equal(live.deferred, false);
  live.attach((it) => (sent.push(it.id), true));
  const b = q.push({ text: 'a', images: [PNG] });
  live.flush();
  live.flush();
  assert.deepEqual(sent, [a.id, b.id], 'each item is sent once');
  assert.equal(q.remove(a.id), false, 'a sent item cannot be withdrawn');
  assert.equal(q.size, 2);
  live.confirm(a.id);
  live.confirm(a.id);
  live.confirm('unknown');
  assert.deepEqual(done, [a.id]);
  assert.equal(q.size, 1);
});

test('J5 channel: close keeps unconfirmed items and makes them removable again', () => {
  const q = createInjectQueue();
  const live = createLiveInject({ queue: q });
  live.attach(() => true);
  const a = q.push({ text: 'a' });
  live.flush();
  live.close();
  assert.equal(live.deferred, true);
  assert.equal(q.list()[0].sent, undefined);
  assert.equal(q.remove(a.id), true);
});

test('J5 channel: a failed post leaves the item unsent', () => {
  const q = createInjectQueue();
  const live = createLiveInject({ queue: q });
  q.push({ text: 'a' });
  live.attach(() => false);
  assert.equal(q.list()[0].sent, undefined);
});

test('J6 labels: waiting, sent, deferred', () => {
  assert.equal(injectChipLabel(), '等待插入');
  assert.equal(injectChipLabel({ sent: true }), '已送達，AI 完成目前步驟後讀取');
  assert.equal(injectChipLabel({ deferred: true }), '本輪結束後送出');
  assert.equal(createLiveInject({ queue: createInjectQueue(), supported: false }).deferred, true);
});

test('J4 history: injected images are saved with the question', () => {
  const entry = { role: 'user', text: '分析', images: [PNG] };
  const out = mergeInjectedIntoHistory([entry], entry, ['看這張'], [`${PNG}2`]);
  assert.deepEqual(out[0].images, [PNG, `${PNG}2`]);
  assert.match(out[0].text, /看這張/);
  assert.deepEqual(entry.images, [PNG], 'the input entry is not changed');
});

/** One CLI turn: queue a message before `ready` and one during the tool call. */
async function cliTurn({ inject, confirm }) {
  const q = createInjectQueue();
  const injected = [];
  const live = createLiveInject({ queue: q, onInjected: (it) => injected.push(it.text) });
  const wire = [];
  let early;
  installFakeChrome((p) => {
    p.onSend = (m) => {
      wire.push(m);
      const t = m.turnId;
      if (m.type === 'start') {
        early = q.push({ text: 'early' });
        live.flush();
        queueMicrotask(() => {
          p.emit({ type: 'ready', turnId: t, vendor: 'claude', cliVersion: '2.1.341', cliPath: 'c', ...(inject ? { inject: true } : {}) });
          p.emit({ type: 'toolCall', turnId: t, callId: 'c1', name: 'get_studies', args: {} });
        });
      }
      if (m.type === 'toolResult') {
        queueMicrotask(() => {
          if (confirm) for (const x of wire.filter((w) => w.type === 'inject')) p.emit({ type: 'injected', turnId: t, id: x.id });
          p.emit({ type: 'textDelta', turnId: t, text: 'ok' });
          p.emit({ type: 'done', turnId: t, stopReason: 'end_turn', imageDropped: false });
        });
      }
    };
  });
  await runAgentTurn({
    endpoint: endpointOf(),
    mode: 'copilot',
    conversationHistory: [{ role: 'user', text: '分析 BTC' }],
    confirmDestructive: false,
    autoVerifyPine: false,
    liveInject: live,
    execOnChart: async () => {
      q.push({ text: 'during', images: [PNG] });
      live.flush();
      return { status: 'ok', result: { studies: [] } };
    },
    onTextDelta: () => {},
  });
  return { q, live, injected, early, injects: wire.filter((w) => w.type === 'inject') };
}

test('J4 runAgentTurn: the early message goes out on ready, the next one at once with its image', async () => {
  const { q, injected, injects, early } = await cliTurn({ inject: true, confirm: true });
  assert.equal(injects.length, 2);
  assert.equal(injects[0].id, early.id);
  assert.equal(injects[0].images, undefined);
  assert.deepEqual(injects[1].images, [{ mediaType: 'image/png', base64: 'iVBORw0KGgo=' }]);
  assert.deepEqual(injected, ['early', 'during']);
  assert.equal(q.size, 0);
});

test('J5 runAgentTurn: unconfirmed messages stay queued for the next send', async () => {
  const { q, injected } = await cliTurn({ inject: true, confirm: false });
  assert.deepEqual(injected, []);
  assert.deepEqual(q.takeRest().map((it) => [it.text, it.sent]), [['early', undefined], ['during', undefined]]);
});

test('J6 runAgentTurn: a helper without inject never receives one', async () => {
  const { q, live, injects } = await cliTurn({ inject: false, confirm: false });
  assert.equal(injects.length, 0);
  assert.equal(live.deferred, true);
  assert.equal(q.size, 2);
});

test('J4 side panel: chip and ✕ follow the state', () => {
  const sp = readFileSync(new URL('../../src/sidepanel/sidepanel.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = sp.indexOf('function injectBarHtml(');
  assert.ok(start >= 0);
  const src = sp.slice(start, sp.indexOf('\n}\n', start) + 2);
  const q = createInjectQueue();
  const item = q.push({ text: 'x' });
  const render = (live, state = 'pending') =>
    new Function('injectQueue', 'liveInject', 'injectChipLabel', 'escapeHtml', `${src}; return injectBarHtml;`)(
      q,
      live,
      injectChipLabel,
      String,
    )({ injectId: item.id, injectState: state });
  assert.match(render(null), /等待插入.*data-inject-rm/);
  assert.match(render({ deferred: true }), /本輪結束後送出.*data-inject-rm/);
  q.markSent(item.id);
  assert.match(render({ deferred: false }), /已送達/);
  assert.doesNotMatch(render({ deferred: false }), /data-inject-rm/);
  assert.match(render(null, 'injected'), /已插入/);
});

test('channel: used is true once a message went out, also after close', () => {
  const q = createInjectQueue();
  const live = createLiveInject({ queue: q });
  q.push({ text: 'a' });
  live.flush();
  assert.equal(live.used, false);
  live.attach(() => true);
  assert.equal(live.used, true);
  live.close();
  assert.equal(live.used, true);
});
