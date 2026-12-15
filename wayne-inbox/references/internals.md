# wayne-inbox internals

How the watchers, files and jobs work. Read this only to change or debug the inbox, not to handle a card.

The inbox itself (bot profiles, CLI, the `wayne-botd` scheduler, PR watch, agent probe, Teams digest job, card delivery) is the `wayne-bot` plugin (`pi-config/extensions/wayne-bot/`, see its README). `m365` (`pi-config/extensions/m365/`) keeps Teams and Outlook. This skill keeps what is Wayne's: the role, his `rules.yaml`, his card note, and `trace-monitor`.

## Runtime state (`wayne-bot.sqlite` + inbox files, never in a repo)

All bot runtime state lives in one WAL SQLite database, `$WAYNE_BOTS_DIR/wayne-bot.sqlite` (default `~/.wayne/bots/wayne-bot.sqlite`), partitioned by `bot_slug` (except the shared `board_*` tables):

| Table | Owner | What |
| --- | --- | --- |
| `inbox_rows`, `inbox_rows_fts` | `wb inbox` / `wb inbox done` | live rows (`open` or `claimed`), archived rows (`state` = `done`, preserving keys so an event is never recorded twice), and trigram FTS5 index |
| `thens` | `wb inbox then` / `wb inbox then-done`; scheduler marks `fired` / `reminded` | deferred actions: row, trigger, action, when added, newest row id at arm time (`agent-result` only counts a later RESULT row) |
| `cursors` | `wayne-botd` (agents tailer), home session (`session-push`), `wb inbox`, `wb inbox github poll` | per-bot cursors: `observed` (was `cursors/agents.json`), `agent-events` (byte offset + inode of `agent-events.jsonl`), `agent-said` (no-result output hashes), `github` (per-scope poll positions), `github-prs-seed` (legacy `github-prs.since` seed), `session-push` (highest pushed row id) |
| `agent_watches` | `wb agent add|close` / probe | watched agent sessions (`name`, `mux`, `host`, `pane`, `result`, `thread`, `goal`, `since`, `closing`) |
| `pr_watches` | `wb pr watch|unwatch`, `addEvent` | per-PR watches (`repo`, `number`, `owner`, `note`, `added_at`, `closed_at`, `close_reason`); auto-reviews and failed checks become `do` rows for `owner`, merges log and close the watch |
| `schedule_state`, `schedule_claims` | scheduler (`wayne-botd` / `schedule run`) | per-job run state (`next_fire`, `last`, `last_ok`, `fires`, `streak`, `backoff_until`, `incident_row`, `turn_fire`, `backfill_since`) and fire claims (`pid`, `claimed_at_ms`; stale after 15 min or job timeout + 1 min) |
| `hints` | `wb inbox hint add|done`, home context injection | timed reminders (`key`, `text`, `due_at`, `every_minutes`, `injected_at`, `done_at`) delivered into the bound home session (`wayne-bot-context`) |
| `bot_imports`, `meta` | `state/legacy-import` (`wb db import` / first bot access) | one-time per-bot import records (`rows`, `thens`, `cursors`, `agents`, `schedule`, `prs`) and root `board_import` |
| `board_cards`, `board_comments`, `board_events`, `board_wakes` | `wb board` / bridge / `home` drain / `wayne-botd` (scheduled card wakes) | shared local task board across all bots |

