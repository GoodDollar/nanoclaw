/**
 * Approvals module — admin approval primitive + response plumbing.
 *
 * Default-tier module. Ships with main. Other modules depend on it by
 * importing `requestApproval` / `registerApprovalHandler` from this module.
 *
 * Registers:
 *   - A response handler that claims pending_approvals rows and dispatches
 *     to whatever module registered for the row's `action` string. Also
 *     dispatches only generic module approvals.
 *   - A message-interceptor (via ./reason-capture.js) that captures an admin's
 *     one-line reply after they click "Reject with reason…".
 *
 * Exposes `sweepAwaitingReasonRejects` for the host sweep to finalize ghosted
 * reject-with-reason holds (re-exported here, which also loads reason-capture
 * so its interceptor registers).
 *
 * Self-mod flows (install_packages, add_mcp_server) moved out to
 * `src/modules/self-mod/` in PR #7 — they now register delivery actions
 * + approval handlers via this module's public API.
 */
import { getPendingApproval, getPendingApprovalsForAgentGroup, getSession } from '../../db/sessions.js';
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/index.js';
import { log } from '../../log.js';
import { registerResponseHandler } from '../../response-registry.js';
import { notifyAgent, reassignApproval } from './primitive.js';
import { handleApprovalsResponse } from './response-handler.js';

// Public API re-exports so consumers import from the module root.
export { requestApproval, registerApprovalHandler, notifyAgent, reassignApproval } from './primitive.js';
export type {
  ApprovalHandler,
  ApprovalHandlerContext,
  RequestApprovalOptions,
  ReassignApprovalOptions,
  ReassignApprovalResult,
} from './primitive.js';
// Host-sweep hook for ghosted "Reject with reason…" holds. The re-export also
// loads reason-capture.js, registering its message-interceptor on import.
export { sweepAwaitingReasonRejects } from './reason-capture.js';

registerResponseHandler(handleApprovalsResponse);

// Delivery action: agent-initiated approval reassignment.
// The container writes { action: 'reassign_approval', approval_id, to_user_id? }
// to messages_out. The host picks it up here and re-delivers the card.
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

    const toUserId = content.to_user_id as string | undefined;
    const result = await reassignApproval({ approvalId, toUserId, agentGroupId: session.agent_group_id });
    await notifyAgent(session, result.message);
  },
  unguarded('re-delivers an existing approval card to another eligible admin; enforces same-group ownership'),
);
