// S5: export / import of the simulated account (transfer.js, paper-transfer.js). Fake storage and DOM.
// Run: node --test tests/ext/paper-transfer.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const E = await import('../../src/lib/paper/engine.js');
const S = await import('../../src/lib/paper/store.js');
const P = await import('../../src/lib/paper/tools.js');
const X = await import('../../src/lib/paper/transfer.js');
const U = await import('../../src/sidepanel/paper-transfer.js');

const STEP = 3600;
const T0 = 1_700_000_000;
const bt = (i) => T0 + i * STEP;
const mk = (rows) => rows.map(([open, high, low, close], i) => ({ time: bt(i), open, high, low, close }));
const FLAT = [100, 101, 99, 100];
const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function fakeStorage(init = {}) {
  const data = copy(init);
  return {
    data,
    writes: 0,
    async get(key) {
      return key in data ? { [key]: copy(data[key]) } : {};
    },
    async set(o) {
      this.writes++;
      for (const [k, v] of Object.entries(o)) data[k] = copy(v);
    },
  };
}

/** Real account: one stopped-out trade (r = -1), one open position, one open order. */
async function richRig() {
  const storage = fakeStorage();
  const clock = { t: bt(2) + 10 };
  const rt = P.createPaperRuntime({ storage, now: () => clock.t });
  const sync = (rows, symbol = 'X') => {
    clock.t = bt(rows.length - 1) + 10;
    return rt.sync({ symbol, interval: '60', bars: mk(rows), nowSec: clock.t });
  };
  const place = async (extra = {}) => {
    const args = { side: 'long', type: 'market', qty: 1, stop_loss: 90, take_profit: 130, method: 'sr', setup: 'test', ...extra };
    const out = await (await rt.turnContext()).exec('paper_place_order', args);
    assert.equal(out.status, 'ok', out.result.error);
  };
  const rows = [FLAT, FLAT, FLAT];
  await sync(rows);
  await place();
  await sync([...rows, FLAT]); // filled
  await sync([...rows, FLAT, [100, 101, 85, 95], FLAT]); // bar 4 closed: stopped out
  await sync([FLAT, FLAT, FLAT], 'Y');
  await place();
  await sync([FLAT, FLAT, FLAT, FLAT], 'Y');
  await sync([FLAT, FLAT, FLAT], 'Z');
  await place({ type: 'limit', price: 95 });
  const state = await rt.getAccount();
  assert.deepEqual([state.trades.length, state.positions.length, state.orders.filter((o) => o.status === 'open').length], [1, 1, 1]);
  return { storage, rt, state };
}

const RICH = await richRig();
const exported = () => copy(X.exportAccount(RICH.state));
const problemsOf = (obj) => {
  const r = X.validateImport(obj);
  assert.equal(r.ok, false);
  return r.problems.join(' | ');
};
const bad = (mutate) => {
  const o = exported();
  mutate(o);
  return problemsOf(o);
};

test('S5-A export carries schema, exportedAt and every field the store requires', () => {
  const at = new Date('2026-01-02T03:04:05Z');
  const o = X.exportAccount(RICH.state, at);
  assert.equal(o.schema, 'chartpilot.paper');
  assert.equal(o.version, 1);
  assert.equal(o.exportedAt, at.toISOString());
  for (const k of [...Object.keys(E.createAccount({ now: 0 })), 'currency', 'initialBalance', 'balance', 'settings', 'positions', 'orders', 'fills', 'trades', 'equity', 'cursor']) {
    assert.ok(k in o, k);
  }
  assert.equal(S.accountProblem(copy(o)), '');
});

test('S5-B rejects wrong schema', () => {
  assert.match(bad((o) => { o.schema = 'chartpilot.learning'; }), /schema/);
  assert.match(problemsOf(null), /物件/);
  assert.match(problemsOf([]), /物件/);
});

test('S5-B rejects missing version', () => assert.match(bad((o) => { delete o.version; }), /缺少版本號/));
test('S5-B rejects older version without a migration', () => assert.match(bad((o) => { o.version = 0; }), /太舊/));
test('S5-B rejects newer version', () => assert.match(bad((o) => { o.version = 2; }), /新/));

test('S5-B rejects non-finite numbers, also outside the fields the store knows', () => {
  const text = JSON.stringify(exported()).replace(/"balance":[-\d.e]+/, '"balance":1e999');
  assert.match(problemsOf(JSON.parse(text)), /balance 不是有限的數值/);
  assert.match(bad((o) => { o.trades[0].extra = Infinity; }), /trades\.0\.extra 不是有限的數值/);
  assert.match(bad((o) => { o.positions[0].qty = NaN; }), /positions\.0\.qty 不是有限的數值/);
});

test('S5-B rejects duplicate ids', () => {
  for (const name of ['orders', 'positions', 'fills', 'trades']) {
    assert.match(bad((o) => { o[name].push(copy(o[name][0])); }), new RegExp(`${name} 有重複的 id`));
  }
});

