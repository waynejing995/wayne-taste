# Deepening

`SKILL.md` node DP loads this file on the `F -> G` edge. Deepening is for the standard path only. A lite plan never deepens.

A review asks what is wrong. It is adversarial and it reports findings, so a plan that breaks no rule passes. Deepening asks what is thin. Examples of thin text are:

- a decision with no rationale
- a unit whose Approach restates its Goal
- a test scenario that says "validates correctly"
- a pattern that Context cites and no unit follows

None of these is a finding. Each one costs a `wayne-work` agent real time.

Deepening runs before the voices on purpose. The one review round is then the quality gate on what deepening changed. If deepening ran after G, the plan would ship bytes that no voice read.

## 1. Score

Score each section of the plan:

- Start with the trigger count: the number of checklist items in section 2 that the section hits.
- Add 1 if the topic is high-risk and the section is materially part of that risk.
- Add 1 if the section is one of the five sections that have a checklist.

A section is a candidate at 2 points. If the domain is high-risk and the section is materially important, the section is a candidate at 1 point.

The number of candidates selects one of three outcomes:

| Candidates | Outcome |
| --- | --- |
| 0 | The plan is already strong. Go to G. Deepening spends nothing. |
| 1 to 5 | Deepen those sections. |
| more than 5, or one critical section that hits most of its checklist | The plan is not deepenable. Return to F and redraft. |

The third outcome is the important one. A plan in which every section is thin was not finished at F. Deepening and review are both the wrong tool for it. If you strengthen five sections, the other sections stay thin. If you spend the one review round on it, the findings list says what the author already knows. Say which sections failed and what each one lacks, then redraft. A plan too thin to deepen is too thin to review.

If the plan already carries `deepened:` and two scores are close, prefer the section that is not yet strengthened.

## 2. Checklists

Five sections have checklists. The other template sections are structural (`Sources & References`, `File Structure`, `Scope Boundaries`) or thin by design. Strengthen one of those only if it is materially load-bearing for the risk of this plan.

**Key Technical Decisions**

- a decision states its conclusion with no rationale
- the rationale does not name the tradeoff or the rejected alternative
- the decision does not connect back to a requirement, scope boundary, or upstream decision
- an obvious design fork exists and the plan never says why one side won
- a decision restates a rule an `R<number>` already owns instead of citing it

**Implementation Units**

- dependency order is unclear or likely wrong
- a file path or test path that should be explicit is missing
- a unit is too large, too vague, or split into micro-steps
- Approach is thin, or names no existing pattern to follow
- test scenarios are vague, disproportionate to the unit, or skip a category the unit warrants. Skipped categories are: no error path for a unit with failure modes, and no integration scenario for a unit crossing layers.
- a behavior-bearing unit has no U row
- Verification names no observable result, only a command

**System-Wide Impact**

- an affected interface, callback, entry point, or parity surface is missing
- failure propagation across the boundary is unexplored
- state lifecycle, caching, or data-integrity risk is absent where the change touches persistence
- the change is exposed through more than one interface and only one is planned

**Risks & Dependencies**

- a risk is listed with no mitigation or owner
- rollout, migration, or rollback treatment is missing where the change warrants it
- an external dependency assumption is unstated
- security, privacy, performance, or data risk is absent where it obviously applies

**Open Questions**

- a product blocker is hiding as an assumption
- a plan-owned question is deferred to implementation
- a resolved question has no basis in repository evidence or an upstream decision
- a deferred item is too vague to act on later

**Cross-check, always.** Use the `Context` and the `Sources & References` of the plan as evidence. Look for a pattern, a lesson, or a risk that those sections cite and that reaches no decision, unit, or verification. Each such item is a confidence gap in the section that had to use it.

## 3. Report, then dispatch

State the selection before you spend anything:

```
Strengthening <sections> — <one reason each, naming the triggers that fired>
```

Then dispatch read-only subagents in parallel: 1 to 3 for each selected section, and 8 at most in total. No persona files exist. Seed a generic subagent with the checklist of the section, and give it these items:

- a short summary of the plan
- the exact current text of the section
- which triggers fired and why the section was selected
- one specific question to answer

Rules for each subagent:

- It returns findings that change planning quality: stronger rationale, sequencing, verification, risk treatment, or a repository reference.
- It writes no implementation code and no shell commands, and it makes no edits of any kind.
- It prefers evidence from the repository and from `WAYNE_KB_DIR`. It uses an external source only if the repository cannot close the gap.

If two subagents conflict, evidence from the repository beats generic advice, and official documentation beats a secondary summary. If a real tradeoff remains, record it in the plan. Do not resolve it silently.

Keep the returns inline. If the selection is so large that inline returns crowd the context, each subagent writes one compact file and returns a one-line summary. The files go into a fresh `mktemp -d` directory, outside the repository and never under `<state>`. The scope proof then still holds.

## 4. Strengthen

Change only the selected sections, and only what a subagent finding supports.

**Tighten as well as grow.** A cut can strengthen a section. Collapse a sentence that carries two ideas. Remove hedges. Delete superseded text completely: do not leave it struck through, and do not add a layer of resolutions above it. A shorter section with no contradiction is a stronger section.

**Strengthen at the owning entry.** If an `R<number>` or a decision owns a rule, add the evidence and the precision at that entry. A sibling section that needs the rule cites the owning ID. If a strengthened section contains a restatement with no link to its owner, you may delete the restatement. That deletion is a valid way to tighten. Synthesis folds findings back section by section, and duplicate restatements enter there.

Allowed:

- tighter prose
- stronger decision rationale
- reordered or split units, when the sequencing is weak
- missing pattern references, paths, or observable verification results
- expanded impact, risk, or rollout treatment
- an open question reclassified between resolved and deferred
- `deepened: YYYY-MM-DD` in the frontmatter

Not allowed:

- implementation code
- git or test command recipes
- a generic "research insights" subsection
- a rewrite of the plan from the start
- an invented requirement, scope change, or success criterion that the plan does not surface

If you find a product-level ambiguity here, record it under `Open Questions` and route it upstream. Never decide it here.

**IDs never move.** When you reorder, split, or delete units, follow [the plan contract](plan-contract.md) section 3.7.

## 5. Check the output before G

The voices are the quality gate on this work. Two failures are invisible to them, because no voice compares the plan with its previous revision. The main agent checks those two itself against the bytes from before deepening:

1. **Every `I<number>` and every `U<number>` keeps its number.** The voices pass a renumbered plan. Source-fidelity still sees each obligation carried. Execution-readiness still sees a plan that is consistent with itself.
2. **`## Review Adjudication` and every decision trace line only grew.** A finding recorded `stands` is permanently non-blocking because that row exists. If you delete the row, the plan looks cleaner and the finding blocks again.

If either check fails, roll the strengthening back. The failure is not a finding and does not enter adjudication. Deepening produces no findings, and nothing that it wrote may reach `## Review Adjudication`.
