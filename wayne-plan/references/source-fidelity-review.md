# Source-fidelity review protocol

Use this protocol for the independent semantic review of a drafted plan. The plan contract owns the required information. This review reads in context and judges two things: fidelity to the sources, and the transfer to the downstream stages.

## Source-to-plan review

1. Read every upstream artifact completely.
2. Build an independent obligation list before you rely on the working coverage map of the author.
3. Reconcile the source, the map, and the plan in both directions.
4. For each source clause, record its class: product requirement, decision, review finding, rationale, example, or non-normative context. Record the surrounding evidence that decides the class.

A missing obligation or a wrong class fails the review.

Headings, table shape, ID prefixes, keywords, substring search, and regex can help you find text. They do not show that the plan is complete or that two texts mean the same. Contextual reading owns the classification. A source can state a requirement under an unexpected heading. A review finding that looks like `R1` is still a finding.

## Seed-by-seed review

Read the original matrix, the approved decision log or spec, the repository, the working coverage map, and the unmodified plan. For every source seed, do these steps independently:

1. Read the complete source row in context. State its accepted behavior, rejected behavior, boundary classes, order or state timing, quantities, modality or negation, and every other qualifier that affects observable behavior.
2. Find its one disposition in the plan: the mapped U scenario or the `Dropped Seeds` reason. Compare the behavior sets and the qualifiers, not the shared words. The plan may move the behavior to a real unit surface or paraphrase it only if the obligations stay equivalent.
3. For a drop, require evidence from an approved source and from the repository that no U scenario is necessary. Identify where the behavior is still carried, or why it no longer applies. Convenience, duplication, or low priority alone does not justify the loss of an obligation.
4. Emit one report item with the seed ID, the source row, the disposition, the preserved semantic obligations, the evidence, and `PASS` or `FAIL`. Explain every failure as a specific narrowing, widening, normalization, omission, or qualifier change.

One seed failure fails the source-fidelity review. Report it as a finding. The main agent adjudicates the finding and revises the plan after the single round. Do not infer semantic equivalence from seed identity, similar vocabulary, agreement with the template, or Markdown shape.

## Behavioral review fixtures

Use these paired fixtures to evaluate the behavior of a reviewer. They are not lexical rules. An equivalent paraphrase passes. A change to a behavior set or to a qualifier fails.

| Exact source seed | Candidate disposition | Expected judgment |
| --- | --- | --- |
| Reject blank request fields before state mutation. | An empty or whitespace-only field → validate before calling the store → reject it and leave records/indexes unchanged. | PASS: preserves the rejected boundary class and mutation timing on a real surface. |
| Reject blank request fields before state mutation. | Each field equal to the empty string → call submit → reject it with an unchanged store. | FAIL: narrows “blank” to empty strings and omits whitespace-only values. |
| Accept at least one approver. | One or more approvers → submit approval → accept it. | PASS: preserves the lower bound. |
| Accept at least one approver. | Exactly one approver → submit approval → accept it. | FAIL: narrows “at least” to “exactly.” |
| Reject negative quantities. | A quantity below zero → validate it → reject it. | PASS: preserves the boundary. |
| Reject negative quantities. | A quantity at or below zero → validate it → reject it. | FAIL: widens the rejected set to zero. |
| Record the audit event before publishing. | A valid change → append its audit event, then publish → observers never see publication first. | PASS: preserves ordering. |
| Record the audit event before publishing. | A valid change → publish, then append its audit event → both eventually occur. | FAIL: changes before to after even though both actions remain. |
| Never persist raw tokens. | Any success or failure path → store derived metadata only → no raw token is written. | PASS: preserves universal negation. |
| Never persist raw tokens. | A normal request → usually redact the token before storage → most rows omit it. | FAIL: weakens never to usually. |
| Reject calls to the retired v1 endpoint. | Drop: approved decision D4 removes the endpoint and repository tracing confirms no v1 callable remains. D4’s deletion unit and absence verification carry the obligation. | PASS only when the cited sources and plan prove the endpoint is unreachable and the behavior was not silently omitted. |
| Reject calls to the retired v1 endpoint. | Drop: duplicate or low priority. | FAIL: the reason does not preserve or retire the required behavior. |
