---
name: wayne-plan
description: Create a durable implementation plan from an approved decision log, spec, test matrix, or converged request. Use for “plan this,” “create a plan,” “implementation plan,” “how do we build this,” and equivalent Chinese requests; do not use for brainstorming, test-matrix design, implementation, execution, commits, or shipping.
---

# Wayne Plan

Produce an English implementation plan that a fresh `wayne-work` agent can execute without reopening product design.

## Boundary

- **Owners.** `wayne-test-design` owns E rows. This skill owns U rows and the plan. `wayne-work` owns `☐` transitions. `wayne-verify` owns `⬜` transitions. `wayne-checkpoint` owns handoff packaging.
- **The main session writes the plan.** The main session writes and revises the plan file at every node. Subagents in this skill only read and report. They are the research lanes, the deepening agents, and the review voices. Do not dispatch a subagent to draft, revise, or strengthen the plan. The plan is where the reading of the sources becomes design. A worker that did not read the sources writes units that state intent and leave the design to `wayne-work`.
- **Planning writes one file.** Before the checkpoint handoff, planning changes only the new plan file under `<state>/plans/`. The repository must not change. `wayne-checkpoint` owns its own artifacts under `<state>/checkpoints/`. If a source artifact or an unrelated file needs an edit, stop. Ask the user to fix the source or to expand the scope.
- **Upstream files are read-only.** An approved decision log is read-only. Do not restore the retired `plan-complete` writeback, and do not add a plan link to the decision log. The plan and the checkpoint carry that relationship, so no second state writer exists. `wayne-context-init` is a separate stage that runs before planning. It owns the task context file and its checks. Planning reads that file and never writes it.
- **Product choices go upstream.** If product behavior or compatibility policy is unresolved, stop. Do not choose it silently. Do not brainstorm, design the test matrix, implement code, run the feature, commit, or ship.
- **Read for meaning.** Headings, section order, table shape, ID prefixes, keywords, substring checks, regex, scripts, and agreement with the template can help you find text. They never prove what a source means or that a plan is complete.
- **No `gstack`.** Never invoke or depend on `gstack` or a `gstack`-named skill. Review criteria and reviewer templates stay provider-agnostic and independent of the authoring context. Only the dispatch mechanism may be host-specific.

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
    DP -->|"1-5 weak"| DS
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

Do these steps on both paths, before you read anything else:

1. Read `../_shared/pipeline-id-contract.md` completely.
2. Resolve `<state>` with `STATE=$(bash <skill-dir>/../_shared/scripts/wayne-state-dir.sh)`. If the resolver fails, report the failure and stop. Never fall back to a repo-local `.wayne/` or to `/tmp`. The plan goes in `$STATE/plans/`.
3. If `$STATE/runs/<topic>/context.md` does not exist, run `wayne-context-init` for this topic as its own stage. Wait for it to return.
4. Read `$STATE/runs/<topic>/context.md` and `$STATE/context.md`. Do not edit them.
5. If the repository has a `GLOSSARY.md`, read it and use its terms in the plan. The units, the names, and the spec then share one vocabulary.

Then answer one question before you read anything expensive: does this run carry a decision log?

- **Yes.** A design run handed off. Continue at A. The `R<number>` requirements, the decisions, and the U-SEED rows must be traced forward. The standard path exists to carry them.
- **No.** The input is a converged direct request. Load [lite planning](references/lite-planning.md) and follow it. It replaces A, B, E, and F, and it rejoins at C. Do not read the standard template or build a working coverage map. No upstream obligations exist to map.

The answer is a fact about the inputs of the run. It is not a judgment about size, so nobody can argue it. A living spec with no decision log is still the lite path: read the spec as context, cite it, and amend nothing.

On both paths, if the WHAT is not settled, neither path applies. Stop and route to `wayne-mind-explode`.

The task context file also governs verification ([context model](../_shared/context-model.md)):

