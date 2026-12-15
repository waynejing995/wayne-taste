--!strict
-- tern-wayne-bot, host half. One long-lived reader child (lib/twb.mjs watch) pushes
-- v2 board snapshots; the feed owns it and the latest snapshot. A host widget shows
-- the pill in every attached window; the Board block shows the full-height card list,
-- the bottom drawer, the Monitors tab and bot presence, and changes the board only
-- through bin/board with argv tables. A machine without the bots directory starts no
-- reader and renders no pill; its Board blocks relay instead: the window half feeds them
-- the box's snapshots and runs their bin/board and bin/bot commands on the box, so the
-- same Board works on a laptop. The window half owns the jump route.

local model = require("./lib/model")
local textfield = require("./lib/textfield")
local monitors = require("./lib/monitors")

local ui = tern.ui
local HOME = tern.getenv("HOME") or ""
local PLUGIN_DIR = tern.plugin.dir
local BOARD_BIN = model.boardBin(tern.getenv)
local BOARD_MISSING = not tern.fs.exists(BOARD_BIN)
local BOT_BIN = model.botBin(tern.getenv)
local BOT_MISSING = not tern.fs.exists(BOT_BIN)
local BOTS_DIR = tern.getenv("WAYNE_BOTS_DIR") or (HOME .. "/.wayne/bots")
local IDLE_HOST = not tern.fs.exists(BOTS_DIR)
local RELAY = IDLE_HOST

local STATUSES_V3 = { "open", "working", "waiting", "done" }
local STATUSES = { "open", "working", "waiting", "done", "needs_you" }
local KINDS = { "all", "work", "decision", "alert", "review", "routine" }
local SCOPES_V3 = { "active", "open", "working", "waiting", "done", "dismissed", "all" }
local SCOPES = { "active", "needs_you", "open", "working", "waiting", "done", "dismissed", "all" }
local TABS = { "cards", "monitors", "bots" }
local MONTABS = { "agents", "prs", "crons" }
local DRAFT_ID = "layer.drawer.composer.draft"
local WAKE_WHEN_ID = "layer.drawer.wake.when"
local WAKE_NOTE_ID = "layer.drawer.wake.note"
local BOT_FORM_SLUG_ID = "layer.botform.slugField.slug"
local BOT_FORM_NAME_ID = "layer.botform.nameField.name"
local BOT_FORM_ROLE_ID = "layer.botform.roleField.role"

local STATUS_LABELS: { [string]: string } = {
	open = "Open",
	working = "Working",
	waiting = "Waiting",
	done = "Done",
	needs_you = "Needs you",
	dismissed = "Dismissed",
}

local SORT_LABELS: { [string]: string } = {
	updated = "Updated",
	created = "Created",
	status = "Status",
	kind = "Kind",
	id = "#",
}

-- Status dot/word tones: open/waiting muted, working accent, needs_you warning, done success.
local STATUS_TONE: { [string]: string } = {
	open = "muted",
	working = "accent",
	waiting = "muted",
	needs_you = "warning",
	done = "success",
	dismissed = "muted",
}
local PRESENCE_TONE: { [string]: string } = { online = "success", exited = "warning", offline = "muted", disabled = "muted" }
local KIND_TONE: { [string]: string } = {
	work = "accent",
	decision = "info",
	alert = "error",
	review = "warning",
	routine = "muted",
}
local KIND_ICON: { [string]: string } = {
	work = "wrench",
	decision = "scale",
	alert = "warn",
	review = "eye",
	routine = "repeat",
}
local PHASE_TONE: { [string]: string } = {
	working = "accent",
	asking = "warning",
	idle = "muted",
	gone = "error",
	error = "error",
	unknown = "muted",
}
local PILL_TONE: { [string]: string } = {
	open = "info",
	merged = "success",
	closed = "muted",
	draft = "muted",
	success = "success",
	failure = "error",
	failing = "error",
	pending = "pending",
	running = "pending",
	approved = "success",
	changes_requested = "warning",
}
local CRON_TONE: { [string]: string } = { ok = "success", fail = "error", failed = "error", error = "error" }

type Notice = { text: string, tone: string?, sticky: boolean, at: number }

-- The in-flight mutation: `status` is the status it asked for (nil for a comment) and
-- `cb` turns true once the process callback ran. A snapshot never releases the lock
-- before the callback.
type Pending = { id: number, status: string?, cb: boolean, act: string?, wake: string? }

type WakeEdit = { id: number, when: any, note: any, focus: string, error: string? }

type BotPending = { slug: string, op: string, enabled: boolean, cb: boolean }

type BotForm = {
	mode: string, -- "new" | "edit"
	slug: string,
	origRole: string,
	slugField: any,
	nameField: any,
	roleField: any,
	focus: string, -- "slug" | "name" | "role"
	busy: boolean,
	error: string?,
}

type BotConfirm = {
	slug: string,
	name: string,
	busy: boolean,
	error: string?,
}

type BlockState = {
	cx: any,
	tab: string,
	kind: string,
	scope: string,
	owner: string,
	sort: string,
	selected: number?,
	drafts: { [number]: any },
	composer: boolean,
	drawer: boolean,
	monTab: string,
	monSelected: number?,
	botSelected: string?,
	timelinePage: number,
	pending: Pending?,
	wakeEdit: WakeEdit?,
	botPending: BotPending?,
	botForm: BotForm?,
	botConfirm: BotConfirm?,
	notice: Notice?,
}

local function trim(s: string): string
	return (string.match(s, "^%s*(.-)%s*$") or s)
end

local function cap(s: string): string
	return string.upper(string.sub(s, 1, 1)) .. string.sub(s, 2)
end

local function with(node: Node, props: { [string]: any }): Node
	local p: { [string]: any } = if node.p ~= nil then node.p else {}
	for k, v in props do
		p[k] = v
	end
	node.p = p
	return node
end

local function firstLine(s: string): string
	return (string.match(s, "^([^\r\n]*)") or "")
end

-- Tern names a clicked row by its full dotted node id (`main.cards.list.12`); a bare
-- numeric id (`12`) arrives the same way. Only the trailing segment is the row key.
local function parseItemKey(item: any): number?
	if type(item) ~= "string" then
		return nil
	end
	return tonumber(string.match(item, "(%d+)$"))
end

-- Feed ------------------------------------------------------------------------
-- The feed owns the reader child, the latest good snapshot and the reader's health:
-- "starting", "live", "stale" (a board read failed but cards are known, or the child
-- died holding cards) or "error". Every change repaints the widget and every live
-- board block.

local feed = {
	latest = nil :: model.Snapshot?,
	health = "starting" :: string,
	err = nil :: string?,
	attempt = 0 :: number,
	retryIn = 0 :: number,
	node = nil :: string?,
	child = nil :: any,
	respawnTimer = nil :: any,
	-- Relay: each bot's home pane on the box (its daemon id), from the window.
	botPanes = {} :: { [string]: number },
}

local blocks: { { pane: number, cx: any, state: BlockState } } = {}
local stderrTail = ""
local refocus: (BlockState, model.Snapshot?) -> ()
local onSnapshotFor: (BlockState, model.Snapshot?) -> ()

local function nodeDir(node: string): string
	return (string.match(node, "^(.*)/[^/]+$") or ".")
end

local function envFor(node: string?): { [string]: string }
	if node == nil then
		return {} -- relaying: the box runs the command with its own environment
	end
	return { PATH = nodeDir(node) .. ":" .. (tern.getenv("PATH") or "") }
end

local function findCard(snap: model.Snapshot, id: number?): model.Card?
	if id == nil then
		return nil
	end
	for i = 1, #snap.cards do
		if snap.cards[i].id == id then
			return snap.cards[i]
		end
	end
	return nil
end

-- Applies a new snapshot to one block: the drawer follows its card (closing with a
-- notice when the card left), the busy lock may release, and the selection stays in
-- the visible list.

-- Feed blocks: a window that shows the board without a Board block of its own (its
-- Board panel and status segment) keeps one `feed` block in a session on this host and
-- gets every snapshot as tern-wayne-bot://s/<seq>/<i>/<last>/<piece> links through
-- cx:open; the pieces joined are the base64url of one JSON document.
local FEED_SCHEME = "tern-wayne-bot://"
local FEED_CHUNK = 192 * 1024 -- per link, so the window's route.link stays inside its budget
local feedSeq = 0
local feeds: { { pane: number, cx: any } } = {}

