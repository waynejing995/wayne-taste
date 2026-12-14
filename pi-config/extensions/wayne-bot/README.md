# pi-ext-wayne-bot — Bot profiles, inbox ledger, scheduler, and agent tools

Bot profiles live under `~/.wayne/bots/<slug>/` (`WAYNE_BOTS_DIR` overrides it; default bot slug `WAYNE_BOT ?? "wayne"`), holding `bot.yaml`, `SOUL.md`, `MEMORY.md`, `AGENTS.md`, and an inbox directory (`<home>/inbox`, or a custom path via `--inbox`). All runtime state lives in one WAL SQLite database, `$WAYNE_BOTS_DIR/wayne-bot.sqlite` (default `~/.wayne/bots/wayne-bot.sqlite`), partitioned by `bot_slug`: inbox rows and archive with FTS5 search (`inbox_rows`), then-actions (`thens`), runtime cursors (`cursors`), agent watches (`agent_watches`), PR watches (`pr_watches`), schedule run state and fire claims (`schedule_state`, `schedule_claims`), scheduled hints (`hints`), import records (`bot_imports`), plus the shared local task board (`board_*` tables). Each inbox directory holds `rules.yaml` (static routing rules and `schedule` definitions; never rewritten at runtime), `facts.md`, `card-note.md`, and `inbox.changed` (a marker the store rewrites after each committed row write so delivery wakes on it).

The first read or write on a bot (or `wb db import`) imports legacy files per kind (`rows`, `thens`, `cursors`, `agents`, `schedule`, `prs`) into `wayne-bot.sqlite` under their legacy locks, keeps `<name>.migrated` hard-link backups, replaces fenced files with one-line `# moved to wayne-bot.sqlite` tombstones so older builds fail instead of writing beside it, and lifts `agent_watch`, job run fields, and canonical per-PR rule triples out of `rules.yaml`. A cursor file that an older build still running during a deploy writes back is healed on the next access: kept as `*.stray-<stamp>`, one warning printed, the database keeps its cursor. Stray `agent_watch` or job run fields written back into `rules.yaml` are ignored (one warning; the database keeps that state) until `wb db import` strips them, keeping the pre-strip bytes as `rules.yaml.stray-<stamp>`. Delete the `.stray-*` files once every session runs the new build. A legacy `<root>/board.sqlite` is imported once into the shared `board_*` tables with all IDs preserved. After deploying this build, reload every omp session bound to a bot home (`/reload`) and restart a running `bun mcp/server.ts`; until then their delivery shows no new cards, and the rows are delivered after the reload (nothing is lost).
## Set up (once per machine)

