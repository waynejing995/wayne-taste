#!/usr/bin/env bash
# tern-wayne-bot — E2E shot scenarios (E1–E14) in isolated Tern windows under Xvfb.
#
# Usage: xvfb-run -a scripts/shots.sh [OUTDIR]
#
# Owns a throwaway environment under $TWB_E2E_ROOT (default /tmp/twb-e2e): its own
# Tern config, daemon socket, log dir, bots and peers directories seeded through
# scripts/seed.sh, and isolated windows. Never touches ~/.wayne/bots (except E1's
# read-only snapshot mtime check) or the running daemon. Every shot scenario ends in
# light and dark PNGs, copied into OUTDIR (default <repo>/shots/). Any failed check
# exits non-zero.
#
# Scenarios (E1–E14):
#   E1   live snapshot read-only check (v === 2, valid schema/caps, mtime unchanged)
#   E2   empty state, missing-board widget pill, no board file created (`empty`)
#   E3   background seed push (--board + --v2) + narrow side-pane queue (`list`) + filters
#   E4   bottom drawer on waiting card: agent, PR pills, timeline, @bot chips (`drawer`)
#   E5   status mutations, dismiss/restore, tricky comment + per-card draft
#   E6   Monitors tab: Agents, open PRs only, Crons (`monitors-*`)
#   E7   Bots tab: role/uptime/offline meta, owned counts, wake badge (`bots`)
#   E7b  Bots management: New/Edit sheets, Delete confirm + refusal (`bot-new`, `bot-edit`, `bot-delete-*`)
#   E7c  card list sort: Updated default, Status, #, back to Updated (`sort-*`)
#   E8   v1 board: Ignore/Reject disabled with 'Requires board v2' (`drawer-v1`)
#   E9   widget pill tones + pinned hover card (`widget`)
#   E10  failing WAYNE_BOARD_BIN keeps draft + sticky error (`comment-err`)
#   E11  filtered-empty copy across kind/scope/owner combinations
#   E12  Jump to local Tern shell pane focuses shell pane with no new terminal pane
#   E13  Monitors Jump on gone local pane shows 'Pane closed' toast + GitHub PR open
#   E14  plugin reload leaves exactly 1 reader; clean logs; legacy board.sqlite absent
#   E15  monitor tables fill the pane and the drawer clears the dock at 640 and 1200 px
#        (geometry from each shot's layout dump; fails the run on any overflow or gap)
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:-$REPO/shots}"
T="${TWB_E2E_ROOT:-/tmp/twb-e2e}"
CTL_SOCK="$T/ctl.sock"
SIBLING_BOARD_BIN="$(cd "$REPO/.." && pwd)/pi-config/extensions/wayne-bot/bin/board"
SIBLING_BOT_BIN="$(cd "$REPO/.." && pwd)/pi-config/extensions/wayne-bot/bin/bot"
if [[ -n "${WAYNE_BOARD_BIN:-}" ]]; then
	BOARD_BIN="$WAYNE_BOARD_BIN"
elif [[ -x "$SIBLING_BOARD_BIN" ]]; then
	BOARD_BIN="$SIBLING_BOARD_BIN"
elif [[ -n "${WAYNE_SKILLS_DIR:-}" ]]; then
	BOARD_BIN="$WAYNE_SKILLS_DIR/pi-config/extensions/wayne-bot/bin/board"
else
	BOARD_BIN="$HOME/wayne-skills/pi-config/extensions/wayne-bot/bin/board"
fi
if [[ -z "${WAYNE_BOARD_BIN:-}" ]] && [[ -x "$BOARD_BIN" ]]; then
	export WAYNE_BOARD_BIN="$BOARD_BIN"
fi
if [[ -z "${WAYNE_BOT_BIN:-}" ]] && [[ -x "$SIBLING_BOT_BIN" ]]; then
	export WAYNE_BOT_BIN="$SIBLING_BOT_BIN"
fi

die() { echo "SHOTS-FAIL: $*" >&2; exit 1; }
pass() { echo "PASS: $*"; }

require_tmp_path() {
	local raw="${1:-}"
	[ -n "$raw" ] || die "refusing empty path"
	local p
	p="$(readlink -m -- "$raw")" || die "cannot resolve path: $raw"
	case "$p" in
		/tmp/?*) ;;
		*) die "refusing path outside /tmp: $raw (resolved: $p)" ;;
	esac
}

require_tmp_path "$T"
for _twb_target in \
	"$T/bots" "$T/peers" "$T/bots/wayne-bot.sqlite" \
	"$T/config" "$T/logs" "$T/shots" \
	"$T/scn.txt" "$T/window.log" "$T/seed-board.log" "$T/fail-board" "$T/sleep.pid" \
	"$T/v1" "$T/v1/bots" "$T/v1/peers" "$T/v1/bots/wayne-bot.sqlite" \
	"$T/v1/config" "$T/v1/logs" "$T/v1/shots" \
	"$T/fail" "$T/fail/config" "$T/fail/logs" "$T/fail/shots"; do
	require_tmp_path "$_twb_target"
done
unset _twb_target

# One Node >= 22.13, the same resolution the plugin's feed uses (WAYNE_TWB_NODE,
# then PATH, then the newest nvm install). bin/board execs node too, so its dir
# goes first on PATH for the whole run.
node_ok() {
	case "$1" in
		v*) local rest="${1#v}" maj min
			maj="${rest%%.*}"; rest="${rest#*.}"; min="${rest%%.*}"
			[ "$maj" -gt 22 ] || { [ "$maj" -eq 22 ] && [ "$min" -ge 13 ]; } ;;
		*) return 1 ;;
	esac
}
NODE_DIR=""
if [ -n "${WAYNE_TWB_NODE:-}" ] && [ -x "${WAYNE_TWB_NODE}" ]; then
	NODE_DIR="$(dirname "$WAYNE_TWB_NODE")"
