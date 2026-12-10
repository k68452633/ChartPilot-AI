// Locate a vendor CLI without a shell.
// Order: env CHARTPILOT_<VENDOR>_CLI > <bin>.exe in PATH + known dirs > <bin>.cmd shim -> node_modules entry.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

function isScript(file) {
  return /\.(mjs|cjs|js)$/i.test(file);
}

function viaFile(file, nodePath) {
  if (isScript(file)) return { command: nodePath, prefixArgs: [file], path: file };
  return { command: file, prefixArgs: [], path: file };
}

export function searchDirs(env = process.env, home = os.homedir()) {
  const dirs = [];
  const pathVar = env.PATH ?? env.Path ?? '';
  for (const d of pathVar.split(path.delimiter)) if (d) dirs.push(d.replace(/^"|"$/g, ''));
  dirs.push(path.join(home, '.local', 'bin'));
  if (env.APPDATA) dirs.push(path.join(env.APPDATA, 'npm'));
  if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
  return [...new Set(dirs)];
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function entryFromShim(dir, npmPkg, nodePath) {
  const pkgJson = path.join(dir, 'node_modules', ...npmPkg.split('/'), 'package.json');
  if (!isFile(pkgJson)) return null;
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
  } catch {
    return null;
  }
  let rel = pkg.bin;
  if (rel && typeof rel === 'object') rel = Object.values(rel)[0];
  if (typeof rel !== 'string') return null;
  const entry = path.join(path.dirname(pkgJson), rel);
  if (!isFile(entry)) return null;
  return viaFile(entry, nodePath);
}

// vendor: { name, bin, npmPkg }. Returns { command, prefixArgs, path } or null.
export function resolveCli(vendor, opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const nodePath = opts.nodePath ?? process.execPath;
  const platform = opts.platform ?? process.platform;

  const override = env[`CHARTPILOT_${vendor.name.toUpperCase()}_CLI`];
  if (override) return isFile(override) ? viaFile(override, nodePath) : null;

  const dirs = searchDirs(env, home);
  if (typeof vendor.extraDirs === 'function') for (const d of vendor.extraDirs(env, home)) if (!dirs.includes(d)) dirs.push(d); // agy: %LOCALAPPDATA%\agy\bin
  if (platform === 'win32') {
    for (const d of dirs) {
      const exe = path.join(d, `${vendor.bin}.exe`);
      if (isFile(exe)) return viaFile(exe, nodePath);
    }
    for (const d of dirs) {
      if (!isFile(path.join(d, `${vendor.bin}.cmd`))) continue;
      const r = entryFromShim(d, vendor.npmPkg, nodePath);
      if (r) return r;
    }
  } else {
    for (const d of dirs) {
      const f = path.join(d, vendor.bin);
      if (isFile(f)) return viaFile(f, nodePath);
    }
  }
  return null;
}

// Locate npm without a shell. Windows: run npm-cli.js with node (spawning npm.cmd needs a shell).
// Returns { command, prefixArgs, path } or null.
export function resolveNpm(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const nodePath = opts.nodePath ?? process.execPath;
  const platform = opts.platform ?? process.platform;
  const dirs = searchDirs(env, home);
  if (platform === 'win32') {
    const nodeDir = path.dirname(nodePath);
    if (!dirs.includes(nodeDir)) dirs.push(nodeDir);
    for (const d of dirs) {
      if (!isFile(path.join(d, 'npm.cmd'))) continue;
      const cliJs = path.join(d, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      if (isFile(cliJs)) return { command: nodePath, prefixArgs: [cliJs], path: cliJs };
    }
    return null;
  }
  for (const d of dirs) {
    const f = path.join(d, 'npm');
    if (isFile(f)) return { command: f, prefixArgs: [], path: f };
  }
  return null;
}

// Runs `<cli> --version` (no shell). Resolves to a trimmed first line, or '' on failure.
export function getVersion(cli, env, timeoutMs = 15000) {
  return new Promise((resolve) => {
    try {
      execFile(
        cli.command,
        [...cli.prefixArgs, '--version'],
        { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024, shell: false },
        (err, stdout) => {
          if (err) return resolve('');
          resolve(String(stdout).split(/\r?\n/).find((l) => l.trim())?.trim() ?? '');
        },
      );
    } catch {
      resolve('');
    }
  });
}
