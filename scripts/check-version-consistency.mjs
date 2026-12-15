#!/usr/bin/env node
// Version-consistency anti-drift.
//
// The repo ships as a single unit (the `nullius` front door + its workspace
// packages) and is pre-1.0, so all workspace package versions move in LOCKSTEP. This
// check fails CI if they drift — the historical failure was an ad-hoc spread of
// 0.0.1 / 0.1.0 / 0.3.0 with the front-door orchestrator stuck at 0.0.1, looking
// "earlier" than the libraries it owns. Authoritative version = every package.json's
// top-level `version` (must all be equal) + the exported `VERSION` constants (must match).
//
// Scope note: MCP server/client identity `version` strings are unified by hand at release
// time but are not locked here — package.json is the authoritative version surface.

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import yaml from 'js-yaml';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function fail(msg) {
  console.error(`[version-consistency] FAIL: ${msg}`);
  process.exit(1);
}

// 1. Collect every workspace package.json version (+ the root).
const pkgFiles = [join(repoRoot, 'package.json')];
const pkgsDir = join(repoRoot, 'packages');
for (const name of readdirSync(pkgsDir)) {
  const p = join(pkgsDir, name, 'package.json');
  if (existsSync(p)) pkgFiles.push(p);
}

const versions = new Map(); // version -> [files]
for (const f of pkgFiles) {
  const v = JSON.parse(readFileSync(f, 'utf8')).version;
  if (typeof v !== 'string') fail(`${f} has no string "version"`);
  if (!versions.has(v)) versions.set(v, []);
  versions.get(v).push(f.replace(`${repoRoot}/`, ''));
}

if (versions.size !== 1) {
  const lines = [...versions.entries()].map(([v, fs]) => `  ${v}: ${fs.join(', ')}`).join('\n');
  fail(`package.json versions are not in lockstep:\n${lines}`);
}
const canonical = [...versions.keys()][0];

// 2. Every exported `VERSION` constant in packages/*/src/index.ts must match.
const constRe = /export const VERSION\s*=\s*['"]([^'"]+)['"]/;
for (const name of readdirSync(pkgsDir)) {
  const idx = join(pkgsDir, name, 'src', 'index.ts');
  if (!existsSync(idx)) continue;
  const m = readFileSync(idx, 'utf8').match(constRe);
  if (m && m[1] !== canonical) {
    fail(`packages/${name}/src/index.ts VERSION='${m[1]}' != package version '${canonical}'`);
  }
}

// The concept identifies Nullius across releases. Pin it independently so
// even a coordinated change in every citation cannot substitute a version DOI.
const conceptId = '23436002';
const conceptDoi = '10.5281/zenodo.' + conceptId;
const repository = 'https://github.com/fkguo/nullius';
const tag = `v${canonical}`;
const tagUrl = `${repository}/releases/tag/${tag}`;
const args = process.argv.slice(2);
const [mode, recordPath] = args;
if (args.length && !(mode === '--tag' && args.length === 1) &&
    !(mode === '--release' && args.length === 2 && recordPath && !recordPath.startsWith('-'))) {
  fail('usage: check-version-consistency.mjs [--tag | --release <zenodo-record.json>]');
}

const metadata = yaml.load(readFileSync(join(repoRoot, 'CITATION.cff'), 'utf8'));
if (metadata?.version !== canonical || metadata.url !== tagUrl) {
  fail('CITATION.cff must give the current version and its exact GitHub release URL');
}
const dois = Array.isArray(metadata.identifiers) ? metadata.identifiers.filter(item => item?.type === 'doi') : [];
if ('preferred-citation' in metadata || metadata.doi !== conceptDoi ||
    dois.length !== 1 || dois[0].value !== conceptDoi ||
    !/^Concept DOI\b/iu.test(dois[0].description ?? '')) {
  fail('CITATION.cff must identify the Nullius concept DOI for all versions');
}

for (const file of ['README.md', 'docs/README_zh.md']) {
  const text = readFileSync(join(repoRoot, file), 'utf8');
  const citation = text.split('\n').find(line => line.includes('CITATION.cff'));
  const doiLinks = citation?.match(/https:\/\/doi\.org\/[^)\s]+/gu) ?? [];
  if (!citation?.includes(`[Nullius ${canonical}](${tagUrl})`) ||
      doiLinks.length !== 1 || doiLinks[0] !== 'https://doi.org/' + conceptDoi) {
    fail(file + ' must link the concept DOI and the exact GitHub release');
  }
  const entries = [...text.matchAll(/@software\{nullius,([\s\S]*?)^\}/gmu)];
  if (entries.length !== 1) fail(file + ' must have one Nullius BibTeX entry');
  const body = entries[0][1].trimEnd();
  const fields = [...body.matchAll(/^\s*(version|doi|url)\s*=\s*(.*)$/gimu)];
  for (const [key, expected] of Object.entries({ version: canonical, doi: conceptDoi, url: tagUrl })) {
    const matches = fields.filter(m => m[1].toLowerCase() === key);
    const value = matches[0]?.[2].trim();
    const last = matches[0] && matches[0].index + matches[0][0].length === body.length;
    if (matches.length !== 1 || (value !== `{${expected}},` && !(last && value === `{${expected}}`))) {
      fail(file + ' BibTeX ' + key + ' differs from CITATION.cff');
    }
  }
}

if (mode) {
  const { RELEASE_VERSION, RELEASE_TAG, RELEASE_DOI } = process.env;
  if (RELEASE_VERSION !== canonical || RELEASE_TAG !== tag || RELEASE_DOI) {
    fail('supply the approved RELEASE_VERSION and RELEASE_TAG only, without RELEASE_DOI');
  }
}
if (mode === '--release') {
  // Check an independently downloaded Zenodo API record. A correct citation
  // alone cannot establish that this tag has been archived.
  let record;
  try {
    record = JSON.parse(readFileSync(recordPath, 'utf8'));
  } catch {
    fail('cannot read Zenodo record JSON');
  }
  const meta = record?.metadata;
  if (record?.status !== 'published' || record.submitted !== true ||
      record.conceptdoi !== conceptDoi || record.conceptrecid !== conceptId || meta?.version !== tag ||
      meta.resource_type?.type !== 'software' ||
      !Array.isArray(meta.related_identifiers) ||
      !meta.related_identifiers.some(item => item?.relation === 'isSupplementTo' &&
        item.identifier === repository + '/tree/' + tag)) {
    fail('Zenodo record does not identify the published Nullius release');
  }
  if (!Number.isSafeInteger(record.id) || record.id <= 0 || record.doi !== '10.5281/zenodo.' + record.id ||
      record.doi === conceptDoi || meta.doi !== record.doi) {
    fail('Zenodo version DOI must identify the specific record and differ from the concept DOI');
  }
  const zip = `fkguo/nullius-${tag}.zip`;
  if (!Array.isArray(record.files) || !record.files.some(file =>
    file?.key === zip && Number.isSafeInteger(file.size) && file.size > 0)) {
    fail('Zenodo record must include a nonempty ' + zip);
  }
  console.log('[version-consistency] Zenodo record for ' + tag + ' has version DOI ' + record.doi);
}
console.log('[version-consistency] ok — ' + pkgFiles.length + ' package manifests, VERSION constants and citations at ' + canonical + ', concept DOI ' + conceptDoi);
if (!mode) console.log('[version-consistency] local consistency only, release approval not checked');
