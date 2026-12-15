# Modeling rules

Load this before you write the first Lean module, and give it to every reviewer. It owns the component layout, the black-box boundary, progressive disclosure, the ledgers, Veil use, the anti-patterns, and the reviewer checklist.

## Component layout

The model mirrors the component boundaries of the system it describes. A reader can put each module beside the design section or source file it models, and a second variant (a second backend, platform, or deployment shape) is a new folder, not a rewrite. [The template](../templates/model/) is a complete model in this layout that passes the gate.

| Layer | Holds | May import | Never holds |
| --- | --- | --- | --- |
| `Model/Common/` | the variant typeclass, wire types at their real widths, `ExtOutcome`, the ledger types, the obligation propositions, owned state, `step`, `runTrace` | other `Common/` modules | a variant constant, black-box internals |
| `Model/Variant/<V>/` | that variant's constants, each with its citation; its concrete instance; its `OpenObligation` and `DesignVsCodeGap` ledgers | `Common/` and its own folder | a theorem about the feature |
| `Model/Features/<V>/` | the feature theorems, stated for every variant `[Variant V]` | `Common/` and its own folder | an import from `Variant/`, a constant in a statement |
| `Model/Assembly/` | the theorems specialized to the concrete variant, and one `ledgers` value | `Variant/<V>/`, `Features/<V>/` | a new proof idea; it only instantiates |
| `Model/Tests/` | executable traces: `step` or `runTrace` on the concrete variant from a reachable state, one theorem per hazard, gap, or obligation | `Assembly/` | a toy literal, or a reference implementation in place of the modeled one |

With one variant and one small property, `Common/` and one `Features/` module may be the whole model. Add a layer when a second variant or a second feature needs it, not before.

Core-mode modules import only `Model.*` and `Std`. The gate refuses every other import, because model code must not run while the model compiles. A reviewer reads the import lines first: a `Features/` module that imports `Variant/` is no longer generic, whatever its statements say.

## Black-box boundary

Model only the component whose behavior the design or the code owns. Everything it calls into and cannot see inside (another service, the OS, a database, a queue broker, hardware, firmware, a third-party API) is a black box.

- Owned state holds only what the component owns: its locks, leases, buffers, counters, cached copies, last results. A black box's tables, queues, and retry loops are never fields.
- Every call across the boundary takes an `ExtOutcome` argument. The model never decides that the black box succeeds, fails, times out, or rolls back. The trace or the theorem's quantifier decides.
- If the component reads back an effect that the black box's contract documents, keep a shadow of only that effect, label it as a shadow, and tie it to the `OpenObligation` that makes it true.
- Each `OpenObligation` has a Lean proposition. A theorem that needs a black box or a caller to behave takes that proposition as an explicit hypothesis, so its type shows the dependency. It never becomes an `axiom`, a `trusted` clause, or a guard.
- Crash, restart, and hot-deploy handoff are events in `step`. Volatile fields reset. Durable fields survive. An old and a new version that run side by side during a handoff are two variants of one state type.

**Progressive disclosure.** Start at L0: every black box is a set of outcomes. Go to L1 only when a counterexample or a stuck proof points into one box: load that box's documented contract and add it as an obligation. Go to L2 only when two features conflict over shared state: add that state. Each step is recorded in the report with the counterexample that caused it.

## Ledgers

- `OpenObligation`: an assumption about a component the model does not own, the Lean proposition that states it (`hypothesis`, a resolved name, so a rename breaks the build), its source, and what the component observes when the assumption fails. Id `OBL-<owner>-<n>`.
- `DesignVsCodeGap`: a place where the code at the pinned commit departs from the design, or where one design revision departs from an earlier one. It cites both sides and names its witness, the `Tests/` theorem that executes it, or `none`. Id `GAP-<n>`.

Generate the report tables from the `ledgers` value, for example with `#eval` in a scratch file outside the model directory. Do not retype them.

## Veil

Use Veil when the question is about interleavings of several actors: message passing, leases across nodes, leader election, at-most-once delivery under retries. Write the protocol as a `veil module` with `type`, `relation`, `action`, `safety`, and `invariant` clauses. A sequential state machine with one actor needs only Lean core.

Veil is a Lake package with SMT and native dependencies. Use one prebuilt checkout at a release tag whose `lean-toolchain` matches the installed Lean release. Build it once, outside the gate, because that build fetches its dependencies. Then pass it to the gate with `--veil`.

Each Veil result has a different strength, and the report names which one it has:

| Command | What it establishes | Report it as |
| --- | --- | --- |
| `#model_check { t := Fin n } { }` | every reachable state of one finite instance | model-checked at the stated instance |
| `sat trace { }` | the assumptions are satisfiable, so the spec is not vacuous | required in every module |
| `sat trace` / `unsat trace` with `any k actions` | reachability up to `k` steps, for every instance | bounded to `k` steps |
| `#check_invariants` with `set_option veil.smt.trust false` | an inductive invariant, with each SMT answer reconstructed as a proof | checked; no theorem name to cite |
| `#updr certify` then `#gen_theorems` | a kernel-checked theorem `<Module>.ic3_safe` | proved; list it in `claims.txt` |
| `#temporal_check` | a liveness property on one finite instance, under the stated fairness | model-checked liveness |

By default Veil trusts the SMT solver and prints a warning. Set `veil.smt.trust false` at the top of every module. The gate refuses `veil.smt.trust true` and `trusted` clauses, and its warnings-as-errors build fails on the trust warning. Only a theorem in `claims.txt` that passes the gate's axiom check counts as proved.

## Anti-patterns

Each one produced a model that compiled, proved its theorems, and was wrong about the system. A reviewer checks every module against this list.

| # | Anti-pattern | What to do instead |
| --- | --- | --- |
| 1 | **Fabricated guard**: a check, bound, or ordering that no design line or source line has, added so that a proof closes | Delete it. Record a gap, take the missing condition as a hypothesis, and add the trace of the unguarded path |
| 2 | **Black box re-implemented**: the internals of a service, queue, or device modeled from its documentation | Pass an `ExtOutcome`; keep only a labeled shadow tied to an obligation |
| 3 | **Assumed success or rollback**: the external call always succeeds, or a failed batch undoes earlier steps that the code keeps | Quantify over `ok` and `err`; keep the partial progress the code keeps |
| 4 | **Tautological wrapper**: a `withLock` helper that releases on every path, so "the lock is released" holds by construction | Acquire and release where the code does, per path |
| 5 | **Restated definition**: a theorem that unfolds to its own definition, or whose hypotheses no reachable state satisfies | Constrain behavior across a transition; show a reachable state satisfies the hypotheses |
| 6 | **Over-guard**: the model is stricter than the code, so real behaviors never occur in it | Match the code's acceptance exactly; the stricter rule is a gap |
| 7 | **Width ignored**: an 8-, 16-, or 32-bit field modeled as `Nat`, so a wrap cannot happen | Use `UInt8` … `UInt64` at the real width; trace the wrap |
| 8 | **Granularity ignored**: a value in one unit treated as aligned to a larger unit | Model the shift and the align-down; trace an unaligned input |
| 9 | **Global flag**: one busy or dirty flag where the code keeps one per entity | Keep per-entity state; trace that an operation on one entity leaves another unchanged |
| 10 | **Clamp dropped**: a result the code caps or truncates modeled unbounded | Model the clamp at its cited constant; trace an input above it |
| 11 | **Order changed**: a field set before a call that can fail, modeled as set only on success | Keep the order; trace the failure path |
| 12 | **Variant constant in a generic layer** | Add a typeclass field; give each variant its cited value |
| 13 | **Uncited constant**: a capacity or timeout typed from memory | Take every constant from a cited line; a differing design value is a gap |
| 14 | **Hidden assumption**: `sorry`, `axiom`, `admit`, `native_decide`, trusted SMT | Make it an obligation and a hypothesis |
| 15 | **Toy-literal test**: a trace that evaluates a hand-written state instead of running `step` from a reachable state | Start from an initial state and run the real transitions |
| 16 | **Bound passed off as proof**: a finite-instance model check reported as holding for every size | Report the instance; prove it, or say it is bounded |

## Reviewer checklist

The reviewer edits nothing. The reviewer first checks the manifest (`sha256sum -c MANIFEST.sha256` in the model directory) and reads the declared threat model, then checks each item. Findings outside the declared threat model (for example, adversarial tampering or local TOCTOU by trusted internal actors) are out of scope and must NOT fail the review. The verdict is pass when no in-model blocker or major finding is open.

1. Every transition branch cites a design line or a source line that does the same thing, in the same order, at the same widths.
2. No guard, bound, or ordering exists without a citation.
3. Black boxes appear only as outcomes and labeled shadows tied to an `OpenObligation`.
4. Each claimed core safety/liveness theorem (2–4 highest-value invariants) can fail for plausible code, and a reachable state satisfies its hypotheses.
5. Each trace runs the real transitions from a reachable state.
6. The ledgers list every departure and every assumption that a theorem relies on.
7. The report states every bound exactly as the model has it.
8. No module matches a row of the anti-patterns.
9. Trusted internal actors are recorded as premises (`OpenObligation`), not modeled as malicious adversaries unless the threat model explicitly requires it.

## Who writes the proofs

Patterns 1 to 9 are what a small or fast coding model produces when a proof will not close: it changes the model until the proof goes through. In a recorded comparison, two rounds authored by a small coding model each failed independent review with fabricated guards, a re-implemented black box, a tautological wrapper, a granularity error, a dropped width, and a global flag. The round authored by a frontier reasoning model passed review with none of them.
