/**
 * wayne-bot for pi and omp: the inbox ledger, scheduler, and agent tools.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defaultBotSlug, findBot } from "./bots/registry.ts";
import { openStore } from "./inbox/cli/store.ts";
import inbox from "./inbox/index.ts";

export default function (pi: ExtensionAPI) {
	inbox(pi, openStore(findBot(defaultBotSlug()).inbox));
}
