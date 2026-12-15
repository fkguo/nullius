// Derive a single, conservative CI plan from two committed trees. No dependencies
// are needed before the workflow decides whether to install the workspace.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const full = { kind: 'full' };
const skillName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const citations = new Set([
  'CITATION.cff', 'scripts/check-version-consistency.mjs',
  'scripts/tests/check-version-consistency.test.mjs', 'meta/scripts/check_version_sync.sh',
]);
const citationDocs = new Set([
  'README.md', 'docs/README_zh.md', 'CHANGELOG.md',
  'docs/TESTING_GUIDE.md', 'meta/ECOSYSTEM_DEV_CONTRACT.md',
]);

function isDoc(path) {
  return citationDocs.has(path) || /^(?:docs|meta\/docs)\/.+\.md$/.test(path) ||
    /^packages\/[a-z0-9-]+\/README(?:_zh)?\.md$/.test(path);
}

// The release procedure and testing guide also contain unrelated contracts.
// A simultaneous CFF change must not exempt those from their usual tests.
function outsideCitation(path, text) {
  if (path === 'docs/TESTING_GUIDE.md') {
    return text.split(/\r?\n\r?\n/).filter(p => !p.includes('scripts/check-version-consistency.mjs')).join('\n\n');
  }
  if (path === 'meta/ECOSYSTEM_DEV_CONTRACT.md') {
    return text.replace(/^### REL-01:[\s\S]*?(?=^### REL-02:)/m, '');
  }
  if (path === 'CHANGELOG.md') return text.replace(/^[\s\S]*?(?=^## \[Unreleased\])/m, '');
  return text.replace(/^## (?:Citation|引用)\r?\n[\s\S]*?(?=^## )/m, '');
}

export function classify(paths, citationOnly = () => false) {
  if (!paths.length) return full;
  if (paths.some(p => /(?:^|\/)schemas?\/|\.schema\.json$/.test(p))) return full;
  if (paths.every(p => citations.has(p) || isDoc(p))) {
    // README files also document CLI and tool contracts. Only skip their
    // executable checks when the rest of each README is unchanged.
    if (paths.every(p => citations.has(p) || (citationDocs.has(p) && citationOnly(p)))) {
      return { kind: 'citation' };
    }
    return { kind: 'docs' };
  }
  const match = /^(skills|packages)\/([a-z0-9]+(?:-[a-z0-9]+)*)\//.exec(paths[0]);
  if (!match || !paths.every(p => p.startsWith(match[0]))) return full;
  const [, group, target] = match;
  if (group === 'skills') {
    return existsSync('skills/' + target + '/SKILL.md') ? { kind: 'skill', target } : full;
  }
  if (target === 'shared' || paths.some(p =>
    /\/(?:package\.json|pyproject\.toml|tsconfig[^/]*\.json|vitest\.config\.[^/]+|[^/]*lock[^/]*\.yaml)$/.test(p))) {
    return full;
  }
  if (target === 'skills-market') {
    return paths.includes('packages/skills-market/runtime-servers.json') ? full : { kind: 'market' };
  }
  if (target === 'project-contracts') {
    return paths.every(p => p.startsWith('packages/project-contracts/tests/')) ? { kind: 'contracts' } : full;
  }
  if (!paths.every(p => /^(src|tests|bin|scripts)\//.test(p.slice(match[0].length)))) return full;
  if (!existsSync(match[0] + 'package.json')) return full;
  const pkg = JSON.parse(readFileSync(match[0] + 'package.json', 'utf8'));
  return pkg.name === '@nullius/' + target && pkg.scripts?.test ? { kind: 'package', target } : full;
}

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// The full Python job already covers a set of named suites. Preserve other
// changed skill suites when a second change upgrades a focused run to full.
function includeSkills(paths) {
  const skills = readdirSync('skills').filter(name => skillName.test(name) &&
    existsSync('skills/' + name + '/SKILL.md') &&
    (!paths?.length || paths.some(path => path.startsWith('skills/' + name + '/'))));
  return { kind: 'full', skills };
}

export function plan(base, head = 'HEAD') {
  if (!/^[a-f0-9]{40}$/.test(base ?? '') || /^0+$/.test(base)) return includeSkills();
  try {
    git('merge-base', '--is-ancestor', base, head);
    // Retain both paths of renames, even for moves into docs. Never truncate
    // a large change set to a hosting provider's first page of files.
    const paths = git('diff', '--no-renames', '--name-only', '-z', base, head, '--').split('\0').filter(Boolean);
    const selection = classify(paths, path => {
      return outsideCitation(path, git('show', base + ':' + path)) ===
        outsideCitation(path, git('show', head + ':' + path));
    });
    return selection.kind === 'full' ? includeSkills(paths) : selection;
  } catch {
    console.warn('Could not establish a complete change set. Running all checks.');
    return includeSkills();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { kind, target = '', skills = [] } = plan(process.argv[2]);
  console.log('CI scope:', kind, target, skills.join(' '));
  if (process.env.GITHUB_OUTPUT) {
    const nodes = ['full', 'package'].includes(kind) ? [20, 22] : [22];
    appendFileSync(process.env.GITHUB_OUTPUT, [
      'kind=' + kind, 'target=' + target, 'nodes=' + JSON.stringify(nodes), 'skills=' + skills.join(' '), '',
    ].join('\n'));
  }
}
