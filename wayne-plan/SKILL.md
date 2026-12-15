---
name: wayne-plan
description: Create a durable implementation plan from an approved decision log, spec, test matrix, or converged request. Use for “plan this,” “create a plan,” “implementation plan,” “how do we build this,” and equivalent Chinese requests; do not use for brainstorming, test-matrix design, implementation, execution, commits, or shipping.
---

# Wayne Plan

Produce an English implementation plan that a fresh `wayne-work` agent can execute without reopening product design.

## Boundary

- Preserve the ownership chain: `wayne-test-design` owns E rows, this skill owns U rows and the plan, `wayne-work` owns `☐` transitions, `wayne-verify` owns `⬜` transitions, and `wayne-checkpoint` owns handoff packaging.
- An approved decision log is upstream read-only. Do not restore the retired `plan-complete` writeback or add a plan link there; the plan and checkpoint carry that relationship without creating a second state writer.
- Stop on unresolved product behavior or compatibility policy; do not silently choose it. Do not brainstorm, design the test matrix, implement code, run the feature, commit, or ship.
- The main session writes and revises the plan file itself, at every node. Subagents in this skill only read and report: research lanes, deepening agents, and review voices. Never dispatch a subagent to draft, revise, or strengthen the plan. The plan is where this session's reading of the sources becomes design; a worker that did not do that reading writes units that state intent and leave the design to `wayne-work`.
- Never invoke or depend on `gstack` or a `gstack`-named skill. Review criteria and reviewer templates stay provider-agnostic and independent of the authoring context; only the dispatch mechanism may be host-specific.
- Before the final checkpoint handoff, planning may change only the new plan file under `<state>/plans/`. The repository must not change. `wayne-checkpoint` separately owns its checkpoint artifacts under `<state>/checkpoints/`. `wayne-context-init` is a separate stage that runs before planning starts and owns its task file and its checks; planning reads that file and never writes it. If source artifacts or unrelated files need edits, stop and ask the user to fix or expand scope first.

## Flow

```mermaid
flowchart TB
    S{"Decision log present?"}
    LT["Load lite-planning.md"]
    A["Discover sources"]
    B["Bind evidence and context"]
    C{"Active conflict?"}
    X(["PLAN_CONFLICT"])
    D{"E contract owned?"}
    O{"Converged direct request?"}
    T["Delegate test design"]
    Y(["MISSING_E2E"])
    E["Trace cleanup surfaces"]
    F["Draft canonical plan"]
    DP{"Score section confidence"}
    DS["Strengthen selected sections"]
    G{"Every applicable voice valid, zero findings?"}
    ADJ["Adjudicate findings"]
    N{"Ask about the challenged decision"}
    H["Revise from findings"]
    J["Approve and present plan"]
    K{"Return-only requested?"}
    R(["Return plan"])
    L["Checkpoint handoff + launch"]
    W(["wayne-work running in a new omp session"])

    S -->|"yes"| A
    S -->|"no"| LT
    LT --> C
    A --> B
    B --> C
    C -->|"yes"| X
    C -->|"no"| D
    D -->|"no"| O
    O -->|"yes"| T
    O -->|"no"| Y
    T --> D
    D -->|"yes"| E
    E --> F
    F --> DP
    DP -->|"no weak section"| G
    DP -->|"2-5 weak"| DS
    DP -->|"too thin to deepen"| F
    DS --> G
    G -->|"yes"| J
    G -->|"no"| ADJ
    ADJ -->|"carrier loss / real defect"| H
    ADJ -->|"challenges a decision"| N
    ADJ -->|"upstream product gap"| C
    ADJ -->|"absent E ownership"| D
    ADJ -->|"all remaining non-blocking"| J
    N -->|"decision stands"| ADJ
    N -->|"reopened"| X
    H --> J
    J --> K
    K -->|"yes"| R
    K -->|"no"| L
    L --> W
```

## Process

### S. Pick the path