elif command -v node >/dev/null 2>&1 && node_ok "$(node -v 2>/dev/null || true)"; then
	NODE_DIR="$(dirname "$(command -v node)")"
else
	for n in "$HOME"/.nvm/versions/node/v*/bin/node; do
		[ -x "$n" ] || continue
		if node_ok "$($n -v 2>/dev/null || true)"; then NODE_DIR="$(dirname "$n")"; break; fi
	done
fi
[ -n "$NODE_DIR" ] || { echo "shots.sh: no Node >= 22.13 found" >&2; exit 1; }
export PATH="$NODE_DIR:$PATH"

WIN=""; WIN_V1=""; WIN2=""; DPID=""; SEED_PID=""; CLEANED=0
cleanup() {
	[ "$CLEANED" = 1 ] && return 0
	CLEANED=1
	[ -n "$WIN" ] && kill "$WIN" 2>/dev/null || true
	[ -n "$WIN_V1" ] && kill "$WIN_V1" 2>/dev/null || true
	[ -n "$WIN2" ] && kill "$WIN2" 2>/dev/null || true
	pkill -f "tern --control $T/ctl.sock" 2>/dev/null || true
	pkill -f "tern --control $T/v1/ctl.sock" 2>/dev/null || true
	pkill -f "tern --control $T/fail/ctl.sock" 2>/dev/null || true
	local p
	for p in $(pgrep -f "daemon --socket $T/d.sock" 2>/dev/null || true); do kill "$p" 2>/dev/null || true; done
	for p in $(pgrep -f "daemon --socket $T/v1/d.sock" 2>/dev/null || true); do kill "$p" 2>/dev/null || true; done
	for p in $(pgrep -f "daemon --socket $T/fail/d.sock" 2>/dev/null || true); do kill "$p" 2>/dev/null || true; done
	if [ -f "$T/sleep.pid" ]; then kill "$(cat "$T/sleep.pid")" 2>/dev/null || true; fi
	if [ -f "$T/v1/sleep.pid" ]; then kill "$(cat "$T/v1/sleep.pid")" 2>/dev/null || true; fi
	return 0
}
trap cleanup EXIT

