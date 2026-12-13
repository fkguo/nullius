import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { pipeline } from 'stream/promises';
import { readPdgInfoMap } from './pdgInfo.js';
import { invalidParams } from '@nullius/shared';

export const PDG_DB_PATH_ENV = 'PDG_DB_PATH';

export function getPdgDbPathFromEnv(): string | undefined {
  const raw = process.env[PDG_DB_PATH_ENV];
  if (!raw || raw.trim().length === 0) return undefined;

  const trimmed = raw.trim();
  if (!path.isAbsolute(trimmed)) {
    throw invalidParams(`${PDG_DB_PATH_ENV} must be an absolute path`, { env: PDG_DB_PATH_ENV, value: trimmed });
  }

  const resolved = path.resolve(trimmed);
  if (!fs.existsSync(resolved)) {
    throw invalidParams(`${PDG_DB_PATH_ENV} does not exist`, { env: PDG_DB_PATH_ENV, value: resolved });
  }

  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    throw invalidParams(`${PDG_DB_PATH_ENV} must point to a file`, { env: PDG_DB_PATH_ENV, value: resolved });
  }

  return resolved;
}

export function requirePdgDbPathFromEnv(): string {
  const p = getPdgDbPathFromEnv();
  if (!p) {
    throw invalidParams(`${PDG_DB_PATH_ENV} is required`, {
      env: PDG_DB_PATH_ENV,
      how_to: 'Set PDG_DB_PATH=/abs/path/to/pdg.sqlite',
    });
  }
  return p;
}

// sqlite3 opens by pathname in another process. Give it a private, read-only
// image of the exact bytes hashed from the open file, even if the source path
// changes while the query is queued. Only pdg_info needs this fingerprint.
export async function readPdgInfoSnapshot(filePath: string) {
  const source = fs.realpathSync(filePath);
  const handle = await fs.promises.open(source, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const initial = await handle.stat({ bigint: true });
    const checkSource = () => {
      const current = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
      if (!current || !initial.isFile() || initial.dev !== current.dev || initial.ino !== current.ino
        || initial.size !== current.size || initial.mtimeNs !== current.mtimeNs || initial.ctimeNs !== current.ctimeNs) {
        throw invalidParams('PDG database changed during pdg_info. Retry with a stable snapshot.');
      }
      if (['-wal', '-journal'].some(suffix => fs.existsSync(source + suffix))) {
        throw invalidParams('pdg_info requires a standalone SQLite snapshot without a WAL or rollback journal.');
      }
    };
    checkSource();

    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pdg-info-'));
    try {
      const snapshot = path.join(dir, 'snapshot.sqlite');
      const hash = crypto.createHash('sha256');
      const input = handle.createReadStream();
      input.on('data', chunk => hash.update(chunk));
      await pipeline(input, fs.createWriteStream(snapshot, { flags: 'wx', mode: 0o400 }));
      checkSource();
      const info = await readPdgInfoMap(snapshot);
      checkSource();
      return {
        info,
        file: {
          size_bytes: Number(initial.size),
          mtime_iso: initial.mtime.toISOString(),
          sha256: hash.digest('hex'),
        },
      };
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  } finally {
    await handle.close();
  }
}
