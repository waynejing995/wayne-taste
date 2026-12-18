#!/usr/bin/env bash
# U26 (S19), U39, U31 (S31) and U36 (S34): omp-config/sync.sh installs m365 and wayne-bot
# plugins, retires the pi-ext-teams and pi-ext-outlook plugins m365 replaced, links the
# wb CLI onto PATH, and links the peer-mesh extension entry.
#
# Every case runs the real script with a temporary HOME and a fixture checkout built
# under $TMP: two packages, pi-config/extensions/m365 ({"name":"pi-ext-m365"}) and
# pi-config/extensions/wayne-bot ({"name":"pi-ext-wayne-bot"}). The real checkout is
# never read, so the test does not depend on its layout. npm is a stub on PATH, so
# nothing is installed from the network.
#
# Usage:  bash omp-config/tests/sync-plugins.test.sh
set -uo pipefail

CHECKOUT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)"
SYNC="${CHECKOUT}/omp-config/sync.sh"
TMP="$(cd -P -- "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$TMP"' EXIT
FAILS=0

expect() {  # expect <label> <command...>
  local label="$1"
  shift
  if "$@"; then
    echo "PASS  ${label}"
  else
    echo "FAIL  ${label}"
    FAILS=$((FAILS + 1))
  fi
}

log_has() { grep -qF -- "$2" "$1"; }
log_lacks() { ! grep -qF -- "$2" "$1"; }
# log_has_all <log> <text...>: every text appears in the log.
log_has_all() {
  local log="$1" text
  shift
  for text in "$@"; do
    grep -qF -- "$text" "$log" || return 1
  done
}
is_real_dir() { [ -d "$1" ] && [ ! -L "$1" ]; }
is_absent() { [ ! -e "$1" ] && [ ! -L "$1" ]; }

# The whole lock file deep-equals the expected JSON (key order ignored).
lock_is() {  # lock_is <lock-file> <expected-json>
  node -e '
    const assert = require("assert");
    const actual = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    assert.deepStrictEqual(actual, JSON.parse(process.argv[2]));
  ' "$1" "$2" 2>/dev/null
}

# The lock has no entry for <name>. A missing lock file counts as no entry.
lock_lacks() {  # lock_lacks <lock-file> <name>
  [ ! -e "$1" ] || node -e '
    const lock = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    process.exit(lock.plugins && process.argv[2] in lock.plugins ? 1 : 0);
  ' "$1" "$2" 2>/dev/null
}

# <link> is a symlink that resolves to the physical directory <dir>.
links_to() {  # links_to <link> <dir>
  [ -L "$1" ] && [ "$(cd -P -- "$1" 2>/dev/null && pwd -P)" = "$(cd -P -- "$2" && pwd -P)" ]
}

# npm stub: records each call (arguments and working directory), installs nothing.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/npm" <<STUB
#!/usr/bin/env bash
echo "npm \$* (cwd=\$(pwd -P))" >> "$TMP/npm.log"
STUB
chmod +x "$TMP/bin/npm"

# run_sync <home> <log> <skills-dir> [flags...]
run_sync() {
  local home="$1" log="$2" skills="$3"
  shift 3
  env -i HOME="$home" PATH="$TMP/bin:$PATH" WAYNE_SKILLS_DIR="$skills" \
    WAYNE_HOME="$home/.wayne" WAYNE_CONFIG="$home/.wayne/config.env" \
    bash "$SYNC" "$@" >"$log" 2>&1
}

