import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

test('a consistent development tree still needs independent release metadata', t => {
  const root = mkdtempSync(join(tmpdir(), 'citation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = name => join(root, name);
  for (const dir of ['scripts', 'docs', 'packages/example', 'node_modules']) mkdirSync(file(dir), { recursive: true });
  symlinkSync(dirname(createRequire(import.meta.url).resolve('js-yaml/package.json')), file('node_modules/js-yaml'), 'junction');
  copyFileSync(new URL('../check-version-consistency.mjs', import.meta.url), file('scripts/check.mjs'));
  const version = '1.3.0';
  const doi = '10.1234/example.123';
  const pkg = JSON.stringify({ name: 'example', version });
  const citation = `version: ${version}
doi: ${doi}
identifiers:
  - type: doi
    value: ${doi}
    description: "Example ${version} (this version)"
  - type: doi
    value: 10.1234/example
    description: Concept DOI
`;
  const text = `CITATION.cff ${version} [doi](https://doi.org/${doi})\n@software{nullius,\n version = {${version}},\n doi = {${doi}}\n}`;
  const write = (name, value) => writeFileSync(file(name), value);
  write('package.json', pkg);
  write('packages/example/package.json', pkg);
  write('CITATION.cff', citation);
  write('README.md', text);
  write('docs/README_zh.md', text);
  const check = (args, env = {}) => spawnSync(process.execPath, ['scripts/check.mjs', ...args], { cwd: root, env, encoding: 'utf8' });
  const approved = { RELEASE_VERSION: version, RELEASE_DOI: doi };
  const release = (env = approved) => check(['--release'], env);
  assert.equal(check([]).status, 0);
  assert.match(check([]).stdout, /local consistency only/);
  assert.match(release({}).stderr, /pending approval/);
  assert.equal(release().status, 0);
  for (const mismatch of [{ RELEASE_VERSION: '1.2.9' }, { RELEASE_DOI: '10.1234/example' }]) {
    assert.equal(release({ ...approved, ...mismatch }).status, 1);
  }
  for (const [name, valid, bad] of [
    ['CITATION.cff', citation, citation.replaceAll(version, '1.2.9')],
    ['CITATION.cff', citation, citation.replace(doi, '10.1234/example')],
    ['README.md', text, text.replace(doi, '10.1234/previous')],
    ['README.md', text, text.replace('doi = {' + doi, 'doi = {10.1234/previous')],
    ['docs/README_zh.md', text, text.replace(version, '1.2.9')],
    ['packages/example/package.json', pkg, pkg.replace(version, '1.2.9')],
  ]) {
    write(name, bad);
    assert.equal(release().status, 1, name);
    write(name, valid);
  }
  assert.equal(release().status, 0);
});

test('the GitHub tag precedes DOI assignment and must have its own citation', t => {
  const root = mkdtempSync(join(tmpdir(), 'tag-citation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'docs', 'packages', 'node_modules']) mkdirSync(join(root, dir));
  symlinkSync(dirname(createRequire(import.meta.url).resolve('js-yaml/package.json')), join(root, 'node_modules/js-yaml'), 'junction');
  copyFileSync(new URL('../check-version-consistency.mjs', import.meta.url), join(root, 'scripts/check.mjs'));
  const write = (name, value) => writeFileSync(join(root, name), value);
  const url = 'https://github.com/fkguo/nullius/releases/tag/v1.3.0';
  const citation = 'version: 1.3.0\nurl: ' + url + '\n';
  const text = 'CITATION.cff [1.3.0](' + url + ')\n@software{nullius,\n version = {1.3.0},\n url = {' + url + '}\n}';
  write('package.json', '{"version":"1.3.0"}');
  write('CITATION.cff', citation);
  for (const file of ['README.md', 'docs/README_zh.md']) write(file, text);
  const approved = { RELEASE_VERSION: '1.3.0', RELEASE_TAG: 'v1.3.0' };
  const check = (args, env = approved) => spawnSync(process.execPath, ['scripts/check.mjs', ...args], { cwd: root, env }).status;
  assert.equal(check([]), 0);
  assert.equal(check(['--tag']), 0);
  assert.equal(check(['--release'], { ...approved, RELEASE_DOI: '10.1234/other' }), 1);
  for (const env of [{}, { ...approved, RELEASE_TAG: 'v1.2.9' }, { ...approved, RELEASE_VERSION: '1.2.9' },
    { ...approved, RELEASE_DOI: '10.1234/other' }]) assert.equal(check(['--tag'], env), 1);
  for (const [file, valid, wrong] of [
    ['CITATION.cff', citation, citation.replace('v1.3.0', 'v1.2.9')],
    ['CITATION.cff', citation, citation + 'identifiers: [{type: doi, value: "10.1234/other"}]'],
    ['README.md', text, text.replace(url, url + '-rc')],
    ['docs/README_zh.md', text, text.replace('url = {', 'doi = {10.1234/other},\n url = {')],
  ]) {
    write(file, wrong);
    assert.equal(check(['--tag']), 1, file);
    write(file, valid);
  }
});
