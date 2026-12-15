import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { classify, plan } from '../ci-scope.mjs';

const script = fileURLToPath(new URL('../ci-scope.mjs', import.meta.url));
const workflow = yaml.load(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'));

test('unknown, shared, release and build inputs require the complete workflow', () => {
  for (const path of ['unknown', 'pnpm-lock.yaml', 'package.json', 'Makefile', '.github/workflows/ci.yml',
    'scripts/ci-scope.mjs', 'meta/schemas/report.json', 'packages/idea-engine/contracts/schemas/example.json',
    'packages/rep-sdk/package.json', 'packages/rep-sdk/vitest.config.ts', 'packages/missing/src/entry.ts',
    'packages/shared/src/index.ts', 'packages/project-contracts/src/project_contracts/specs/plan.schema.json',
    'packages/project-contracts/src/project_contracts/api.py', 'packages/skills-market/runtime-servers.json',
    'skills/deleted/SKILL.md', 'skills/invalid selector/SKILL.md']) {
    assert.equal(classify([path]).kind, 'full', path);
  }
  assert.equal(classify([]).kind, 'full');
  for (const base of [undefined, '', '0'.repeat(40), 'f'.repeat(40), '--all']) {
    assert.equal(plan(base).kind, 'full');
  }
});

test('single components select their suites, unrelated components do not shadow each other', () => {
  const skill = 'skills/julia-debug/tests/test_debug.py';
  const pkg = 'packages/idea-engine/src/index.ts';
  assert.deepEqual(classify([skill, 'skills/julia-debug/SKILL.md']), { kind: 'skill', target: 'julia-debug' });
  assert.deepEqual(classify([pkg, 'packages/idea-engine/tests/contract-catalog.test.ts']),
    { kind: 'package', target: 'idea-engine' });
  assert.equal(classify(['packages/project-contracts/tests/test_api.py']).kind, 'contracts');
  assert.equal(classify(['packages/skills-market/scripts/validate_market.py']).kind, 'market');
  assert.equal(classify(['packages/pdg-mcp/README_zh.md', 'docs/QUICKSTART.md']).kind, 'docs');
  assert.equal(classify(['CITATION.cff', 'scripts/tests/check-version-consistency.test.mjs']).kind, 'citation');
  for (const paths of [[skill, pkg], [skill, 'skills/julia-runtime/SKILL.md'], [pkg, 'README.md'],
    [pkg, 'packages/project-mcp/src/x.ts'], ['CITATION.cff', 'scripts/unknown.mjs']]) {
    assert.equal(classify(paths).kind, 'full');
  }
});

test('cumulative git diff preserves cancelled pushes, renames, both README sections and other guide edits', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-diff-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (name, text) => {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), text);
  };
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const commit = () => {
    git('add', '-A');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgSign=false',
      '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const run = base => {
    const output = join(cwd, '.git', 'outputs');
    writeFileSync(output, '');
    execFileSync(process.execPath, [script, base], { cwd, env: { ...process.env, GITHUB_OUTPUT: output } });
    return Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map(line => line.split('=')));
  };
  git('init', '-q');
  write('skills/julia-debug/SKILL.md', 'before');
  function citations(id) {
    write('CITATION.cff', id);
    write('README.md', '# Home\n## Citation\n' + id + '\n## License\nMIT');
    write('docs/README_zh.md', '# 首页\n## 引用\n' + id + '\n## License\nMIT');
    write('docs/TESTING_GUIDE.md', 'contracts\n\nscripts/check-version-consistency.mjs ' + id);
    write('meta/ECOSYSTEM_DEV_CONTRACT.md', '### REL-01: release\n' + id + '\n### REL-02: build');
    write('CHANGELOG.md', id + '\n## [Unreleased]\n');
  }
  citations('old');
  const start = commit();
  citations('new');
  const doi = commit();
  assert.deepEqual(run(start), { kind: 'citation', target: '', nodes: '[22]', skills: '' });
  write('docs/TESTING_GUIDE.md', 'unrelated edit\n\nscripts/check-version-consistency.mjs new');
  commit();
  assert.equal(run(start).kind, 'docs');
  citations('new');
  write('README.md', 'new intro\n## Citation\nnew\n## License\nMIT');
  const docs = commit();
  assert.equal(run(start).kind, 'docs');
  write('packages/example/package.json', '{"name":"@nullius/example","scripts":{"test":"vitest run"}}');
  const baseline = commit();
  write('packages/example/src/a.ts', 'export {};');
  const cancelled = commit();
  assert.deepEqual(run(baseline), { kind: 'package', target: 'example', nodes: '[20,22]', skills: '' });
  write('docs/update.md', 'notes');
  commit();
  assert.equal(run(cancelled).kind, 'docs');
  assert.equal(run(baseline).kind, 'full');
  renameSync(join(cwd, 'packages/example/src/a.ts'), join(cwd, 'docs/moved.md'));
  commit();
  assert.equal(run(cancelled).kind, 'full');
  assert.equal(run(docs).kind, 'full');
  assert.equal(run(doi).kind, 'full');
  write('skills/julia-debug/SKILL.md', 'after');
  commit();
  assert.equal(run(cancelled).skills, 'julia-debug');
  assert.equal(run('').skills, 'julia-debug');
});

test('workflow binds cumulative baselines, full release checks, and scoped downstream testing', () => {
  const { on, concurrency, jobs } = workflow;
  assert.deepEqual(on.release.types, ['published']);
  assert.ok('workflow_dispatch' in on);
  assert.equal(concurrency['cancel-in-progress'], true);
  assert.match(concurrency.group, /github\.ref.*github\.run_id/);
  const scope = jobs.scope.steps;
  assert.match(scope.find(s => s.id === 'baseline').run, /event=push&status=success/);
  assert.match(scope.find(s => s.id === 'plan').env.BASE, /pull_request\.base\.sha.*baseline\.outputs\.sha/);
  const citation = scope.find(s => s.run?.includes('check-version-consistency.mjs'));
  assert.match(citation.if, /'citation'/);
  assert.doesNotMatch(citation.run, /make test|pnpm -r/);
  for (const guard of ['portable-paths', 'shell-boundary']) {
    assert.ok(scope.some(s => !s.if && s.run?.includes('node scripts/check-' + guard + '-anti-drift.mjs')));
  }
  for (const name of ['build-and-test', 'python-contracts-test', 'skills-market-checks']) {
    assert.equal(jobs[name].needs, 'scope');
    assert.ok(jobs[name].if);
  }
  const steps = jobs['build-and-test'].steps;
  assert.ok(steps.some(s => s.if?.includes("'full'") && s.run === 'make test-workspace'));
  assert.ok(steps.some(s => s.if?.includes("'package'") && s.run?.includes('...@nullius/$TARGET')));
  assert.ok(steps.some(s => s.if?.includes("'skill'") && s.run?.includes('test-ci-skill.sh "$TARGET"')));
});
