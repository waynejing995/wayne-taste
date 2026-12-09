# pi-ext-wayne-bot — Bot profiles, inbox ledger, scheduler, and agent tools

Bot profiles live under `~/.wayne/bots/<slug>/` (`WAYNE_BOTS_DIR` overrides it; default bot slug `WAYNE_BOT ?? "wayne"`), holding `bot.yaml`, `SOUL.md`, `MEMORY.md`, `AGENTS.md`, and an inbox directory (`<home>/inbox`, or a custom path via `--inbox`). Each inbox holds `rules.yaml`, `inbox.sqlite` (rows, archive, search index; WAL), `inbox.changed` (a marker the store rewrites after each committed write so delivery wakes on it), `facts.md`, `thens.json`, and `cursors/`.

The first read or write on an inbox imports `ledger.tsv` and `archive.tsv` into `inbox.sqlite` under `ledger.tsv.lock`, keeps `<name>.migrated` hard-link backups, and replaces both TSV files with one-line `# moved to inbox.sqlite` tombstones so older builds fail instead of writing beside it; a new inbox gets the tombstones on first write. After deploying this build, reload every omp session bound to a bot home (`/reload`) and restart a running `bun mcp/server.ts`; until then their delivery shows no new cards, and the rows are delivered after the reload (nothing is lost).

## Set up (once per machine)

