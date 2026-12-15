#!/usr/bin/env bash
# tern-wayne-bot — real-Tern wake shots (list badge, drawer row, editor).
#
# Usage: xvfb-run -a scripts/shots-wake.sh [OUTDIR]
#
# Owns a throwaway environment under $TWB_E2E_ROOT (default /tmp/twb-wake): its own
# Tern config, daemon socket, log dir, bots and peers directories seeded through
# scripts/seed.sh, and one isolated window. Never touches ~/.wayne/bots or the
# running daemon. Mode is `after` when `bin/board update --help` lists --wake-at,
# else `before`. Every shot is light and dark, copied into OUTDIR. Any failed
# check exits non-zero.
#
# Both modes: seed --bots then --board --v2, answer the board-host prompt, open
# the Board, and shoot wake-list and wake-drawer (the drawer of the card that
# carries the one-shot wake).
# `after` only: arm two cards through bin/board, shoot the armed list and drawer,
# then an unarmed drawer, its editor, the +2h preset, and the clear.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:-$REPO/shots}"
T="${TWB_E2E_ROOT:-/tmp/twb-wake}"
CTL_SOCK="$T/ctl.sock"
SIBLING_BOARD_BIN="$(cd "$REPO/.." && pwd)/pi-config/extensions/wayne-bot/bin/board"
if [[ -n "${WAYNE_BOARD_BIN:-}" ]]; then
	BOARD_BIN="$WAYNE_BOARD_BIN"
elif [[ -x "$SIBLING_BOARD_BIN" ]]; then
	BOARD_BIN="$SIBLING_BOARD_BIN"
else
	BOARD_BIN="$HOME/wayne-skills/pi-config/extensions/wayne-bot/bin/board"
fi
# The window inherits this: the drawer's presses (model.boardBin) and seed.sh
# both prefer $WAYNE_BOARD_BIN, so they run the same build the script resolved
# instead of whatever $WAYNE_SKILLS_DIR points at.
export WAYNE_BOARD_BIN="$BOARD_BIN"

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
	"$T/scn.txt" "$T/window.log" "$T/seed-board.log"; do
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
[ -n "$NODE_DIR" ] || { echo "shots-wake.sh: no Node >= 22.13 found" >&2; exit 1; }
export PATH="$NODE_DIR:$PATH"

WIN=""; DPID=""; CLEANED=0
cleanup() {
	[ "$CLEANED" = 1 ] && return 0
	CLEANED=1
	[ -n "$WIN" ] && kill "$WIN" 2>/dev/null || true
	pkill -f "tern --control $T/ctl.sock" 2>/dev/null || true
	local p
	for p in $(pgrep -f "daemon --socket $T/d.sock" 2>/dev/null || true); do kill "$p" 2>/dev/null || true; done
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
open_card() { # open_card <title text> — click the list card whose label starts with it
	local title="$1" pos
	# The dump lists items in tree order but carries no text, so take the
	# position from the tree and the point from the dump.
	pos="$(ctl tree 2>/dev/null | python3 -c '
import json, sys
title = sys.argv[1]
d = json.load(sys.stdin)
n = 0
found = None
def walk(node):
    global n, found
    if isinstance(node, dict):
        t = str(node.get("text") or "")
        if t.startswith("#") and " " in t and node.get("tag") == "span":
            n += 1
            if t.startswith(title):
                found = n
        for c in node.get("children", []):
            walk(c)
    elif isinstance(node, list):
        for c in node:
            walk(c)
walk(d.get("tree", d))
print(found or "")
' "$title")"
	[ -n "$pos" ] || die "card not in list: $title"
	local at
	at="$(ctl dump "[data-role='twb.list'] .sf-item" 2>/dev/null | python3 -c '
import json, sys
pos = int(sys.argv[1])
d = json.load(sys.stdin)
els = d.get("elements", [])
if pos < 1 or pos > len(els):
    sys.exit(1)
x, y, w, h = els[pos - 1]["rect"]
print(int(x + w / 2), int(y + h / 2))
' "$pos")" || die "no dump rect for list position $pos ($title)"
	scn "click $at" 'wait 500'
}
SHOTS=()

# The card that carries the one-shot wake, and the unarmed card the editor and
# preset presses act on. Both stay open through the seed.
ONESHOT_ID=8
ONESHOT_TITLE="#8 Investigate WAL stall on standby"
UNARMED_ID=5
UNARMED_TITLE="#5 Audit worker retry backoff"

# --- setup ---------------------------------------------------------------------

rm -rf "$T"
mkdir -p "$T/config" "$T/logs" "$T/shots" "$OUT"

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
"$REPO/scripts/seed.sh" --board "$T" >"$T/seed-board.log" 2>&1
"$REPO/scripts/seed.sh" --v2 "$T" >>"$T/seed-board.log" 2>&1
pass "seeded bots atlas/devkit/scout and a v2 board"

# `after` when this build's bin/board knows the wake flags.
MODE="before"
if "$BOARD_BIN" update --help 2>&1 | grep -q -- '--wake-at'; then
	MODE="after"
fi
pass "mode: $MODE"

# Opening the board migrates a v3 seed to the wake schema. On base code the
# file has no wake columns and the command is a no-op read.
boardq show "$ONESHOT_ID" >/dev/null
pass "board readable (schema migrated where this build supports it)"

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

# The first toggle opens the board-host prompt when no host is stored. The
# isolated window's only host is the local one; its name is what the prompt
# must match.
HOST_NAME="$(ctl state 2>/dev/null | jq -r '.hosts.current')"
[ -n "$HOST_NAME" ] && [ "$HOST_NAME" != "null" ] || die "no local host name in window state"
ctl plugins run plugin.tern-wayne-bot.toggle >/dev/null 2>&1
waitfor 'Tern host name or address of the board'
scn "type \"$HOST_NAME\"" 'key Enter' 'wait 400'
# The prompt's answer is stored; the toggle again opens the Board block.
ctl plugins run plugin.tern-wayne-bot.toggle >/dev/null 2>&1
waitfor "\"$ONESHOT_TITLE\""
waitfor "\"$UNARMED_TITLE\""
pass "board open on host $HOST_NAME"

# --- both modes: the list and the one-shot card's drawer ----------------------
# `before` uses the packet's names. `after` keeps these unarmed shots too, under
# distinct names, because the armed shots below reuse wake-list and wake-drawer.

LIST_NAME="wake-list"
DRAWER_NAME="wake-drawer"
if [ "$MODE" = "after" ]; then
	LIST_NAME="wake-list-unarmed"
	DRAWER_NAME="wake-drawer-before-arm"
fi

shotpair "$LIST_NAME"
pass "$LIST_NAME: card list light+dark"

# The one-shot card is the seed's most recently updated, so it leads the list.
scn 'click "[data-role='\''twb.list'\''] .sf-item"' 'wait 500'
waitfor '"Comment on #8"'
waitfor "\"$ONESHOT_TITLE\""
shotpair "$DRAWER_NAME"
pass "$DRAWER_NAME: drawer of #$ONESHOT_ID light+dark"
scn 'key Escape' 'wait 300'

