---
name: wayne-formal-verify
description: Proves design or code invariants in Lean 4 (Veil for multi-actor protocols) in an offline sandbox, shows each check can fail, and resyncs code checks after drift. Use for "formal verify", "prove this design", "Lean 4", "Veil", "形式化验证", "resync the formal check"; design skills call it for new feature / architecture / protocol designs. Not for bug fixes or hotfixes, and not for tests (wayne-test-design).
---

# Wayne Formal Verify

Prove that a design or the code keeps its invariants for every interleaving or input in a stated scope, with a check that has been seen to fail and that the next agent can rerun.

## Boundary

`wayne-test-design` owns example, property, and E2E tests. Never run this skill (including design, code, or resync mode) for bug fixes or hotfixes. Bug fixes prove correctness with RED-to-GREEN regression tests, property tests, and integration or E2E tests. This skill owns proofs and resyncs only for new features, architecture designs, and protocol redesigns. It runs in one of three modes:

- **Design**: the input is a design candidate (`spec.md` or `design.md`) before any code exists. The model lives in the run directory. The result goes back into the design.
- **Code**: the input is a repository at one commit. The model lives in the repository with a coverage record pinned to `sync_commit`.
- **Resync**: the input is an existing code-mode check whose covered code changed after `sync_commit`.

Never edit product code. A defect becomes a finding, and the user or the calling skill decides what changes. Never install a toolchain, Veil, Mathlib, or a package while you verify, and never fetch during a gate compile.

## Flow

```mermaid
flowchart TB
    A["Preflight toolchain and sandbox"]
    T{"Lean and sandbox ready?"}
    BL(["Report blocked"])
    M{"Mode?"}
    D["Extract design claims"]
    C["Pin code and choose target"]
    R["Resync against sync_commit"]
    S["Author layered model"]
    G{"Gate passes?"}
    F{"Theorem fails on faithful model?"}
    K["Record finding with trace"]
    X{"Core properties caught breaks?"}
    V["Freeze manifest and independent review"]
    Q{"Review clean on these hashes?"}
    O["Write record and report"]
    E(["Return outcome"])

    A --> T
    T -->|"no"| BL
    T -->|"yes"| M
    M -->|"design"| D
    M -->|"code"| C
    M -->|"resync"| R
    D --> S
    C --> S
    R --> S
    S --> G
    G -->|"no"| F
    F -->|"no: model error"| S
    F -->|"yes"| K
    K --> S
    G -->|"yes"| X
    X -->|"no"| S
    X -->|"yes"| V
    V --> Q
    Q -->|"no"| S
    Q -->|"yes"| O
    O --> E
```

## Process

### A. Preflight toolchain and sandbox

Find the installed Lean release with `elan toolchain list`, or `lean --version` when `elan` is absent. The model's `lean-toolchain` names that release. Check `bwrap` and `systemd-run`. If the work needs Veil, find a prebuilt Veil checkout whose `lean-toolchain` names the same release, and record its tag and commit. If a local toolchain or sandbox is unavailable, check whether a configured remote Lean service (such as TRACE's Lean job service) is reachable and usable for this mode. If neither a local sandboxed toolchain nor a reachable remote Lean service is ready, report `blocked` immediately with the missing item and the install it needs — never spend turns authoring uncompiled Lean files or manual mutant patches blindly. Do not install a toolchain during verification, and do not compile locally without the sandbox. The calling skill records the blocked verification as an open item. A blocked run never counts as verified.

### D. Extract design claims

Read the design candidate. Build a claim sheet in which each row is one state, transition, guard, ordering, crash or restart point, handoff boundary, or invariant, cited as `doc:line`. Each external component the design calls is a black box. Each invariant names the harm when it breaks. A transition with no design line does not exist in the model. If the design is silent on a case that a transition must handle (a timeout, a retry, a second writer, a restart in the middle of a step), the silence is a finding. Do not invent the answer.

### C. Pin code and choose target

Record the commit SHA. Every citation in the model is `file:line` at that SHA. Before you choose the target, read [code mode](references/code-mode.md) for target choice, the in-repository layout, and the coverage record. Each step that the model treats as atomic must be one atomic step in the code: one lock hold, one transaction, or one compare-and-swap.

### R. Resync against sync_commit

Read [code mode](references/code-mode.md) and follow its resync pass. Run the check as it is first. Then read every change to covered code since `sync_commit`, update the model from the code, and rerun. Each check gets exactly one of the outcomes `in sync`, `updated`, `bug`, or `blocked`.

### S. Author the layered model