# The fixture checkout: both plugin packages, the wb CLI the script links onto PATH,
# the peer-mesh extension entry with its helper module, plus the global-rules file the
# script links first. Both packages start without node_modules, so a real run reaches
# the npm stub.
FIX="$TMP/fixture"
mkdir -p "$FIX/pi-config/extensions/m365" "$FIX/pi-config/extensions/wayne-bot/bin"
echo '{"name":"pi-ext-m365"}' > "$FIX/pi-config/extensions/m365/package.json"
echo '{"name":"pi-ext-wayne-bot"}' > "$FIX/pi-config/extensions/wayne-bot/package.json"
: > "$FIX/pi-config/extensions/wayne-bot/bin/wb"
: > "$FIX/CLAUDE.md"
mkdir -p "$FIX/omp-config/extensions" "$FIX/omp-config/peer-mesh"
: > "$FIX/omp-config/extensions/peer-mesh.ts"
: > "$FIX/omp-config/peer-mesh/hub.ts"

# A. The lock holds a disabled unrelated plugin and settings. Two runs link both
#    plugins and enable them once, and leave the rest of the lock alone; second run
#    changes nothing.
HOME_A="$TMP/home-a"
LOCK_A="$HOME_A/.omp/plugins/omp-plugins.lock.json"
mkdir -p "$(dirname "$LOCK_A")"
echo '{"plugins":{"pi-ext-slai":{"enabled":false}},"settings":{"x":1}}' > "$LOCK_A"
run_sync "$HOME_A" "$TMP/a1.log" "$FIX"
cp "$LOCK_A" "$TMP/a1-lock.json"
find "$HOME_A" | sort > "$TMP/a1-tree.txt"
run_sync "$HOME_A" "$TMP/a2.log" "$FIX"
find "$HOME_A" | sort > "$TMP/a2-tree.txt"
expect "A: first run prints no ERROR" log_lacks "$TMP/a1.log" "ERROR:"
expect "A: second run prints no ERROR" log_lacks "$TMP/a2.log" "ERROR:"
expect "A: pi-ext-m365 link points at the checkout's m365 dir" \
  links_to "$HOME_A/.omp/plugins/node_modules/pi-ext-m365" "$FIX/pi-config/extensions/m365"
expect "A: pi-ext-wayne-bot link points at the checkout's wayne-bot dir" \
  links_to "$HOME_A/.omp/plugins/node_modules/pi-ext-wayne-bot" "$FIX/pi-config/extensions/wayne-bot"
expect "A: both enabled once, pi-ext-slai still disabled, settings.x still 1" \
  lock_is "$LOCK_A" '{"plugins":{"pi-ext-slai":{"enabled":false},"pi-ext-m365":{"enabledFeatures":null,"enabled":true},"pi-ext-wayne-bot":{"enabledFeatures":null,"enabled":true}},"settings":{"x":1}}'
expect "A: second run changes nothing on disk or in lock" \
  bash -c 'cmp -s "$1" "$2" && cmp -s "$3" "$4"' _ "$TMP/a1-tree.txt" "$TMP/a2-tree.txt" "$TMP/a1-lock.json" "$LOCK_A"

# B. node_modules/pi-ext-m365 is a real directory. It is reported and left in place,
#    and m365 is not enabled; wayne-bot is still linked and enabled.
HOME_B="$TMP/home-b"
LINK_B="$HOME_B/.omp/plugins/node_modules/pi-ext-m365"
mkdir -p "$LINK_B"
run_sync "$HOME_B" "$TMP/b1.log" "$FIX"
expect "B: m365 conflict is reported as a real file, not a symlink" \
  log_has "$TMP/b1.log" "ERROR: ${LINK_B} is a real file, not a symlink"
expect "B: the real m365 directory is left in place" is_real_dir "$LINK_B"
expect "B: pi-ext-m365 is not enabled (no lock entry)" \
  lock_lacks "$HOME_B/.omp/plugins/omp-plugins.lock.json" pi-ext-m365
expect "B: pi-ext-wayne-bot link points at the checkout's wayne-bot dir" \
  links_to "$HOME_B/.omp/plugins/node_modules/pi-ext-wayne-bot" "$FIX/pi-config/extensions/wayne-bot"
