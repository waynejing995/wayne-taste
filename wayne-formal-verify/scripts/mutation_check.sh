#!/usr/bin/env bash
# Able-to-fail check: apply one break to a scratch copy of a model and confirm that the gate
# fails on the named property for a semantic reason, not because the mutant is malformed.
#
# Usage: mutation_check.sh <model-dir> <break.patch> --property <name>
#                          [--witness <file.lean>] [--veil <prebuilt-veil-checkout>]
#
#   <break.patch>  unified diff relative to <model-dir> (paths a/Model/...) that removes or
#                  reorders one guard of the design or the code. It may touch only Model/.
#   --property     Lean core: the fully qualified theorem the break must refute.
#                  Veil: the name of the safety or invariant clause the break must violate.
#   --witness      Lean core only: a module (imports Model.* and Std) whose theorems state
#                  that a reachable trace of the broken model violates the property. It must
#                  build against the mutant and fail against the original model.
#
# The model directory is never changed. "caught" requires all of these:
#   - the patch applies, touches only Model/, and leaves the property's own text unchanged;
#   - the build fails, and every error is a proof or model-check failure (or a linter error
#     that such a failure causes); a parse, name-resolution, import, or missing-claim error
#     makes the mutant malformed, and any other error makes the result inconclusive;
#   - at least one failure is located in the property's declaration (Lean core) or names the
#     property in a Veil violation;
#   - with --witness, the witness builds on the mutant and fails on the original.
set -euo pipefail
die() { echo "mutation: $*" >&2; exit 1; }
usage="usage: mutation_check.sh <model-dir> <break.patch> --property <name> [--witness <file.lean>] [--veil <dir>]"
[ $# -ge 2 ] || die "$usage"
MODEL=$(cd "$1" && pwd); PATCH=$(realpath "$2"); shift 2
PROP=""; WITNESS=""; VEIL_ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --property) PROP=${2:?--property needs a name}; shift 2 ;;
    --witness) WITNESS=$(realpath "${2:?--witness needs a file}"); shift 2 ;;
    --veil) VEIL_ARGS=(--veil "${2:?--veil needs a directory}"); shift 2 ;;
    *) die "$usage" ;;
  esac
