import type { Nodes } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { createMarkdownHtmlContext } from './markdown-html-context.js';

/** A marker copied into a code example (or hidden in another comment) does
 * not designate a registry. Callers separately check uniqueness and order. */
export function visibleRegistryMarkers(text: string, start: string, end: string): boolean {
  const html = createMarkdownHtmlContext();
  let found = false;
  for (const node of fromMarkdown(text).children) {
    if (node.type !== 'html') continue;
    if (!html.hidden && node.value.trim() === start) found = true;
    if (!html.hidden && node.value.trim() === end) return found;
    html.scan(node.value);
  }
  return false;
}

export function readableLabel(node: Nodes): boolean {
  if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'inlineMath') {
    return /[^\s\p{Cf}]/u.test(node.value);
  }
  return 'children' in node && node.children.some(readableLabel);
}

type Destination = { href: string; start: number; labelEnd: number; end: number };

/** Restrict a registry cell to prose with one explicit, readable link.
 * The artificial prefix puts the cell in inline context even if it begins
 * with e.g. a list marker. Positions preserve the author's surrounding text. */
export function registryLinks(cell: string): Destination[] | null {
  const prefix = 'cell ';
  const links: Destination[] = [];
  function collect(node: Nodes): boolean {
    if (node.type === 'link') {
      if (!readableLabel(node) || !node.position || node.children.some(child => child.type === 'html')) return false;
      const start = node.position.start.offset! - prefix.length;
      const end = node.position.end.offset! - prefix.length;
      const labelEnd = node.children.at(-1)?.position?.end.offset;
      if (cell[start] !== '[' || labelEnd == null || cell.slice(labelEnd - prefix.length, labelEnd - prefix.length + 2) !== '](') return false;
      links.push({ href: node.url, start, labelEnd: labelEnd - prefix.length, end });
      return node.children.every(collect);
    }
    // No images, HTML, indirection via reference definitions or stray
    // link-like text that a different reader might interpret as a link.
    if (node.type === 'text') return !/[\[\]]/.test(node.value);
    if (node.type === 'inlineCode') return true;
    return 'children' in node && node.children.every(collect);
  }
  return collect(fromMarkdown(prefix + cell)) ? links : null;
}

export function artifactHref(relative: string): string {
  return relative.split('/').map(part => encodeURIComponent(part)
    .replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())).join('/');
}

/** URI to literal path, exactly once. Encoded separators cannot create
 * additional path components. Filesystem consumers never split on # or ?. */
export function artifactPath(href: string): string | null {
  if (/[?#\\]|%2f/i.test(href)) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(href); } catch { return null; }
  if (/^[a-z][\w+.-]*:|[\\\x00-\x1f\x7f]/i.test(decoded)
    || decoded.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return decoded;
}
