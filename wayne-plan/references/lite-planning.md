# Lite planning

`SKILL.md` node S loads this file when the run has no decision log. This file replaces nodes A, B, E, and F. Everything from the review gate onward is unchanged.

A run with no decision log has no design run behind it. It has no `R<number>` requirements to trace, no U-SEED rows to re-author, and no decisions to map. The standard path exists to carry those obligations forward. Without them, the standard template is thirteen empty sections, and an empty section adds noise to the findings and no rigor.

This path fits a converged direct request: a logic error, a small feature, or a contained fix. It is not a lower standard. The U rows, the E contract, the reviews, and the downstream owners are the same. The path drops only the bookkeeping for obligations that do not exist.

## What still applies

| Item | Rule |
| --- | --- |
| Node C | An active conflict still returns `PLAN_CONFLICT`. |
| Node D | E ownership is still necessary: an owned E table, or the literal `E2E: none — <reason>`. If no matrix exists, nest `wayne-test-design`. |
| Units | Read [the plan contract](plan-contract.md) section 3 before you write units. Its rules on unit size (3.1), dependencies (3.3), the unit graph (3.4), and interface definitions (3.5) apply to lite units. |
| Node G onward | The reviews, ADJ, N, the presentation, and the checkpoint handoff are unchanged. |
| Boundary | Planning writes only the new plan under `<state>/plans/`. The repository does not change. |

A living spec can exist with no decision log, for example when an old topic gets a small change. Read the spec as context and cite it. Do not trace every `R<number>` in it, and do not amend it. Because the spec exists, the design-conformance voice applies.

## Research: three fixed lanes, dispatched together

A lite plan fails when it changes a surface and finds the other callers of that surface afterwards. Research prevents that failure. This path therefore gives research more attention than any other step.

Dispatch these three lanes as parallel subagents in one batch. The set is fixed. Do not add a lane by judgment. Do not skip a lane because the change looks contained: that judgment is what the lane checks.

1. **Blast radius.** Find who calls or consumes the surface that changes. Include the direct callers and the indirect consumers, such as jobs, scripts, CLI entry points, APIs, and other repositories. Classify each one as dead, legacy, or shared. Report the exact `path::symbol` and how it consumes the surface.
2. **Existing test coverage.** Find which tests already exercise this behavior. Report whether a test asserts the wrong expectation now. Report whether a mock at the seam replaces the real chain. This lane decides where RED comes from: an existing failing test, an updated test, or a new test.
3. **Pattern to follow.** Find how the repository already does this kind of work. Name a concrete `path::symbol` to mirror.

Each lane returns findings and evidence only. No lane edits anything. The output of the lanes goes directly into the second and third sections of the plan.

Lane 1 can find a consumer whose compatibility policy is not decided: a deletion, a deprecation, or a migration. That is an unresolved product choice. Return to node C. Do not select delete, preserve, or deprecate here.

## The plan: four sections

Use the same frontmatter and filename convention as the standard template. Write four sections, and write no section that would be empty:

```markdown
## What changes

<The behavior before and after, in one short paragraph. Then the units.>

### Unit I1 — <name>
- Depends on: <`I<number>` and what this unit's verification needs from it, or `none — independent`>
- Files: <create|modify|delete `path::symbol`> — <the concrete work>
- Interface: <the definition of each interface created or changed, or `none — no interface changes`>
- Approach: <the actual control logic, not a restatement of the goal>
- Pattern: <`path::symbol` from research lane 3>
- Verification: <the exact command, and the observable result that means it passed>
- UI layout units (tables, grids, responsive headers, badges/chips, sidebars): `Verification` must verify real rendered layout/overflow in Playwright at desktop widths (e.g. `1280px` and `1440px`), not jsdom/unit assertions alone.

<With more than one unit: the unit graph table, then its levels and longest chain.>

## What this touches

<From research lane 1. Every caller and consumer found, each classified
 dead / legacy / shared, each with the approved action. A surface with no
 decided compatibility policy is a blocker, not a row.>

| Surface | Consumer | Class | Action |
|---|---|---|---|

## How it is proved

<U rows bound to units, from research lane 2 — say whether each is a new test,
 an updated existing one, or an existing one already failing.>

| ID | Unit | Test surface | Scenario | Status |
|---|---|---|---|---|
| U1 | I1 | `path::symbol` | <precondition, action, observable result> | ☐ |

<Then the E contract, carried unchanged from the matrix, or the literal line:>
E2E: none — <reason>

## Sources

- Origin: <the direct request, quoted or summarized>
- Living spec: <path, or `none`>
- Repository evidence: <`path::symbol` the research lanes returned>
```

If no living spec exists, put `Design conformance: none — <reason>` in `## Sources`.

Add a section only if a `wayne-work` agent cannot execute without its content. Never add a section to look thorough.

## Boundaries of this path

- Do not open a decision log, write to `docs/specs/`, or run a decision DAG. If the WHAT is not settled, the work is neither a lite plan nor a standard plan. It belongs to `wayne-mind-explode`. Stop this run and say so.
- Do not invent an `R<number>`. Only the `## Requirements` section of a spec creates requirements. A lite plan traces to the request itself.
- Keep the request of the user in the working context. Do not convert it into a synthetic schema.
- Do not skip node D. A small change with a user-visible effect still needs its E row. A change with no user-visible effect still needs to say so.
