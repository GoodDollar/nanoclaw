/**
 * Approval reassignment module — self-registers:
 *   1. Module DB migration (`module:approval-reassignment:notified-approvers`)
 *   2. CLI command (`ncl approvals reassign --id <id> [--to <user-id>]`)
 *   3. Host delivery action (`reassign_approval`) for container MCP calls
 */
import { normalizeArgs } from '../../cli/args.js';
import { getResource, validateArgs, type ColumnDef, type CustomOperation } from '../../cli/crud.js';
import { renderVerbHelp } from '../../cli/help-render.js';
import { register } from '../../cli/registry.js';
// Ensure the `approvals` ResourceDef exists before attaching the `reassign` customOperation.
import '../../cli/resources/approvals.js';
import { registerMigration } from '../../db/migrations/index.js';
import { getPendingApproval, getSession } from '../../db/sessions.js';
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/index.js';
import { log } from '../../log.js';
import { notifyAgent, registerApprovalResolvedHandler } from '../approvals/primitive.js';
import { clearNotifiedApprovers, getPendingApprovalsForAgentGroup, reassignApproval } from './reassign.js';

export {
  clearNotifiedApprovers,
  getNotifiedApprovers,
  getPendingApprovalsForAgentGroup,
  isReassignableApproval,
  reassignApproval,
} from './reassign.js';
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

registerApprovalResolvedHandler(async ({ approval }) => {
  await clearNotifiedApprovers(approval.approval_id);
});

const REASSIGN_ARGS: ColumnDef[] = [
  { name: 'id', type: 'string', description: 'Approval ID to reassign.', required: true },
  {
    name: 'to',
    type: 'string',
    description: 'Specific admin user ID to reassign to (auto-picks next un-notified admin if omitted).',
  },
];

const REASSIGN_OP: CustomOperation = {
  access: 'open',
  description:
    'Re-deliver a pending approval card to the next available admin (skipping already-notified ones), or to a specific admin with --to.',
  args: REASSIGN_ARGS,
  examples: ['ncl approvals reassign --id appr-123', 'ncl approvals reassign --id appr-123 --to telegram:456'],
  async handler(args) {
    const id = typeof args.id === 'string' && args.id.trim() ? args.id.trim() : undefined;
    if (!id) throw new Error('--id is required');
    const to = typeof args.to === 'string' && args.to.trim() ? args.to.trim() : undefined;
    const result = await reassignApproval({ approvalId: id, toUserId: to });
    if (!result.ok) throw new Error(result.message);
    return { message: result.message };
  },
};

const approvalsResource = getResource('approvals');
if (approvalsResource) {
  approvalsResource.customOperations = { ...approvalsResource.customOperations, reassign: REASSIGN_OP };
}

register({
  name: 'approvals-reassign',
  action: 'approvals.reassign',
  resource: 'approvals',
  access: REASSIGN_OP.access,
  description: REASSIGN_OP.description,
  parseArgs: (raw) => {
    try {
      return validateArgs(REASSIGN_ARGS, normalizeArgs(raw));
    } catch (e) {
      const usage = approvalsResource ? renderVerbHelp(approvalsResource, 'reassign') : undefined;
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(usage ? `${msg}\n\n${usage}` : msg, { cause: e });
    }
  },
  handler: (args, ctx) => REASSIGN_OP.handler(args, ctx),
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
