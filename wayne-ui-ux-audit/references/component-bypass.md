# Component bypass

Read at step F of `wayne-ui-ux-audit`. Audit visible controls against two independent conditions: visual alignment with the repository's design system, and complete interaction/accessibility semantics.

## Valid hidden primitives

A visually hidden native element that stays in the accessibility tree is valid itself, not a finding:

- `<input type="file" className="sr-only">` behind a styled trigger button (provides file picker, keyboard path, and accessible name).
- A native `<input type="checkbox" className="sr-only">` behind a styled label or switch.

**Exempt only the hidden native element, never its visible replacement control.** If the visible trigger or switch diverges visually from the repository's design-system primitive, or fails to reflect native focus and checked/disabled states, report the visible control.

## Findings (two independent conditions)

Report a visible control when **either** condition holds (report both if both fail):

1. **Visible visual divergence (`[seen]` + `[source]`)** — the control is hand-rolled (`div`/`span`, custom CSS, or a restyled wrapper) and its appearance diverges from an existing primitive in the repository's design system (e.g., Select, Dialog, Sheet, Tabs, Checkbox, Button), **even when keyboard and screen-reader semantics are complete**.
2. **Missing interaction or a11y semantics (`[measured]` + `[source]`)** — a custom or hand-rolled control lacks keyboard reachability, visible focus, native role, state announcement, or accessible name provided by the native or design-system primitive.

## Preferred fix

Use the design system's primitive with its existing variants and tokens. Do not add a wrapper component whose only job is to restyle the primitive. If the primitive cannot express the design, record that as a `[source]` limit of the library and name the smallest change the team would accept.

Never fix a valid hidden primitive by pulling `<input type="file" className="sr-only">` into view; fix the visible trigger or replace it with the design system's primitive.
