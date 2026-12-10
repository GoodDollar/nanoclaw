/**
 * Approval reassignment — re-deliver a pending approval card to the next
 * eligible admin (skipping already-notified ones) or to an explicit admin.
 */
import { CardTooLongError, cardQuestionTooLong, type RawOption } from '../../channels/ask-question.js';
import { getDb } from '../../db/connection.js';
import { getPendingApproval, getSession } from '../../db/sessions.js';
import { getDeliveryAdapter } from '../../delivery.js';
import { log } from '../../log.js';
import type { MessagingGroup, PendingApproval } from '../../types.js';
import { pickApprovalDelivery, pickApprover, REJECT_WITH_REASON_VALUE } from '../approvals/primitive.js';
import { hasAdminPrivilege, isGlobalAdmin, isOwner } from '../permissions/db/user-roles.js';
import { ensureUserDm } from '../permissions/user-dm.js';

const FALLBACK_APPROVAL_OPTIONS: RawOption[] = [
  { label: 'Approve', selectedLabel: '✅ Approved', value: 'approve', style: 'primary' },
  { label: 'Reject', selectedLabel: '❌ Rejected', value: 'reject', style: 'danger' },
  { label: 'Reject with reason…', selectedLabel: '📝 Rejected (awaiting reason)', value: REJECT_WITH_REASON_VALUE },
];

export interface ReassignApprovalOptions {
  approvalId: string;
  /** When provided, deliver to this specific user instead of auto-picking the next eligible admin. */
  toUserId?: string;
  /** Agent group requesting the reassignment (for logging only). */
  agentGroupId?: string | null;
}

export interface ReassignApprovalResult {
  ok: boolean;
  message: string;
}

interface ApprovalDeliveryUpdate {
  approverUserId: string | null;
  channelType: string | null;
  platformId: string | null;
  instance: string | null;
  platformMessageId: string | null;
}

const inFlightReassignments = new Map<string, Promise<unknown>>();

function channelTypeOf(userId: string): string {
  const idx = userId.indexOf(':');
  return idx < 0 ? '' : userId.slice(0, idx);
}

function parseApprovalPayload(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    return {};
  }
}

export async function getNotifiedApprovers(approvalId: string): Promise<string[]> {
  const rows = await getDb().all<{ approver_user_id: string }>(
    'SELECT approver_user_id FROM approval_reassignment_notified WHERE approval_id = ? ORDER BY notified_at',
    approvalId,
  );
  return rows.map((r) => r.approver_user_id);
}

export async function clearNotifiedApprovers(approvalId: string): Promise<void> {
  await getDb().run('DELETE FROM approval_reassignment_notified WHERE approval_id = ?', approvalId);
}

export function isReassignableApproval(approval: Pick<PendingApproval, 'action' | 'payload'>): boolean {
  if (approval.action === 'gateway_request' || approval.action === 'a2a_message_gate') return false;
  return parseApprovalPayload(approval.payload).pinnedApprover !== true;
}

async function recordNotifiedApprovers(approvalId: string, approverIds: string[]): Promise<void> {
  const now = new Date().toISOString();
  for (const userId of approverIds) {
    await getDb().run(
      `INSERT INTO approval_reassignment_notified (approval_id, approver_user_id, notified_at)
       VALUES (?, ?, ?)
       ON CONFLICT (approval_id, approver_user_id) DO NOTHING`,
      approvalId,
      userId,
      now,
    );
  }
}

async function updatePendingApprovalDelivery(
  approvalId: string,
  update: ApprovalDeliveryUpdate,
  expectedApproverUserId: string | null,
): Promise<boolean> {
  const result = await getDb().run(
    `UPDATE pending_approvals
        SET approver_user_id = ?,
            channel_type = ?,
            platform_id = ?,
            instance = ?,
            platform_message_id = ?
      WHERE approval_id = ?
        AND status = 'pending'
        AND COALESCE(approver_user_id, '') = ?`,
    update.approverUserId,
    update.channelType,
    update.platformId,
    update.instance,
    update.platformMessageId,
    approvalId,
    expectedApproverUserId ?? '',
  );
  return result.changes > 0;
}

