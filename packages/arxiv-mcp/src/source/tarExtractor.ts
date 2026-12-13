/**
 * Tar/Gz Extraction — archive handling + findMainTexFile
 *
 * Security: path traversal protection via resolved-path checks.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { pipeline } from 'stream/promises';
import * as tar from 'tar';
import { writeChunksAtomicDurable } from '@nullius/shared';
import type { FileIdentity } from '@nullius/shared';

// ─────────────────────────────────────────────────────────────────────────────
// Path Safety
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Ensure a path resolves within the expected parent directory.
 * Throws if the resolved path escapes the parent.
 */
function ensureWithinParent(parentDir: string, childPath: string): string {
  const resolved = path.resolve(parentDir, childPath);
  const normalizedParent = path.resolve(parentDir) + path.sep;
  if (!resolved.startsWith(normalizedParent) && resolved !== path.resolve(parentDir)) {
    throw new Error(`Path traversal blocked: ${childPath} escapes ${parentDir}`);
  }
  return resolved;
}

// ─────────────────────────────────────────────────────────────────────────────
// Tar/Gz Extraction
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extract tar.gz archive with security checks.
 */
export async function extractTarGz(archivePath: string, destDir: string): Promise<string[]> {
  const files: string[] = [];
  const paths = new Set<string>();
  let incomplete = false;

  await tar.extract({
    file: archivePath,
    cwd: destDir,
    strict: true,
    filter: (entryPath, entry) => {
      const entryType = (entry as { type?: string } | undefined)?.type;
      try {
        const file = ensureWithinParent(destDir, entryPath);
        if (entryType === 'Directory') return true;
        if (entryType === 'File' && !paths.has(file)) {
          paths.add(file);
          return true;
        }
      } catch {
        // An omitted entry could change which inputs are available to the paper.
      }
      incomplete = true;
      return false;
    },
    onentry: (entry) => {
      if (entry.type === 'File') {
        files.push(entry.path);
      }
    },
  });

  if (incomplete) throw new Error('Archive has unsupported, duplicate or unsafe entries');
  return files;
}

/**
 * Extract single gzipped file into `destPath`, staged at a fresh exclusively
 * created name and renamed into place, so a link already at `destPath` is
 * replaced rather than written through. Returns the identity of the written
 * file, for a caller that removes it later.
 */
export async function extractGz(archivePath: string, destPath: string): Promise<FileIdentity> {
  let written: FileIdentity | undefined;
  await pipeline(
    fs.createReadStream(archivePath),
    zlib.createGunzip(),
    async (source: AsyncIterable<Buffer>) => {
      written = await writeChunksAtomicDurable(destPath, source);
    },
  );
  return written as FileIdentity;
}

function tarHeader(prefix: string): boolean {
  if (prefix.length < 512) return false;
  try {
    return new tar.Header(Buffer.from(prefix.slice(0, 512), 'latin1')).cksumValid;
  } catch {
    return false;
  }
}

export async function isTarArchive(filePath: string): Promise<boolean> {
  return tarHeader(readPreamble(filePath));
}

/** Accept plain TeX commands and math fragments without requiring a LaTeX preamble. */
export function checkTexPrefix(prefix: string): void {
  if (prefix.includes('\0') || /^\s*(?:%PDF-|<!doctype\s+html|<html\b)/i.test(prefix)
    || !/\\[a-zA-Z@]+|\$[^$]+\$/.test(prefix)) {
    throw new Error('No recognizable TeX source in response');
  }
}

/** Consume the gzip trailer and verify its checksum, retaining just a prefix in memory. */
export async function verifySourceArchive(archive: string): Promise<void> {
  if (!await isTarArchive(archive)) {
    let prefix = '';
    await pipeline(fs.createReadStream(archive), zlib.createGunzip(), async (chunks: AsyncIterable<Buffer>) => {
      for await (const chunk of chunks) {
        if (prefix.length < 65536) prefix += chunk.toString('latin1', 0, 65536 - prefix.length);
      }
    });
    if (!tarHeader(prefix)) {
      checkTexPrefix(prefix);
      return;
    }
  }
  await tar.list({ file: archive, strict: true });
}

// ─────────────────────────────────────────────────────────────────────────────
// Find Main TeX File
// ─────────────────────────────────────────────────────────────────────────────

/** Main-file heuristics need only a prefix, including on large bundled sources. */
export function readPreamble(file: string): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const prefix = Buffer.allocUnsafe(64 * 1024);
    const n = fs.readSync(fd, prefix);
    return prefix.toString('latin1', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Find main .tex file in extracted LaTeX project.
 * Uses multiple strategies to identify the main file.
 */
export function findMainTexFile(destDir: string, files: string[]): string | undefined {
  // Check extensionless submission roots even when a chapter ends in .tex.
  // Neither filename nor size is evidence that one of two papers is primary.
  const texFiles = files.filter(f => /\.(tex|ltx|latex)$/i.test(f));
  const full: string[] = [];
  const declared: string[] = [];
  for (const file of files) {
    if (path.extname(file) && !/\.(tex|ltx|latex)$/i.test(file)) continue;
    if (path.basename(file).startsWith('.')) continue;
    const prefix = readPreamble(path.join(destDir, file))
      .replace(/(?<!\\)%[^\r\n]*/g, '');
    if (/\\documentclass\b/.test(prefix)) {
      declared.push(file);
      if (/\\begin\s*\{document\}/.test(prefix)) full.push(file);
    }
  }
  const candidates = full.length ? full : declared.length ? declared : texFiles;
  if (candidates.length > 1) throw new Error('Ambiguous LaTeX root. Inspect the archive before selecting a document.');
  return candidates[0];
}
