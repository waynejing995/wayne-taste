import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

const SLUG_RE = /^[a-z][a-z0-9-]{0,30}$/;
const PROC_CLK_TCK = 100;

function readBootTimeSec() {
	try {
		const stat = fs.readFileSync("/proc/stat", "utf8");
		const match = /^btime\s+(\d+)\b/m.exec(stat);
		if (!match) return null;
		const sec = Number(match[1]);
		return Number.isSafeInteger(sec) ? sec : null;
	} catch {
		return null;
	}
}

function readOnlineSince(pid, bootTimeSec) {
	if (bootTimeSec === null) return null;
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const closeParen = stat.lastIndexOf(")");
		if (closeParen < 0) return null;
		const fields = stat.slice(closeParen + 1).trim().split(/\s+/);
		const rawStart = fields[19]; // field 22 (starttime) after field 2 `(comm)`
		if (!rawStart || !/^\d+$/.test(rawStart)) return null;
		const ticks = Number(rawStart);
		if (!Number.isSafeInteger(ticks)) return null;
		return isoOrNull(bootTimeSec * 1000 + Math.round((ticks / PROC_CLK_TCK) * 1000));
	} catch {
		return null;
	}
}

function errorText(err) {
	return err instanceof Error ? err.message : String(err);
}

function defaultBotsDir() {
	return process.env.WAYNE_BOTS_DIR ?? path.join(os.homedir(), ".wayne", "bots");
}

function defaultPeersDir() {
	return process.env.WAYNE_BOT_PEERS_DIR ?? "/tmp/wayne-bot-peers";
}

