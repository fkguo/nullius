import { invalidParams, verifyIntegrityReceipt } from '@nullius/shared';
import { readApprovalPacket } from '../approval-packet.js';
import { z } from 'zod';
import { createStateManager, requireState } from './common.js';
import { readApprovalsView } from './run-read-model.js';
import {
  OrchRunApproveSchema,
  OrchRunApprovalsListSchema,
  OrchRunRejectSchema,
} from './schemas.js';

function getPendingApproval(state: { pending_approval?: unknown }, approvalId: string) {
  const pending = state.pending_approval as Record<string, unknown> | null;
  if (!pending) {
    throw invalidParams('No pending approval found in state.', { approval_id: approvalId });
  }
  if (pending.approval_id !== approvalId) {
    throw invalidParams(
      `Pending approval is "${pending.approval_id}", not "${approvalId}".`,
      { expected: pending.approval_id, got: approvalId },
    );
  }
  return pending;
}

export async function handleOrchRunApprove(
  params: z.output<typeof OrchRunApproveSchema>,
): Promise<unknown> {
  const { manager, projectRoot } = createStateManager(params.project_root);
  const state = requireState(projectRoot, manager);
  if (state.pending_approval?.category === 'A5') {
    if (params._confirm !== true) throw invalidParams('An A5 approval requires explicit confirmation.');
    const finalConclusions = await manager.approveFinalConclusions(
      state, params.approval_id, params.approval_packet_sha256, params.note,
    );
    return {
      approved: true,
      approval_id: params.approval_id,
      category: 'A5',
      run_status: 'completed',
      uri: `orch://runs/${state.run_id}`,
      ...finalConclusions,
      message: `Approved: ${params.approval_id}`,
    };
  }

  const pending = manager.requireOpenApproval(state, params.approval_id);
  const { binding } = readApprovalPacket(projectRoot, state, params.approval_id);
  verifyIntegrityReceipt(projectRoot, binding);
  const actualSha256 = binding.packet_sha256;
  if (actualSha256 !== params.approval_packet_sha256) {
    throw invalidParams('approval_packet_sha256 mismatch — packet may have been tampered with.', {
      expected: params.approval_packet_sha256,
      actual: actualSha256,
    });
  }

  const category = typeof pending.category === 'string' ? pending.category : null;
  manager.approveRun(state, params.approval_id, params.note, { packet_sha256: actualSha256 });
  return {
    approved: true,
    approval_id: params.approval_id,
    category,
    run_status: 'running',
    uri: `orch://runs/${state.run_id}`,
    message: `Approved: ${params.approval_id}`,
  };
}

export async function handleOrchRunReject(
  params: z.output<typeof OrchRunRejectSchema>,
): Promise<unknown> {
  const { manager, projectRoot } = createStateManager(params.project_root);
  const state = requireState(projectRoot, manager);
  const pending = getPendingApproval(state, params.approval_id);
  const category = typeof pending.category === 'string' ? pending.category : null;
  if (category === 'A5' && params._confirm !== true) throw invalidParams('Ending A5 requires explicit confirmation.');
  manager.rejectRun(state, params.approval_id, params.note);
  return {
    rejected: true,
    approval_id: params.approval_id,
    category,
    run_status: state.run_status,
    uri: `orch://runs/${state.run_id}`,
    message: `Rejected: ${params.approval_id}. Run is now ${state.run_status}.`,
  };
}

export async function handleOrchRunApprovalsList(
  params: z.output<typeof OrchRunApprovalsListSchema>,
): Promise<unknown> {
  const { manager, projectRoot } = createStateManager(params.project_root);
  const state = requireState(projectRoot, manager);
  return readApprovalsView(projectRoot, state, params);
}