ctl() { tern ctl --control "$CTL_SOCK" "$@"; }
scn() { # scn 'cmd args' ... — one scenario file, paced by the replies
	printf '%s\n' "$@" > "$T/scn.txt"
	local out
	out="$(tern ctl --control "$CTL_SOCK" --file "$T/scn.txt" 2>&1)" || die "scenario failed: $*"
	if grep -q '"ok":false' <<<"$out"; then die "scenario rejected: $* => $out"; fi
}
waitfor() { # waitfor <needle> [tries] — poll the window tree for a literal text
	local needle="$1" tries="${2:-40}" i
	for ((i = 0; i < tries; i++)); do
		if ctl tree 2>/dev/null | grep -aqF -- "$needle"; then return 0; fi
		sleep 0.25
	done
	ctl tree 2>/dev/null | grep -ao '"text":"[^"]*"' | head -50 >&2
	die "timed out waiting for: $needle"
}
waitgone() { # waitgone <needle> [tries] — poll until a literal text disappears
	local needle="$1" tries="${2:-24}" i
	for ((i = 0; i < tries; i++)); do
		if ! ctl tree 2>/dev/null | grep -aqF -- "$needle"; then return 0; fi
		sleep 0.25
	done
	die "timed out waiting for removal of: $needle"
}
dismiss_welcome() {
	if ctl tree 2>/dev/null | grep -aqF '"Sign in to Stencil"'; then
		ctl key Escape >/dev/null 2>&1
		ctl wait 200 >/dev/null 2>&1
	fi
}
shotpair() { # <name>: light shot, dark shot, back to light
	local name="$1"
	dismiss_welcome
	ctl shot "$name-light" >/dev/null 2>&1
	ctl plugins run appearance:dark >/dev/null 2>&1
	ctl wait 400 >/dev/null 2>&1
	dismiss_welcome
	ctl shot "$name-dark" >/dev/null 2>&1
	ctl plugins run appearance:light >/dev/null 2>&1
	ctl wait 400 >/dev/null 2>&1
	dismiss_welcome
	SHOTS+=("$name-light" "$name-dark")
}
boardq() { env WAYNE_BOTS_DIR="$T/bots" WAYNE_BOT_PEERS_DIR="$T/peers" "$BOARD_BIN" "$@"; }
open_board() {
	ctl plugins run plugin.tern-wayne-bot.toggle >/dev/null 2>&1
	ctl wait 300 >/dev/null 2>&1
	if ctl tree 2>/dev/null | grep -aqF 'Tern host name or address'; then
		ctl type local >/dev/null 2>&1
		ctl key Enter >/dev/null 2>&1
		ctl wait 500 >/dev/null 2>&1
		ctl plugins run plugin.tern-wayne-bot.toggle >/dev/null 2>&1
		ctl wait 500 >/dev/null 2>&1
	fi
}
assert_single_tab_labels() {
	local tabs text n half found=0
	tabs="$(ctl tree '.sf-tab' 2>/dev/null)"
	while IFS= read -r text; do
		[ -n "$text" ] || continue
		found=1
		n=${#text}
		if ((n > 0 && n % 2 == 0)); then
			half=$((n / 2))
			[ "${text:0:half}" = "${text:half:half}" ] \
				&& die "tab label rendered twice: $text"
		fi
	done < <(jq -r '.. | objects | select((.class? // .classes? // "") | tostring | contains("sf-tab")) | .text? // empty' <<<"$tabs")
	[ "$found" -eq 1 ] || die "no .sf-tab labels found: $tabs"
}
SHOTS=()

# --- setup ---------------------------------------------------------------------

rm -rf "$T"
mkdir -p "$T/config" "$T/logs" "$T/shots" \
	"$T/v1/config" "$T/v1/logs" "$T/v1/shots" \
	"$T/fail/config" "$T/fail/logs" "$T/fail/shots" "$OUT"

export TERN_CONFIG_DIR="$T/config"
export TERN_DAEMON_SOCKET="$T/d.sock"
export STENCIL_LOG_DIR="$T/logs"
export STENCIL_LOG='warn,stencil=info,tern::plugin=debug'
export WAYNE_BOTS_DIR="$T/bots"
export WAYNE_BOT_PEERS_DIR="$T/peers"

# Safety: bin/bot and bin/board must never touch a real bots dir (~/.wayne/bots).
require_tmp_path "$WAYNE_BOTS_DIR"
require_tmp_path "$WAYNE_BOT_PEERS_DIR"

"$REPO/scripts/seed.sh" --bots "$T"
pass "E2 setup: seeded bots atlas/devkit/scout + peers, no wayne-bot.sqlite"

tern plugin link "$REPO" >/dev/null 2>&1
LIST="$(tern plugin list 2>/dev/null)" || true
grep -q 'tern-wayne-bot.*ready' <<<"$LIST" || die "plugin list not ready: $LIST"
pass "plugin list (isolated): $(grep 'tern-wayne-bot' <<<"$LIST")"

cd "$T/shots"
nohup tern --control "$CTL_SOCK" >>"$T/window.log" 2>&1 &
WIN=$!
for i in $(seq 1 80); do [ -S "$CTL_SOCK" ] && break; sleep 0.25; done
[ -S "$CTL_SOCK" ] || die "window control socket never appeared"
for p in $(pgrep -f "daemon --socket $T/d.sock" 2>/dev/null || true); do DPID="$p"; break; done
[ -n "$DPID" ] || die "isolated daemon not found"
pass "window pid=$WIN daemon pid=$DPID"

ctl wait 2000 >/dev/null 2>&1
dismiss_welcome
ctl size 1280 1000 >/dev/null 2>&1
ctl widgets set tern-wayne-bot/board >/dev/null 2>&1

# --- E2: missing board shows the empty state + pill ----------------------------

open_board
waitfor '"text":"No board yet"'
ctl tree '#widgetbar' 2>/dev/null | grep -aqF 'No board · 1/3 bots' \
	|| die "E2: widget does not read 'No board · 1/3 bots'"
waitfor '"Tab tabs · r refresh"'
test ! -e "$T/bots/wayne-bot.sqlite" || die "E2: wayne-bot.sqlite was created"
test ! -e "$T/bots/board.sqlite" || die "E2: legacy board.sqlite was created"
shotpair empty
pass "E2: empty state light+dark; widget 'No board · 1/3 bots'; no board file"

# --- E3: background seed push (--board + --v2) + narrow side-pane queue --------

("$REPO/scripts/seed.sh" --board "$T" >"$T/seed-board.log" 2>&1) &
SEED_PID=$!
waitfor '"#8 Investigate WAL stall on standby"' 60
wait "$SEED_PID"
SEED_PID=""
("$REPO/scripts/seed.sh" --v2 "$T" >>"$T/seed-board.log" 2>&1) &
SEED_PID=$!
waitfor '"#10 Replica checkpoint stall detected"' 60
wait "$SEED_PID"
SEED_PID=""
waitfor 'asking'
waitfor '"#8 Investigate WAL stall on standby"'
waitfor '"#13 Verify end-to-end drawer wrapping'
assert_single_tab_labels
boardq update 8 --title "Investigate WAL stall on standby · tab-update" >/dev/null
waitfor '"#8 Investigate WAL stall on standby · tab-update"'
assert_single_tab_labels
boardq update 8 --title "Investigate WAL stall on standby" >/dev/null
waitfor '"#8 Investigate WAL stall on standby"'
assert_single_tab_labels
pass "E3: tab labels stay single-rendered after in-place updates"
ctl tree '[data-role="twb.list"] .sf-item[data-mark="needs-you"]' 2>/dev/null | jq -e '.count == 1 and (.nodes[0].text | contains("#8 "))' >/dev/null \
	|| die "E3: first row does not carry data-mark=needs-you"
ctl tree '[data-role="twb.list"] .sf-item' 2>/dev/null | jq -e '
  .nodes | map(.text)
  | (index(first(.[] | select(contains("#8 ")))) == 0)
    and ((map(select(contains("#7 "))) | length) == 1)
    and ((map(select(contains("#11 "))) | length) == 1)
    and (index(first(.[] | select(contains("#7 ")))) < index(first(.[] | select(contains("#11 ")))))
' >/dev/null || die "E3: needs_you #8 not first or waiting #11 not below working #7"
ctl tree '#widgetbar' 2>/dev/null | grep -aqF '8 active · 1 need you · 1/3 bots' \
	|| die "E3: widget does not show v4 counts: $(ctl tree '#widgetbar' 2>/dev/null)"
PANE_COUNT="$(ctl state 2>/dev/null | jq '[.panes[]] | length')"
[ "$PANE_COUNT" = 2 ] || die "E3: expected 2 side-by-side panes, got $PANE_COUNT"
shotpair list
pass "E3: background seed push -> v4 side-pane list light+dark; widget '8 active · 1 need you · 1/3 bots'"

# --- E11: kind / scope / owner filters + filtered-empty copy -------------------

# Focus the Board pane surface first so key events reach it. E4 left the drawer
# open, and f/s are consumed there, so close it before cycling the filters.
scn 'key Escape' 'wait 200'
scn 'key f' 'wait 200' 'key f' 'wait 200'
waitfor '"#9 Approve WAL standby failover policy"'
scn 'key s' 'wait 200' 'key s' 'wait 200' 'key s' 'wait 200' 'key s' 'wait 200' 'key s' 'wait 200' 'key s' 'wait 200'
waitfor '"No dismissed decision cards"'
scn 'key F' 'wait 200' 'key F' 'wait 200' 'key S' 'wait 200' 'key S' 'wait 200' 'key S' 'wait 200' 'key S' 'wait 200' 'key S' 'wait 200' 'key S' 'wait 200'
waitfor '"#8 Investigate WAL stall on standby"'

# Needs you scope + filtered-empty copy ('No decision cards need you').
scn 'click "[data-role='\''twb.kinds'\''] ~ .sf-row > .sf-select:nth-child(1) > .sf-select-btn"' 'wait 200'
scn 'click ".sf-select-rows > .sf-select-opt:nth-child(2)"' 'wait 200'
waitfor '"#8 Investigate WAL stall on standby"'
waitgone '"#7 Implement snapshot diff push"'
scn 'click "[data-role='\''twb.kinds'\''] [data-tab='\''decision'\'']"' 'wait 200'
waitfor '"No decision cards need you"'