done
[ -n "$PROP" ] || die "--property is required: a break proves nothing unless it names what it breaks"
[ -z "$WITNESS" ] || [ ${#VEIL_ARGS[@]} -eq 0 ] || die "--witness is for Lean core; a Veil violation is its own counterexample"
GATE="$(dirname "$(realpath "$0")")/lean_gate.sh"

# The patch may touch only files under Model/.
touched=$(grep -E '^(\+\+\+|---) ' "$PATCH" | awk '{print $2}' | grep -v '^/dev/null$' | sed -E 's#^[ab]/##' | sort -u)
[ -n "$touched" ] || die "malformed mutant: the patch touches no file"
outside=$(printf '%s\n' "$touched" | grep -vE '^Model/' || true)
[ -z "$outside" ] || die "malformed mutant: the patch touches files outside Model/: $outside"

SCRATCH=$(mktemp -d); ORIG=$(mktemp -d); OUT=$(mktemp)
trap 'rm -rf "$SCRATCH" "$ORIG" "$OUT"' EXIT
cp -r "$MODEL/lean-toolchain" "$MODEL/claims.txt" "$MODEL/Model" "$SCRATCH"/
(cd "$SCRATCH" && patch -p1 --forward --silent < "$PATCH") || die "malformed mutant: the patch does not apply"
if [ -n "$WITNESS" ]; then cp "$WITNESS" "$SCRATCH/Model/MutationWitness.lean"; fi

# The property's own text must be unchanged: a break weakens the model, never the claim.
# Prints "<file>\t<first line>\t<last line>" of the declaration, then its text.
locate() {
  PROP="$PROP" VEIL_MODE=${#VEIL_ARGS[@]} perl -e '
    my ($prop, $veil) = ($ENV{PROP}, $ENV{VEIL_MODE});
    (my $short = $prop) =~ s/.*\.//;
    my $start = $veil
      ? qr/^\s*(?:safety|invariant|trusted\s+invariant)\s*\[\Q$short\E\]/
      : qr/^\s*(?:@\[[^\]]*\]\s*)?(?:(?:private|protected|nonrec)\s+)*(?:theorem|lemma)\s+(?:[\w.]*\.)?\Q$short\E\b/;
    my $next = qr/^\s*(?:@\[|\/--|(?:private|protected|noncomputable|partial|nonrec)\s|theorem\s|lemma\s|def\s|abbrev\s|instance\b|structure\s|inductive\s|class\s|namespace\s|section\b|end\b|open\s|variable\s|safety\b|invariant\b|action\s|#)/;
    my @hits;
    for my $f (@ARGV) {
      open my $fh, "<", $f or next; my @l = <$fh>; close $fh;
      for my $i (0..$#l) {
        next unless $l[$i] =~ $start;
        my $j = $i + 1;
        $j++ while $j <= $#l && $l[$j] !~ $next;
        push @hits, [$f, $i + 1, $j, join("", @l[$i..$j-1])];
      }
    }
    exit 3 if @hits != 1;
    my ($f, $a, $b, $t) = @{$hits[0]};
    print "$f\t$a\t$b\n$t";
  ' $(cd "$1" && find Model -type f -name '*.lean' | LC_ALL=C sort | sed "s#^#$1/#")
}
orig_decl=$(locate "$MODEL") || die "property $PROP is not declared exactly once in $MODEL/Model"
mut_decl=$(locate "$SCRATCH") || die "malformed mutant: the patch removed or duplicated the property $PROP"
[ "$(printf '%s' "$orig_decl" | tail -n +2)" = "$(printf '%s' "$mut_decl" | tail -n +2)" ] ||
  die "malformed mutant: the patch changes the text of the property $PROP itself"
IFS=$'\t' read -r decl_file decl_from decl_to <<< "$(printf '%s' "$mut_decl" | head -n 1)"
decl_file=${decl_file#"$SCRATCH/"}

if bash "$GATE" "$SCRATCH" "${VEIL_ARGS[@]}" > "$OUT" 2>&1; then
  cat "$OUT" >&2
  die "SURVIVED: the gate passed on the broken model, so $PROP cannot fail"
fi
grep -q '^gate: build failed' "$OUT" ||
  { cat "$OUT" >&2; die "malformed mutant: the gate rejected it before building"; }

# Classify every located error message of the build log.
verdict=$(PROP="$PROP" VEIL_MODE=${#VEIL_ARGS[@]} DFILE="$decl_file" DFROM="$decl_from" DTO="$decl_to" \
  WITNESS_ON=$([ -n "$WITNESS" ] && echo 1 || echo 0) perl -0777 -ne '
  my ($prop, $veil, $df, $da, $db, $won) = @ENV{qw(PROP VEIL_MODE DFILE DFROM DTO WITNESS_ON)};
  (my $short = $prop) =~ s/.*\.//;
  my $malformed = qr/unexpected token|expected token|^expected |unknown identifier|unknown constant|unknown namespace|unknown module|unknown package|unknown tactic|unknown attribute|invalid field|failed to read file|does not exist|is not a theorem|is declared outside|elaboration function for|unknown declaration|object file .* does not exist|bad import/mi;
  my $semantic = qr/unsolved goals|Tactic `[^`]+` failed|tactic .* failed|failed to prove|proved that the proposition|The rfl tactic|simp made no progress|linarith failed|omega could not prove|contradiction|Violation:|Violated:|❌/;
  my $lint = qr/^(?:This simp argument is unused|unused variable|.*is not explicitly referenced|.*declaration uses .sorry.)/;
  my @blocks = /^error: (\S+?):(\d+):\d+: (.*?)(?=^(?:error|warning|info|trace):|^[✖✔⚠ℹ] |^Some required|^gate: |\z)/msg;
  my ($sem, $hit, $wfail) = (0, 0, 0); my @bad; my @why;
  while (my ($f, $line, $msg) = splice(@blocks, 0, 3)) {
    $f =~ s#^\./##;
    my $first = (split /\n/, $msg)[0];
    if ($won && $f eq "Model/MutationWitness.lean") { $wfail++; push @why, "witness: $first"; next }
    if ($msg =~ $malformed) { push @bad, "malformed: $f:$line: $first"; next }
    if ($first =~ $lint) { next }
    if ($msg =~ $semantic) {
      $sem++;
      my $here = $veil
        ? ($msg =~ /violates:[^)\n]*\b\Q$short\E\b/ || $msg =~ /^\s*\Q$short\E \.\.\. ❌/m)
        : ($f eq $df && $line >= $da && $line <= $db);
      if ($here) { $hit++; push @why, "$f:$line: $first" }
      next;
    }
    push @bad, "inconclusive: $f:$line: $first";
  }
  my @mal = grep { /^malformed/ } @bad;
  if (@mal) { print "MALFORMED\n", join("\n", @bad), "\n" }
  elsif (@bad) { print "INCONCLUSIVE\n", join("\n", @bad), "\n" }
  elsif ($wfail) { print "WITNESS_FAILS\n", join("\n", @why), "\n" }
  elsif (!$hit) { print "NOT_LOCATED\n$sem semantic failure(s), none at $prop\n" }
  else { print "CAUGHT\n", join("\n", @why), "\n" }
' "$OUT")
status=$(printf '%s\n' "$verdict" | head -n 1); detail=$(printf '%s\n' "$verdict" | tail -n +2)
case "$status" in
  CAUGHT) ;;
  MALFORMED) cat "$OUT" >&2; die "malformed mutant: the build failed for a reason other than $PROP:
$detail" ;;
  INCONCLUSIVE) cat "$OUT" >&2; die "inconclusive: an error is neither a proof nor a model-check failure:
$detail" ;;
  WITNESS_FAILS) die "the witness does not hold on the mutant, so no reachable counterexample is shown:
$detail" ;;
  *) cat "$OUT" >&2; die "not caught at $PROP: $detail" ;;
esac
if [ -n "$WITNESS" ]; then
  grep -qE '^[✔⚠ℹ] \[[0-9]+/[0-9]+\] Built Model\.MutationWitness\b' "$OUT" ||
    { cat "$OUT" >&2; die "the witness did not build on the mutant"; }
  # On the original model the same witness must fail: the counterexample exists only after the break.
  cp -r "$MODEL/lean-toolchain" "$MODEL/claims.txt" "$MODEL/Model" "$ORIG"/
  cp "$WITNESS" "$ORIG/Model/MutationWitness.lean"
  if bash "$GATE" "$ORIG" > "$OUT" 2>&1; then
    die "the witness also holds on the original model, so it is not a counterexample to $PROP"
  fi
  grep -qE '^error: (\./)?Model/MutationWitness\.lean:[0-9]+:[0-9]+: .*(proved that the proposition|unsolved goals|failed)' "$OUT" ||
    { cat "$OUT" >&2; die "the witness fails on the original model for a reason other than its claim"; }
fi
printf '%s\n' "$detail"
if [ -n "$WITNESS" ]; then
  echo "mutation: caught ($(basename "$PATCH") refutes $PROP; reachable counterexample: $(basename "$WITNESS"))"
else
  echo "mutation: caught ($(basename "$PATCH") refutes $PROP)"
fi