Before you write the first module, read [the modeling rules](references/modeling.md) and declare a short **threat model** in `DESIGN.md` (or the model's top header): list which actors are trusted premises (`OpenObligation`s, e.g., internal tools or single-host workflows) vs untrusted inputs. Never model trusted internal actors as malicious adversaries; findings outside the declared threat model are out of scope. Start from [the template](templates/model/), which passes the gate.

Choose the tool from the question:

- **Lean core** proves properties of a sequential state machine for every input: an ordering, a guard, crash and restart, a migration round trip, a width wrap. Write `step`, `runTrace`, and theorems over every state.
- **Veil** proves properties of several actors that interleave: message passing, leases across nodes, at-most-once delivery under retries. Write a `veil module`. Model-check a small instance first. Then certify an inductive invariant so that the result is a theorem.

The strongest reasoning model in the session writes every theorem and every proof, and does every proof repair. Do not delegate them to a small or fast coding model. When a proof does not close, such a model adds guards the system lacks or weakens the theorem until it says nothing. A helper agent may collect citations, read code, or run the gate. It never writes or edits a theorem.

List every theorem that the report will call proved in `claims.txt`.

### G. Run the gate

Run `bash <skill-dir>/scripts/lean_gate.sh <model-dir>`, with `--veil <prebuilt-veil-dir>` for a Veil model. The script compiles a scratch copy in `bwrap` with no network, read-only sources, a memory cap with no swap, a task cap, a timeout, and warnings as errors. It refuses `sorry`, `admit`, `axiom`, `native_decide`, code that runs at compile time, imports other than `Model.*`, `Std`, and (with `--veil`) `Veil`, and Veil's trusted SMT. It fails unless every theorem in the model uses only `propext`, `Classical.choice`, and `Quot.sound`, and every name in `claims.txt` is a theorem in the model. Fix a failure in the model, never in the gate.

### F. Judge a failing theorem

Replay the failing goal or the Veil counterexample against the design or the code, one step at a time. If a step cannot happen there, the model is wrong: fix the model and say what was wrong. If every step can happen, the failure is a finding, so go to K. Do not weaken the theorem, add a guard that the design or code lacks, or narrow the bound to make the theorem pass, because that turns a found bug into a false proof.

### K. Record the finding

Record a `DesignVsCodeGap` (code or resync mode) or a design finding (design mode). Write its counterexample as a short numbered sequence of steps in the words of the design or the code, and state the harm in one sentence. State the theorem with the missing condition as an explicit hypothesis. Add a `Tests/` trace or a Veil `sat trace` that executes the bad path. Then return to S, so that the rest of the model still passes the gate with the finding visible.

### X. Prove the check can fail

Select the **2–4 highest-value core safety or liveness properties** (never expand 1:1 across 10+ minor sub-properties or helper lemmas) and write one break patch per selected property: a patch to `Model/` that removes or reorders one load-bearing guard that the property depends on. Do not touch the property itself. Run `bash <skill-dir>/scripts/mutation_check.sh <model-dir> <break.patch> --property <theorem or Veil clause>` with the same `--veil` argument. For a Lean core property, also pass `--witness <file.lean>`: a theorem that a reachable trace of the broken model violates the property. The script reports `caught` only when the patch is a valid model change, the build fails with a proof or model-check failure located at the named property, and, with `--witness`, the witness holds on the broken model and fails on the original. It rejects a malformed mutant (a parse, name-resolution, import, or missing-claim error), a change to the property text, and a failure at another property, because each of these makes the build fail without showing that the property can fail. A property whose break survives proves nothing: strengthen the property, or report it as vacuous. In design mode, a break removes a guard the design plans. In code mode, also apply the same break to a scratch copy of the code, confirm that the updated model catches it, and drop the scratch change.

### V. Freeze and review

Write each revision into a fresh directory (e.g., `formal/<topic>-revN/`). Once the gate passes and writes `MANIFEST.sha256` over `lean-toolchain`, `claims.txt`, and every module, freeze that directory read-only (`chmod -R a-w <rev-dir>`) so later rounds start from a fresh copy and never corrupt verified bytes. Dispatch at least one reviewer in a fresh context that had no part in authoring (two model families when available). Give each reviewer only the frozen model directory, its manifest digest, the declared threat model, the design at its revision or the code at its SHA, and [the modeling rules](references/modeling.md), whose reviewer checklist the reviewer follows. Each finding names a model `file:line` and the design or code line it disagrees with.

**Stop rule:** findings outside the declared threat model (such as adversarial tampering by trusted internal actors) are out of scope and do not trigger rework. Stop review as soon as a round returns zero in-model blockers or majors (carry minors as open notes), and run **at most 2 review rounds** — if in-model majors remain after round 2, stop and escalate the open items to the human rather than looping further. Any change to a new revision reruns G and X and needs a fresh review on the new manifest, because a verdict on older hashes covers other bytes.

### O. Write the record and report

In design mode, write the model to `<state>/runs/<topic>/formal/` and return these items to the calling skill:

- each proved invariant, for the design's `## Invariants` section with its theorem name
- for each proved `R<n>`, the theorem name and the gate command, to add to the Proof cell of that requirement's existing `## Verification` row
- each design finding, for a decision or a design change
- each `OpenObligation`, for the design's assumptions on external components

In code mode, write the coverage record that [code mode](references/code-mode.md) defines, with `sync_commit` set to the commit you verified. In resync mode, update that record.

Report in plain words, so that a reader who does not know Lean can act on the report:

- **Mode and scope**: design revision or code SHA, and the area.
- **Tool**: Lean release, and Veil tag and commit if used, with one line on why that tool fits the question.
- **Verified**: each property in one plain sentence, its harm in one sentence, its theorem name, and its strength: proved for every input, model-checked at a stated instance, or bounded to `k` steps.
- **Able to fail**: each break, and the error that caught it.
- **Findings**: each one as numbered steps, its harm, and the design line or commit that introduced it.
- **Assumptions**: the `OpenObligation` table and the `DesignVsCodeGap` table, generated from the model's ledgers.
- **Gate**: the command, the exit code, the axiom line, the claim lines, and the manifest digest.
- **Review**: each reviewer, its model family, the manifest digest it read, and its verdict.
- **Not covered**: what the boundary leaves out, and why.
- **Rerun**: one command.

## Red lines

- Do not report a theorem as proved unless it is in `claims.txt` and the gate passed. A Veil model check or a bounded trace is reported with its instance or depth.
- Do not weaken a theorem, add a guard, or shrink a bound to make the gate pass.
- Do not edit product code.
- Do not move `sync_commit` for a blocked check or for a model that does not describe the code at that commit.
