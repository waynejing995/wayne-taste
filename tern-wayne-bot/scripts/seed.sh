#!/usr/bin/env bash
set -euo pipefail

SCRIPT_REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SIBLING_BOARD_BIN="$(cd "$SCRIPT_REPO/.." && pwd)/pi-config/extensions/wayne-bot/bin/board"
if [[ -n "${WAYNE_BOARD_BIN:-}" ]]; then
  BOARD_BIN="$WAYNE_BOARD_BIN"
elif [[ -x "$SIBLING_BOARD_BIN" ]]; then
  BOARD_BIN="$SIBLING_BOARD_BIN"
elif [[ -n "${WAYNE_SKILLS_DIR:-}" ]]; then
  BOARD_BIN="$WAYNE_SKILLS_DIR/pi-config/extensions/wayne-bot/bin/board"
else
  BOARD_BIN="$HOME/wayne-skills/pi-config/extensions/wayne-bot/bin/board"
fi

find_node_dir() {
  if [[ -n "${WAYNE_TWB_NODE:-}" ]] && [[ -x "${WAYNE_TWB_NODE}" ]]; then
    dirname "${WAYNE_TWB_NODE}"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    local ver
    ver="$(node -v 2>/dev/null || true)"
    if [[ "$ver" =~ ^v([0-9]+)\.([0-9]+) ]]; then
      local maj="${BASH_REMATCH[1]}" min="${BASH_REMATCH[2]}"
      if (( maj > 22 || (maj == 22 && min >= 13) )); then
        dirname "$(command -v node)"
        return 0
      fi
    fi
  fi
  local candidate
  for candidate in "$HOME"/.nvm/versions/node/v*/bin/node; do
    [[ -x "$candidate" ]] || continue
    local ver
    ver="$("$candidate" -v 2>/dev/null || true)"
    if [[ "$ver" =~ ^v([0-9]+)\.([0-9]+) ]]; then
      local maj="${BASH_REMATCH[1]}" min="${BASH_REMATCH[2]}"
      if (( maj > 22 || (maj == 22 && min >= 13) )); then
        dirname "$candidate"
        return 0
      fi
    fi
  done | tail -n 1
}

