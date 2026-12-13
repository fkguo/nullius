import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  fileIdentityOfFd, fsyncParentDirectoryDurable, unlinkIfSameFile, unsafeFs, type FileIdentity,
} from '@nullius/shared';
import { resolvePathWithinParent } from './pathGuard.js';

function verifyExisting(file: string, bytes: Buffer): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.size !== bytes.length || !fs.readFileSync(file).equals(bytes)) {
    throw unsafeFs('Refusing a non-file or conflicting HEPData submission', { file });
  }
  return true;
}

/** Publish only complete files. A simultaneous writer may win, but never be overwritten. */
function publish(file: string, bytes: Buffer): void {
  if (verifyExisting(file, bytes)) return;
  const staged = file + '.tmp.' + randomUUID();
  const fd = fs.openSync(staged, 'wx', 0o600);
  let identity: FileIdentity | undefined;
  try {
    try {
      identity = fileIdentityOfFd(fd);
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(staged, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    unlinkIfSameFile(staged, identity);
  }
  fsyncParentDirectoryDurable(file);
  if (!verifyExisting(file, bytes)) throw unsafeFs('HEPData submission disappeared before publication');
}

export function storeSubmission(dataDir: string, id: number, fileName: string, bytes: Buffer) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const relative = `artifacts/submissions/${id}/${sha256}`;
  const directory = path.join(dataDir, relative);
  const check = () => resolvePathWithinParent(dataDir, directory, 'HEPData submission directory');
  fs.mkdirSync(check(), { recursive: true });
  const file = path.join(check(), fileName);
  publish(file, bytes);
  return {
    uri: `hepdata://${relative}/${fileName}`,
    file_path: file,
    sha256,
    size_bytes: bytes.length,
  };
}