1. Install dependencies (`npm install`) and node ≥ 22.13.
2. Create a bot profile: `wb bot new <slug> [--name <Name>] [--inbox <abs-dir>]` (for Wayne's existing inbox: `wb bot new wayne --name Wayne --inbox ~/.wayne/inbox`). It seeds `bot.yaml`, `SOUL.md`, `MEMORY.md`, `AGENTS.md`, `rules.yaml` (from `inbox/templates/rules.yaml`), and `cursors/` without overwriting existing files.
3. Run `wb [--bot <slug>] inbox setup` to verify cursors, first schedule fires, and required host tools (`gh` for `wb inbox github poll`, `gh`/`jq` for `wb pr ready`, `omp` or `pi` for prompt jobs). Fix any missing tool or `wb schedule disable <job>`, and run setup again.
4. Edit `rules.yaml`: the template's GitHub/agent rules are examples. `github-prs` and `teams-digest` ship disabled: `wb schedule enable <job>` once their section is filled in.
5. Install and start the scheduler: `wb daemon install --now`. It links the `wayne-botd` systemd user unit and runs `wayne-botd`, which hosts every enabled bot's schedules, GitHub pollers, and agent-event tailer. Until this runs, nothing is scheduled. `wb daemon status` shows the daemon and each bot's host.
6. Start an interactive omp session in the bot folder (`omp --cwd ~/.wayne/bots/<slug>`, or `/move` into it) so `HomeBinding` attaches to that bot's inbox and delivers new ledger rows and `turn` jobs. The session only subscribes: it does not run schedules. Use `/bot` for status, `/bot ls` to list all profiles, and `/bot run <job>` to trigger a job immediately.
   - While bound, the home session keeps `$WAYNE_BOT_PEERS_DIR/<slug>.json` (default `/tmp/wayne-bot-peers`, mode 0700) current: `{ slug, name, pid, peer: "agent://<pid>", cwd, sessionId, updated_at }`, written on attach and on `/move`, removed on release only when it still names this pid. Other bot sessions read it to reach this one through omp peer chat.

## Creating a new bot — file & context boundaries

`wb bot new <slug>` seeds a profile under `~/.wayne/bots/<slug>/`. Five files carry context; each has one job. Do not copy a rule into a second file.

| File | Owns | Does not own |
| --- | --- | --- |
| `AGENTS.md` | Operational rules and tool conventions. Loaded once in the OMP system prompt and kept across compaction. Imports `@SOUL.md` and `@MEMORY.md`. Include Board timeline sync and the SQLite watch CLI (`wb pr watch` / `wb agent add`). | Identity, tone, or facts. Never `@`-import an unrelated repo `CLAUDE.md`. |
| `SOUL.md` | Identity, tone, domain ownership, and how this bot works with colleagues. Edit only when Wayne asks. | Operational checklists already in `AGENTS.md`. |
| `MEMORY.md` | Durable facts that must survive sessions. Keep under 200 lines. | A copy of `rules.yaml` or `facts.md`. |
| `inbox/card-note.md` (optional) | 2–3 high-frequency triggers only (reply first, delegate code edits, sync Board). Attached to every wake card, so it is paid on every row. Keep under 300 bytes. | Full rules from `AGENTS.md`. |
| `inbox/rules.yaml` | Static routing and schedule definitions. | Dynamic PR or agent watches. Those go in `wayne-bot.sqlite` via `wb pr watch` / `wb agent add` — never hand-edit them into this file. |

## Bot and inbox commands

One command, `wb [--bot <slug>] <noun> <verb>`, does every operation. Nouns: `bot`, `db`, `board`, `inbox`, `pr`, `agent`, `dispatch`, `schedule`, `daemon`. `wb --help`, `wb <noun> --help` and `wb <noun> <verb> --help` list them. `--bot` stands before the noun; without it a command uses `$WAYNE_BOT_INBOX`, then the bot whose home contains the current directory, then `$WAYNE_INBOX_DIR`, then the default bot.

- `wb bot` (`new`, `edit`, `ls`, `enable`, `disable`, `rm`, `migrate-inbox`) manages bot profiles under `~/.wayne/bots/`.
  - `wb bot edit <slug> [--name N] [--role R]` changes a bot's name and role in `bot.yaml` and refreshes every bot's Colleague Bots roster. `--role ''` removes the role.
  - `wb bot enable|disable <slug>` refuses a flip that would move (or leave no) owner of a shared inbox whose partition holds data; run `wb bot migrate-inbox <slug>` to give that bot its own inbox first.
  - `wb bot rm <slug> [--yes]` removes a disabled bot's profile dir (`bot.yaml`, `SOUL.md`, `MEMORY.md`, `AGENTS.md`, and the inbox dir when it sits inside the profile). It refuses, changing nothing, when the bot is enabled (`wb bot disable <slug>` first), has a live home or heartbeat lease (in any process), has unarchived inbox rows (close them with `wb inbox done` first), is the default bot, or shares its inbox dir with another profile. An inbox dir outside the profile stays, and archived rows and every other record in `wayne-bot.sqlite` stay under the removed slug. Without `--yes` it prints the plan and changes nothing; `--yes` removes the dir and refreshes the remaining bots' rosters.
- `wb db` (`import`, `status`, `export`) is the shared state database.
  - `wb db import [--dry-run] [<slug>...]` imports the board and each bot's legacy files into `wayne-bot.sqlite` (owner-deduped across enabled and disabled profiles; refuses while another process holds a home or heartbeat lease unless `--dry-run`).
  - `wb db status` prints the schema version, board import status, and per-bot imported kinds, counts, unfenced legacy files, and stray `rules.yaml` runtime keys.
  - `wb db export <slug> <dir>` exports one bot's partition (`ledger.tsv`, `archive.tsv`, `thens.json`, legacy cursor files, and `rules.yaml` with `agent_watch`, job run fields, and open PR watch triples merged back) into an empty directory.
- `wb bot migrate-inbox <slug> [--to <abs dir>] [--dry-run]` moves a bot that still shares an inbox (alfred and the default `wayne` profile on `~/.wayne/inbox`) onto `<home>/inbox`: it imports and fences the source first, moves static files (`facts.md`, tombstones, `*.migrated` backups, bot cursors), splits `rules.yaml` so the legacy dir keeps only m365's `teams_watch` block, copies `card-note.md`, keeps m365 and host files (`bin/`, `agent-events.jsonl`, Teams and trace-monitor cursors, retro files), repoints every profile sharing the old inbox, and re-keys the bot's partition in `wayne-bot.sqlite` when ownership changes. It refuses while any session holds that inbox's leases or any bot profile is broken; stop the sessions first.
- `wb inbox` runs the ledger on plain node (`bin/strip-types.mjs` strips types at load). Verbs: `ls`, `add`, `set`, `done`, `ask`, `fact`, `facts`, `facts prune`, `fact-drop`, `search`, `export-tsv`, `places`, `then`, `then check`, `then-done`, `sweep`, `compact`, `hint add|ls|done`, `github poll|auto-review`, `teams-board ls|upsert|done|setup`, `setup`, `rules-migrate`.
  - `wb inbox search [<term>...] [--month YYYY-MM] [--state live|done|all] [--limit N]` searches live and archived rows (`--state` defaults to `all`, `--limit` to `50`, `0` for all matches).
  - `wb inbox export-tsv <dir>` writes the live rows and the archive to `<dir>` as the previous build's TSV files (refuses when either target file already exists).
  - `wb inbox hint add <key> --at "YYYY-MM-DD HH:MM" [--every <minutes>] -- <text>`, `wb inbox hint ls [--all]`, and `wb inbox hint done <key>` manage scheduled reminders injected into the bound home session (`wayne-bot-context`) alongside unexpired `decision` facts and open watches.
- `wb pr watch <owner/repo>#<n> --owner <session> [--note <text>]`, `wb pr unwatch <owner/repo>#<n>`, `wb pr ls [--all]`, `wb pr merge <owner/repo>#<n> --match-head <sha>`, and `wb pr ready <owner/repo> <n>` manage per-PR watches in `pr_watches` (the repo must be a `github:` place in `rules.yaml`). `wb pr merge` merges with a merge commit only, pinned to that head, and settles the watch on success.
- GitHub events: the `github-prs` job runs `wb inbox github poll [repo ...] [--dry-run]`. The bot's `rules.yaml` `github:` section decides what is fetched: every `owner/repo` place polls your PRs (reviews, TRACE auto-reviews with `verdict`/`commit`, failed checks, merges, conflicts); a repo place whose rules name a repository-event kind (`pr_opened`, `pr_merged`, `pr_closed`, `issue_opened`, `issue_closed`, `labeled`, `issue_comment`, `pr_review`, `pr_review_comment`) also polls that repo's events (GitHub's events feed has no ready-for-review or push action); a `notifications` place polls GitHub notifications (`mention`, `review_requested`, `assigned`, `comment`, `ci_activity`, `state_change`, with `repo` as a field).
- Scheduled jobs (`wb schedule add`) support kinds `shell`, `prompt`, and `turn` (with `--deliver-within <minutes>`, default 30, delivered into the bot's bound home session when idle). Jobs run in `wayne-botd`, not in an omp session. `wb schedule` also has `set`, `ls`, `rm`, `enable`, `disable`, `run`, `pending`, `show`, `exec`, `finish`, `widget`.
- `wb daemon run|status [--json]|tick [SLUG]|install [--now]`: `run` is the `wayne-botd` process (one per bots root; a second one exits 3). `status` prints the daemon's pid, build, and each bot's `hosted` or `standby, held by <owner>` state; it exits 1 when the daemon is not running. `tick [SLUG]` runs one tick for every hosted bot, or one bot. `install` links the user unit and its PATH drop-in; `--now` enables and starts it, or restarts it when a file changed.
- `wb dispatch --brief <file> --name <name> --mux tern|herdr|hc|tmux --cwd <dir> --result <file> --row <id|auto> --then "<plan>" [--card <id>] [--dry-run]` validates task briefs against `_shared/task-prompt.md`, launches delegated sessions, and registers them with `wb agent add`. `--card <id>` binds that existing card. `wb agent` also has `close`, `ls`, and `probe`.

A bot session has no ledger tool. It runs `wb` through its bash tool. The injected digest names the command (`Bot CLI: wb --bot <slug> ...`) and lists this bot's `open` and `waiting` cards.

## Local task board

`wb board` is the shared local task board on plain node: `create <title> [--owner <slug>] [--watchers <a,b>] [--link <url>]... [--summary <text>] [--status <s>] [--kind <k>] [--agent <name>] [--pr <owner/repo#N>] [--author <slug>]`, `ls [--status <s>] [--owner <slug>] [--kind <k>] [--all]`, `show <id>`, `update <id> [--title/--status/--owner/--watchers/--link/--summary/--kind/--agent/--pr] [--author <slug>]`, `comment <id> -- <body>` (an `@slug` mention of an existing bot makes it a wake target; the author defaults to `--author`, then `--bot`, then the cwd bot, then `$WAYNE_BOT`, else `human`), `wait <id> [-- <question>]`, and `auto upsert|close|drain|sync`. A card's kind is `work` (the default), `decision`, `alert`, `review`, or `routine`. Status `dismissed` rejects or ignores a card without deleting it. `ls` hides `done` and `dismissed` unless `--all` or `--status` is given.

A bot session has no board tool. It runs `wb board` through its bash tool, as the home bot when one is bound. For `--summary` and `comment` bodies, prefer a short `[HH:MM]` header plus concise Markdown bullets (`- ...` per status/PR/blocker/next step) over a single long line.

Every card is one of five states, and code, not a prompt, moves agent and PR cards between them:

| Status | Means | Who sets it |
| --- | --- | --- |
| `open` | work nobody has picked up | a card starts here; a `#wayne-agent` root Wayne posts starts `open`; a gone agent whose RESULT is not `done` returns its card here when that agent has no open watched PR |
| `working` | a live execution chain: an agent session is registered and running, or at least one watched PR of its `(bot_slug, owner)` is still open | `wb dispatch --card <id>` and `wb agent add --card <id>` bind the card and move it here; `wb board update <id> --agent <name>` does the same when that bot already has a live watch of the name |
| `waiting` | blocked on Wayne | only `wb inbox ask` (its `ask-wayne` row card) and `wb board wait <id> [-- <question>]`; an agent whose phase is `asking` never sets it |
| `done` | finished | the done gate, once the watch is closing or gone and no watched PR of that owner is still open; `wb pr merge` and a merged or closed poll both settle the watch first |
| `dismissed` | rejected or ignored, not deleted | a human `wb board update <id> --status dismissed`, or a bind that supersedes an earlier live card of the same agent (`superseded by #<id>`) |

`wb dispatch --card <id>` and `wb agent add --card <id>` refuse a missing card, a `dismissed` card, and a card that already follows another agent, before anything is launched. A card that already follows another source (a channel thread, an inbox row) keeps that `source_key` and gains `agent_name` and `owner`, so a later ✅ still finds it. A live card that already held `agent:<bot>:<name>` is dismissed as superseded, so the name keeps one live card.

`wb pr watch <repo>#<n> --owner <name>` comments `watching PR <repo>#<n>` on that agent's card when it exists. `wb board show <id>` of an agent card lists `prs:` from `pr_watches` for that bot and owner, open ones first. No PR reference is copied onto the card.

The done gate closes the agent card only when its watch is closing or absent, it has no open watched PR, and the card is not `open` (`open` means bound but not yet dispatched). A closing or gone agent with open PRs stays in its live status and gets one comment, `agent closed; waiting on N open PR(s)`. `wb pr unwatch <repo>#<n>` closes the watch, then closes the `pr:<repo>#<n>` card when no bot still has an open watch of that PR, then runs the same gate.

A PR alert never opens a second card for work that already has one. When a critical review or a CI failure lands on a watched PR whose owner's agent card is `working` or `waiting`, that card gets one `github-prs` comment (`PR <repo>#<n> CI failing @<head7>` or `PR <repo>#<n> critical review @<head7>`) instead of a `pr:` card, and the owning bot is woken. The same head adds nothing a second time. A `pr:` card opens only when no such live agent card exists, so `open` stays work nobody has picked up.

Cards also follow their sources without a board call. Each automatic card carries a `source_key` (one card per source, enforced by a unique index; `wb board show` prints it as `source:`) and the event that last wrote it, so a repeated poll or re-delivery changes nothing and a card set to `dismissed` stays dismissed until a new event of the same source arrives. A card write that fails is rolled back alone and logged (`wayne-bot: auto card <label> failed: …`); the source write still commits. The sources:

- `ask-wayne` rows (`wb inbox ask`, `wb inbox done --verdict waiting-user`) → `decision`/`waiting`; `incident` rows → `alert`/`open`; archiving the row by any path (`wb inbox done`, incident recovery, …) closes its card (`inbox-row:<bot>:<id>`).
- Agent watches (`wb agent add`, `wb dispatch`) bind the named card when `--card` is given, otherwise open `agent:<bot>:<name>`. `wb dispatch --dry-run` writes nothing.
- Schedules whose `rules.yaml` definition carries `board: decision` or `board: routine` (read only, never written) → the fire's live row gets a `decision`/`waiting` or `routine`/`working` card; any other value fails the fire through its incident row.
- Watched PRs (`pr_watches` snapshot from `wb inbox github poll`) → `pr:<owner/repo>#<n>`, `review` while the auto-review is critical, else `alert` while CI fails, unless a `working` or `waiting` agent card already owns that PR (that card gets the comment instead). The `pr:` card closes when the PR is merged or closed, or when `wb pr unwatch` removes the last open watch of it. `wb inbox done` on a `pr-review`/`ci-failed` row does not close it.
- `#wayne-agent` personal-channel roots (m365): a root Wayne posts → `work`/`open`; a root sent with `teams_send` → its `board` parameter (default `decision`, `none` skips); `teams_react` ✅ on the root closes it (`teams-thread:<channel>:<root>`). The event is stored in `board_inbound` before the send or react returns and applied by `wb board auto drain`.

`wb board auto upsert|close` write or close one automatic card by key; `wb board auto drain` applies pending `board_inbound` events; `wb board auto sync [--dry-run]` drains `board_inbound` and replays every rule over the stored rows, watches and PR snapshots, which repairs writes made by a process still running an older build. A bound home session only drains `board_inbound` at bind; `auto sync` is an operator command (run `--dry-run` first: on a database that predates the automatic cards it adopts every live `ask-wayne`/`incident` row, agent watch and blocked PR). Both `--dry-run` and `drain` read an older-schema database without migrating it.

Every card change commits one event plus one pending wake row per non-author target (owner, watchers, `@slug` mentions), then rings the target's home session doorbell (a Linux abstract socket). The wake line after a mutation reports each target: `wake <bot>: delivered` (a home session sent the board-wake message; the row is marked once that session holds the message), `queued (busy)` / `queued (compacting)` (the session is mid-turn; delivered when it goes idle), `queued (offline)` (no home bound; delivered at the next bind), or `queued (no answer)` (doorbell timeout; delivered by the next daemon ring or the session's next turn end). A queued wake never changes the command's exit status; `wb board show` lists a card's wakes still pending.

## Remote bridge

`bin/bridge` exposes the local task board to a remote host over loopback HTTP: the bridge binds 127.0.0.1 only, authenticates one bearer token per host (sha256 hash files under `$WAYNE_BOTS_DIR/bridge/tokens/`, 0700), and maps every board-changing request to `wb board` child runs (`ping`/`whoami` answer without touching the board). The remote host reaches it through a reverse SSH tunnel, so the token never leaves the loopback path. The bridge logs one line per request (time, host, method, path, status, duration) and never logs bodies or tokens.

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

`mcp/server.ts` is a stdio MCP server, run with `bun mcp/server.ts`. It serves only `inbox_watch`, the Claude Code `claude/channel` push lease. Its instructions tell that session to run `wb` through Bash. It registers no ledger or board tool.

## Tests

The full suite (`npm test`, `tests/run.mjs`) takes about 35 minutes serial. The fast gate is SQL confinement, and it runs in seconds:

```sh
npm install
node tests/boundary.test.mjs
```