seed_bots() {
  local root="$1"
  require_tmp_root_targets "$root"
  mkdir -p "$root/bots/atlas/inbox" "$root/bots/devkit/inbox" "$root/bots/scout/inbox" "$root/peers"

  cat > "$root/bots/atlas/bot.yaml" <<EOF
id: atlas-seed-0001
name: "Atlas"
inbox: "$root/bots/atlas/inbox"
enabled: true
role: "triage"
EOF

  cat > "$root/bots/devkit/bot.yaml" <<EOF
id: devkit-seed-0002
name: "Devkit"
inbox: "$root/bots/devkit/inbox"
enabled: true
role: "investigator"
EOF

  cat > "$root/bots/scout/bot.yaml" <<EOF
id: scout-seed-0003
name: "Scout"
inbox: "$root/bots/scout/inbox"
enabled: true
role: "watcher"
EOF

  local sleep_pid=""
  if [[ -f "$root/sleep.pid" ]]; then
    local existing_pid
    existing_pid="$(cat "$root/sleep.pid" 2>/dev/null || true)"
    if [[ "$existing_pid" =~ ^[0-9]+$ ]] && kill -0 "$existing_pid" 2>/dev/null; then
      sleep_pid="$existing_pid"
    fi
  fi
  if [[ -z "$sleep_pid" ]]; then
    sleep 86400 </dev/null >/dev/null 2>&1 &
    sleep_pid="$!"
    printf '%s\n' "$sleep_pid" > "$root/sleep.pid"
  fi

  local now
  now="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"

  cat > "$root/peers/atlas.json" <<EOF
{"slug":"atlas","name":"Atlas","pid":$sleep_pid,"peer":"agent://$sleep_pid","cwd":"$root","sessionId":"seed-atlas","updated_at":"$now"}
EOF

  local dead_pid=""
  if [[ -f "$root/peers/devkit.json" ]]; then
    local existing_json
    existing_json="$(cat "$root/peers/devkit.json" 2>/dev/null || true)"
    if [[ "$existing_json" =~ \"pid\"[[:space:]]*:[[:space:]]*([0-9]+) ]]; then
      dead_pid="${BASH_REMATCH[1]}"
      if kill -0 "$dead_pid" 2>/dev/null; then
        dead_pid=""
      fi
    fi
  fi
  if [[ -z "$dead_pid" ]]; then
    true &
    dead_pid="$!"
    wait "$dead_pid" || true
  fi

  cat > "$root/peers/devkit.json" <<EOF
{"slug":"devkit","name":"Devkit","pid":$dead_pid,"peer":"agent://$dead_pid","cwd":"$root","sessionId":"seed-devkit","updated_at":"$now"}
EOF
}

# bin/bot and bin/board must never touch a real bots dir (~/.wayne/bots).
guard_bots_dir() {
  require_tmp_path "${WAYNE_BOTS_DIR:-}"
  require_tmp_path "${WAYNE_BOT_PEERS_DIR:-}"
}

seed_board() {
  local root="$1"
  require_tmp_root_targets "$root"
  for slug in atlas devkit scout; do
    if [[ ! -f "$root/bots/$slug/bot.yaml" ]]; then
      echo "seed.sh: bots stage required first (missing $root/bots/$slug/bot.yaml)" >&2
      exit 1
    fi
  done

  if [[ -f "$root/bots/wayne-bot.sqlite" ]]; then
    return 0
  fi

  local node_dir
  node_dir="$(find_node_dir || true)"
  if [[ -n "$node_dir" ]]; then
    export PATH="$node_dir:$PATH"
  fi

  export WAYNE_BOTS_DIR="$root/bots"
  export WAYNE_BOT_PEERS_DIR="$root/peers"
  guard_bots_dir

  # 4 done cards
  "$BOARD_BIN" create "Set up initial workspace" --status done --owner scout --summary "Baseline repo layout." >/dev/null
  "$BOARD_BIN" create "Document board schema v1" --status done --owner atlas --summary "Schema v1 reference." >/dev/null
  "$BOARD_BIN" create "Add peer registry cleanup" --status done --owner devkit --summary "Pid-guarded cleanup." >/dev/null
  "$BOARD_BIN" create "Verify doorbell timeout" --status done --owner atlas --summary "Timeout set to 2s." >/dev/null

  # 2 open cards
  "$BOARD_BIN" create "Audit worker retry backoff" --status open --owner scout --summary "Confirm exponential backoff bounds." >/dev/null
  "$BOARD_BIN" create "Review widget tooltip truncation" --status open --summary "Keep rows within 200 chars." >/dev/null

  # 1 working card
  "$BOARD_BIN" create "Implement snapshot diff push" --status working --owner atlas --watchers scout --summary "Debounce fs.watch events." >/dev/null

  # 1 waiting card with owner atlas, watcher devkit, links, summary, and >=3 comments incl. @devkit
  local waiting_out waiting_id
  waiting_out="$("$BOARD_BIN" create "Investigate WAL stall on standby" \
    --status waiting \
    --owner atlas \
    --watchers devkit \
    --link "https://github.com/example/tern-wayne-bot/issues/12" \
    --link "https://jira.example.com/browse/PROJ-101" \
    --summary "Needs devkit confirmation on standby WAL replay timing.")"
  waiting_id="${waiting_out#created #}"
  waiting_id="${waiting_id%%$'\n'*}"

  "$BOARD_BIN" comment "$waiting_id" --author atlas -- "Checked primary logs; stall happens around checkpoint." >/dev/null
  "$BOARD_BIN" comment "$waiting_id" --author scout -- "Attached standby metrics from 09:00 UTC." >/dev/null
  "$BOARD_BIN" comment "$waiting_id" --author atlas -- "@devkit please check whether replay lag matches." >/dev/null
}

require_tmp_path() {
  local raw="${1:-}"
  if [[ -z "$raw" ]]; then
    echo "seed.sh: refusing empty path" >&2
    exit 2
  fi
  local p
  p="$(readlink -m -- "$raw")" || {
    echo "seed.sh: cannot resolve path: $raw" >&2
    exit 2
  }
  case "$p" in
    /tmp/?*) ;;
    *)
      echo "seed.sh: refusing to touch non-/tmp path: $raw (resolved: $p)" >&2
      exit 2
      ;;
  esac
}

