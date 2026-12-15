--!strict
-- The pure model of the board plugin: filters, counts, widget and hover-card copy,
-- mutation argv, result parsing, dock notices, key legend, comment paging, age and
-- backoff helpers. Everything here is a function of plain tables; no `tern.*` calls.

local model = {}

export type Status = "open" | "working" | "waiting" | "needs_you" | "done" | "dismissed"
export type Kind = "work" | "decision" | "alert" | "review" | "routine"
export type Scope = "active" | "needs_you" | "open" | "working" | "waiting" | "done" | "dismissed" | "all"
export type Owner = "any" | "none" | string

export type Agent = {
	bot: string,
	name: string,
	host: string,
	mux: string,
	pane: string?,
	phase: string,
	phaseAt: string?,
	since: string?,
	goal: string,
	result: string?,
	inferred: boolean,
}

export type Pr = {
	repo: string,
	number: number,
	url: string,
	prState: string?,
	ciState: string?,
	reviewVerdict: string?,
	headSha: string?,
	syncedAt: string?,
	watched: boolean,
	inferred: boolean,
}

export type TimelineEntry = {
	type: string,
	id: number,
	at: string,
	actor: string,
	kind: string?,
	text: string,
	mentions: { string },
}

export type Card = {
	id: number,
	title: string,
	kind: Kind,
	status: string,
	owner: string?,
	watchers: { string },
	links: { string },
	summary: string,
	createdBy: string,
	createdAt: string,
	updatedAt: string,
	commentCount: number,
	pending: { { bot: string, eventId: number, kind: string, actor: string, at: string } },
	agent: Agent?,
	pr: Pr?,
	teams: string?,
	wake: WakeSchedule?,
	timeline: { TimelineEntry },
}

-- `at` is the UTC instant as ISO-8601 with seconds; `offsetMin` is the snapshot's UTC offset.
export type WakeSchedule = { at: string, cron: string?, note: string?, offsetMin: number }

export type Span = { t: string, s: string?, href: string? }

export type JumpParams = { pane: string?, host: string, mux: string, name: string }

export type Host = {
	id: number,
	name: string,
	kind: string?,
	address: string?,
	state: string,
	current: boolean,
	panes: { number },
}

export type JumpAction =
	{ kind: "focus", host: number, switch: boolean, pane: number? }
	| { kind: "terminal", host: number, command: string }
	| { kind: "toast", text: string }

export type Bot = {
	slug: string,
	name: string,
	role: string?,
	enabled: boolean,
	presence: string,
	peer: { pid: number, sessionId: string, cwd: string, updatedAt: string }?,
	onlineSince: string?,
	lastActivity: string?,
	cards: { active: number, needsYou: number?, waiting: number? }?,
	pendingWakes: number?,
}

export type SortKey = "updated" | "created" | "status" | "kind" | "id"

export type BotRow = {
	title: string,
	meta: string,
	counts: string?,
	wakes: number,
}

export type BotMutationResult =
	{ ok: true, head: string }
	| { ok: false, error: string }

export type Snapshot = {
	v: number,
	at: string,
	board: {
		path: string,
		state: string,
		error: string?,
		schema: number?,
		caps: { kind: boolean, dismissed: boolean, needsYou: boolean?, agentName: boolean, prRef: boolean, prLive: boolean },
	},
	counts: {
		open: number,
		working: number,
		waiting: number,
		needs_you: number?,
		done: number,
		dismissed: number,
		pendingWakes: number,
		kinds: { [string]: number },
	},
	cards: { Card },
	monitors: { agents: { Agent }, prs: { any }, crons: { any } },
	bots: { Bot },
	warnings: { { scope: string, text: string } },
}

export type WidgetCardRow = {
	id: string?,
	label: string?,
	text: string,
	tone: string?,
	actions: { { id: string, label: string } }?,
}

export type WidgetView = {
	text: string,
	tone: string?,
	title: string?,
	command: string?,
	card: { WidgetCardRow }?,
}

export type Wake = { bot: string, state: string }

export type MutationResult =
	{ ok: true, head: string, wakes: { Wake }, ignored: { string }, wakeLine: string? }
	| { ok: false, error: string }

export type Notice = { text: string, tone: string?, sticky: boolean }

local WIDGET_COMMAND = "plugin.tern-wayne-bot.toggle"
local JUMP_SCHEME = "tern-wayne-bot"
local MAX_ROWS = 32
local MAX_TEXT = 200
local MAX_CARD_ROWS = 8
local PAGE_SIZE = 20

local ACTIVE: { [string]: boolean } = { open = true, working = true, waiting = true, needs_you = true }