Plain files under `~/.wayne/inbox/` (or each bot's `<home>/inbox/`):

| File | Owner | What |
| --- | --- | --- |
| `rules.yaml` | Wayne (static at runtime; `wb bot new` / `wb inbox setup` creates it from `inbox/templates/rules.yaml` when missing); `teams_watch` in m365's dir by the m365 extension; `schedule` definitions by `wb schedule add|set|rm|enable|disable` | classification rules per source/place, Teams watches (`m365` dir), and scheduled job definitions (never written at runtime by probes, tailers, or job fires) |
| `facts.md`, `facts-archive.md` | `wb inbox fact` / `facts prune` / `fact-drop` | standing facts by kind/key; expired and superseded lines archive to `facts-archive.md` |
| `card-note.md` | Wayne (copy of `templates/card-note.md` in this skill) | standing note said on every inbox and Teams watch card |
| `inbox.changed` | `state/db.ts` (`signalChange` / `withBotChange`) | wake marker rewritten atomically after committed row, then and agent-watch writes |
| `agent-events.jsonl` | `wayne-agent-report` extension in each root omp session in a mux pane (on its host) | append-only JSON lines (`started`, `working`, `ask`, `ask-resolved`, `idle`, `result`, `ended`) |
| `cursors/teams-*.json` | `m365` extension | Teams chat/channel watch cursors (in `~/.wayne/inbox/cursors/`) |
| `cursors/trace-monitor.*.json` | `scripts/trace-monitor.py` | posted finding keys and magpie verdict cache |

On first access (or `wb db import`), legacy files (`inbox.sqlite`, `ledger.tsv`, `archive.tsv`, `thens.json`, bot `cursors/*`) are hard-linked to `*.migrated` and replaced by `# moved to wayne-bot.sqlite` tombstones, and `agent_watch`, job run fields, and canonical per-PR rule triples are lifted out of `rules.yaml`.

The plugin's `inbox/templates/rules.yaml` is a mock example. Never copy real chat ids, PR numbers or people into it.

## Flow

```mermaid
flowchart LR
  T[wayne-botd systemd user service: every 15 s, one host per enabled bot] --> W[job github-prs: wb inbox github poll]
  W -->|wb inbox add| L[("wayne-bot.sqlite: inbox_rows (live)")]
  T --> G[job agent-probe: wb agent probe, sessions without push]
  G -->|wb inbox add| L
  R[wayne-agent-report in each pushed omp] -->|append| E[(agent-events.jsonl, per host)]
  E -->|local dir watch / ssh tail -F| X[wayne-botd: agents tailer]
  X -->|wb inbox add| L
  T --> D[job teams-digest: headless omp/pi reads teams_watch chats + self-chat]
  D -->|wb inbox ask / fact| L
  T --> J[other schedule jobs: shell / prompt / turn, optional judge]
  J -->|schedule row or turn| L
  L -->|new notify / do rows| S[home session in ~/.wayne/bots/<slug>]
  S -->|wb inbox done| A[("wayne-bot.sqlite: inbox_rows (archive)")]
```

`wayne-inbox-trace-monitor` (systemd user timer, 30 min) runs `scripts/trace-monitor.py --post` outside the ledger: it reads TRACE prod Postgres read-only through `TRACE_MONITOR_PROD_CMD` (window: the last `--days`, default 2), has a small magpie model (`--model`, `TRACE_MONITOR_MODEL`) judge Captain replies and needs_attention texts, adds TRACE-side failures from `run_reviews` and personal Captain chats silent for 7 days, and posts one digest of findings not posted before (one line per TRACE task) to the TRACE group (`TRACE_MONITOR_GROUP_CHAT`) through headless omp `teams_send`. A run counts as sent only on a `teams_send` receipt in omp's `--mode json` output; only then are the keys added to `trace-monitor.posted.json`. Without `--post` it is a dry run that prints the digest; `--target self` sends to the self-chat; `--calibrate` checks the judge on the three calibration cases. To stop posting, drop `--post` from the unit's ExecStart and `systemctl --user daemon-reload`. Tests: `cd scripts && uv run --with pytest --with click --with loguru --with httpx pytest -q test_trace_monitor.py`.

Site values are not in the repo; the unit sets them as environment variables (a drop-in under `~/.config/systemd/user/wayne-inbox-trace-monitor.service.d/`). A missing one stops the run before any prod query:

| Variable | Flag | Value |
| --- | --- | --- |
| `TRACE_MONITOR_PROD_CMD` | `--prod-cmd` | a local command that runs its stdin as bash on the TRACE prod host and prints the output; how it reaches the host and authenticates lives only in that local script |
| `TRACE_MONITOR_TRACE_URL` | `--trace-url` | TRACE dashboard base URL (`<url>/tasks/<id>` links) |
| `TRACE_MONITOR_JIRA_URL` | `--jira-url` | Jira base URL (`<url>/browse/<ticket>` links) |
| `TRACE_MONITOR_GROUP_CHAT` | `--group-chat` | Teams chat id of the TRACE group; needed for `--post --target group` |
| `TRACE_MONITOR_RULES` | `--rules-file` | handling-rules markdown; needed for `--preprocess` (`TRACE_MONITOR_PREPROCESS=1`) |

`wb inbox github poll` with no arguments watches the repos listed under `github:` in `rules.yaml` (`wb inbox places github`); none listed is an error. The `github-prs` job runs it (needs `gh` and `jq`). It records new reviews, completed checks and merges of your PRs. A review or PR comment whose body contains `Multi-source auto-review` (the TRACE auto-review, posted from your own login) is recorded as `event=review actor=auto-review`, keyed `…:review:<id>` or `…:comment:<id>`; other PR comments are not read.

- `rules.yaml`: `source -> place -> [rules]`, first match wins. `when` is exact match (list = any, `"!x"` = not x). `action`: `do` (card starts a turn), `notify` (card shown, waits for Wayne), `log` (recorded as done in the archive, not pushed), `ignore` (not recorded). A place with no rules is not recorded. `wb inbox compact` previews legacy live log rows by tag; `--apply` archives them.
- GitHub fields: `number`, `event` (`review | check | merged`), `state`, `actor` (reviewer login, or `auto-review`; review only), `verdict` (`clean` when the body says "no critical", up to two words between, e.g. "No new CRITICAL issues", has no CRITICAL heading or item, and no line says findings are still open, present or unresolved; else `critical`; the rule is in the plugin's `bin/auto-review.sh`) and `commit` (the reviewed sha, up to 9 characters, when the body names one) on auto-reviews. Put the `actor: auto-review` rule above an `actor: <your login>` ignore rule. To watch a PR, run `wb pr watch <owner/repo>#<n> --owner <session>` ; to stop early, `wb pr unwatch <owner/repo>#<n>` (`pr_watches` classifies auto-reviews and failed checks as `do` for `owner`, and merges as `log` + watch close).
- A place may be `"*"`: the source's rules for any place with none of its own (agent sessions are named at run time).
- One session delivers at a time (abstract-socket lease per inbox directory). It ends with the session.

## Commands

```bash
# wb is ~/.local/bin/wb; pass --bot <slug> before the noun for another bot
wb bot new <slug> [--name <Name>] [--inbox <abs-dir>]               # seed bot.yaml, SOUL.md, MEMORY.md, AGENTS.md, rules.yaml
wb ls | enable <slug> | disable <slug>   # enable/disable refuse a flip that moves (or leaves no) owner of a shared inbox whose partition holds data: 'wb bot migrate-inbox' re-keys it
wb db import [--dry-run] [<slug>...]                             # import board + legacy bot files into wayne-bot.sqlite
wb db status                                                     # schema version, per-bot kinds + counts, unfenced files
wb db export <slug> <dir>                                        # export one bot partition to an empty dir in legacy formats
wb inbox setup                                # rules.yaml from the template if missing, cursors, first fires; fails naming a missing tool
wb inbox ls                                   # live rows (open + claimed)
wb inbox search [<term>...] [--month YYYY-MM] [--state live|done|all] [--limit N]   # search live and archived rows
wb inbox export-tsv <dir>                     # the live rows and the archive as the previous build's TSV files
wb inbox set <id> --state claimed --owner <who>
wb inbox done <id>... --note <outcome>        # finished: out of the live ledger, into the archive
wb inbox add --source github --place <repo> --key <k> --subject <s> --field k=v ...   # what the watchers call
wb inbox ask "<question>" --key <k> --note <where>   # someone waits for Wayne: ask-wayne notify row
wb inbox fact --kind endpoint|cred|decision|owed|info "<fact>" --key <k> --note <chat, who, time> [--expires YYYY-MM-DD]   # upsert facts.md; facts [--grep TEXT] reads it; facts prune [--dry-run] [--today YYYY-MM-DD] moves expired entries and superseded lines to facts-archive.md; fact-drop <key> removes it
wb schedule add <name> --every <min> | --cron '<m h dom mon dow>' --kind shell|prompt|turn --action <argv JSON | text> [--deliver-within min] [--judge on --judge-prompt …] [--quiet] [--timeout s] [--tools a,b] [--disabled]
wb schedule set <name> [--catch-up one|skip] [--catch-up-window min] [--deliver-within min]
wb schedule ls | rm | enable | disable | run --due | run --job <name>
wb inbox then <id> --when <trigger> -- <action>   # deferred action on a live row (see Then-actions)
wb inbox then-done <id> <n> [--note <why>]
wb inbox done <id> --force --note <why>       # also closes the row's fired, open then-actions
wb pr watch <owner/repo>#<n> --owner <session> [--note <why>]
wb pr unwatch <owner/repo>#<n>
wb pr ls [--all]
wb inbox hint add <key> --at "YYYY-MM-DD HH:MM" [--every <minutes>] -- <text>
wb inbox hint ls [--all]
wb inbox hint done <key>
```

In omp: start in `~/.wayne/bots/<slug>` (`omp --cwd ~/.wayne/bots/<slug>` or `/move`) so `HomeBinding` delivers cards and `turn` jobs here; `/bot` (home binding, hosted bots, open rows), `/bot ls` (all profiles), `/bot run <job>` (trigger a job now). From a shell: `wb bot new` and `wb inbox setup`.

## Jobs

The scheduler runs in `wayne-botd` (`wb daemon run`, the `systemd --user` unit `wayne-botd.service`; `wb daemon install --now` links and starts it): a 15 s tick claims each enabled bot's heartbeat lease and hosts that bot. Each tick also fires due card wakes (`board_cards.wake_at`) to the card's owner, else the default bot when enabled, else the first enabled bot. No omp session runs jobs or holds a heartbeat lease. Nothing runs while `wayne-botd` is down (`wb daemon status`, or the first line of `/bot`); a missed fire runs once at the next tick (subject to `--catch-up` / `--catch-up-window`), and `wb daemon tick [slug]` ticks now. The tick does not wait for its jobs: a job still running (a 15-minute digest) is skipped by later ticks, which keep running the other due jobs and the then-actions. A shell job's argv has the plugin's `bin/` first on PATH, so `wb` resolves. A prompt job runs `omp -p` (else `pi -p`, or `INBOX_AGENT`) in the inbox directory, `{{since}}` replaced by the last successful run (24 h ago at first). A `turn` job waits for an idle bound home session (`omp --cwd ~/.wayne/bots/<slug>`) up to `--deliver-within` minutes (default 30) and injects the prompt directly into that session. A `quiet` job records no row when it succeeds (it writes its own rows); a failure always records a `notify` row. A judged job's output goes to a headless `omp -p` (else `pi -p`, or `INBOX_AGENT`; the default model, 60 s timeout) that answers INJECT or SKIP; any other answer fails the job.

## Then-actions

`wb inbox then <id> --when <trigger> -- <action>` hangs a follow-up on a live row. Triggers: `pr-merged:<owner/repo>#<n>` (the PR watch's `github:<repo>#<n>:merged` row exists), `gh-run:<owner/repo>:<run-id>` (`gh run view` says completed), `agent-result:<name>` (a RESULT row for that agent newer than the then, other than the RESULT version it was armed on), `at:<YYYY-MM-DD HH:MM>`. The hosted bot checks on every inbox change; each `wayne-botd` tick also checks `gh-run`, `at:` and reminders. A trigger makes one `do` row (`then` tag, owner `coordinator`): "Trigger X happened; you owe: <action>". An open then has one live card: a reminder is due 10 minutes, 1 hour and 4 hours after its last card, then daily, one per check, and it archives the previous card. `inbox then-done <id> <n>` closes the then and archives its card; `inbox done` on a then card refuses and names that command. `wb inbox done <id>` refuses while a fired one is open (`--force --note` overrides). Closing a then never ends a watch. An unfired then stays armed after its row is done. `inbox ls` and `/bot` list the open ones.

## Agent sessions

To start one, use [delegate.md](delegate.md): it writes the brief, launches omp in tern, herdr or tmux (local or an ssh host), and registers the session here. Every agent session Wayne or an agent wants followed lives in the `agent_watches` table of `wayne-bot.sqlite`:

```bash
wb agent add <name> --mux tern|herdr|tmux --pane <tern block id | herdr agent | tmux target> \
  [--host <ssh host>] [--result <deliverable file with the RESULT block>] [--goal "<one line>"] \
  [--row <live row id> --then "<plan for its RESULT: expected outcome, whom to reply to and how, what to close>"]
wb agent ls                              # last column: phase (working, asking, idle, gone; ` closing` after an acknowledged close)
wb agent close <name> [--ack <version|none> --note "<what you verified>"]
```

A watch is the omp session (host + session id); the pane is only where it runs now. `agent add` probes the pane first: it refuses a pane that does not exist or holds only shells, and prints what it attached to (agent pid, omp session id, phase, RESULT file/status/version, how many reporter events that session has on its host, the armed then). herdr and hc do not name the agent process: there the add says `agent process unknown`, and the session's first event binds it by name. `--row`/`--then` go together and are optional: they arm an `agent-result:<name>` then on that row, which fires on the next RESULT version (not the one that exists at arm time), and `done` of the row refuses until the then is closed. Adding the same name again replaces the entry and, with `--then`, closes the name's previous unfired `agent-result` thens. Entries that still carry `generation`, `stamped`, `instance`, `migratedGeneration` or `push` from older builds are preserved as JSON fields and never written back to `rules.yaml`.

The watch lives as long as the session: closing its thens never removes it. Only `agent close` does. Without `--ack` it probes the pane and prints liveness, phase, idle minutes, the RESULT file and version, its `status:`/`open:`/`verified:` lines and the open thens, and refuses. With `--ack <version> --note` it refuses while the RESULT version differs from `--ack`, the session is working or asking, or a fired then is open; otherwise it closes the name's unfired thens, removes a gone session's entry, and marks a live idle one `closing` (the probe removes it once its pane is gone). In omp and pi, a `bash` call with `tern kill|close`, `tmux kill-*` or `herdr pane close` on a watched pane is blocked until its close is acknowledged, and names the close command.

### One record per watch, two sensors

The `observed` cursor in `wayne-bot.sqlite` (`cursors` table) holds one record per watch: `phase`, `at` (only moves forward; an older observation is dropped), `by` (`event` or `probe`), `agent{pid, session, sessionFile, cwd}` (kept after `gone`), `ask{id, sightings}`, `active`, `digested`. Both sensors read-modify-write it under `cursors/agents.json.lock`; a row is made when the record changes, by whichever sensor sees the change first, so one turn end seen by both is one row.

- Event sensor. Every root omp session in a mux pane (`TERN_PANE`, `TMUX_PANE` or `HERDR_PANE_ID` set), or launched with `WAYNE_AGENT_WATCH`, runs the `wayne-agent-report` extension (`omp-config/extensions/wayne-agent-report.ts`, linked into `~/.omp/agent/extensions/`) and appends one line per state change to `agent-events.jsonl` on its own host, carrying `session`, `sessionFile`, `cwd`, `mux`, `pane` and, on a turn end, `result{path,status,open,version}`. It sends `result` only when the RESULT version changed since its last `result`; any other turn end is `idle`. Nested `omp -p` runs and subagents do not report. The `wayne-bot` host running the bot tails that file: the local one on every inbox-directory change; each remote `--host` one through a long-lived `ssh -o ServerAliveInterval=30 <host> tail -c +<offset+1> -F agent-events.jsonl`, reconnected after it exits (5 s doubling to 60 s) from the stored byte offset (`agent-events` cursor keeps `{ hosts }`). No timer is involved in delivery.
- Matching. An event goes to the watch on its host whose record holds its session; else to the live watch whose record holds its pid (the same omp switched session); else to the watch of its name whose record holds no agent yet or is gone. An event from an older reporter (no `pane`) matches by name that way. Every match binds the record to the event's session. When a matched event names another pane of the same mux, the entry's pane follows it, so `omp --resume <session>` in another pane keeps the watch (tmux only for a `%N` pane id; an entry typed as a tmux target stays as typed). A move to another mux is not followed: the probe reports `gone`, and `agent add` on the new pane re-attaches. Any other event is dropped.
- Probe. The `agent-probe` job (`wb agent probe`) looks at every watch every 2 minutes, where it lives (one ssh call per host): the agent process in the pane (`gone` = none, only a shell left), the session jsonl (its mtime is the activity signal; `tern capture` gives nothing for omp panes), the newest `RESULT*.md` beside `--result` (its version is the first 16 hex of its sha256), and for herdr/hc the mux's own agent state. A turn ending while its async jobs are still pending does not produce a probe no-result row (pending jobs are counted from the newest 2 MB of the session jsonl: a spawn pushed out of that window by newer activity is treated as delivered); the next turn end after delivery is judged normally. If `wb agent probe` times out on a host, check that host's zombie or process count first (e.g., containers without `--init` can accumulate hundreds of thousands of zombies; `probe.sh` walks `/proc/<pid>/task/*/children` to avoid full-table scans).

| Record change | Row (source `agents`, place = name) | Default |
| --- | --- | --- |
| a new RESULT version | `event=result state=<status>`, key `agents:<name>:result:<version>`, note = status, `open:`, last output | `do` |
| a turn end with no new RESULT version | `event=idle state=no-result`, key `agents:<name>:<session>:idle:<n>`, note = last output; skipped when the last output equals the previous no-result row's for that session | `do` |
| -> asking | `event=ask state=<kind>`, note = question and options (tailer at once; probe on the second sighting of the same ask) | `do` |
| asking -> other | the session's live, unclaimed ask rows are archived | |
| -> gone (probe) | `event=ended state=gone`, note = RESULT status and `Resume: cd <cwd> && omp --resume <session>`, then `wb agent add` on the new pane | `do` |
| working and quiet for `--stall-min` (30) | `event=stalled state=quiet`, once per quiet spell | `notify` |

A session keeps at most one live attention row: a new one archives the older unclaimed ones, except Wayne's question (`ask-wayne`) and the parent row of a fired, open then. `started`, `working`, `ask-resolved`, `hb` (older reporters) and `ended` events make no row; a closing entry records only a new RESULT version.

A row of a session that stopped without a new RESULT (idle, ask, blocked) closes only with a verdict: `wb inbox done <id> --verdict advanced|waiting-user|nothing-pending --note …` (`waiting-user` keeps it live as an `ask-wayne` row). The card says so.

Every `--digest-min` minutes (default 30) the same run also sends one progress digest to Wayne's self-chat, as the progress card `teams_send` would build (`agents`): one row per watched session still running whose entry changed since the last digest sent: name, host, idle minutes, status (`working`, `waiting on question` for a blocked or idle pane or a non-done RESULT, `done`, `probe failed`), and the newest assistant text `[todo done/total, now: …]` (non-omp panes: the last pane line) behind a tap; sessions that need Wayne come first. The entry compared is the status plus `name · host · <text>` (the last-activity time does not count), so a session turning to `waiting on question` with the same text is still sent; the last entry sent is `digested` in the watch's record. The probe builds the card itself and sends it through the m365 Teams core (the same send `teams_send` uses), with no model in between: a headless agent asked to copy the card was refused by a provider content filter or timed out after sending. A card counts as sent only when Teams accepts it; a refused card is logged and the same digest goes out as text (`name · host · last activity HH:MM · <text>` lines). Each send has a 120 s deadline. Nothing running or nothing changed → no message. The digest never writes inbox rows. A failed send (card and text both) fails the run (`progress digest not sent: Teams text send: <cause>`), keeps `digest.at` and every `digested` marker, and is retried on the next due run.

The default rules make `result`, `idle`, `ask` and `ended` rows `do`: the card starts a turn in the coordinator session. On `result`, verify the claims at the source, report in the channel `--goal` names (Teams, self-chat), then `done`. On `idle`, read the card's last output: if the job is finished, send the session one line asking for the RESULT block in the deliverable file. A question or blocker (on `ask`, in RESULT `open:`, or at the end of an idle turn) is the coordinator's first: answer it with tools when they can (read-only prod config check, repo fact, a decision Wayne already made) and send the answer into the session; ask Wayne only what needs his decision, as one concrete question in plain Chinese with what is blocked and why, 2–3 options with a recommendation, and what happens after each. `stalled` is `notify`.

## Resume after a restart

1. Ensure the session starts or `/move`s into the bot folder (`omp --cwd ~/.wayne/bots/<slug>`) so `HomeBinding` attaches and resumes delivery from the `session-push` database cursor in `wayne-bot.sqlite`. Check `/bot` for the `wayne-botd` line, home binding, hosted bots, and open rows. Agent sessions need nothing more: the `agent-probe` job and the tailer run in `wayne-botd`, the tailer resumes from the `agent-events` database cursor, and every event written while no session delivered arrives once in the first batch. If `wb daemon status` says `wayne-botd` is not running, or the scheduler code changed, run `systemctl --user restart wayne-botd`; a scheduler upgrade needs only that restart, never an omp restart.
2. Read the `teams_watch` section of `~/.wayne/inbox/rules.yaml`. For each chat call `teams_watch` with `action: start`, its `chat_id` and `policy`; pass `interval_sec` on the first call.
3. Report what is watched. Do not invent chats or policies that are not in the file.

The `m365` extension rewrites `teams_watch` on every explicit start, stop and interval change (never on session end), so the list is current. It rewrites only that section, kept last in the file; the hand-written rules above it stay byte for byte.

To restart omp itself from inside a Tern pane: a detached script sends `TERM` to the omp process, then `tern run $TERN_PANE 'bash -lc "omp --cwd ~/.wayne/bots/<slug> --resume <session-id>"'` (if it is the bot home), then types a prompt asking the new session to do step 2.
