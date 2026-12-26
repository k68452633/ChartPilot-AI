/**
 * Pine auto-tune, fallback path (T9): read and rewrite the default values of input.int / input.float / input.bool calls
 * in a Pine script. Pure text work, node-testable.
 *
 * Only the characters of the defval literal itself are replaced; everything else (comments, spacing, line endings, other
 * calls, strings that merely look like calls) stays byte-identical. A call whose defval is not a plain literal
 * (variable, expression) is listed with literal:false and is never rewritten.
 */

const FNS = ['int', 'float', 'bool'];
const IDENT = /[A-Za-z0-9_.]/;
const LITERAL = /^(?:[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|true|false)(?![\w.])/;
const TRAILER = /^(?:\s|\/\/[^\n]*\n?)*$/;

/** Index just after a string literal that starts at i (src[i] is the quote). Unterminated -> end of line. */
function skipString(src, i) {
  const q = src[i];
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === '\\') j += 2;
    else if (c === q) return j + 1;
    else if (c === '\n') return j;
    else j++;
  }
  return src.length;
}

function skipLineComment(src, i) {
  const j = src.indexOf('\n', i);
  return j < 0 ? src.length : j;
}

/** Split the argument list that starts right after '('. Returns { args:[{start,end}], close } or null if unbalanced. */
function splitArgs(src, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  let i = open + 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'") {
      i = skipString(src, i);
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      i = skipLineComment(src, i);
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) {
        if (c !== ')') return null;
        args.push({ start, end: i });
        return { args, close: i };
      }
      depth--;
    } else if (c === ',' && depth === 0) {
      args.push({ start, end: i });
      start = i + 1;
    }
    i++;
  }
  return null;
}

function stringValue(text) {
  const t = text.trim();
  const m = /^(["'])((?:\\.|(?!\1).)*)\1$/s.exec(t);
  return m ? m[2] : null;
}

function parseLiteral(fn, text) {
  if (text === 'true') return true;
  if (text === 'false') return false;
  const v = Number(text);
  return Number.isFinite(v) ? v : null;
}

/**
 * List every input.int / input.float / input.bool call.
 * -> [{ fn, varName|null, title|null, defval|null, literal, line, defvalStart, defvalEnd }]
 */
export function listInputs(source) {
  const src = String(source ?? '');
  const out = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'") {
      i = skipString(src, i);
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      i = skipLineComment(src, i);
      continue;
    }
    if (c === 'i' && src.startsWith('input.', i) && (i === 0 || !IDENT.test(src[i - 1]))) {
      const m = /^input\.(int|float|bool)\s*\(/.exec(src.slice(i, i + 24));
      if (m && FNS.includes(m[1])) {
        const open = i + m[0].length - 1;
        const sp = splitArgs(src, open);
        if (sp) {
          out.push(describeCall(src, i, m[1], sp));
          i = open + 1; // nested calls inside the arguments are scanned too
          continue;
        }
      }
    }
    i++;
  }
  return out;
}

function describeCall(src, callStart, fn, sp) {
  const lineStart = src.lastIndexOf('\n', callStart - 1) + 1;
  const before = src.slice(lineStart, callStart);
  const vm = /([A-Za-z_]\w*)\s*=\s*$/.exec(before);
  const rec = {
    fn,
    varName: vm ? vm[1] : null,
    title: null,
    defval: null,
    literal: false,
    line: src.slice(0, callStart).split('\n').length,
    defvalStart: -1,
    defvalEnd: -1,
  };
  sp.args.forEach((a, idx) => {
    const raw = src.slice(a.start, a.end);
    const nm = /^(\s*)([A-Za-z_]\w*)\s*=(?!=)\s*/.exec(raw);
    const name = nm ? nm[2] : null;
    const bodyOff = nm ? nm[0].length : (/^\s*/.exec(raw)[0].length);
    const body = raw.slice(bodyOff);
    if (name === 'title' || (!name && idx === 1)) {
      const s = stringValue(body.replace(/\/\/[^\n]*$/gm, ''));
      if (s !== null) rec.title = s;
    }
    if (name === 'defval' || (!name && idx === 0)) {
      const lm = LITERAL.exec(body);
      if (lm && TRAILER.test(body.slice(lm[0].length))) {
        const v = parseLiteral(fn, lm[0]);
        if (v !== null && (fn === 'bool') === (typeof v === 'boolean')) {
          rec.defval = v;
          rec.literal = true;
          rec.defvalStart = a.start + bodyOff;
          rec.defvalEnd = a.start + bodyOff + lm[0].length;
        }
      }
    }
  });
  return rec;
}

function formatValue(fn, v) {
  if (fn === 'bool') return v ? 'true' : 'false';
  let s = String(v);
  if (/e/i.test(s)) s = Number(v).toFixed(12).replace(/0+$/, '').replace(/\.$/, '');
  if (fn === 'float' && !/[.]/.test(s)) s += '.0';
  return s;
}

function validFor(fn, v) {
  if (fn === 'bool') return typeof v === 'boolean';
  if (typeof v !== 'number' || !Number.isFinite(v)) return false;
  return fn === 'int' ? Number.isInteger(v) : true;
}

/**
 * Rewrite defaults. changes = { <variable name or title>: value }.
 * Variable name has priority over title. Returns { code, applied:[{key,fn,from,to,line}], skipped:[{key,reason}] }.
 * Reasons: not_found, ambiguous, not_literal, bad_value.
 */
export function setDefaults(source, changes) {
  const src = String(source ?? '');
  const inputs = listInputs(src);
  const applied = [];
  const skipped = [];
  const edits = [];
  for (const key of Object.keys(changes || {})) {
    let hits = inputs.filter((r) => r.varName === key);
    if (!hits.length) hits = inputs.filter((r) => r.title === key);
    if (!hits.length) {
      skipped.push({ key, reason: 'not_found' });
      continue;
    }
    if (hits.length > 1) {
      skipped.push({ key, reason: 'ambiguous' });
      continue;
    }
    const r = hits[0];
    if (!r.literal) {
      skipped.push({ key, reason: 'not_literal' });
      continue;
    }
    const v = changes[key];
    if (!validFor(r.fn, v)) {
      skipped.push({ key, reason: 'bad_value' });
      continue;
    }
    if (edits.some((e) => e.start === r.defvalStart)) {
      skipped.push({ key, reason: 'ambiguous' });
      continue;
    }
    edits.push({ start: r.defvalStart, end: r.defvalEnd, text: formatValue(r.fn, v) });
    applied.push({ key, fn: r.fn, from: r.defval, to: v, line: r.line });
  }
  edits.sort((a, b) => b.start - a.start);
  let code = src;
  for (const e of edits) code = code.slice(0, e.start) + e.text + code.slice(e.end);
  return { code, applied, skipped };
}