expect "B: pi-ext-wayne-bot is still enabled despite m365 conflict" \
  lock_is "$HOME_B/.omp/plugins/omp-plugins.lock.json" '{"plugins":{"pi-ext-wayne-bot":{"enabledFeatures":null,"enabled":true}},"settings":{}}'

# C. A pre-existing pi-ext-m365 entry is enabled and keeps its enabledFeatures; wayne-bot is enabled too.
HOME_C="$TMP/home-c"
LOCK_C="$HOME_C/.omp/plugins/omp-plugins.lock.json"
mkdir -p "$(dirname "$LOCK_C")"
echo '{"plugins":{"pi-ext-m365":{"enabled":false,"enabledFeatures":["x"]}},"settings":{}}' > "$LOCK_C"
run_sync "$HOME_C" "$TMP/c1.log" "$FIX"
expect "C: pi-ext-m365 enabled, enabledFeatures [\"x\"] kept, wayne-bot enabled" \
  lock_is "$LOCK_C" '{"plugins":{"pi-ext-m365":{"enabledFeatures":["x"],"enabled":true},"pi-ext-wayne-bot":{"enabledFeatures":null,"enabled":true}},"settings":{}}'

# D. --dry-run reports the npm install (both lack node_modules), the links and the
#    lock entries, and changes nothing on disk.
HOME_D="$TMP/home-d"
mkdir -p "$HOME_D"
find "$FIX" "$HOME_D" | sort > "$TMP/d-before.txt"
run_sync "$HOME_D" "$TMP/d1.log" "$FIX" --dry-run
find "$FIX" "$HOME_D" | sort > "$TMP/d-after.txt"
expect "D: WOULD npm install for m365 (no node_modules)" \
  log_has "$TMP/d1.log" "WOULD npm install --omit=dev in $FIX/pi-config/extensions/m365"
expect "D: WOULD npm install for wayne-bot (no node_modules)" \
  log_has "$TMP/d1.log" "WOULD npm install --omit=dev in $FIX/pi-config/extensions/wayne-bot"
expect "D: WOULD link pi-ext-m365" \
  log_has "$TMP/d1.log" "WOULD ln -sfn $FIX/pi-config/extensions/m365 $HOME_D/.omp/plugins/node_modules/pi-ext-m365"
expect "D: WOULD link pi-ext-wayne-bot" \
  log_has "$TMP/d1.log" "WOULD ln -sfn $FIX/pi-config/extensions/wayne-bot $HOME_D/.omp/plugins/node_modules/pi-ext-wayne-bot"
expect "D: WOULD enable pi-ext-m365 in the lock" \
  log_has "$TMP/d1.log" "WOULD enable pi-ext-m365 in $HOME_D/.omp/plugins/omp-plugins.lock.json"
expect "D: WOULD enable pi-ext-wayne-bot in the lock" \
  log_has "$TMP/d1.log" "WOULD enable pi-ext-wayne-bot in $HOME_D/.omp/plugins/omp-plugins.lock.json"
expect "D: --dry-run changes nothing on disk" cmp -s "$TMP/d-before.txt" "$TMP/d-after.txt"

# E. A real run on a fresh home creates the lock with both plugins and runs npm in
#    both (no node_modules). Once node_modules is present, npm is not run.
HOME_E="$TMP/home-e"
mkdir -p "$HOME_E"
: > "$TMP/npm.log"
run_sync "$HOME_E" "$TMP/e1.log" "$FIX"
expect "E: first run prints no ERROR" log_lacks "$TMP/e1.log" "ERROR:"
expect "E: a fresh home has no RETIRE lines" log_lacks "$TMP/e1.log" "RETIRE"
expect "E: npm install runs in m365 (no node_modules)" \
  log_has "$TMP/npm.log" "npm install --omit=dev --silent (cwd=$FIX/pi-config/extensions/m365)"
expect "E: npm install runs in wayne-bot (no node_modules)" \
  log_has "$TMP/npm.log" "npm install --omit=dev --silent (cwd=$FIX/pi-config/extensions/wayne-bot)"