# Click Dismissed scope via the filters group, then back to Active.
# Zero-count kinds are hidden, so Decision is addressed by its tab id.
scn 'click "[data-role='\''twb.kinds'\''] ~ .sf-row > .sf-select:nth-child(1) > .sf-select-btn"' 'wait 200'
scn 'click ".sf-select-rows > .sf-select-opt:nth-child(7)"' 'wait 200'
waitfor '"No dismissed decision cards"'
scn 'click "[data-role='\''twb.kinds'\''] [data-tab='\''routine'\'']"' 'wait 200'
waitfor '"#12 Archive old nightly snapshots"'
scn 'click "[data-role='\''twb.kinds'\''] [data-tab='\''all'\'']"' 'wait 200'
scn 'click "[data-role='\''twb.kinds'\''] ~ .sf-row > .sf-select:nth-child(1) > .sf-select-btn"' 'wait 200'
scn 'click ".sf-select-rows > .sf-select-opt:nth-child(1)"' 'wait 200'
waitfor '"#8 Investigate WAL stall on standby"'
pass "E11+E9: Needs you scope, kind/scope/owner filters, and filtered-empty copy verified"

# --- E4: bottom drawer on needs_you card #8 ------------------------------------

# A single click on the card opens the drawer; no Enter.
scn 'click "[data-role='\''twb.list'\''] .sf-item"' 'wait 400'
waitfor '"Comment on #8"'
waitfor '"↗ Jump"'
waitfor '"PR #17"'
waitfor '"changes requested"'
waitfor '"GitHub ↗"'
waitfor '"created"'
waitfor '"assigned @atlas · open → working"'
waitfor '"waiting → needs_you"'
waitfor '"@atlas"'
waitfor '"confirmed checkpoint lag; waiting on PR #17 review."'
shotpair drawer
pass "E4: bottom drawer on #8 with live agent, PR pills, timeline, @bot chips; light+dark"

# Close drawer via ✕ button, re-open via Enter, close via Esc.
scn 'click ".sf-ov-end > button.sf-button"' 'wait 300'
waitfor '"↑↓ select · Enter open · f kind · s scope · o owner"'
scn 'key Enter' 'wait 300'
waitfor '"Comment on #8"'
scn 'key Escape' 'wait 300'
waitfor '"↑↓ select · Enter open · f kind · s scope · o owner"'
pass "E4: drawer opens on a single click and closes by ✕ and Esc"

# --- E5: status mutations, key 5 needs_you, dismiss/restore, comment + draft ---

# #8 is row 1 (needs_you). Open drawer on #8 and test status key 2/3/5 + click.
scn 'key Enter' 'wait 300'
waitfor '"Comment on #8"'
# Key '2' sets working, click Waiting restores waiting, key '5' restores needs_you with hold.
scn 'key 2' 'wait 500'
waitfor '"#8 → working'
boardq show 8 | grep -qF 'status: working' || die "E5: #8 not working after key 2"
scn 'click ".sf-ov-body .sf-buttons > button.sf-button:nth-child(3)"' 'wait 500'
waitfor '"#8 → waiting'
boardq show 8 | grep -qF 'status: waiting' || die "E5: #8 not waiting after click"
scn 'key 5' 'wait 500'
waitfor '"#8 → needs_you'
boardq show 8 | grep -qF 'status: needs_you' || die "E7: #8 not needs_you after key 5"
boardq show 8 | grep -qF 'held by:' || die "E7: #8 missing held by after key 5"
ctl tree '[data-role="twb.list"] .sf-item' 2>/dev/null | jq -e '
  .nodes[0].text | contains("#8 ")
' >/dev/null || die "E7: #8 not first row after key 5"

# Click the @devkit chip by id, type the tricky body, and send.
scn 'click ".sf-ov-foot [data-role='\''twb.chips'\''] > [data-role='\''twb.chip'\''][data-id$='\''.devkit'\'']"' 'wait 500'
scn 'type "--check $(x) `y`"' 'wait 500'
waitfor '"@devkit --check $(x) `y`"'
scn 'key Enter' 'wait 500'
waitfor '"Commented on #8'
boardq show 8 | grep -qF -- '@devkit --check $(x) `y`' \
	|| die "E5: tricky comment did not round-trip through bin/board"

# Draft kept across Esc and card switch (#8 -> #13 -> #8).
scn 'key c' 'wait 200' 'type "kept-draft"' 'wait 200' 'key Escape' 'wait 200'
scn 'key Down' 'wait 200'
waitfor '"Comment on #13"'
scn 'key Up' 'wait 200'
waitfor '"PR #17"'
waitfor '"kept-draft"'
scn 'key c' 'wait 200' 'key Escape' 'wait 200' 'key Escape' 'wait 200'

