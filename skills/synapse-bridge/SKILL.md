---
name: synapse-bridge
description: Process incoming instructions and task cards sent from the Obsidian Synapse Bridge plugin via the local File-Based Protocol (_synapse_bridge/inbox.md -> _synapse_bridge/outbox.md) and write structured results back to target Obsidian notes.
---

# Synapse Bridge Protocol Skill

When the user asks you to check, handle, or reply to a Synapse Bridge request (or mentions `_synapse_bridge/inbox.md` / `_antigravity_bridge/inbox.md`):

1. Read `inbox.md` inside the bridge folder in the workspace root. Check YAML frontmatter for `id`, `status: pending`, `target_note`, and `task_id`.
2. Update `status: pending` to `status: processing` in `inbox.md` so the Obsidian sidebar shows live progress immediately.
3. Fulfill the request using workspace tools. Always respect `.synapseignore` / `.agignore` privacy exclusions and Obsidian Markdown conventions without unnecessary emojis.
4. Write the final response to `outbox.md` in the same folder using the **exact same `id`** and `status: completed`:

```markdown
---
id: <exact id from inbox.md>
status: completed
timestamp: <ISO-8601 timestamp>
target_note: <target_note>
task_id: <task_id if present>
---

<Structured Markdown response>
```

5. Update `status` in `inbox.md` to `processed` (only if `id` still matches).