expect "E: the new lock holds pi-ext-m365 and pi-ext-wayne-bot, enabled, with empty settings" \
  lock_is "$HOME_E/.omp/plugins/omp-plugins.lock.json" '{"plugins":{"pi-ext-m365":{"enabledFeatures":null,"enabled":true},"pi-ext-wayne-bot":{"enabledFeatures":null,"enabled":true}},"settings":{}}'
mkdir -p "$FIX/pi-config/extensions/m365/node_modules" "$FIX/pi-config/extensions/wayne-bot/node_modules"
: > "$TMP/npm.log"
run_sync "$HOME_E" "$TMP/e2.log" "$FIX"
expect "E: npm install is not run when m365 node_modules is present" \
  log_lacks "$TMP/npm.log" "(cwd=$FIX/pi-config/extensions/m365)"
expect "E: npm install is not run when wayne-bot node_modules is present" \
  log_lacks "$TMP/npm.log" "(cwd=$FIX/pi-config/extensions/wayne-bot)"

# F. A home that ran the old sync: pi-ext-teams and pi-ext-outlook are symlinks into
#    the retired directories (gone now), each with a lock entry. One run removes both
#    links and both keys, enables pi-ext-m365 and pi-ext-wayne-bot, and leaves pi-ext-slai and settings alone.
HOME_F="$TMP/home-f"
NM_F="$HOME_F/.omp/plugins/node_modules"
LOCK_F="$HOME_F/.omp/plugins/omp-plugins.lock.json"
mkdir -p "$NM_F"
ln -s "$FIX/pi-config/extensions/teams" "$NM_F/pi-ext-teams"
ln -s "$FIX/pi-config/extensions/outlook" "$NM_F/pi-ext-outlook"
echo '{"plugins":{"pi-ext-slai":{"enabled":false},"pi-ext-teams":{"enabledFeatures":null,"enabled":true},"pi-ext-outlook":{"enabledFeatures":null,"enabled":true}},"settings":{"x":1}}' > "$LOCK_F"
run_sync "$HOME_F" "$TMP/f1.log" "$FIX"
expect "F: first run prints no ERROR" log_lacks "$TMP/f1.log" "ERROR:"
expect "F: pi-ext-teams symlink is removed" is_absent "$NM_F/pi-ext-teams"
expect "F: pi-ext-outlook symlink is removed" is_absent "$NM_F/pi-ext-outlook"
expect "F: RETIRE printed for both links and both lock keys" log_has_all "$TMP/f1.log" \
  "RETIRE $NM_F/pi-ext-teams" "RETIRE $NM_F/pi-ext-outlook" \
  "RETIRE pi-ext-teams from $LOCK_F" "RETIRE pi-ext-outlook from $LOCK_F"
expect "F: lock keeps pi-ext-slai and settings, drops both retired keys, enables both plugins" \
  lock_is "$LOCK_F" '{"plugins":{"pi-ext-slai":{"enabled":false},"pi-ext-m365":{"enabledFeatures":null,"enabled":true},"pi-ext-wayne-bot":{"enabledFeatures":null,"enabled":true}},"settings":{"x":1}}'
expect "F: pi-ext-m365 link points at the checkout's m365 dir" \
  links_to "$NM_F/pi-ext-m365" "$FIX/pi-config/extensions/m365"
expect "F: pi-ext-wayne-bot link points at the checkout's wayne-bot dir" \
  links_to "$NM_F/pi-ext-wayne-bot" "$FIX/pi-config/extensions/wayne-bot"
run_sync "$HOME_F" "$TMP/f2.log" "$FIX"
expect "F: a second run retires nothing" log_lacks "$TMP/f2.log" "RETIRE"

