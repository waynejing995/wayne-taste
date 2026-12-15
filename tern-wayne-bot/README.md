# tern-wayne-bot

A Tern plugin that shows the shared wayne-bot board live in a narrow side pane: a
**Board** widget pill with `n active · m need you · k asking · on/total bots` (the
need-you and asking segments are omitted at zero; asking counts only agents without a
bound live card), a **Board** block with a full-height card queue (kind tabs, a
**Needs you** status scope, and owner filters), a bottom-up detail drawer (status
actions, a wake row, Ignore / Reject / Restore, live agent phase with **Jump**, PR state/CI/review
pills, unified event+comment timeline with mention chips, and composer), a
**Monitors** tab (Agents, PRs, Crons), and a **Bots** tab. **Needs you** cards stay
pinned first under every sort and carry a warning left edge; `waiting` is muted and
represents a passive external wait. The widget hover starts with
`m need you · open · working · waiting · done` card counts. The **Needs you** status,
including drawer key `5`, and its scope are hidden on v3 boards.

The host half spawns one long-lived reader child (`node --no-warnings lib/twb.mjs
watch`) that reads `wayne-bot.sqlite`, bot profiles, and peer files read-only and
pushes v2 snapshots within about a second. Mutations always go through `bin/board`
with an argv table (no shell). On a machine without the bots directory (a laptop), the
host half starts no reader and offers no widget; its Board blocks relay instead. The
window half keeps a **Board feed** block in a `board-feed` session on the box, takes
every snapshot from it over Tern's own connection, feeds the laptop's Board blocks, and
runs their `bin/board` / `bin/bot` commands on the box. No ssh, no extra port.

## Install

One plugin, two installs — on the box where the bots live, and on the laptop attached
over Tern's remote link:

- **On the box**: link this checkout into the box's Tern daemon so changes take effect
  on reload:

  ```
  tern plugin link <checkout>
  tern plugin list
  # tern-wayne-bot 0.1.0 Wayne Bot Board — 2 blocks, 0 lenses, window  ready
  ```

  Reload after edits with `tern plugin reload tern-wayne-bot`.

- **On the laptop**: install the plugin on the Windows / client machine:

  ```
  tern plugin install <directory or git url>
  ```

  The window opens the box's `board-feed` session on its own once you run **Board: Set
  board host** (or click the **Board: set host** status segment) to configure the
  box's Tern host name or address. The status segment (Plugin segments widget) shows
  the live counts; a click, or **Toggle Board**, opens the Board beside the focused
  pane on whichever host that pane lives, the laptop included. Jump resolves `local` on
  the box and maps the daemon pane ids agents report to the window's own.

### Bots tab

The Bots tab lists every profile under `WAYNE_BOTS_DIR` with its role, uptime (or
`offline`), last activity, owned active cards and the need-you subset when nonzero
(`n active · m need you`), plus a wake badge when a wake is pending. Widget hover
leads with the need-you total, while Bots rows show each bot's need-you subset.
**Jump** focuses the bot's home pane. **+ New Bot**, **Edit**, **Enable/Disable** and **Delete** run
`bin/bot new|edit|enable|disable|rm` through `tern.process.run`; Delete asks first,
and a refusal from the CLI stays in the sheet.

## Keys

Keys are partitioned by mode:

| Mode | Action | Keys | Pointer |
| --- | --- | --- | --- |
| Card list | Select a card | `↑` `↓` / `j` `k` | item click (selects & opens) |
| Card list | Open bottom drawer | `Enter` | item click |
| Card list | Cycle kind filter | `f` / `⇧F` | kind segmented tabs |
| Card list | Cycle status scope | `s` / `⇧S` | scope select |
| Card list | Cycle owner filter | `o` / `⇧O` | owner select |
| Card list | Switch Cards / Monitors / Bots | `Tab` | tab click |
| Card list | Refresh | `r` | Refresh button |
| Drawer | Close drawer | `Esc` | `✕` or press outside |
| Drawer | Move to prev / next card | `↑` `↓` | — |
| Drawer | Set status (Open / Working / Waiting / Done / Needs you; Needs you is hidden on v3 boards) | `1`–`5` (`1`–`4` on v3) | status buttons |
| Drawer | Ignore / Reject / Restore (`Requires board v2` on v1) | `x` | Ignore / Reject / Restore |
| Drawer | Jump to agent pane | `g` | `↗ Jump` button |
| Drawer | Open PR on GitHub | `p` | `GitHub ↗` button |
| Drawer | Open the card's Teams thread | `t` | `Teams ↗` button |
| Drawer | Focus comment composer | `c` | input / `@slug` chips |
| Drawer | Open the wake editor | `w` | `…` / `Edit` |
| Drawer | Refresh | `r` | Refresh button |
| Composer | Send comment | `Enter` | Send button |
| Composer | Leave composer (keeps draft per card) | `Esc` | — |
| Wake editor | Save wake | `Enter` | Save button |
| Wake editor | Next field | `Tab` / `⇧Tab` | — |
| Wake editor | Close the editor | `Esc` | Cancel button |
| Monitors | Switch Agents / PRs / Crons | `1`–`3` | sub-tab click |
| Monitors | Select row | `↑` `↓` | row click |
| Monitors | Jump to agent / open PR | `Enter` | row click |
| Monitors | Switch main tab / refresh | `Tab` / `r` | tab / Refresh button |
| Bots | Switch main tab / refresh | `Tab` / `r` | tab / Refresh button |