if [ "$MODE" = "before" ]; then
	# Base code has no wake row. The list and the drawer are the whole proof.
	:
else
	# --- after: arm two cards, then the unarmed drawer, editor, preset, clear --

	boardq update "$ONESHOT_ID" --wake-at '+2h' --wake-note 'check prod /health' >/dev/null
	boardq show "$ONESHOT_ID" | grep -qF 'wake note: check prod /health' \
		|| die "one-shot wake note did not land on #$ONESHOT_ID"
	boardq update 10 --wake-cron '0 9 * * 1-5' --wake-note 'nightly CI' >/dev/null
	boardq show 10 | grep -qF 'wake note: nightly CI' \
		|| die "cron wake note did not land on #10"
	pass "armed #$ONESHOT_ID (+2h) and #10 (cron)"

	# The feed polls; wait until both armed badges reach the list.
	scn 'key r' 'wait 600'
	waitfor '⏰'
	waitfor '↻'
	shotpair wake-list
	pass "wake-list armed: both wake badges on the list"

	# Arming reorders the list, so the one-shot card is no longer the first row.
	open_card "$ONESHOT_TITLE"
	waitfor '"Comment on #8"'
	waitfor 'check prod /health'
	waitfor '"Edit"'
	waitfor '"✕"'
	shotpair wake-drawer
	pass "wake-drawer armed: badge, Edit, clear, note line"
	scn 'key Escape' 'wait 300'

	# The unarmed card. Arming reorders the list, and the scenario selector
	# language has no text match, so click the card at the position its label
	# occupies in the dump (the dump lists items in tree order).
	open_card "$UNARMED_TITLE"
	waitfor "\"Comment on #$UNARMED_ID\""
	waitfor '"+2h"'
	waitfor '"…"'
	shotpair wake-drawer-unarmed
	pass "wake-drawer-unarmed: presets on #$UNARMED_ID"

	scn 'click "[data-role='\''twb.wake'\''] button:last-child"' 'wait 400'
	waitfor '"Save"'
	waitfor '"Cancel"'
	shotpair wake-editor
	pass "wake-editor: editor open on #$UNARMED_ID"
	scn 'key Escape' 'wait 300'
	waitfor '"+2h"'

	# E11: the +2h preset arms the card. The row's first child is the ⏰ text, so
	# the second *button* (+30m, +2h, +1d, 09:00, …) is nth-of-type(2), and the
	# proof is the armed row (Edit) rather than the ⏰ the presets already show.
	scn 'click "[data-role='\''twb.wake'\''] button:nth-of-type(2)"' 'wait 1200'
	waitfor '"Edit"'
	boardq show "$UNARMED_ID" | grep -qF 'wake: 20' \
		|| die "E11: +2h preset did not arm #$UNARMED_ID"
	shotpair wake-after-preset
	pass "wake-after-preset: #$UNARMED_ID armed by the +2h preset"

	# E16: clearing returns the presets. The armed line nests badge+Edit in an
	# inner row, so the clear button is the outer row's own last button, not
	# the last button in the subtree.
	scn 'click "[data-role='\''twb.wake'\''] > .sf-row > button:last-child"' 'wait 800'
	waitfor '"+30m"'
	waitfor '"+2h"'
	waitgone '"Edit"'
	boardq show "$UNARMED_ID" | grep -qF 'wake: -' \
		|| die "E16: clear did not disarm #$UNARMED_ID"
	shotpair wake-after-clear
	pass "wake-after-clear: presets back on #$UNARMED_ID"
fi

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
for name in "${SHOTS[@]}"; do
	src="$LIVE/$name.png"
	[ -f "$src" ] || die "missing shot: $src"
	cp "$src" "$OUT/$name.png"
done
printf 'shots written to %s:\n' "$OUT"
for name in "${SHOTS[@]}"; do printf '  %s.png\n' "$name"; done
pass "SHOTS-WAKE OK ($MODE): ${#SHOTS[@]} PNGs"
