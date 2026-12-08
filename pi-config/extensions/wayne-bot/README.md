# pi-ext-wayne-bot — Bot profiles, inbox ledger, scheduler, and agent tools

Bot profiles live under `~/.wayne/bots/<slug>/` (`WAYNE_BOTS_DIR` overrides it; default bot slug `WAYNE_BOT ?? "wayne"`), holding `bot.yaml`, `SOUL.md`, `MEMORY.md`, `AGENTS.md`, and an inbox directory (`<home>/inbox`, or a custom path via `--inbox`). Each inbox holds `rules.yaml`, `ledger.tsv`, `archive.tsv`, `facts.md`, `thens.json`, and `cursors/`.

## Set up (once per machine)

1. Install dependencies (`npm install`) and node ≥ 22.13.
2. Create a bot profile: `bin/bot new <slug> [--name <Name>] [--inbox <abs-dir>]` (for Wayne's existing inbox: `bin/bot new wayne --name Wayne --inbox ~/.wayne/inbox`). It seeds `bot.yaml`, `SOUL.md`, `MEMORY.md`, `AGENTS.md`, `rules.yaml` (from `inbox/templates/rules.yaml`), and `cursors/` without overwriting existing files.
3. Run `bin/inbox [--bot <slug>] setup` to verify cursors, first schedule fires, and required host tools (`gh`/`jq` for `watch-prs.sh`, `omp` or `pi` for prompt jobs). Fix any missing tool or `bin/inbox schedule disable <job>`, and run setup again.
4. Edit `rules.yaml`: the template's GitHub/agent rules are examples. `github-prs` and `teams-digest` ship disabled: `bin/inbox schedule enable <job>` once their section is filled in.
5. Start an interactive omp session in the bot folder (`omp --cwd ~/.wayne/bots/<slug>`, or `/move` into it) so `HomeBinding` attaches to that bot's inbox and delivers new ledger rows and `turn` jobs. Use `/bot` for status, `/bot ls` to list all profiles, and `/bot run <job>` to trigger a job immediately.

## Bot and inbox commands

- `bin/bot` (`new`, `ls`, `enable`, `disable`) manages bot profiles under `~/.wayne/bots/`.
- `bin/inbox` runs `inbox/cli/` on plain node (`bin/strip-types.mjs` strips types at load). Pass `--bot <slug>` before the subcommand to target a specific bot (otherwise `$WAYNE_INBOX_DIR`, else `$WAYNE_BOT` / `wayne`). `bin/inbox --help` lists all verbs: `ls`, `add`, `set`, `done`, `ask`, `fact`, `facts`, `facts prune`, `fact-drop`, `places`, `then`, `then-done`, `agent add|close|ls|probe`, `dispatch`, `board list|upsert|done|setup`, `schedule add|set|ls|rm|enable|disable|run|pending|show|exec|finish|widget`, `setup`.
- Scheduled jobs (`bin/inbox schedule add`) support kinds `shell`, `prompt`, and `turn` (with `--deliver-within <minutes>`, default 30, delivered into the bot's bound home session when idle).
- `bin/dispatch` validates task briefs against `_shared/task-prompt.md`, launches delegated sessions, and registers them with `inbox agent add`.

Agents get the ledger as tools: `inbox_ls`, `inbox_ask`, `inbox_fact`, `inbox_facts`,
`inbox_fact_drop`, `inbox_set`, `inbox_done`, `inbox_then`, `inbox_then_done`, `inbox_agent_add`, `inbox_agent_close`,
`inbox_agent_ls`.
omp and the MCP server (`mcp/server.ts`) register the same definitions (`mcp/inbox.ts`). Each call runs `bin/inbox` as a child process.

## Other harnesses (MCP)

`mcp/server.ts` is a stdio MCP server, run with `bun mcp/server.ts`, serving the 12 `inbox_*` tools plus `inbox_watch` for Claude Code's `claude/channel`.

## Tests

```sh
npm install
npm test
```