- The verification command of every unit comes from the `## Run` section of the task context file.
- If the plan needs a command that is not in that section, put the command in the unit as a planned output. Do not add it to the file.
- If the proof of a unit needs an `## Unknown` line closed, that unit depends on the unit that closes the line.

### A. Discover sources

- Select the inputs in this priority order: decision log, spec, converged direct request. When a decision log is present, it is the source of truth for WHAT. HOW detail belongs to the plan.
- A small, unambiguous direct request is a complete input. It does not need Mind Explode, a decision log, or a spec. Route upstream only if a missing WHAT choice changes scope, behavior, risk, or compatibility.
- Keep the upstream bytes unchanged. Map a legacy numeric decision row to `D<number>` only in the working coverage map.
- Classify each clause as a requirement, a decision, or a review finding. Use the meaning of the clause and the owner of its artifact.
- Follow the references to the original test matrix. Read its complete E contract and its provisional U-SEED information, in any heading or table layout.
- Read the relevant repository files and tests, every active plan that touches the work, and the applicable project lessons and Wayne lessons.
- Read the trigger of each candidate lesson. Decide from its meaning whether the lesson applies.
- For each lesson that applies, put its title or path, its trigger, its prevention, and a concrete mitigation into `Applicable Lessons`. Do not make a constraint from a lesson that does not apply.
- If no lesson applies, or an upstream decision dismissed the recall, record the reason.
- Read [the plan contract](references/plan-contract.md) completely before you write the plan.

### B. Bind evidence and context

- Record the starting `git rev-parse HEAD` and `git status --short`. The reviews use them to prove that the repository did not change. Do not inventory, recursively read, or hash the repository tree.
- Build a temporary working coverage map from the decision log, the spec, and the matrix. Its shape is free. It helps you trace requirements, decisions, U-SEED rows, E ownership, exact literals, and forbidden alternatives.
- Read every source completely and classify each obligation in context. A parser cannot show that the map is complete.
- Trace each requirement and each decision forward to planned units.
- Inspect the architecture, the real files and symbols, similar implementation and test patterns, and the assumptions of active plans.
- Compare the clauses that govern the same behavior. If two clauses conflict, stop and return the conflict upstream.
- Do not ask the user for information that these sources contain.

### C. Gate active conflicts

- Compare the requested change with every relevant active plan and recorded decision.
- An active conflict is a contradiction, duplicate ownership, or an unresolved product choice. Implementation uncertainty is not an active conflict.
- If an active conflict exists, create no plan. Return the `PLAN_CONFLICT` blocker from plan contract section 6, with the conflicting artifacts, the owner, and a concise Chinese explanation.

### D. Gate E ownership

- The source matrix must contain an owned E table or the approved literal `E2E: none — <reason>`. Do not invent, drop, normalize, reorder, or status-change E content.
- If the input is a converged standalone direct request with no matrix, invoke `wayne-test-design` as a nested owner. Resume here with the artifact that it returns. Do not invoke Mind Explode, and do not write the matrix yourself.
- For other inputs, or if test design cannot establish E ownership, create no plan. Return the `MISSING_E2E` blocker with the affected artifacts, the owner, and the explanation.

### E. Trace cleanup surfaces

- Identify the replaced functions, routes, jobs, configuration, and public interfaces. Trace their callers and their external consumers.
- Classify each surface as dead, legacy, or shared.
- Carry approved cleanup into units.
- If compatibility behavior has no upstream decision, return to C. Do not select a delete, preserve, or deprecate policy.

### F. Draft the canonical plan