# G. --dry-run on an old home reports the retirements and the enable, and changes
#    nothing on disk or in the lock.
HOME_G="$TMP/home-g"
NM_G="$HOME_G/.omp/plugins/node_modules"
LOCK_G="$HOME_G/.omp/plugins/omp-plugins.lock.json"
mkdir -p "$NM_G"
ln -s "$FIX/pi-config/extensions/teams" "$NM_G/pi-ext-teams"
ln -s "$FIX/pi-config/extensions/outlook" "$NM_G/pi-ext-outlook"
echo '{"plugins":{"pi-ext-teams":{"enabledFeatures":null,"enabled":true},"pi-ext-outlook":{"enabledFeatures":null,"enabled":true}},"settings":{}}' > "$LOCK_G"
find "$FIX" "$HOME_G" | sort > "$TMP/g-before.txt"
run_sync "$HOME_G" "$TMP/g1.log" "$FIX" --dry-run
find "$FIX" "$HOME_G" | sort > "$TMP/g-after.txt"
expect "G: WOULD RETIRE printed for both links and both lock keys" log_has_all "$TMP/g1.log" \
  "WOULD RETIRE $NM_G/pi-ext-teams" "WOULD RETIRE $NM_G/pi-ext-outlook" \
  "WOULD RETIRE pi-ext-teams from $LOCK_G" "WOULD RETIRE pi-ext-outlook from $LOCK_G"
expect "G: WOULD enable pi-ext-m365 in the lock" \
  log_has "$TMP/g1.log" "WOULD enable pi-ext-m365 in $LOCK_G"
expect "G: WOULD enable pi-ext-wayne-bot in the lock" \
  log_has "$TMP/g1.log" "WOULD enable pi-ext-wayne-bot in $LOCK_G"
expect "G: --dry-run changes nothing on disk" cmp -s "$TMP/g-before.txt" "$TMP/g-after.txt"
expect "G: --dry-run leaves the lock unchanged" \
  lock_is "$LOCK_G" '{"plugins":{"pi-ext-teams":{"enabledFeatures":null,"enabled":true},"pi-ext-outlook":{"enabledFeatures":null,"enabled":true}},"settings":{}}'

# H. A real directory named pi-ext-teams is reported and left in place, and so is its
#    lock key. The pi-ext-outlook symlink is still retired, and m365 and wayne-bot are enabled.
HOME_H="$TMP/home-h"
NM_H="$HOME_H/.omp/plugins/node_modules"
LOCK_H="$HOME_H/.omp/plugins/omp-plugins.lock.json"
mkdir -p "$NM_H/pi-ext-teams"
ln -s "$FIX/pi-config/extensions/outlook" "$NM_H/pi-ext-outlook"
echo '{"plugins":{"pi-ext-teams":{"enabledFeatures":null,"enabled":true},"pi-ext-outlook":{"enabledFeatures":null,"enabled":true}},"settings":{}}' > "$LOCK_H"
run_sync "$HOME_H" "$TMP/h1.log" "$FIX"
expect "H: real pi-ext-teams directory is reported as not a symlink" \
  log_has "$TMP/h1.log" "ERROR: ${NM_H}/pi-ext-teams is not a symlink; retired plugin pi-ext-teams is left in place"
expect "H: the real pi-ext-teams directory is left in place" is_real_dir "$NM_H/pi-ext-teams"
expect "H: pi-ext-outlook symlink is removed" is_absent "$NM_H/pi-ext-outlook"
expect "H: lock keeps the pi-ext-teams key, drops pi-ext-outlook, enables m365 and wayne-bot" \
  lock_is "$LOCK_H" '{"plugins":{"pi-ext-teams":{"enabledFeatures":null,"enabled":true},"pi-ext-m365":{"enabledFeatures":null,"enabled":true},"pi-ext-wayne-bot":{"enabledFeatures":null,"enabled":true}},"settings":{}}'

