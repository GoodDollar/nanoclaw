/**
 * Approval reassignment module — self-registers:
 *   1. Module DB migration (`module:approval-reassignment:notified-approvers`)
 *   2. CLI command (`ncl approvals reassign --id <id> [--to <user-id>]`)
 *   3. Host delivery action (`reassign_approval`) for container MCP calls
 */
import { normalizeArgs } from '../../cli/args.js';
import { register } from '../../cli/registry.js';
import { registerMigration } from '../../db/migrations/index.js';
import { getPendingApproval, getSession } from '../../db/sessions.js';
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/index.js';
import { log } from '../../log.js';
import { notifyAgent } from '../approvals/primitive.js';
import { getPendingApprovalsForAgentGroup, reassignApproval } from './reassign.js';

export { getNotifiedApprovers, getPendingApprovalsForAgentGroup, reassignApproval } from './reassign.js';
export type { ReassignApprovalOptions, ReassignApprovalResult } from './reassign.js';

registerMigration({
  version: 1,
  name: 'module:approval-reassignment:notified-approvers',
  async up(db) {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS approval_reassignment_notified (
        approval_id      TEXT NOT NULL,
        approver_user_id TEXT NOT NULL,
        notified_at      TEXT NOT NULL,
        PRIMARY KEY (approval_id, approver_user_id)
      );
    `);
  },
});

register({
  name: 'approvals-reassign',
  action: 'approvals.reassign',
  resource: 'approvals',
  access: 'open',
  description:
    'Re-deliver a pending approval card to the next available admin (skipping already-notified ones), or to a specific admin with --to.',
  parseArgs: (raw) => {
    const args = normalizeArgs(raw);
    const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined;
    if (!id) throw new Error('--id is required');
    const to = typeof args.to === 'string' && args.to.trim() ? args.to.trim() : undefined;
    return { id, to };
  },
  async handler(args) {
    const result = await reassignApproval({ approvalId: args.id, toUserId: args.to });
    if (!result.ok) throw new Error(result.message);
    return { message: result.message };
  },
});

registerDeliveryAction(
  'reassign_approval',
  async (content, session) => {
    let approvalId =
      typeof content.approval_id === 'string' && content.approval_id.trim() ? content.approval_id.trim() : undefined;

    if (!approvalId) {
      const pending = await getPendingApprovalsForAgentGroup(session.agent_group_id);
      const sessionPending = pending.filter((a) => a.session_id === session.id);
      const candidates = sessionPending.length > 0 ? sessionPending : pending;
      if (candidates.length === 0) {
        await notifyAgent(session, 'reassign_approval failed: no pending approvals found for this agent group.');
        return;
      }
      if (candidates.length > 1) {
        const list = candidates.map((a) => `- ${a.approval_id}: ${a.title}`).join('\n');
        await notifyAgent(
          session,
          `reassign_approval failed: multiple pending approvals found. Specify approval_id:\n${list}`,
        );
        return;
      }
      approvalId = candidates[0].approval_id;
    }

    // Guard: the approval must belong to this session's agent group (fail closed).
    const approval = await getPendingApproval(approvalId);
    if (!approval) {
      await notifyAgent(session, `reassign_approval failed: approval not found: ${approvalId}`);
      return;
    }
    const approvalGroupId =
      approval.agent_group_id ??
      (approval.session_id ? ((await getSession(approval.session_id))?.agent_group_id ?? null) : null);
    if (!approvalGroupId || approvalGroupId !== session.agent_group_id) {
      await notifyAgent(
        session,
        `reassign_approval failed: approval ${approvalId} does not belong to this agent group.`,
      );
      log.warn('reassign_approval: cross-group attempt blocked', {
        sessionId: session.id,
        approvalId,
        approvalAgentGroupId: approvalGroupId,
      });
      return;
    }

    const toUserId =
      typeof content.to_user_id === 'string' && content.to_user_id.trim() ? content.to_user_id.trim() : undefined;
    const result = await reassignApproval({ approvalId, toUserId, agentGroupId: session.agent_group_id });
    await notifyAgent(session, result.message);
  },
  unguarded('re-delivers an existing approval card to another eligible admin; enforces same-group ownership'),
);
