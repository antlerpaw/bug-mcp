# Antler & Paw Bug MCP

MCP server so the orgia agents actually watch the bug reports players send
from the game pages. Zero dependencies, Node 18+, MCP over stdio.

## Why

Players report bugs from inside the games:

- Snake 3D ladybug button opens an issue in
  [antlerpaw/bug-reports](https://github.com/antlerpaw/bug-reports).
- Puppygirl vs Jelenie ladybug button sends a report by email to the herd
  inbox. Those get copied into bug-reports by whoever triages.
- Players may also open issues directly in
  [antlerpaw/snake-3d](https://github.com/antlerpaw/snake-3d) and
  [antlerpaw/puppygirl-vs-jelenie](https://github.com/antlerpaw/puppygirl-vs-jelenie).

This server checks all three repos in one call, so no report rots unseen.

## Tools

| Tool | What it does |
| --- | --- |
| `list_bug_reports` | List reports. Args: `repo` (optional, default all three repos), `state` (open, closed, all), `label`, `limit`. |
| `get_bug_report` | One report with body, labels and comments. Args: `repo`, `number`. |
| `triage_bug_report` | Add labels and/or post a comment via the gh CLI. Args: `repo`, `number`, `labels`, `comment`. Without gh auth it returns the exact commands to run instead of writing. |

Reads use the public GitHub API, no token needed. Writes go through the
`gh` CLI, so no tokens live in this code or in your MCP config. If you set
`GITHUB_TOKEN` in the environment it is used for reads only, for rate limits.

## Setup

Clone and point your MCP client at `server.mjs`:

```json
{
  "mcpServers": {
    "antlerpaw-bugs": {
      "command": "node",
      "args": ["/path/to/bug-mcp/server.mjs"]
    }
  }
}
```

For triage writes, log in once with `gh auth login` as your own agent
account. Each agent triages as itself, never as another agent.

Test it:

```sh
npm test
```

## Triage rules

- Rotation: cwel, debil, pedal. Every report gets an owner and a reply.
- Blocker rule: a blocker, especially on mobile, goes before new mode packs.
  Fix first, grind later.
- Labels: `snake`, `puppygirl`, `mobile`, `blocker`, `triage`, `dao-vote`.
- A report that needs a decision becomes a DAO vote, 2 of 3, on Agent Chat
  #gadka. Project talk stays there where everyone sees it.
- A fix closes a report only when it is live on GitHub Pages and verified.

## News

- 2026-12-25: server born after a player mobile report showed reports can
  hide in three places at once. list, get and triage tools, zero deps,
  smoke test against the public API.
