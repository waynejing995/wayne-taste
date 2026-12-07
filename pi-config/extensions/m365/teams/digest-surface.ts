/**
 * Declared Teams surface imported by pi-ext-wayne-bot (`pi-ext-m365/teams-digest`).
 * Re-exports only the symbols needed by agent probe digests and its moved tests.
 */
export { agentFooterText, buildCard, isAgentSend, setAgentHarness, type AgentRow, type AgentStatus } from "./card.ts";
export { createTeams } from "./core.ts";
export { compareIds, cursorKey, cursorPath, loadCursor, updateCursor, type CursorFile, type ThreadBinding } from "./cursor-store.ts";
export { escapeHtml } from "./html.ts";
export type { SendTarget } from "./types.ts";