# Filter to Decision + All scope so #9 stays in view when dismissed, then Reject/Restore.
scn 'click "[data-role='\''twb.kinds'\''] [data-tab='\''decision'\'']"' 'wait 200'
scn 'click "[data-role='\''twb.kinds'\''] ~ .sf-row > .sf-select:nth-child(1) > .sf-select-btn"' 'wait 200'
scn 'click ".sf-select-rows > .sf-select-opt:nth-child(8)"' 'wait 200'
waitfor '"#9 Approve WAL standby failover policy"'
scn 'key Enter' 'wait 300'
waitfor '"Comment on #9"'
waitfor '"Reject"'
scn 'key x' 'wait 500'
waitfor '"#9 → dismissed'
waitfor '"Restore"'
boardq show 9 | grep -qF 'status: dismissed' || die "E5: card #9 not dismissed in board"
scn 'click ".sf-ov-body > .sf-row.wrap > button.sf-button"' 'wait 500'
waitfor '"#9 → open'
waitfor '"Reject"'
boardq show 9 | grep -qF 'status: open' || die "E5: card #9 not restored to open in board"
scn 'key Escape' 'wait 200'
scn 'click "[data-role='\''twb.kinds'\''] [data-tab='\''all'\'']"' 'wait 200'
scn 'click "[data-role='\''twb.kinds'\''] ~ .sf-row > .sf-select:nth-child(1) > .sf-select-btn"' 'wait 200'
scn 'click ".sf-select-rows > .sf-select-opt:nth-child(1)"' 'wait 200'
waitfor '"#8 Investigate WAL stall on standby"'
pass "E5: status key/click, Reject/Restore on decision, tricky comment, per-card draft kept"

# --- E6: Monitors tab (Agents, PRs, Crons) + E13 gone-pane toast ---------------

scn 'key Tab' 'wait 300'
waitfor '"feat-wal-standby"'
waitfor '"triage-lag"'
waitfor '"pr-watcher"'
shotpair monitors-agents

# PRs sub-tab: open #17 and #42 only; merged #15 and closed #9 stay off the list.
scn 'key 2' 'wait 300'
waitfor '"tern-wayne-bot#17"'
waitfor '"tern-wayne-bot#42"'
waitgone '"tern-wayne-bot#15"'
waitgone '"tern-wayne-bot#9"'
shotpair monitors-prs

# Crons sub-tab.
scn 'key 3' 'wait 300'
waitfor '"atlas/standby-check"'
waitfor '"devkit/pr-poll"'
waitfor '"scout/peer-gc"'
shotpair monitors-crons

# E13: the ↗ of the gone agent jumps and toasts. It is the third agent row's button.
scn 'key 1' 'wait 200'
scn 'click "[data-role='\''twb.mon'\''] .sf-tbl-row:nth-child(3) button"' 'wait 400'
grep -qF 'jump toast: Pane closed (pr-watcher)' "$T/window.log" \
	|| die "E13: expected 'jump toast: Pane closed (pr-watcher)' in window.log after clicking ↗"
pass "E6+E13: Monitors Agents/PRs(open)/Crons light+dark + ↗ click toast verified"

# --- E7: Bots tab --------------------------------------------------------------

scn 'key Tab' 'wait 300'
waitfor 'triage · up'
waitfor 'watcher · offline'
waitfor 'investigator · exited'
waitfor '"4 active · 1 need you"'
waitfor '"14 wakes"'
assert_single_tab_labels
shotpair bots
pass "E7+E8: Bots tab role/uptime/offline meta, n active · m need you, wake badge, single tabs; light+dark"

# E7b: New opens an empty sheet; Edit opens prefilled; Delete on scout asks to confirm.
# scout is enabled, so bin/bot rm refuses it (E7d).
scn 'key n' 'wait 300'
waitfor '"New Bot"'
waitfor '"Create"'
shotpair bot-new
scn 'key Escape' 'wait 300'
scn 'key e' 'wait 300'
waitfor '"Save"'
shotpair bot-edit
scn 'key Escape' 'wait 300'

# Select scout (row 3) and open its Delete confirm. scout is enabled, so bin/bot rm refuses.
scn 'key Down' 'wait 200' 'key Down' 'wait 200' 'key x' 'wait 300'
waitfor '"Delete Scout?"'
waitfor '"Removes bot profile @scout."'
shotpair bot-delete-confirm
pass "E7b: New/Edit sheets and Delete confirm; light+dark"

# E7d: Delete on an enabled bot. bin/bot rm refuses; the refusal shows in the confirm modal.
scn 'click ".sf-ov-foot button.sf-button:nth-child(2)"' 'wait 500'
waitfor "it is enabled; run 'wb bot disable scout' first"
shotpair bot-delete-refused
scn 'key Escape' 'wait 300'
pass "E7d: Delete on enabled bot refused by bin/bot; refusal visible in modal; light+dark"

scn 'key Tab' 'wait 300'
waitfor '"#8 Investigate WAL stall on standby"'
pass "E7 end: back to Cards"

# E7c: card list sort select (role twb.sort, set by L2). Order: updated, created, status, kind, id.
scn 'click "[data-role='\''twb.sort'\''] > .sf-select-btn"' 'wait 200'
scn 'click ".sf-select-rows > .sf-select-opt:nth-child(3)"' 'wait 200'
waitfor '"Status"'
shotpair sort-status
scn 'click "[data-role='\''twb.sort'\''] > .sf-select-btn"' 'wait 200'
scn 'click ".sf-select-rows > .sf-select-opt:nth-child(1)"' 'wait 200'
waitfor '"Updated"'
pass "E7c: sort Status and back to Updated with light+dark shot"

# --- E9: Widget pill + hover card ----------------------------------------------

ctl widgets card tern-wayne-bot/board >/dev/null 2>&1
waitfor '"1 need you · 5 open · 1 working · 1 waiting · 4 done"'
waitfor '"asking · feat-wal-standby · atlas"'
waitfor '"CI ✕ tern-wayne-bot#17 · Investigate WAL stall on standby"'
shotpair widget
ctl widgets card >/dev/null 2>&1
ctl wait 300 >/dev/null 2>&1
pass "E9: widget pill + pinned hover card light+dark"

# --- E12: Jump to local shell pane ---------------------------------------------

