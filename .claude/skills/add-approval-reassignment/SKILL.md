---
name: add-approval-reassignment
description: Add approval reassignment so stalled pending approval cards can be escalated to the next eligible admin or routed to a specific admin via CLI (`ncl approvals reassign`) and the `reassign_approval` container MCP tool.
---

# Add approval reassignment

Installs an additive host module and container MCP tool that re-deliver pending
approval cards when the originally notified admin is unavailable:

- **Host module (`src/modules/approval-reassignment/`)**:
  - Registers a module DB migration (`module:approval-reassignment:notified-approvers`)
    creating `approval_reassignment_notified` to track which admins have already
    received a card for each approval.
  - Registers `ncl approvals reassign --id <approval-id> [--to <user-id>]` in
    the CLI registry.
  - Registers the `reassign_approval` host delivery action with same-group
    ownership enforcement (fail closed) and optional `approval_id` auto-lookup.
  - Preserves `approval.question`, updates the stored delivery address so
    "Reject with reason…" prompts the new admin, serializes concurrent
    reassignments, rolls back on delivery failure, and blocks reassigning
    policy-pinned (`a2a_message_gate`) or gateway-managed (`gateway_request`)
    approvals.
- **Container MCP tool (`container/agent-runner/src/mcp-tools/reassign-approval.ts`)**:
  - Exposes `reassign_approval` to agents alongside an instructions fragment
    (`reassign-approval.instructions.md`) picked up by CLAUDE.md composition.

## Apply

### 1. Check trunk extension seams

Verify the required core registries and helpers exist in this checkout before
copying files:

```nc:run effect:check
grep -q "export function registerMigration" src/db/migrations/index.ts && grep -q "export function register<" src/cli/registry.ts && grep -q "export function registerDeliveryAction" src/delivery.ts && grep -q "export async function pickApprovalDelivery" src/modules/approvals/primitive.ts && grep -q "Promise<number>" container/agent-runner/src/db/messages-out.ts
```

### 2. Copy payload files

Copy the host module, container MCP tool, instructions fragment, and
integration tests from this skill directory into the matching project paths
(overwriting existing copies so re-applying is idempotent):

```nc:copy
src/modules/approval-reassignment/reassign.ts
src/modules/approval-reassignment/index.ts
src/modules/approval-reassignment/reassign.test.ts
container/agent-runner/src/mcp-tools/reassign-approval.ts
container/agent-runner/src/mcp-tools/reassign-approval.instructions.md
container/agent-runner/src/mcp-tools/reassign-approval.test.ts
```

### 3. Register the module and MCP tool in their barrels

Append the host module import to `src/modules/index.ts` and the container tool
import to `container/agent-runner/src/mcp-tools/index.ts` (skip if already
present):

```nc:append to:src/modules/index.ts
import './approval-reassignment/index.js';
```

```nc:append to:container/agent-runner/src/mcp-tools/index.ts
import './reassign-approval.js';
```

### 4. Typecheck, build, and run integration tests

Run the TypeScript check, build the host, and run the integration test suite
(which verifies barrel registration, module migration, CLI dispatch, host
reassignment logic, and delivery action guards):

```nc:run effect:build
pnpm run typecheck && pnpm run build
```

```nc:run effect:test
pnpm exec vitest run src/modules/approval-reassignment/reassign.test.ts
```

If `bun` is installed locally, also run the container MCP registration test:

```bash
cd container/agent-runner && bun test src/mcp-tools/reassign-approval.test.ts
```

### 5. Restart the host (when running as a service)

Restart the host so the new CLI command, module migration, and delivery action
take effect, and rebuild the container image if your runtime uses a pre-built
agent-runner image:

```nc:run effect:restart
bash setup/lib/restart.sh
```
