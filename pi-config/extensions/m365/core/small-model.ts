/**
 * One short answer from a cheap model, in omp and in pi. The Teams turn gate and the schedule judge use it.
 *
 * A caller names the model with a spec, or leaves it out for the host default:
 * - omp has model roles and `ctx.models.resolve`: a spec is a role (`@tiny`, `@smol`, `@task`; the bare names
 *   work too) or a model string (`provider/id`). Omitted, it is `@tiny`.
 * - pi 1.5 has no roles and no `ctx.models`: a spec is a model, `provider/id` or a bare id, looked up in
 *   `ctx.modelRegistry`. Omitted, it is the session's own model.
 *
 * Credentials come from the registry and the call from pi-ai's completeSimple: both hosts have those two.
 * Everything runs in this process; no omp or pi CLI is spawned.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { completeSimple, type TextContent } from "@earendil-works/pi-ai";

/** The omp role a host without a spec uses. */
const DEFAULT_ROLE = "@tiny";
/** The bare names that also mean an omp model role. On pi a bare name is a model id, never a role. */
const ROLE_NAMES = ["tiny", "smol", "task"];
/** omp's own tiny-model classifiers allow this much, so a model that reasons anyway still reaches its answer. */
const MAX_TOKENS = 4096;
/** A hung call must not hold the caller, which waits for the answer, for long. */
const TIMEOUT_MS = 30_000;

type Model = NonNullable<ExtensionContext["model"]>;
/** omp's `ctx.models` facade, the part this file uses. */
interface OmpModels {
	resolve(spec: string): Model | undefined;
}

function ompModels(ctx: ExtensionContext): OmpModels | undefined {
	// `models` is omp's model query facade; pi's ExtensionContext does not have it.
	const models: unknown = "models" in ctx ? ctx.models : undefined;
	if (models && typeof models === "object" && "resolve" in models && typeof models.resolve === "function") return models as OmpModels;
	return undefined;
}

function resolveOmp(models: OmpModels, spec: string): Model {
	const role = ROLE_NAMES.includes(spec) ? `@${spec}` : spec;
	const model = models.resolve(role);
	if (!model)
		throw new Error(
			`no model for ${spec}: it resolves to nothing in omp. Set gateModel in ~/.pi/agent/teams.json to a role (@tiny, @smol, @task) or a provider/id such as magpie/group/small-model, and make sure it is configured in omp`,
		);
	return model;
}

function resolvePi(ctx: ExtensionContext, spec: string | undefined): Model {
	if (spec === undefined) {
		if (!ctx.model) throw new Error("no model selected in this pi session, so there is no model to ask");
		return ctx.model;
	}
	if (spec.startsWith("@")) throw new Error(`pi does not support model roles; configure gateModel as provider/model-id (got ${spec})`);
	const registry = ctx.modelRegistry;
	const slash = spec.indexOf("/");
	if (slash > 0) {
		// A provider may itself contain "/", so the first split may be wrong; the exact `provider/id` scan covers that.
		const model =
			registry.find(spec.slice(0, slash), spec.slice(slash + 1)) ??
			registry.getAvailable().find((m) => `${m.provider}/${m.id}` === spec);
		if (!model) throw new Error(`no model ${spec} in this pi session: it is not an available model. Check gateModel in ~/.pi/agent/teams.json`);
		return model;
	}
	const matches = registry.getAvailable().filter((m) => m.id === spec);
	if (matches.length === 0) throw new Error(`no model ${spec} in this pi session: it is not an available model. Check gateModel in ~/.pi/agent/teams.json`);
	if (matches.length > 1)
		throw new Error(`model ${spec} is ambiguous in this pi session (${matches.map((m) => `${m.provider}/${m.id}`).join(", ")}); write provider/id in gateModel`);
	return matches[0];
}

/** The model a spec names on this host, or the host default when no spec is given. Throws when it names none. */
export function smallModel(ctx: ExtensionContext, spec?: string): Model {
	const models = ompModels(ctx);
	if (models) return resolveOmp(models, spec ?? DEFAULT_ROLE);
	return resolvePi(ctx, spec);
}

/** The trimmed text of one completion, and the `provider/id` that answered. Throws on any failure. */
export async function askSmall(ctx: ExtensionContext, systemPrompt: string, user: string, spec?: string): Promise<{ text: string; model: string }> {
	const model = smallModel(ctx, spec);
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok) throw new Error(auth.error);
	const target = "baseUrl" in auth && auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
	// disableReasoning is omp's switch for a short answer; pi's options type lacks it, and pi ignores it.
	const options = { apiKey: auth.apiKey, headers: auth.headers, maxTokens: MAX_TOKENS, disableReasoning: true, signal: AbortSignal.timeout(TIMEOUT_MS) };
	// omp declares systemPrompt as string[] but normalizes a plain string too (pi-ai normalizeSystemPrompts); pi declares
	// and reads a string. A string is the one value both hosts accept, so only omp's declaration is widened here.
	const reply = await completeSimple(target, { systemPrompt: systemPrompt as string & string[], messages: [{ role: "user", timestamp: Date.now(), content: user }] }, options);
	const name = `${model.provider}/${model.id}`;
	if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new Error(`${name}: ${reply.errorMessage || reply.stopReason}`);
	const text = reply.content
		.filter((c: { type: string }): c is TextContent => c.type === "text")
		.map((c: TextContent) => c.text)
		.join("")
		.trim();
	return { text, model: name };
}