BOARD_PANE="$(ctl state 2>/dev/null | jq -r '.focused.id')"
SHELL_PANE="$(ctl state 2>/dev/null | jq -r --argjson b "$BOARD_PANE" '[.panes[] | select(.id != $b)][0].id')"
[ -n "$SHELL_PANE" ] && [ "$SHELL_PANE" != "null" ] || die "E12: could not locate shell pane id"

TWB_DB="$T/bots/wayne-bot.sqlite" TWB_SHELL="$SHELL_PANE" node --no-warnings -e '
	const { DatabaseSync } = require("node:sqlite");
	const db = new DatabaseSync(process.env.TWB_DB);
	const row = db.prepare("SELECT body FROM agent_watches WHERE bot_slug = ? AND name = ?").get("atlas", "feat-wal-standby");
	const body = JSON.parse(row.body);
	body.pane = String(process.env.TWB_SHELL);
	body.mux = "tern";
	body.host = "local";
	db.prepare("UPDATE agent_watches SET body = ? WHERE bot_slug = ? AND name = ?").run(JSON.stringify(body), "atlas", "feat-wal-standby");
	db.close();
'
scn 'click "[data-role='\''twb.kinds'\''] ~ .sf-row > .sf-select:nth-child(1) > .sf-select-btn"' 'wait 200'
scn 'click ".sf-select-rows > .sf-select-opt:nth-child(2)"' 'wait 200'
waitfor '"#8 Investigate WAL stall on standby"'
scn 'key r' 'wait 600'
scn 'key Enter' 'wait 300'
waitfor '"↗ Jump"'
scn 'key g' 'wait 500'

FOCUSED_AFTER="$(ctl state 2>/dev/null | jq -r '.focused.id')"
PANES_AFTER="$(ctl state 2>/dev/null | jq '[.panes[]] | length')"
[ "$FOCUSED_AFTER" = "$SHELL_PANE" ] \
	|| die "E12: Jump focused pane $FOCUSED_AFTER instead of shell pane $SHELL_PANE"
[ "$PANES_AFTER" = 2 ] \
	|| die "E12: Jump changed pane count to $PANES_AFTER (expected 2)"

# Toggle back to Board pane and close drawer.
ctl plugins run plugin.tern-wayne-bot.toggle >/dev/null 2>&1
ctl wait 300 >/dev/null 2>&1
scn 'key Escape' 'wait 200'
pass "E12: Jump focused shell pane $SHELL_PANE with no new terminal pane"

# --- E15: monitor tables and the drawer fit the pane at 640 and 1200 px --------
# Geometry from the layout dump of each shot, not from the PNG. The board pane is the
# tallest sf-main region. A table with its -7px side margins and 7px cell padding fills
# the pane when its outer cells reach 7px past each edge; a drawer must stay inside the
# pane and end above the dock's legend line.

geo_shot() { # geo_shot <name> <mon|drawer> <label>
	ctl shot "$1" >/dev/null 2>&1
	local f="$T/shots/target/shots/tern/live/$1.layout.json"
	[ -s "$f" ] || die "E15: no layout dump for $1"
	python3 - "$f" "$2" "$3" <<'PY' || die "E15 geometry failed: $3"
import json, sys
layout, mode, label = sys.argv[1], sys.argv[2], sys.argv[3]
els = [e for e in json.load(open(layout))["elements"] if e["rect"][2] > 0 and e["rect"][3] > 0]

def toks(e):
	return e["path"].split(">")[-1].split(".")

panes = [e["rect"] for e in els if "sf-region" in toks(e) and "sf-main" in toks(e)]
if not panes:
	sys.exit(f"{label}: no board pane in the layout")
px, _, pw, _ = max(panes, key=lambda r: r[3])
px0, px1 = px, px + pw
fails = []
if mode == "mon":
	# Tern's hidden sf-tbl-probe measures every column for sizing; it is never drawn, so
	# only the visible rows count.
	cells = [e["rect"] for e in els if ("sf-tbl-c" in toks(e) or "sf-tbl-h" in toks(e))
		and "sf-tbl-probe" not in e["path"]]
	if not cells:
		fails.append("no table cells")
		detail = "no table"
	else:
		left = min(r[0] for r in cells)
		right = max(r[0] + r[2] for r in cells)
		if right - (px1 + 7) > 2:
			fails.append(f"table overflows the pane right by {right - (px1 + 7):.0f}px")
		if (px1 + 7) - right > 4:
			fails.append(f"{(px1 + 7) - right:.0f}px of empty space right of the table")
		if left < px0 - 9 or left > px0 + 2:
			fails.append(f"table left edge {left:.0f} vs pane {px0:.0f}")
		detail = f"table {left:.0f}..{right:.0f} pane {px0:.0f}..{px1:.0f}"
else:
	cards = [e["rect"] for e in els if "sf-ov-card" in toks(e)]
	docks = [e["rect"] for e in els if "sf-dock" in toks(e) and "sf-region" in toks(e)]
	if not cards or not docks:
		fails.append("no drawer card or dock in the layout")
		detail = "no drawer"
	else:
		card = max(cards, key=lambda r: r[2] * r[3])
		dock_top = max(docks, key=lambda r: r[1])[1]
		bottom = card[1] + card[3]
		if bottom > dock_top + 1:
			fails.append(f"drawer bottom {bottom:.0f} covers the dock at {dock_top:.0f}")
		if card[0] < px0 - 1 or card[0] + card[2] > px1 + 1:
			fails.append(f"drawer {card[0]:.0f}..{card[0] + card[2]:.0f} leaves the pane {px0:.0f}..{px1:.0f}")
		detail = f"drawer x {card[0]:.0f}..{card[0] + card[2]:.0f} bottom {bottom:.0f} dock {dock_top:.0f}"
if fails:
	sys.exit(f"{label}: " + "; ".join(fails) + f" [{detail}]")
print(f"GEO {label}: {detail}")
PY
}

