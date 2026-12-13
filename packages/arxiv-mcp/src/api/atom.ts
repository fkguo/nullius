import { spawnSync } from 'node:child_process';
import { upstreamError } from '@nullius/shared';
import { normalizeArxivRevision } from '../source/arxivId.js';
import type { ArxivMetadata, ArxivSearchResult } from './searchClient.js';

// Parse XML once per response, preserving namespace-qualified names. No DTD,
// entity declarations, or user input in the command. The provider's search
// page has at most 50 entries.
const XML_TO_TREE = [
  'import json, sys, xml.etree.ElementTree as ET',
  'def node(e):',
  '    return [e.tag, e.attrib, (e.text or "").strip(), [node(c) for c in e]]',
  'json.dump(node(ET.fromstring(sys.stdin.buffer.read().decode("utf-8"))), sys.stdout)',
].join('\n');

type XmlNode = [string, Record<string, string>, string, XmlNode[]];
const ATOM = '{http://www.w3.org/2005/Atom}';
const OPEN_SEARCH = '{http://a9.com/-/spec/opensearch/1.1/}';
const ARXIV = '{http://arxiv.org/schemas/atom}';

function invalid(reason: string): never {
  throw upstreamError('Invalid arXiv Atom response: ' + reason);
}

function parseXml(xml: string): XmlNode {
  if (Buffer.byteLength(xml) > 8 * 1024 * 1024 || /<!DOCTYPE|[\0\uFFFD]/i.test(xml)) {
    invalid('oversized or unsafe XML');
  }
  const parsed = spawnSync('python3', ['-I', '-S', '-c', XML_TO_TREE], {
    input: xml, encoding: 'utf8', timeout: 3000, maxBuffer: 16 * 1024 * 1024,
  });
  if (parsed.error) invalid('XML parser unavailable or exceeded its limits (' + parsed.error.message + ')');
  if (parsed.status !== 0) invalid('malformed XML or unavailable XML parser');
  return JSON.parse(parsed.stdout) as XmlNode;
}

function children(node: XmlNode, tag: string): XmlNode[] {
  return node[3].filter(child => child[0] === tag);
}

function field(node: XmlNode, tag: string): string | undefined {
  const values = children(node, tag);
  if (values.length > 1) invalid('duplicate ' + tag);
  if (values[0]?.[3].length) invalid('expected text in ' + tag);
  return values[0]?.[2];
}

function parseEntry(node: XmlNode): ArxivMetadata | null {
  if (node[0] !== ATOM + 'entry') return null;
  const id = field(node, ATOM + 'id');
  const arxiv_id = id && /^https?:\/\/arxiv\.org\/abs\//i.test(id) && normalizeArxivRevision(id);
  const title = field(node, ATOM + 'title');
  if (!arxiv_id || !title) return null;
  const authors = children(node, ATOM + 'author').map(author => field(author, ATOM + 'name') ?? '').filter(Boolean);
  const categories = children(node, ATOM + 'category').map(category => category[1].term).filter(Boolean);
  const primary_category = children(node, ARXIV + 'primary_category')[0]?.[1].term ?? categories[0];
  return {
    arxiv_id,
    title: title.replace(/\s+/g, ' '),
    authors,
    abstract: field(node, ATOM + 'summary')?.replace(/\s+/g, ' '),
    primary_category,
    categories,
    published: field(node, ATOM + 'published'),
    updated: field(node, ATOM + 'updated'),
    comment: field(node, ARXIV + 'comment'),
    journal_ref: field(node, ARXIV + 'journal_ref'),
    doi: field(node, ARXIV + 'doi'),
  };
}

/** An entry fragment can inherit the Atom and arXiv namespaces from its feed. */
export function parseArxivAtomEntry(xml: string): ArxivMetadata | null {
  const root = parseXml('<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">' + xml + '</feed>');
  return root[3].length === 1 ? parseEntry(root[3][0]) : null;
}

function count(value?: string): number {
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) invalid('invalid OpenSearch count');
  return Number(value);
}

export function parseArxivFeed(xml: string): ArxivSearchResult {
  const root = parseXml(xml);
  if (root[0] !== ATOM + 'feed' || root[2]) invalid('expected an Atom feed');
  const total_results = count(field(root, OPEN_SEARCH + 'totalResults'));
  const start = count(field(root, OPEN_SEARCH + 'startIndex') ?? '0');
  const entries: ArxivMetadata[] = [];
  for (const child of root[3]) {
    const local = child[0].split('}').pop();
    if (local === 'error') invalid('provider error');
    if (local === 'entry') {
      const entry = parseEntry(child);
      if (!entry) invalid('error or malformed entry');
      entries.push(entry);
    }
  }
  if (entries.length > Math.max(0, total_results - start) || (!entries.length && start < total_results)) {
    invalid('entry count disagrees with totalResults');
  }
  return { total_results, start, entries };
}
