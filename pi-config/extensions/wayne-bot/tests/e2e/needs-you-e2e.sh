#!/usr/bin/env bash
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
PKG=$(cd "$HERE/../.." && pwd)
OLD=${NYOU_OLD_BUILD:-}
if [[ -z "$OLD" || ! -x "$OLD/pi-config/extensions/wayne-bot/bin/wb" ]]; then
  printf 'FAIL E5 old build: set NYOU_OLD_BUILD to a 60bf98d checkout\n' >&2
  exit 1
fi

T=$(mktemp -d /tmp/wb-e2e-XXXX)
DAEMON=""
BRIDGE=""
trap '[[ -z "$BRIDGE" ]] || kill "$BRIDGE" 2>/dev/null || true; [[ -z "$DAEMON" ]] || kill "$DAEMON" 2>/dev/null || true; wait 2>/dev/null || true; rm -rf "$T"' EXIT
export HOME="$T/home"
export WAYNE_BOTS_DIR="$T/bots"
export WAYNE_BOT_PEERS_DIR="$T/peers"
unset WAYNE_BOT WAYNE_BOT_INBOX WAYNE_INBOX_DIR
mkdir -p "$HOME/.wayne/inbox"
WB="$PKG/bin/wb"
OLD_WB="$OLD/pi-config/extensions/wayne-bot/bin/wb"

fail() { printf 'FAIL %s: %s\n' "$1" "$2" >&2; exit 1; }
pass() { printf 'PASS %s\n' "$1"; }
need() { local output=$1 needle=$2 where=$3; [[ "$output" == *"$needle"* ]] || fail "$where" "missing '$needle'"; }
not_need() { local output=$1 needle=$2 where=$3; [[ "$output" != *"$needle"* ]] || fail "$where" "unexpected '$needle'"; }
run() { "$WB" "$@"; }
list_ids() { run --bot alpha board ls --all | awk '/^#/ {print $1}' | sort -n; }
wait_status() {
  local expect=$1 scenario=$2 deadline=$((SECONDS + 5)) out
  while (( SECONDS <= deadline )); do
    out=$(run --bot alpha board show 1 2>/dev/null || true)
    if [[ "$out" == *"status: $expect"* ]]; then printf '%s' "$out"; return 0; fi
    sleep .1
  done
  fail "$scenario" "status did not become $expect: $out"
}
wait_daemon() {
  local deadline=$((SECONDS + 5)) out
  while (( SECONDS <= deadline )); do
    out=$(run daemon status 2>/dev/null || true)
    if [[ "$out" == *"alpha  hosted"* ]]; then printf '%s\n' "$out"; return 0; fi
    sleep .1
  done
  fail "daemon" "alpha was not hosted: $out"
}
start_daemon() {
  run daemon run >"$T/daemon.out" 2>"$T/daemon.err" & DAEMON=$!
  wait_daemon >/dev/null
}
stop_daemon() {
  if [[ -n "$DAEMON" ]]; then kill "$DAEMON" 2>/dev/null || true; wait "$DAEMON" 2>/dev/null || true; DAEMON=""; fi
  local rc=0
  run daemon status >/dev/null 2>&1 || rc=$?
  (( rc != 0 )) || fail "daemon teardown" "daemon still running"
}
insert_watch() {
  node --input-type=module - "$WAYNE_BOTS_DIR/wayne-bot.sqlite" <<'NODE'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec('PRAGMA busy_timeout=5000');
db.prepare("INSERT INTO agent_watches (bot_slug,name,ord,body) VALUES (?,?,?,?) ON CONFLICT(bot_slug,name) DO UPDATE SET body=excluded.body").run('alpha','feat-x',0,JSON.stringify({name:'feat-x',mux:'tern',pane:'p1',host:'local',since:'2026-12-15 00:00:00',goal:'feat-x work'}));
db.close();
NODE
}
append_event() {
  local type=$1 seq=$2 extra=${3:-}
  local ask= error=
  if [[ "$type" == ask ]]; then ask=',"ask":{"id":"q-'"$seq"'","kind":"ask","question":"Choose?"}'; fi
  if [[ "$type" == error-idle ]]; then type=idle; error=',"error":"boom"'; fi
  printf '{"v":1,"ts":"2026-12-15T00:00:%02d.000Z","name":"feat-x","host":"%s","pid":4242,"session":"sess-1","seq":%d,"type":"%s"%s%s%s}\n' "$seq" "$(hostname)" "$seq" "$type" "$ask" "$error" "$extra" >> "$HOME/.wayne/inbox/agent-events.jsonl"
}