1. Install dependencies (`npm install`) and node ≥ 22.13.
2. Create a bot profile: `bin/bot new <slug> [--name <Name>] [--inbox <abs-dir>]` (for Wayne's existing inbox: `bin/bot new wayne --name Wayne --inbox ~/.wayne/inbox`). It seeds `bot.yaml`, `SOUL.md`, `MEMORY.md`, `AGENTS.md`, `rules.yaml` (from `inbox/templates/rules.yaml`), and `cursors/` without overwriting existing files.
3. Run `bin/inbox [--bot <slug>] setup` to verify cursors, first schedule fires, and required host tools (`gh` for `watch-prs.sh`, `gh`/`jq` for `pr-ready.sh`, `omp` or `pi` for prompt jobs). Fix any missing tool or `bin/inbox schedule disable <job>`, and run setup again.
4. Edit `rules.yaml`: the template's GitHub/agent rules are examples. `github-prs` and `teams-digest` ship disabled: `bin/inbox schedule enable <job>` once their section is filled in.
5. Start an interactive omp session in the bot folder (`omp --cwd ~/.wayne/bots/<slug>`, or `/move` into it) so `HomeBinding` attaches to that bot's inbox and delivers new ledger rows and `turn` jobs. Use `/bot` for status, `/bot ls` to list all profiles, and `/bot run <job>` to trigger a job immediately.
   - While bound, the home session keeps `$WAYNE_BOT_PEERS_DIR/<slug>.json` (default `/tmp/wayne-bot-peers`, mode 0700) current: `{ slug, name, pid, peer: "agent://<pid>", cwd, sessionId, updated_at }`, written on attach and on `/move`, removed on release only when it still names this pid. Other bot sessions read it to reach this one through omp peer chat.

## Bot and inbox commands

- `bin/bot` (`new`, `ls`, `enable`, `disable`) manages bot profiles under `~/.wayne/bots/`.
- `bin/bot migrate-inbox <slug> [--to <abs dir>] [--dry-run]` moves a bot that still shares an inbox (alfred and the default `wayne` profile on `~/.wayne/inbox`) onto `<home>/inbox`: the bot's ledger, archive, then-actions, facts and cursors move; `rules.yaml` is split so the legacy dir keeps only m365's `teams_watch` block; `card-note.md` is copied; m365 and host files (`bin/`, `agent-events.jsonl`, Teams and trace-monitor cursors, retro files) stay. Every profile sharing the old inbox is repointed. It refuses while any session holds that inbox's leases or any bot profile is broken; stop the sessions first. A snapshot and `manifest.json` go to `<home>/migration-backups/<stamp>/`; `bin/bot migrate-inbox <slug> --rollback` moves everything back from the current state, including bot files created after the migration (such as `cursors/github.json`).
- `bin/inbox` runs `inbox/cli/` on plain node (`bin/strip-types.mjs` strips types at load). Pass `--bot <slug>` before the subcommand to target a specific bot (otherwise `$WAYNE_BOT_INBOX`, then `$WAYNE_INBOX_DIR`, else `$WAYNE_BOT` / `wayne`). Jobs pass `WAYNE_BOT_INBOX` to their children; `WAYNE_INBOX_DIR` stays m365's directory (Teams cursors and `teams_watch`). `bin/inbox --help` lists all verbs: `ls`, `add`, `set`, `done`, `ask`, `fact`, `facts`, `facts prune`, `fact-drop`, `search`, `export-tsv`, `places`, `then`, `then-done`, `agent add|close|ls|probe`, `dispatch`, `board list|upsert|done|setup`, `schedule add|set|ls|rm|enable|disable|run|pending|show|exec|finish|widget`, `github poll|auto-review`, `setup`.
  - `bin/inbox search [<term>...] [--month YYYY-MM] [--state live|done|all] [--limit N]` searches live and archived rows (`--state` defaults to `all`, `--limit` to `50`, `0` for all matches).
  - `bin/inbox export-tsv <dir>` writes the live rows and the archive to `<dir>` as the previous build's TSV files (refuses when either target file already exists).
- GitHub events: the `github-prs` job runs `bin/watch-prs.sh`, which execs `bin/inbox github poll [repo ...] [--dry-run]`. The bot's `rules.yaml` `github:` section decides what is fetched: every `owner/repo` place polls your PRs (reviews, TRACE auto-reviews with `verdict`/`commit`, failed checks, merges, conflicts); a repo place whose rules name a repository-event kind (`pr_opened`, `pr_merged`, `pr_closed`, `issue_opened`, `issue_closed`, `labeled`, `issue_comment`, `pr_review`, `pr_review_comment`) also polls that repo's events (GitHub's events feed has no ready-for-review or push action); a `notifications` place polls GitHub notifications (`mention`, `review_requested`, `assigned`, `comment`, `ci_activity`, `state_change`, with `repo` as a field). Any other `github:` place is an error. Positions live per scope in `cursors/github.json`; a repo added later starts from the newest PR position there; the events feed re-reads 10 minutes before its position so late events are still caught; a failing scope keeps its position and the job opens an incident. Add a `notifications` place only after every running session has this build: an older `watch-prs.sh` treats it as a repo. `bin/pr-ready.sh` reads TRACE auto-reviews through `bin/inbox github auto-review`.
- Scheduled jobs (`bin/inbox schedule add`) support kinds `shell`, `prompt`, and `turn` (with `--deliver-within <minutes>`, default 30, delivered into the bot's bound home session when idle).
- `bin/dispatch` validates task briefs against `_shared/task-prompt.md`, launches delegated sessions, and registers them with `inbox agent add`.

Agents get the ledger as tools: `inbox_ls`, `inbox_search`, `inbox_ask`, `inbox_fact`, `inbox_facts`,
`inbox_fact_drop`, `inbox_set`, `inbox_done`, `inbox_then`, `inbox_then_done`, `inbox_agent_add`, `inbox_agent_close`,
`inbox_agent_ls`.
omp and the MCP server (`mcp/server.ts`) register the same definitions (`mcp/inbox.ts`). Each call runs `bin/inbox` as a child process.

## Local task board

`bin/board` is the shared local task board on plain node (same runtime as `bin/inbox`): `create <title> [--owner <slug>] [--watchers <a,b>] [--link <url>]... [--summary <text>] [--status <s>] [--author <slug>]`, `list [--status <s>] [--owner <slug>] [--all]`, `show <id>`, `update <id> [--title/--status/--owner/--watchers/--link/--summary] [--author <slug>]`, and `comment <id> [--author <slug>] -- <body>` (an `@slug` mention of an existing bot makes it a wake target; the author defaults to `$WAYNE_BOT`, else `human`). All state lives in one WAL SQLite file, `$WAYNE_BOTS_DIR/board.sqlite` (default `~/.wayne/bots/board.sqlite`), created by the first mutation: cards, append-only comments, change events, and a wake outbox.

Agents get the board as omp tools — `board_create`, `board_list`, `board_show`, `board_update`, `board_comment` (registered in `index.ts` alongside the inbox tools) — each running `bin/board` as a child process, as the home bot when one is bound.

Every card change commits one event plus one pending wake row per non-author target (owner, watchers, `@slug` mentions), then rings the target's home session doorbell (a Linux abstract socket). The wake line after a mutation reports each target: `wake <bot>: delivered` (a home session sent the board-wake message; the row is marked once that session holds the message), `queued (busy)` / `queued (compacting)` (the session is mid-turn; delivered when it goes idle), `queued (offline)` (no home bound; delivered at the next bind), or `queued (no answer)` (doorbell timeout; delivered by the session's next tick). A queued wake never changes the command's exit status; `board show` lists a card's wakes still pending.

## Remote bridge

`bin/bridge` exposes the local task board to a remote host over loopback HTTP: the bridge binds 127.0.0.1 only, authenticates one bearer token per host (sha256 hash files under `$WAYNE_BOTS_DIR/bridge/tokens/`, 0700), and maps every board-changing request to `bin/board` child runs (`ping`/`whoami` answer without touching the board). The remote host reaches it through a reverse SSH tunnel, so the token never leaves the loopback path. The bridge logs one line per request (time, host, method, path, status, duration) and never logs bodies or tokens.

- `bin/bridge serve [--port P]` — bind 127.0.0.1 (default 18741; `--port 0` picks a free port), print `bridge listening on 127.0.0.1:<port>`; exit 1 when the token store is missing, empty, or loose.
- `bin/bridge token issue <host> --out FILE` — raw token to FILE (0600, refuses an existing file) and its hash to the store; prints the two paths, never the token. `token revoke <host>` removes the hash (effective on the next request); `token ls` prints each host and its file mode.
- `bin/bridge install <host> [--port P]` — push the client, its launcher, and a fresh token to the host over ssh stdin (`~/.local/bin/remote-board`, `~/.config/wayne-bot/bridge-token` 0600); the hash is stored only after the push succeeded. `check <host>` runs the local `/healthz` and the remote `whoami` and names the step that failed.

`bin/remote-board` is the remote client: `ping`, `whoami`, `list`, `show <id>`, `create`, `update`, `comment`, and `ask (--card ID | --title T) [--to SLUG] [--link REF]... [--from [HOST:]LABEL] [--] <question...>` — an ask comments on the card with a `[reply-to host=... mux=... pane=... session=...]` first line and wakes the target bot. The author of every remote change is `<token host>:<label>`, never a bot slug. Env: `WAYNE_BRIDGE_URL` (default `http://127.0.0.1:18741`, loopback only), `WAYNE_BRIDGE_TOKEN_FILE` (default `~/.config/wayne-bot/bridge-token`, 0600), `WAYNE_BRIDGE_TIMEOUT_MS` (default 15000); the label defaults to `--from`, else `WAYNE_BRIDGE_FROM`, `WAYNE_AGENT_WATCH`, the first 8 characters of `PI_SESSION_ID`, else `cli`. Exit codes: 0 ok; 1 usage or board refusal; 2 token or URL refused; 3 bridge unreachable or failed — after a sent mutation the outcome is unknown, so check `show`/`list` before retrying.

Install on the coordinator (once per host):

```sh
bin/bridge install <host>
systemctl --user link ~/.omp/plugins/node_modules/pi-ext-wayne-bot/deploy/wayne-bot-bridge.service
systemctl --user link ~/.omp/plugins/node_modules/pi-ext-wayne-bot/deploy/wayne-bot-remote-tunnel@.service
systemctl --user enable --now wayne-bot-bridge.service wayne-bot-remote-tunnel@<host>.service
```

`install` pushes the client, its launcher, and a fresh token to the host in one step. For manual setup instead, `bin/bridge token issue <host> --out FILE` writes a token locally; copy the client (`remote/remote-board.cjs` + launcher) and the token file to the host yourself. `--port P` on `install` changes the local port; the tunnel unit and the remote client default to 18741, so edit the unit and set `WAYNE_BRIDGE_URL` on the host when they differ.

On a shared remote host, any local user can hold the forwarded port and receive the token; treat it as leaked: `bin/bridge token revoke <host>` (effective on the next request), then `bin/bridge install <host>` to push a fresh one.

## Other harnesses (MCP)

`mcp/server.ts` is a stdio MCP server, run with `bun mcp/server.ts`, serving the 13 `inbox_*` tools plus `inbox_watch` for Claude Code's `claude/channel`.

## Tests

```sh
npm install
npm test
```