async function bindReassignedMessageId(
  approvalId: string,
  messageId: string,
  expectedApproverUserId: string,
): Promise<boolean> {
  const result = await getDb().run(
    "UPDATE pending_approvals SET platform_message_id = ? WHERE approval_id = ? AND status = 'pending' AND approver_user_id = ?",
    messageId,
    approvalId,
    expectedApproverUserId,
  );
  return result.changes > 0;
}

export async function getPendingApprovalsForAgentGroup(agentGroupId: string): Promise<PendingApproval[]> {
  const rows = await getDb().all<PendingApproval>(
    `SELECT pa.*
       FROM pending_approvals pa
       LEFT JOIN sessions s ON s.id = pa.session_id
      WHERE pa.status = 'pending'
        AND COALESCE(pa.agent_group_id, s.agent_group_id) = ?
      ORDER BY pa.created_at DESC`,
    agentGroupId,
  );
  return rows.filter(isReassignableApproval);
}

/**
 * Re-deliver a pending approval card to another eligible admin.
 * Serialized per approvalId so overlapping calls cannot interleave claims,
 * deliveries, message bindings, or rollbacks.
 */
export async function reassignApproval(opts: ReassignApprovalOptions): Promise<ReassignApprovalResult> {
  const prev = inFlightReassignments.get(opts.approvalId) ?? Promise.resolve();
  const run = prev.then(
    () => reassignApprovalInner(opts),
    () => reassignApprovalInner(opts),
  );
  inFlightReassignments.set(opts.approvalId, run);
  try {
    return await run;
  } finally {
    if (inFlightReassignments.get(opts.approvalId) === run) {
      inFlightReassignments.delete(opts.approvalId);
    }
  }
}

