import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { invalidParams, isApprovalGateId, notFound, writeBytesAtomicDurable } from '@nullius/shared';
import { assertNoSymlinkComponents } from './computation/path-safety.js';
import { runDirFor } from './run-paths.js';
import type { RunState } from './types.js';

/** Only a packet pinned by the requesting writer can grant execution authority.
 * Always parse the very buffer whose digest was checked. */
export function readApprovalPacket(projectRoot: string, state: RunState, approvalId: string) {
  const pending = state.pending_approval;
  if (!pending || pending.approval_id !== approvalId) {
    throw invalidParams('Pending approval mismatch.', { approval_id: approvalId });
  }
  const runId = state.run_id;
  if (!runId || !isApprovalGateId(pending.category) || path.basename(approvalId) !== approvalId
    || !approvalId.startsWith(pending.category + '-') || !pending.packet_sha256 || !pending.packet_path) {
    throw invalidParams('Missing or invalid pending approval packet identity.', { approval_id: approvalId });
  }
  const root = fs.realpathSync(projectRoot);
  const dir = path.join(runDirFor(root, runId), 'approvals', approvalId);
  if (path.dirname(path.resolve(root, pending.packet_path)) !== dir) {
    throw invalidParams('Approval packet path does not belong to the pending run and request.');
  }
  const packetJsonPath = path.join(dir, 'approval_packet_v1.json');
  assertNoSymlinkComponents(root, packetJsonPath, 'approval packet');
  if (!fs.lstatSync(packetJsonPath, { throwIfNoEntry: false })?.isFile()) {
    throw notFound(`approval_packet_v1.json not found at ${packetJsonPath}`);
  }
  const packetBytes = fs.readFileSync(packetJsonPath);
  const digest = createHash('sha256').update(packetBytes).digest('hex');
  if (digest !== pending.packet_sha256) throw invalidParams('pending approval packet changed after request');
  const packet = JSON.parse(packetBytes.toString('utf8'));
  if (packet?.run_id !== runId || packet.approval_id !== approvalId || packet.gate_id !== pending.category) {
    throw invalidParams('Approval packet identity does not match the pending request.');
  }
  return {
    packetBytes, packetJsonPath, packetPathRel: pending.packet_path,
    binding: { run_id: runId, gate_id: pending.category, approval_id: approvalId, packet_sha256: digest },
  };
}

/** Approval packets and final decisions are immutable once published.
 * Apply these changes only under the state lock. A caught commit failure
 * may undo this writer's bytes, never an unrelated writer's replacement. */
export function prepareApprovalFiles(
  projectRoot: string,
  changes: ReadonlyArray<{ file: string; before: string | null; after: string }>,
) {
  let attempted = 0;
  const read = (file: string): string | null => {
    assertNoSymlinkComponents(projectRoot, file, 'approval artifact');
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info) return null;
    if (!info.isFile()) throw invalidParams(`Invalid approval artifact: ${file}`);
    return fs.readFileSync(file, 'utf8');
  };
  const check = () => {
    changes.forEach(({ file, before, after }, index) => {
      if (read(file) !== (index < attempted ? after : before)) {
        throw invalidParams(`Approval artifact changed concurrently: ${file}`);
      }
    });
  };
  return {
    check,
    publish(guard: () => void) {
      for (const change of changes) {
        check();
        guard();
        writeBytesAtomicDurable(change.file, change.after, undefined, () => {
          guard();
          check();
          attempted += 1;
        });
      }
      check();
      guard();
    },
    cleanup() {
      const conflicts: string[] = [];
      for (const { file, before, after } of changes.slice(0, attempted).reverse()) {
        const current = read(file);
        if (current === before) continue;
        if (current !== after) conflicts.push(file);
        else if (before === null) fs.unlinkSync(file);
        else writeBytesAtomicDurable(file, before, undefined, () => {
          if (read(file) !== after) throw invalidParams(`Concurrent change during rollback: ${file}`);
        });
      }
      if (conflicts.length) throw new Error(`Concurrent changes require manual reconciliation: ${conflicts.join(', ')}`);
    },
  };
}

// Replay only packet-bound A5 events. Older unbound decisions remain
// historical. A timeout that keeps a ticket open never renews its lifetime.
export function conclusionHistory(rows: Record<string, unknown>[], runId: string) {
  let pending: { approval_id: string; packet_sha256: string } | undefined;
  let approved: Record<string, unknown> | undefined;
  const requests = new Set<string>();
  let expired = false;
  for (const row of rows) {
    const d = row.details as Record<string, unknown> | undefined;
    if (row.run_id !== runId || d?.category !== 'A5' || !d.packet_sha256) continue;
    const { approval_id, packet_sha256 } = d;
    if (typeof approval_id !== 'string' || typeof packet_sha256 !== 'string') throw invalidParams('Invalid A5 event.');
    if (row.event_type === 'approval_requested') {
      if (pending || approved || requests.has(approval_id)) throw invalidParams('Conflicting A5 request.');
      requests.add(approval_id);
      pending = { approval_id, packet_sha256 };
      expired = false;
    } else if (['approval_rejected', 'approval_approved', 'approval_timeout'].includes(String(row.event_type))) {
      // Historical decisions can carry a packet hash but have no bound
      // decision or request. They must not grant or consume current authority.
      if (!pending && !approved && !requests.has(approval_id)
        && row.event_type === 'approval_approved' && !d.final_conclusions_sha256) continue;
      if (expired && row.event_type !== 'approval_rejected') throw invalidParams('Expired A5 request must be explicitly rejected.');
      if (pending?.approval_id !== approval_id || pending.packet_sha256 !== packet_sha256) {
        throw invalidParams('A5 decision missing matching request.');
      }
      if (row.event_type === 'approval_approved') approved = d;
      expired = row.event_type === 'approval_timeout' && d.policy_action !== 'reject';
      if (!expired) pending = undefined;
    }
  }
  return { pending, approved, expired };
}