- Read `../_shared/pipeline-id-contract.md` completely, then resolve `<state>` with `../_shared/scripts/wayne-state-dir.sh` (`STATE=$(bash <skill-dir>/../_shared/scripts/wayne-state-dir.sh)`). If the resolver fails, report that and stop; never fall back to a repo-local `.wayne/` or `/tmp`. The plan is written to `$STATE/plans/`. Then answer one structural question before reading anything expensive: **does this run carry a decision log?**
- **Yes** — a design run just handed off. Continue at A: there are `R<number>`s, decisions, and U-SEED rows that must be traced forward, and the standard path exists to carry them.
- **No** — a converged direct request. Load [lite planning](references/lite-planning.md) and follow it; it replaces A, B, E, and F, and rejoins at C. Do not read the standard template or build a working coverage map — there are no upstream obligations to map.
- This is a fact about the run's inputs, not a size judgment, so it cannot be argued either way. A living spec with no decision log is still the lite path: read the spec as context, cite it, amend nothing.
- Either way, if the WHAT is unsettled, neither path applies — stop and route to `wayne-mind-explode`.
- On both paths, if the repository has a `GLOSSARY.md`, read it and use its terms in the plan, so units, names, and the spec share one vocabulary.
- On both paths, before reading anything else: if `$STATE/runs/<topic>/context.md` does not exist, run `wayne-context-init` for this topic as its own stage, wait for it to return, then start planning. Read that file and `$STATE/context.md`; do not edit either. Every unit's verification command comes from the task file's `## Run` section; a command the plan needs that is not there goes in the unit as a planned output, not into the file. A unit whose proof needs an `## Unknown` line closed depends on the unit that closes it ([context model](../_shared/context-model.md)).

### A. Discover sources

- Select inputs in priority order: decision log, spec, then an already-converged direct request. When present, the decision log is the WHAT-level source of truth; HOW detail belongs to the plan.
- A small, unambiguous direct request is a complete standalone Plan input; it does not require Mind Explode, a decision log, or a spec. Route upstream only when a missing WHAT choice would change scope, behavior, risk, or compatibility.
- Read `../_shared/pipeline-id-contract.md` completely. Preserve upstream bytes: map legacy numeric decision rows to `D<number>` only in the working coverage map. Use source meaning and artifact ownership—not headings, prefixes, keywords, or regex—to distinguish requirements, decisions, and review findings.
- Follow references to the original test matrix. Read its complete E contract and provisional U-SEED information regardless of headings or table layout, plus relevant repository files and tests, all active plans that touch the work, and applicable project or Wayne lessons.
- Read each candidate lesson's trigger and decide applicability semantically. For every match, carry its title/path, trigger, prevention, and a concrete mitigation into `Applicable Lessons`; do not turn a non-match into a constraint. Record an explicit reason when none apply or an upstream decision dismissed the recall.
- Read [the plan contract](references/plan-contract.md) completely before authoring. It defines semantic ownership and review expectations, not a Markdown grammar.

### B. Bind evidence and context

- Record the starting `git rev-parse HEAD` and `git status --short`. Use them at review time to prove that the repository did not change (the plan lives under `<state>/plans/`, outside the repo); do not inventory, recursively read, or hash the repository tree.
- Build a temporary working coverage map from the actual decision log, spec, and matrix. Its shape is free: it exists to help the agent trace requirements, decisions, U-SEED rows, E ownership, exact literals, and forbidden alternatives. Read every source completely and classify obligations in context; never use a parser, headings, IDs, keywords, or regex to claim semantic completeness.
- Trace each requirement and decision forward to planned units. Inspect architecture, real files and symbols, similar implementation and test patterns, and active-plan assumptions. Compare clauses governing the same behavior and stop upstream when they conflict. Do not ask for information discoverable from these sources.

### C. Gate active conflicts

- Compare the requested change with every relevant active plan and recorded decision. A contradiction, duplicate ownership, or unresolved product choice is an active conflict; implementation uncertainty is not.
- On conflict, create no plan. Return the `PLAN_CONFLICT` blocker described by the contract with the conflicting artifacts, owner, and concise Chinese explanation.

### D. Gate E ownership

- Require the source matrix to contain either an owned E table or the approved literal `E2E: none — <reason>`. Do not invent, drop, normalize, reorder, or status-change E content.
- For a converged standalone direct request with no matrix, invoke `wayne-test-design` as a nested owner and resume here with its returned artifact; do not invoke Mind Explode or author the matrix yourself. For other inputs, or if test design cannot establish E ownership, create no plan. Return the `MISSING_E2E` blocker with the affected artifacts, owner, and explanation.

### E. Trace cleanup surfaces

- Identify replaced functions, routes, jobs, configuration, and public interfaces; trace their callers and external consumers. Classify each surface as dead, legacy, or shared.
- Carry approved cleanup into units. If compatibility behavior has no upstream decision, return to C instead of selecting delete, preserve, or deprecate policy.

### F. Draft the canonical plan

