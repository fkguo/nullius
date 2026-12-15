import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

const concept = '10.5281/zenodo.23436002';
const repo = 'https://github.com/fkguo/nullius';
const version = '1.3.0';
const tag = 'v' + version;
const url = repo + '/releases/tag/' + tag;
const approved = { RELEASE_VERSION: version, RELEASE_TAG: tag };
const readmes = ['README.md', 'docs/README_zh.md'];
const citation = `version: ${version}
url: ${url}
doi: ${concept}
identifiers:
  - type: doi
    value: ${concept}
    description: Concept DOI for all versions of Nullius
`;
const text = `[concept DOI](https://doi.org/${concept}) CITATION.cff [Nullius ${version}](${url})
@software{nullius,
  version = {${version}},
  doi = {${concept}},
  url = {${url}}
}`;
const archive = {
  id: 12345678, status: 'published', submitted: true, conceptdoi: concept, conceptrecid: '23436002',
  files: [{ key: 'fkguo/nullius-v1.3.0.zip', size: 512 }],
  doi: '10.5281/zenodo.12345678',
  metadata: {
    version: tag, doi: '10.5281/zenodo.12345678', resource_type: { type: 'software' },
    related_identifiers: [{ relation: 'isSupplementTo', identifier: repo + '/tree/' + tag }],
  },
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'citation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = name => join(root, name);
  for (const dir of ['scripts', 'docs', 'packages/example/src', 'node_modules']) mkdirSync(file(dir), { recursive: true });
  symlinkSync(dirname(createRequire(import.meta.url).resolve('js-yaml/package.json')), file('node_modules/js-yaml'), 'junction');
  copyFileSync(new URL('../check-version-consistency.mjs', import.meta.url), file('scripts/check.mjs'));
  const write = (name, value) => writeFileSync(file(name), value);
  const check = (args = [], env = {}) => spawnSync(process.execPath, ['scripts/check.mjs', ...args], { cwd: root, env, encoding: 'utf8' });
  const populate = (v = version, doi = concept) => {
    for (const name of ['package.json', 'packages/example/package.json']) write(name, JSON.stringify({ version: v }));
    write('packages/example/src/index.ts', "export const VERSION = '" + v + "';");
    const update = value => value.replaceAll(version, v).replaceAll(concept, doi);
    write('CITATION.cff', update(citation));
    for (const name of readmes) write(name, update(text));
    write('record.json', JSON.stringify(archive));
  };
  populate();
  return { write, check, populate };
}

function rejects(result, reason) {
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, reason);
}

test('the same concept DOI works across releases while version and tag approval remain independent', t => {
  const { check, populate } = fixture(t);
  assert.match(check().stdout, /local consistency only/);
  for (const v of ['0.7.1', '1.3.0', '1.3.1']) {
    populate(v);
    const result = check(['--tag'], { RELEASE_VERSION: v, RELEASE_TAG: 'v' + v });
    assert.equal(result.status, 0, result.stderr);
  }
  populate();
  for (const env of [{}, { ...approved, RELEASE_VERSION: '1.2.9' }, { ...approved, RELEASE_TAG: 'v1.2.9' },
    { ...approved, RELEASE_DOI: archive.doi }]) {
    rejects(check(['--tag'], env), /approved RELEASE_VERSION/);
    rejects(check(['--release', 'record.json'], env), /approved RELEASE_VERSION/);
  }
  populate(version, archive.doi);
  rejects(check(), /concept DOI/);
});

test('CFF, workspace versions, README links and BibTeX fields cannot drift independently', t => {
  const { write, check, populate } = fixture(t);
  for (const [file, bad, message] of [
    ['packages/example/package.json', '{"version":"1.2.9"}', /lockstep/],
    ['packages/example/src/index.ts', "export const VERSION = '1.2.9';", /VERSION=/],
    ['CITATION.cff', citation.replace(version, '1.2.9'), /current version/],
    ['CITATION.cff', citation.replace(url, url + '-rc'), /release URL/],
    ['CITATION.cff', citation.replace(concept, archive.doi), /concept DOI/],
    ['CITATION.cff', citation.replace('value: ' + concept, 'value: ' + archive.doi), /concept DOI/],
    ['CITATION.cff', citation.replace('Concept DOI', 'Version DOI'), /concept DOI/],
    ['CITATION.cff', citation + 'preferred-citation: {type: software, doi: "10.1234/other"}\n', /concept DOI/],
    ['CITATION.cff', citation + '  - {type: doi, value: "10.1234/other"}\n', /concept DOI/],
  ]) {
    write(file, bad);
    rejects(check(), message);
    populate();
  }
  for (const name of readmes) {
    for (const [bad, message] of [
      [text.replace(concept, archive.doi), /must link/],
      ['[other](https://doi.org/' + archive.doi + ') ' + text, /must link/],
      [text.replace(version, '1.2.9'), /must link/],
      [text.replace(url, url + '-rc'), /must link/],
      [text.replace('version = {' + version, 'version = {1.2.9'), /BibTeX version/],
      [text.replace('doi = {' + concept, 'doi = {' + archive.doi), /BibTeX doi/],
      [text.replace(concept + '},', concept + '}'), /BibTeX doi/],
      [text.replace('url = {', 'doi = {10.1234/other},\n  url = {'), /BibTeX doi/],
      [text.replace('url = {' + url, 'url = {' + url + '-rc'), /BibTeX url/],
    ]) {
      write(name, bad);
      rejects(check(), message);
    }
    populate();
  }
});

test('archive verification needs a published Zenodo record for this repository, version and concept', t => {
  const { write, check } = fixture(t);
  const verify = () => check(['--release', 'record.json'], approved);
  const valid = verify();
  assert.equal(valid.status, 0, valid.stderr);
  assert.ok(valid.stdout.includes(archive.doi));
  rejects(check(['--release'], approved), /usage/);
  rejects(check(['--release', 'missing.json'], approved), /cannot read/);
  write('record.json', '{bad');
  rejects(verify(), /cannot read/);
  for (const patch of [
    { submitted: false }, { status: 'draft' }, { conceptdoi: archive.doi },
    { metadata: { version: 'v1.2.9' } }, { metadata: { resource_type: { type: 'dataset' } } },
    { metadata: { related_identifiers: [] } },
    { metadata: { related_identifiers: [{ relation: 'isSupplementTo', identifier: repo + '-fork/tree/' + tag }] } },
    { id: 23436002, doi: concept, metadata: { doi: concept } },
    { id: 9999 }, { id: [archive.id] }, { conceptrecid: '9999' }, { metadata: { doi: concept } },
    { files: [] }, { files: [{ key: 'fkguo/nullius-v1.2.9.zip', size: 512 }] },
    { files: [{ ...archive.files[0], size: 0 }] },
  ]) {
    write('record.json', JSON.stringify({ ...archive, ...patch, metadata: { ...archive.metadata, ...patch.metadata } }));
    rejects(verify(), /Zenodo (record|version DOI)/);
  }
});
