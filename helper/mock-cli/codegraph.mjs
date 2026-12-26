// Fake `codegraph` CLI for pine-graph tests: init / sync / query / callers / callees over <dir>/script.py.
// FAKE_CG_LOG: append one JSON line per run start and end. FAKE_CG_DELAY_MS: wait. FAKE_CG_FAIL: command that exits 1.
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const [cmd] = argv;
const env = process.env;
const log = (event) => {
  if (!env.FAKE_CG_LOG) return;
  fs.appendFileSync(env.FAKE_CG_LOG, `${JSON.stringify({ event, pid: process.pid, argv, noDaemon: env.CODEGRAPH_NO_DAEMON })}\n`);
};

log('start');
await new Promise((r) => setTimeout(r, Number(env.FAKE_CG_DELAY_MS || 0)));
if (env.FAKE_CG_FAIL === cmd) {
  log('end');
  process.exit(1);
}

// Top-level `def name` and `name = ...` lines of the shadow, and the calls written in them.
function graph(dir) {
  const nodes = [];
  const calls = [];
  let owner = null;
  fs.readFileSync(path.join(dir, 'script.py'), 'utf8')
    .split('\n')
    .forEach((text, i) => {
      const line = i + 1;
      const def = /^def (\w+)\(/.exec(text);
      const variable = /^(\w+) = /.exec(text);
      if (def || variable) {
        owner = { id: `n${line}`, kind: def ? 'function' : 'variable', name: (def ?? variable)[1], startLine: line };
        nodes.push(owner);
      } else if (/^\S/.test(text)) owner = null;
      const body = def ? text.slice(def[0].length) : text;
      for (const m of body.matchAll(/(\w+)\(\)/g)) if (owner) calls.push({ source: owner, name: m[1], line });
    });
  const edges = [];
  for (const c of calls) {
    const target = nodes.find((n) => n.name === c.name);
    if (target) edges.push({ source: c.source, target, line: c.line });
  }
  return { nodes, edges };
}

const out = (value) => process.stdout.write(JSON.stringify(value));

if (cmd === 'init' || cmd === 'sync') {
  fs.mkdirSync(path.join(argv[1], '.codegraph'), { recursive: true });
  fs.writeFileSync(path.join(argv[1], '.codegraph', 'codegraph.db'), 'fake');
} else {
  const dir = argv[argv.indexOf('-p') + 1];
  const name = argv[argv.indexOf('--') + 1];
  const { nodes, edges } = graph(dir);
  if (cmd === 'query') {
    out(nodes.filter((n) => n.name.toLowerCase().includes(name.toLowerCase())).map((node) => ({ node })));
  } else {
    const callers = cmd === 'callers';
    const definitions = nodes
      .filter((n) => n.name === name)
      .map((definition) => {
        const mine = edges.filter((e) => (callers ? e.target : e.source) === definition);
        return {
          definition,
          [cmd]: mine.map((e) => (callers ? e.source : e.target)),
          edges: mine.map((e) => ({ source: e.source.id, target: e.target.id, kind: 'calls', line: e.line })),
        };
      });
    out({ symbol: name, definitions });
  }
}
log('end');
