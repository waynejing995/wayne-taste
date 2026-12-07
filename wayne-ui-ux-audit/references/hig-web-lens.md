# Web HIG lens

Read at step G of `wayne-ui-ux-audit`. It sorts every rule into one of three classes. Cite a rule only under its own class, so a heuristic is never presented as an Apple HIG mandate or a contract as a preference.

1. **Official Apple HIG** — distilled from `dickwu/apple-design-skill` and linked to `https://developer.apple.com/design/human-interface-guidelines/<slug>`. Read the linked page before citing it (`[HIG: <Page> › <Heading>](<url>)`).
2. **Non-overridable project and WCAG contracts** — authorization, data integrity, 409 concurrency, distinct states, WCAG 2.2 AA floors, and the Wayne UI rules. A finding against one is a defect.
3. **Overridable web-console heuristics** — navigation depth, column budget, table presentation, truncation, button wording. Override one only when the design system or the surface requires it, and say so in the report.

## Excluded from Apple HIG

Do not apply Apple native-only conventions: Liquid Glass and translucent materials, iOS/iPadOS/macOS window chrome, the menu bar, Dock, Control Center, widgets, Live Activities, Siri, Apple Pay, iPhone Duo, Sign in with Apple, and SwiftUI/AppKit/UIKit/Flutter/Tauri/Electron specifics.

## Apple HIG principles (adapted to web)

Source: [HIG: Design principles](https://developer.apple.com/design/human-interface-guidelines/design-principles). Ask each question across the journey, not on one static screen.

| Principle | Question for the web console |
| --- | --- |
| Purpose | Does the first view say what the surface is for and support meaningful work directly? |
| Agency | Can the user explore, cancel, skip, and recover from mistakes without starting over? |
| Responsibility | Are the effects of a destructive action, data scope, and permissions transparent before committing? |
| Familiarity | Do controls match platform conventions and behave consistently across the product? |
| Flexibility | Does the view adapt across viewport sizes, zoom levels, keyboard-only use, and diverse inputs? |
| Simplicity | Has every element earned its place, with clear hierarchy instead of noise? |
| Craft | Are alignment, spacing, truncation, placeholders, and copy finished? |
| Delight | Does the view feel human without mistaking decoration for delight? |

## Official Apple HIG pattern rules (read URL before citing)

### Modality and reversibility

- **Use alerts/confirmations sparingly; never for common, undoable actions** — even when destructive, a common undoable action acts at once and relies on undo rather than a confirmation dialog; reserve confirmation for uncommon, irreversible, or high-cost actions, with Cancel available and clear verb labels instead of `"OK"` ([HIG: Alerts](https://developer.apple.com/design/human-interface-guidelines/alerts), [HIG: Undo and redo](https://developer.apple.com/design/human-interface-guidelines/undo-and-redo)).
- **Avoid informational-only or launch-time alerts** — communicate status inline in the relevant context ([HIG: Alerts](https://developer.apple.com/design/human-interface-guidelines/alerts), [HIG: Feedback](https://developer.apple.com/design/human-interface-guidelines/feedback)).
- **Keep modal tasks short and show one modal at a time** — preserve parent context with a side sheet/panel when inspecting alongside the parent view, reserve dialogs for focused tasks, provide an explicit close/Cancel beside Done, and avoid stacked modals or multi-screen hierarchies inside a modal ([HIG: Modality](https://developer.apple.com/design/human-interface-guidelines/modality), [HIG: Sheets](https://developer.apple.com/design/human-interface-guidelines/sheets)).

### Feedback and loading

- **Integrate feedback near the item it describes** — confirm significant completed actions, show why a command cannot run, and make feedback accessible across more than one channel ([HIG: Feedback](https://developer.apple.com/design/human-interface-guidelines/feedback)).
- **Show something immediately while loading and let people keep working** — display layout placeholders rather than a blank screen, and show determinate progress when duration/count is known ([HIG: Loading](https://developer.apple.com/design/human-interface-guidelines/loading)).

### Dark mode and contrast

- **Adapt colors across light and dark appearances without an app-level override** — use semantic dynamic colors, verify legibility in both modes, and maintain at least a 4.5:1 text contrast ratio ([HIG: Dark mode](https://developer.apple.com/design/human-interface-guidelines/dark-mode), [HIG: Color](https://developer.apple.com/design/human-interface-guidelines/color)).

### Accessibility and writing

- **Support keyboard navigation, clear labels, and non-color/non-motion meaning** — ensure interactive controls are labeled, reachable by keyboard, and never rely on color or motion alone ([HIG: Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility), [HIG: Typography](https://developer.apple.com/design/human-interface-guidelines/typography)).
- **Write action-oriented labels, helpful errors, and clear empty-state next steps** — match button labels to results, explain how to fix errors near the problem without blame, give next steps on blank screens, and apply one capitalization style consistently ([HIG: Writing](https://developer.apple.com/design/human-interface-guidelines/writing)).

## Non-overridable project and WCAG contracts

These are not heuristics. A finding against them is a defect even when the product team prefers otherwise. Override one only through a recorded decision that names the contract and its owner.

- **Authorization and data integrity stay gated.** A permission-denied state shows no operable primary action. A destructive or irreversible action keeps its confirmation, as the modality rule above requires.
- **Concurrency is never silent.** On a stale write or HTTP 409 conflict, the UI shows the newer state and lets the user reload or reapply. It never overwrites without the user's choice, and it keeps the user's draft.
- **Distinct states stay distinct.** `empty`, `filtered-empty`, `permission-denied`, and `error/retry` each need their own state, not one shared view. Copy wording is overridable; the distinction is not.
- **WCAG 2.2 AA floors.** Text at 4.5:1 (large text and input borders, focus rings, and status icons at 3:1), measured from computed colors in both themes. Visible focus on every interactive element. Keyboard reachability with no trap. Accessible names on icon-only controls. Targets of at least 24 by 24 CSS px. Async results announced through a live region.
- **Wayne's global UI rule.** No second label or description beside a control when the layout already explains it.
- **No internal terms in UI copy.** Code names, enum values, prompt text, and implementation jargon stay out of user-facing text.

## Overridable web-console heuristics

These are defaults for a B2B operations console. Override one when the product's design system or the surface requires a different trade-off, and say so in the report. Never cite them as Apple HIG.

- **Navigation depth.** Keep top-level sections reachable within two levels from the root. Detail views name their parent.
- **Column budget.** Fit primary columns at 1280 px and 1440 px without horizontal scroll. Move secondary columns into a detail view before hiding them.
- **Table presentation.** Primary identifier in the first column. Monospace type for SHAs, IDs, and paths. Sticky headers on long tables. Numeric columns right-aligned with tabular figures. Sortable headers show their current sort.
- **Truncation rule.** Declare a truncation rule per column. A truncated identifier needs a tooltip, detail view, or copy button for the full value.
- **Filter persistence.** Keep filter, sort, and page in the URL across detail round-trips and refreshes.
- **Button wording.** Name the concrete action (`"Retry sync"`, `"Archive run"`). Avoid a generic `"Submit"` label, and avoid `"OK"` unless the message is purely informational.
- **Error and empty copy.** Say what happened and what to do next, without blame.