- Start from [the plan template](templates/plan-template.md). Choose the next unused filename for the current date under `$STATE/plans/`.
- Write the prose in English. Keep implementation paths repository-relative.
- You may adapt headings or grouping if the plan becomes clearer and loses no required information.
- Match the detail to the real dependency graph and the real risk. A small standalone change may use one unit or a few compact units. Cross-cutting or high-risk work needs enough detail to close its real interfaces and failure paths.
- Never add units, prose, or review work to meet a size quota or a depth quota.
- Cut and connect the units by [the plan contract](references/plan-contract.md) section 3. That section owns the unit size, the unit fields, the dependencies, the unit graph, the interfaces, the files, and the identifiers. Another agent must be able to implement each unit from the plan and the repository.
- Carry the E contract and write the U rows by plan contract section 4. That section owns the E copy, the U rows, and the source seeds.
- If a unit adds or changes a gate, a validator, or a classifier, close the producer-to-judge boundary inside that unit. The unit generates the instructions of the author from the constant of the judge. The unit passes the literal example of the rule through the judge. The unit pins a snapshot of what the judge receives. See `../_shared/cybernetics-lens.md` §4a.

PR slicing:

- The default is one PR for each cohesive vertical feature that works end-to-end when it merges.
- Never slice a feature by a line-count quota, for example 200 to 500 lines.
- Never slice a feature by horizontal layers. Examples are backend versus frontend versus docs, a schema with no consumers, and a half-wired UI. Such slices leave intermediate merges unusable until a later PR joins them.
- Add a `## PR Stack Plan` only for a real natural boundary. The three boundaries are:
  1. a hot-deploy expand/contract safety seam, where phase 1 must run in production before phase 2
  2. a cross-repo boundary
  3. several independent vertical capabilities, where each PR delivers a complete, usable, end-to-end increment by itself: it compiles, passes tests and lint, and is hot-deploy-safe

### DP/DS. Score and strengthen before review

- This node is for the standard path only. A lite plan skips it and goes to G.
- Read [deepening](references/deepening.md). It owns the scoring, the section checklists, the three exits, and the check after strengthening.
- A review asks what is wrong, and it reports only findings. Deepening asks what is thin. Thin text breaks no rule, so no voice reports it.
- Strengthening output is not a finding. It never enters ADJ or `## Review Adjudication`, because no reviewer produced it.
- Deepening runs on this edge and nowhere else. G is the only review round, so deepening after G ships bytes that no voice read.

### G. Run independent reviews

Dispatch the applicable voices in fresh, isolated contexts. The three protocol files own the review criteria and stay provider-agnostic.

| Voice | Protocol | Question |
| --- | --- | --- |
| A | [source-fidelity](references/source-fidelity-review.md) | Did every source obligation and every U seed reach the plan with the same meaning? |
| B | [execution-readiness](references/execution-readiness-review.md) | Can a fresh `wayne-work` agent execute each unit without product redesign or invented behavior? |
| C | [design-conformance](references/design-conformance-review.md) | Does the plan build the approved design? |

Which voices apply:

- A and B always apply.
- C applies if the origin has a living spec or a `wayne-auto-design-task` `design.md`. If the origin has neither, record `Design conformance: none — <reason>` in the plan and dispatch two voices.
- A declared voice that does not apply is not a downgrade. Its reason is in the plan, where a reader can challenge it. A voice that is silently omitted is a downgrade.

How to dispatch:

- Use one native read-only subagent for each voice. Each subagent carries exactly one protocol path and nothing else.
- Every voice reads the same frozen artifact set: every decision log, the spec, the matrix, the working coverage map, and the plan.
- No reviewer may edit the repository.
- A and B must run on different model families. They argue about the same plan, so a shared family makes them one opinion.
- C may share a family with A or B. C asks a different question against a different source, so a fresh isolated context makes it independent.

What makes a round valid:

- Every applicable voice executed, on its own routed model, and returned a report.
- A requested model is not a routed model. After the run, read the actual model of each reviewer execution from the run metadata of the host.
- If the provider or the tool stops before a report, that execution is invalid. Rerun it.
- Return `REVIEW_UNAVAILABLE` immediately, and do not report the gate of the run, in each of these cases:
  - a dispatch mechanism is missing
  - a voice failed or returned nothing
  - a voice fell back to the session default
  - A and B resolved to one model family
- A run that returns `REVIEW_UNAVAILABLE` is not the one review round. It counts as nothing, and a later run is a new round.
- Never claim a review that did not run, simulate a voice locally, or drop an applicable voice.

