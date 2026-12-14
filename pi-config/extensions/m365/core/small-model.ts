/**
 * One short answer from a cheap model, in omp and in pi. The Teams turn gate and the schedule judge use it.
 *
 * A caller names the model with a spec, or leaves it out for the host default:
 * - omp has model roles and `ctx.models.resolve`: a spec is a role (`@judge`, `@tiny`, `@smol`, `@task`; the bare
 *   names work too) or a model string (`provider/id`). Omitted, it tries `@judge`, then `@tiny`, then `@smol`.
 *   An explicit spec resolves as given: a miss throws, it does not fall through to another role.
 * - pi 1.5 has no roles and no `ctx.models`: a spec is a model, `provider/id` or a bare id, looked up in
 *   `ctx.modelRegistry`. Omitted, it is the session's own model.
 *
 * A native System One model (`api` `typesafe`, `typesafe-system-one`, or `openrouter-decisions`) answers a choice
 * through its decision endpoint. Every other model answers through pi-ai's completeSimple. Credentials come from
 * the registry. Everything runs in this process; no omp or pi CLI is spawned.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { completeSimple, type TextContent } from "@earendil-works/pi-ai";

/** The omp roles a host without a spec tries, in order. The first one that resolves is the model. */
const DEFAULT_ROLES = ["@judge", "@tiny", "@smol"];
/** The bare names that also mean an omp model role. On pi a bare name is a model id, never a role. */
const ROLE_NAMES = ["judge", "tiny", "smol", "task"];
/** omp's own tiny-model classifiers allow this much, so a model that reasons anyway still reaches its answer. */
const MAX_TOKENS = 4096;
/** A hung call must not hold the caller, which waits for the answer, for long. */
const TIMEOUT_MS = 30_000;
/** `model.api` values that answer through a System One choice endpoint instead of a chat completion. */
const NATIVE_JUDGE_APIS = ["typesafe", "typesafe-system-one", "openrouter-decisions"];

type Model = NonNullable<ExtensionContext["model"]>;
/** omp's `ctx.models` facade, the part this file uses. */
interface OmpModels {
	resolve(spec: string): Model | undefined;
}
/** One forced choice: the question, the allowed answers, and the state the model judges. */
export interface ChoiceRequest {
	state: string;
	instructions: string;
	criteria: Record<string, string>;
	/** Chat models get this as the system prompt. A native judge ignores it: its criteria carry the rule. */
	systemPrompt?: string;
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
			`no model for ${spec}: it resolves to nothing in omp. Set gateModel in ~/.pi/agent/teams.json to a role (@judge, @tiny, @smol, @task) or a provider/id such as magpie/group/small-model, and make sure it is configured in omp`,
		);
	return model;
}

/** The first default role that resolves. An explicit spec never reaches here, so a miss of one is not a miss of the call. */
function resolveOmpDefault(models: OmpModels): Model {
	for (const role of DEFAULT_ROLES) {
		const model = models.resolve(role);
		if (model) return model;
	}
	throw new Error(
		`no model for ${DEFAULT_ROLES.join(", ")}: none resolves in omp. Set gateModel in ~/.pi/agent/teams.json to a role (@judge, @tiny, @smol, @task) or a provider/id such as magpie/group/small-model, and make sure it is configured in omp`,
	);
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
	if (models) return spec === undefined ? resolveOmpDefault(models) : resolveOmp(models, spec);
	return resolvePi(ctx, spec);
}

/** True when this model answers a choice through its System One endpoint, not a chat completion. */
export function isNativeJudgeModel(model: { api?: string }): boolean {
	return model.api !== undefined && NATIVE_JUDGE_APIS.includes(model.api);
}

function judgeUrl(model: Model & { baseUrl?: string }): string {
	const base = (model.baseUrl ?? "").replace(/\/+$/, "");
	const path = model.api === "openrouter-decisions" ? "/decisions" : "/v1/systemone";
	// A base that already ends in the path must not grow a second copy of it.
	if (base.endsWith(path) || base.endsWith("/v1/v1")) return base.endsWith(path) ? base : `${base.replace(/\/v1$/, "")}${path}`;
	if (path === "/v1/systemone" && /\/v1$/.test(base)) return `${base}/systemone`;
	return `${base}${path}`;
}

async function authorized(ctx: ExtensionContext, model: Model): Promise<{ apiKey: string; headers?: Record<string, string>; target: Model }> {
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!auth.ok) throw new Error(auth.error);
	const target = "baseUrl" in auth && auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
	return { apiKey: auth.apiKey, headers: auth.headers, target };
}

/**
 * One forced choice. A native System One model is POSTed `{ model, state, questions.need_agent }` and answers
 * with `answers.need_agent.choice`. Any other model is asked through completeSimple and must answer with one of
 * the criteria keys. Throws on a non-2xx, a timeout, a missing choice, or a choice outside the criteria.
 */
export async function askChoice(ctx: ExtensionContext, req: ChoiceRequest, spec?: string): Promise<{ text: string; model: string }> {
	const model = smallModel(ctx, spec);
	const name = `${model.provider}/${model.id}`;
	const keys = Object.keys(req.criteria);
	if (isNativeJudgeModel(model)) {
		const { apiKey, headers, target } = await authorized(ctx, model);
		const url = judgeUrl(target);
		let res: Response;
		try {
			res = await fetch(url, {
				method: "POST",
				headers: { Authorization: `Bearer ${apiKey}`, "content-type": "application/json", ...headers },
				body: JSON.stringify({
					model: model.id,
					state: req.state,
					questions: { need_agent: { type: "choice", instructions: req.instructions, criteria: req.criteria } },
				}),
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
		} catch (e) {
			throw new Error(`${name}: ${e instanceof Error ? e.message : String(e)}`);
		}
		if (!res.ok) throw new Error(`${name}: System One ${res.status}`);
		const body = (await res.json()) as { answers?: { need_agent?: { choice?: unknown } } };
		const choice = body.answers?.need_agent?.choice;
		if (typeof choice !== "string" || !keys.includes(choice)) throw new Error(`${name}: System One choice was not one of ${keys.join(", ")}`);
		return { text: choice, model: name };
	}
	const listed = keys.map((k) => `${k}: ${req.criteria[k]}`).join("\n");
	const system = [req.systemPrompt, "", "Answer with exactly one of these, and nothing else:", listed].filter((s) => s !== undefined).join("\n");
	const { text } = await complete(ctx, model, system, req.state);
	if (!keys.includes(text)) throw new Error(`${name}: the model did not answer ${keys.join(" or ")}`);
	return { text, model: name };
}

/** One completion against an already resolved model. Throws on any failure, including an empty answer. */
async function complete(ctx: ExtensionContext, model: Model, systemPrompt: string, user: string): Promise<{ text: string; model: string }> {
	const { apiKey, headers, target } = await authorized(ctx, model);
	// disableReasoning is omp's switch for a short answer; pi's options type lacks it, and pi ignores it.
	const options = { apiKey, headers, maxTokens: MAX_TOKENS, disableReasoning: true, signal: AbortSignal.timeout(TIMEOUT_MS) };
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

/** The trimmed text of one completion, and the `provider/id` that answered. Throws on any failure. */
export async function askSmall(ctx: ExtensionContext, systemPrompt: string, user: string, spec?: string): Promise<{ text: string; model: string }> {
	return complete(ctx, smallModel(ctx, spec), systemPrompt, user);
}
