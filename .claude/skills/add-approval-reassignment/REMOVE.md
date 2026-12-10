# Remove add-approval-reassignment

Reverses every change made by `SKILL.md`. The `approval_reassignment_notified`
database table created by the module migration is harmless runtime history and
is left intact (migrations are forward-only).

1. Delete the barrel registration lines (delete them; do not comment them out):
   - Remove `import './approval-reassignment/index.js';` from `src/modules/index.ts`
   - Remove `import './reassign-approval.js';` from `container/agent-runner/src/mcp-tools/index.ts`

2. Remove all copied payload and test files:

   ```bash
   rm -rf src/modules/approval-reassignment
   rm -f container/agent-runner/src/mcp-tools/reassign-approval.ts \
         container/agent-runner/src/mcp-tools/reassign-approval.instructions.md \
         container/agent-runner/src/mcp-tools/reassign-approval.test.ts
   ```

3. Rebuild and restart the host:

   ```bash
   pnpm run typecheck && pnpm run build
   bash setup/lib/restart.sh
   ```

Composed group `CLAUDE.md` files regenerate on the next container spawn, so the
`reassign-approval.instructions.md` section disappears automatically.