# E1
run bot new alpha >/dev/null
run --bot alpha board create "feat-x work" --owner alpha | grep -q 'created #1'
insert_watch
run --bot alpha board update 1 --agent feat-x | grep -q 'bound #1'
start_daemon
append_event working 1
sleep .2
append_event ask 2
need "$(wait_status needs_you E1)" 'status: needs_you' E1
append_event ask-resolved 3
need "$(wait_status working E1)" 'status: working' E1
append_event idle 4
sleep 4
need "$(run --bot alpha board show 1)" 'status: waiting' E1
[[ $(list_ids | wc -l) -eq 1 ]] || fail E1 'board did not list exactly one card'
stop_daemon
pass E1

# E2
rm -rf "$T"; T=$(mktemp -d /tmp/wb-e2e-XXXX); HOME="$T/home"; WAYNE_BOTS_DIR="$T/bots"; WAYNE_BOT_PEERS_DIR="$T/peers"; export HOME WAYNE_BOTS_DIR WAYNE_BOT_PEERS_DIR; mkdir -p "$HOME/.wayne/inbox"
run bot new alpha >/dev/null
run --bot alpha board create "sign off UI PR" --owner alpha | grep -q 'created #1'
run --bot alpha board wait 1 -- 'Sign off the UI?' | grep -q 'needs_you #1'
insert_watch
run --bot alpha board update 1 --agent feat-x >/dev/null
start_daemon
append_event working 11; append_event idle 12; append_event ended 13
sleep 4
out=$(run --bot alpha board show 1)
need "$out" 'status: needs_you' E2
need "$out" 'held by: alpha' E2
run --bot alpha board update 1 --status done >/dev/null
out=$(run --bot alpha board show 1)
need "$out" 'status: done' E2
not_need "$out" 'held by:' E2
stop_daemon
pass E2

# E3/E4
rm -rf "$T"; T=$(mktemp -d /tmp/wb-e2e-XXXX); HOME="$T/home"; WAYNE_BOTS_DIR="$T/bots"; WAYNE_BOT_PEERS_DIR="$T/peers"; export HOME WAYNE_BOTS_DIR WAYNE_BOT_PEERS_DIR; mkdir -p "$HOME/.wayne/inbox"
run bot new alpha >/dev/null
run --bot alpha board create "feat-x work" --owner alpha | grep -q 'created #1'
insert_watch
run --bot alpha board update 1 --agent feat-x >/dev/null
start_daemon
# Keep each turn's owed action live while the next turn arrives; the final verdict converts all three together.
ID=()
for seq in 21 22 23; do
  append_event idle "$seq" ",\"text\":\"output-$seq\""
  sleep 1
  id=$(run --bot alpha inbox ls | awk -F '\t' -v seq="$seq" '$10 ~ "output-" seq {print $1}' | tail -1)
  [[ -n "$id" ]] || fail E3 "idle $seq made no row"
  ID+=("$id")
  run --bot alpha inbox set "$id" --state claimed >/dev/null
done
run --bot alpha inbox done "${ID[@]}" --verdict waiting-user --note 'Pick exit (ii) or (v)?' >/dev/null
[[ $(list_ids | wc -l) -eq 1 ]] || fail E3 'ask fold minted another card'
out=$(run --bot alpha board show 1)
need "$out" 'status: needs_you' E3
need "$out" 'held by: rule' E3
for id in "${ID[@]}"; do need "$out" "ask #$id" E3; done
pass E3
run --bot alpha inbox done "${ID[@]}" --verdict nothing-pending --note answered >/dev/null
out=$(run --bot alpha board show 1)
need "$out" 'status: waiting' E4
not_need "$out" 'held by:' E4
[[ $(list_ids | wc -l) -eq 1 ]] || fail E4 'board cardinality changed'
stop_daemon
pass E4

