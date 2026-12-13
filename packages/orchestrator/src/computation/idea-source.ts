import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { committedHandoffRef } from '@nullius/idea-engine/handoff';
import { invalidParams } from '@nullius/shared';
import { assertNoSymlinkComponents, resolveUnderRoot } from './path-safety.js';

export function resolveHandoffUri(uri: string, project: string): string {
  if (uri.startsWith('project://')) {
    const parts = uri.slice('project://'.length).split('#');
    if (parts.length !== 2 || !/^sha256:[0-9a-f]{64}$/u.test(parts[1]!)) throw invalidParams('missing project handoff digest');
    const segments = parts[0]!.split('/').map(s => decodeURIComponent(s));
    if (segments.some(s => !s || s === '..' || s === '.' || /[/\\\0]/u.test(s))) throw invalidParams('unsafe project handoff path');
    const file = path.join(project, ...segments);
    assertNoSymlinkComponents(project, file, 'handoff_uri');
    return file;
  }
  if (uri.startsWith('file://')) {
    const url = new URL(uri);
    if (url.hash || url.search) throw invalidParams('unexpected handoff file URL suffix');
    return fileURLToPath(url);
  }
  if (!path.isAbsolute(uri)) throw invalidParams('handoff_uri must identify the supplied absolute handoff_path');
  return uri;
}

export function verifiedHandoffUri(project: string, file: string, uri: string | undefined, record: Record<string, unknown>, externalHash?: string): string {
  const resolved = resolveUnderRoot(project, file) ?? path.resolve(file);
  if (fs.lstatSync(resolved).isSymbolicLink()) throw invalidParams('handoff_path must not be a symlink');
  if (uri && fs.realpathSync.native(resolveHandoffUri(uri, project)) !== fs.realpathSync.native(resolved)) {
    throw invalidParams('handoff_uri does not match handoff_path');
  }
  const campaign = path.dirname(path.dirname(path.dirname(resolved)));
  const native = path.basename(path.dirname(campaign)) === 'campaigns' && path.dirname(resolved) === path.join(campaign, 'artifacts', 'handoff');
  if (record.revision === undefined && !uri?.startsWith('project://') && !native) {
    if (!externalHash) throw invalidParams('external_handoff_sha256 required for a separately reviewed external handoff');
    return uri ?? file;
  }
  if (externalHash !== undefined) throw invalidParams('native promotion does not accept external_handoff_sha256');
  if (!native || path.basename(campaign) !== record.campaign_id || !record.revision) {
    throw invalidParams('native handoff path, campaign or revision mismatch');
  }
  assertNoSymlinkComponents(project, resolved, 'handoff_path');
  let ref: string;
  try {
    ref = committedHandoffRef(project, path.dirname(path.dirname(campaign)), resolved, record);
  } catch (error) {
    throw invalidParams(`handoff is not a verifiable committed promotion: ${String(error)}`);
  }
  if (uri?.startsWith('project://') && uri !== ref) throw invalidParams('handoff_uri digest or location mismatch');
  return ref;
}
