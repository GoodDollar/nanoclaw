/**
 * Integration tests for the approval-reassignment skill module.
 *
 * Imports the real modules barrel (`../index.js`) so registration of the
 * module migration, `approvals-reassign` CLI command, and `reassign_approval`
 * delivery action are exercised end-to-end against the real core DB and
 * registries.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_CARD_QUESTION_LENGTH } from '../../channels/ask-question.js';
import type { ChannelAdapter } from '../../channels/adapter.js';
import {
  initChannelAdapters,
  registerChannelAdapter,
  teardownChannelAdapters,
} from '../../channels/channel-registry.js';
import { getResource } from '../../cli/crud.js';
import { dispatch } from '../../cli/dispatch.js';
import { lookup } from '../../cli/registry.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../../db/index.js';
import { createPendingApproval, createSession, getPendingApproval, getSession } from '../../db/sessions.js';
import { getDeliveryAction, setDeliveryAdapter } from '../../delivery.js';
import { notifyApprovalResolved } from '../approvals/primitive.js';
import { armReasonCapture } from '../approvals/reason-capture.js';
import { grantRole } from '../permissions/db/user-roles.js';
import { upsertUser } from '../permissions/db/users.js';
// Import the real modules barrel (exercises the skill's barrel wiring + migration registration).
import '../index.js';
import { getNotifiedApprovers, reassignApproval } from './reassign.js';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
}));

const TEST_DIR = path.join(os.tmpdir(), 'nanoclaw-test-approval-reassignment');

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: path.join(os.tmpdir(), 'nanoclaw-test-approval-reassignment') };
});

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
    async deliver() {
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
  // Default combined migration list — proves the module migration registered via the barrel.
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

describe('approval-reassignment barrel registration', () => {
  it('registers the delivery action, CLI command, and approvals customOperation through src/modules/index.ts', () => {
    expect(getDeliveryAction('reassign_approval')).toBeDefined();
    expect(lookup('approvals-reassign')).toBeDefined();
    expect(getResource('approvals')?.customOperations?.reassign).toBeDefined();
  });

  it('exposes approvals-reassign help, strict flag validation, and error handling through CLI dispatch', async () => {
    const help = await dispatch(
      { id: 'cli-help', command: 'approvals-reassign', args: { help: true } },
      { caller: 'host' },
    );
    expect(help.ok).toBe(true);
    if (help.ok) {
      expect(String(help.data)).toContain('--id');
      expect(String(help.data)).toContain('--to');
    }

    const unknownFlag = await dispatch(
      { id: 'cli-bad-flag', command: 'approvals-reassign', args: { id: 'appr-1', user: 'telegram:222' } },
      { caller: 'host' },
    );
    expect(unknownFlag.ok).toBe(false);
    if (!unknownFlag.ok) expect(unknownFlag.error.code).toBe('invalid-args');

    const resp = await dispatch(
      { id: 'cli-1', command: 'approvals-reassign', args: { id: 'missing-approval' } },
      { caller: 'host' },
    );
    expect(resp.ok).toBe(false);
    if (!resp.ok) expect(resp.error.message).toMatch(/not found/i);
  });
});

describe('reassignApproval', () => {
  it('returns error for unknown or already-resolved approvals', async () => {
    const missing = await reassignApproval({ approvalId: 'no-such-approval' });
    expect(missing.ok).toBe(false);
    expect(missing.message).toMatch(/not found/i);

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

    const resolved = await reassignApproval({ approvalId: 'appr-done' });
    expect(resolved.ok).toBe(false);
    expect(resolved.message).toMatch(/already approved/i);
  });

  it('auto-picks next admin skipping current and previously notified approvers, and errors when exhausted', async () => {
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
      approval_id: 'appr-auto',
      session_id: 'sess-1',
      request_id: 'appr-auto',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Install',
      options_json: '[]',
      approver_user_id: 'telegram:111',
    });

    const r1 = await reassignApproval({ approvalId: 'appr-auto' });
    expect(r1.ok).toBe(true);
    expect(r1.message).toContain('telegram:222');
    expect(await getNotifiedApprovers('appr-auto')).toEqual(expect.arrayContaining(['telegram:111', 'telegram:222']));

    const r2 = await reassignApproval({ approvalId: 'appr-auto' });
    expect(r2.ok).toBe(false);
    expect(r2.message).toMatch(/no reachable admin remaining/i);
  });

  it('resolves scoped admins via session.agent_group_id when approval.agent_group_id is null', async () => {
    await mountMockAdapter('telegram');
    await upsertUser({ id: 'telegram:scoped1', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:scoped2', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:stranger', kind: 'telegram', display_name: null, created_at: now() });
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
      question: 'Install apt package: jq',
      options_json: '[]',
      approver_user_id: 'telegram:scoped1',
    });

    const autoRes = await reassignApproval({ approvalId: 'appr-scoped' });
    expect(autoRes.ok).toBe(true);
    expect(autoRes.message).toContain('telegram:scoped2');

    const explicitRes = await reassignApproval({ approvalId: 'appr-scoped', toUserId: 'telegram:scoped1' });
    expect(explicitRes.ok).toBe(true);

    const denied = await reassignApproval({ approvalId: 'appr-scoped', toUserId: 'telegram:stranger' });
    expect(denied.ok).toBe(false);
    expect(denied.message).toMatch(/does not have admin privilege/i);
  });

  it('preserves approval.question and updates delivery address so reject-with-reason prompts the new admin', async () => {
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
    });

    const res = await reassignApproval({ approvalId: 'appr-body' });
    expect(res.ok).toBe(true);
    expect(delivered).toHaveLength(1);
    const card = JSON.parse(delivered[0].content) as { title: string; question: string };
    expect(card.title).toBe('Install packages');
    expect(card.question).toContain('Install npm packages: lodash, zod');
    expect(card.question.startsWith('[Reassigned]')).toBe(true);

    const updated = await getPendingApproval('appr-body');
    expect(updated?.approver_user_id).toBe('telegram:222');
    expect(updated?.platform_id).toBe('222');
    expect(updated?.platform_message_id).toBe('pm-1');

    const session = (await getSession('sess-1'))!;
    expect(await armReasonCapture(updated!, session, 'telegram:222')).toBe(true);
    expect(delivered).toHaveLength(2);
    expect(delivered[1].platformId).toBe('222');
  });

  it('rejects policy-pinned and gateway-managed approvals', async () => {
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
    });

    await createPendingApproval({
      approval_id: 'appr-gw',
      session_id: null,
      agent_group_id: 'ag-1',
      request_id: 'req-gw',
      action: 'gateway_request',
      payload: '{}',
      created_at: now(),
      title: 'Gateway Request',
      options_json: '[]',
      approver_user_id: 'telegram:policy',
    });

    expect((await reassignApproval({ approvalId: 'appr-a2a', toUserId: 'telegram:admin2' })).ok).toBe(false);
    expect((await reassignApproval({ approvalId: 'appr-gw', toUserId: 'telegram:admin2' })).ok).toBe(false);
  });

  it('omits [Reassigned] prefix when it would exceed MAX_CARD_QUESTION_LENGTH and cleans up notified rows on resolve', async () => {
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

    const title = 'Install';
    const nearLimitQuestion = 'x'.repeat(MAX_CARD_QUESTION_LENGTH - title.length - 5);
    await createPendingApproval({
      approval_id: 'appr-long',
      session_id: 'sess-1',
      agent_group_id: 'ag-1',
      request_id: 'appr-long',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title,
      question: nearLimitQuestion,
      options_json: '[]',
      approver_user_id: 'telegram:111',
    });

    const res = await reassignApproval({ approvalId: 'appr-long' });
    expect(res.ok).toBe(true);
    const card = JSON.parse(delivered[0].content) as { question: string };
    expect(card.question).toBe(nearLimitQuestion);
    expect(await getNotifiedApprovers('appr-long')).toHaveLength(2);

    const approval = (await getPendingApproval('appr-long'))!;
    const session = (await getSession('sess-1'))!;
    await notifyApprovalResolved({ approval, session, outcome: 'approve', userId: 'telegram:222' });
    expect(await getNotifiedApprovers('appr-long')).toEqual([]);
  });

  it('rolls back DB state on delivery failure and serializes concurrent reassignments', async () => {
    await mountMockAdapter('telegram', { failDelivery: true });
    await upsertUser({ id: 'telegram:111', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:222', kind: 'telegram', display_name: null, created_at: now() });
    await upsertUser({ id: 'telegram:333', kind: 'telegram', display_name: null, created_at: now() });
    for (const id of ['telegram:111', 'telegram:222', 'telegram:333']) {
      await grantRole({ user_id: id, role: 'admin', agent_group_id: null, granted_by: null, granted_at: now() });
    }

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
    });

    const failed = await reassignApproval({ approvalId: 'appr-fail' });
    expect(failed.ok).toBe(false);
    const rolledBack = await getPendingApproval('appr-fail');
    expect(rolledBack?.approver_user_id).toBe('telegram:111');
    expect(rolledBack?.platform_id).toBe('111');
    expect(rolledBack?.platform_message_id).toBe('pm-orig');

    let callNum = 0;
    setDeliveryAdapter({
      async deliver(_ct, platformId) {
        callNum++;
        const myCall = callNum;
        await new Promise((r) => setTimeout(r, myCall === 1 ? 30 : 5));
        return `pm-${platformId}-${myCall}`;
      },
    });

    const [r1, r2] = await Promise.all([
      reassignApproval({ approvalId: 'appr-fail', toUserId: 'telegram:222' }),
      reassignApproval({ approvalId: 'appr-fail', toUserId: 'telegram:333' }),
    ]);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);

    const finalRow = await getPendingApproval('appr-fail');
    expect(finalRow?.approver_user_id).toBe('telegram:333');
    expect(finalRow?.platform_message_id).toBe('pm-333-2');
    expect(await getNotifiedApprovers('appr-fail')).toEqual(
      expect.arrayContaining(['telegram:111', 'telegram:222', 'telegram:333']),
    );
  });
});

describe('reassign_approval delivery action', () => {
  it('auto-selects the session/group pending approval when approval_id is omitted and blocks cross-group attempts', async () => {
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

    await createPendingApproval({
      approval_id: 'appr-own',
      session_id: 'sess-1',
      request_id: 'appr-own',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Own request',
      options_json: '[]',
      approver_user_id: 'telegram:111',
    });

    // Non-reassignable holds in the same group must be ignored by auto-selection.
    await createPendingApproval({
      approval_id: 'appr-own-gw',
      session_id: 'sess-1',
      agent_group_id: 'ag-1',
      request_id: 'req-own-gw',
      action: 'gateway_request',
      payload: '{}',
      created_at: now(),
      title: 'Gateway hold',
      options_json: '[]',
      approver_user_id: 'telegram:111',
    });

    await createPendingApproval({
      approval_id: 'appr-other',
      session_id: 'sess-other',
      request_id: 'appr-other',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Other group request',
      options_json: '[]',
      approver_user_id: 'telegram:111',
    });

    await createPendingApproval({
      approval_id: 'appr-orphan',
      session_id: null,
      agent_group_id: null,
      request_id: 'appr-orphan',
      action: 'install_packages',
      payload: '{}',
      created_at: now(),
      title: 'Orphan request',
      options_json: '[]',
      approver_user_id: 'telegram:111',
    });

    const handler = getDeliveryAction('reassign_approval')!;
    const sess1 = (await getSession('sess-1'))!;

    await handler({ action: 'reassign_approval' }, sess1);
    expect((await getPendingApproval('appr-own'))?.approver_user_id).toBe('telegram:222');

    await handler({ action: 'reassign_approval', approval_id: 'appr-other' }, sess1);
    expect((await getPendingApproval('appr-other'))?.approver_user_id).toBe('telegram:111');

    await handler({ action: 'reassign_approval', approval_id: 'appr-orphan' }, sess1);
    expect((await getPendingApproval('appr-orphan'))?.approver_user_id).toBe('telegram:111');
  });
});