# E5: old build creates v3, current build migrates and replays it, old build then reads/writes it.
rm -rf "$T"; T=$(mktemp -d /tmp/wb-e2e-XXXX); HOME="$T/home"; WAYNE_BOTS_DIR="$T/bots"; WAYNE_BOT_PEERS_DIR="$T/peers"; export HOME WAYNE_BOTS_DIR WAYNE_BOT_PEERS_DIR; mkdir -p "$HOME/.wayne/inbox"
"$OLD_WB" bot new alpha >/dev/null
for spec in 'waiting one' 'working feat-x' 'open three' 'done four' 'dismissed five'; do read -r status title <<< "$spec"; "$OLD_WB" --bot alpha board create "$title" --owner alpha --status "$status" >/dev/null; done
# Add two comments and one pending wake to #1 with the old CLI.
"$OLD_WB" --bot alpha board comment 1 first >/dev/null
"$OLD_WB" --bot alpha board comment 1 second >/dev/null
# Bind #2 in v3, then replace the watch body directly because old build cannot use the new sensor cursor format.
insert_watch
"$OLD_WB" --bot alpha board update 2 --agent feat-x >/dev/null
node --input-type=module - "$WAYNE_BOTS_DIR/wayne-bot.sqlite" <<'NODE'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
db.exec("UPDATE board_cards SET status='waiting', source_key='old-held-source', source_event_key='e1' WHERE id=1");
db.prepare("INSERT INTO board_wakes (event_id,target_bot,card_id,created_at) SELECT 1,'alpha',1,? WHERE EXISTS (SELECT 1 FROM board_events WHERE id=1)").run(new Date().toISOString());
db.close();
NODE
append_event working 31; append_event idle 32
run --bot alpha board ls --all >/dev/null
start_daemon
sleep 4
ver=$(node --input-type=module -e "import {DatabaseSync} from 'node:sqlite';const d=new DatabaseSync(process.argv[1]);console.log(d.prepare('PRAGMA user_version').get().user_version);d.close()" "$WAYNE_BOTS_DIR/wayne-bot.sqlite")
[[ "$ver" == 4 ]] || fail E5 "user_version $ver, not 4"
listing=$(run --bot alpha board ls --all)
for expected in '#1  needs_you' '#2  waiting' '#3  open' '#4  done' '#5  dismissed'; do need "$listing" "$expected" E5; done
out=$(run --bot alpha board show 1)
need "$out" 'held by: migrated' E5
need "$out" 'first' E5
need "$out" 'second' E5
old_listing=$("$OLD_WB" --bot alpha board ls --all)
for id in 1 2 3 4 5; do [[ "$old_listing" == *"#$id "* ]] || fail E5 "old build missed #$id"; done
"$OLD_WB" --bot alpha board create 'old readable write' --owner alpha >/dev/null
[[ $("$OLD_WB" --bot alpha board update 3 --status working 2>&1; printf ':exit:%s' "$?") == *':exit:0'* ]] || fail E5 'old update of unheld card failed'
held_fail=$("$OLD_WB" --bot alpha board update 1 --status working 2>&1; printf ':exit:%s' "$?")
[[ "$held_fail" == *':exit:1'* && "$held_fail" == *CHECK* ]] || fail E5 "held old update did not fail constraint: $held_fail"
# Old auto upsert of the held source must fail under v4's constraint without mutating it.
old_auto=$("$OLD_WB" --bot alpha board auto upsert --key 'old-held-source' --event e2 --title held --kind work --status working 2>&1; printf ':exit:%s' "$?")
[[ "$old_auto" == *':exit:1'* && "$old_auto" == *CHECK* ]] || fail E5 "held old auto upsert did not fail constraint: $old_auto"
held_before=$(run --bot alpha board show 1)
need "$held_before" 'status: needs_you' E5
need "$held_before" 'held by: migrated' E5
append_event idle 33
sleep 1
need "$(run --bot alpha board show 1)" 'status: needs_you' E5
TOKEN="$T/token"
"$PKG/bin/bridge" token issue local --out "$TOKEN" >/dev/null
"$PKG/bin/bridge" serve --port 0 >"$T/bridge.out" 2>"$T/bridge.err" & BRIDGE=$!
for _ in $(seq 1 50); do [[ -s "$T/bridge.out" ]] && grep -q 'bridge listening' "$T/bridge.out" && break; sleep .1; done
port=$(sed -n 's/.*127\.0\.0\.1://p' "$T/bridge.out" | tail -1)
[[ -n "$port" ]] || fail E5 'bridge did not listen'
bridge_rows=$(WAYNE_BRIDGE_URL="http://127.0.0.1:$port" WAYNE_BRIDGE_TOKEN_FILE="$TOKEN" node "$PKG/remote/remote-board.cjs" list --all)
for id in 1 2 3 4 5; do [[ "$bridge_rows" == *"#$id "* ]] || fail E5 "bridge missed #$id"; done
kill "$BRIDGE" 2>/dev/null || true; wait "$BRIDGE" 2>/dev/null || true; BRIDGE=""
stop_daemon
pass E5