for W in 640 1200; do
	ctl size "$W" 1000 >/dev/null 2>&1
	ctl wait 400 >/dev/null 2>&1
	# Tab walks Cards -> Monitors -> Bots -> Cards. Return to Cards by its legend, then
	# open the drawer on the selected card.
	for _ in 1 2 3; do
		if ctl tree 2>/dev/null | grep -aqF -- '"↑↓ select · Enter open · f kind · s scope · o owner"'; then break; fi
		scn 'key Tab' 'wait 300'
	done
	waitfor '"↑↓ select · Enter open · f kind · s scope · o owner"'
	scn 'key Enter' 'wait 400'
	waitfor '"Esc close · 1-5 status · x dismiss · c comment · w wake"'
	geo_shot "geo-drawer-$W" drawer "drawer@$W"
	scn 'key Escape' 'wait 300'
	scn 'key Tab' 'wait 400'
	for sub in 1 2 3; do
		scn "key $sub" 'wait 300'
		geo_shot "geo-mon-$W-$sub" mon "monitors-$sub@$W"
	done
	scn 'key Tab' 'wait 300' 'key Tab' 'wait 300'
done
ctl size 1280 1000 >/dev/null 2>&1
ctl wait 400 >/dev/null 2>&1
pass "E15: monitor tables fill the pane and the drawer clears the dock at 640 and 1200 px"

# --- E8: v1 board Ignore disabled (isolated short window+daemon) ---------------

"$REPO/scripts/seed.sh" --bots "$T/v1"
"$REPO/scripts/seed.sh" --v1 "$T/v1"

(
	export TERN_CONFIG_DIR="$T/v1/config"
	export TERN_DAEMON_SOCKET="$T/v1/d.sock"
	export STENCIL_LOG_DIR="$T/v1/logs"
	export STENCIL_LOG='warn,stencil=info,tern::plugin=debug'
	export WAYNE_BOTS_DIR="$T/v1/bots"
	export WAYNE_BOT_PEERS_DIR="$T/v1/peers"
	CTL_SOCK="$T/v1/ctl.sock"
	tern plugin link "$REPO" >/dev/null 2>&1
	cd "$T/v1/shots"
	nohup tern --control "$CTL_SOCK" >>"$T/v1/window.log" 2>&1 &
	WIN_V1=$!
	for i in $(seq 1 80); do [ -S "$CTL_SOCK" ] && break; sleep 0.25; done
	[ -S "$CTL_SOCK" ] || die "E8: v1 window never came up"
	ctl wait 2000 >/dev/null 2>&1
	dismiss_welcome
	ctl size 1280 1000 >/dev/null 2>&1
	open_board
	waitfor '"#4 Investigate WAL stall on standby"'
	scn 'click ".sf-list .sf-item"' 'wait 200' 'key Up' 'wait 150' 'key Enter' 'wait 300'
	waitfor '"Comment on #4"'
	waitfor '"Ignore"'
	waitfor '"Esc close · 1-4 status · x dismiss · c comment · w wake"'
	if ctl tree '.sf-overlay' 2>/dev/null | grep -aqF '"Needs you"'; then
		die "E8: v1 board unexpectedly showed Needs you button"
	fi
	scn 'key x' 'wait 300'
	waitfor '"Requires board v2"'
	shotpair drawer-v1
	pass "E8: v1 board shows disabled Ignore and 'Requires board v2' on x; light+dark"
	ctl quit >/dev/null 2>&1 || true
	sleep 1
	kill "$WIN_V1" 2>/dev/null || true
	pkill -f "tern --control $T/v1/ctl.sock" 2>/dev/null || true
	for p in $(pgrep -f "daemon --socket $T/v1/d.sock" 2>/dev/null || true); do kill "$p" 2>/dev/null || true; done
) || die "E8 scenario failed"
WIN_V1=""
SHOTS+=("drawer-v1-light" "drawer-v1-dark")
if [ -f "$T/v1/sleep.pid" ]; then kill "$(cat "$T/v1/sleep.pid")" 2>/dev/null || true; fi

# --- E10: failing WAYNE_BOARD_BIN keeps draft (isolated short window+daemon) ---

cat > "$T/fail-board" <<'STUB'
#!/bin/sh
echo 'Error: board is busy' >&2
exit 1
STUB
chmod +x "$T/fail-board"

(
	export TERN_CONFIG_DIR="$T/fail/config"
	export TERN_DAEMON_SOCKET="$T/fail/d.sock"
	export STENCIL_LOG_DIR="$T/fail/logs"
	export STENCIL_LOG='warn,stencil=info,tern::plugin=debug'
	export WAYNE_BOTS_DIR="$T/bots"
	export WAYNE_BOT_PEERS_DIR="$T/peers"
	export WAYNE_BOARD_BIN="$T/fail-board"
	CTL_SOCK="$T/fail/ctl.sock"
	tern plugin link "$REPO" >/dev/null 2>&1
	cd "$T/fail/shots"
	nohup tern --control "$CTL_SOCK" >>"$T/fail/window.log" 2>&1 &
	WIN2=$!
	for i in $(seq 1 80); do [ -S "$CTL_SOCK" ] && break; sleep 0.25; done
	[ -S "$CTL_SOCK" ] || die "E10: second window never came up"
	ctl wait 2000 >/dev/null 2>&1
	dismiss_welcome
	ctl size 1280 1000 >/dev/null 2>&1
	open_board
	waitfor '"#8 Investigate WAL stall on standby"'
	scn 'click "[data-role='\''twb.kinds'\''] ~ .sf-row > .sf-select:nth-child(1) > .sf-select-btn"' 'wait 200'
	scn 'click ".sf-select-rows > .sf-select-opt:nth-child(2)"' 'wait 200'
	scn 'click ".sf-list .sf-item"' 'wait 200' 'key Down' 'wait 150' 'key Enter' 'wait 300'
	waitfor '"Comment on #8"'
	scn 'key c' 'wait 200' 'type "hello"' 'wait 200' 'key Enter' 'wait 500'
	waitfor '"#8 comment failed: board is busy"'
	waitfor '"hello"' 8 || die "E10: the draft was not kept"
	shotpair comment-err
	pass "E10: failure notice '#8 comment failed: board is busy'; draft kept; light+dark"
	ctl quit >/dev/null 2>&1 || true
	sleep 1
	kill "$WIN2" 2>/dev/null || true
	pkill -f "tern --control $T/fail/ctl.sock" 2>/dev/null || true
	for p in $(pgrep -f "daemon --socket $T/fail/d.sock" 2>/dev/null || true); do kill "$p" 2>/dev/null || true; done
) || die "E10 scenario failed"
WIN2=""
SHOTS+=("comment-err-light" "comment-err-dark")