What the round feeds:

- Every review compares the starting HEAD and status, the write history of the agent, and the current diff. A mutation of the repository fails the scope review.
- Git evidence is sufficient for the scope review. Do not scan unrelated files or repair permissions to prove scope.
- A strict reviewer verdict is input to ADJ. It is not the gate. A findings list that is not empty goes to adjudication, never directly to a revision.

### ADJ. Adjudicate findings

- Read [the adjudication contract](../_shared/finding-adjudication.md) completely. It owns the dispositions, the challenge route, and the gate.
- A reviewer judges the bytes of the plan. A reviewer has no authority over the decisions behind those bytes. This node, and no reviewer, classifies findings against the decision log.
- Every findings set that is not empty arrives here, whatever verdict the voices returned. Skip this node only if every applicable voice was valid and reported zero findings.
- Classify every finding before you change any byte of the plan.
- `CARRIER_LOSS` and `REAL_DEFECT` go to H. An undecided product question goes to C. Absent E ownership goes to D. A finding that contradicts a decision in force goes to N.
- Record these items for each finding in `## Review Adjudication`: the disposition, the owning `D<number>`, the evidence, the action, and the user outcome. Create no separate artifact.
- Go to J when each finding is resolved by a revision or is non-blocking. A finding that the user rejected never blocks again.

### N. Ask about the challenged decision

- Ask the user one question. The question carries the `D<number>` and what it decided, the finding verbatim, and the new evidence or risk. New means that it was not available when the decision was made.
- Never edit the plan to remove the finding.
- If the decision stands, record the rejection. Return to ADJ with that finding permanently non-blocking.
- If the user reopens the decision, stop. A reversal is a new decision record that names the old one in `supersedes`, and this skill may not write the decision log. Return `PLAN_CONFLICT` that names the decision, and route the reversal upstream.

### H. Revise from findings

- Only findings that ADJ classified `CARRIER_LOSS` or `REAL_DEFECT` reach this node.
- Fix the smallest surface that owns the defect: an upstream gap, plan content, template guidance, or a transcription error in the coverage map. Never change an upstream source inside this procedure.
- Keep the intended owner, the intended member, and the semantic obligation. Do not weaken a requirement or rename a surface only to make the text look consistent.
- One valid round is the only round. After it, apply every H revision. Do not dispatch the voices again.
- The main agent then checks each revision against its finding. The finding must be closed. No unit, U row, E row, or trace outside that finding may change.
- Record that check in the adjudication row of the finding, and go to J.
- If a finding exposes an unresolved product decision or absent E ownership, follow C or D. Do not invent a default. Ask the user only if repository evidence cannot close a required choice.

### J. Approve and present the plan

- Approve without waiting for the user. When the one valid round is adjudicated and its revisions are applied, set the plan status from `active` to `approved`. Confirm that the repository still has no planning-time mutation.
- The user decides only two things in this stage: a challenged decision at N, and a required choice that H could not close. Nothing else waits for approval.
- Unless the caller supplied an exact response contract, summarize the approved plan and the evidence concisely in Chinese. The plan file stays English. Report its absolute path.
- Discard the temporary working notes when the review record no longer needs them.

### L. Checkpoint handoff and launch

- If the caller requested return-only or no-checkpoint evaluation, end after the presentation. Do not write a packet or launch anything.
- Otherwise invoke `wayne-checkpoint` in handoff mode with the plan and the Test Matrix, `next_agent: wayne-work`, and `trigger: launch`.
- Checkpoint writes the packet and opens `wayne-work` in a fresh `omp --goal` session (tern → herdr → tmux). It never runs `wayne-work` in this session.
- Carry the exact path of the authoritative run-scoped test matrix. The E block inside the plan is a read-only `⬜` snapshot. No downstream stage may use it as the source of truth for E status.
- Report the packet path and the launched session (backend, name, target), then stop.
- If checkpoint reports that no terminal backend was available, report that blocker with the packet path. The user starts the stage from the packet.