require_tmp_root_targets() {
  local root="$1"
  require_tmp_path "$root"
  require_tmp_path "$root/bots"
  require_tmp_path "$root/peers"
  require_tmp_path "$root/bots/wayne-bot.sqlite"
  require_tmp_path "$root/bots/wayne-bot.sqlite-wal"
  require_tmp_path "$root/bots/wayne-bot.sqlite-shm"
  require_tmp_path "$root/sleep.pid"
  require_tmp_path "$root/peers/atlas.json"
  require_tmp_path "$root/peers/devkit.json"
  local slug
  for slug in atlas devkit scout; do
    require_tmp_path "$root/bots/$slug"
    require_tmp_path "$root/bots/$slug/inbox"
    require_tmp_path "$root/bots/$slug/bot.yaml"
  done
}

seed_v1() {
  local root="$1"
  require_tmp_root_targets "$root"
  for slug in atlas devkit scout; do
    if [[ ! -f "$root/bots/$slug/bot.yaml" ]]; then
      echo "seed.sh: bots stage required first (missing $root/bots/$slug/bot.yaml)" >&2
      exit 1
    fi
  done

  local node_dir
  node_dir="$(find_node_dir || true)"
  if [[ -n "$node_dir" ]]; then
    export PATH="$node_dir:$PATH"
  fi

  TWB_SEED_ROOT="$root" node --no-warnings -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const { DatabaseSync } = require("node:sqlite");

    const root = process.env.TWB_SEED_ROOT;
    const dbPath = path.join(root, "bots", "wayne-bot.sqlite");
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(dbPath + "-wal", { force: true });
    fs.rmSync(dbPath + "-shm", { force: true });

    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE board_cards (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT '\''open'\'' CHECK (status IN ('\''open'\'', '\''working'\'', '\''waiting'\'', '\''done'\'')),
        owner TEXT,
        watchers TEXT NOT NULL DEFAULT '\''[]'\'',
        links TEXT NOT NULL DEFAULT '\''[]'\'',
        summary TEXT NOT NULL DEFAULT '\'''\'',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE board_comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        card_id INTEGER NOT NULL,
        author TEXT NOT NULL,
        body TEXT NOT NULL,
        mentions TEXT NOT NULL DEFAULT '\''[]'\'',
        created_at TEXT NOT NULL
      );
      CREATE TABLE board_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        card_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        comment_id INTEGER,
        payload TEXT NOT NULL DEFAULT '\''{}'\'',
        created_at TEXT NOT NULL
      );
      CREATE TABLE board_wakes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id INTEGER NOT NULL,
        target_bot TEXT NOT NULL,
        card_id INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT,
        UNIQUE (event_id, target_bot)
      );
      CREATE TABLE agent_watches (
        bot_slug TEXT NOT NULL,
        name TEXT NOT NULL,
        ord INTEGER NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY (bot_slug, name)
      );
      CREATE TABLE pr_watches (
        bot_slug TEXT NOT NULL,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        owner TEXT NOT NULL,
        note TEXT NOT NULL,
        added_at TEXT NOT NULL,
        closed_at TEXT,
        close_reason TEXT,
        PRIMARY KEY (bot_slug, repo, number)
      );
      CREATE TABLE cursors (
        bot_slug TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (bot_slug, name)
      );
      CREATE TABLE schedule_state (
        bot_slug TEXT NOT NULL,
        job TEXT NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY (bot_slug, job)
      );
      PRAGMA user_version = 1;
    `);

    const now = Date.now();
    const iso = (deltaMs) => new Date(now + deltaMs).toISOString();
    const insCard = db.prepare(
      "INSERT INTO board_cards (title, status, owner, watchers, links, summary, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );
    const c1 = insCard.run("Verify doorbell timeout", "done", "atlas", "[]", "[]", "Timeout set to 2s.", "human", iso(-600000), iso(-500000));
    const c2 = insCard.run("Audit worker retry backoff", "open", "scout", "[]", "[]", "Confirm exponential backoff bounds.", "human", iso(-400000), iso(-300000));
    const c3 = insCard.run("Implement snapshot diff push", "working", "atlas", "[\"scout\"]", "[]", "Debounce fs.watch events.", "human", iso(-300000), iso(-200000));
    const res = insCard.run(
      "Investigate WAL stall on standby",
      "waiting",
      "atlas",
      "[\"devkit\"]",
      "[\"https://github.com/example/tern-wayne-bot/pull/17\"]",
      "Needs @devkit confirmation on standby WAL replay timing for feat-wal-standby.",
      "human",
      iso(-180000),
      iso(-60000)
    );
    const waitingId = Number(res.lastInsertRowid);

    const insComment = db.prepare("INSERT INTO board_comments (card_id, author, body, mentions, created_at) VALUES (?, ?, ?, ?, ?)");
    insComment.run(waitingId, "atlas", "Checked primary logs; stall happens around checkpoint.", "[]", iso(-150000));
    const cm2 = insComment.run(waitingId, "devkit", "@atlas replay lag matches checkpoint window.", "[\"atlas\"]", iso(-90000));

    const insEvent = db.prepare("INSERT INTO board_events (card_id, kind, actor, comment_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)");
    insEvent.run(Number(c1.lastInsertRowid), "created", "human", null, "{}", iso(-600000));
    insEvent.run(Number(c2.lastInsertRowid), "created", "human", null, "{}", iso(-400000));
    insEvent.run(Number(c3.lastInsertRowid), "created", "human", null, "{}", iso(-300000));
    insEvent.run(waitingId, "created", "human", null, "{}", iso(-180000));
    insEvent.run(waitingId, "assigned", "human", null, JSON.stringify({ owner: [null, "atlas"], status: ["open", "working"] }), iso(-170000));
    insEvent.run(waitingId, "status", "atlas", null, JSON.stringify({ status: ["working", "waiting"] }), iso(-160000));
    const evComment = insEvent.run(waitingId, "comment", "devkit", Number(cm2.lastInsertRowid), "{}", iso(-90000));
    db.prepare("INSERT INTO board_wakes (event_id, target_bot, card_id, created_at) VALUES (?, ?, ?, ?)").run(
      Number(evComment.lastInsertRowid), "atlas", waitingId, iso(-90000)
    );

    db.prepare("INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES (?, ?, ?, ?)").run(
      "atlas", "feat-wal-standby", 1,
      JSON.stringify({ name: "feat-wal-standby", mux: "tern", host: "local", pane: "2", goal: "Investigate WAL stall on standby", since: iso(-180000) })
    );
    db.prepare("INSERT INTO cursors (bot_slug, name, value, updated_at) VALUES (?, '\''observed'\'', ?, ?)").run(
      "atlas", JSON.stringify({ watches: { "feat-wal-standby": { phase: "asking", at: now - 120000 } } }), iso(-120000)
    );
    db.prepare("INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at, closed_at, close_reason) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)").run(
      "atlas", "example/tern-wayne-bot", 17, "atlas", "WAL standby fix", "2026-12-09 10:00:00"
    );
    db.close();
  '
}

seed_v2() {
  local root="$1"
  require_tmp_root_targets "$root"
  for slug in atlas devkit scout; do
    if [[ ! -f "$root/bots/$slug/bot.yaml" ]]; then
      echo "seed.sh: bots stage required first (missing $root/bots/$slug/bot.yaml)" >&2
      exit 1
    fi
  done
  if [[ ! -f "$root/bots/wayne-bot.sqlite" ]]; then
    echo "seed.sh: --board stage required first (missing $root/bots/wayne-bot.sqlite)" >&2
    exit 1
  fi

  local node_dir
  node_dir="$(find_node_dir || true)"
  if [[ -n "$node_dir" ]]; then
    export PATH="$node_dir:$PATH"
  fi

  export WAYNE_BOTS_DIR="$root/bots"
  export WAYNE_BOT_PEERS_DIR="$root/peers"
  guard_bots_dir

  "$BOARD_BIN" create "Approve WAL standby failover policy" \
    --kind decision \
    --status open \
    --owner atlas \
    --summary "Decide whether standby promotes automatically after 30s lag." >/dev/null

  "$BOARD_BIN" create "Replica checkpoint stall detected" \
    --kind alert \
    --status open \
    --owner devkit \
    --summary "Standby checkpoint exceeded 10s threshold on host devbox." >/dev/null

  "$BOARD_BIN" create "Review side-pane drawer layout and CSS tokens" \
    --kind review \
    --status waiting \
    --owner scout \
    --pr "example/tern-wayne-bot#42" \
    --summary "Verify light and dark theme tokens across narrow panes." >/dev/null

  "$BOARD_BIN" create "Archive old nightly snapshots" \
    --kind routine \
    --status dismissed \
    --owner scout \
    --summary "Nightly snapshot rotation completed." >/dev/null

  "$BOARD_BIN" create "Verify end-to-end drawer wrapping and multi-line title clamping across narrow side-pane viewports without clipping" \
    --kind work \
    --status open \
    --owner atlas \
    --summary $'Checks **drawer** wrapping, `code` spans, and @atlas / @devkit mentions.\n\n- Narrow side pane\n- Bottom drawer' >/dev/null

  "$BOARD_BIN" update 8 \
    --agent "feat-wal-standby" \
    --pr "example/tern-wayne-bot#17" \
    --summary "Needs @devkit confirmation on standby WAL replay timing; see **standby** metrics and PR #17." >/dev/null

  "$BOARD_BIN" wait 8 --author atlas >/dev/null

  "$BOARD_BIN" comment 8 --author devkit -- "@atlas confirmed checkpoint lag; waiting on PR #17 review." >/dev/null

  TWB_SEED_ROOT="$root" node --no-warnings -e '
    const path = require("node:path");
    const { DatabaseSync } = require("node:sqlite");

    const dbPath = path.join(process.env.TWB_SEED_ROOT, "bots", "wayne-bot.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");

    const now = Date.now();
    const DAY = 24 * 60 * 60 * 1000;
    const iso = (deltaMs) => new Date(now + deltaMs).toISOString();
    const stamp = (deltaMs) => {
      const d = new Date(now + deltaMs);
      const p = (n) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    };

    db.exec("BEGIN IMMEDIATE");
    try {
      const insWatch = db.prepare("INSERT OR REPLACE INTO agent_watches (bot_slug, name, ord, body) VALUES (?, ?, ?, ?)");
      insWatch.run("atlas", "feat-wal-standby", 1, JSON.stringify({
        name: "feat-wal-standby", mux: "tern", host: "local", pane: "2",
        goal: "Investigate WAL stall on standby\nSecond line should be cut", since: iso(-2 * 3600 * 1000),
      }));
      insWatch.run("devkit", "triage-lag", 1, JSON.stringify({
        name: "triage-lag", mux: "tmux", host: "devbox", pane: "main:1.0",
        goal: "Check standby replay metrics and replication lag", since: iso(-90 * 60 * 1000),
      }));
      insWatch.run("scout", "pr-watcher", 1, JSON.stringify({
        name: "pr-watcher", mux: "tern", host: "local", pane: "999999",
        goal: "Watch PR CI checks and review verdicts", since: iso(-45 * 60 * 1000),
      }));

      const insCursor = db.prepare("INSERT OR REPLACE INTO cursors (bot_slug, name, value, updated_at) VALUES (?, '\''observed'\'', ?, ?)");
      insCursor.run("atlas", JSON.stringify({ watches: { "feat-wal-standby": { phase: "asking", at: now - 120 * 1000 } } }), iso(-120 * 1000));
      insCursor.run("devkit", JSON.stringify({ watches: { "triage-lag": { phase: "working", at: now - 60 * 1000 } } }), iso(-60 * 1000));
      insCursor.run("scout", JSON.stringify({ watches: { "pr-watcher": { phase: "idle", at: now - 300 * 1000 } } }), iso(-300 * 1000));

      const insPr = db.prepare(
        "INSERT OR REPLACE INTO pr_watches (bot_slug, repo, number, owner, note, added_at, closed_at, close_reason, pr_state, ci_state, review_verdict, head_sha, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      insPr.run("atlas", "example/tern-wayne-bot", 17, "atlas", "WAL standby checkpoint fix", stamp(-DAY), null, null, "OPEN", "FAILURE", "CHANGES_REQUESTED", "a1b2c3d", iso(-60000));
      insPr.run("scout", "example/tern-wayne-bot", 42, "scout", "Side-pane drawer styling", stamp(-DAY), null, null, "OPEN", "SUCCESS", "APPROVED", "d4e5f60", iso(-60000));
      insPr.run("devkit", "example/tern-wayne-bot", 15, "devkit", "Merged 2 days ago", stamp(-5 * DAY), stamp(-2 * DAY), "merged", "MERGED", "SUCCESS", "APPROVED", "1122334", iso(-2 * DAY));
      insPr.run("atlas", "example/tern-wayne-bot", 9, "atlas", "Old closed PR (30d ago)", stamp(-35 * DAY), stamp(-30 * DAY), "closed", "CLOSED", "SUCCESS", "APPROVED", "9988776", iso(-30 * DAY));

      const insCron = db.prepare("INSERT OR REPLACE INTO schedule_state (bot_slug, job, body) VALUES (?, ?, ?)");
      insCron.run("atlas", "standby-check", JSON.stringify({
        fires: 12, next_fire: "2026-12-10T10:15:00.000Z",
        last: { status: "ok", at: iso(-180000), detail: "Standby lag 12ms; all replicas healthy\nSecond line omitted" },
      }));
      insCron.run("devkit", "pr-poll", JSON.stringify({
        fires: 48, next_fire: "2026-12-10T10:05:00.000Z",
        last: { status: "fail", at: iso(-120000), detail: "GitHub API rate limit near threshold" },
      }));
      insCron.run("scout", "peer-gc", JSON.stringify({
        fires: 5, next_fire: "2026-12-10T11:00:00.000Z",
        last: { status: "ok", at: iso(-600000), detail: "Cleaned 0 stale peer files" },
      }));

      // Keep passive waiting card #11 below working/open cards under Updated sort.
      db.prepare("UPDATE board_cards SET updated_at = ? WHERE id = 11").run(iso(-10 * 60 * 1000));

      // Ensure card #8 has created, assigned and status events before its comments.
      const card8 = db.prepare("SELECT created_at FROM board_cards WHERE id = 8").get();
      const baseMs = Date.parse(card8.created_at);
      const t = (ms) => new Date(baseMs + ms).toISOString();
      const hasKind = (k) => Boolean(db.prepare("SELECT 1 FROM board_events WHERE card_id = 8 AND kind = ?").get(k));
      const insEv = db.prepare("INSERT INTO board_events (card_id, kind, actor, comment_id, payload, created_at) VALUES (8, ?, ?, NULL, ?, ?)");
      if (!hasKind("created")) insEv.run("created", "human", "{}", t(0));
      if (!hasKind("assigned")) insEv.run("assigned", "human", JSON.stringify({ owner: [null, "atlas"], status: ["open", "working"] }), t(1));
      if (!hasKind("status")) insEv.run("status", "atlas", JSON.stringify({ status: ["working", "waiting"] }), t(2));

      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    } finally {
      db.close();
    }
  '
}

mode="both"
root=""

if [[ $# -eq 0 ]]; then
  root="${TWB_SEED_ROOT:-/tmp/twb-seed}"
elif [[ "$1" == "--bots" || "$1" == "--board" || "$1" == "--v1" || "$1" == "--v2" ]]; then
  mode="${1#--}"
  if [[ $# -lt 2 ]] || [[ -z "$2" ]]; then
    echo "Usage: $0 [--bots <root> | --board <root> | --v1 <root> | --v2 <root> | <root>]" >&2
    exit 2
  fi
  root="$2"
else
  root="$1"
fi

require_tmp_root_targets "$root"

case "$mode" in
  bots)
    seed_bots "$root"
    ;;
  board)
    seed_board "$root"
    ;;
  v1)
    seed_v1 "$root"
    ;;
  v2)
    seed_v2 "$root"
    ;;
  both)
    seed_bots "$root"
    seed_board "$root"
    ;;
esac