A cancelled draft is kept per card: reopen the composer on the same card and the text
is still there.

## Environment variables

| Variable | Meaning | Default |
| --- | --- | --- |
| `WAYNE_BOTS_DIR` | the board store (`wayne-bot.sqlite`) and one `<slug>/bot.yaml` profile folder per bot | `~/.wayne/bots` |
| `WAYNE_BOT_PEERS_DIR` | peer presence records, one JSON file per bot session | `/tmp/wayne-bot-peers` |
| `WAYNE_BOARD_BIN` | the mutation CLI used for comments, status changes and wakes | `$WAYNE_SKILLS_DIR/pi-config/extensions/wayne-bot/bin/board`, else `$HOME/wayne-skills/pi-config/extensions/wayne-bot/bin/board` |
| `WAYNE_BOT_BIN` | the bot-profile CLI used by the Bots tab (new / edit / enable / disable / rm) | `$WAYNE_SKILLS_DIR/pi-config/extensions/wayne-bot/bin/bot`, else `$HOME/wayne-skills/pi-config/extensions/wayne-bot/bin/bot` |
| `WAYNE_TWB_NODE` | the Node binary the reader runs on | resolution below |

No IP address, hostname, or remote endpoint is hardcoded anywhere in the plugin.
Everything remote is resolved at runtime from the environment or from Tern itself:

- **Board and CLI locations** come from the variables above (`WAYNE_BOTS_DIR`,
  `WAYNE_BOARD_BIN`, `WAYNE_BOT_BIN`); set them in the daemon's environment (systemd
  `Environment=`/drop-in, shell profile, or Tern's own env) to point the plugin at any
  board, on any host, under any path.
- **Jump targets** (which machine to focus or SSH into) come from Tern's own host
  registry — the same list the daemon manages (`tern host ...`) — and from the
  `host`/`pane` data each agent records with the board. Nothing in the plugin pins a
  host; to jump to a different box, add it to Tern's hosts and have the agent record
  its pane there.
- **The laptop client** attaches to the box over Tern's remote link (pair the laptop's
  Tern daemon with the box as a remote host); the plugin then needs no extra
  configuration — its local host half stays idle when `WAYNE_BOTS_DIR` is absent and
  the board arrives over the link.

### Node ≥ 22.13

The reader opens the board directly with `node:sqlite`, which needs Node 22.13 or
newer; the daemon's `PATH` often holds an older Node. The feed resolves one binary at
load: `$WAYNE_TWB_NODE` first; else `node` on the daemon's `PATH` when it reports
22.13+; else the newest `~/.nvm/versions/node/v*` that does. The chosen binary's bin
directory is prepended to `PATH` for the reader and for every `bin/board` run (the CLI
`exec`s node itself). With no such Node the block shows a `Needs Node 22.13+` error
line and disables the status buttons and Send.

## Files

| Path | Role |
| --- | --- |
| `plugin.toml` | manifest: host half, window half, `board.css` style sheet, the `board` block |
| `board.css` | scoped block, drawer, timeline, and widget pill styles using Tern theme variables |
| `host.luau` | host half: reader supervision, widget pill, Board block (list, drawer, Monitors, Bots), mutations |
| `window.luau` | window half: `Toggle Board` command and `tern-wayne-bot://jump` link route |
| `lib/snapshot.mjs` | read-only SQLite + bot/peer snapshot builder (v1 & v2 capability detection) |
| `lib/twb.mjs` | reader entrypoint: `snapshot` prints one JSON snapshot; `watch` pushes changes |
| `lib/model.luau` | pure model: filters, counts, widget/hover copy, jump URL & plan, mentions, notices |
| `lib/textfield.luau` | the composer's draft editing |
| `tern.d.luau` | the plugin API type definitions |
| `scripts/seed.sh` | test seed: `--bots`, `--board`, `--v1`, `--v2` temp board and peer fixtures |
| `scripts/shots.sh` | E2E scenarios (`E1`–`E14`) in isolated windows under Xvfb; writes `shots/*.png` |
| `test/` | unit and property tests (`npm test`) |
| `shots/` | light/dark screenshots taken by `scripts/shots.sh` |

## Development

```
npm install
npm test                            # reader/watch/styles (node:test), model/host/window (luau), property tests
xvfb-run -a scripts/shots.sh        # regenerates the screenshots into shots/
```

`scripts/shots.sh` owns a throwaway environment under `/tmp/twb-e2e` (its own Tern
config, daemon, log dir, bots and peers), seeds it with `scripts/seed.sh`, drives
every scenario by `tern ctl`, and copies the PNGs into `shots/`. It only reads the
live board store under `WAYNE_BOTS_DIR` in E1 (checking mtime stays unchanged) and
asserts the legacy `board.sqlite` under that directory stays absent.

## Rollback

- **On the box** (linked with `tern plugin link`): check out the previous commit in the
  linked directory and run **Reload plugins** (`tern plugin reload tern-wayne-bot`).
- **On the laptop**: run `tern plugin install --force <checkout>` from a checkout of
  the previous commit.

The plugin writes nothing outside `bin/board`, so no board data migration is undone.