test('S5-B rejects unknown side', () => assert.match(bad((o) => { o.positions[0].side = 'up'; }), /positions has an invalid item \(side\)/));
test('S5-B rejects unknown type', () => assert.match(bad((o) => { o.orders[0].type = 'iceberg'; }), /orders has an invalid item \(type\)/));
test('S5-B rejects unknown status', () => assert.match(bad((o) => { o.orders[0].status = 'weird'; }), /orders has an invalid item \(status\)/));

test('S5-B rejects arrays over the caps', () => {
  for (const [name, cap] of Object.entries(E.CAPS)) {
    const o = exported();
    o[name] = Array.from({ length: cap + 1 }, () => copy(o[name][0] ?? { type: 'flatten', time: 1, closed: 0, cancelled: 0 }));
    assert.match(problemsOf(o), new RegExp(`${name} 超過上限`));
  }
});

test('S5-B several bad fields are all listed; a good account with cross-field data passes', () => {
  const o = exported();
  o.currency = '';
  o.seq = -1;
  o.trades[0].r = 'x';
  const r = X.validateImport(o);
  assert.equal(r.problems.length, 3, r.problems.join(' | '));
  assert.match(r.problems.join('|'), /currency/);
  assert.match(r.problems.join('|'), /seq/);
  assert.match(r.problems.join('|'), /trades/);
  const paused = exported();
  Object.assign(paused, { paused: true, userPaused: true });
  assert.equal(X.validateImport(paused).ok, true);
});

test('S5-C export -> validate -> import gives back the original; migrate passes v1 through', async () => {
  const file = JSON.parse(JSON.stringify(X.exportAccount(RICH.state)));
  assert.equal(X.migrate(file), file);
  const checked = X.validateImport(file);
  assert.equal(checked.ok, true, checked.problems.join(' | '));
  assert.deepStrictEqual(checked.state, RICH.state);
  const storage = fakeStorage();
  const store = S.createPaperStore({ storage, now: () => bt(9) });
  assert.equal((await X.importAccount(file, store)).ok, true);
  const loaded = (await store.load()).state;
  // the only difference: an imported account starts paused by the user
  assert.deepStrictEqual(loaded, { ...RICH.state, paused: true, userPaused: true });
});

test('an imported account is paused by the user: the AI cannot place orders', async () => {
  const storage = fakeStorage();
  const rt = P.createPaperRuntime({ storage, now: () => bt(9) });
  assert.equal((await X.importAccount(exported(), rt)).ok, true);
  const s = await rt.getAccount();
  assert.equal(s.userPaused, true);
  assert.equal(s.paused, true);
  const out = await (await rt.turnContext()).exec('paper_place_order', { side: 'long', type: 'market', qty: 1, stop_loss: 90, method: 'sr', setup: 't' });
  assert.equal(out.status, 'error');
});

test('S5-E import waits for the store lock, so a running sync cannot overwrite it', async () => {
  const storage = fakeStorage();
  const store = S.createPaperStore({ storage, now: () => bt(9) });
  let release;
  const held = S.withPaperLock(() => new Promise((r) => { release = r; }));
  const done = X.importAccount(exported(), store);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(storage.writes, 0);
  release();
  await held;
  assert.equal((await done).ok, true);
  assert.equal(storage.writes, 1);
});

// ───────────────────────── panel (fake DOM) ─────────────────────────