# I. A retired lock key whose link is already gone is still deleted, because the entry
#    would name nothing.
HOME_I="$TMP/home-i"
LOCK_I="$HOME_I/.omp/plugins/omp-plugins.lock.json"
mkdir -p "$(dirname "$LOCK_I")"
echo '{"plugins":{"pi-ext-outlook":{"enabledFeatures":null,"enabled":true}},"settings":{}}' > "$LOCK_I"
run_sync "$HOME_I" "$TMP/i1.log" "$FIX"
expect "I: RETIRE printed for the stale pi-ext-outlook lock key" \
  log_has "$TMP/i1.log" "RETIRE pi-ext-outlook from $LOCK_I"
expect "I: the lock keeps pi-ext-m365 and pi-ext-wayne-bot" \
  lock_is "$LOCK_I" '{"plugins":{"pi-ext-m365":{"enabledFeatures":null,"enabled":true},"pi-ext-wayne-bot":{"enabledFeatures":null,"enabled":true}},"settings":{}}'

# J. U31 (S31): the wb CLI lands on PATH. A fresh home's dry-run prints the WOULD
#    line and creates nothing; the real run then links ~/.local/bin/wb at the
#    checkout's bin/wb.
HOME_J="$TMP/home-j"
mkdir -p "$HOME_J"
find "$HOME_J" | sort > "$TMP/j-before.txt"
run_sync "$HOME_J" "$TMP/j1.log" "$FIX" --dry-run
find "$HOME_J" | sort > "$TMP/j-after.txt"
expect "J: dry-run WOULD link wb onto PATH" \
  log_has "$TMP/j1.log" "WOULD ln -sfn $FIX/pi-config/extensions/wayne-bot/bin/wb $HOME_J/.local/bin/wb"
expect "J: dry-run creates nothing" cmp -s "$TMP/j-before.txt" "$TMP/j-after.txt"
run_sync "$HOME_J" "$TMP/j2.log" "$FIX"
expect "J: real run prints no ERROR" log_lacks "$TMP/j2.log" "ERROR:"
expect "J: wb link points at the checkout's bin/wb" \
  bash -c '[ -L "$1" ] && [ "$(readlink -f -- "$1")" = "$(readlink -f -- "$2")" ]' _ \
  "$HOME_J/.local/bin/wb" "$FIX/pi-config/extensions/wayne-bot/bin/wb"

# K. U36 (S34): the peer-mesh extension entry is linked into the omp extensions dir.
#    Its helper module under omp-config/peer-mesh/ is not an entry, so no link is made
#    for it anywhere under the home. A dry run prints the link it would make.
HOME_K="$TMP/home-k"
mkdir -p "$HOME_K"
run_sync "$HOME_K" "$TMP/k1.log" "$FIX"
expect "K: real run prints no ERROR" log_lacks "$TMP/k1.log" "ERROR:"
expect "K: peer-mesh.ts link points at the checkout's extension file" \
  bash -c '[ -L "$1" ] && [ "$(readlink -f -- "$1")" = "$(readlink -f -- "$2")" ]' _ \
  "$HOME_K/.omp/agent/extensions/peer-mesh.ts" "$FIX/omp-config/extensions/peer-mesh.ts"
expect "K: no link named hub.ts anywhere under the home" \
  bash -c '[ -z "$(find "$1" -type l -name hub.ts)" ]' _ "$HOME_K"
HOME_K2="$TMP/home-k2"
mkdir -p "$HOME_K2"
run_sync "$HOME_K2" "$TMP/k2.log" "$FIX" --dry-run
expect "K: dry run WOULD link peer-mesh.ts" \
  log_has "$TMP/k2.log" "WOULD ln -sfn $FIX/omp-config/extensions/peer-mesh.ts $HOME_K2/.omp/agent/extensions/peer-mesh.ts"

echo
if [ "$FAILS" -eq 0 ]; then
  echo "RESULT: PASS"
else
  echo "RESULT: FAIL (${FAILS})"
  exit 1
fi