function unquoteYamlScalar(raw) {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	if (trimmed.startsWith('"')) {
		try {
			const parsed = JSON.parse(trimmed);
			if (typeof parsed === "string") return parsed;
		} catch {
			// Fall through to strip outer quotes if unbalanced/non-JSON escape
		}
		if (trimmed.length >= 2 && trimmed.endsWith('"')) {
			return trimmed.slice(1, -1);
		}
	}
	if (trimmed.startsWith("'") && trimmed.length >= 2 && trimmed.endsWith("'")) {
		return trimmed.slice(1, -1).replaceAll("''", "'");
	}
	// Strip unquoted trailing comment (` # ...` or `#...` at start)
	const commentIdx = trimmed.search(/\s#/);
	return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

function parseBotYaml(text) {
	const out = {};
	for (const line of text.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		// Top-level key: value only (no leading indentation)
		const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line);
		if (!match) continue;
		const [, key, rawVal] = match;
		if (key === "name" || key === "role" || key === "enabled") {
			out[key] = unquoteYamlScalar(rawVal);
		}
	}
	return out;
}

function readBotsAndPeers(botsDir, peersDir, warnings) {
	const profiles = new Map();
	if (fs.existsSync(botsDir)) {
		let entries;
		try {
			entries = fs.readdirSync(botsDir, { withFileTypes: true });
		} catch (err) {
			warnings.push({ scope: "bots", text: `${botsDir}: ${errorText(err)}` });
			entries = [];
		}
		for (const entry of entries) {
			if (!entry.isDirectory() || !SLUG_RE.test(entry.name)) continue;
			const yamlPath = path.join(botsDir, entry.name, "bot.yaml");
			if (!fs.existsSync(yamlPath)) continue;
			let text;
			try {
				text = fs.readFileSync(yamlPath, "utf8");
			} catch (err) {
				warnings.push({ scope: "bots", text: `${yamlPath}: ${errorText(err)}` });
				continue;
			}
			const parsed = parseBotYaml(text);
			if (!parsed.name) {
				warnings.push({ scope: "bots", text: `${yamlPath}: missing name` });
				continue;
			}
			let enabled = true;
			if (parsed.enabled !== undefined && parsed.enabled !== "") {
				const lower = parsed.enabled.toLowerCase();
				if (lower === "false" || lower === "no") enabled = false;
				else if (lower === "true" || lower === "yes") enabled = true;
			}
			profiles.set(entry.name, {
				slug: entry.name,
				name: parsed.name,
				role: parsed.role ? parsed.role : null,
				enabled,
			});
		}
	}

	const peers = new Map();
	if (fs.existsSync(peersDir)) {
		let entries;
		try {
			entries = fs.readdirSync(peersDir, { withFileTypes: true });
		} catch (err) {
			warnings.push({ scope: "bots", text: `${peersDir}: ${errorText(err)}` });
			entries = [];
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".") || !entry.name.endsWith(".json") || !entry.isFile()) continue;
			const filePath = path.join(peersDir, entry.name);
			let raw;
			try {
				raw = fs.readFileSync(filePath, "utf8");
			} catch (err) {
				warnings.push({ scope: "bots", text: `${filePath}: ${errorText(err)}` });
				continue;
			}
			let data;
			try {
				data = JSON.parse(raw);
			} catch (err) {
				warnings.push({ scope: "bots", text: `${filePath}: ${errorText(err)}` });
				continue;
			}
			if (
				typeof data !== "object" ||
				data === null ||
				Array.isArray(data) ||
				typeof data.slug !== "string" ||
				data.slug.length === 0 ||
				typeof data.pid !== "number" ||
				!Number.isInteger(data.pid) ||
				data.pid <= 0 ||
				typeof data.updated_at !== "string" ||
				data.updated_at.length === 0 ||
				!SLUG_RE.test(data.slug)
			) {
				warnings.push({ scope: "bots", text: `${filePath}: invalid peer record` });
				continue;
			}
			peers.set(data.slug, {
				slug: data.slug,
				name: typeof data.name === "string" && data.name.length > 0 ? data.name : data.slug,
				pid: data.pid,
				sessionId: typeof data.sessionId === "string" ? data.sessionId : "",
				cwd: typeof data.cwd === "string" ? data.cwd : "",
				updatedAt: data.updated_at,
			});
		}
	}

	let bootTimeSec;
	const getBootTimeSec = () => {
		if (bootTimeSec === undefined) bootTimeSec = readBootTimeSec();
		return bootTimeSec;
	};

	const slugs = [...new Set([...profiles.keys(), ...peers.keys()])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	return slugs.map((slug) => {
		const profile = profiles.get(slug);
		const peerRec = peers.get(slug);
		const enabled = profile ? profile.enabled : true;
		let presence;
		if (peerRec) {
			presence = fs.existsSync(`/proc/${peerRec.pid}`) ? "online" : "exited";
		} else if (!enabled) {
			presence = "disabled";
		} else {
			presence = "offline";
		}
		return {
			slug,
			name: profile?.name ?? peerRec.name,
			role: profile?.role ?? null,
			enabled,
			presence,
			onlineSince: presence === "online" ? readOnlineSince(peerRec.pid, getBootTimeSec()) : null,
			peer: peerRec
				? {
						pid: peerRec.pid,
						sessionId: peerRec.sessionId,
						cwd: peerRec.cwd,
						updatedAt: peerRec.updatedAt,
					}
				: null,
		};
	});
}