class El {
  constructor(tag, doc) {
    Object.assign(this, { tagName: tag, ownerDocument: doc, children: [], listeners: {}, attrs: {}, textContent: '', clicks: 0 });
  }
  append(...kids) { this.children.push(...kids); }
  replaceChildren(...kids) { this.children = kids; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  setAttribute(k, v) { this.attrs[k] = v; }
  fire(type) { for (const fn of this.listeners[type] || []) fn({}); }
  click() { this.clicks++; this.fire('click'); }
}

function panel({ rt, answer = true, now } = {}) {
  const doc = { created: [], createElement(tag) { const e = new El(tag, doc); this.created.push(e); return e; } };
  const asked = [];
  const host = new El('div', doc);
  const ui = U.mountPaperTransfer(host, rt, { confirm: (t) => { asked.push(t); return answer; }, ...(now ? { now } : {}) });
  const choose = async (text) => {
    ui.file.files = [{ name: 'a.json', text: async () => text }];
    ui.file.fire('change');
    await ui.idle();
  };
  const message = () => ui.msg.children.map((c) => c.textContent).join('\n');
  return { doc, host, ui, asked, choose, message };
}

/** Target account that differs from the file being imported. */
async function emptyTarget() {
  const storage = fakeStorage();
  const rt = P.createPaperRuntime({ storage, now: () => bt(9) });
  await rt.resetAccount({ initialBalance: 5000 });
  storage.writes = 0;
  return { storage, rt, before: copy(storage.data) };
}

test('S5-D export downloads chartpilot-paper-YYYYMMDD-HHmm.json through a[download]', async (t) => {
  let blob = null;
  t.mock.method(URL, 'createObjectURL', (b) => { blob = b; return 'blob:fake'; });
  t.mock.method(URL, 'revokeObjectURL', () => {});
  const p = panel({ rt: RICH.rt, now: () => new Date(2026, 0, 2, 3, 4) });
  assert.equal(p.host.children[0], p.ui.root);
  p.ui.btnExport.click();
  await p.ui.idle();
  const a = p.doc.created.find((e) => e.tagName === 'a');
  assert.equal(a.download, 'chartpilot-paper-20260102-0304.json');
  assert.equal(a.href, 'blob:fake');
  assert.equal(a.clicks, 1);
  assert.deepStrictEqual(X.validateImport(JSON.parse(await blob.text())).state, RICH.state);
});

test('S5-D import uses a file input; Cancel leaves storage unchanged', async () => {
  const { storage, rt, before } = await emptyTarget();
  const p = panel({ rt, answer: false });
  assert.equal(p.ui.file.type, 'file');
  p.ui.btnImport.click();
  assert.equal(p.ui.file.clicks, 1);
  await p.choose(JSON.stringify(exported()));
  assert.equal(p.asked.length, 1);
  assert.match(p.asked[0], /目前：餘額 5000 USD，持倉 0，掛單 0，已平倉交易 0 筆/);
  assert.match(p.asked[0], new RegExp(`檔案：餘額 ${Number(RICH.state.balance.toFixed(2))} USD，持倉 1，掛單 1，已平倉交易 1 筆`));
  assert.match(p.asked[0], /暫停/);
  assert.equal(storage.writes, 0);
  assert.deepStrictEqual(storage.data, before);
  assert.match(p.message(), /取消/);
});

test('S5-D import overwrites on OK', async () => {
  const { storage, rt } = await emptyTarget();
  const p = panel({ rt });
  await p.choose(JSON.stringify(exported()));
  assert.equal(storage.data[S.STORE_KEY].trades.length, 1);
  assert.equal(storage.data[S.STORE_KEY].userPaused, true);
  assert.match(p.message(), /已匯入/);
});

test('S5-D a damaged current account can be replaced by a file (original kept)', async () => {
  const storage = fakeStorage({ [S.STORE_KEY]: { junk: 1 } });
  const rt = P.createPaperRuntime({ storage, now: () => bt(9) });
  const p = panel({ rt });
  await p.choose(JSON.stringify(exported()));
  assert.match(p.asked[0], /損毀/);
  assert.equal(storage.data[S.STORE_KEY].trades.length, 1);
  assert.deepStrictEqual(storage.data[S.BAD_KEY].value, { junk: 1 });
});

test('S5-E invalid file -> first 3 problems shown, no confirm, storage unchanged', async () => {
  const { storage, rt, before } = await emptyTarget();
  const p = panel({ rt });
  const o = exported();
  o.currency = '';
  o.seq = -1;
  o.balance = 'x';
  o.trades[0].r = 'x';
  const all = X.validateImport(o).problems;
  assert.equal(all.length, 4);
  await p.choose(JSON.stringify(o));
  const shown = p.message();
  for (const x of all.slice(0, 3)) assert.ok(shown.includes(x), x);
  assert.ok(!shown.includes(all[3]));
  assert.match(shown, /另有 1 項/);
  await p.choose('not json {');
  assert.match(p.message(), /不是有效的 JSON/);
  assert.equal(p.asked.length, 0);
  assert.equal(storage.writes, 0);
  assert.deepStrictEqual(storage.data, before);
});

test('import refuses a seq behind the ids and a huge file; looser limits are named in the confirm text', async () => {
  assert.match(bad((o) => { o.seq = 0; }), /大於 seq/);
  const { rt, storage, before } = await emptyTarget();
  const p = panel({ rt, answer: false });
  const o = exported();
  o.settings.maxRiskPct = 50;
  await p.choose(JSON.stringify(o));
  assert.match(p.asked[0], /單筆風險上限 50%.*比目前的 2% 寬鬆/);
  assert.doesNotMatch(p.asked[0], /回撤自動暫停.*寬鬆/);
  p.ui.file.files = [{ name: 'a.json', size: 6 * 1024 * 1024, text: async () => { throw new Error('must not be read'); } }];
  p.ui.file.fire('change');
  await p.ui.idle();
  assert.match(p.message(), /5 MB/);
  assert.deepEqual(copy(storage.data), before);
});

test('import refuses a seq so large that new ids would repeat', () => {
  for (const seq of [1e300, Number.MAX_SAFE_INTEGER]) assert.match(String(problemsOf({ ...exported(), seq })), /seq 過大/);
});
