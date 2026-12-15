#!/usr/bin/env bash
# Offline, resource-bounded Lean 4 (+ optional prebuilt Veil) verification gate.
#
# Usage: lean_gate.sh <model-dir> [--veil <prebuilt-veil-checkout>]
#
# <model-dir> holds exactly the model: lean-toolchain, claims.txt (one fully
# qualified theorem name per line: the theorems the report calls proved; empty
# when the model only model-checks, and then nothing may be reported as proved) and
# Model/ (plain .lean modules). The gate builds a scratch copy with its own root
# module, lakefile and Gate.lean inside bwrap (no network, read-only sources,
# empty environment) under a systemd memory/task cap and a timeout, with
# warnings as errors. It passes only when the build exits 0, no warning is
# printed, the source scan finds no escape hatch, every claimed theorem exists
# in Model, and every theorem in Model uses only propext, Classical.choice and
# Quot.sound. On pass it writes build.log and MANIFEST.sha256 into <model-dir>.
#
# Limits: GATE_MEM (default 4G, 8G with --veil), GATE_TIMEOUT seconds (default 900).
set -euo pipefail

die() { echo "gate: $*" >&2; exit 1; }
[ $# -ge 1 ] || die "usage: lean_gate.sh <model-dir> [--veil <prebuilt-veil-checkout>]"
cd "$1"; shift
VEIL=""
if [ "${1:-}" = "--veil" ]; then
  [ -n "${2:-}" ] || die "--veil needs a directory"
  VEIL=$(cd "$2" && pwd)
fi
for tool in bwrap systemd-run perl sha256sum; do command -v "$tool" >/dev/null || die "$tool is not installed"; done

[ -f lean-toolchain ] && [ ! -L lean-toolchain ] && [ -d Model ] && [ ! -L Model ] && [ -f claims.txt ] && [ ! -L claims.txt ] ||
  die "not a model directory (needs lean-toolchain, claims.txt, Model/)"
for p in .gitignore build.log MANIFEST.sha256; do
  [ ! -L "$p" ] && { [ ! -e "$p" ] || [ -f "$p" ]; } || die "$p is not a plain file"
done
odd=$(find Model -mindepth 1 \( \( ! -type d ! -type f \) -o \( -type f ! -name '*.lean' \) \) -print
      find Model -type f -name '*.lean' | grep -vE '^Model(/[A-Za-z_][A-Za-z0-9_]*)+\.lean$' || true)
[ -z "$odd" ] || die "not a plain module file:
$odd"
MODULES=$(find Model -type f -name '*.lean' | LC_ALL=C sort)
[ -n "$MODULES" ] || die "Model/ holds no module"
CLAIMS=$(grep -v '^[[:space:]]*$' claims.txt || true)
bad_claim=$(printf '%s' "$CLAIMS" | grep -vE "^[A-Za-z_][A-Za-z0-9_']*(\.[A-Za-z_][A-Za-z0-9_']*)+$" || true)
[ -z "$bad_claim" ] || die "claims.txt line is not a qualified theorem name: $bad_claim"

# Scan the code with comments, strings and char literals removed. Core mode imports only Model.*
# and Std. Veil mode adds Veil, the module header and the Veil commands; it refuses trusted SMT
# and `trusted` clauses, which are assumptions the axiom check cannot see.
if [ -n "$VEIL" ]; then
  export GATE_IMPORT_OK='Model\.|Std\b|Veil\b'
  export GATE_EXTRA='\btrusted\b|veil\.smt\.trust\s+true'
else
  export GATE_IMPORT_OK='Model\.|Std\b'
  export GATE_EXTRA='^\s*module\b'
fi
read -r -d '' SCAN <<'PL' || true
s{(?<cmt>/-(?:(?!/-|-/).|(?&cmt))*-/)|--[^\n]*|'(?:[^'\\\n]|\\.)'|(?<![\w.])r(?<h>#*)".*?"\k<h>|"(?:[^"\\]|\\.)*"}{ substr($&, 0, 1) eq '"' || substr($&, 0, 1) eq 'r' ? '""' : ' ' }gse;
my ($imp, $extra) = ($ENV{GATE_IMPORT_OK}, $ENV{GATE_EXTRA});
print "$ARGV: $1\n" while /(\bsorry\b|\badmit\b|\bnative_decide\b|\baxiom\b|\+native|#exit|#eval|#guard|#exec|\brun_(?:cmd|elab|meta)\b|initialize\b|\bunsafe|\bimplemented_by\b|\bextern\b|@\[[^\]]*\binit\b|\bIO\b|\bset_option\s+(?:warningAsError|linter|debug)|!""|«|$extra|^\s*(?:(?:public|private|meta)\s+)*import\s+(?:all\s+)?(?!$imp)\S+)/mg;
PL
bad=$(for f in $MODULES; do timeout 60 perl -0777 -ne "$SCAN" "$f" || echo "$f: could not be scanned"; done)
[ -z "$bad" ] || die "forbidden in the model:
$bad"

# Compile with exactly the installed release that lean-toolchain names; never download one.
want=$(tr -d '[:space:]' < lean-toolchain)
if command -v elan >/dev/null; then
  elan toolchain list | sed 's/ .*$//' | grep -qxF "$want" || die "lean-toolchain names $want, which is not installed"
  TC=$(elan run "$want" lean --print-prefix)
else
  have="leanprover/lean4:v$(lean --version | sed -n 's/^Lean (version \([^,]*\),.*/\1/p')"
  [ "$have" = "$want" ] || die "lean on PATH is $have, lean-toolchain names $want"
  TC=$(lean --print-prefix)
fi
VEIL_REV="none"
if [ -n "$VEIL" ]; then
  command -v jq >/dev/null || die "jq is not installed"
  [ "$(tr -d '[:space:]' < "$VEIL/lean-toolchain")" = "$want" ] || die "Veil at $VEIL pins another Lean release than $want"
  [ -d "$VEIL/.lake/build" ] && [ -d "$VEIL/.lake/packages" ] || die "Veil at $VEIL is not prebuilt (run lake build there first)"
  VEIL_REV=$(git -C "$VEIL" rev-parse HEAD 2>/dev/null || echo unknown)
fi

WORK=$(mktemp -d); LOG=$(mktemp)
trap 'rm -rf "$WORK" "$LOG"' EXIT
cp -r lean-toolchain Model "$WORK"/
for f in $MODULES; do m=${f%.lean}; echo "import ${m//\//.}"; done > "$WORK/Model.lean"
mkdir -p "$WORK/.lake"
BINDS=()
if [ -n "$VEIL" ]; then
  jq '{version, packagesDir: ".lake/packages",
       packages: ([{type: "path", scope: "", name: "veil", manifestFile: "lake-manifest.json",
                    inherited: false, dir: "/veil", configFile: "lakefile.lean"}]
                  + (.packages | map(.inherited = true))),
       name: "Model", lakeDir: ".lake"}' "$VEIL/lake-manifest.json" > "$WORK/lake-manifest.json"
  REQUIRE=$'\n[[require]]\nname = "veil"\npath = "/veil"\n'
  BINDS+=(--ro-bind "$VEIL" /veil)
  for d in "$VEIL"/.lake/packages/*/; do
    n=$(basename "$d"); mkdir -p "$WORK/.lake/packages/$n"
    BINDS+=(--ro-bind "$d" "/build/.lake/packages/$n")
  done
  MEM=${GATE_MEM:-8G}
else
  printf '%s\n' '{"version": "1.3.0", "packagesDir": ".lake/packages", "packages": [], "name": "Model", "lakeDir": ".lake"}' > "$WORK/lake-manifest.json"
  REQUIRE=""
  MEM=${GATE_MEM:-4G}
fi
cat > "$WORK/lakefile.toml" <<EOF
name = "Model"
defaultTargets = ["Model", "Gate"]

[leanOptions]
warningAsError = true
${REQUIRE}
[[lean_lib]]
name = "Model"

[[lean_lib]]
name = "Gate"
EOF
{
cat <<'EOF'
import Lean
import Model

open Lean Elab Command

def gateAllowed : List Name := [``propext, ``Classical.choice, ``Quot.sound]

/-- Fails unless every theorem declared in a module of the library uses only the standard axioms. -/
elab "#assert_standard_axioms_in " lib:ident : command => do
  let env ← getEnv
  let mut checked : Nat := 0
  for (name, info) in env.constants.toList do
    let some idx := env.getModuleIdxFor? name | continue
    let some modName := env.header.moduleNames[idx.toNat]? | continue
    unless lib.getId.isPrefixOf modName do continue
    if let .thmInfo _ := info then
      checked := checked + 1
      let extra := (← liftCoreM <| collectAxioms name).filter (fun a => !gateAllowed.contains a)
      unless extra.isEmpty do
        throwError m!"{(privateToUserName? name).getD name} depends on non-standard axioms {extra.toList}"
  if checked == 0 then
    throwError m!"no theorem found in the modules of {lib.getId}"
  logInfo m!"{checked} theorems in the modules of {lib.getId} use only standard axioms"

/-- Fails unless the claimed name is a theorem declared in the library. -/
elab "#assert_claim " lib:ident thm:ident : command => do
  let env ← getEnv
  let name := thm.getId
  let some info := env.find? name | throwError m!"claimed theorem {name} does not exist"
  unless info matches .thmInfo _ do throwError m!"claimed {name} is not a theorem"
  let some idx := env.getModuleIdxFor? name | throwError m!"claimed {name} is not from an imported module"
  let some modName := env.header.moduleNames[idx.toNat]? | throwError m!"claimed {name} has no module"
  unless lib.getId.isPrefixOf modName do throwError m!"claimed {name} is declared outside {lib.getId}"
  logInfo m!"claim {name}: proved, axioms {(← liftCoreM <| collectAxioms name).toList}"

#assert_standard_axioms_in Model
EOF
[ -z "$CLAIMS" ] || printf '%s\n' "$CLAIMS" | while read -r c; do echo "#assert_claim Model $c"; done
} > "$WORK/Gate.lean"

if [ "$(id -u)" -eq 0 ]; then
  SCOPE=(systemd-run --scope)
  chown -R 65534:65534 "$WORK"
  AS=(setpriv --reuid=65534 --regid=65534 --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs)
else
  SCOPE=(systemd-run --user --scope)
  ctl=/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers
  { grep -qw memory "$ctl" && grep -qw pids "$ctl"; } 2>/dev/null || die "this user's systemd cannot cap memory and tasks"
  AS=()
fi
# Serialize heavy builds (>50% of MemAvailable) with a host-wide flock so concurrent runs queue instead of OOM-ing.
LOCK_PREFIX=()
if command -v flock >/dev/null && [ -r /proc/meminfo ]; then
  mem_req_kb=$(printf '%s' "$MEM" | awk '
    /^[0-9]+[Gg]$/ { print substr($0,1,length($0)-1) * 1024 * 1024; next }
    /^[0-9]+[Mm]$/ { print substr($0,1,length($0)-1) * 1024; next }
    /^[0-9]+[Kk]$/ { print substr($0,1,length($0)-1); next }
    /^[0-9]+$/     { print int($0 / 1024); next }
    { print 0 }
  ')
  mem_avail_kb=$(awk '/^MemAvailable:/ { print $2; exit }' /proc/meminfo)
  if [ "${mem_req_kb:-0}" -gt 0 ] && [ "${mem_avail_kb:-0}" -gt 0 ] && [ $((mem_req_kb * 2)) -gt "$mem_avail_kb" ]; then
    LOCK_FILE="${GATE_LOCK_FILE:-${XDG_RUNTIME_DIR:-/tmp}/lean_gate.heavy.$(id -u).lock}"
    LOCK_PREFIX=(flock "$LOCK_FILE")
  fi
fi

# Sources are read-only inside the sandbox; only the build copy's .lake is writable.
rc=0
"${LOCK_PREFIX[@]}" "${SCOPE[@]}" --quiet -p MemoryMax="$MEM" -p MemorySwapMax=0 -p TasksMax=$(( $(nproc) * 16 )) -- \
  env -i PATH=/opt/lean/bin:/usr/bin HOME=/build LANG=C.UTF-8 \
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*' \
  timeout "${GATE_TIMEOUT:-900}" \
  bwrap --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
    --perms 0755 --dir /opt --ro-bind "$TC" /opt/lean \
    --perms 0755 --dir /build --ro-bind "$WORK" /build --bind "$WORK/.lake" /build/.lake "${BINDS[@]}" \
    --dev /dev --proc /proc --remount-ro /proc --perms 1777 --tmpfs /tmp --chdir /build \
    --unshare-ipc --unshare-pid --unshare-net --unshare-uts --unshare-cgroup --die-with-parent --new-session \
    "${AS[@]}" lake build > "$LOG" 2>&1 || rc=$?
if [ "$rc" -ne 0 ]; then cat "$LOG" >&2; die "build failed (exit $rc)"; fi
! grep -qE '^(warning|⚠)' "$LOG" || { cat "$LOG" >&2; die "build printed a warning"; }
grep -qE '^info: (\./)?Gate\.lean:[0-9]+:[0-9]+: [0-9]+ theorems in the modules of Model use only standard axioms' "$LOG" ||
  { cat "$LOG" >&2; die "axiom check did not run"; }
n_claims=$(printf '%s' "$CLAIMS" | grep -c . || true)
[ "$(grep -cE '^info: (\./)?Gate\.lean:[0-9]+:[0-9]+: claim ' "$LOG")" -eq "$n_claims" ] ||
  { cat "$LOG" >&2; die "not every claim was checked"; }
{ echo "toolchain: $want"; echo "veil: $VEIL_REV"; cat "$LOG"; } > "$LOG.out" && mv -fT "$LOG.out" build.log
{ echo lean-toolchain; echo claims.txt; echo "$MODULES"; } | LC_ALL=C sort | xargs sha256sum > MANIFEST.sha256
grep -qx 'build.log' .gitignore 2>/dev/null || printf 'build.log\n.lake/\n' >> .gitignore
grep -E 'Gate\.lean:[0-9]+:[0-9]+: |No violation|Satisfying trace|Certified:' build.log | sed 's/^info: //' | cut -c1-240
[ "$n_claims" -gt 0 ] || echo "gate: claims.txt is empty, so nothing in this model counts as proved"
echo "gate: pass (veil $VEIL_REV), manifest sha256 $(sha256sum MANIFEST.sha256 | cut -c1-64)"
