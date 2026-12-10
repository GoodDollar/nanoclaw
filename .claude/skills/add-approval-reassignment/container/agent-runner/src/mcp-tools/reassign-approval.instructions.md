## Escalating stalled approvals (`reassign_approval`)

When a pending approval request (such as `install_packages` or `add_mcp_server`) has gone unanswered because the originally notified admin is unavailable, call **`reassign_approval`** to re-deliver the approval card to the next eligible admin:

```
reassign_approval({})
```

- Omit `approval_id` to escalate your current session/group's pending approval automatically (if multiple approvals are pending, the host replies with their IDs so you can pick one).
- Pass `to_user_id` (for example `"telegram:123456"`) to route the card to a specific eligible admin instead of auto-picking the next un-notified one.
- Policy-pinned and gateway-managed approvals cannot be reassigned to another admin.
