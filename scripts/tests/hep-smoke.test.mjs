import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const make = spawnSync('which', ['make'], { encoding: 'utf8' }).stdout.trim();

function makeSmoke(cwd, extraEnv = {}) {
  const result = spawnSync(make, ['-f', resolve('Makefile'), 'smoke'], {
    cwd, encoding: 'utf8', timeout: 30000, env: { ...process.env, ...extraEnv },
  });
  assert.ifError(result.error);
  return result;
}

test('smoke propagates node failures instead of printing a successful failure', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'smoke-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'packages/hep-mcp'), { recursive: true });
  const missing = makeSmoke(cwd, { PATH: cwd });
  assert.match(missing.stdout, /Smoke test/);
  assert.match(missing.stderr, /node/);
  assert.notEqual(missing.status, 0);
  writeFileSync(join(cwd, 'node'), '#!/bin/sh\necho injected >&2\nexit 37\n', { mode: 0o755 });
  const result = makeSmoke(cwd, { PATH: cwd + ':' + process.env.PATH });
  assert.match(result.stderr, /injected/);
  assert.notEqual(result.status, 0);
});

test('smoke checks the server even when the local inventory imports', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'smoke-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const base = join(cwd, 'packages/hep-mcp');
  mkdirSync(join(base, 'scripts'), { recursive: true });
  mkdirSync(join(base, 'dist/tools'), { recursive: true });
  symlinkSync(resolve('packages/hep-mcp/node_modules'), join(base, 'node_modules'));
  copyFileSync('packages/hep-mcp/scripts/smoke.mjs', join(base, 'scripts/smoke.mjs'));
  const noInventory = makeSmoke(cwd);
  assert.match(noInventory.stderr, /ERR_MODULE_NOT_FOUND/);
  assert.match(noInventory.stderr, /dist\/tools\/index\.js/);
  assert.notEqual(noInventory.status, 0);
  writeFileSync(join(base, 'package.json'), '{"type":"module"}');
  writeFileSync(join(base, 'dist/tools/index.js'), 'export function getTools(){return [{name:"example"}]}');
  writeFileSync(join(base, 'dist/index.js'), 'console.error("no handshake");process.exit(1)');
  const result = makeSmoke(cwd);
  assert.match(result.stderr, /no handshake/);
  assert.notEqual(result.status, 0);
});