# --- E14: reload leaves 1 reader; clean logs; legacy board.sqlite absent --------

tern plugin reload >/dev/null 2>&1 || die "E14: tern plugin reload failed"
READERS=0
for i in $(seq 1 20); do
	READERS=$(ps --ppid "$DPID" -o args= | grep -c 'twb.mjs watch' || true)
	[ "$READERS" -eq 1 ] && break
	sleep 0.5
done
[ "$READERS" -eq 1 ] \
	|| die "E14: expected exactly 1 twb.mjs watch process after reload, found $READERS"
READER_PID=$(pgrep -P "$DPID" -f twb.mjs | head -1)
DAEMON_CHILDREN=$(ps --ppid "$DPID" -o args= 2>/dev/null | grep -c 'twb.mjs watch' || true)
[ "$DAEMON_CHILDREN" -ge 1 ] || die "E14: the reader is not a child of the isolated daemon"
LIST="$(tern plugin list 2>/dev/null)" || true
grep -q 'tern-wayne-bot.*ready' <<<"$LIST" || die "E14: plugin list not ready after reload: $LIST"
pass "E14: after reload exactly one reader (pid $READER_PID, daemon child), plugin still ready"

if grep -rnE 'plugin handler failed|exceeded|failed to load|board\.css' \
		"$T/logs" "$T/window.log" "$T/v1/logs" "$T/v1/window.log" "$T/fail/logs" "$T/fail/window.log" >/dev/null 2>&1; then
	grep -rnE 'plugin handler failed|exceeded|failed to load|board\.css' \
		"$T/logs" "$T/window.log" "$T/v1/logs" "$T/v1/window.log" "$T/fail/logs" "$T/fail/window.log" >&2
	die "E14: plugin error or board.css lines found in the logs"
fi
pass "E14: zero 'plugin handler failed' / 'exceeded' / 'failed to load' / 'board.css' lines in all logs"

test ! -e ~/.wayne/bots/board.sqlite \
	|| die "E14: legacy ~/.wayne/bots/board.sqlite appeared during the run"
pass "E14: legacy ~/.wayne/bots/board.sqlite still absent"

# --- E1: live database snapshot read-only check --------------------------------

LIVE_DB="$HOME/.wayne/bots/wayne-bot.sqlite"
MTIME_BEFORE=""
if [ -e "$LIVE_DB" ]; then
	MTIME_BEFORE="$(stat -c '%Y.%y' "$LIVE_DB")"
fi
SNAP_JSON="$(env -u WAYNE_BOTS_DIR -u WAYNE_BOT_PEERS_DIR node --no-warnings "$REPO/lib/twb.mjs" snapshot)" \
	|| die "E1: live snapshot command failed"
node --no-warnings -e '
	const s = JSON.parse(process.argv[1]);
	if (s.v !== 2) throw new Error("expected v === 2, got " + s.v);
	if (s.board.state === "ok") {
		if (s.board.schema < 1 || s.board.schema > 4) throw new Error("unexpected schema " + s.board.schema);
		for (const [k, v] of Object.entries(s.board.caps)) {
			const want = k === "needsYou" ? s.board.schema >= 4 : s.board.schema >= 2;
			if (v !== want) throw new Error(`cap ${k} was ${v}, expected ${want} for schema ${s.board.schema}`);
		}
	}
' "$SNAP_JSON" || die "E1: live snapshot validation failed"
if [ -e "$LIVE_DB" ]; then
	MTIME_AFTER="$(stat -c '%Y.%y' "$LIVE_DB")"
	[ "$MTIME_BEFORE" = "$MTIME_AFTER" ] || die "E1: live DB mtime changed ($MTIME_BEFORE -> $MTIME_AFTER)"
fi
pass "E1: live snapshot v=2 valid and live DB mtime unchanged"

# --- teardown + shot collection ------------------------------------------------

ctl quit >/dev/null 2>&1 || true
sleep 1
kill "$WIN" 2>/dev/null || true
sleep 1
pkill -f "tern --control $T/ctl.sock" 2>/dev/null || true
for p in $(pgrep -f "daemon --socket $T/d.sock" 2>/dev/null || true); do kill "$p" 2>/dev/null || true; done
cleanup
WIN=""; DPID=""

LIVE="$T/shots/target/shots/tern/live"
V1LIVE="$T/v1/shots/target/shots/tern/live"
FAILLIVE="$T/fail/shots/target/shots/tern/live"
for name in "${SHOTS[@]}"; do
	if [ -s "$LIVE/$name.png" ]; then cp "$LIVE/$name.png" "$OUT/"
	elif [ -s "$V1LIVE/$name.png" ]; then cp "$V1LIVE/$name.png" "$OUT/"
	elif [ -s "$FAILLIVE/$name.png" ]; then cp "$FAILLIVE/$name.png" "$OUT/"
	else die "shot $name.png was never captured"; fi
done
printf 'shots written to %s:\n' "$OUT"
for name in "${SHOTS[@]}"; do printf '  %s.png\n' "$name"; done
pass "SHOTS OK: ${#SHOTS[@]} PNGs, scenarios E1-E14"
