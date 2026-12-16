/**
 * teams_edit's wire behaviour, against a Graph that answers the way Graph does: a successful PATCH is 204 No Content
 * with a truly empty body, not the text "null" or a JSON string. Covers the three addresses (chat or self-chat,
 * channel root, channel reply), mention resolution, a Graph refusal, and a non-JSON success page that must not read
 * as a successful edit. Synthetic ids and names only.
 *
 *   bun test tests/channel/edit.test.ts
 */
import { describe, expect, test } from "bun:test";
import { GraphBackend } from "../../teams/graph-backend.ts";
import { GraphClient } from "../../core/graph.ts";
import { renderWithMentions } from "../../teams/mentions.ts";

const GRAPH = "https://graph.microsoft.com/v1.0";
const TEAM = "team-1";
const CHANNEL = "19:fake-channel@thread.skype";
const OID = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const MSG = "1700000000401";
const REPLY = "1700000000402";
const ROOT = "1700000000403";
const TOKEN = [
	Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
	Buffer.from(JSON.stringify({ oid: OID, tid: "tid-1" })).toString("base64url"),
	"sig",
].join(".");
const MENTION = { name: "Synthetic User", email: "synthetic@contoso.test" };

type Sent = { url: string; method: string; body: unknown };
type Answer = { status: number; text: string };

/**
 * A fake Graph. `patch` answers the given status and body text for every PATCH; the directory answers the one
 * synthetic colleague that mention resolution asks for. Everything else is 404, so an unexpected request fails loudly.
 */
function fakeGraph(patch: Answer) {
	const sent: Sent[] = [];
	const doFetch = async (url: string, init: { method?: string; body?: string }) => {
		const method = init.method ?? "GET";
		const path = decodeURIComponent(url);
		sent.push({ url: path, method, body: init.body ? JSON.parse(init.body) : undefined });
		if (method === "PATCH") return { status: patch.status, text: async () => patch.text };
		if (path.startsWith(`${GRAPH}/me/people?`))
			return {
				status: 200,
				text: async () =>
					JSON.stringify({
						value: [{ id: OTHER, displayName: MENTION.name, scoredEmailAddresses: [{ address: MENTION.email }], personType: { subclass: "OrganizationUser" } }],
					}),
			};
		return { status: 404, text: async () => JSON.stringify({ error: { code: "itemNotFound", message: `no route ${path}` } }) };
	};
	const graph = new GraphClient(async () => TOKEN, doFetch as never);
	return { sent, backend: new GraphBackend(graph, { whoami: async () => "Operator", oid: async () => OID }) };
}

const EMPTY_204: Answer = { status: 204, text: "" };

describe("editMessage against Graph's empty 204", () => {
	test("E1: a chat edit to a self-chat resolves with no value and PATCHes the message", async () => {
		const { sent, backend } = fakeGraph(EMPTY_204);
		await expect(backend.editMessage({ kind: "chat", chatId: "48:notes" }, MSG, "<p>status</p>")).resolves.toBeUndefined();
		expect(sent).toEqual([{ url: `${GRAPH}/chats/48:notes/messages/${MSG}`, method: "PATCH", body: { body: { contentType: "html", content: "<p>status</p>" } } }]);
	});

	test("E2: a channel root edit resolves on the empty 204 and PATCHes the root post", async () => {
		const { sent, backend } = fakeGraph(EMPTY_204);
		await expect(backend.editMessage({ kind: "channel", addr: { teamId: TEAM, channelId: CHANNEL } }, ROOT, "<p>root</p>")).resolves.toBeUndefined();
		expect(sent.map((s) => [s.method, s.url])).toEqual([["PATCH", `${GRAPH}/teams/${TEAM}/channels/${CHANNEL}/messages/${ROOT}`]]);
	});

	test("E3: a channel reply edit resolves on the empty 204 and PATCHes the reply under its root", async () => {
		const { sent, backend } = fakeGraph(EMPTY_204);
		await expect(
			backend.editMessage({ kind: "channel", addr: { teamId: TEAM, channelId: CHANNEL }, replyTo: ROOT }, REPLY, "<p>reply</p>"),
		).resolves.toBeUndefined();
		expect(sent.map((s) => [s.method, s.url])).toEqual([["PATCH", `${GRAPH}/teams/${TEAM}/channels/${CHANNEL}/messages/${ROOT}/replies/${REPLY}`]]);
	});

	test("E4: a mention is resolved before the PATCH, and the empty 204 still resolves", async () => {
		const { sent, backend } = fakeGraph(EMPTY_204);
		const html = renderWithMentions(`ping @[${MENTION.name}](${MENTION.email})`).html;
		await expect(backend.editMessage({ kind: "chat", chatId: "48:notes" }, MSG, html, [MENTION])).resolves.toBeUndefined();
		const patch = sent.find((s) => s.method === "PATCH");
		expect(patch?.body).toEqual({
			body: { contentType: "html", content: expect.stringContaining(`<at id="0">${MENTION.name}</at>`) },
			mentions: [{ id: 0, mentionText: MENTION.name, mentioned: { user: { id: OTHER, displayName: MENTION.name, userIdentityType: "aadUser" } } }],
		});
	});

	test("E5: a Graph refusal rejects with the status and Graph's own message, never as success", async () => {
		const { backend } = fakeGraph({ status: 403, text: JSON.stringify({ error: { code: "Forbidden", message: "synthetic: not the author" } }) });
		await expect(backend.editMessage({ kind: "chat", chatId: "48:notes" }, MSG, "<p>x</p>")).rejects.toThrow(
			`Graph 403 on ${GRAPH}/chats/48%3Anotes/messages/${MSG}: Forbidden — synthetic: not the author`,
		);
	});

	test("E6: a 200 answered with a sign-in page is a loud error, not an edit that quietly succeeded", async () => {
		const { backend } = fakeGraph({ status: 200, text: "<html>sign in</html>" });
		await expect(backend.editMessage({ kind: "chat", chatId: "48:notes" }, MSG, "<p>x</p>")).rejects.toThrow("non-JSON");
	});
});

describe("GraphClient.patch with an empty body", () => {
	test("E7: a 204 with an empty body resolves to an empty object", async () => {
		const client = new GraphClient(async () => TOKEN, (async () => ({ status: 204, text: async () => "" })) as never);
		await expect(client.patch(`/chats/48:notes/messages/${MSG}`, { body: { contentType: "html", content: "x" } })).resolves.toEqual({});
	});
});