-- Cards passing the kind, scope and owner filters, in the input order. Scope `active` is
-- open, working, waiting and needs_you; `dismissed` and `done` keep only their status. Owner `none`
-- matches cards without an owner.
function model.visible(cards: { Card }, kind: Kind | "all", scope: Scope, owner: Owner): { Card }
	local out: { Card } = {}
	for i = 1, #cards do
		local c = cards[i]
		local kindOk = kind == "all" or c.kind == kind
		local scopeOk = if scope == "all" then true elseif scope == "active" then ACTIVE[c.status] == true else c.status == scope
		-- `none` means unassigned, not a bot whose slug is "none".
		local ownerOk = if owner == "any" then true elseif owner == "none" then c.owner == nil else c.owner == owner
		if kindOk and scopeOk and ownerOk then
			out[#out + 1] = c
		end
	end
	return out
end

-- Card counts per kind, from the snapshot's whole-file counts.
function model.kindCounts(snap: Snapshot): { [string]: number }
	return snap.counts.kinds
end

-- The dismiss button's label: Restore for a dismissed card, Reject for a decision, else Ignore.
function model.dismissLabel(card: Card): "Reject" | "Ignore" | "Restore"
	if card.status == "dismissed" then
		return "Restore"
	end
	if card.kind == "decision" then
		return "Reject"
	end
	return "Ignore"
end

-- Bots with presence `online`, and all bots.
function model.onlineCounts(bots: { Bot }): (number, number)
	local on, total = 0, 0
	for i = 1, #bots do
		total += 1
		if bots[i].presence == "online" then
			on += 1
		end
	end
	return on, total
end

-- The widget's view: text and tone per the design's widget table, always carrying the
-- toggle command. `health` is the feed's (`starting`, `live`, `stale`, `error`); `err`
-- is the feed's error text for the tooltip. A `stale` feed keeps known cards; an
-- `error` feed has none, unless a snapshot with cards is still the latest.
function model.widget(snap: Snapshot?, health: string, err: string?): WidgetView
	if snap == nil then
		if health == "error" then
			return { text = "Board error", tone = "error", title = err, command = WIDGET_COMMAND }
		end
		return { text = "Board", tone = "muted", command = WIDGET_COMMAND }
	end

	local c = snap.counts
	local needsYou = c.needs_you or 0
	local active = c.open + c.working + c.waiting + needsYou
	local boundLive: { [string]: boolean } = {}
	local asking = 0
	local alert = false
	for i = 1, #snap.cards do
		local card = snap.cards[i]
		if card.kind == "alert" and ACTIVE[card.status] == true then
			alert = true
		end
		if card.agent ~= nil and ACTIVE[card.status] == true then
			boundLive[card.agent.bot .. "\0" .. card.agent.name] = true
		end
	end
	if snap.monitors ~= nil and snap.monitors.agents ~= nil then
		for i = 1, #snap.monitors.agents do
			local a = snap.monitors.agents[i]
			if a.phase == "asking" and not boundLive[a.bot .. "\0" .. a.name] then
				asking += 1
			end
		end
	end
	local on, total = model.onlineCounts(snap.bots)

	if health == "stale" or health == "error" then
		return {
			text = `Board offline · {on}/{total} bots`,
			tone = "error",
			title = err,
			command = WIDGET_COMMAND,
		}
	end
	if snap.board.state == "missing" then
		return { text = `No board · {on}/{total} bots`, tone = "muted", command = WIDGET_COMMAND }
	end

	local parts: { string } = { `{active} active` }
	if needsYou > 0 then
		parts[#parts + 1] = `{needsYou} need you`
	end
	if asking > 0 then
		parts[#parts + 1] = `{asking} asking`
	end
	parts[#parts + 1] = `{on}/{total} bots`

	local tone: string? = nil
	if alert then
		tone = "error"
	elseif needsYou > 0 or asking > 0 then
		tone = "warn"
	end
	return { text = table.concat(parts, " · "), tone = tone, command = WIDGET_COMMAND }
end

-- `text` cut to `max` characters, the last one an ellipsis when cut.
local function clip(text: string, max: number): string
	local length = utf8.len(text)
	if length == nil then -- not UTF-8: count bytes
		return if #text <= max then text else string.sub(text, 1, max - 1) .. "…"
	end
	if length <= max then
		return text
	end
	local cut = utf8.offset(text, max) or (#text + 1)
	return string.sub(text, 1, cut - 1) .. "…"
end

-- The hover card's rows, in the design's order, within Tern's card bounds
-- (at most 32 rows, at most 200 characters of text each). Tern shrinks the label column
-- when any row's text is long, so a long row carries no label and the whole line is text.
-- A short row keeps a label of ≤7 characters.
function model.hoverCard(snap: Snapshot?, health: string, err: string?): { WidgetCardRow }
	local rows: { WidgetCardRow } = {}

	if snap == nil or snap.board.state == "missing" then
		rows[#rows + 1] = {
			id = "cards",
			label = "Cards",
			text = "No board yet",
			actions = { { id = "refresh", label = "Refresh" } },
		}
	else
		local c = snap.counts
		local needsYou = c.needs_you or 0
		rows[#rows + 1] = {
			id = "cards",
			text = `{needsYou} need you · {c.open} open · {c.working} working · {c.waiting} waiting · {c.done} done`,
			actions = { { id = "refresh", label = "Refresh" } },
		}
		if c.pendingWakes > 0 then
			rows[#rows + 1] = { id = "wakes", label = "Wakes", text = `{c.pendingWakes} pending` }
		end

		-- Up to 8 card rows: needs_you cards first, then alert, then working ones; a card
		-- appears once.
		local shown = 0
		local picked: { [number]: boolean } = {}
		for pass = 1, 3 do
			for i = 1, #snap.cards do
				if shown >= MAX_CARD_ROWS then
					break
				end
				local card = snap.cards[i]
				local wanted: boolean
				if pass == 1 then
					wanted = card.status == "needs_you"
				elseif pass == 2 then
					wanted = card.kind == "alert" and ACTIVE[card.status] == true
				else
					wanted = card.status == "working"
				end
				if wanted and not picked[i] then
					picked[i] = true
					shown += 1
					local st = if card.status == "needs_you" then "needs you" else card.status
					local text = `#{card.id} {st} · {card.title}`
					if card.owner ~= nil then
						text ..= ` · @{card.owner}`
					end
					rows[#rows + 1] = { text = clip(text, MAX_TEXT) }
				end
			end
		end

		for i = 1, #snap.cards do
			local card = snap.cards[i]
			if card.agent ~= nil and card.agent.phase == "asking" then
				rows[#rows + 1] = { text = clip(`asking · {card.agent.name} · {card.agent.bot}`, MAX_TEXT) }
			end
		end
		for i = 1, #snap.cards do
			local card = snap.cards[i]
			if card.pr ~= nil and card.pr.ciState == "failure" then
				local repo = string.match(card.pr.repo, "([^/]+)$") or card.pr.repo
				rows[#rows + 1] = { text = clip(`CI ✕ {repo}#{card.pr.number} · {card.title}`, MAX_TEXT) }
			end
		end
		for i = 1, #snap.warnings do
			local w = snap.warnings[i]
			rows[#rows + 1] = { text = clip(`{w.scope}: {w.text}`, MAX_TEXT), tone = "warn" }
		end
	end

	-- Bots are known with or without a board; a peer record without a profile can lack a
	-- name, and the slug always exists.
	if snap ~= nil then
		for i = 1, #snap.bots do
			local bot = snap.bots[i]
			local name = if bot.name ~= nil then bot.name else bot.slug
			rows[#rows + 1] = { label = bot.presence, text = clip(name, MAX_TEXT) }
		end
	end

	if err ~= nil and err ~= "" then
		rows[#rows + 1] = { label = "Error", text = clip(err, MAX_TEXT), tone = "error" }
	end

	local out: { WidgetCardRow } = {}
	for i = 1, math.min(#rows, MAX_ROWS) do
		out[i] = rows[i]
	end
	return out
end

-- The bin/board executable: `$WAYNE_BOARD_BIN`, else under `$WAYNE_SKILLS_DIR`, else
-- under `$HOME`.
function model.boardBin(getenv: (string) -> string?): string
	local explicit = getenv("WAYNE_BOARD_BIN")
	if explicit ~= nil and explicit ~= "" then
		return explicit
	end
	local skills = getenv("WAYNE_SKILLS_DIR")
	if skills ~= nil and skills ~= "" then
		return skills .. "/pi-config/extensions/wayne-bot/bin/board"
	end
	return (getenv("HOME") or "") .. "/wayne-skills/pi-config/extensions/wayne-bot/bin/board"
end

-- True when `version` (like "v22.22.1") is at least `major.minor`.
local function versionAtLeast(version: string, major: number, minor: number): boolean
	local s = string.gsub(string.gsub(version, "^[%s]+", ""), "^v", "")
	s = string.gsub(s, "[^0-9%.].*$", "") -- drop everything after the digits and dots
	local ma, mi = 0, 0
	local i = 0
	for piece in string.gmatch(s, "[0-9]+") do
		i += 1
		if i == 1 then
			ma = tonumber(piece) :: number
		elseif i == 2 then
			mi = tonumber(piece) :: number
			break
		end
	end
	if ma ~= major then
		return ma > major
	end
	return mi >= minor
end

-- The first candidate whose Node is at least 22.13, in the given priority order.
function model.pickNode(candidates: { { path: string, version: string } }): string?
	for i = 1, #candidates do
		local c = candidates[i]
		if versionAtLeast(c.version, 22, 13) then
			return c.path
		end
	end
	return nil
end

function model.statusArgv(bin: string, id: number, status: Status): { string }
	return { bin, "update", tostring(id), "--status", status }
end

-- The body is one argv entry after the `--` separator, so the CLI stores it unchanged.
function model.commentArgv(bin: string, id: number, body: string): { string }
	return { bin, "comment", tostring(id), "--", body }
end

local function firstLine(s: string): string
	return string.match(s, "^([^\r\n]*)") or ""
end

-- Maps a finished `tern.process.run` result: exit 0 into the head line, wakes and
-- ignored mentions; a timeout or another exit into the error text.
function model.parseResult(status: number, stdout: string, stderr: string, timedOut: boolean): MutationResult
	if timedOut then
		return { ok = false, error = "Board command timed out after 10s" }
	end
	if status == 0 then
		local wakes: { Wake } = {}
		local ignored: { string } = {}
		local wakeLine: string? = nil
		for line in string.gmatch(stdout, "[^\r\n]+") do
			local bot, state = string.match(line, "^wake ([a-z][a-z0-9-]*): (.+)$")
			local slug = string.match(line, "^ignored @(%S+) %(not a bot%)$")
			local at = string.match(line, "^wake (%d%d%d%d%-%d%d%-%d%d %d%d:%d%d)")
			if bot ~= nil then
				wakes[#wakes + 1] = { bot = bot, state = state }
			elseif slug ~= nil then
				ignored[#ignored + 1] = slug
			elseif at ~= nil then
				wakeLine = at
			elseif string.match(line, "^wake cleared$") ~= nil then
				wakeLine = "cleared"
			end
		end
		return { ok = true, head = firstLine(stdout), wakes = wakes, ignored = ignored, wakeLine = wakeLine }
	end
	for line in string.gmatch(stderr, "[^\r\n]+") do
		local msg = string.match(line, "^Error:%s*(.+)$")
		if msg ~= nil then
			return { ok = false, error = msg }
		end
	end
	local first = firstLine(stderr)
	if first ~= "" then
		return { ok = false, error = first }
	end
	return { ok = false, error = `Board command failed (exit {status})` }
end

-- The one dock notice for a finished mutation. `kind` is "status", "comment" or "wake";
-- `status` is the new status for a status change. Success clears after 6 s; an ignored
-- mention or a failure stays until the next action.
function model.notice(kind: string, id: number, status: string?, result: MutationResult): Notice
	if kind == "wake" then
		if not result.ok then
			return { text = `#{id} wake failed: {result.error}`, tone = "error", sticky = true }
		end
		if result.wakeLine == nil then
			error(`wake command for #{id} printed no wake line`)
		end
		local text = if result.wakeLine == "cleared" then `#{id} wake cleared` else `#{id} wake set for {result.wakeLine}`
		return { text = text, sticky = false }
	end
	if not result.ok then
		local prefix = if kind == "status" then `#{id} update failed` else `#{id} comment failed`
		return { text = `{prefix}: {result.error}`, tone = "error", sticky = true }
	end

	local parts = { if kind == "status" then `#{id} → {status}` else `Commented on #{id}` }
	-- One `woke` segment for every delivered bot, in delivery order. Each
	-- non-delivered wake stays its own `· <slug> queued (<why>)` segment.
	local delivered: { string } = {}
	local queued: { string } = {}
	for i = 1, #result.wakes do
		local w = result.wakes[i]
		if w.state == "delivered" then
			delivered[#delivered + 1] = w.bot
		else
			queued[#queued + 1] = `{w.bot} {w.state}`
		end
	end
	if #delivered > 0 then
		parts[#parts + 1] = `woke {table.concat(delivered, ", ")}`
	end
	for i = 1, #queued do
		parts[#parts + 1] = queued[i]
	end

	local tone: string? = nil
	local sticky = false
	if #result.ignored > 0 then
		for i = 1, #result.ignored do
			parts[#parts + 1] = `Not a bot: @{result.ignored[i]}`
		end
		tone = "warn"
		sticky = true
	end

	return { text = table.concat(parts, " · "), tone = tone, sticky = sticky }
end

-- The dock's key legend for a mode, at most five keys. A notice replaces it; the model
-- does not know about notices.
function model.legend(mode: string, hasBoard: boolean, hasRows: boolean, hasNeedsYou: boolean?): string
	if mode == "drawer" then
		local range = if hasNeedsYou == false then "1-4" else "1-5"
		return `Esc close · {range} status · x dismiss · c comment · w wake`
	elseif mode == "composer" then
		return "Enter send · Esc close"
	elseif mode == "botconfirm" then
		return "Enter delete · Esc cancel"
	elseif mode == "botform" then
		return "Tab next · Enter submit · Esc cancel"
	elseif mode == "wakeEdit" then
		return "Tab next · Enter save · Esc cancel"
	elseif mode == "monitors" then
		return "1-3 tab · ↑↓ select · Enter open"
	elseif mode == "bots" then
		if hasRows then
			return "↑↓ select · n new · e edit · d toggle · g jump"
		end
		return "n new · Tab tabs · r refresh"
	end
	if not hasBoard then
		return "Tab tabs · r refresh"
	end
	if hasRows then
		return "↑↓ select · Enter open · f kind · s scope · o owner"
	end
	return "f kind · s scope · o owner · Tab tabs · r refresh"
end

-- Days since 1970-01-01 for a proleptic Gregorian date (Hinnant's algorithm), so the
-- epoch is timezone-free.
local function daysFromCivil(y: number, m: number, d: number): number
	y -= if m <= 2 then 1 else 0
	local era = math.floor(y / 400)
	local yoe = y - era * 400
	local doy = math.floor((153 * (m + if m > 2 then -3 else 9) + 2) / 5) + d - 1
	local doe = yoe * 365 + math.floor(yoe / 4) - math.floor(yoe / 100) + doy
	return era * 146097 + doe - 719468
end

local function isoEpoch(iso: string): number?
	local y, mo, d, h, mi, s = string.match(iso, "^(%d+)%-(%d+)%-(%d+)[Tt ]+(%d+):(%d+):(%d+)")
	if y == nil then
		return nil
	end
	return daysFromCivil(tonumber(y) :: number, tonumber(mo) :: number, tonumber(d) :: number) * 86400
		+ (tonumber(h) :: number) * 3600
		+ (tonumber(mi) :: number) * 60
		+ (tonumber(s) :: number)
end

-- The age of an ISO timestamp ("2026-12-09T15:30:00.000Z") against `nowEpoch` seconds.
function model.ago(iso: string, nowEpoch: number): string
	local epoch = isoEpoch(iso)
	if epoch == nil then
		return "—"
	end
	local delta = nowEpoch - epoch
	if delta < 0 then
		delta = 0
	end
	if delta < 60 then
		return "just now"
	elseif delta < 3600 then
		return `{math.floor(delta / 60)}m ago`
	elseif delta < 86400 then
		return `{math.floor(delta / 3600)}h ago`
	end
	return `{math.floor(delta / 86400)}d ago`
end

-- Civil (year, month, day) of a day count since 1970-01-01: the inverse of daysFromCivil.
local function civilFromDays(days: number): (number, number, number)
	local z = days + 719468
	local era = math.floor(z / 146097)
	local doe = z - era * 146097
	local yoe = math.floor((doe - math.floor(doe / 1460) + math.floor(doe / 36524) - math.floor(doe / 146096)) / 365)
	local doy = doe - (365 * yoe + math.floor(yoe / 4) - math.floor(yoe / 100))
	local mp = math.floor((5 * doy + 2) / 153)
	local d = doy - math.floor((153 * mp + 2) / 5) + 1
	local m = if mp < 10 then mp + 3 else mp - 9
	return yoe + era * 400 + (if m <= 2 then 1 else 0), m, d
end

local WEEKDAYS = { "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" }
local MONTHS = { "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec" }

-- The wall clock of `epoch` at the offset: its day count since 1970-01-01 and the seconds
-- into that day.
local function localDay(epoch: number, offsetMin: number): (number, number)
	local shifted = epoch + offsetMin * 60
	local days = math.floor(shifted / 86400)
	return days, shifted - days * 86400
end

local function wakeEpoch(wake: WakeSchedule): number
	local epoch = isoEpoch(wake.at)
	if epoch == nil then
		error(`wake time is not ISO-8601 with seconds: {wake.at}`)
	end
	return epoch
end

local function clock(secOfDay: number): string
	return string.format("%02d:%02d", math.floor(secOfDay / 3600), math.floor((secOfDay % 3600) / 60))
end

-- The wake time as the card shows it: `HH:MM` on the same local day, `Ddd HH:MM` one to
-- six days ahead, else `Mon D`.
function model.wakeLabel(wake: WakeSchedule, nowEpoch: number): string
	local wakeDay, secOfDay = localDay(wakeEpoch(wake), wake.offsetMin)
	local nowDay = localDay(nowEpoch, wake.offsetMin)
	local ahead = wakeDay - nowDay
	if ahead == 0 then
		return clock(secOfDay)
	elseif ahead > 0 and ahead <= 6 then
		return `{WEEKDAYS[(wakeDay + 4) % 7 + 1]} {clock(secOfDay)}`
	end
	local _, m, d = civilFromDays(wakeDay)
	return `{MONTHS[m]} {d}`
end

-- `↻` marks a recurring wake, `⏰` a one-shot one.
function model.wakeBadge(wake: WakeSchedule, nowEpoch: number): string
	local icon = if wake.cron ~= nil then "↻ " else "⏰ "
	return icon .. model.wakeLabel(wake, nowEpoch)
end

-- The editor's prefill: the wake's local `YYYY-MM-DD HH:MM`.
function model.wakeStamp(wake: WakeSchedule): string
	local days, secOfDay = localDay(wakeEpoch(wake), wake.offsetMin)
	local y, m, d = civilFromDays(days)
	return string.format("%04d-%02d-%02d %s", y, m, d, clock(secOfDay))
end

-- Five whitespace-separated fields are a cron expression; anything else is a time.
function model.wakeArgv(bin: string, id: number, text: string, note: string?): { string }
	local trimmed = string.match(text, "^%s*(.-)%s*$") or ""
	local fields = 0
	for _ in string.gmatch(trimmed, "%S+") do
		fields += 1
	end
	local flag = if fields == 5 then "--wake-cron" else "--wake-at"
	if note == nil then
		return { bin, "update", flag, trimmed, "--", tostring(id) }
	end
	return { bin, "update", flag, trimmed, "--wake-note", note, "--", tostring(id) }
end

function model.wakeClearArgv(bin: string, id: number): { string }
	return { bin, "update", "--wake-clear", "--", tostring(id) }
end

-- The reader respawn delay: 2, 4, 8, 16, 30, 30… seconds.
function model.backoff(attempt: number): number
	local n = math.max(attempt, 1)
	return math.min(2 ^ n, 30)
end

-- The attempt counter after a reader event: an exit raises it, a good snapshot resets it.
function model.nextAttempt(attempt: number, event: string): number
	if event == "snapshot" then
		return 0
	end
	return attempt + 1
end

-- How many pages `n` comments fill; zero comments fill none.
function model.pageCount(n: number): number
	return math.ceil(n / PAGE_SIZE)
end

-- The newest `min(#timeline, 20 * (k + 1))` entries, newest first. `Load older` grows the
-- window cumulatively, so page `k` is the window after `k` presses.
function model.page(timeline: { TimelineEntry }, k: number): { TimelineEntry }
	local n = #timeline
	local shown = math.min(n, PAGE_SIZE * (k + 1))
	local out: { TimelineEntry } = {}
	for i = 1, shown do
		out[i] = timeline[n + 1 - i]
	end
	return out
end

-- The `tern-wayne-bot://jump` URL for an agent: every value percent-encoded, `pane` omitted when nil.
local function percentEncode(s: string): string
	return (string.gsub(s, "[^%w%-%._~]", function(c)
		return string.format("%%%02X", string.byte(c))
	end))
end

local function percentDecode(s: string): string
	return (string.gsub(string.gsub(s, "+", " "), "%%(%x%x)", function(h)
		return string.char(tonumber(h, 16) :: number)
	end))
end

function model.jumpUrl(agent: JumpParams): string
	local parts: { string } = {}
	if agent.pane ~= nil then
		parts[#parts + 1] = "pane=" .. percentEncode(agent.pane)
	end
	parts[#parts + 1] = "host=" .. percentEncode(agent.host)
	parts[#parts + 1] = "mux=" .. percentEncode(agent.mux)
	parts[#parts + 1] = "name=" .. percentEncode(agent.name)
	return `{JUMP_SCHEME}://jump?{table.concat(parts, "&")}`
end

-- The parameters of a jump URL; nil for another scheme, another path, or a malformed query.
function model.parseJumpUrl(url: string): JumpParams?
	local scheme = (string.gsub(JUMP_SCHEME, "%-", "%%-"))
	local query = string.match(url, "^" .. scheme .. "://jump%?(.*)$")
	if query == nil then
		return nil
	end
	local values: { [string]: string } = {}
	for pair in string.gmatch(query, "[^&]+") do
		local key, value = string.match(pair, "^([^=]+)=(.*)$")
		if key == nil then
			return nil
		end
		values[key] = percentDecode(value)
	end
	if values.host == nil or values.mux == nil or values.name == nil then
		return nil
	end
	-- An empty pane param is no pane at all: the plan's rules key on pane ~= nil.
	local pane: string? = values.pane
	if pane == "" then
		pane = nil
	end
	return { pane = pane, host = values.host, mux = values.mux, name = values.name }
end

-- Wraps `s` in single quotes for `sh`; an embedded quote closes, escapes and reopens.
local function shellQuote(s: string): string
	return "'" .. (string.gsub(s, "'", "'\\''")) .. "'"
end

-- The numeric pane id of a pane string, when it is all digits; tmux targets are not.
local function numericPane(pane: string?): number?
	if pane == nil or string.match(pane, "^%d+$") == nil then
		return nil
	end
	return tonumber(pane)
end

-- A jump names the pane by the id its host's daemon gave it (`TERN_PANE`). A window
-- lists a local pane by that id, but a remote one by a window id that keeps the host's
-- slot in its top bits and packs the daemon's `session << 32 | n` as `session << 24 | n`.
local TWO20 = 1048576
local TWO24 = 16777216
local TWO32 = 4294967296

-- The daemon pane id a remote host's window pane id stands for.
function model.daemonPane(windowPane: number): number
	return (math.floor(windowPane / TWO24) % TWO20) * TWO32 + windowPane % TWO24
end

-- The window id of daemon pane `pane` among the panes `h` lists: the same id, or on a
-- remote host the id that unpacks to it. Only listed panes match, so an id this window
-- doesn't show never focuses another pane.
local function paneOn(h: Host, pane: number): number?
	for j = 1, #h.panes do
		local w = h.panes[j]
		if w == pane or (h.kind == "remote" and model.daemonPane(w) == pane) then
			return w
		end
	end
	return nil
end

-- The host whose `panes` lists the numeric pane, else the current host.
local function boardHost(hosts: { Host }, linkPane: number?): Host?
	for i = 1, #hosts do
		if linkPane ~= nil then
			for j = 1, #hosts[i].panes do
				if hosts[i].panes[j] == linkPane then
					return hosts[i]
				end
			end
		end
	end
	for i = 1, #hosts do
		if hosts[i].current then
			return hosts[i]
		end
	end
	return nil
end

-- A host's address with any leading `user@` and trailing `:port` stripped.
local function bareAddress(address: string?): string?
	if address == nil then
		return nil
	end
	local host = string.match(address, "^[^@]*@(.+)$") or address
	return string.match(host, "^(.+):%d+$") or host
end

-- The first matching action for a jump, per the design's six rules. A tmux target
-- passes through unchanged; only an all-digit pane gets a numeric id. A hostile
-- host field must never reach a command line, and only a Tern pane id may focus a
-- pane by number; a tmux pane id belongs to tmux, not to the local Tern panes.
function model.jumpPlan(p: JumpParams, hosts: { Host }, linkPane: number?): JumpAction
	if p.host == "" or string.sub(p.host, 1, 1) == "-" then
		return { kind = "toast", text = "Can't jump: bad host" }
	end
	local pane = numericPane(p.pane)
	local board = boardHost(hosts, linkPane)
	local boardId = if board ~= nil then board.id else 0

	-- 1. The board's own host, when the jump names local and lists the pane there.
	if p.mux == "tern" and p.host == "local" and pane ~= nil and board ~= nil then
		local w = paneOn(board, pane)
		if w ~= nil then
			return { kind = "focus", host = board.id, switch = not board.current, pane = w }
		end
	end

	-- 2. Any other host listing the numeric pane.
	if p.mux == "tern" and pane ~= nil then
		for i = 1, #hosts do
			local h = hosts[i]
			local w = paneOn(h, pane)
			if w ~= nil then
				return { kind = "focus", host = h.id, switch = not h.current, pane = w }
			end
		end
	end

	-- 3. A connected host named by the jump, by name or by address, comparing with
	-- `user@` and `:port` stripped from both sides. A tmux jump is not one (it must
	-- fall through to rule 4 and attach), and non-tern mux never focuses a pane id.
	-- A Tern pane rule 2 didn't find is gone: switching to its host would only show
	-- whatever that host showed last.
	if p.mux ~= "tmux" then
		local bare = bareAddress(p.host)
		for i = 1, #hosts do
			local h = hosts[i]
			if h.state == "connected" and (bareAddress(h.address) == bare or bareAddress(h.name) == bare) then
				if p.mux == "tern" and pane ~= nil then
					return { kind = "toast", text = `Pane closed ({p.name})` }
				end
				return { kind = "focus", host = h.id, switch = not h.current, pane = nil }
			end
		end
	end

	-- 4. A tmux session: attach on the board's host, directly when local, else over
	-- ssh. `--` ends ssh's option parsing so a host can never read as an option.
	if p.mux == "tmux" and p.pane ~= nil then
		local command: string
		if p.host == "local" then
			command = `tmux attach -t {shellQuote(p.pane)}`
		else
			command = `ssh -t -- {shellQuote(p.host)} {shellQuote("tmux attach -t " .. shellQuote(p.pane))}`
		end
		return { kind = "terminal", host = boardId, command = command }
	end

	-- 5. Any other remote host: open a shell on it from the board's host.
	if p.host ~= "local" then
		return { kind = "terminal", host = boardId, command = `ssh -t -- {shellQuote(p.host)}` }
	end

	-- 6. A local pane that is gone.
	return { kind = "toast", text = `Pane closed ({p.name})` }
end

-- Mention marks for the `md` node's `marks` prop: an accent span for every known bot
-- slug (enabled or not) that occurs in `text` as a whole token, plus a plain span for
-- every `@token` that is not a slug but starts with one (e.g. `@atlaso` with bot
-- `atlas`). Tern's `marks` match literal text with earliest-then-longest precedence,
-- so the plain span keeps an extending token from being chipped as the shorter accent
-- mark. A token is `@` followed by `[a-z0-9-]+`, not preceded by a letter or digit.
function model.mentionMarks(bots: { Bot }, text: string): { Span }
	local slugs: { [string]: boolean } = {}
	for i = 1, #bots do
		slugs[bots[i].slug] = true
	end
	local out: { Span } = {}
	local seen: { [string]: boolean } = {}
	for pos, token in string.gmatch(text, "()@([a-z0-9-]+)") do
		if pos == 1 or string.match(string.sub(text, pos - 1, pos - 1), "[%a%d]") == nil then
			local t = "@" .. token
			if not seen[t] then
				seen[t] = true
				if slugs[token] then
					out[#out + 1] = { t = t, s = "accent" }
				else
					for slug in pairs(slugs) do
						if string.sub(token, 1, #slug) == slug then
							out[#out + 1] = { t = t }
							break
						end
					end
				end
			end
		end
	end
	return out
end

model.SORTS = { "updated", "created", "status", "kind", "id" }

local SORT_STATUS_RANK: { [string]: number } = {
	needs_you = 1,
	working = 2,
	open = 3,
	waiting = 4,
	done = 5,
	dismissed = 6,
}

local SORT_KIND_RANK: { [string]: number } = {
	alert = 1,
	decision = 2,
	review = 3,
	work = 4,
	routine = 5,
}

-- Stable card sort. `needs_you` is pinned first under every sort key; `updated`/`created`
-- newest first; `status` needs_you, working, open, waiting, done, dismissed; `kind`
-- alert, decision, review, work, routine; `id` descending; ties by updatedAt desc then
-- id desc, then original input order.
function model.sortCards(cards: { Card }, key: SortKey | string): { Card }
	local indexed: { { card: Card, idx: number } } = {}
	for i = 1, #cards do
		indexed[i] = { card = cards[i], idx = i }
	end

	local function cmpTie(a: { card: Card, idx: number }, b: { card: Card, idx: number }): boolean
		local ua = a.card.updatedAt or ""
		local ub = b.card.updatedAt or ""
		if ua ~= ub then
			return ua > ub
		end
		if a.card.id ~= b.card.id then
			return a.card.id > b.card.id
		end
		return a.idx < b.idx
	end

	table.sort(indexed, function(a, b): boolean
		local aNeed = a.card.status == "needs_you"
		local bNeed = b.card.status == "needs_you"
		if aNeed ~= bNeed then
			return aNeed
		end
		if key == "created" then
			local ca = a.card.createdAt or ""
			local cb = b.card.createdAt or ""
			if ca ~= cb then
				return ca > cb
			end
			return cmpTie(a, b)
		elseif key == "status" then
			local ra = SORT_STATUS_RANK[a.card.status] or 99
			local rb = SORT_STATUS_RANK[b.card.status] or 99
			if ra ~= rb then
				return ra < rb
			end
			return cmpTie(a, b)
		elseif key == "kind" then
			local ra = SORT_KIND_RANK[a.card.kind] or 99
			local rb = SORT_KIND_RANK[b.card.kind] or 99
			if ra ~= rb then
				return ra < rb
			end
			return cmpTie(a, b)
		elseif key == "id" then
			if a.card.id ~= b.card.id then
				return a.card.id > b.card.id
			end
			local ua = a.card.updatedAt or ""
			local ub = b.card.updatedAt or ""
			if ua ~= ub then
				return ua > ub
			end
			return a.idx < b.idx
		end
		return cmpTie(a, b)
	end)

	local out: { Card } = {}
	for i = 1, #indexed do
		out[i] = indexed[i].card
	end
	return out
end

-- The bin/bot executable: `$WAYNE_BOT_BIN`, else under `$WAYNE_SKILLS_DIR`, else
-- under `$HOME`.
function model.botBin(getenv: (string) -> string?): string
	local explicit = getenv("WAYNE_BOT_BIN")
	if explicit ~= nil and explicit ~= "" then
		return explicit
	end
	local skills = getenv("WAYNE_SKILLS_DIR")
	if skills ~= nil and skills ~= "" then
		return skills .. "/pi-config/extensions/wayne-bot/bin/bot"
	end
	return (getenv("HOME") or "") .. "/wayne-skills/pi-config/extensions/wayne-bot/bin/bot"
end

-- Exact argv table for bin/bot (`new`, `edit`, `enable`, `disable`, `rm`).
-- Empty role string in `fields.role` is passed as `--role ""` so `edit` clears the role.
function model.botArgv(bin: string, op: string, slug: string, fields: { name: string?, role: string? }?): { string }
	if op == "rm" then
		return { bin, "rm", slug, "--yes" }
	end
	local argv: { string } = { bin, op, slug }
	if (op == "new" or op == "edit") and fields ~= nil then
		if fields.name ~= nil then
			argv[#argv + 1] = "--name"
			argv[#argv + 1] = fields.name
		end
		if fields.role ~= nil then
			argv[#argv + 1] = "--role"
			argv[#argv + 1] = fields.role
		end
	end
	return argv
end

-- True when `s` matches the reader's `^[a-z][a-z0-9-]{0,30}$`.
function model.validSlug(s: string): boolean
	if type(s) ~= "string" then
		return false
	end
	local n = #s
	if n < 1 or n > 31 then
		return false
	end
	return string.match(s, "^[a-z][a-z0-9%-]*$") ~= nil
end

local function formatUptime(iso: string, nowEpoch: number): string?
	local epoch = isoEpoch(iso)
	if epoch == nil then
		return nil
	end
	local delta = nowEpoch - epoch
	if delta < 0 then
		delta = 0
	end
	if delta < 60 then
		return "up <1m"
	elseif delta < 3600 then
		return `up {math.floor(delta / 60)}m`
	elseif delta < 86400 then
		return `up {math.floor(delta / 3600)}h`
	end
	return `up {math.floor(delta / 86400)}d`
end

-- Display copy for one Bots-tab row.
function model.botRow(bot: Bot, nowEpoch: number): BotRow
	local title = if bot.name ~= nil and bot.name ~= "" then bot.name else bot.slug
	local metaParts: { string } = {}
	if bot.role ~= nil and bot.role ~= "" then
		metaParts[#metaParts + 1] = bot.role :: string
	end
	if bot.presence == "online" then
		local up = if bot.onlineSince ~= nil and bot.onlineSince ~= "" then formatUptime(bot.onlineSince :: string, nowEpoch) else nil
		metaParts[#metaParts + 1] = if up ~= nil then (up :: string) else "online"
	else
		metaParts[#metaParts + 1] = bot.presence
	end
	if bot.lastActivity ~= nil and bot.lastActivity ~= "" then
		local age = model.ago(bot.lastActivity :: string, nowEpoch)
		if age ~= "—" then
			metaParts[#metaParts + 1] = "active " .. age
		end
	end

	local counts: string? = nil
	if bot.cards ~= nil and (bot.cards.active or 0) > 0 then
		local active = bot.cards.active
		local needsYou = bot.cards.needsYou or 0
		if needsYou > 0 then
			counts = `{active} active · {needsYou} need you`
		else
			counts = `{active} active`
		end
	end

	return {
		title = title,
		meta = table.concat(metaParts, " · "),
		counts = counts,
		wakes = bot.pendingWakes or 0,
	}
end

-- First pane whose cwd equals `botsDir/slug` or starts with `botsDir/slug/`.
function model.botPane(panes: { { pane: number, cwd: string? } }, botsDir: string, slug: string): number?
	local root = if botsDir == "/" then "" else string.gsub(botsDir, "/+$", "")
	local target = root .. "/" .. slug
	local prefix = target .. "/"
	for i = 1, #panes do
		local p = panes[i]
		local cwd = p.cwd
		if cwd ~= nil and cwd ~= "" then
			if cwd == target or string.sub(cwd, 1, #prefix) == prefix then
				return p.pane
			end
		end
	end
	return nil
end

-- A refusal whose first line ends in ":" continues on the next lines
-- (`refuses to remove a: a live lease is held:\n  host pid …`). Keep those
-- lines, collapsed to one space, so the confirm dialog does not end on a colon.
local function refusalText(stderr: string, msg: string?): string
	local lines: { string } = {}
	local started = msg == nil
	for line in string.gmatch(stderr, "[^\r\n]+") do
		if not started then
			if string.match(line, "^Error:%s*(.+)$") == msg then
				started = true
				lines[1] = msg :: string
			end
		else
			local rest = string.match(line, "^%s*(.-)%s*$") or ""
			if rest ~= "" then
				lines[#lines + 1] = rest
			end
		end
	end
	if #lines == 0 then
		return msg or ""
	end
	local head = lines[1]
	if #lines == 1 or string.sub(head, -1) ~= ":" then
		return head
	end
	return table.concat(lines, " ")
end

-- Maps a finished `bin/bot` run into ok + first stdout line, or error text.
function model.parseBotResult(status: number, stdout: string, stderr: string, timedOut: boolean): BotMutationResult
	if timedOut then
		return { ok = false, error = "Bot command timed out after 10s" }
	end
	if status == 0 then
		return { ok = true, head = firstLine(stdout) }
	end
	for line in string.gmatch(stderr, "[^\r\n]+") do
		local msg = string.match(line, "^Error:%s*(.+)$")
		if msg ~= nil then
			return { ok = false, error = refusalText(stderr, msg) }
		end
	end
	local first = firstLine(stderr)
	if first ~= "" then
		return { ok = false, error = refusalText(stderr, nil) }
	end
	return { ok = false, error = `Bot command failed (exit {status})` }
end

-- Short human labels for PR pills in the drawer live strip and Monitors PR rows.
function model.prPill(field: string, value: string): string
	local lower = string.lower(value)
	if field == "ciState" then
		if lower == "success" then
			return "CI ✓"
		elseif lower == "failure" or lower == "failing" then
			return "CI ✕"
		elseif lower == "pending" or lower == "running" then
			return "CI …"
		end
		return "CI " .. value
	elseif field == "reviewVerdict" then
		return (string.gsub(lower, "_", " "))
	end
	return value
end

return model