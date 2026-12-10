/**
 * Tests for reassignApproval — re-deliver a pending approval card to the
 * next available admin, skipping already-notified ones.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelAdapter } from '../../channels/adapter.js';
import {
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from '../../channels/channel-registry.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { createSession, createPendingApproval, getPendingApproval, getSession } from '../../db/sessions.js';
import { upsertUser } from '../permissions/db/users.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { getDeliveryAction, setDeliveryAdapter } from '../../delivery.js';
import { armReasonCapture } from './reason-capture.js';
import './index.js';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: path.join(os.tmpdir(), 'nanoclaw-test-reassign-approval') };
});

const TEST_DIR = path.join(os.tmpdir(), 'nanoclaw-test-reassign-approval');

function now(): string {
  return new Date().toISOString();
}

interface DeliveredCall {
  channelType: string;
  platformId: string;
  threadId: string | null;
  kind: string;
  content: string;
  instance?: string;
}

async function mountMockAdapter(
  channelType: string,
  options: { failDelivery?: boolean } = {},
): Promise<{ delivered: DeliveredCall[] }> {
  const delivered: DeliveredCall[] = [];
  const adapter: ChannelAdapter = {
    name: channelType,
    channelType,
    supportsThreads: false,
    async setup() {},
    async teardown() {},
    isConnected() {
      return true;
    },
    async deliver(_platformId, _threadId, _message) {
      return `msg-${Date.now()}`;
    },
    async setTyping() {},
  };
  registerChannelAdapter(channelType, { factory: () => adapter });
  await initChannelAdapters(() => ({
    conversations: [],
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  }));

  setDeliveryAdapter({
    async deliver(ct, platformId, threadId, kind, content, _media, instance) {
      if (options.failDelivery) throw new Error('simulated delivery failure');
      delivered.push({ channelType: ct, platformId, threadId, kind, content, instance });
      return `pm-${delivered.length}`;
    },
  });

  return { delivered };
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);

  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
  await createSession({
    id: 'sess-1',
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: now(),
    created_at: now(),
  });
});

afterEach(async () => {
  await teardownChannelAdapters();
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('reassignApproval', () => {
  it('returns error for unknown approval id', async () => {
    const { reassignApproval } = await import('./primitive.js');
    const result = await reassignApproval({ approvalId: 'no-such-approval' });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/not found/i);
  });

  it('returns error for already-resolved approval', async () => {
    const { reassignApproval } = await import('./primitive.js');
    await createPendingApproval({
      approval_id: 'appr-done',
      session_id: 'sess-1',
      request_id: 'appr-done',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Install',
      options_json: '[]',
      status: 'approved',
    });

    const result = await reassignApproval({ approvalId: 'appr-done' });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/already approved/i);
  });

  it('returns error when no admins are configured', async () => {
    const { reassignApproval } = await import('./primitive.js');
    await createPendingApproval({
      approval_id: 'appr-1',
      session_id: 'sess-1',
      request_id: 'appr-1',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Install',
      options_json: '[]',
    });

    const result = await reassignApproval({ approvalId: 'appr-1' });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/no owner or admin/i);
  });

  it('auto-picks next admin skipping already-notified, updates notified_approver_ids', async () => {
    await mountMockAdapter('telegram');
    await upsertUser({ id: 'telegram:111', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:222', kind: 'telegram', display_name: null, created_at: now() });
    await grantRole({
      user_id: 'telegram:111',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });
    await grantRole({
      user_id: 'telegram:222',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    await createPendingApproval({
      approval_id: 'appr-2',
      session_id: 'sess-1',
      agent_group_id: 'ag-1',
      request_id: 'appr-2',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Install',
      options_json: JSON.stringify([
        { label: 'Approve', value: 'approve' },
        { label: 'Reject', value: 'reject' },
      ]),
      notified_approver_ids: JSON.stringify(['telegram:111']),
    });

    const { reassignApproval } = await import('./primitive.js');
    const result = await reassignApproval({ approvalId: 'appr-2' });
    expect(result.ok).toBe(true);
    expect(result.message).toContain('telegram:222');

    // notified list should now include both
    const updated = await getPendingApproval('appr-2');
    const notified = JSON.parse(updated!.notified_approver_ids!);
    expect(notified).toContain('telegram:111');
    expect(notified).toContain('telegram:222');
  });

  it('returns error when all admins have already been notified', async () => {
    await mountMockAdapter('telegram');
    await upsertUser({ id: 'telegram:111', kind: 'telegram', display_name: null, created_at: now() });
    await grantRole({
      user_id: 'telegram:111',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    await createPendingApproval({
      approval_id: 'appr-3',
      session_id: 'sess-1',
      agent_group_id: 'ag-1',
      request_id: 'appr-3',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Install',
      options_json: '[]',
      notified_approver_ids: JSON.stringify(['telegram:111']),
    });

    const { reassignApproval } = await import('./primitive.js');
    const result = await reassignApproval({ approvalId: 'appr-3' });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/no reachable admin remaining/i);
  });

  it('reassigns to explicit toUserId when provided', async () => {
    await mountMockAdapter('telegram');
    await upsertUser({ id: 'telegram:111', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:333', kind: 'telegram', display_name: null, created_at: now() });
    await grantRole({
      user_id: 'telegram:111',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });
    await grantRole({
      user_id: 'telegram:333',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    await createPendingApproval({
      approval_id: 'appr-4',
      session_id: 'sess-1',
      agent_group_id: 'ag-1',
      request_id: 'appr-4',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Install',
      options_json: JSON.stringify([
        { label: 'Approve', value: 'approve' },
        { label: 'Reject', value: 'reject' },
      ]),
      notified_approver_ids: JSON.stringify(['telegram:111']),
    });

    const { reassignApproval } = await import('./primitive.js');
    const result = await reassignApproval({ approvalId: 'appr-4', toUserId: 'telegram:333' });
    expect(result.ok).toBe(true);
    expect(result.message).toContain('telegram:333');

    const updated = await getPendingApproval('appr-4');
    expect(updated?.approver_user_id).toBe('telegram:333');
  });

  it('returns error when explicit toUserId is not an admin', async () => {
    await upsertUser({ id: 'telegram:stranger', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:admin', kind: 'telegram', display_name: null, created_at: now() });
    await grantRole({
      user_id: 'telegram:admin',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    await createPendingApproval({
      approval_id: 'appr-5',
      session_id: 'sess-1',
      agent_group_id: 'ag-1',
      request_id: 'appr-5',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Install',
      options_json: '[]',
    });

    const { reassignApproval } = await import('./primitive.js');
    const result = await reassignApproval({ approvalId: 'appr-5', toUserId: 'telegram:stranger' });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/does not have admin privilege/i);
  });

  it('resolves scoped admins via session.agent_group_id when approval.agent_group_id is null', async () => {
    await mountMockAdapter('telegram');
    await upsertUser({ id: 'telegram:scoped1', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:scoped2', kind: 'telegram', display_name: null, created_at: now() });
    await grantRole({
      user_id: 'telegram:scoped1',
      role: 'admin',
      agent_group_id: 'ag-1',
      granted_by: null,
      granted_at: now(),
    });
    await grantRole({
      user_id: 'telegram:scoped2',
      role: 'admin',
      agent_group_id: 'ag-1',
      granted_by: null,
      granted_at: now(),
    });

    await createPendingApproval({
      approval_id: 'appr-scoped',
      session_id: 'sess-1',
      agent_group_id: null,
      request_id: 'appr-scoped',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Install jq',
      question: 'Agent wants to install apt package: jq',
      options_json: '[]',
      approver_user_id: 'telegram:scoped1',
      notified_approver_ids: JSON.stringify(['telegram:scoped1']),
    });

    const { reassignApproval } = await import('./primitive.js');
    const autoResult = await reassignApproval({ approvalId: 'appr-scoped' });
    expect(autoResult.ok).toBe(true);
    expect(autoResult.message).toContain('telegram:scoped2');

    // Explicit reassignment back to scoped1 also succeeds via session fallback
    const explicitResult = await reassignApproval({ approvalId: 'appr-scoped', toUserId: 'telegram:scoped1' });
    expect(explicitResult.ok).toBe(true);
    expect(explicitResult.message).toContain('telegram:scoped1');
  });

  it('preserves approval.question on the reassigned card and updates delivery address for reject-with-reason', async () => {
    const { delivered } = await mountMockAdapter('telegram');
    await upsertUser({ id: 'telegram:111', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:222', kind: 'telegram', display_name: null, created_at: now() });
    await grantRole({
      user_id: 'telegram:111',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });
    await grantRole({
      user_id: 'telegram:222',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    await createPendingApproval({
      approval_id: 'appr-body',
      session_id: 'sess-1',
      agent_group_id: 'ag-1',
      request_id: 'appr-body',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      channel_type: 'telegram',
      platform_id: '111',
      instance: 'telegram',
      title: 'Install packages',
      question: 'Install npm packages: lodash, zod',
      options_json: '[]',
      approver_user_id: 'telegram:111',
      notified_approver_ids: JSON.stringify(['telegram:111']),
    });

    const { reassignApproval } = await import('./primitive.js');
    const result = await reassignApproval({ approvalId: 'appr-body' });
    expect(result.ok).toBe(true);
    expect(delivered).toHaveLength(1);
    const card = JSON.parse(delivered[0].content) as { title: string; question: string };
    expect(card.title).toBe('Install packages');
    expect(card.question).toContain('Install npm packages: lodash, zod');
    expect(card.question.startsWith('[Reassigned]')).toBe(true);

    const updated = await getPendingApproval('appr-body');
    expect(updated?.approver_user_id).toBe('telegram:222');
    expect(updated?.platform_id).toBe('222');
    expect(updated?.channel_type).toBe('telegram');
    expect(updated?.platform_message_id).toBe('pm-1');

    // Reject-with-reason after reassignment must prompt the NEW admin's DM (222), not the original (111)
    const session = (await getSession('sess-1'))!;
    const armed = await armReasonCapture(updated!, session, 'telegram:222');
    expect(armed).toBe(true);
    expect(delivered).toHaveLength(2);
    expect(delivered[1].platformId).toBe('222');
  });

  it('skips approver_user_id when notified_approver_ids is null on legacy rows', async () => {
    await mountMockAdapter('telegram');
    await upsertUser({ id: 'telegram:111', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:222', kind: 'telegram', display_name: null, created_at: now() });
    await grantRole({
      user_id: 'telegram:111',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });
    await grantRole({
      user_id: 'telegram:222',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    await createPendingApproval({
      approval_id: 'appr-legacy',
      session_id: 'sess-1',
      agent_group_id: 'ag-1',
      request_id: 'appr-legacy',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Legacy',
      options_json: '[]',
      approver_user_id: 'telegram:111',
      notified_approver_ids: null,
    });

    const { reassignApproval } = await import('./primitive.js');
    const result = await reassignApproval({ approvalId: 'appr-legacy' });
    expect(result.ok).toBe(true);
    expect(result.message).toContain('telegram:222');
  });

  it('rolls back DB state when card delivery fails', async () => {
    await mountMockAdapter('telegram', { failDelivery: true });
    await upsertUser({ id: 'telegram:111', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:222', kind: 'telegram', display_name: null, created_at: now() });
    await grantRole({
      user_id: 'telegram:111',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });
    await grantRole({
      user_id: 'telegram:222',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    await createPendingApproval({
      approval_id: 'appr-fail',
      session_id: 'sess-1',
      agent_group_id: 'ag-1',
      request_id: 'appr-fail',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      channel_type: 'telegram',
      platform_id: '111',
      platform_message_id: 'pm-orig',
      title: 'Install',
      options_json: '[]',
      approver_user_id: 'telegram:111',
      notified_approver_ids: JSON.stringify(['telegram:111']),
    });

    const { reassignApproval } = await import('./primitive.js');
    const result = await reassignApproval({ approvalId: 'appr-fail' });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/could not deliver/i);

    const row = await getPendingApproval('appr-fail');
    expect(row?.approver_user_id).toBe('telegram:111');
    expect(row?.platform_id).toBe('111');
    expect(row?.platform_message_id).toBe('pm-orig');
    expect(JSON.parse(row!.notified_approver_ids!)).toEqual(['telegram:111']);
  });

  it('rejects reassigning policy-pinned approvals (a2a_message_gate and pinnedApprover) to another admin', async () => {
    await mountMockAdapter('telegram');
    await upsertUser({ id: 'telegram:policy', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:admin2', kind: 'telegram', display_name: null, created_at: now() });
    await grantRole({
      user_id: 'telegram:admin2',
      role: 'admin',
      agent_group_id: 'ag-1',
      granted_by: null,
      granted_at: now(),
    });

    await createPendingApproval({
      approval_id: 'appr-a2a',
      session_id: 'sess-1',
      agent_group_id: 'ag-1',
      request_id: 'appr-a2a',
      action: 'a2a_message_gate',
      payload: '{}',
      created_at: now(),
      title: 'A2A Gate',
      options_json: '[]',
      approver_user_id: 'telegram:policy',
      notified_approver_ids: JSON.stringify(['telegram:policy']),
    });

    await createPendingApproval({
      approval_id: 'appr-gw-pinned',
      session_id: null,
      agent_group_id: 'ag-1',
      request_id: 'req-gw-pinned',
      action: 'gateway_request',
      payload: JSON.stringify({ gatewayProvider: 'onecli', pinnedApprover: true }),
      created_at: now(),
      title: 'Gateway Pinned',
      options_json: '[]',
      approver_user_id: 'telegram:policy',
      notified_approver_ids: JSON.stringify(['telegram:policy']),
    });

    const { reassignApproval } = await import('./primitive.js');
    const r1 = await reassignApproval({ approvalId: 'appr-a2a' });
    expect(r1.ok).toBe(false);
    expect(r1.message).toMatch(/policy approver/i);

    const r2 = await reassignApproval({ approvalId: 'appr-a2a', toUserId: 'telegram:admin2' });
    expect(r2.ok).toBe(false);
    expect(r2.message).toMatch(/policy approver/i);

    const r3 = await reassignApproval({ approvalId: 'appr-gw-pinned', toUserId: 'telegram:admin2' });
    expect(r3.ok).toBe(false);
    expect(r3.message).toMatch(/policy approver/i);
  });

  it('preserves requirePresentation on reassigned gateway approval cards', async () => {
    const { delivered } = await mountMockAdapter('telegram');
    await upsertUser({ id: 'telegram:111', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:222', kind: 'telegram', display_name: null, created_at: now() });
    await grantRole({
      user_id: 'telegram:111',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });
    await grantRole({
      user_id: 'telegram:222',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    await createPendingApproval({
      approval_id: 'appr-gw-pres',
      session_id: null,
      agent_group_id: 'ag-1',
      request_id: 'req-gw-pres',
      action: 'gateway_request',
      payload: JSON.stringify({ gatewayProvider: 'onecli', requirePresentation: true }),
      created_at: now(),
      title: 'Credentials Request',
      question: 'Allow API key access?',
      options_json: '[]',
      approver_user_id: 'telegram:111',
      notified_approver_ids: JSON.stringify(['telegram:111']),
    });

    const { reassignApproval } = await import('./primitive.js');
    const res = await reassignApproval({ approvalId: 'appr-gw-pres' });
    expect(res.ok).toBe(true);
    expect(delivered).toHaveLength(1);
    const card = JSON.parse(delivered[0].content) as { requirePresentation?: boolean };
    expect(card.requirePresentation).toBe(true);
  });

  it('serializes concurrent reassignments on the same approval without losing history or binding stale message IDs', async () => {
    await mountMockAdapter('telegram');
    await upsertUser({ id: 'telegram:111', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:222', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:333', kind: 'telegram', display_name: null, created_at: now() });
    for (const id of ['telegram:111', 'telegram:222', 'telegram:333']) {
      await grantRole({ user_id: id, role: 'admin', agent_group_id: null, granted_by: null, granted_at: now() });
    }

    let callNum = 0;
    setDeliveryAdapter({
      async deliver(_ct, platformId) {
        callNum++;
        const myCall = callNum;
        await new Promise((r) => setTimeout(r, myCall === 1 ? 30 : 5));
        return `pm-${platformId}-${myCall}`;
      },
    });

    await createPendingApproval({
      approval_id: 'appr-concurrent',
      session_id: 'sess-1',
      agent_group_id: 'ag-1',
      request_id: 'appr-concurrent',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Concurrent',
      options_json: '[]',
      approver_user_id: 'telegram:111',
      notified_approver_ids: JSON.stringify(['telegram:111']),
    });

    const { reassignApproval } = await import('./primitive.js');
    const [r1, r2] = await Promise.all([
      reassignApproval({ approvalId: 'appr-concurrent', toUserId: 'telegram:222' }),
      reassignApproval({ approvalId: 'appr-concurrent', toUserId: 'telegram:333' }),
    ]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);

    const row = await getPendingApproval('appr-concurrent');
    expect(row?.approver_user_id).toBe('telegram:333');
    expect(row?.platform_message_id).toBe('pm-333-2');
    expect(JSON.parse(row!.notified_approver_ids!)).toEqual(
      expect.arrayContaining(['telegram:111', 'telegram:222', 'telegram:333']),
    );
  });
});

describe('reassign_approval delivery action guard', () => {
  it('auto-selects the session/group pending approval when approval_id is omitted', async () => {
    await mountMockAdapter('telegram');
    await upsertUser({ id: 'telegram:111', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:222', kind: 'telegram', display_name: null, created_at: now() });
    await grantRole({
      user_id: 'telegram:111',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });
    await grantRole({
      user_id: 'telegram:222',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    await createPendingApproval({
      approval_id: 'appr-auto-id',
      session_id: 'sess-1',
      request_id: 'appr-auto-id',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Install curl',
      options_json: '[]',
      approver_user_id: 'telegram:111',
      notified_approver_ids: JSON.stringify(['telegram:111']),
    });

    const handler = getDeliveryAction('reassign_approval');
    const sess1 = (await getSession('sess-1'))!;
    await handler!({ action: 'reassign_approval' }, sess1);

    const updated = await getPendingApproval('appr-auto-id');
    expect(updated?.approver_user_id).toBe('telegram:222');
  });
  it('blocks cross-group reassignment and fails closed when session_id is null without matching group', async () => {
    await mountMockAdapter('telegram');
    await upsertUser({ id: 'telegram:111', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:222', kind: 'telegram', display_name: null, created_at: now() });
    await grantRole({
      user_id: 'telegram:111',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });
    await grantRole({
      user_id: 'telegram:222',
      role: 'admin',
      agent_group_id: null,
      granted_by: null,
      granted_at: now(),
    });

    await createAgentGroup({ id: 'ag-other', name: 'Other', folder: 'other', agent_provider: null, created_at: now() });
    await createSession({
      id: 'sess-other',
      agent_group_id: 'ag-other',
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: now(),
      created_at: now(),
    });

    // Approval owned by ag-other
    await createPendingApproval({
      approval_id: 'appr-other-group',
      session_id: 'sess-other',
      request_id: 'appr-other-group',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Other group',
      options_json: '[]',
      approver_user_id: 'telegram:111',
      notified_approver_ids: JSON.stringify(['telegram:111']),
    });

    // Gateway-like approval with session_id = null and agent_group_id = null
    await createPendingApproval({
      approval_id: 'appr-null-session',
      session_id: null,
      agent_group_id: null,
      request_id: 'appr-null-session',
      action: 'gateway_request',
      payload: '{}',
      created_at: now(),
      title: 'Gateway',
      options_json: '[]',
      approver_user_id: 'telegram:111',
      notified_approver_ids: JSON.stringify(['telegram:111']),
    });

    const handler = getDeliveryAction('reassign_approval');
    expect(handler).toBeDefined();

    const sess1 = (await getSession('sess-1'))!;

    await handler!({ action: 'reassign_approval', approval_id: 'appr-other-group' }, sess1);
    expect((await getPendingApproval('appr-other-group'))?.approver_user_id).toBe('telegram:111');

    await handler!({ action: 'reassign_approval', approval_id: 'appr-null-session' }, sess1);
    expect((await getPendingApproval('appr-null-session'))?.approver_user_id).toBe('telegram:111');
  });
});