async function reassignApprovalInner(opts: ReassignApprovalOptions): Promise<ReassignApprovalResult> {
  const { approvalId, toUserId, agentGroupId } = opts;
  const approval = await getPendingApproval(approvalId);
  if (!approval) return { ok: false, message: `Approval not found: ${approvalId}` };
  if (approval.status !== 'pending') {
    return { ok: false, message: `Approval ${approvalId} is already ${approval.status}` };
  }

  // Gateway approvals carry provider-owned presentation and policy constraints
  // managed by gateway-approval-coordinator; do not override them here.
  if (approval.action === 'gateway_request') {
    return {
      ok: false,
      message: `Approval ${approvalId} is gateway-managed and cannot be reassigned via generic approval reassignment.`,
    };
  }

  // Policy-pinned approvals (e.g. a2a_message_gate) require a specific approver.
  const parsedPayload = parseApprovalPayload(approval.payload);
  const isPolicyPinned = approval.action === 'a2a_message_gate' || parsedPayload.pinnedApprover === true;
  if (isPolicyPinned && (!toUserId || toUserId !== approval.approver_user_id)) {
    return {
      ok: false,
      message: `Approval ${approvalId} is bound to policy approver ${approval.approver_user_id ?? '(unknown)'} and cannot be reassigned to another admin.`,
    };
  }

  const resolvedGroupId =
    approval.agent_group_id ??
    (approval.session_id ? ((await getSession(approval.session_id))?.agent_group_id ?? null) : null);

  const recordedNotified = await getNotifiedApprovers(approvalId);
  const alreadyNotified =
    approval.approver_user_id && !recordedNotified.includes(approval.approver_user_id)
      ? [...recordedNotified, approval.approver_user_id]
      : recordedNotified;

  let targetUserId: string;
  let messagingGroup: MessagingGroup;

  if (toUserId) {
    const isEligible =
      isPolicyPinned && toUserId === approval.approver_user_id
        ? true
        : resolvedGroupId
          ? await hasAdminPrivilege(toUserId, resolvedGroupId)
          : (await isOwner(toUserId)) || (await isGlobalAdmin(toUserId));
    if (!isEligible) {
      return { ok: false, message: `User ${toUserId} does not have admin privilege for this approval.` };
    }

    const sameChannelInstance =
      approval.instance && approval.channel_type && channelTypeOf(toUserId) === approval.channel_type
        ? { instance: approval.instance }
        : undefined;
    const dm = await ensureUserDm(toUserId, sameChannelInstance);
    if (!dm) return { ok: false, message: `No DM channel found for ${toUserId}.` };
    targetUserId = toUserId;
    messagingGroup = dm;
  } else {
    const approvers = await pickApprover(resolvedGroupId);
    if (approvers.length === 0) return { ok: false, message: 'No owner or admin configured to approve.' };

    const excludeSet = new Set(alreadyNotified);
    const remaining = approvers.filter((id) => !excludeSet.has(id));
    const originChannelType = approval.channel_type ?? '';
    const target = await pickApprovalDelivery(remaining, originChannelType, approval.instance ?? undefined);
    if (!target) {
      return {
        ok: false,
        message: `No reachable admin remaining. Already notified: ${alreadyNotified.join(', ') || '(none)'}`,
      };
    }
    targetUserId = target.userId;
    messagingGroup = target.messagingGroup;
  }

  const adapter = getDeliveryAdapter();
  if (!adapter) return { ok: false, message: 'No delivery adapter available.' };

  let options: RawOption[] = [];
  try {
    options = JSON.parse(approval.options_json) as RawOption[];
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    options = FALLBACK_APPROVAL_OPTIONS;
  }

  let question: string;
  if (approval.question) {
    if (approval.question.startsWith('[Reassigned]')) {
      question = approval.question;
    } else {
      const prefixed = `[Reassigned]\n\n${approval.question}`;
      question = cardQuestionTooLong(approval.title, prefixed) ? approval.question : prefixed;
    }
  } else {
    question = `[Reassigned] ${approval.title}`;
  }

  const claimed = await updatePendingApprovalDelivery(
    approvalId,
    {
      approverUserId: targetUserId,
      channelType: messagingGroup.channel_type,
      platformId: messagingGroup.platform_id,
      instance: messagingGroup.instance ?? null,
      platformMessageId: null,
    },
    approval.approver_user_id,
  );
  if (!claimed) {
    return { ok: false, message: `Approval ${approvalId} changed concurrently and could not be reassigned.` };
  }

  try {
    const platformMessageId = await adapter.deliver(
      messagingGroup.channel_type,
      messagingGroup.platform_id,
      null,
      'chat-sdk',
      JSON.stringify({
        type: 'ask_question',
        questionId: approvalId,
        title: approval.title,
        question,
        options,
      }),
      undefined,
      messagingGroup.instance,
    );
    if (platformMessageId) {
      await bindReassignedMessageId(approvalId, platformMessageId, targetUserId);
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- channel delivery adapters throw heterogeneous transport errors; roll back and return a clean result
  } catch (err) {
    log.error('Failed to deliver reassigned approval card', { approvalId, targetUserId, err });
    await updatePendingApprovalDelivery(
      approvalId,
      {
        approverUserId: approval.approver_user_id,
        channelType: approval.channel_type,
        platformId: approval.platform_id,
        instance: approval.instance,
        platformMessageId: approval.platform_message_id,
      },
      targetUserId,
    );
    const reason =
      err instanceof CardTooLongError ? err.message : `Could not deliver approval card to ${targetUserId}.`;
    return { ok: false, message: reason };
  }

  await recordNotifiedApprovers(approvalId, [...alreadyNotified, targetUserId]);

  log.info('Approval reassigned', { approvalId, targetUserId, agentGroupId });
  return { ok: true, message: `Approval ${approvalId} reassigned to ${targetUserId}.` };
}
