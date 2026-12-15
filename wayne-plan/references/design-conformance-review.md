# Design-conformance review protocol

Use this protocol for the independent design review of a drafted plan. The [source-fidelity protocol](source-fidelity-review.md) owns whether every upstream obligation reached the plan. The [execution-readiness protocol](execution-readiness-review.md) owns whether a fresh agent can execute the plan. This review asks one question: does the plan build this design?

A plan can satisfy every requirement and every decision and still build a different system. Examples: state under a different owner, a seam in a different place, or a flow that skips a component of the spec diagram. The obligations survive, and the architecture does not. The other two voices cannot see that drift: one voice checks clauses, and the other voice judges the plan as written.

Read the living spec, the decision log, and the plan. If the origin of the plan is a `wayne-auto-design-task` `design.md`, read that file as the spec. The design is the diagrams, the interface blocks, the ownership statements, and the technology constraints of the spec. The plan is a claim about how the design will be built. Compare the two.

## When this voice does not apply

This review needs a design to compare the plan against. If the origin is a converged direct request with no living spec and no auto-design `design.md`, this voice does not run. Do not make the prose of the request into a substitute design and check the plan against it. That check only confirms that the plan agrees with itself.

The voice is then declared as not applicable. It is not silently omitted, and the review is not downgraded. The plan records `Design conformance: none — <reason>`, so a reader can challenge whether the origin really had no design surface. An applicable voice that is missing or that failed is a different case: it returns `REVIEW_UNAVAILABLE`.

## Component and ownership

- Every unit names the spec component, interface, or ownership surface that it realizes, or says that it is cleanup with none. A unit that names a surface that the spec does not have is unapproved design.
- If the spec assigns state to one owner, that owner writes the state in the plan. A second writer, a cache that the plan invents, or a value resolved from another place is SSoT drift. It is a BLOCKER.
- A component that the spec names and no unit realizes is unbuilt design. A component that the plan adds and the spec does not name is unapproved design. Both are findings. The second is worse, because it looks like progress.

## Interfaces and flow

- Signatures, parameters, return shapes, and errors match the interface blocks of the spec. A surface that is widened, narrowed, renamed, or re-owned is a finding, although every requirement still passes through it.
- Trace each `sequenceDiagram` of the spec through the units of the plan. Name each step that the plan drops, reorders, or routes through a different component.
- The plan carries the `## Technology and frameworks` constraints and does not decide them again. Those constraints are version floors, platform limits, licences, and costs. A plan that selects a different library made a product decision that it does not own.

## Declared deviation

A plan may deviate if it declares the deviation and the reason against the named spec surface. Judge the declaration:

- A HOW-level reason is acceptable. An example is a repository constraint that the design did not know. Report it as informational, so the user still sees it.
- A WHAT-level reason is an unapproved design change. It needs a decision, not a sentence in a plan.
- An undeclared deviation is a BLOCKER, whatever its merit.

## When the sources disagree

The `## Decisions` of the spec and its architecture surfaces are in force together. If they contradict each other, that is a finding against the upstream sources. It does not permit the plan to select one side. Report the contradiction and name both sides.

Do not judge whether the design is good. That question was settled upstream. The product voice owns it at design time, and to reopen it here is a failure. If you are convinced that the design itself is wrong, that conviction challenges a decision. Report it as a challenge to a decision, and adjudication routes it to the user.

## Non-oracles

These items are not conformance: matching vocabulary, a unit with the name of a component, and a plan that reads plausibly. Two different designs can describe the same feature with the same nouns. Compare what owns what and what calls what.

## Reporting

Every finding cites the spec surface and the plan surface that it compares, and quotes both. An ownership violation, an undeclared deviation, or an unrealized component is a BLOCKER. A declared HOW-level deviation is informational. Return the JSON object that the harness provides, with no prose around it and no compliments.
