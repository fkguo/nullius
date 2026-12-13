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

// The archive's concept DOI can stay constant across releases. A version
// DOI must be independently supplied for a release, never inferred from a tag.
const args = process.argv.slice(2);
if (args.length > 1 || (args.length && !['--tag', '--release'].includes(args[0]))) {
  fail('usage: check-version-consistency.mjs [--tag | --release]');
}
const metadata = yaml.load(readFileSync(join(repoRoot, 'CITATION.cff'), 'utf8'));
if (metadata?.version !== canonical) fail(`CITATION.cff version must match ${canonical}`);
const doi = metadata.doi;
const tagUrl = `https://github.com/fkguo/nullius/releases/tag/v${canonical}`;
const archived = doi !== undefined;
const identifiers = Array.isArray(metadata.identifiers) ? metadata.identifiers : [];
if (archived) {
  if (typeof doi !== 'string' || !/^10\.\d{4,9}\/[^\s]+$/u.test(doi)) fail('invalid version DOI');
  const matched = identifiers.filter(item => item?.type === 'doi' && item.value === doi);
  if (matched.length !== 1 || !String(matched[0].description).includes(` ${canonical} (this version)`)) {
    fail('CITATION.cff must identify its version DOI separately from the concept DOI');
  }
} else if (metadata.url !== tagUrl || identifiers.some(item => item?.type === 'doi')) {
  fail('before archiving, cite the exact GitHub release without a DOI');
}
for (const file of ['README.md', 'docs/README_zh.md']) {
  const text = readFileSync(join(repoRoot, file), 'utf8');
  const link = archived ? `https://doi.org/${doi}` : tagUrl;
  const citationLine = text.split('\n').find(line => line.includes('CITATION.cff') && line.includes(`(${link})`));
  if (!citationLine?.split(link)[0].includes(canonical)) fail(`${file} version link differs from CITATION.cff`);
  const entry = text.match(/@software\{nullius,([^`]*)\n\}/u)?.[1] ?? '';
  if (entry.match(/^\s*version\s*=\s*\{([^}]+)\}/mu)?.[1] !== canonical ||
      entry.match(/^\s*doi\s*=\s*\{([^}]+)\}/mu)?.[1] !== doi ||
      (!archived && entry.match(/^\s*url\s*=\s*\{([^}]+)\}/mu)?.[1] !== tagUrl)) fail(`${file} citation differs from CITATION.cff`);
}
if (args[0] === '--tag') {
  const { RELEASE_VERSION, RELEASE_TAG, RELEASE_DOI } = process.env;
  if (archived || RELEASE_DOI || canonical !== RELEASE_VERSION || RELEASE_TAG !== `v${canonical}`) {
    fail('supply the approved RELEASE_VERSION and RELEASE_TAG without a DOI before archiving');
  }
}
if (args[0] === '--release') {
  const { RELEASE_VERSION, RELEASE_DOI } = process.env;
  if (!RELEASE_VERSION || !RELEASE_DOI) fail('pending approval: supply RELEASE_VERSION and RELEASE_DOI from the confirmed archive record');
  if (canonical !== RELEASE_VERSION || doi !== RELEASE_DOI) fail('package version or citation differs from the approved archive record');
}
console.log(`[version-consistency] ok — ${pkgFiles.length} package manifests, VERSION constants and citations at ${canonical}, ${doi ?? tagUrl}`);
if (!args.length) console.log('[version-consistency] local consistency only, release approval not checked');
