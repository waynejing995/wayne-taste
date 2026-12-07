# pi-ext-wayne-bot — Inbox ledger, scheduler, and agent tools

A ledger of things that need attention (`ledger.tsv`, finished rows in `archive.tsv`), filled by rules
(`rules.yaml`: source → place → first matching rule → `do` / `notify` / `log` / `ignore`) and by scheduled jobs.
Everything lives in `~/.wayne/inbox/` (`WAYNE_INBOX_DIR` overrides it).

## Set up (once per machine)

1. Install dependencies (`npm install`) and node ≥ 22.
2. In omp or pi: `/inbox setup`, or from a shell `bin/inbox setup`. It creates `rules.yaml` from
   `inbox/templates/rules.yaml` when missing (never overwrites), starts the cursors, schedules the first fires,
   and fails naming any tool an enabled job needs and the machine lacks (`gh`/`jq` for the PR watch, `omp` or `pi`
   for prompt jobs). Fix it, or `bin/inbox schedule disable <job>`, and run setup again.
3. Edit `rules.yaml`: the template's GitHub/agent rules are examples. `github-prs` and `teams-digest` ship
   disabled: `bin/inbox schedule enable <job>` once their section is filled in.
4. `/inbox watch` in the session that should receive the cards; `/inbox status` shows the scheduler and the rows.

## The command

`bin/inbox` runs `inbox/cli/` on plain node (`bin/strip-types.mjs` strips the types at load: no build step, and
unlike `--experimental-strip-types` it works under `node_modules`, where omp links the plugin). `bin/inbox --help`
lists the commands: `ls`, `add`, `set`, `done`, `ask`, `fact`, `places`, `then`, `then-done`, `agent add|close|ls|probe`,
`board list|upsert|done|setup`, `schedule add|ls|rm|enable|disable|run|pending|show|exec|finish|widget`, `setup`.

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
