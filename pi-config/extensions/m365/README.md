# pi-ext-m365 — Teams and Outlook for pi and omp

One package, two halves that share everything Microsoft-side. `index.ts` registers
both; each half keeps its own tools (`teams_*`, `outlook_*`), its own command
(`/teams`, `/outlook`) and its own part of the shared status-bar row.

| Directory | What it is | Read |
| --- | --- | --- |
| `core/` | What both halves use: sign-in, Graph, people, SharePoint files, saving, @mention syntax, status row, time | below |
| `teams/` | Chats: unread count, `/teams` status/unread/watch commands, send/read/people/download/transcript tools, chat watches (the self-chat takes `omp:`/`pi:` instructions) | `teams/README.md` — read its sign-in note first |
| `outlook/` | Mail: ten mail tools, status-bar unread count, `/outlook signature` | `outlook/README.md` |
| `mcp/` | The same tools as an MCP server for Claude Code, Codex and Cursor, with Claude Code's channel for Teams watches | [Other harnesses (MCP)](#other-harnesses-mcp) below |

## core/

| Module | Used for |
| --- | --- |
| `auth.ts` | The one Microsoft sign-in (`/teams login`, device code), token cache `~/.cache/pi/teams-auth/` |
| `graph.ts` | `GraphClient`: every Graph call, and `GraphError` |
| `people.ts` | `searchPeople` (`teams_people`, `outlook_people`) and `colleagueId` (resolving an @mention) — through `/me/people`, which the tenant does not throttle the way it throttles `/users` and `/me` |
| `shares.ts` | `downloadShared`: a SharePoint/OneDrive file by its link (`teams_download`, `outlook_download`) |
| `save-file.ts` | Writing a file without ever overwriting one: a given path must not exist, a free name gets ` (1)`, ` (2)`, … |
| `mention.ts` | The `@[Name](address)` and `@[Name](app:<app id>)` syntax as a Markdown extension, so code and escaped examples never mention anyone |
| `status-row.ts` | One status-bar row for both counts (omp gives each status key its own line) |
| `time.ts` | Local time formatting |

## Inbox

Moved to the sibling extension package `pi-config/extensions/wayne-bot` (`pi-ext-wayne-bot`).

## Other harnesses (MCP)

`mcp/server.ts` is a stdio MCP server, run with [bun](https://bun.sh) (Node's type stripping cannot load the Teams
core). It serves the same tool objects omp registers, from `teams/core.ts` and `outlook/tools.ts`: every `teams_*`
and `outlook_*` tool. No UI: no overlays, status bar or commands.

- **Sign-in** is omp's: the server reads the token cache `/teams init` wrote (`~/.cache/pi/teams-auth/`) and
  refuses to start without it (`run /teams init in omp`). There is no second login.
- **Pictures** come back as MCP image content, each with the local file path (`[image n saved: <file>]`).
- **Write tools** (`teams_send`, `teams_edit`, `teams_react`, `teams_board`, `outlook_send`, `outlook_draft`, `outlook_move`, `outlook_mark`) have no confirmation of their own
  in the server: approval is the client's job (Claude Code permissions or `allowedTools`, Codex `approval_mode`,
  Cursor's tool approval).
- **Channel**: the server always declares Claude Code's `claude/channel`. A client that can take pushes (it
  advertises `claude/channel`, or it is Claude Code, which as of 2.1.322 advertises nothing and is known by its
  `clientInfo.name`) gets `notifications/claude/channel` events, `<channel source="m365" kind=… chat_id=… sender=… policy=…>`:
  - `card`: a watched Teams chat. Same cursors, card text and per-chat lock as omp. The server has no policy gate
    model: every watched-chat card is pushed to Claude Code with no turn gate, and the agent applies the chat's policy itself.
  - `instruction`: your own `omp:`/`pi:` message in a watched chat.
  - `notice`: what the channel resumed or skipped.

  Nothing is watched until you ask. Claude Code sends the same handshake whether or not it registered the channel,
  and a `claude -p` run or a session without the dev-channel flag drops every event silently, so the server cannot
  tell a live channel from a dead one and claims nothing when it starts. Ask, in an interactive session started with
  `--dangerously-load-development-channels server:m365`:
  - `teams_watch start` with no chat: resume the chats saved in `rules.yaml` (`teams_watch`), the self-chat included;
    the list is read, never rewritten here. A chat another session holds (a running omp) is skipped, never taken:
    the reply and stderr name it and its holder, and `teams_watch list` shows it as held by that pid.
  - `teams_watch start` with a chat: that chat, the self-chat too when you ask for it.

  The server's instructions tell Claude to reply with `teams_send` and carry the untrusted-content rules of the
  omp cards. A client that cannot take pushes (Codex, Cursor) gets the tools; `teams_watch start` is refused there, since its cards would go nowhere.

`<wayne-skills>` is where you cloned the repo. `bun` must be on the harness's `PATH` (or give its full path).

**Claude Code**: `.mcp.json` in the project (or `claude mcp add`), then launch with the development-channel flag so
Claude Code shows the pushed events:

```json
{
  "mcpServers": {
    "m365": {
      "command": "bun",
      "args": ["<wayne-skills>/pi-config/extensions/m365/mcp/server.ts"]
    }
  }
}
```

```sh
claude --dangerously-load-development-channels server:m365
```

**Codex**: `~/.codex/config.toml`:

```toml
[mcp_servers.m365]
command = "bun"
args = ["<wayne-skills>/pi-config/extensions/m365/mcp/server.ts"]

# `codex exec` runs with approval policy "never" and refuses MCP calls that need approval;
# approve the tools it should run unattended, one table per tool:
[mcp_servers.m365.tools.teams_chats]
approval_mode = "approve"
```

**Cursor**: `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "m365": {
      "command": "bun",
      "args": ["<wayne-skills>/pi-config/extensions/m365/mcp/server.ts"]
    }
  }
}
```

## Install

`pi-config/sync.sh` links this directory into `~/.pi/agent/extensions/m365`;
`omp-config/sync.sh` links it as the omp plugin `pi-ext-m365` and enables it.
Both install the npm dependencies once, here in `node_modules/`, and both retire
the old separate `teams` / `outlook` (`pi-ext-teams` / `pi-ext-outlook`) installs.

## Tests

```sh
npm install            # once
npm test               # node tests/run.mjs
```

All offline: no sign-in, no network. Runs Outlook's suite, the package load
check, the MCP server test (`mcp/tests/server.test.mjs`, under bun: tool listing, a call round trip and the
channel push over an in-memory transport), and the Teams card tests (`tests/card.test.mjs`: the card builder, the
Graph card post, and the echo guard on cards read back). Teams' suite is local-only (`teams/.gitignore`: it was written against a
real mailbox and holds real names and messages); it runs where it exists and is
reported as skipped in a clone. It runs as `unshare -rn node teams/tests/run.mjs`
(needs util-linux and unprivileged user namespaces): a Teams watch is claimed with
an abstract socket, which belongs to a network namespace, so in a namespace of its
own the watch tests never meet a live session's watch on the same chat. Run a
single Teams suite the same way: `unshare -rn node teams/tests/watch-tool.test.mjs`.
The tests load the code through pi's own jiti,
found by `tests/host.mjs` under `npm root -g`, or at `PI_CODING_AGENT_DIR`.
