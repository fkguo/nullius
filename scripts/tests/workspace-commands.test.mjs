import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const packages = fileURLToPath(new URL('../../packages/', import.meta.url));

test('workspace checks run compilers and test suites, with one explicit reservation', () => {
  for (const name of readdirSync(packages)) {
    const file = packages + name + '/package.json';
    if (!existsSync(file)) continue;
    const { scripts } = JSON.parse(readFileSync(file, 'utf8'));
    assert.match(scripts.lint, /^tsc --noEmit(?: -p tsconfig.json && tsc --noEmit -p tsconfig.test.json)?$/, name);
    if (name === 'agent-arxiv') {
      assert.equal(scripts.test, undefined, name);
      assert.equal(existsSync(packages + name + '/tests'), false, 'enable the suite if adding tests');
    } else {
      assert.equal(scripts.test, 'vitest run', name);
    }
  }
  assert.ok(existsSync(packages + 'hep-mcp/tests/contracts/crossComponentToolSubset.test.ts'));
});

for (const name of ['hep-mcp', 'project-mcp']) {
  test(name + ' resolves the local workspace CLI after build', () => {
    const cmd = packages + name + '/node_modules/.bin/nullius';
    const expected = execFileSync(process.execPath, [packages + 'orchestrator/dist/cli.js', '--help']);
    assert.ok(expected.length);
    assert.deepEqual(execFileSync(cmd, ['--help']), expected);
    assert.equal(execFileSync(cmd, ['--launcher-protocol'], { encoding: 'utf8' }).trim(),
      'nullius-launcher-protocol 2');
  });
}
