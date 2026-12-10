import { PENDING_APPROVAL_STATUSES } from '../../types.js';
import { registerResource } from '../crud.js';
import { reassignApproval } from '../../modules/approvals/index.js';

registerResource({
  name: 'approval',
  plural: 'approvals',
  table: 'pending_approvals',
  description:
    'Pending approval — in-flight approval cards waiting for an admin response. Created by registered modules or the selected gateway. Rows are deleted after the admin approves/rejects or the request expires.',
  idColumn: 'approval_id',
  columns: [
    {
      name: 'approval_id',
      type: 'string',
      description: 'Unique approval identifier (also used as the card questionId).',
    },
    {
      name: 'session_id',
      type: 'string',
      description: 'Session that requested the approval. May be null for gateway-owned approvals.',
    },
    {
      name: 'request_id',
      type: 'string',
      description: 'Original provider request identifier or the same value as approval_id.',
    },
    {
      name: 'action',
      type: 'string',
      description: 'Action type — matches a registered module or gateway response handler.',
    },
    { name: 'payload', type: 'json', description: 'JSON payload carried through to the approval handler.' },
    { name: 'created_at', type: 'string', description: 'Auto-set.' },
    { name: 'agent_group_id', type: 'string', description: 'Originating agent group.' },
    { name: 'channel_type', type: 'string', description: 'Channel the approval card was delivered on.' },
    { name: 'platform_id', type: 'string', description: 'Platform chat ID the card was delivered to.' },
    {
      name: 'platform_message_id',
      type: 'string',
      description: 'Platform message ID of the delivered card (for editing on expiry).',
    },
    { name: 'expires_at', type: 'string', description: 'When this approval expires, if provider-gated.' },
    {
      name: 'status',
      type: 'string',
      description:
        'Current status. awaiting_reason means the admin chose "Reject with reason…" and the reply is still pending.',
      enum: [...PENDING_APPROVAL_STATUSES],
    },
    { name: 'title', type: 'string', description: 'Card title shown to the admin.' },
    { name: 'options_json', type: 'json', description: 'Card button options as JSON array.' },
    {
      name: 'notified_approver_ids',
      type: 'json',
      description: 'JSON array of user IDs that have already been sent a card for this approval.',
    },
  ],
  operations: { list: 'open', get: 'open' },
  customOperations: {
    reassign: {
      access: 'open',
      description:
        'Re-deliver a pending approval card to the next available admin (skipping already-notified ones), or to a specific admin with --to.',
      args: [
        { name: 'id', type: 'string', description: 'Approval ID to reassign.', required: true },
        {
          name: 'to',
          type: 'string',
          description: 'Specific user ID to reassign to (optional; auto-picks next admin if omitted).',
        },
      ],
      async handler(args) {
        const approvalId = args.id as string | undefined;
        if (!approvalId) throw new Error('--id is required');
        const toUserId = args.to as string | undefined;
        const result = await reassignApproval({ approvalId, toUserId });
        if (!result.ok) throw new Error(result.message);
        return { message: result.message };
      },
    },
  },
});