local function sendSnapshot(cx: any)
	local botPanes: { [string]: number } = {}
	local snap = feed.latest
	if snap ~= nil then
		local panes = tern.pane.list()
		for _, b in snap.bots do
			local pane = model.botPane(panes, BOTS_DIR, b.slug)
			if pane ~= nil then
				botPanes[b.slug] = pane
			end
		end
	end
	local doc = tern.json.encode({ seq = feedSeq, health = feed.health, err = feed.err, retryIn = feed.retryIn, snap = snap, botPanes = botPanes })
	local blob = tern.base64.encode(doc, { url = true })
	local total = math.max(1, math.ceil(#blob / FEED_CHUNK))
	local seq = feedSeq
	local i = 0
	local function step()
		local last = if i == total - 1 then "1" else "0"
		cx:open(`{FEED_SCHEME}s/{seq}/{i}/{last}/{string.sub(blob, i * FEED_CHUNK + 1, (i + 1) * FEED_CHUNK)}`)
		i += 1
		if i < total then
			tern.timer(0, step) -- each piece gets its own budget
		end
	end
	step()
end

-- Repaints the widget and every board block whose pane still lives, and pushes the
-- new snapshot to every live feed block.
local function publish()
	tern.chrome.refresh()
	local live: { [number]: boolean } = {}
	for _, p in tern.pane.list() do
		live[p.pane] = true
	end
	local kept: { { pane: number, cx: any, state: BlockState } } = {}
	for i = 1, #blocks do
		local b = blocks[i]
		if live[b.pane] then
			kept[#kept + 1] = b
			onSnapshotFor(b.state, feed.latest)
			b.cx:render()
		end
	end
	blocks = kept
	feedSeq += 1
	local keptFeeds: { { pane: number, cx: any } } = {}
	for i = 1, #feeds do
		local f = feeds[i]
		if live[f.pane] then
			keptFeeds[#keptFeeds + 1] = f
			sendSnapshot(f.cx)
			f.cx:render()
		end
	end
	feeds = keptFeeds
end

-- Relay ------------------------------------------------------------------------
-- A relaying host's Board blocks take `relay-snap` events (the window's latest feed
-- document) and run bin/board and bin/bot on the box: a `x/<pane>/<base64url JSON
-- {rid, tool, args, timeout_ms}>` link to the window, answered by a `relay-result` event
-- {rid, result} carrying the box's raw process result, so the same callbacks parse it.

local relayPending: { [string]: (any) -> () } = {}
local relayCount = 0

local function runTool(cx: any, argv: { string }, opts: { [string]: any }, cb: (any) -> ())
	if not RELAY then
		tern.process.run(argv, opts, cb)
		return
	end
	relayCount += 1
	local rid = `q{relayCount}t{math.floor(tern.now())}`
	local args = table.move(argv, 2, #argv, 1, {})
	local req = { rid = rid, tool = if argv[1] == BOT_BIN then "bot" else "board", args = args, timeout_ms = opts.timeout_ms }
	relayPending[rid] = cb
	cx:open(`{FEED_SCHEME}x/{cx.pane}/{tern.base64.encode(tern.json.encode(req), { url = true })}`)
	tern.timer((opts.timeout_ms or 10000) + 10000, function()
		local pending = relayPending[rid]
		if pending ~= nil then
			relayPending[rid] = nil
			pending({ status = -1, stdout = "", stderr = "", timed_out = true })
		end
	end)
end

local function relaySnap(doc: string)
	local ok, d = pcall(tern.json.decode, doc)
	if not ok or type(d) ~= "table" then
		return
	end
	if type(d.snap) == "table" then
		feed.latest = d.snap
	end
	feed.health = if type(d.health) == "string" then d.health else "error"
	feed.err = if type(d.err) == "string" then d.err else nil
	feed.botPanes = if type(d.botPanes) == "table" then d.botPanes else {}
	publish()
end

local function relayResult(value: string)
	local ok, d = pcall(tern.json.decode, value)
	if not ok or type(d) ~= "table" or type(d.rid) ~= "string" or type(d.result) ~= "table" then
		return
	end
	local pending = relayPending[d.rid]
	if pending ~= nil then
		relayPending[d.rid] = nil
		pending(d.result)
	end
end

local function onSnapshotLine(line: string)
	if trim(line) == "" then
		return
	end
	local ok, decoded = pcall(tern.json.decode, line)
	if not ok or type(decoded) ~= "table" then
		tern.log.warn("snapshot line is not JSON: ", string.sub(line, 1, 200))
		return
	end
	if decoded.v ~= 2 then
		feed.health = "error"
		feed.err = "Unsupported reader version (v" .. tostring(decoded.v) .. ")"
		publish()
		return
	end
	local board = decoded.board
	if type(board) == "table" and board.state == "error" then
		-- A failed read keeps the previous cards and marks the feed stale; if no
		-- snapshot has landed yet, keep this one so bots and the error line render.
		if feed.latest == nil then
			feed.latest = decoded
			feed.health = "error"
		else
			feed.health = "stale"
		end
		feed.err = board.error or "board read failed"
	else
		feed.latest = decoded
		feed.health = "live"
		feed.err = nil
		feed.attempt = model.nextAttempt(feed.attempt, "snapshot")
	end
	publish()
end

local spawnReader: () -> ()

spawnReader = function()
	if feed.node == nil then
		return
	end
	stderrTail = ""
	feed.retryIn = 0
	feed.child = tern.process.spawn(
		{ feed.node, "--no-warnings", PLUGIN_DIR .. "/lib/twb.mjs", "watch" },
		{
			env = envFor(feed.node),
			split = "lines",
			stdout = onSnapshotLine,
			stderr = function(line: string)
				stderrTail ..= line .. "\n"
				if #stderrTail > 4096 then
					stderrTail = string.sub(stderrTail, -4096)
				end
			end,
			exit = function(result)
				feed.child = nil
				feed.attempt = model.nextAttempt(feed.attempt, "exit")
				local delay = model.backoff(feed.attempt)
				feed.retryIn = delay
				tern.log.warn("reader exited (status " .. tostring(result.status) .. "), respawning in " .. delay .. "s")
				local snap = feed.latest
				feed.health = if snap ~= nil and #snap.cards > 0 then "stale" else "error"
				local tail = trim(stderrTail)
				feed.err = if tail ~= "" then tail else "reader exited (status " .. tostring(result.status) .. ")"
				publish()
				feed.respawnTimer = tern.timer(delay * 1000, function()
					feed.respawnTimer = nil
					spawnReader()
				end)
			end,
		}
	)
end

-- Forces a snapshot now, without waiting for the watcher's debounce; a relaying host
-- asks the box through the window.
local function refreshFeed()
	if RELAY then
		local b = blocks[#blocks]
		if b ~= nil then
			b.cx:open(FEED_SCHEME .. "refresh")
		end
		return
	end
	local c = feed.child
	if c ~= nil then
		pcall(function()
			c:write("refresh\n")
		end)
	end
end

local function parseSemver(name: string): (number, number, number)
	local ma, mi, pa = string.match(name, "^v?(%d+)%.(%d+)%.?(%d*)")
	return tonumber(ma) or 0, tonumber(mi) or 0, tonumber(pa) or 0
end

-- Resolves one Node binary of at least 22.13: $WAYNE_TWB_NODE, else the PATH node
-- (resolved to an absolute path), else the newest ~/.nvm entry by numeric version.
-- Versions are checked asynchronously, one at a time, in priority order; model.pickNode
-- picks the first good candidate. None is an error shown on the mutation controls.
local function resolveNode()
	local paths: { string } = {}
	local explicit = tern.getenv("WAYNE_TWB_NODE")
	if explicit ~= nil and explicit ~= "" then
		paths[#paths + 1] = explicit
	end
	local pathEnv = tern.getenv("PATH") or ""
	for dir in string.gmatch(pathEnv, "[^:]+") do
		if string.sub(dir, 1, 1) == "/" then
			local p = (if dir == "/" then "" else string.gsub(dir, "/+$", "")) .. "/node"
			if tern.fs.exists(p) then
				paths[#paths + 1] = p
				break
			end
		end
	end
	local nvm = HOME .. "/.nvm/versions/node"
	local ok, entries = pcall(tern.fs.list, nvm)
	if ok and type(entries) == "table" then
		local sorted: { string } = {}
		for i = 1, #entries do
			sorted[i] = entries[i]
		end
		table.sort(sorted, function(a: string, b: string): boolean
			local a1, a2, a3 = parseSemver(a)
			local b1, b2, b3 = parseSemver(b)
			if a1 ~= b1 then
				return a1 > b1
			end
			if a2 ~= b2 then
				return a2 > b2
			end
			return a3 > b3
		end)
		for i = 1, #sorted do
			local p = nvm .. "/" .. sorted[i] .. "/bin/node"
			if tern.fs.exists(p) then
				paths[#paths + 1] = p
			end
		end
	end

	local versions: { { path: string, version: string } } = {}
	local found: { string } = {}

	local function check(i: number)
		if i > #paths then
			feed.node = model.pickNode(versions)
			if feed.node ~= nil then
				spawnReader()
			else
				feed.health = "error"
				feed.err = "Needs Node 22.13+ (found " .. (if #found > 0 then table.concat(found, ", ") else "none") .. ")"
				publish()
			end
			return
		end
		local path = paths[i]
		local okRun = pcall(tern.process.run, { path, "--version" }, { timeout_ms = 5000 }, function(r)
			local version = if r.status == 0 then (string.match(r.stdout, "^%s*(%S+)") or "") else ""
				if version ~= "" then
					versions[#versions + 1] = { path = path, version = version }
					found[#found + 1] = version
				end
				check(i + 1)
			end)
			if not okRun then
				check(i + 1) -- the candidate does not exist
			end
	end
	check(1)
end

-- An idle host (no bots directory) starts no reader and offers no widget.
if not IDLE_HOST then
	resolveNode()
end

-- Widget ----------------------------------------------------------------------
-- Only a host with a board offers the widget: when several hosts offer the same id,
-- Tern shows the focused pane's host's, so an idle host's empty widget would hide the
-- box's pill whenever a laptop pane has focus.

if not IDLE_HOST then
	tern.chrome.widget("board", {
		name = "Board",
		description = "Cards that need you and active cards",
		icon = "kanban",
		styles = { "text" },
		render = function(_pane)
			local view = model.widget(feed.latest, feed.health, feed.err)
			view.card = model.hoverCard(feed.latest, feed.health, feed.err)
			return view
		end,
	})
end

tern.on("widget_action", function(ev)
	if ev.widget == "board" and ev.act == "refresh" then
		refreshFeed()
		return true
	end
	return false
end)

-- Feed block -------------------------------------------------------------------
-- The window asks over block action events: `pull` with the snapshot seq it holds (a
-- different seq sends the snapshot, the same one a `k/<seq>` keepalive), `exec` with a
-- relaying Board block's JSON request {rid, tool = "board" | "bot", args, timeout_ms},
-- run here as this host's bin/board or bin/bot with those args and answered by one
-- `m/<rid>/<base64url JSON {status, stdout, stderr, timed_out}>` link, and `refresh`.

local function feedExec(cx: any, value: string)
	local ok, req = pcall(tern.json.decode, value)
	if not ok or type(req) ~= "table" or type(req.rid) ~= "string" or string.match(req.rid, "^%w+$") == nil then
		return
	end
	local function reply(result: { [string]: any })
		cx:open(`{FEED_SCHEME}m/{req.rid}/{tern.base64.encode(tern.json.encode(result), { url = true })}`)
	end
	local function refuse(why: string)
		reply({ status = -1, stdout = "", stderr = "Error: " .. why, timed_out = false })
	end
	local isBot = req.tool == "bot"
	if (req.tool ~= "board" and not isBot) or type(req.args) ~= "table" or #req.args == 0 then
		refuse("bad request")
		return
	end
	local argv: { string } = { if isBot then BOT_BIN else BOARD_BIN }
	for _, a in req.args do
		if type(a) ~= "string" then
			refuse("bad request")
			return
		end
		argv[#argv + 1] = a
	end
	if (isBot and BOT_MISSING) or (not isBot and BOARD_MISSING) then
		refuse(if isBot then "Bot CLI not found" else "Board CLI not found")
		return
	elseif feed.node == nil then
		refuse(feed.err or "Resolving Node…")
		return
	end
	local timeout = math.clamp(tonumber(req.timeout_ms) or 10000, 1000, 30000)
	local okRun, err = pcall(tern.process.run, argv, { env = envFor(feed.node), timeout_ms = timeout }, function(r)
		if r.status == 0 then
			refreshFeed()
		end
		reply({ status = r.status, stdout = r.stdout, stderr = r.stderr, timed_out = r.timed_out })
	end)
	if not okRun then
		refuse(tostring(err))
	end
end

tern.block.define("feed", {
	init = function(cx, _args: { string }, _saved)
		local st = { pane = cx.pane, cx = cx }
		feeds[#feeds + 1] = st
		return st
	end,
	view = function(_state, _cx)
		local snap = feed.latest
		local lines = {
			"**Board feed**",
			"",
			"Keeps Tern windows' Board panel and status segment live over Tern's own connection. "
				.. "Leave this session open; the plugin reopens the feed when it is gone.",
			"",
			if IDLE_HOST then "No board on this host." else `Feed {feed.health} · {if snap ~= nil then #snap.cards else 0} cards loaded`,
		}
		return { main = ui.col({ ui.md(table.concat(lines, "\n")) }) }
	end,
	title = function(_state): string?
		return "Board feed"
	end,
	event = function(_state, ev: UiEvent, cx)
		if ev.act == "pull" then
			if tostring(ev.value) ~= tostring(feedSeq) then
				sendSnapshot(cx)
			else
				cx:open(`{FEED_SCHEME}k/{feedSeq}`)
			end
		elseif ev.act == "exec" and type(ev.value) == "string" then
			feedExec(cx, ev.value :: string)
		elseif ev.act == "refresh" then
			refreshFeed()
		end
	end,
})

tern.on("unload", function()
	if feed.respawnTimer ~= nil then
		feed.respawnTimer:cancel()
		feed.respawnTimer = nil
	end
	local c = feed.child
	feed.child = nil
	if c ~= nil then
		c:close_stdin()
		c:kill()
	end
	blocks = {}
end)

-- Block -----------------------------------------------------------------------

local function visibleCards(state: BlockState, snap: model.Snapshot): { model.Card }
	local filtered = model.visible(snap.cards, state.kind :: (model.Kind | "all"), state.scope :: model.Scope, state.owner :: model.Owner)
	return model.sortCards(filtered, state.sort)
end

local function draftFor(state: BlockState, id: number): any
	local d = state.drafts[id]
	if d == nil then
		d = textfield.new()
		state.drafts[id] = d
	end
	return d
end

-- A comment (or any mutation) in flight for this card owns the draft until the
-- callback. Edits during the flight would be wiped by the success path's
-- `state.drafts[id] = nil`, so every draft-editing path rejects them.
local function draftFrozen(state: BlockState, id: number): boolean
	return state.pending ~= nil and state.pending.id == id
end

-- The bin/board mutation controls are inert until a Node is resolved and the binary
-- exists; the string is the tooltip reason.
local function mutationDisabled(): string?
	if RELAY then
		return if feed.latest == nil then "Waiting for the board feed…" else nil
	end
	if BOARD_MISSING then
		return "Board CLI not found"
	end
	if feed.node == nil then
		return feed.err or "Resolving Node…"
	end
	return nil
end

local function botMutationDisabled(): string?
	if RELAY then
		return if feed.latest == nil then "Waiting for the board feed…" else nil
	end
	if BOT_MISSING then
		return "Bot CLI not found"
	end
	if feed.node == nil then
		return feed.err or "Resolving Node…"
	end
	return nil
end

local function ownerOptions(snap: model.Snapshot): { { value: string, label: string } }
	local options: { { value: string, label: string } } = { { value = "any", label = "All owners" } }
	for i = 1, #snap.bots do
		local b = snap.bots[i]
		local dup = false
		for j = 1, #options do
			if options[j].value == b.slug then
				dup = true
			end
		end
		if not dup then
			options[#options + 1] = { value = b.slug, label = "@" .. b.slug }
		end
	end
	options[#options + 1] = { value = "none", label = "Unassigned" }
	return options
end

local function hasNeedsYou(snap: model.Snapshot?): boolean
	if snap == nil then
		return false
	end
	local caps = (snap :: model.Snapshot).board.caps
	return type(caps) == "table" and caps.needsYou == true
end

local function statusesFor(snap: model.Snapshot?): { string }
	return if hasNeedsYou(snap) then STATUSES else STATUSES_V3
end

local function scopesFor(snap: model.Snapshot?): { string }
	return if hasNeedsYou(snap) then SCOPES else SCOPES_V3
end

local function statusLabel(s: string): string
	return STATUS_LABELS[s] or cap(s)
end

local function scopeOptions(snap: model.Snapshot): { { value: string, label: string } }
	local scopes = scopesFor(snap)
	local options: { { value: string, label: string } } = {}
	for i = 1, #scopes do
		local v = scopes[i]
		options[i] = { value = v, label = statusLabel(v) }
	end
	return options
end

local function sortOptions(): { { value: string, label: string } }
	local options: { { value: string, label: string } } = {}
	for i = 1, #model.SORTS do
		local k = model.SORTS[i]
		options[i] = { value = k, label = SORT_LABELS[k] or cap(k) }
	end
	return options
end

local function kindCount(snap: model.Snapshot, kind: string): number
	local counts = model.kindCounts(snap)
	if kind == "all" then
		-- The whole board, not the loaded page: the sum of the board's kind counts.
		local total = 0
		for _, n in counts do
			total += n
		end
		return total
	end
	return counts[kind] or 0
end

-- Head and tabs ----------------------------------------------------------------

local function headRow(): Node
	local tone = if feed.health == "live" then "success" elseif feed.health == "stale" or feed.health == "error" then "error" else "muted"
	local dot = ui.span("\u{25CF}", tone)
	dot.title = feed.err or ("Feed " .. feed.health)
	return ui.node("row", { key = "head", role = "twb.head", justify = "between", align = "center" }, {
		ui.text({ ui.span("Board", "title"), ui.span("  "), dot }),
		ui.node("row", { key = "end", gap = "sm", align = "center" }, {
			ui.button("Refresh", { key = "refresh", icon = "repeat", keys = { "r" }, actions = { click = "refresh" } }),
		}),
	})
end

local function tabsRow(state: BlockState, snap: model.Snapshot?): Node
	local active, mon, on, total = 0, 0, 0, 0
	if snap ~= nil then
		local s = snap :: model.Snapshot
		local c = s.counts
		active = c.open + c.working + c.waiting + (c.needs_you or 0)
		mon = #s.monitors.agents + #s.monitors.prs + #s.monitors.crons
		on, total = model.onlineCounts(s.bots)
	end
	local items = {
		{ id = "cards", label = "Cards " .. active },
		{ id = "monitors", label = "Monitors " .. mon },
		{ id = "bots", label = "Bots " .. on .. "/" .. total },
	}
	return ui.node("tabs", { key = "tabs", role = "twb.tabs", active = state.tab, items = items })
end

-- Cards ------------------------------------------------------------------------

-- Board-level warnings and the reader's error, one notice line each above the list.
local function cardsNotices(snap: model.Snapshot): { Node }
	local notices: { Node } = {}
	for i = 1, #snap.warnings do
		local w = snap.warnings[i]
		if w.scope == "board" then
			notices[#notices + 1] = ui.text({ ui.span(w.text, "warning") })
		end
	end
	if (feed.health == "error" or feed.health == "stale") and feed.err ~= nil then
		local text = feed.err
		if feed.child == nil and feed.retryIn > 0 then
			text ..= " · Retrying in " .. feed.retryIn .. "s"
		end
		notices[#notices + 1] = ui.text({ ui.span(text, "error") })
	end
	return notices
end

-- The empty line's text: No cards for an empty board, No matching cards when the owner is
-- the only cause, otherwise No {scope} {kind} cards with each word dropped when it is all.
local function emptyText(state: BlockState, snap: model.Snapshot): string
	if #snap.cards == 0 then
		return "No cards"
	end
	if #model.visible(snap.cards, state.kind :: (model.Kind | "all"), state.scope :: model.Scope, "any" :: model.Owner) > 0 then
		return "No matching cards"
	end
	if state.scope == "needs_you" then
		local kindWord = if state.kind == "all" then "" else state.kind .. " "
		return "No " .. kindWord .. "cards need you"
	end
	local scopeWord = if state.scope == "all" then "" else state.scope .. " "
	local kindWord = if state.kind == "all" then "" else state.kind .. " "
	return "No " .. scopeWord .. kindWord .. "cards"
end

-- `@owner · phase age · PR #n state`, omitting every segment without a value.
local function cardDetail(c: model.Card): string
	local parts: { string } = {}
	if c.owner ~= nil and c.owner ~= "" then
		parts[#parts + 1] = "@" .. (c.owner :: string)
	end
	if c.wake ~= nil then
		parts[#parts + 1] = model.wakeBadge(c.wake :: model.WakeSchedule, os.time())
	end
	if c.agent ~= nil then
		local a = c.agent :: model.Agent
		local line = a.phase
		if a.phaseAt ~= nil then
			line ..= " " .. model.ago(a.phaseAt :: string, os.time())
		end
		parts[#parts + 1] = line
	end
	if c.pr ~= nil then
		local p = c.pr :: model.Pr
		local line = "PR #" .. tostring(p.number)
		if p.prState ~= nil and p.prState ~= "" then
			line ..= " " .. (p.prState :: string)
		end
		parts[#parts + 1] = line
	end
	return table.concat(parts, " · ")
end

-- The toolbar: kind tabs with their counts, then the scope and owner selects; the bar
-- wraps so the selects drop to a second row below 60 columns.
local function cardsToolbar(state: BlockState, snap: model.Snapshot): Node
	local items: { any } = {}
	for i = 1, #KINDS do
		local k = KINDS[i]
		local n = kindCount(snap, k)
		-- A kind with nothing behind it is noise; All and the kind in force stay.
		if k == "all" or k == state.kind or n > 0 then
			items[#items + 1] = {
				id = k,
				label = cap(k) .. " " .. n,
			}
		end
	end
	local kindsTabs = ui.node("tabs", {
		key = "kinds",
		role = "twb.kinds",
		variant = "segmented",
		active = state.kind,
		items = items,
	})
	local scopeSel = ui.node("select", {
		key = "scope",
		variant = "quiet",
		value = state.scope,
		options = scopeOptions(snap),
	})
	local ownerSel = ui.node("select", {
		key = "owner",
		variant = "quiet",
		value = state.owner,
		options = ownerOptions(snap),
	})
	local sortSel = ui.node("select", {
		key = "sort",
		role = "twb.sort",
		variant = "quiet",
		value = state.sort,
		options = sortOptions(),
	})
	-- The kinds sit at the start, the three selects grouped at the end.
	local filters = ui.node("row", { key = "filters", gap = "sm", align = "center" }, { scopeSel, ownerSel, sortSel })
	return ui.node("row", { key = "bar", role = "twb.bar", gap = "sm", align = "center", wrap = true, justify = "between" }, { kindsTabs, filters })
end

local function cardsView(state: BlockState, snap: model.Snapshot): Node
	local cards = visibleCards(state, snap)
	local out: { Node } = cardsNotices(snap)
	out[#out + 1] = cardsToolbar(state, snap)

	local items: { Node } = {}
	for i = 1, #cards do
		local c = cards[i]
		local stTone = STATUS_TONE[c.status] or "muted"
		local stWord = if c.status == "needs_you" then "needs you" else c.status
		local dotSpan: any = ui.span("\u{25CF} ", stTone)
		if c.status == "working" then
			dotSpan.fx = "pulse"
		end
		items[#items + 1] = ui.node("item", {
			key = tostring(c.id),
			label = "#" .. c.id .. " " .. c.title,
			detail = cardDetail(c),
			value = { dotSpan, ui.span(stWord, stTone) },
			icon = KIND_ICON[c.kind],
			tone = KIND_TONE[c.kind],
			mark = if c.status == "needs_you" then "needs-you" elseif c.status == "working" then "working" else nil,
		})
	end
	local listProps: { [string]: any } = {
		key = "list",
		role = "twb.list",
		selected = if state.selected ~= nil then tostring(state.selected) else nil,
		empty = { ui.span(emptyText(state, snap), "muted") },
	}
	local listNode = with(ui.node("list", listProps, items), { grow = 1, basis = 0 })
	out[#out + 1] = listNode
	return ui.node("col", { key = "cards" }, out)
end

local function botsView(state: BlockState, snap: model.Snapshot): Node
	local bp = state.botPending
	local newDisabled = if bp ~= nil then "Busy" else botMutationDisabled()
	local bar = ui.node("row", { key = "bar", role = "twb.botsbar", justify = "between", align = "center", gap = "sm" }, {
		ui.button("+ New Bot", {
			key = "new",
			keys = { "n" },
			disabled = newDisabled,
			actions = { click = "bot-new" },
		}),
	})

	local nowEpoch = os.time()
	local panes = tern.pane.list()
	local rows: { Node } = {}
	for i = 1, #snap.bots do
		local b = snap.bots[i]
		local info = model.botRow(b, nowEpoch)
		local paneId = if RELAY then feed.botPanes[b.slug] else model.botPane(panes, BOTS_DIR, b.slug)
		local isSelected = state.botSelected == b.slug
		local isBusyRow = bp ~= nil and bp.slug == b.slug
		local rowDisabled = if bp ~= nil then "Busy" else botMutationDisabled()

		local idParts: { Node } = {
			ui.text({ ui.span("\u{25CF}", PRESENCE_TONE[b.presence] or "muted"), ui.span(" " .. info.title, "strong") }),
		}
		if info.wakes > 0 then
			local wakeText = tostring(info.wakes) .. (if info.wakes == 1 then " wake" else " wakes")
			idParts[#idParts + 1] = with(ui.badge(wakeText, "warning"), { key = "wakes", role = "twb.wakes" })
		end

		local opsParts: { Node } = {}
		if paneId ~= nil then
			opsParts[#opsParts + 1] = ui.button("\u{2197} Jump", {
				key = "jump",
				size = "sm",
				variant = "quiet",
				actions = { click = "bot-jump=" .. b.slug },
			})
		end
		opsParts[#opsParts + 1] = ui.button("Edit", {
			key = "edit",
			size = "sm",
			variant = "quiet",
			disabled = rowDisabled,
			actions = { click = "bot-edit=" .. b.slug },
		})
		opsParts[#opsParts + 1] = ui.button(if b.enabled then "Disable" else "Enable", {
			key = "toggle",
			size = "sm",
			variant = "quiet",
			busy = isBusyRow,
			disabled = if isBusyRow then nil else rowDisabled,
			actions = { click = (if b.enabled then "bot-disable=" else "bot-enable=") .. b.slug },
		})
		opsParts[#opsParts + 1] = ui.button("Delete", {
			key = "delete",
			size = "sm",
			variant = "quiet",
			disabled = rowDisabled,
			actions = { click = "bot-delete=" .. b.slug },
		})

		local topRow = ui.node("row", { key = "top", justify = "between", align = "center", gap = "sm", wrap = true }, {
			ui.node("row", { key = "id", gap = "sm", align = "center" }, idParts),
			ui.node("row", { key = "ops", gap = "xs", align = "center", wrap = true }, opsParts),
		})

		local subParts: { Node } = { ui.text({ ui.span(info.meta, "muted") }) }
		if info.counts ~= nil then
			subParts[#subParts + 1] = ui.text({ ui.span(info.counts :: string, "muted") })
		end
		local subRow = ui.node("row", { key = "sub", justify = "between", align = "center", gap = "sm", wrap = true }, subParts)

		rows[#rows + 1] = ui.node("col", {
			key = b.slug,
			role = "twb.bot",
			gap = "xs",
			mark = if isSelected then "selected" else nil,
			actions = { click = "bot-select=" .. b.slug },
		}, { topRow, subRow })
	end

	local listNode: Node
	if #rows == 0 then
		listNode = ui.node("col", { key = "list", role = "twb.botlist", grow = 1 }, {
			ui.text({ ui.span("No bots", "muted") }),
		})
	else
		listNode = ui.node("col", { key = "list", role = "twb.botlist", gap = "sm", grow = 1 }, rows)
	end

	local out: { Node } = { bar, listNode }
	for i = 1, #snap.warnings do
		local w = snap.warnings[i]
		if w.scope == "bots" then
			out[#out + 1] = ui.text({ ui.span(w.text, "warning") })
		end
	end
	return ui.node("col", { key = "bots", role = "twb.bots", gap = "md" }, out)
end

-- Monitors ---------------------------------------------------------------------

local function monList(snap: model.Snapshot, tab: string): { any }
	local m = snap.monitors
	if tab == "prs" then
		return m.prs
	elseif tab == "crons" then
		return m.crons
	end
	return m.agents
end

-- Keeps the monitor selection inside the active sub-list.
local function clampMon(state: BlockState, snap: model.Snapshot?)
	if snap == nil then
		state.monSelected = nil
		return
	end
	local list = monList(snap :: model.Snapshot, state.monTab)
	if #list == 0 then
		state.monSelected = nil
		return
	end
	local idx = state.monSelected
	if idx == nil then
		idx = 1
	end
	state.monSelected = math.min(#list, math.max(1, idx))
end

local function moveMon(state: BlockState, snap: model.Snapshot?, delta: number)
	if snap == nil then
		return
	end
	local list = monList(snap :: model.Snapshot, state.monTab)
	local n = #list
	if n == 0 then
		state.monSelected = nil
		return
	end
	local idx = state.monSelected
	if idx == nil then
		idx = if delta > 0 then 0 else n + 1
	end
	idx = math.min(n, math.max(1, idx + delta))
	state.monSelected = idx
end

-- Enter or click on a monitor row: jump for an agent, open GitHub for a PR.
local function monAct(state: BlockState, cx: any)
	local snap = feed.latest
	if snap == nil then
		return
	end
	local list = monList(snap, state.monTab)
	local idx = state.monSelected
	if idx == nil or idx < 1 or idx > #list then
		return
	end
	local row = list[idx]
	if row == nil then
		return
	end
	if state.monTab == "agents" then
		cx:open(model.jumpUrl(row :: model.JumpParams))
	elseif state.monTab == "prs" then
		if row.url ~= nil then
			cx:open(row.url)
		end
	end
end

local function monitorsView(state: BlockState, snap: model.Snapshot): Node
	local mon = snap.monitors
	local list = monList(snap, state.monTab)
	local emptyText = if state.monTab == "prs" then "No watched PRs" elseif state.monTab == "crons" then "No scheduled jobs" else "No watched agents"
	local selected: string? = nil
	if #list > 0 then
		local idx = state.monSelected
		if idx == nil or idx < 1 or idx > #list then
			idx = 1
		end
		selected = tostring(idx)
	end
	local subItems = {
		{ id = "agents", label = "Agents " .. #mon.agents },
		{ id = "prs", label = "PRs " .. #mon.prs },
		{ id = "crons", label = "Crons " .. #mon.crons },
	}
	-- TableOpts takes no key or role; both are common node props, so they go on after.
	local tableNode = with(monitors.table(ui, state.monTab, list, selected, emptyText), { key = "list", role = "twb.mon", grow = 1, basis = 0 })
	local out: { Node } = {
		ui.node("tabs", { key = "tabs", variant = "segmented", active = state.monTab, items = subItems }),
		tableNode,
	}
	return ui.node("col", { key = "mon" }, out)
end

-- Drawer -----------------------------------------------------------------------

local function statusButton(state: BlockState, card: model.Card, i: number, s: string): Node
	local props: { [string]: any } = {
		key = s,
		size = "sm",
		on = card.status == s,
		keys = { tostring(i) },
		actions = { click = "status=" .. s },
	}
	local p = state.pending
	if p ~= nil and p.id == card.id then
		if p.status == s then
			props.busy = true
		else
			props.disabled = "Busy"
		end
	elseif card.status == s then
		props.disabled = "Current status"
	else
		local blocked = mutationDisabled()
		if blocked ~= nil then
			props.disabled = blocked
		end
	end
	return ui.button(statusLabel(s), props)
end

local function dismissButton(state: BlockState, snap: model.Snapshot, card: model.Card): Node
	local props: { [string]: any } = { key = "dismiss", size = "sm", variant = "quiet", actions = { click = "dismiss" } }
	local caps = snap.board.caps
	if type(caps) == "table" and caps.dismissed == false then
		props.disabled = "Requires board v2"
	elseif state.pending ~= nil and state.pending.id == card.id then
		if state.pending.status == "dismissed" then
			props.busy = true
		else
			props.disabled = "Busy"
		end
	else
		local blocked = mutationDisabled()
		if blocked ~= nil then
			props.disabled = blocked
		end
	end
	return ui.button(model.dismissLabel(card), props)
end

-- The live strip: an agent line with a Jump button, a PR line with pills and a GitHub
-- button, and a Teams thread line; the strip's tone follows the agent's phase.
local function liveStrip(card: model.Card): Node?
	local rows: { Node } = {}
	local tone: string? = nil
	if card.agent ~= nil then
		local a = card.agent :: model.Agent
		if a.phase == "working" then
			tone = "success"
		elseif a.phase == "asking" then
			tone = "warning"
		elseif a.phase == "gone" or a.phase == "error" then
			tone = "error"
		end
		local phaseTone = PHASE_TONE[a.phase] or "muted"
		local dotSpan: any = ui.span("\u{25CF} ", phaseTone)
		local restSpans: { any } = { ui.span(a.phase, phaseTone), ui.span(" · " .. a.host, "muted") }
		if a.phaseAt ~= nil then
			restSpans[#restSpans + 1] = ui.span(" · " .. model.ago(a.phaseAt :: string, os.time()), "muted")
		end
		local agentInfo: Node
		if a.phase == "working" then
			dotSpan.fx = "pulse"
			agentInfo = ui.node("row", { key = "info", gap = "none", align = "center" }, {
				with(ui.text({ dotSpan }), { key = "dot", role = "twb.pulse" }),
				ui.text(restSpans),
			})
		else
			local spans: { any } = { dotSpan }
			for i = 1, #restSpans do
				spans[#spans + 1] = restSpans[i]
			end
			agentInfo = ui.text(spans)
		end
		rows[#rows + 1] = ui.node("row", { key = "agent", gap = "sm", align = "center", justify = "between" }, {
			agentInfo,
			ui.button("\u{2197} Jump", { key = "jump", size = "sm", variant = "quiet", actions = { click = "jump" } }),
		})
	end
	if card.pr ~= nil then
		local p = card.pr :: model.Pr
		local prLeft: { Node } = { ui.text({ ui.span("PR #" .. tostring(p.number), "mono") }) }
		for _, key in { "prState", "ciState", "reviewVerdict" } do
			local v = (p :: any)[key]
			if v ~= nil and v ~= "" then
				prLeft[#prLeft + 1] = with(ui.badge(model.prPill(key, v), PILL_TONE[string.lower(v)] or "muted"), { key = key, role = "twb.pill" })
			end
		end
		rows[#rows + 1] = ui.node("row", { key = "pr", gap = "sm", align = "center", justify = "between" }, {
			ui.node("row", { key = "pills", gap = "sm", align = "center", wrap = true }, prLeft),
			ui.button("GitHub \u{2197}", { key = "github", size = "sm", variant = "quiet", actions = { click = "pr" } }),
		})
	end
	if card.teams ~= nil then
		rows[#rows + 1] = ui.node("row", { key = "teams", gap = "sm", align = "center", justify = "between" }, {
			ui.text({ ui.span("Teams thread", "muted") }),
			ui.button("Teams \u{2197}", { key = "teams", size = "sm", variant = "quiet", actions = { click = "teams" } }),
		})
	end
	if #rows == 0 then
		return nil
	end
	return ui.node("col", { key = "live", role = "twb.live", tone = tone, gap = "sm" }, rows)
end

-- The unified timeline, newest first, events as one muted line and comments as author,
-- age and a marked md node; `Load older` grows the window until it covers every entry.
local function timelineView(state: BlockState, snap: model.Snapshot, card: model.Card): Node?
	if #card.timeline == 0 then
		return nil
	end
	local page = model.page(card.timeline, state.timelinePage)
	local children: { Node } = {}
	for i = 1, #page do
		local e = page[i]
		local key = e.type .. "-" .. tostring(e.id)
		if e.type == "comment" then
			children[#children + 1] = ui.node("col", {
				key = key,
				role = "twb.comment",
				gap = "xs",
				text = e.text,
				marks = model.mentionMarks(snap.bots, e.text),
			}, {
				ui.text({ ui.span(e.actor, "strong"), ui.span(" " .. model.ago(e.at, os.time()), "muted") }),
				ui.node("md", {
					key = "body",
					text = e.text,
					run = false,
					marks = model.mentionMarks(snap.bots, e.text),
				}),
			})
		else
			children[#children + 1] = ui.node("text", { key = key, role = "twb.event", spans = { ui.span(e.text, "muted") } })
		end
	end
	if #page < #card.timeline then
		children[#children + 1] = ui.button("Load older", { key = "older", variant = "quiet", size = "sm", actions = { click = "older" } })
		end
		return ui.node("col", { key = "timeline", role = "twb.timeline", gap = "sm" }, children)
end

-- The drawer foot: @slug chips for enabled bots and the comment input.
local function composerNode(state: BlockState, snap: model.Snapshot, card: model.Card): Node
	local draft = draftFor(state, card.id) :: any
	local parts: { Node } = {}
	local chips: { Node } = {}
	for i = 1, #snap.bots do
		local b = snap.bots[i]
		if b.enabled then
			chips[#chips + 1] = ui.button("@" .. b.slug, {
				key = b.slug,
				role = "twb.chip",
				size = "sm",
				variant = "quiet",
				tone = if b.presence == "online" then "success" else "muted",
				actions = { click = "mention=" .. b.slug },
			})
		end
	end
	if #chips > 0 then
		parts[#parts + 1] = ui.node("row", { key = "chips", role = "twb.chips", gap = "sm", align = "center" }, chips)
	end
	local disabled: string? = nil
	if state.pending ~= nil and state.pending.id == card.id then
		disabled = "Busy"
	elseif trim(draft.text) == "" then
		disabled = "Write a comment first"
	else
		disabled = mutationDisabled()
	end
	local buttons = { { act = "send", text = "Send", variant = "primary", keys = { "enter" }, disabled = disabled } }
	parts[#parts + 1] = ui.node("input", {
		key = "draft",
		text = draft.text,
		cursor = textfield.utf16(draft),
		placeholder = "Comment on #" .. card.id,
		variant = "field",
		buttons = buttons,
	})
	return ui.node("col", { key = "composer", gap = "sm" }, parts)
end

local WAKE_PRESETS = { "+30m", "+2h", "+1d", "09:00" }
local WAKE_FIELDS = { "when", "note" }

-- `at|cron|note`, or "" when the card has no wake. A wake pending releases when a
-- later snapshot's signature differs.
local function wakeSig(card: model.Card): string
	local w = card.wake
	if w == nil then
		return ""
	end
	return (w.at or "") .. "|" .. (w.cron or "") .. "|" .. (w.note or "")
end

local function wakeCapable(snap: model.Snapshot, card: model.Card): boolean
	local caps = snap.board.caps
	if type(caps) ~= "table" or (caps :: any).wake == false then
		return false
	end
	return card.status ~= "done" and card.status ~= "dismissed"
end

local function wakeEditActive(state: BlockState, snap: model.Snapshot, card: model.Card?): boolean
	local edit = state.wakeEdit
	return state.drawer and edit ~= nil and card ~= nil and edit.id == card.id and wakeCapable(snap, card)
end

local function wakeBusy(state: BlockState, card: model.Card): Pending?
	local p = state.pending
	if p ~= nil and p.id == card.id and p.wake ~= nil then
		return p
	end
	return nil
end

local function wakeControl(label: string, key: string, act: string, pending: Pending?, extra: { [string]: any }?): Node
	local props: { [string]: any } = {
		key = key,
		size = "sm",
		variant = "quiet",
		actions = { click = act },
	}
	if extra ~= nil then
		for k, v in extra do
			props[k] = v
		end
	end
	if pending ~= nil then
		if pending.act == key then
			props.busy = true
		else
			props.disabled = "Busy"
		end
	end
	return ui.button(label, props)
end

-- The wake row under the actions: the editor, the armed line, or the presets.
local function wakeRowView(state: BlockState, snap: model.Snapshot, card: model.Card): Node?
	if not wakeCapable(snap, card) then
		return nil
	end
	local pending = wakeBusy(state, card)
	local edit = state.wakeEdit
	if edit ~= nil and edit.id == card.id then
		local saving = pending ~= nil and pending.act == "save"
		local children: { Node } = {
			ui.text({ ui.span("⏰") }),
			ui.node("input", {
				key = "when",
				text = edit.when.text,
				cursor = textfield.utf16(edit.when),
				placeholder = "+2h, 21:30, or 0 9 * * 1-5",
				variant = "field",
			}),
			ui.node("input", {
				key = "note",
				text = edit.note.text,
				cursor = textfield.utf16(edit.note),
				placeholder = "What to check",
				variant = "field",
			}),
			wakeControl("Save", "save", "wake-save", pending, { variant = "primary" }),
			wakeControl("Cancel", "cancel", "wake-cancel", pending),
		}
		if edit.error ~= nil and edit.error ~= "" then
			children[#children + 1] = ui.text({ ui.span(edit.error :: string, "muted") })
		end
		return ui.node("row", { key = "wake", role = "twb.wakeform", gap = "sm", align = "center", wrap = true }, children)
	end
	if card.wake ~= nil then
		local w = card.wake :: model.WakeSchedule
		local badge: { Node } = {
			ui.text({ ui.span(model.wakeBadge(w, os.time())) }),
			wakeControl("Edit", "edit", "wake-edit", pending),
		}
		local line: { Node } = {
			ui.node("row", { key = "when", gap = "sm", align = "center" }, badge),
			wakeControl("✕", "clear", "wake-clear", pending, { title = "Clear wake" }),
		}
		local rows: { Node } = {
			ui.node("row", { key = "line", gap = "sm", align = "center", justify = "between", wrap = true }, line),
		}
		if w.note ~= nil and w.note ~= "" then
			rows[#rows + 1] = ui.node("text", { key = "note", role = "twb.wakenote", spans = { ui.span(w.note :: string, "muted") } })
		end
		return ui.node("col", { key = "wake", role = "twb.wake", gap = "xs" }, rows)
	end
	local children: { Node } = { ui.text({ ui.span("⏰") }) }
	for i = 1, #WAKE_PRESETS do
		local preset = WAKE_PRESETS[i]
		children[#children + 1] = wakeControl(preset, preset, "wake=" .. preset, pending)
	end
	children[#children + 1] = wakeControl("…", "custom", "wake-edit", pending)
	return ui.node("row", { key = "wake", role = "twb.wake", gap = "sm", align = "center", wrap = true }, children)
end

-- The bottom drawer over the list: action row, live strip, summary, timeline, and the
-- composer in the foot. The ✕ button is the `end` child; a press outside closes.
local function drawerView(state: BlockState, snap: model.Snapshot, card: model.Card): Node
	local body: { Node } = {}
	local statuses = statusesFor(snap)
	local statusBtns: { Node } = {}
	for i = 1, #statuses do
		statusBtns[i] = statusButton(state, card, i, statuses[i])
	end
	local actionsRow: { Node } = { ui.node("buttons", { key = "statuses" }, statusBtns) }
	actionsRow[#actionsRow + 1] = dismissButton(state, snap, card)
	body[#body + 1] = ui.node("row", { key = "actions", role = "twb.actions", gap = "sm", align = "center", justify = "between", wrap = true }, actionsRow)

	local wakeRow = wakeRowView(state, snap, card)
	if wakeRow ~= nil then
		body[#body + 1] = wakeRow
	end

	local live = liveStrip(card)
	if live ~= nil then
		body[#body + 1] = live
	end

	if card.summary ~= "" then
		body[#body + 1] = ui.node("md", {
			key = "summary",
			text = card.summary,
			run = false,
			marks = model.mentionMarks(snap.bots, card.summary),
		})
	end

	body[#body + 1] = ui.rule(nil)

	local timeline = timelineView(state, snap, card)
	if timeline ~= nil then
		body[#body + 1] = timeline
	end

	body[#body + 1] = ui.button("\u{2715}", { key = "close", variant = "quiet", size = "sm", title = "Close", actions = { click = "close" } })
	body[#body + 1] = composerNode(state, snap, card)

	local outside = { outside = "close" }
	local props: { [string]: any } = {
		key = "drawer",
		role = "twb.drawer",
		side = "bottom",
		size = 0.62,
		variant = "inset",
		modal = true,
		actions = outside,
		head = "#" .. card.id .. " " .. card.title,
		meta = card.kind,
		["end"] = "layer.drawer.close",
		foot = "layer.drawer.composer",
	}
	return ui.node("overlay", props, body)
end

-- Bot sheets -------------------------------------------------------------------

local function findBotInSnap(snap: model.Snapshot?, slug: string?): model.Bot?
	if snap == nil or slug == nil then
		return nil
	end
	for i = 1, #(snap :: model.Snapshot).bots do
		local b = (snap :: model.Snapshot).bots[i]
		if b.slug == slug then
			return b
		end
	end
	return nil
end

local function botSlugExists(snap: model.Snapshot?, slug: string): boolean
	return findBotInSnap(snap, slug) ~= nil
end

local function botFormValidation(form: BotForm, snap: model.Snapshot?): (string?, string?, string?)
	local slugErr: string? = nil
	local nameErr: string? = nil
	local submitDisabled: string? = nil

	if form.mode == "new" then
		local slug = trim(form.slugField.text)
		if slug == "" then
			submitDisabled = "Slug is required"
		elseif not model.validSlug(slug) then
			slugErr = "Lowercase a-z, digits, dashes (max 31)"
			submitDisabled = slugErr
		elseif botSlugExists(snap, slug) then
			slugErr = "Bot '" .. slug .. "' already exists"
			submitDisabled = slugErr
		end
	else
		if trim(form.nameField.text) == "" then
			nameErr = "Name is required"
			submitDisabled = nameErr
		end
	end
	if submitDisabled == nil then
		submitDisabled = botMutationDisabled()
	end
	return slugErr, nameErr, submitDisabled
end

local function botFormFocusId(form: BotForm): string
	if form.focus == "slug" and form.mode == "new" then
		return BOT_FORM_SLUG_ID
	elseif form.focus == "name" then
		return BOT_FORM_NAME_ID
	end
	return BOT_FORM_ROLE_ID
end

local function activeBotField(form: BotForm): any
	if form.focus == "slug" and form.mode == "new" then
		return form.slugField
	elseif form.focus == "name" then
		return form.nameField
	end
	return form.roleField
end

local function botFormView(form: BotForm, snap: model.Snapshot?): Node
	local slugErr, nameErr, submitDisabled = botFormValidation(form, snap)
	local body: { Node } = {}
	if form.mode == "new" then
		body[#body + 1] = ui.node("field", {
			key = "slugField",
			label = "Slug",
			hint = "Lowercase letters, digits and dashes",
			required = true,
			error = slugErr,
		}, {
			ui.node("input", {
				key = "slug",
				text = form.slugField.text,
				cursor = textfield.utf16(form.slugField),
				placeholder = "my-bot",
				variant = "field",
				mono = true,
			}),
		})
	end
	body[#body + 1] = ui.node("field", {
		key = "nameField",
		label = "Name",
		required = form.mode == "edit",
		error = nameErr,
	}, {
		ui.node("input", {
			key = "name",
			text = form.nameField.text,
			cursor = textfield.utf16(form.nameField),
			placeholder = if form.mode == "new" and trim(form.slugField.text) ~= "" then trim(form.slugField.text) else "Display name",
			variant = "field",
		}),
	})
	body[#body + 1] = ui.node("field", {
		key = "roleField",
		label = "Role",
		hint = if form.mode == "edit" then "Clear to remove role" else "Optional role label",
	}, {
		ui.node("input", {
			key = "role",
			text = form.roleField.text,
			cursor = textfield.utf16(form.roleField),
			placeholder = "dev",
			variant = "field",
		}),
	})
	if form.error ~= nil and form.error ~= "" then
		body[#body + 1] = ui.text({ ui.span(form.error :: string, "error") })
	end
	body[#body + 1] = ui.button("\u{2715}", {
		key = "close",
		variant = "quiet",
		size = "sm",
		title = "Close",
		disabled = if form.busy then "Busy" else nil,
		actions = { click = "bot-sheet-cancel" },
	})
	body[#body + 1] = ui.node("row", { key = "foot", gap = "sm", justify = "end" }, {
		ui.button("Cancel", {
			key = "cancel",
			variant = "quiet",
			keys = { "esc" },
			disabled = if form.busy then "Busy" else nil,
			actions = { click = "bot-sheet-cancel" },
		}),
		ui.button(if form.mode == "new" then "Create" else "Save", {
			key = "submit",
			variant = "primary",
			keys = { "enter" },
			busy = form.busy,
			disabled = if form.busy then nil else submitDisabled,
			actions = { click = "bot-form-submit" },
		}),
	})
	return ui.node("overlay", {
		key = "botform",
		role = "twb.botform",
		side = "bottom",
		size = 0.5,
		variant = "inset",
		modal = true,
		head = if form.mode == "new" then "New Bot" else ("Edit " .. form.slug),
		meta = if form.mode == "edit" then ("@" .. form.slug) else nil,
		["end"] = "layer.botform.close",
		foot = "layer.botform.foot",
		actions = { outside = "bot-sheet-cancel" },
	}, body)
end

local function botConfirmView(confirm: BotConfirm): Node
	local body: { Node } = {
		ui.text({ ui.span("Removes bot profile @" .. confirm.slug .. ".", "muted") }),
	}
	if confirm.error ~= nil and confirm.error ~= "" then
		body[#body + 1] = ui.text({ ui.span(confirm.error :: string, "error") })
	end
	body[#body + 1] = ui.node("row", { key = "foot", gap = "sm", justify = "end" }, {
		ui.button("Cancel", {
			key = "cancel",
			variant = "quiet",
			keys = { "esc" },
			disabled = if confirm.busy then "Busy" else nil,
			actions = { click = "bot-sheet-cancel" },
		}),
		ui.button("Delete", {
			key = "delete",
			variant = "danger",
			keys = { "enter" },
			busy = confirm.busy,
			disabled = if confirm.busy then nil else botMutationDisabled(),
			actions = { click = "bot-delete-confirm" },
		}),
	})
	return ui.node("overlay", {
		key = "botconfirm",
		role = "twb.botconfirm",
		icon = "trash",
		head = "Delete " .. confirm.name .. "?",
		size = "sm",
		modal = true,
		foot = "layer.botconfirm.foot",
		actions = { outside = "bot-sheet-cancel" },
	}, body)
end

-- Dock ------------------------------------------------------------------------

-- The dock: the notice line when one is set, else the key legend of the current mode.
local function dockView(state: BlockState, snap: model.Snapshot?): Node
	local parts: { Node } = {}
	if state.notice ~= nil then
		local tone = if state.notice.tone == "warn" then "warning" else state.notice.tone
		parts[#parts + 1] = ui.text({ ui.span(state.notice.text, tone) })
		return ui.col(parts)
	end
	local mode = "list"
	local hasBoard = snap ~= nil and (snap :: model.Snapshot).board.state ~= "missing"
	local hasRows = false
	if state.composer then
		mode = "composer"
	elseif snap ~= nil and findCard(snap :: model.Snapshot, state.selected) ~= nil and wakeEditActive(state, snap :: model.Snapshot, findCard(snap :: model.Snapshot, state.selected)) then
		mode = "wakeEdit"
	elseif state.botConfirm ~= nil then
		mode = "botconfirm"
	elseif state.botForm ~= nil then
		mode = "botform"
	elseif state.drawer and snap ~= nil and findCard(snap :: model.Snapshot, state.selected) ~= nil then
		mode = "drawer"
	elseif state.tab == "monitors" then
		mode = "monitors"
	elseif state.tab == "bots" then
		mode = "bots"
		hasRows = snap ~= nil and #(snap :: model.Snapshot).bots > 0
	else
		hasRows = hasBoard and #visibleCards(state, snap :: model.Snapshot) > 0
	end
	local legend = model.legend(mode, hasBoard, hasRows, hasNeedsYou(snap))
	parts[#parts + 1] = with(ui.text({ ui.span(legend, "muted") }), { key = "keys" })
	return ui.col(parts)
end

-- Keys ------------------------------------------------------------------------

local function clearSticky(state: BlockState)
	if state.notice ~= nil and state.notice.sticky then
		state.notice = nil
	end
end

-- Keeps the selection inside the visible list after a filter, owner or feed change.
refocus = function(state: BlockState, snap: model.Snapshot?)
	if snap == nil then
		return
	end
	-- The open drawer pins its card: while the card still exists in the snapshot,
	-- filters and snapshots never move the selection out from under the composer.
	if state.drawer and findCard(snap, state.selected) ~= nil then
		return
	end
	local cards = visibleCards(state, snap :: model.Snapshot)
	for i = 1, #cards do
		if cards[i].id == state.selected then
			return
		end
	end
	state.selected = if #cards > 0 then cards[1].id else nil
	state.timelinePage = 0
end

local function refocusBots(state: BlockState, snap: model.Snapshot?)
	if snap == nil then
		return
	end
	local bots = (snap :: model.Snapshot).bots
	if #bots == 0 then
		state.botSelected = nil
		return
	end
	for i = 1, #bots do
		if bots[i].slug == state.botSelected then
			return
		end
	end
	state.botSelected = bots[1].slug
end

local function moveBotSelection(state: BlockState, snap: model.Snapshot?, delta: number)
	if snap == nil then
		return
	end
	local bots = (snap :: model.Snapshot).bots
	if #bots == 0 then
		state.botSelected = nil
		return
	end
	local idx: number? = nil
	for i = 1, #bots do
		if bots[i].slug == state.botSelected then
			idx = i
			break
		end
	end
	local next = if idx == nil then 1 else math.min(#bots, math.max(1, (idx :: number) + delta))
	state.botSelected = bots[next].slug
end

local function moveSelection(state: BlockState, snap: model.Snapshot, delta: number)
	local cards = visibleCards(state, snap)
	if #cards == 0 then
		return
	end
	local idx = nil
	for i = 1, #cards do
		if cards[i].id == state.selected then
			idx = i
		end
	end
	local next = if idx == nil then 1 else math.min(#cards, math.max(1, idx + delta))
	state.selected = cards[next].id
	state.timelinePage = 0
end

local function openComposer(state: BlockState, cx: any)
	state.composer = true
	cx:frame({ { "focus", DRAFT_ID } })
end

local function cycleValue(list: { string }, current: string, back: boolean): string
	local i = table.find(list, current)
	if i == nil then
		i = 1
	end
	return list[((i - 1 + (if back then -1 else 1)) % #list) + 1]
end

-- Mutations --------------------------------------------------------------------

local function runMutation(state: BlockState, kind: string, argv: { string }, id: number, status: string?, mut: { act: string?, wake: string?, inline: boolean? }?)
	local inline = mut ~= nil and mut.inline == true
	local p: Pending = { id = id, status = status, cb = false, act = if mut ~= nil then mut.act else nil, wake = if mut ~= nil then mut.wake else nil }
	state.pending = p
	clearSticky(state)
	local opts = { env = envFor(feed.node), timeout_ms = 10000 }
	local ok, err = pcall(runTool, state.cx, argv, opts, function(r)
		p.cb = true
		local result = model.parseResult(r.status, r.stdout, r.stderr, r.timed_out)
		if inline and not result.ok then
			-- An editor refusal stays on the error line; the dock gets no notice.
			state.pending = nil
			local edit = state.wakeEdit
			if edit ~= nil and edit.id == id then
				edit.error = result.error
			end
			state.cx:render()
			return
		end
		local notice: Notice = model.notice(kind, id, status, result)
		notice.at = tern.now()
		state.notice = notice
		if not result.ok then
			-- A failed command releases the lock at once: the old status is the right one.
			state.pending = nil
		else
			refreshFeed()
			if inline then
				local edit = state.wakeEdit
				if edit ~= nil and edit.id == id then
					state.wakeEdit = nil
				end
			elseif kind == "comment" then
				-- Only a sent comment consumes its draft; a successful status change
				-- leaves the composer and any kept draft untouched. Drop the commented
				-- card's draft even if the drawer has moved on, or the already-sent text
				-- comes back and can be sent again. Close the composer only while the
				-- drawer is still on that card, so another card's composer stays open.
				state.drafts[id] = nil
				if state.selected == id then
					state.composer = false
				end
			end
			-- The lock's 3 s cap, from the callback.
			tern.timer(3000, function()
				if state.pending == p then
					state.pending = nil
					state.cx:render()
				end
			end)
			if not notice.sticky then
				-- The success line clears itself 6 s later, unless a newer notice replaced it.
				local at = notice.at
				tern.timer(6000, function()
					if state.notice ~= nil and state.notice.at == at then
						state.notice = nil
						state.cx:render()
					end
				end)
			end
		end
		state.cx:render()
	end)
	if not ok then
		-- The run raised synchronously (missing binary, bad argv): no callback will
		-- ever come, so the lock releases at once and the reason shows as a notice.
		state.pending = nil
		state.notice = {
			text = "#" .. tostring(id) .. " update failed: " .. tostring(err),
			tone = "error",
			sticky = true,
			at = tern.now(),
		}
		state.cx:render()
	end
end

local function chooseStatus(state: BlockState, card: model.Card, status: string)
	if status == card.status then
		return -- choosing the current status is a no-op
	end
	if state.pending ~= nil or mutationDisabled() ~= nil then
		return
	end
	runMutation(state, "status", model.statusArgv(BOARD_BIN, card.id, status), card.id, status)
end

local function dismissCard(state: BlockState, card: model.Card)
	if state.pending ~= nil then
		return
	end
	clearSticky(state)
	local snap = feed.latest
	local caps = if snap ~= nil then (snap :: model.Snapshot).board.caps else nil
	if type(caps) == "table" and caps.dismissed == false then
		-- The schema rejects the write; show the reason, run nothing.
		state.notice = { text = "Requires board v2", tone = "warning", sticky = true, at = tern.now() }
		return
	end
	if mutationDisabled() ~= nil then
		return
	end
	local status = if card.status == "dismissed" then "open" else "dismissed"
	runMutation(state, "status", model.statusArgv(BOARD_BIN, card.id, status), card.id, status)
end

local function openWakeEdit(state: BlockState, card: model.Card, cx: any)
	state.composer = false
	local w = card.wake
	local when = ""
	local note = ""
	if w ~= nil then
		when = if w.cron ~= nil then w.cron else model.wakeStamp(w)
		note = w.note or ""
	end
	state.wakeEdit = {
		id = card.id,
		when = textfield.new(when),
		note = textfield.new(note),
		focus = "when",
		error = nil,
	}
	cx:frame({ { "focus", WAKE_WHEN_ID } })
end

local function saveWakeEdit(state: BlockState, card: model.Card)
	local edit = state.wakeEdit
	if edit == nil or edit.id ~= card.id or state.pending ~= nil or mutationDisabled() ~= nil then
		return
	end
	runMutation(state, "wake", model.wakeArgv(BOARD_BIN, card.id, edit.when.text, edit.note.text), card.id, nil, {
		act = "save",
		wake = wakeSig(card),
		inline = true,
	})
end

local function sendComment(state: BlockState, card: model.Card)
	if state.pending ~= nil then
		return
	end
	local draft = state.drafts[card.id] :: any
	local body = if draft ~= nil then draft.text else ""
	if trim(body) == "" or mutationDisabled() ~= nil then
		return
	end
	runMutation(state, "comment", model.commentArgv(BOARD_BIN, card.id, body), card.id, nil)
end

local function openNewBotForm(state: BlockState, cx: any)
	clearSticky(state)
	state.botConfirm = nil
	state.botForm = {
		mode = "new",
		slug = "",
		origRole = "",
		slugField = textfield.new(""),
		nameField = textfield.new(""),
		roleField = textfield.new(""),
		focus = "slug",
		busy = false,
		error = nil,
	}
	cx:frame({ { "focus", BOT_FORM_SLUG_ID } })
end

local function openEditBotForm(state: BlockState, bot: model.Bot, cx: any)
	clearSticky(state)
	state.botConfirm = nil
	local origRole = bot.role or ""
	state.botForm = {
		mode = "edit",
		slug = bot.slug,
		origRole = origRole,
		slugField = textfield.new(bot.slug),
		nameField = textfield.new(bot.name or bot.slug),
		roleField = textfield.new(origRole),
		focus = "name",
		busy = false,
		error = nil,
	}
	cx:frame({ { "focus", BOT_FORM_NAME_ID } })
end

local function openDeleteBotConfirm(state: BlockState, bot: model.Bot)
	clearSticky(state)
	state.botForm = nil
	state.botConfirm = {
		slug = bot.slug,
		name = if bot.name ~= nil and bot.name ~= "" then bot.name else bot.slug,
		busy = false,
		error = nil,
	}
end

local function jumpBot(slug: string, cx: any): boolean
	local paneId = if RELAY then feed.botPanes[slug] else model.botPane(tern.pane.list(), BOTS_DIR, slug)
	if paneId == nil then
		return false
	end
	cx:open(model.jumpUrl({ pane = tostring(paneId), host = "local", mux = "tern", name = slug }))
	return true
end

local function scheduleClearNotice(state: BlockState, notice: Notice)
	if not notice.sticky then
		local at = notice.at
		tern.timer(6000, function()
			if state.notice ~= nil and state.notice.at == at then
				state.notice = nil
				state.cx:render()
			end
		end)
	end
end

-- A bin/bot run that raised synchronously (missing binary, bad argv): the caller
-- clears its busy/pending flag and the reason shows as a sticky dock notice.
local function botRunFailed(state: BlockState, err: any)
	state.notice = {
		text = "Could not run bin/bot: " .. tostring(err),
		tone = "error",
		sticky = true,
		at = tern.now(),
	}
	state.cx:render()
end

local function toggleBot(state: BlockState, bot: model.Bot)
	if state.botPending ~= nil or botMutationDisabled() ~= nil then
		return
	end
	local op = if bot.enabled then "disable" else "enable"
	local targetEnabled = not bot.enabled
	local bp: BotPending = { slug = bot.slug, op = op, enabled = targetEnabled, cb = false }
	state.botPending = bp
	clearSticky(state)
	local argv = model.botArgv(BOT_BIN, op, bot.slug)
	local ok, err = pcall(runTool, state.cx, argv, { env = envFor(feed.node), timeout_ms = 10000 }, function(r)
		bp.cb = true
		local res = model.parseBotResult(r.status, r.stdout, r.stderr, r.timed_out)
		if not res.ok then
			state.botPending = nil
			state.notice = {
				text = bot.slug .. " " .. op .. " failed: " .. res.error,
				tone = "error",
				sticky = true,
				at = tern.now(),
			}
		else
			refreshFeed()
			local msg = if res.head ~= "" then res.head else (op .. "d " .. bot.slug)
			local notice: Notice = { text = msg, tone = nil, sticky = false, at = tern.now() }
			state.notice = notice
			tern.timer(3000, function()
				if state.botPending == bp then
					state.botPending = nil
					state.cx:render()
				end
			end)
			scheduleClearNotice(state, notice)
		end
		state.cx:render()
	end)
	if not ok then
		state.botPending = nil
		botRunFailed(state, err)
	end
end

local function submitBotForm(state: BlockState, cx: any)
	local form = state.botForm
	if form == nil or form.busy then
		return
	end
	local _, _, submitDisabled = botFormValidation(form, feed.latest)
	if submitDisabled ~= nil then
		return
	end
	local argv: { string }
	local targetSlug: string
	if form.mode == "new" then
		targetSlug = trim(form.slugField.text)
		local fields: { name: string?, role: string? } = {}
		local nameVal = trim(form.nameField.text)
		local roleVal = trim(form.roleField.text)
		if nameVal ~= "" then
			fields.name = nameVal
		end
		if roleVal ~= "" then
			fields.role = roleVal
		end
		argv = model.botArgv(BOT_BIN, "new", targetSlug, fields)
	else
		targetSlug = form.slug
		local nameVal = trim(form.nameField.text)
		local roleVal = trim(form.roleField.text)
		local fields: { name: string?, role: string? } = { name = nameVal }
		if roleVal ~= "" or form.origRole ~= "" then
			fields.role = roleVal
		end
		argv = model.botArgv(BOT_BIN, "edit", targetSlug, fields)
	end
	form.busy = true
	form.error = nil
	local ok, err = pcall(runTool, cx, argv, { env = envFor(feed.node), timeout_ms = 10000 }, function(r)
		local res = model.parseBotResult(r.status, r.stdout, r.stderr, r.timed_out)
		if not res.ok then
			form.busy = false
			form.error = res.error
		else
			state.botForm = nil
			state.botSelected = targetSlug
			cx:frame({ { "focus", tern.json.null } })
			refreshFeed()
			local fallback = if form.mode == "new" then ("created " .. targetSlug) else ("updated " .. targetSlug)
			local notice: Notice = {
				text = if res.head ~= "" then res.head else fallback,
				tone = nil,
				sticky = false,
				at = tern.now(),
			}
			state.notice = notice
			scheduleClearNotice(state, notice)
		end
		state.cx:render()
	end)
	if not ok then
		form.busy = false
		botRunFailed(state, err)
	end
end

local function confirmDeleteBot(state: BlockState)
	local confirm = state.botConfirm
	if confirm == nil or confirm.busy or botMutationDisabled() ~= nil then
		return
	end
	confirm.busy = true
	confirm.error = nil
	local argv = model.botArgv(BOT_BIN, "rm", confirm.slug)
	local ok, err = pcall(runTool, state.cx, argv, { env = envFor(feed.node), timeout_ms = 10000 }, function(r)
		local res = model.parseBotResult(r.status, r.stdout, r.stderr, r.timed_out)
		if not res.ok then
			confirm.busy = false
			confirm.error = res.error
		else
			state.botConfirm = nil
			refreshFeed()
			local notice: Notice = {
				text = if res.head ~= "" then res.head else ("removed " .. confirm.slug),
				tone = nil,
				sticky = false,
				at = tern.now(),
			}
			state.notice = notice
			scheduleClearNotice(state, notice)
		end
		state.cx:render()
	end)
	if not ok then
		confirm.busy = false
		botRunFailed(state, err)
	end
end

local function onAction(state: BlockState, cx: any, act: string, value: any)
	local snap = feed.latest
	local card = if snap ~= nil then findCard(snap :: model.Snapshot, state.selected) else nil
	if act == "refresh" then
		refreshFeed()
	elseif act == "close" then
		state.drawer = false
		state.composer = false
		state.wakeEdit = nil
	elseif act == "status" then
		if card ~= nil and type(value) == "string" then
			chooseStatus(state, card :: model.Card, value)
		end
	elseif act == "dismiss" then
		if card ~= nil then
			dismissCard(state, card :: model.Card)
		end
	elseif act == "jump" then
		if card ~= nil and (card :: model.Card).agent ~= nil then
			cx:open(model.jumpUrl((card :: model.Card).agent :: model.JumpParams))
		end
	elseif act == "pr" then
		if card ~= nil and (card :: model.Card).pr ~= nil then
			cx:open(((card :: model.Card).pr :: model.Pr).url)
		end
	elseif act == "teams" then
		if card ~= nil and (card :: model.Card).teams ~= nil then
			cx:open((card :: model.Card).teams :: string)
		end
	elseif act == "older" then
		state.timelinePage += 1
	elseif act == "send" then
		if card ~= nil then
			sendComment(state, card :: model.Card)
		end
	elseif act == "wake" then
		if card ~= nil and type(value) == "string" and value ~= "" and state.pending == nil and mutationDisabled() == nil then
			local c = card :: model.Card
			local preset = value
			runMutation(state, "wake", model.wakeArgv(BOARD_BIN, c.id, preset, nil), c.id, nil, { act = preset, wake = wakeSig(c) })
		end
	elseif act == "wake-clear" then
		if card ~= nil and state.pending == nil and mutationDisabled() == nil then
			local c = card :: model.Card
			runMutation(state, "wake", model.wakeClearArgv(BOARD_BIN, c.id), c.id, nil, { act = "clear", wake = wakeSig(c) })
		end
	elseif act == "wake-edit" then
		if card ~= nil and state.pending == nil then
			openWakeEdit(state, card :: model.Card, cx)
		end
	elseif act == "wake-cancel" then
		if state.pending == nil or state.pending.act ~= "save" then
			state.wakeEdit = nil
			cx:frame({ { "focus", tern.json.null } })
		end
	elseif act == "wake-save" then
		if card ~= nil then
			saveWakeEdit(state, card :: model.Card)
		end
	elseif act == "mention" then
		if card ~= nil and type(value) == "string" and not draftFrozen(state, (card :: model.Card).id) then
			local draft = draftFor(state, (card :: model.Card).id) :: any
			textfield.insert(draft, "@" .. value .. " ")
			openComposer(state, cx)
		end
	elseif act == "bot-new" then
		if state.botPending == nil then
			openNewBotForm(state, cx)
		end
	elseif act == "bot-select" then
		if type(value) == "string" then
			clearSticky(state)
			state.botSelected = value
		end
	elseif act == "bot-jump" then
		if type(value) == "string" then
			clearSticky(state)
			state.botSelected = value
			jumpBot(value, cx)
		end
	elseif act == "bot-edit" then
		if type(value) == "string" and state.botPending == nil then
			state.botSelected = value
			local bot = findBotInSnap(snap, value)
			if bot ~= nil then
				openEditBotForm(state, bot :: model.Bot, cx)
			end
		end
	elseif act == "bot-enable" or act == "bot-disable" then
		if type(value) == "string" then
			state.botSelected = value
			local bot = findBotInSnap(snap, value)
			if bot ~= nil then
				toggleBot(state, bot :: model.Bot)
			end
		end
	elseif act == "bot-delete" then
		if type(value) == "string" and state.botPending == nil then
			state.botSelected = value
			local bot = findBotInSnap(snap, value)
			if bot ~= nil then
				openDeleteBotConfirm(state, bot :: model.Bot)
			end
		end
	elseif act == "bot-sheet-cancel" then
		if state.botForm ~= nil and not (state.botForm :: BotForm).busy then
			state.botForm = nil
			cx:frame({ { "focus", tern.json.null } })
		elseif state.botConfirm ~= nil and not (state.botConfirm :: BotConfirm).busy then
			state.botConfirm = nil
		end
	elseif act == "bot-form-submit" then
		submitBotForm(state, cx)
	elseif act == "bot-delete-confirm" then
		confirmDeleteBot(state)
	end
end

-- Applies a new snapshot to one block: the drawer closes with a notice when its card
-- left the snapshot, the busy lock may release, and the selection stays in the list.
onSnapshotFor = function(state: BlockState, snap: model.Snapshot?)
	if snap == nil then
		return
	end
	if state.drawer and findCard(snap, state.selected) == nil then
		state.drawer = false
		state.composer = false
		state.wakeEdit = nil
		state.notice = {
			text = "#" .. tostring(state.selected) .. " no longer in view",
			tone = "warning",
			sticky = true,
			at = tern.now(),
		}
	end
	local edit = state.wakeEdit
	if edit ~= nil then
		local editedCard = findCard(snap, edit.id)
		if editedCard == nil or not wakeCapable(snap, editedCard) then
			state.wakeEdit = nil
		end
	end
	local p = state.pending
	if p ~= nil and p.cb then
		local c = findCard(snap, p.id)
		-- A wake releases when the card's signature differs from the one at dispatch.
		-- A comment (no status) releases on any snapshot after the callback; a status
		-- change only when the snapshot shows the status it asked for.
		if p.wake ~= nil then
			if c == nil or wakeSig(c) ~= p.wake then
				state.pending = nil
			end
		elseif p.status == nil or (c ~= nil and c.status == p.status) then
			state.pending = nil
		end
	end
	local bp = state.botPending
	if bp ~= nil and bp.cb then
		local b = findBotInSnap(snap, bp.slug)
		if b ~= nil and b.enabled == bp.enabled then
			state.botPending = nil
		end
	end
	if not hasNeedsYou(snap) and state.scope == "needs_you" then
		state.scope = "active"
	end
	refocus(state, snap)
	refocusBots(state, snap)
	clampMon(state, snap)
end

-- The block --------------------------------------------------------------------

tern.block.define("board", {
	font = "sans",
	mode = "screen",

	init = function(cx, _args, saved)
		local s = saved or {}
		local state: BlockState = {
			cx = cx,
			tab = if table.find(TABS, s.tab) then s.tab else "cards",
			kind = if table.find(KINDS, s.kind) then s.kind else "all",
			scope = if table.find(SCOPES, s.scope) then s.scope else "active",
			owner = if type(s.owner) == "string" then s.owner else "any",
			sort = if table.find(model.SORTS, s.sort) then s.sort else "updated",
			selected = if type(s.selected) == "number" then s.selected else nil,
			drafts = {},
			composer = false,
			drawer = s.drawer == true,
			monTab = if table.find(MONTABS, s.monTab) then s.monTab else "agents",
			monSelected = if type(s.monSelected) == "number" then s.monSelected else nil,
			botSelected = if type(s.botSelected) == "string" then s.botSelected else nil,
			timelinePage = if type(s.timelinePage) == "number" and s.timelinePage >= 0 then s.timelinePage else 0,
			pending = nil,
			wakeEdit = nil,
			botPending = nil,
			botForm = nil,
			botConfirm = nil,
			notice = nil,
		}
		if type(s.drafts) == "table" then
			for k, v in s.drafts do
				if type(v) == "string" then
					local id = tonumber(k)
					if id ~= nil then
						state.drafts[id] = textfield.new(v)
					end
				end
			end
		end
		blocks[#blocks + 1] = { pane = cx.pane, cx = cx, state = state }
		return state
	end,

	view = function(state: BlockState, _cx)
		local snap = feed.latest
		local main: { Node } = { headRow(), tabsRow(state, snap) }
		if RELAY and snap == nil and feed.err == nil then
			main[#main + 1] = with(ui.text({ ui.span("Waiting for the board feed…", "muted") }), { key = "body" })
		elseif snap == nil and feed.health == "error" then
			local text = feed.err or ""
			if feed.child == nil and feed.retryIn > 0 then
				text ..= " · Retrying in " .. feed.retryIn .. "s"
			end
			main[#main + 1] = with(ui.text({ ui.span(text, "error") }), { key = "body" })
		elseif snap == nil then
			main[#main + 1] = with(ui.text({ ui.span("Loading board…", "muted") }), { key = "body" })
		elseif state.tab == "bots" then
			main[#main + 1] = botsView(state, snap)
		elseif (snap :: model.Snapshot).board.state == "missing" then
			main[#main + 1] = ui.node("empty", { key = "body", icon = "inbox", title = "No board yet" })
		elseif state.tab == "monitors" then
			main[#main + 1] = monitorsView(state, snap :: model.Snapshot)
		else
			main[#main + 1] = cardsView(state, snap :: model.Snapshot)
		end
		local layer: Node? = nil
		local card = if snap ~= nil then findCard(snap :: model.Snapshot, state.selected) else nil
		if state.botConfirm ~= nil then
			layer = ui.col({ botConfirmView(state.botConfirm :: BotConfirm) })
		elseif state.botForm ~= nil then
			layer = ui.col({ botFormView(state.botForm :: BotForm, snap) })
		elseif snap ~= nil and state.drawer and card ~= nil then
			layer = ui.col({ drawerView(state, snap :: model.Snapshot, card :: model.Card) })
		end
		return {
			main = ui.node("col", { gap = "lg" }, main),
			dock = dockView(state, snap),
			layer = layer,
		}
	end,

	key = function(state: BlockState, key, cx): boolean?
		local name = key.name
		local snap = feed.latest
		local card = if snap ~= nil then findCard(snap :: model.Snapshot, state.selected) else nil

		-- The composer takes every key; Esc leaves it with the draft kept.
		-- While this card's mutation is in flight the draft is frozen: editing
		-- keys are consumed and change nothing, so text typed during the send
		-- cannot be wiped when success drops drafts[id]. Esc still leaves.
		if state.composer then
			if card == nil then
				state.composer = false
				return true
			end
			if name == "escape" then
				state.composer = false
				cx:frame({ { "focus", tern.json.null } })
				return true
			end
			if draftFrozen(state, (card :: model.Card).id) then
				return true
			end
			local draft = draftFor(state, (card :: model.Card).id) :: any
			if name == "enter" then
				sendComment(state, card :: model.Card)
			elseif name == "backspace" then
				textfield.backspace(draft)
			elseif name == "delete" then
				textfield.delete(draft)
			elseif name == "left" then
				textfield.left(draft)
			elseif name == "right" then
				textfield.right(draft)
			elseif name == "home" then
				textfield.line_start(draft)
			elseif name == "end" then
				textfield.line_end(draft)
			elseif name == "paste" or (key.text ~= nil and key.text ~= "" and not key.ctrl and not key.meta) then
				textfield.paste(draft, key.text or "")
			else
				return false
			end
			return true
		end

		-- The wake editor takes every key after the composer. Esc closes only the
		-- editor; Tab moves between the two fields; Enter saves.
		if state.wakeEdit ~= nil and (snap == nil or card == nil or not wakeEditActive(state, snap :: model.Snapshot, card :: model.Card)) then
			state.wakeEdit = nil
		end
		if state.wakeEdit ~= nil then
			local edit = state.wakeEdit :: WakeEdit
			if name == "escape" then
				if state.pending ~= nil and state.pending.act == "save" then
					return true
				end
				state.wakeEdit = nil
				cx:frame({ { "focus", tern.json.null } })
				return true
			end
			if name == "tab" then
				edit.focus = cycleValue(WAKE_FIELDS, edit.focus, key.shift == true)
				cx:frame({ { "focus", if edit.focus == "when" then WAKE_WHEN_ID else WAKE_NOTE_ID } })
				return true
			end
			if name == "enter" then
				saveWakeEdit(state, card :: model.Card)
				return true
			end
			if state.pending ~= nil and state.pending.act == "save" then
				return true
			end
			local field = if edit.focus == "note" then edit.note else edit.when
			local changed = false
			if name == "backspace" then
				changed = textfield.backspace(field)
			elseif name == "delete" then
				changed = textfield.delete(field)
			elseif name == "left" then
				textfield.left(field)
			elseif name == "right" then
				textfield.right(field)
			elseif name == "home" then
				textfield.line_start(field)
			elseif name == "end" then
				textfield.line_end(field)
			elseif name == "paste" or (key.text ~= nil and key.text ~= "" and not key.ctrl and not key.meta) then
				changed = textfield.paste(field, key.text or "")
			else
				return false
			end
			if changed then
				edit.error = nil
			end
			return true
		end

		-- Bot delete confirm modal takes every key.
		if state.botConfirm ~= nil then
			local confirm = state.botConfirm :: BotConfirm
			if name == "escape" then
				if not confirm.busy then
					state.botConfirm = nil
				end
			elseif name == "enter" then
				confirmDeleteBot(state)
			end
			return true
		end

		-- Bot New/Edit bottom sheet takes every key.
		if state.botForm ~= nil then
			local form = state.botForm :: BotForm
			if name == "escape" then
				if not form.busy then
					state.botForm = nil
					cx:frame({ { "focus", tern.json.null } })
				end
				return true
			elseif name == "tab" or name == "up" or name == "down" then
				local order = if form.mode == "new" then { "slug", "name", "role" } else { "name", "role" }
				local back = (name == "up") or (name == "tab" and key.shift == true)
				form.focus = cycleValue(order, form.focus, back)
				cx:frame({ { "focus", botFormFocusId(form) } })
				return true
			elseif name == "enter" then
				submitBotForm(state, cx)
				return true
			elseif not form.busy then
				local field = activeBotField(form)
				local changed = false
				if name == "backspace" then
					changed = textfield.backspace(field)
				elseif name == "delete" then
					changed = textfield.delete(field)
				elseif name == "left" then
					textfield.left(field)
				elseif name == "right" then
					textfield.right(field)
				elseif name == "home" then
					textfield.line_start(field)
				elseif name == "end" then
					textfield.line_end(field)
				elseif name == "paste" or (key.text ~= nil and key.text ~= "" and not key.ctrl and not key.meta) then
					changed = textfield.paste(field, key.text or "")
				end
				if changed then
					form.error = nil
				end
			end
			return true
		end

		-- r refreshes in every mode except the composer and modal bot sheets.
		if name == "r" then
			refreshFeed()
			clearSticky(state)
			return true
		end

		local drawerOpen = state.drawer and card ~= nil

		-- Tab cycles tabs everywhere except the composer and the drawer, where it is a
		-- consumed no-op so it cannot move filters behind the modal.
		if name == "tab" then
			if drawerOpen then
				return true
			end
			local i = table.find(TABS, state.tab)
			state.tab = TABS[(((if i == nil then 1 else i) - 1 + 1) % #TABS) + 1]
			if state.tab == "monitors" then
				clampMon(state, snap)
			elseif state.tab == "bots" then
				refocusBots(state, snap)
			end
			clearSticky(state)
			return true
		end

		-- The drawer: Esc closes, ↑/↓ move the card, 1-4 set status, x dismisses or
		-- restores, g jumps, p opens the PR, t opens the Teams thread, c focuses the
		-- composer; j/k/f/s/o do nothing.
		if drawerOpen then
			local c = card :: model.Card
			if name == "escape" then
				clearSticky(state)
				state.drawer = false
				state.wakeEdit = nil
			elseif name == "up" or name == "down" then
				clearSticky(state)
				if snap ~= nil then
					moveSelection(state, snap :: model.Snapshot, if name == "up" then -1 else 1)
				end
			elseif name == "j" or name == "k" or name == "f" or name == "s" or name == "o" then
				return true -- consumed no-ops
			elseif string.match(name, "^[1-5]$") ~= nil then
				local nextStatus = statusesFor(snap)[tonumber(name) :: number]
				if nextStatus == nil then
					return false
				end
				chooseStatus(state, c, nextStatus)
			elseif name == "x" then
				dismissCard(state, c)
			elseif name == "g" then
				if c.agent ~= nil then
					cx:open(model.jumpUrl(c.agent :: model.JumpParams))
				else
					return false
				end
			elseif name == "p" then
				if c.pr ~= nil then
					cx:open((c.pr :: model.Pr).url)
				else
					return false
				end
			elseif name == "t" then
				if c.teams ~= nil then
					cx:open(c.teams :: string)
				else
					return false
				end
			elseif name == "c" then
				openComposer(state, cx)
			elseif name == "w" then
				if snap ~= nil and wakeCapable(snap :: model.Snapshot, c) then
					openWakeEdit(state, c, cx)
				else
					return false
				end
			else
				return false
			end
			return true
		end

		-- Monitors: 1-3 pick the sub-tab, ↑/↓ select, Enter jumps or opens.
		if state.tab == "monitors" then
			if string.match(name, "^[1-3]$") ~= nil then
				state.monTab = MONTABS[tonumber(name) :: number]
				clampMon(state, snap)
			elseif name == "up" or name == "down" then
				moveMon(state, snap, if name == "up" then -1 else 1)
			elseif name == "enter" then
				monAct(state, cx)
			else
				return false
			end
			clearSticky(state)
			return true
		end

		-- Bots: ↑/↓ select, n new, e edit, d disable/enable, Delete/x delete, g jump.
		if state.tab == "bots" then
			-- Clear before the action, not after: d can start a bot op whose failure
			-- notice must survive the key press that triggered it.
			clearSticky(state)
			local bot = findBotInSnap(snap, state.botSelected)
			if name == "up" or name == "down" then
				moveBotSelection(state, snap, if name == "up" then -1 else 1)
			elseif name == "n" then
				if state.botPending == nil then
					openNewBotForm(state, cx)
				end
			elseif name == "e" then
				if bot ~= nil and state.botPending == nil then
					openEditBotForm(state, bot :: model.Bot, cx)
				else
					return false
				end
			elseif name == "d" then
				if bot ~= nil then
					toggleBot(state, bot :: model.Bot)
				else
					return false
				end
			elseif name == "delete" or name == "x" then
				if bot ~= nil and state.botPending == nil then
					openDeleteBotConfirm(state, bot :: model.Bot)
				else
					return false
				end
			elseif name == "g" then
				if bot ~= nil then
					return jumpBot((bot :: model.Bot).slug, cx)
				end
				return false
			else
				return false
			end
			return true
		end

		-- The card list.
		if (name == "up" or name == "k" or name == "down" or name == "j") and snap ~= nil then
			moveSelection(state, snap :: model.Snapshot, if name == "up" or name == "k" then -1 else 1)
		elseif name == "enter" then
			if card == nil then
				return false
			end
			state.drawer = true
		elseif name == "f" then
			state.kind = cycleValue(KINDS, state.kind, key.shift == true)
			refocus(state, feed.latest)
		elseif name == "s" then
			state.scope = cycleValue(scopesFor(snap), state.scope, key.shift == true)
			refocus(state, feed.latest)
		elseif name == "o" then
			local owners: { string } = { "any", "none" }
			if feed.latest ~= nil then
				owners = {}
				local opts = ownerOptions(feed.latest :: model.Snapshot)
				for i = 1, #opts do
					owners[i] = opts[i].value
				end
			end
			state.owner = cycleValue(owners, state.owner, key.shift == true)
			refocus(state, feed.latest)
		else
			return false
		end
		clearSticky(state)
		return true
	end,

	event = function(state: BlockState, ev, cx)
		local id = ev.id or ""
		if RELAY and ev.ev == "action" and id == "relay" and type(ev.value) == "string" then
			if ev.act == "relay-snap" then
				relaySnap(ev.value)
			elseif ev.act == "relay-result" then
				relayResult(ev.value)
			end
			return
		end
		if ev.ev == "select" and id == "main.tabs" then
			clearSticky(state)
			if table.find(TABS, ev.item) then
				state.tab = ev.item
				if state.tab == "monitors" then
					clampMon(state, feed.latest)
				elseif state.tab == "bots" then
					refocusBots(state, feed.latest)
				end
			end
		elseif ev.ev == "select" and id == "main.cards.bar.kinds" then
			clearSticky(state)
			if table.find(KINDS, ev.item) then
				state.kind = ev.item
				refocus(state, feed.latest)
			end
		elseif (ev.ev == "change" or ev.ev == "select") and id == "main.cards.bar.filters.scope" then
			clearSticky(state)
			local v = if type(ev.value) == "string" then ev.value else ev.item
			if table.find(scopesFor(feed.latest), v) then
				state.scope = v
				refocus(state, feed.latest)
			end
		elseif (ev.ev == "change" or ev.ev == "select") and id == "main.cards.bar.filters.owner" then
			clearSticky(state)
			local v = if type(ev.value) == "string" then ev.value else ev.item
			if type(v) == "string" then
				state.owner = v
				refocus(state, feed.latest)
			end
		elseif (ev.ev == "change" or ev.ev == "select") and id == "main.cards.bar.filters.sort" then
			clearSticky(state)
			local v = if type(ev.value) == "string" then ev.value else ev.item
			if table.find(model.SORTS, v) then
				state.sort = v
				refocus(state, feed.latest)
			end
		elseif (ev.ev == "select" or ev.ev == "activate") and id == "main.cards.list" then
			-- A single click selects and opens the drawer; a double click does the same.
			clearSticky(state)
			local n = parseItemKey(ev.item)
			if n ~= nil then
				state.selected = n
				state.timelinePage = 0
				state.drawer = true
			end
		elseif ev.ev == "select" and id == "main.mon.tabs" then
			clearSticky(state)
			if table.find(MONTABS, ev.item) then
				state.monTab = ev.item
				clampMon(state, feed.latest)
			end
		elseif (ev.ev == "select" or ev.ev == "activate") and id == "main.mon.list" then
			clearSticky(state)
			local n = parseItemKey(ev.item)
			if n ~= nil then
				state.monSelected = n
				-- A click only selects; a double click jumps or opens, like Enter.
				if ev.ev == "activate" then
					monAct(state, cx)
				end
			end
		elseif ev.ev == "action" and id == "main.mon.list" and ev.act == "mon-open" then
			-- The row's ↗ jumps or opens without waiting for a second click.
			clearSticky(state)
			local n = parseItemKey(ev.item)
			if n ~= nil then
				state.monSelected = n
			end
			monAct(state, cx)
		elseif ev.ev == "focus" and (id == WAKE_WHEN_ID or id == WAKE_NOTE_ID) and state.wakeEdit ~= nil then
			state.composer = false
			local edit = state.wakeEdit :: WakeEdit
			edit.focus = if id == WAKE_NOTE_ID then "note" else "when"
			cx:frame({ { "focus", id } })
		elseif (ev.ev == "change" or ev.ev == "edit") and (id == WAKE_WHEN_ID or id == WAKE_NOTE_ID) and state.wakeEdit ~= nil then
			local edit = state.wakeEdit :: WakeEdit
			local saving = state.pending ~= nil and state.pending.act == "save"
			if not saving and type(ev.value) == "string" then
				textfield.set(if id == WAKE_NOTE_ID then edit.note else edit.when, ev.value)
				edit.error = nil
			end
		elseif ev.ev == "focus" and id == DRAFT_ID then
			state.composer = true
			cx:frame({ { "focus", DRAFT_ID } })
		elseif (ev.ev == "change" or ev.ev == "edit") and id == DRAFT_ID then
			-- The input node reports its own value; while this card's mutation is
			-- in flight the draft stays frozen and the next view snaps the field
			-- back. A value for another card never arrives on this id.
			local snap = feed.latest
			local card = if snap ~= nil then findCard(snap, state.selected) else nil
			if card ~= nil and not draftFrozen(state, (card :: model.Card).id) and type(ev.value) == "string" then
				textfield.set(draftFor(state, (card :: model.Card).id), ev.value)
			end
		elseif ev.ev == "focus" and state.botForm ~= nil then
			local form = state.botForm :: BotForm
			if id == BOT_FORM_SLUG_ID and form.mode == "new" then
				form.focus = "slug"
				cx:frame({ { "focus", id } })
			elseif id == BOT_FORM_NAME_ID then
				form.focus = "name"
				cx:frame({ { "focus", id } })
			elseif id == BOT_FORM_ROLE_ID then
				form.focus = "role"
				cx:frame({ { "focus", id } })
			end
		elseif ev.ev == "action" then
			onAction(state, cx, ev.act or "", ev.value)
		end
	end,

	save = function(state: BlockState)
		local drafts: { [string]: string } = {}
		for id, d in state.drafts do
			drafts[tostring(id)] = (d :: any).text
		end
		local saved: { [string]: any } = {
			tab = state.tab,
			kind = state.kind,
			scope = state.scope,
			owner = state.owner,
			sort = state.sort,
			selected = state.selected,
			drawer = state.drawer,
			monTab = state.monTab,
			monSelected = state.monSelected,
			botSelected = state.botSelected,
			timelinePage = state.timelinePage,
			drafts = drafts,
		}
		return saved
	end,
})