const KINDS = ["work", "decision", "alert", "review", "routine"];
const STATUSES = ["open", "working", "waiting", "needs_you", "done", "dismissed"];
const PR_LIVE_COLUMNS = ["pr_state", "ci_state", "review_verdict", "head_sha", "synced_at"];
const PHASES = new Set(["working", "asking", "idle", "gone"]);
const CARD_CAP = 500;
const DONE_CAP = 50;
const DISMISSED_CAP = 50;
const TIMELINE_CAP = 100;
const GOAL_CHARS = 120;
const REF_RE = /^([^/\s#]+\/[^/\s#]+)#(\d+)$/;
const PULL_RE = /github\.com\/([^/\s]+)\/([^/\s?#]+)\/pull\/(\d+)/;
const NO_PR_FIELDS = { prState: null, ciState: null, reviewVerdict: null, headSha: null, syncedAt: null };

function noCaps() {
	return { kind: false, dismissed: false, needsYou: false, agentName: false, prRef: false, prLive: false, sourceKey: false, wake: false };
}

function emptyCounts() {
	return {
		open: 0,
		working: 0,
		waiting: 0,
		needs_you: 0,
		done: 0,
		dismissed: 0,
		pendingWakes: 0,
		kinds: Object.fromEntries(KINDS.map((k) => [k, 0])),
	};
}

function emptyMonitors() {
	return { agents: [], prs: [], crons: [] };
}

function emptyBotStats() {
	return { lastActivity: new Map(), cards: new Map(), pendingWakes: new Map() };
}

function kindOf(value) {
	return KINDS.includes(value) ? value : "work";
}

function isObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBody(text) {
	const value = JSON.parse(text);
	if (!isObject(value)) throw new Error("not a JSON object");
	return value;
}

// Bad JSON in one card/comment/event must not abort the whole snapshot: warn once and fall back.
function jsonArray(text, what, warnings) {
	try {
		const value = JSON.parse(text);
		if (Array.isArray(value)) return value;
		throw new Error("not a JSON array");
	} catch (err) {
		warnings.push({ scope: "board", text: `${what}: ${errorText(err)}` });
		return [];
	}
}

function jsonObject(text, what, warnings) {
	try {
		const value = JSON.parse(text);
		if (isObject(value)) return value;
		throw new Error("not a JSON object");
	} catch (err) {
		warnings.push({ scope: "board", text: `${what}: ${errorText(err)}` });
		return {};
	}
}

function placeholders(ids) {
	return ids.map(() => "?").join(", ");
}

function pushTo(map, key, value) {
	const list = map.get(key);
	if (list) list.push(value);
	else map.set(key, [value]);
}

function firstLine(text) {
	return text.split(/\r?\n/, 1)[0];
}

function cutChars(text, max) {
	return [...text].slice(0, max).join("");
}

function isoOrNull(ms) {
	if (typeof ms !== "number") return null;
	const d = new Date(ms);
	return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// closed_at and added_at are written as local `YYYY-MM-DD HH:MM:SS` (state/watches.ts `stamp`).
function timeMs(text) {
	return Date.parse(String(text).replace(" ", "T"));
}

function lowerOrNull(value) {
	return typeof value === "string" ? value.toLowerCase() : null;
}

// A whole token: not preceded or followed by a letter or digit.
function tokenIn(haystack, needle) {
	if (typeof needle !== "string" || needle === "" || typeof haystack !== "string") return false;
	const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "u").test(haystack);
}

function prKey(repo, number) {
	return `${repo}#${number}`;
}

function prUrl(repo, number) {
	return `https://github.com/${repo}/pull/${number}`;
}

function refOf(text) {
	if (typeof text !== "string") return null;
	const ref = REF_RE.exec(text.trim());
	if (ref) return { repo: ref[1], number: Number(ref[2]) };
	return pullRefOf(text);
}

function pullRefOf(text) {
	if (typeof text !== "string") return null;
	const m = PULL_RE.exec(text);
	return m ? { repo: `${m[1]}/${m[2]}`, number: Number(m[3]) } : null;
}

function firstPullRef(texts) {
	for (const text of texts) {
		const ref = pullRefOf(text);
		if (ref) return ref;
	}
	return null;
}

function eventText(kind, payload) {
	const pair = (value) => (Array.isArray(value) && value.length === 2 ? value : null);
	const status = pair(payload.status);
	if (kind === "assigned") {
		const owner = pair(payload.owner);
		let text = owner?.[1] ? `assigned @${owner[1]}` : "assigned";
		if (status) text += ` · ${status[0]} → ${status[1]}`;
		return text;
	}
	if (kind === "status" && status) return `${status[0]} → ${status[1]}`;
	if (kind === "scheduled_wake") return payload.note ? `Scheduled wake: ${payload.note}` : "Scheduled wake";
	return kind;
}

// Capabilities and table presence, read before the snapshot transaction.
function readSchema(db) {
	const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
	const columns = (table) =>
		tables.has(table) ? new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)) : new Set();
	const boardColumns = columns("board_cards");
	const prColumns = columns("pr_watches");
	const boardSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'board_cards'").get()?.sql ?? "";
	return {
		tables,
		caps: {
			kind: boardColumns.has("kind"),
			dismissed: boardSql.includes("dismissed"),
			needsYou: boardSql.includes("needs_you"),
			agentName: boardColumns.has("agent_name"),
			prRef: boardColumns.has("pr_ref"),
			prLive: PR_LIVE_COLUMNS.every((c) => prColumns.has(c)),
			sourceKey: boardColumns.has("source_key"),
			wake: boardColumns.has("wake_at"),
		},
	};
}

function readCounts(db, tables, caps) {
	const counts = emptyCounts();
	for (const row of db.prepare("SELECT status, COUNT(*) AS n FROM board_cards GROUP BY status").all()) {
		if (STATUSES.includes(row.status)) counts[row.status] = Number(row.n);
	}
	const kindColumn = caps.kind ? "kind" : "NULL";
	for (const row of db.prepare(`SELECT ${kindColumn} AS k, COUNT(*) AS n FROM board_cards GROUP BY k`).all()) {
		counts.kinds[kindOf(row.k)] += Number(row.n);
	}
	if (tables.has("board_wakes")) {
		counts.pendingWakes = Number(db.prepare("SELECT COUNT(*) AS n FROM board_wakes WHERE delivered_at IS NULL").get().n);
	}
	return counts;
}

function cardRowsSql(caps) {
	const cols = [
		"id",
		"title",
		"status",
		"owner",
		"watchers",
		"links",
		"summary",
		"created_by",
		"created_at",
		"updated_at",
		caps.kind ? "kind" : "NULL AS kind",
		caps.agentName ? "agent_name" : "NULL AS agent_name",
		caps.prRef ? "pr_ref" : "NULL AS pr_ref",
		caps.sourceKey ? "source_key" : "NULL AS source_key",
		caps.wake ? "wake_at, wake_cron, wake_note" : "NULL AS wake_at, NULL AS wake_cron, NULL AS wake_note",
	].join(", ");
	const newest = (status, cap) =>
		`SELECT * FROM (SELECT ${cols} FROM board_cards WHERE status = '${status}' ORDER BY updated_at DESC, id DESC LIMIT ${cap})`;
	const parts = [`SELECT ${cols} FROM board_cards WHERE status NOT IN ('done', 'dismissed')`, newest("done", DONE_CAP)];
	if (caps.dismissed) parts.push(newest("dismissed", DISMISSED_CAP));
	return `SELECT * FROM (${parts.join(" UNION ALL ")}) ORDER BY updated_at DESC, id DESC LIMIT ${CARD_CAP}`;
}

function readCommentCounts(db, tables, ids) {
	const counts = new Map();
	if (ids.length === 0 || !tables.has("board_comments")) return counts;
	const rows = db
		.prepare(`SELECT card_id, COUNT(*) AS n FROM board_comments WHERE card_id IN (${placeholders(ids)}) GROUP BY card_id`)
		.all(...ids);
	for (const row of rows) counts.set(Number(row.card_id), Number(row.n));
	return counts;
}

function readPending(db, tables, ids) {
	const byCard = new Map();
	if (ids.length === 0 || !tables.has("board_wakes") || !tables.has("board_events")) return byCard;
	const rows = db
		.prepare(
			`SELECT w.card_id, w.target_bot, w.event_id, e.kind, e.actor, e.created_at
			 FROM board_wakes w
			 JOIN board_events e ON e.id = w.event_id
			 WHERE w.card_id IN (${placeholders(ids)}) AND w.delivered_at IS NULL
			 ORDER BY w.id ASC`,
		)
		.all(...ids);
	for (const row of rows) {
		pushTo(byCard, Number(row.card_id), {
			bot: row.target_bot,
			eventId: Number(row.event_id),
			kind: row.kind,
			actor: row.actor,
			at: row.created_at,
		});
	}
	return byCard;
}

// Events without a comment_id and every comment, merged by (at, events before comments, id); the newest 100 per card.
function readTimelines(db, tables, ids, warnings) {
	const timelines = new Map();
	if (ids.length === 0) return timelines;
	const parts = [];
	if (tables.has("board_events")) {
		parts.push(
			`SELECT card_id, 'event' AS type, id, created_at AS at, actor, kind, payload AS data, NULL AS body, NULL AS mentions, 0 AS ord
			 FROM board_events WHERE comment_id IS NULL AND card_id IN (${placeholders(ids)})`,
		);
	}
	if (tables.has("board_comments")) {
		parts.push(
			`SELECT card_id, 'comment' AS type, id, created_at AS at, author AS actor, NULL AS kind, NULL AS data, body, mentions, 1 AS ord
			 FROM board_comments WHERE card_id IN (${placeholders(ids)})`,
		);
	}
	if (parts.length === 0) return timelines;
	const rows = db
		.prepare(
			`SELECT card_id, type, id, at, actor, kind, data, body, mentions FROM (
				SELECT *, ROW_NUMBER() OVER (PARTITION BY card_id ORDER BY at DESC, ord DESC, id DESC) AS rn
				FROM (${parts.join(" UNION ALL ")})
			 ) WHERE rn <= ${TIMELINE_CAP}
			 ORDER BY card_id ASC, at ASC, ord ASC, id ASC`,
		)
		.all(...parts.flatMap(() => ids));
	for (const row of rows) {
		const entry =
			row.type === "event"
				? {
						type: "event",
						id: Number(row.id),
						at: row.at,
						actor: row.actor,
						kind: row.kind,
						text: eventText(row.kind, jsonObject(row.data, `event #${row.id} payload`, warnings)),
						mentions: [],
					}
				: {
						type: "comment",
						id: Number(row.id),
						at: row.at,
						actor: row.actor,
						kind: null,
						text: row.body,
						mentions: jsonArray(row.mentions, `comment #${row.id} mentions`, warnings),
					};
		pushTo(timelines, Number(row.card_id), entry);
	}
	return timelines;
}

function readWatchState(db, tables, warnings) {
	const observedByBot = new Map();
	if (!tables.has("cursors")) return observedByBot;
	for (const row of db.prepare("SELECT bot_slug, value FROM cursors WHERE name = 'observed'").all()) {
		try {
			const watches = parseBody(row.value).watches;
			observedByBot.set(row.bot_slug, isObject(watches) ? watches : {});
		} catch (err) {
			warnings.push({ scope: "board", text: `cursor observed of ${row.bot_slug}: ${errorText(err)}` });
		}
	}
	return observedByBot;
}

function agentOf(bot, name, entry, observed) {
	const rawPhase = observed && PHASES.has(observed.phase) ? observed.phase : "unknown";
	const hasError = typeof observed?.error === "string" && observed.error !== "";
	const phase = rawPhase === "idle" && hasError ? "error" : rawPhase;
	return {
		bot,
		name,
		host: typeof entry.host === "string" && entry.host !== "" ? entry.host : "local",
		mux: typeof entry.mux === "string" ? entry.mux : "",
		pane: entry.pane === undefined || entry.pane === null || entry.pane === "" ? null : String(entry.pane),
		phase,
		phaseAt: phase === "unknown" ? null : isoOrNull(observed.at),
		since: typeof entry.since === "string" ? entry.since : null,
		goal: typeof entry.goal === "string" ? entry.goal : "",
		result: typeof entry.result === "string" ? entry.result : null,
		inferred: false,
	};
}

function readAgents(db, tables, warnings) {
	if (!tables.has("agent_watches")) return [];
	const observedByBot = readWatchState(db, tables, warnings);
	const agents = [];
	for (const row of db.prepare("SELECT bot_slug, name, body FROM agent_watches ORDER BY bot_slug, ord").all()) {
		let entry;
		try {
			entry = parseBody(row.body);
		} catch (err) {
			warnings.push({ scope: "board", text: `agent watch ${row.bot_slug}/${row.name}: ${errorText(err)}` });
			continue;
		}
		const name = typeof entry.name === "string" ? entry.name : row.name;
		const watches = observedByBot.get(row.bot_slug);
		const record = watches && Object.hasOwn(watches, name) ? watches[name] : null;
		agents.push(agentOf(row.bot_slug, name, entry, isObject(record) ? record : null));
	}
	return agents;
}

function prFields(row, caps) {
	if (caps.prLive) {
		return {
			prState: lowerOrNull(row.pr_state),
			ciState: lowerOrNull(row.ci_state),
			reviewVerdict: row.review_verdict ?? null,
			headSha: row.head_sha ?? null,
			syncedAt: row.synced_at ?? null,
		};
	}
	const prState = row.closed_at === null ? "open" : (row.close_reason ?? "").includes("merge") ? "merged" : "closed";
	return { prState, ciState: null, reviewVerdict: null, headSha: null, syncedAt: null };
}

function readPrRows(db, tables, caps) {
	if (!tables.has("pr_watches")) return [];
	const live = caps.prLive ? PR_LIVE_COLUMNS.join(", ") : PR_LIVE_COLUMNS.map((c) => `NULL AS ${c}`).join(", ");
	return db
		.prepare(
			`SELECT bot_slug, repo, number, owner, note, added_at, closed_at, close_reason, ${live}
			 FROM pr_watches ORDER BY bot_slug, repo, number`,
		)
		.all()
		.map((row) => ({ ...row, fields: prFields(row, caps) }));
}

// One watch per PR: an open watch of several bots wins over a closed one.
function indexPrRows(rows) {
	const byKey = new Map();
	for (const row of rows) {
		const key = prKey(row.repo, Number(row.number));
		const prev = byKey.get(key);
		if (!prev || (prev.closed_at !== null && row.closed_at === null)) byKey.set(key, row);
	}
	return byKey;
}

function prOf(ref, inferred, watch) {
	return {
		repo: ref.repo,
		number: ref.number,
		url: prUrl(ref.repo, ref.number),
		...(watch ? watch.fields : NO_PR_FIELDS),
		watched: watch !== undefined,
		inferred,
	};
}

// Agent link: an explicit agent_name when the board has the column; on a v1 board, else the first whole-token watch
// name in the title or summary, else the first whole-token pane in the summary. The heuristics are inferred.
function linkAgent(row, agents, caps) {
	if (caps.agentName) {
		const named = agents.find((a) => a.name === row.agent_name);
		return named ?? null;
	}
	const hit =
		agents.find((a) => tokenIn(row.title, a.name) || tokenIn(row.summary, a.name)) ??
		agents.find((a) => tokenIn(row.summary, a.pane));
	return hit ? { ...hit, inferred: true } : null;
}

function linkPr(row, links, byKey) {
	const explicit = refOf(row.pr_ref);
	const ref = explicit ?? firstPullRef([...links, row.summary, row.title]);
	if (!ref) return null;
	return prOf(ref, explicit === null, byKey.get(prKey(ref.repo, ref.number)));
}

const TEAMS_MESSAGE_PREFIX = "https://teams.microsoft.com/l/message/";

// A Teams message link's channel, tenant and team; null for any other or malformed string.
function teamsMessage(link) {
	if (typeof link !== "string" || !link.startsWith(TEAMS_MESSAGE_PREFIX)) return null;
	let url;
	let channel;
	try {
		url = new URL(link);
		channel = decodeURIComponent(url.pathname.slice("/l/message/".length).split("/")[0]);
	} catch {
		return null;
	}
	if (!channel) return null;
	return { channel, tenantId: url.searchParams.get("tenantId"), groupId: url.searchParams.get("groupId") };
}

// Tenant and team per channel from the newest explicit Teams links on the board: a
// teams-thread source key names only the channel and the root message.
function readTeamsIds(db) {
	const ids = new Map();
	const rows = db
		.prepare("SELECT links FROM board_cards WHERE links LIKE '%teams.microsoft.com/l/message/%' ORDER BY updated_at DESC, id DESC LIMIT 50")
		.all();
	for (const row of rows) {
		let links;
		try {
			links = JSON.parse(row.links);
		} catch {
			continue;
		}
		if (!Array.isArray(links)) continue;
		for (const link of links) {
			const m = teamsMessage(link);
			if (m?.tenantId && m.groupId && !ids.has(m.channel)) ids.set(m.channel, { tenantId: m.tenantId, groupId: m.groupId });
		}
	}
	return ids;
}

// Teams thread link: an explicit Teams message link on the card, else one built from its
// teams-thread:<channel>:<root> source key the way `inbox board upsert` builds it.
function linkTeams(row, links, teamsIds) {
	const explicit = links.find((l) => teamsMessage(l) !== null);
	if (explicit) return explicit;
	const m = /^teams-thread:(.+):(\d+)$/.exec(row.source_key ?? "");
	if (!m) return null;
	const [, channel, root] = m;
	const url = new URL(`${TEAMS_MESSAGE_PREFIX}${encodeURIComponent(channel)}/${root}`);
	const ids = teamsIds.get(channel);
	if (ids) {
		url.searchParams.set("tenantId", ids.tenantId);
		url.searchParams.set("groupId", ids.groupId);
	}
	url.searchParams.set("parentMessageId", root);
	return url.toString();
}

function cardOf(row, ctx) {
	const id = Number(row.id);
	const links = jsonArray(row.links, `card #${id} links`, ctx.warnings);
	return {
		id,
		title: row.title,
		kind: kindOf(row.kind),
		status: row.status,
		owner: row.owner ?? null,
		watchers: jsonArray(row.watchers, `card #${id} watchers`, ctx.warnings),
		links,
		summary: row.summary,
		createdBy: row.created_by,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		commentCount: ctx.commentCounts.get(id) ?? 0,
		pending: ctx.pending.get(id) ?? [],
		agent: linkAgent(row, ctx.agents, ctx.caps),
		pr: linkPr(row, links, ctx.prByKey),
		teams: linkTeams(row, links, ctx.teamsIds),
		timeline: ctx.timelines.get(id) ?? [],
		wake: wakeOf(row),
	};
}

// An armed wake: its time is set and the card is neither done nor dismissed.
function wakeOf(row) {
	if (row.wake_at === null || row.status === "done" || row.status === "dismissed") return null;
	return {
		at: row.wake_at,
		cron: row.wake_cron ?? null,
		note: row.wake_note ?? null,
		offsetMin: -new Date(row.wake_at).getTimezoneOffset(),
	};
}

// Watched PRs that are still active: never merged, closed, or unwatched rows.
function monitorPrs(rows) {
	const out = [];
	for (const row of rows) {
		const prState = (row.fields?.prState ?? "").toLowerCase();
		if (row.closed_at !== null || prState === "merged" || prState === "closed") continue;
		out.push({
			...prOf({ repo: row.repo, number: Number(row.number) }, false, row),
			owner: row.owner,
			note: row.note,
			addedAt: row.added_at,
			closedAt: row.closed_at,
		});
	}
	return out;
}

function readCrons(db, tables, warnings) {
	if (!tables.has("schedule_state")) return [];
	const crons = [];
	for (const row of db.prepare("SELECT bot_slug, job, body FROM schedule_state ORDER BY bot_slug, job").all()) {
		let body;
		try {
			body = parseBody(row.body);
		} catch (err) {
			warnings.push({ scope: "board", text: `schedule ${row.bot_slug}/${row.job}: ${errorText(err)}` });
			continue;
		}
		const last = isObject(body.last) ? body.last : {};
		crons.push({
			bot: row.bot_slug,
			job: row.job,
			fires: typeof body.fires === "number" ? body.fires : 0,
			next: typeof body.next_fire === "string" ? body.next_fire : null,
			lastStatus: typeof last.status === "string" ? last.status : null,
			lastAt: typeof last.at === "string" ? last.at : null,
			lastDetail: typeof last.detail === "string" ? firstLine(last.detail) : "",
		});
	}
	return crons;
}

function readBotStats(db, tables) {
	const lastActivityMs = new Map();
	const noteActivity = (slug, rawAt) => {
		if (typeof slug !== "string" || slug === "" || rawAt === null || rawAt === undefined) return;
		const ms = timeMs(rawAt);
		if (!Number.isFinite(ms)) return;
		const prev = lastActivityMs.get(slug);
		if (prev === undefined || ms > prev) lastActivityMs.set(slug, ms);
	};

	if (tables.has("cursors")) {
		for (const row of db.prepare("SELECT bot_slug AS slug, updated_at AS at FROM cursors").all()) {
			noteActivity(row.slug, row.at);
		}
	}
	if (tables.has("board_events")) {
		for (const row of db.prepare("SELECT actor AS slug, MAX(created_at) AS at FROM board_events GROUP BY actor").all()) {
			noteActivity(row.slug, row.at);
		}
	}
	if (tables.has("board_comments")) {
		for (const row of db.prepare("SELECT author AS slug, MAX(created_at) AS at FROM board_comments GROUP BY author").all()) {
			noteActivity(row.slug, row.at);
		}
	}

	const lastActivity = new Map();
	for (const [slug, ms] of lastActivityMs) {
		const iso = isoOrNull(ms);
		if (iso !== null) lastActivity.set(slug, iso);
	}

	const cards = new Map();
	if (tables.has("board_cards")) {
		const rows = db
			.prepare(
				`SELECT owner AS slug, status, COUNT(*) AS n
				 FROM board_cards
				 WHERE owner IS NOT NULL AND owner != '' AND status IN ('open', 'working', 'waiting', 'needs_you')
				 GROUP BY owner, status`,
			)
			.all();
		for (const row of rows) {
			let counts = cards.get(row.slug);
			if (!counts) {
				counts = { active: 0, needsYou: 0, waiting: 0 };
				cards.set(row.slug, counts);
			}
			const n = Number(row.n);
			counts.active += n;
			if (row.status === "needs_you") counts.needsYou += n;
			if (row.status === "waiting") counts.waiting += n;
		}
	}

	const pendingWakes = new Map();
	if (tables.has("board_wakes")) {
		const rows = db
			.prepare(
				`SELECT target_bot AS slug, COUNT(*) AS n
				 FROM board_wakes
				 WHERE delivered_at IS NULL
				 GROUP BY target_bot`,
			)
			.all();
		for (const row of rows) {
			if (typeof row.slug === "string" && row.slug !== "") {
				pendingWakes.set(row.slug, Number(row.n));
			}
		}
	}

	return { lastActivity, cards, pendingWakes };
}

function readRows(db, tables, caps, warnings, now) {
	const counts = readCounts(db, tables, caps);
	const cardRows = db.prepare(cardRowsSql(caps)).all();
	const ids = cardRows.map((row) => Number(row.id));
	const agents = readAgents(db, tables, warnings);
	const prRows = readPrRows(db, tables, caps);
	const ctx = {
		agents,
		caps,
		warnings,
		prByKey: indexPrRows(prRows),
		teamsIds: readTeamsIds(db),
		commentCounts: readCommentCounts(db, tables, ids),
		pending: readPending(db, tables, ids),
		timelines: readTimelines(db, tables, ids, warnings),
	};
	return {
		counts,
		cards: cardRows.map((row) => cardOf(row, ctx)),
		monitors: {
			agents: agents.map((a) => ({ ...a, goal: cutChars(firstLine(a.goal), GOAL_CHARS) })),
			prs: monitorPrs(prRows),
			crons: readCrons(db, tables, warnings),
		},
		botStats: readBotStats(db, tables),
	};
}

function readBoard(boardPath, warnings, now) {
	const missing = (schema) => ({
		board: { path: boardPath, state: "missing", error: null, schema, caps: noCaps() },
		counts: emptyCounts(),
		cards: [],
		monitors: emptyMonitors(),
		botStats: emptyBotStats(),
	});
	if (!fs.existsSync(boardPath)) return missing(null);

	let db;
	let schema = null;
	let caps = noCaps();
	try {
		db = new DatabaseSync(boardPath, { readOnly: true });
		db.exec("PRAGMA busy_timeout = 2000");
		schema = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
		if (schema === 0) return missing(0);
		if (schema > 4) {
			warnings.push({ scope: "board", text: `Newer board schema v${schema} (expected v4)` });
		}

		const detected = readSchema(db);
		caps = detected.caps;
		db.exec("BEGIN");
		try {
			const rows = readRows(db, detected.tables, caps, warnings, now);
			db.exec("COMMIT");
			return { board: { path: boardPath, state: "ok", error: null, schema, caps }, ...rows };
		} catch (err) {
			try {
				db.exec("ROLLBACK");
			} catch {
				// Ignore rollback failure on failed read transaction
			}
			throw err;
		}
	} catch (err) {
		const msg = errorText(err);
		warnings.push({ scope: "board", text: msg });
		return {
			board: { path: boardPath, state: "error", error: msg, schema, caps },
			counts: emptyCounts(),
			cards: [],
			monitors: emptyMonitors(),
			botStats: emptyBotStats(),
		};
	} finally {
		if (db) {
			try {
				db.close();
			} catch {
				// Ignore close errors
			}
		}
	}
}

export function buildSnapshot(opts = {}) {
	const botsDir = opts.botsDir ?? defaultBotsDir();
	const peersDir = opts.peersDir ?? defaultPeersDir();
	const warnings = [];
	const now = Date.now();
	const rawBots = readBotsAndPeers(botsDir, peersDir, warnings);
	const boardPath = path.join(botsDir, "wayne-bot.sqlite");
	const { board, counts, cards, monitors, botStats } = readBoard(boardPath, warnings, now);
	const bots = rawBots.map((bot) => ({
		...bot,
		lastActivity: botStats.lastActivity.get(bot.slug) ?? null,
		cards: botStats.cards.get(bot.slug) ?? { active: 0, needsYou: 0, waiting: 0 },
		pendingWakes: botStats.pendingWakes.get(bot.slug) ?? 0,
	}));
	return {
		v: 2,
		at: new Date(now).toISOString(),
		board,
		counts,
		cards,
		monitors,
		bots,
		warnings,
	};
}
