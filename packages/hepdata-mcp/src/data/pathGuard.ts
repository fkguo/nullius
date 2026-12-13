import * as fs from 'node:fs';
import * as path from 'node:path';
import { unsafeFs } from '@nullius/shared';

/** Require real directories below the selected data root, including dangling links. */
export function resolvePathWithinParent(parentDir: string, candidatePath: string, what: string): string {
  const relative = path.relative(parentDir, candidatePath);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw unsafeFs(`${what} must be within ${parentDir}`, { candidate_path: candidatePath });
  }
  let cursor = parentDir;
  for (const part of relative.split(path.sep)) {
    cursor = path.join(cursor, part);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) break;
    if (!stat.isDirectory()) {
      throw unsafeFs(`${what} must use real directories without symbolic links`, { path: cursor });
    }
  }
  return path.resolve(candidatePath);
}