- Use [the plan template](templates/plan-template.md) as a readable starting point, not a grammar. Choose the next unused filename for the current date under `$STATE/plans/`; keep implementation paths repository-relative and the prose English. Adapt headings or grouping when that makes the plan clearer without losing required information.
- Right-size detail to the actual dependency graph and risk. A small standalone change may use one or a few compact units; cross-cutting or high-risk work needs enough detail to close its real interfaces and failure paths. Never add units, prose, or review work to satisfy a size/depth quota.
- Order units by dependency. Give every unit closed inputs/outputs, files and symbols, concrete control logic, test ownership, E coverage, verification, and source traces so another agent can implement it from the plan plus repository.
- Cut and connect the units by [the plan contract](references/plan-contract.md) § 4. It owns what a unit carries, how large a unit is, what counts as a dependency, and the `## Unit Graph` that closes the cut. `wayne-work` runs in parallel only what that graph leaves independent.
- When a unit adds or changes a gate, validator, or classifier, close the producer-to-judge boundary inside that unit: the author's instructions generated from the judge's own constant, the rule's literal example round-tripped through the judge, and a pinned snapshot of what the judge receives. See `../_shared/cybernetics-lens.md` §4a.
- Preserve the complete E contract without changing its meaning, rows, IDs, or status. Re-author every source seed against a real `path::symbol` without changing its semantic obligations, map or drop each seed once with evidence, add any new U coverage explicitly, and bind every U scenario to one unit. Keep both statuses under their downstream owners.
- **PR slicing — vertical features, NEVER by line count or horizontal layers:** Default to **one PR per cohesive vertical feature** that works end-to-end when merged. NEVER slice a feature by an arbitrary LOC quota (e.g., ~200–500 LOC) or by horizontal layers (backend vs frontend vs docs, schema-only without consumers, half-wired UI) that leave intermediate merges unusable until stitched together later. Add a `## PR Stack Plan` ONLY when there is a real natural boundary: (1) a genuine hot-deploy expand/contract safety seam where phase 1 must run in production before phase 2, (2) a cross-repo boundary, or (3) multiple genuinely independent vertical capabilities where each PR delivers a complete, usable, end-to-end working increment on its own (compiles, passes tests/lint, hot-deploy-safe).

### DP/DS. Score and strengthen before review

- Standard path only; a lite plan skips this and goes straight to G. Read [deepening](references/deepening.md), which owns the scoring, the section checklists, and the post-strengthening check.
- Review asks what is wrong and only fires on a finding. This asks what is **thin** — a decision with no rationale, an Approach that restates its Goal, a test scenario that names no input. None of those breaks a rule, so no voice reports them.
- Score every section, then take one of three exits: no weak section goes straight to G; two to five go to DS; **more than five, or one critical section failing most of its checklist, returns to F.** A plan too thin to deepen is too thin to review — do not spend the one review round confirming what the author already knows.
- Strengthening dispatches read-only subagents per selected section, and may cut as well as add. Its output is **not** a finding: it never enters ADJ or `## Review Adjudication`, because nothing here came from a reviewer.
- It runs on this edge and nowhere else. G is the only review round, so deepening after it would ship unreviewed bytes.

### G. Run independent reviews

- Dispatch three reviews in fresh, isolated contexts. Voice A carries the [source-fidelity protocol](references/source-fidelity-review.md); voice B carries the [execution-readiness protocol](references/execution-readiness-review.md); voice C carries the [design-conformance protocol](references/design-conformance-review.md). Those three files own the review criteria and stay provider-agnostic.
- A and B must land on different model families — they argue about the same plan, so a shared family collapses them into one opinion. C asks a question neither of them asks, against a source neither of them compares to, so its independence comes from a fresh isolated context rather than a different family; it may share a family with A or B.
- The dispatch mechanism is one native read-only subagent per voice, each carrying exactly one protocol path and nothing else, over the same frozen artifact set: every decision log, spec, matrix, the working coverage map, and the plan. No reviewer may edit the repository. A strict reviewer verdict is input to ADJ, not the gate: a findings list that is not empty routes to adjudication, never straight to a revision.
- Source-fidelity reverse-checks every source obligation and U seed, E ownership, scope, decisions, rationale, and intended behavior in both directions.
- Execution-readiness independently checks dependency closure, interfaces, real files/symbols, unit ownership, U coverage, E advancement, cleanup, placeholders, and whether a fresh `wayne-work` agent could execute each unit without product redesign or inventing behavior.
- Design-conformance independently checks that the plan builds the approved architecture: component realization, state ownership, interface signatures, flow order, carried technology constraints, and whether every deviation is declared. A plan can satisfy every obligation and still build a different system, and neither other voice sees that — one reads clauses, the other judges the plan as written. It applies when the origin has a living spec or a `wayne-auto-design-task` `design.md` to compare against; a converged direct request with neither records `Design conformance: none — <reason>` in the plan and dispatches two voices.
- Every review compares the starting HEAD/status, the agent's write history, and the current diff before checkpoint handoff. Any mutation of the repository fails the scope review. The plan lives under `<state>/plans/` and is not a git artifact. Git evidence is sufficient; do not scan unrelated files.
- No reviewer may substitute headings, section order, table shape, keywords, substring checks, regex, a script, or template agreement for contextual reading. Provider/tool termination before a report is invalid and must be rerun.
- Every **applicable** voice must actually execute, and A and B must not collapse onto one model family. A missing mechanism, a failed or empty voice, or that collapse returns `REVIEW_UNAVAILABLE`; never claim a review that did not run, simulate a voice locally, or drop an applicable voice. A declared not-applicable voice is not a downgrade: it is written into the plan with its reason, where a reader can challenge it. Silently omitting one is.
- A requested model is not a routed model. After the run, read the actual model of each reviewer execution from the host's run metadata. If a voice fell back to the session default, or A and B resolved to one family, the run is void: return `REVIEW_UNAVAILABLE` rather than reporting its gate.

