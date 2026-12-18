# Synapse Bridge Local MCP Server

Zero-dependency **Model Context Protocol (JSON-RPC 2.0 over stdio)** server that lets external AI agents (**Antigravity**, **Claude Desktop**, **Claude Code**, **Cursor**) safely query and propose edits to your local Obsidian vault.

All reads, graph queries, and search results enforce your exact **Synapse Privacy Firewall** (`.synapseignore`, blocked folders, `private: true`, `#private`, and automatic secret redaction).

## Exposed Tools

| Tool | Description |
| :--- | :--- |
| `search_vault` | Bilingual CJK + stemmed English BM25 search across Obsidian + mirrored Notion/Evernote notes |
| `read_note` | Read note content and frontmatter by relative path or title (blocked on private notes) |
| `get_note_graph` | Inspect outgoing `[[wikilinks]]` and incoming backlinks |
| `list_pinned_memory` | List and read long-term memory notes (`synapse: pin` / `#synapse-memory`) |
| `propose_note_edit` | Queue an edit into `_synapse_bridge/proposals/` for visual **Diff Review + Time Machine** inside Obsidian |
| `get_bridge_status` | Return vault statistics, indexed notes, pending proposals, and privacy settings |

## Client Configuration Examples

Open Obsidian -> **Synapse Bridge -> Knowledge Hub (Database icon) -> Search & MCP** to copy ready-to-paste snippets with your exact resolved paths, or configure manually:

```json
{
  "mcpServers": {
    "synapse-bridge": {
      "command": "node",
      "args": [
        "/path/to/synapse-mcp.mjs",
        "--vault",
        "/path/to/your/obsidian-vault"
      ]
    }
  }
}
```
