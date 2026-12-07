# Interaction semantics

Read when the surface is `Application` or `Operations`. This file owns the component-by-semantics rules, the required screen-state matrix, the interactive-switcher rule, and the enforcement ladder. Visual style, tokens, and mock presentation remain in the other references of this skill.

## Component-by-semantics selection

Map the user's action to an existing primitive in the repository. Name the primitive visible in the code, such as `AlertDialog`, `Dialog`, `Sheet`, `Toast`, or the library's equivalent. Do not invent a new wrapper whose only job is to restyle it.

| User action | Primitive | Why |
| --- | --- | --- |
| Irreversible or high-cost change (delete, revoke, force-stop, bulk destruction) | `AlertDialog` with Cancel as the default, the destructive verb on the confirm button, and the object named in the copy | The user must know the cost before committing |
| Reversible change (archive, retry, pause, toggle, rename with an undo) | Immediate action, then an Undo control or a path to reopen the object | A confirmation for an undoable action trains the user to ignore every dialog |
| Inspect one row while the list stays in view | `Sheet` or a side panel | The list is the user's context |
| Isolated, short, reversible task (one field, one choice) | `Dialog` | The parent is paused for a bounded action |
| Isolated, long, or multi-step task | A dedicated route with a dirty-state guard | Stacked dialogs lose the user's place |
| Feedback for a completed action | Inline status on the control, or a `Toast` with Undo for a reversible change | An informational `AlertDialog` is a finding |
| First-load wait | A placeholder of the final layout | A blank page looks like a failure |
| Background refresh | Keep the current data, selection, and open panel; show a quiet indicator | A full-page overlay on a poll is a finding |
| Empty list | Copy that names the first action | An empty table with no next step is a finding |
| Filtered-empty list | Copy that names the filter, and a control that clears it | Using the empty copy here hides the data |
| Permission-denied | Copy that names the missing permission, and no disabled primary action that looks operable | A 403 rendered as an empty table is a finding |
| Stale write or HTTP 409 | Show the newer state and let the user reload or reapply | Silent overwrite is a finding |

**Reversibility.** If the action can be undone or the object can be restored, do not ask for confirmation. If it cannot, do not skip it.

**Modality.** One overlay at a time, with an obvious close and Escape. A modal that can lose unsaved user-generated content asks before it closes.

**Feedback placement.** Pending, success, and error sit on the control that was pressed, or on the row it belongs to. A global banner is for a condition that applies to the whole view, such as a lost connection.

**Dark-mode contrast floor.** Text 4.5:1, large text 3:1, and 3:1 for input borders, focus rings, and status icons, in both themes, from computed colors. Status that uses color also uses text or an icon. Semantic tokens switch with the theme.

**Real-data overflow.** Truncate a long identifier only when the user can still read the full value (tooltip, detail, or copy). Wrap a long title. Keep the primary columns inside 1280 px without a horizontal scrollbar. Use a stated column budget, and move extra columns into the detail view before they are hidden.

## Required screen-state matrix

Every non-trivial `Application` / `Operations` view ships these states in the same change as the happy path. A view with no data, no permissions, and no mutation may drop the rows that cannot occur, and must say so.

| State | What the user sees | Required recovery |
| --- | --- | --- |
| `initial loading` | A placeholder of the final layout, not a blank page | n/a, or a cancel if the load is long |
| `background refresh` | Current data, selection, and open panel stay; a quiet indicator | n/a |
| `empty` | Copy that names the first action | The first-action control |
| `filtered-empty` | Copy that names the filter | Clear-filter control |
| `permission-denied` | Copy that names the missing permission | No operable primary action |
| `mutation success` | The changed object in its new state, or Undo | Undo or a path to reopen |
| `error/retry` | What failed, what to do, the user's input kept | Retry in place |
| `conflict/409` | The newer state, and a choice to reload or reapply | Reloading does not lose the user's draft |

Put this table in `DESIGN.md` for a multi-screen change, and in a short comment at the top of a single-view change. A review that cannot find the table treats the missing states as findings.

## Interactive switcher prototype

For a change that is either a new `Application` / `Operations` view, a change of more than one step, or a change whose feel cannot be judged from a static image, do not stop at the static mocks of node C. After the user picks a direction, and before the production build, produce 2-3 clickable throwaway HTML variants of the chosen direction. Put them behind one switcher so the user can flip between them on the same data.

Each variant uses the same fixture as `wayne-ui-ux-audit` would: a long identifier, a long title, an empty and a filtered-empty, and at least one error. Each variant implements the states in the matrix that the view can reach. The files are throwaway: they are not imported by the production build, and they are deleted after the user picks one.

A change of copy, of tokens, or of a single control on an existing view does not need a switcher.

## Enforcement ladder

A recurring UI mistake is encoded in the repository, not left as a skill-prose rule. Apply the next rung that already exists, in this order:

1. **Use the existing primitive.** Import `AlertDialog`, `Dialog`, `Sheet`, or the library's equivalent. Do not wrap it.
2. **Use the type.** A union of the eight matrix states, or a function that cannot return a happy-path-only shape, so a missing `filtered-empty` is a type error.
3. **Use a targeted ESLint rule.** Block a visible `div` or `span` with `onClick` that implements a native control (button, checkbox, select, dialog). Exempt `sr-only` and `type="file"` so a valid hidden primitive is not a lint error. Do not write a new rule for a mistake that has happened once.

A rule that fires on a valid hidden primitive, or on a visible control that already uses the library, is a false positive. Fix the rule, not the control.