### ADJ. Adjudicate findings

- Read [the adjudication contract](../_shared/finding-adjudication.md) completely; it owns the dispositions, the challenge route, and the gate. A reviewer judges the plan's bytes and has no standing over the decisions behind them, so classifying findings against the decision log is this node's job and no reviewer's. Any non-empty findings set arrives here whatever verdict the voices returned; only two valid executions reporting zero findings skip this node.
- Classify every finding before any plan byte changes. `CARRIER_LOSS` and `REAL_DEFECT` go to H; an undecided product question goes to C; absent E ownership goes to D; a finding contradicting a decision still in force goes to N.
- Record each finding's disposition, its owning `D<number>`, the evidence, the action, and the user outcome in the plan's review record. Create no separate artifact.
- Proceed to J once every finding is resolved by a revision or non-blocking. A finding the user already rejected never re-blocks.

### N. Ask about the challenged decision

- Ask the user one question carrying the `D<number>` and what it decided, the finding verbatim, and what evidence or risk the reviewer has that was not on the table when the decision was made. Never edit the plan to make the finding go away.
- If the decision stands, record the rejection and return to ADJ with that finding permanently non-blocking.
- If the user reopens it, stop. Reversal is a new decision record naming the old one in `supersedes`, and this skill may not write the decision log: return `PLAN_CONFLICT` naming the decision and route the reversal upstream.

### H. Revise from findings

- Only findings ADJ classified `CARRIER_LOSS` or `REAL_DEFECT` reach this node.
- Fix the smallest owning surface: upstream gap, plan content, template guidance, or coverage-map transcription. Never change an upstream source inside this procedure.
- Preserve the intended owner/member and semantic obligation; do not weaken a requirement or rename a surface merely to make text look consistent.
- **One valid round, no re-review.** A round is one dispatch of every applicable voice, and it counts only if it was valid: every applicable voice actually executed, on its own routed model, and returned a report. Anything that returns `REVIEW_UNAVAILABLE` — a missing mechanism, a failed or empty voice, a voice that fell back to the session default, or A and B resolving to one model family — is not a round: rerun it and count nothing.
- After the one valid round, apply every H revision, then the main agent checks each revision against the finding it answers: the finding is closed, and no unit, U row, E row, or trace outside that finding changed. Record that check in the finding's adjudication row and go to J. Do not dispatch the voices again.
- If a finding exposes an unresolved product decision or absent E ownership, follow C or D instead of inventing a default. Ask the user only when repository evidence cannot close a required choice.

### J. Approve and present the plan

- Approve without waiting for the user: once the one valid round is adjudicated and its revisions are applied, set plan status from `active` to `approved` and confirm the repository still has no planning-time mutation. The user's checkpoints in this stage are only N (a challenged decision) and a required choice that H could not close; nothing else pauses for approval.
- Unless the caller supplied an exact response contract, summarize the approved plan and evidence concisely in Chinese while the plan file remains English. Report its absolute path; discard temporary working notes after the review record no longer needs them.

### L. Checkpoint handoff and launch

- Unless the caller explicitly requested return-only or no-checkpoint evaluation, invoke `wayne-checkpoint` in handoff mode with the plan and Test Matrix, `next_agent: wayne-work`, and `trigger: launch`. Checkpoint writes the packet and opens `wayne-work` in a fresh `omp --goal` session (tern → herdr → tmux); it never runs `wayne-work` in this session.
- Carry the exact authoritative run-scoped test-matrix path. The E block inside the plan is a read-only `⬜` snapshot; no downstream stage may use it as E Status SoT.
- Report the packet path and the launched session (backend, name, target), then stop. If checkpoint reports that no terminal backend was available, report that blocker with the packet path; the user starts the stage from the packet.
- Return-only ends after presentation and must not write a packet or launch anything.
