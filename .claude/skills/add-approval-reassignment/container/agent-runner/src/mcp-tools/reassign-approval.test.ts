import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { getUndeliveredMessages } from '../db/messages-out.js';
import { closeSessionDb, initTestSessionDb } from '../mailbox/sqlite/connection.js';
// Import the real MCP-tools barrel to prove registration wiring.
import './index.js';
import { createMcpServer } from './server.js';

beforeEach(() => initTestSessionDb());
afterEach(() => closeSessionDb());

describe('reassign_approval MCP tool registration', () => {
  it('registers via mcp-tools/index.ts and writes a reassign_approval system action', async () => {
    const server = createMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    expect(tools.some((t) => t.name === 'reassign_approval')).toBe(true);

    const res1 = await client.callTool({ name: 'reassign_approval', arguments: {} });
    expect(res1.isError).not.toBe(true);
    expect(JSON.parse(getUndeliveredMessages()[0].content)).toEqual({
      action: 'reassign_approval',
    });

    const res2 = await client.callTool({
      name: 'reassign_approval',
      arguments: { approval_id: 'appr-123', to_user_id: 'telegram:456' },
    });
    expect(res2.isError).not.toBe(true);
    expect(JSON.parse(getUndeliveredMessages()[1].content)).toEqual({
      action: 'reassign_approval',
      approval_id: 'appr-123',
      to_user_id: 'telegram:456',
    });

    await client.close();
    await server.close();
  });
});
