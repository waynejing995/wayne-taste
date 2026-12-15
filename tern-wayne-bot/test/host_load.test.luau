-- U18/U21-U26/U30 — host.luau v2 under the fake tern: the Board block loads with the
-- reader spawned on the resolved Node, renders the card list with the bottom drawer,
-- the Monitors tab, the dismiss action, the busy lock and the composer, and the widget
-- renders the pill; an idle host (no bots directory) spawns nothing and renders nothing.

local fake = fake_tern
local model = require("model")

local HOME = "/faketest"
fake.env.WAYNE_TWB_NODE = "/fake/node"
fake.env.PATH = "/usr/bin"
fake.env.HOME = HOME
fake.env.WAYNE_BOARD_BIN = "/fake/board"
fake.env.WAYNE_BOT_BIN = "/fake/bot"
fake.versions["/fake/node"] = "v22.22.1"
fake.versions["node"] = "v18.19.1"
fake.fsExists["/fake/board"] = true
fake.fsExists["/fake/bot"] = true
fake.fsExists[HOME .. "/.wayne/bots"] = true
local COMMENT_OK = { status = 0, stdout = "comment #9 on #12\nwake atlas: delivered\n", stderr = "", timed_out = false }
fake.runResults.comment = COMMENT_OK

local host = require("host")
assert(host ~= nil, "host module loads")
local def = fake.blocks.board

assert(fake.blocks.board ~= nil, "block board is defined")
assert(fake.blocks.board.init ~= nil and fake.blocks.board.view ~= nil, "block def has init and view")
assert(fake.widgets.board ~= nil, "widget board is registered")
assert(fake.widgets.board.name == "Board", "widget name")
assert(fake.widgets.board.description == "Cards that need you and active cards", "widget description")
assert(fake.widgets.board.render ~= nil, "widget has a render")

-- Node resolution: the env candidate wins over the PATH node; the reader then spawns.
local versionRuns = 0
for _, r in fake.runs do
	if r.argv[2] == "--version" then
		versionRuns += 1
	end
end
assert(versionRuns >= 1, "at least the env candidate was version-checked")
assert(#fake.spawns == 1, "one reader spawned, saw " .. #fake.spawns)
local reader = fake.spawns[1]
assert(reader.argv[1] == "/fake/node", "reader runs the resolved node: " .. reader.argv[1])
assert(reader.argv[2] == "--no-warnings", "--no-warnings flag")
assert(reader.argv[3] == "/fake/plugin/lib/twb.mjs", "reader argv is the plugin's twb.mjs: " .. reader.argv[3])
assert(reader.argv[4] == "watch", "reader argv is watch")
assert(reader.opts.split == "lines", "reader output splits by lines")
assert(reader.opts.env.PATH == "/fake:/usr/bin", "reader env puts the node dir first: " .. reader.opts.env.PATH)
print("PASS U18 host loads: block defined, widget registered, reader spawned on the resolved Node")

-- Fixtures --------------------------------------------------------------------

-- JSON encoder for v2 snapshot fixtures: arrays are tables with a positive length
-- (or empty), everything else an object; nil members are dropped, as the decoder does.
local function json(v): string
	if v == nil then
		return "null"
	end
	local t = type(v)
	if t == "boolean" then
		return if v then "true" else "false"
	elseif t == "number" then
		return if v == math.floor(v) then string.format("%d", v) else tostring(v)
	elseif t == "string" then
		local out = string.gsub(v, "[\\\"]", function(c)
			return "\\" .. c
		end)
		out = string.gsub(out, "\n", "\\n")
		return '"' .. out .. '"'
	elseif t == "table" then
		if #v > 0 or next(v) == nil then
			local parts = {}
			for i = 1, #v do
				parts[i] = json(v[i])
			end
			return "[" .. table.concat(parts, ",") .. "]"
		end
		local parts = {}
		for k, val in v do
			parts[#parts + 1] = json(tostring(k)) .. ":" .. json(val)
		end
		return "{" .. table.concat(parts, ",") .. "}"
	end
	return tostring(v)
end

local function agentObj()
	return {
		bot = "atlas",
		name = "feat-x",
		host = "local",
		mux = "tern",
		pane = "26199300505603",
		phase = "asking",
		phaseAt = "2026-12-09T09:55:00.000Z",
		since = "2026-12-09T09:00:00.000Z",
		goal = "Confirm the WAL replay lag",
		inferred = true,
	}
end

local function card12()
	return {
		id = 12,
		title = "Investigate WAL stall on standby",
		kind = "work",
		status = "waiting",
		owner = "atlas",
		watchers = { "devkit" },
		links = { "https://github.com/example/tern/issues/12" },
		summary = "Needs @devkit confirmation on standby WAL replay timing.",
		createdBy = "atlas",
		createdAt = "2026-12-09T08:00:00.000Z",
		updatedAt = "2026-12-09T09:30:00.000Z",
		commentCount = 3,
		pending = {
			{ bot = "devkit", eventId = 8, kind = "comment", actor = "atlas", at = "2026-12-09T09:05:00.000Z" },
			{ bot = "devkit", eventId = 7, kind = "comment", actor = "atlas", at = "2026-12-09T09:00:00.000Z" },
			{ bot = "atlas", eventId = 6, kind = "create", actor = "scout", at = "2026-12-09T08:00:00.000Z" },
		},
		agent = agentObj(),
		pr = {
			repo = "devkit/widgets",
			number = 1696,
			url = "https://github.com/devkit/widgets/pull/1696",
			prState = "open",
			ciState = "failure",
			reviewVerdict = "approved",
			watched = true,
			inferred = false,
		},
		teams = "https://teams.microsoft.com/l/message/19%3Aabc%40thread.skype/1797?parentMessageId=1797",
		timeline = {
			{ type = "event", id = 1, at = "2026-12-09T08:00:00.000Z", actor = "atlas", kind = "created", text = "created by atlas", mentions = {} },
			{ type = "comment", id = 2, at = "2026-12-09T08:10:00.000Z", actor = "atlas", kind = "comment", text = "Checked primary logs.", mentions = {} },
			{ type = "comment", id = 3, at = "2026-12-09T09:00:00.000Z", actor = "atlas", kind = "comment", text = "@devkit please check whether replay lag matches.", mentions = { "devkit" } },
		},
	}
end

local function card13()
	return {
		id = 13,
		title = "Audit worker retry backoff",
		kind = "routine",
		status = "open",
		watchers = {},
		links = {},
		summary = "",
		createdBy = "scout",
		createdAt = "2026-12-09T07:00:00.000Z",
		updatedAt = "2026-12-09T07:05:00.000Z",
		commentCount = 0,
		pending = {},
		timeline = {},
	}
end

local botsList = {
	{ slug = "atlas", name = "Atlas", role = "home", enabled = true, presence = "online", peer = { pid = 12, sessionId = "s1", cwd = "/", updatedAt = "2026-12-09T09:59:00.000Z" } },
	{ slug = "devkit", name = "Devkit", role = "dev", enabled = true, presence = "exited", peer = { pid = 13, sessionId = "s2", cwd = "/", updatedAt = "2026-12-09T09:50:00.000Z" } },
	{ slug = "off-bot", name = "Off Bot", role = "dev", enabled = false, presence = "offline" },
}

local function snapshot(opts): string
	opts = opts or {}
	local pr = {
		repo = "devkit/widgets",
		number = 1696,
		url = "https://github.com/devkit/widgets/pull/1696",
		prState = "open",
		ciState = "failure",
		reviewVerdict = "approved",
		watched = true,
		inferred = false,
		owner = "atlas",
		note = "side pane",
		addedAt = "2026-12-08T10:00:00.000Z",
	}
	local monitors = opts.monitors or {
		agents = {
			agentObj(),
			{ bot = "scout", name = "scout-runner", host = "box2", mux = "tmux", pane = "main:1.0", phase = "working", phaseAt = "2026-12-09T09:40:00.000Z", since = "2026-12-09T09:00:00.000Z", goal = "Run the daily sweeps", inferred = false },
		},
		prs = { pr },
		crons = {
			{ bot = "atlas", job = "daily-digest", fires = 12, next = "2026-12-10T15:30:00.000Z", lastStatus = "ok", lastAt = "2026-12-09T15:30:00.000Z", lastDetail = "Sent digest\nSecond line" },
		},
	}
	return json({
		v = 2,
		at = "2026-12-09T10:00:05.000Z",
		board = {
			path = "/fake/b/wayne-bot.sqlite",
			state = opts.state or "ok",
			error = opts.error,
			schema = opts.schema or 1,
			caps = {
				kind = true,
				dismissed = if opts.dismissed then true else false,
				needsYou = if opts.needsYou then true else false,
				agentName = true,
				prRef = true,
				prLive = false,
			},
		},
		counts = opts.counts or { open = 1, working = 0, waiting = 1, needs_you = 0, done = 1, dismissed = 0, pendingWakes = 3, kinds = { work = 1, decision = 0, alert = 0, review = 0, routine = 1 } },
		cards = opts.cards or { card12(), card13() },
		monitors = opts.monitors or monitors,
		bots = opts.bots or botsList,
		warnings = {},
	})
end

-- Tree helpers ----------------------------------------------------------------

local function deepHas(node, needle)
	if type(node) == "string" then
		return string.find(node, needle, 1, true) ~= nil
	end
	if type(node) ~= "table" then
		return false
	end
	for _, v in node do
		if deepHas(v, needle) then
			return true
		end
	end
	return false
end

local function findAll(node, match, out)
	out = out or {}
	if type(node) == "table" then
		if match(node) then
			out[#out + 1] = node
		end
		for _, v in node do
			findAll(v, match, out)
		end
	end
	return out
end

local function findNode(node, match)
	local found = findAll(node, match, {})
	if #found > 0 then
		return found[1]
	end
	return nil
end

local function roleNode(root, role)
	return findNode(root, function(n)
		return type(n) == "table" and n.p ~= nil and n.p.role == role
	end)
end

-- The runtime rejects two children of one node that share a key; the fake ui does not
-- check, so every node of a view is walked here with that rule.
local function assertUniqueChildKeys(node, label)
	if type(node) ~= "table" then
		return
	end
	if type(node.c) == "table" then
		local seen = {}
		for _, child in node.c do
			local key = if type(child) == "table" and type(child.p) == "table" then child.p.key else nil
			if key ~= nil then
				assert(seen[key] == nil, label .. ": duplicate child key " .. tostring(key))
				seen[key] = true
			end
		end
	end
	for _, v in node do
		assertUniqueChildKeys(v, label)
	end
end

local function findButton(root, label)
	return findNode(root, function(n)
		return type(n) == "table" and n.k == "button" and n.p ~= nil and n.p.t == label
	end)
end

local function itemText(item)
	if type(item.label) == "string" then
		return item.label
	end
	local out = ""
	for i = 1, #item.label do
		out ..= tostring(item.label[i].t)
	end
	return out
end

-- The widget before the first snapshot.
local v0 = fake.widgets.board.render(nil)
assert(v0.text == "Board" and v0.tone == "muted", "widget before the first snapshot: " .. tostring(v0.text))
assert(v0.card ~= nil and v0.card[1].text == "No board yet", "hover card before a snapshot")

-- The block: init and view before the first snapshot.
local cxr = fake.cx()
local cx = cxr.cx
local state = def.init(cx, {}, nil)
assert(state ~= nil, "init returns a state")
assert(state.tab == "cards" and state.kind == "all" and state.scope == "active" and state.owner == "any", "init defaults")

local earlyView = def.view(state, cx)
assert(deepHas(earlyView, "Loading board…"), "body reads Loading board… before the first snapshot")
assert(not deepHas(earlyView, "skeleton"), "no skeleton")

-- A missing board.
reader.opts.stdout(snapshot({ state = "missing" }))
local vwMissing = fake.widgets.board.render(nil)
assert(vwMissing.text == "No board · 1/3 bots", "missing-board widget text: " .. vwMissing.text)
assert(vwMissing.tone == "muted", "missing-board widget is muted")
local view = def.view(state, cx)
assert(type(view) == "table" and view.main ~= nil, "missing-board view renders")
assert(deepHas(view, "No board yet"), "missing board shows the empty state")
assert(deepHas(view, "Tab tabs · r refresh"), "legend scoped to no board")
print("PASS U18 missing board renders the empty state and the muted widget")

-- A populated board (v1: waiting is muted, bound asking agent not double-counted).
local populatedJson = snapshot({})
reader.opts.stdout(populatedJson)
local vwLive = fake.widgets.board.render(nil)
assert(vwLive.text == "2 active · 1/3 bots", "populated widget text: " .. vwLive.text)
assert(vwLive.tone == nil, "waiting alone does not warn")
assert(cxr.renders >= 1, "the feed re-rendered the live block (renders: " .. cxr.renders .. ")")
assert(fake.refreshCount >= 2, "the feed refreshed the chrome (refreshes: " .. fake.refreshCount .. ")")

view = def.view(state, cx)
assert(findNode(view, function(n)
	return type(n) == "table" and n.p ~= nil and n.p.key == "split"
end) == nil, "no split row")
assert(deepHas(view, "Investigate WAL stall on standby"), "list shows the card title")
assert(deepHas(view, "Audit worker retry backoff"), "list shows the second card")
assert(deepHas(view, "↑↓ select · Enter open · f kind · s scope · o owner"), "legend scoped to cards with rows")
assert(not deepHas(view, "No board yet"), "the empty state is gone")

-- Head and tabs.
assert(roleNode(view, "twb.head") ~= nil, "head carries role twb.head")
local tabs = roleNode(view, "twb.tabs")
assert(tabs ~= nil, "tabs carry role twb.tabs")
assert(tabs.p.items[1].label == "Cards 2", "cards tab label is one plain string")
assert(tabs.p.items[2].label == "Monitors 4", "monitors tab label is one plain string")
assert(tabs.p.items[3].label == "Bots 1/3", "bots tab label is one plain string")

-- Toolbar: kind tabs with counts, scope and owner selects. A kind counting 0 is hidden,
-- so All, Work and Routine remain and Decision 0 does not.
local kinds = roleNode(view, "twb.kinds")
assert(kinds ~= nil and #kinds.p.items == 3, "zero-count kinds are hidden: " .. tostring(kinds and #kinds.p.items))
assert(kinds.p.items[1].label == "All 2", "all count is one plain string")
assert(kinds.p.items[2].label == "Work 1", "work count is one plain string")
assert(kinds.p.items[3].label == "Routine 1", "routine count is one plain string")
assert(not deepHas(kinds, "Decision"), "a zero-count kind tab is hidden")
do
	local bar = findNode(view, function(n)
		return type(n) == "table" and n.k == "row" and n.p ~= nil and n.p.key == "bar"
	end)
	assert(bar ~= nil and bar.p.justify == "between", "the toolbar separates kinds from the selects")
	assert(#bar.c == 2 and bar.c[2].p.key == "filters", "the selects sit in their own group")
	assert(bar.c[2].c[1].p.key == "scope" and bar.c[2].c[2].p.key == "owner" and bar.c[2].c[3].p.key == "sort", "filter group order")
end
-- f/F still cycles every kind, and the kind in force stays visible even at count 0.
def.key(state, { name = "f" }, cx)
assert(state.kind == "work", "f moves to the next kind")
def.key(state, { name = "f" }, cx)
assert(state.kind == "decision", "f reaches a zero-count kind")
view = def.view(state, cx)
kinds = roleNode(view, "twb.kinds")
assert(#kinds.p.items == 4 and kinds.p.items[3].label == "Decision 0", "the selected zero-count kind stays shown as a plain string")
def.key(state, { name = "f", shift = true }, cx)
def.key(state, { name = "f", shift = true }, cx)
assert(state.kind == "all", "shift-f cycles back to all")
view = def.view(state, cx)
local scopeSel = findNode(view, function(n)
	return type(n) == "table" and n.k == "select" and n.p ~= nil and n.p.key == "scope"
end)
assert(scopeSel ~= nil and scopeSel.p.value == "active", "scope select defaults to active")
assert(scopeSel.p.options[1].label == "Active" and scopeSel.p.options[7].label == "All", "scope options")
local ownerSel = findNode(view, function(n)
	return type(n) == "table" and n.k == "select" and n.p ~= nil and n.p.key == "owner"
end)
assert(ownerSel ~= nil, "owner select present")
assert(ownerSel.p.options[1].label == "All owners", "owner option 1: " .. ownerSel.p.options[1].label)
assert(ownerSel.p.options[2].label == "@atlas" and ownerSel.p.options[3].label == "@devkit", "owner slug options")
assert(ownerSel.p.options[5].label == "Unassigned", "unassigned option")

-- The list items.
local list = roleNode(view, "twb.list")
assert(list ~= nil and list.k == "list", "cards list with role twb.list")
assert(#list.c == 2, "two cards listed: " .. #list.c)
assert(list.c[1].p.label == "#12 Investigate WAL stall on standby", "item label is #id title")
assert(string.find(list.c[1].p.detail, "@atlas · asking", 1, true) ~= nil, "item detail names the owner and agent: " .. tostring(list.c[1].p.detail))
assert(string.find(list.c[1].p.detail, "PR #1696 open", 1, true) ~= nil, "item detail names the PR")
assert(list.c[1].p.value[1].t == "\u{25CF} " and list.c[1].p.value[1].s == "muted", "waiting dot is muted")
assert(list.c[1].p.value[2].t == "waiting" and list.c[1].p.value[2].s == "muted", "waiting word is muted")
assert(list.c[1].p.icon == "wrench" and list.c[1].p.tone == "accent", "work icon toned")
assert(list.c[2].p.label == "#13 Audit worker retry backoff", "second item label")
local sortSel = roleNode(view, "twb.sort")
assert(sortSel ~= nil and sortSel.p.key == "sort" and sortSel.p.value == "updated", "sort select present with role twb.sort")

-- Every kind shows the icon Tern ships for it.
local EXPECT_ICON = { work = "wrench", decision = "scale", alert = "warn", review = "eye", routine = "repeat" }
local kindIconState = def.init(cx, {}, nil)
for _, kind in ipairs({ "work", "decision", "alert", "review", "routine" }) do
	local c = card12()
	c.kind = kind
	c.status = "open"
	reader.opts.stdout(snapshot({ cards = { c } }))
	local kindList = roleNode(def.view(kindIconState, cx), "twb.list")
	assert(kindList ~= nil and #kindList.c == 1, "one card listed for kind " .. kind)
	assert(kindList.c[1].p.icon == EXPECT_ICON[kind], kind .. " icon: " .. tostring(kindList.c[1].p.icon))
end
reader.opts.stdout(populatedJson)

-- Empty texts.
def.event(state, { ev = "change", id = "main.cards.bar.filters.scope", value = "done" }, cx)
view = def.view(state, cx)
assert(deepHas(view, "No done cards"), "scope-empty text")
def.event(state, { ev = "change", id = "main.cards.bar.filters.scope", value = "all" }, cx)
def.event(state, { ev = "change", id = "main.cards.bar.filters.owner", value = "off-bot" }, cx)
view = def.view(state, cx)
assert(deepHas(view, "No matching cards"), "owner-only empty text")
def.event(state, { ev = "change", id = "main.cards.bar.filters.owner", value = "any" }, cx)
def.event(state, { ev = "select", id = "main.cards.bar.kinds", item = "decision" }, cx)
view = def.view(state, cx)
assert(deepHas(view, "No decision cards"), "scope all drops the scope word for a kind")
def.event(state, { ev = "change", id = "main.cards.bar.filters.scope", value = "waiting" }, cx)
view = def.view(state, cx)
assert(deepHas(view, "No waiting decision cards"), "scope and kind both name the empty list")
def.event(state, { ev = "select", id = "main.cards.bar.kinds", item = "all" }, cx)
def.event(state, { ev = "change", id = "main.cards.bar.filters.scope", value = "active" }, cx)
assert(state.selected == 12, "refocus selects the first visible card: " .. tostring(state.selected))
print("PASS U22 cards view has no split row, toolbar and list render")

-- The drawer ------------------------------------------------------------------

-- Tern reports the click as the row's full dotted node id, not the bare key.
def.event(state, { ev = "select", id = "main.cards.list", item = "main.cards.list.12" }, cx)
assert(state.selected == 12 and state.drawer == true, "a single click on a dotted item id opens the drawer")
state.drawer = false
def.event(state, { ev = "activate", id = "main.cards.list", item = "12" }, cx)
assert(state.selected == 12 and state.drawer == true, "a double click on a bare item id opens the drawer")
view = def.view(state, cx)
assert(view.layer ~= nil, "layer holds the drawer")
local ov = findNode(view.layer, function(n)
	return type(n) == "table" and n.k == "overlay"
end)
assert(ov ~= nil, "layer has an overlay")
assert(ov.p.side == "bottom" and ov.p.size == 0.62 and ov.p.variant == "inset" and ov.p.modal == true, "drawer shape")
assert(ov.p.actions ~= nil and ov.p.actions.outside == "close", "outside press closes")
assert(ov.p.head == "#12 Investigate WAL stall on standby", "drawer head is #id title")
assert(ov.p.meta == "work", "drawer meta is the kind")
assert(ov.p.role == "twb.drawer", "drawer role")
assert(ov.p["end"] == "layer.drawer.close" and ov.p.foot == "layer.drawer.composer", "end and foot children")

assert(roleNode(view.layer, "twb.actions") ~= nil, "action row role")
local waitingBtn = findButton(view.layer, "Waiting")
assert(waitingBtn ~= nil and waitingBtn.p.disabled == "Current status", "current status disabled")
assert(findButton(view.layer, "Open") ~= nil and findButton(view.layer, "Open").p.disabled == nil, "open enabled")
assert(findButton(view.layer, "Working") ~= nil and findButton(view.layer, "Done") ~= nil, "status buttons present")
local dismiss = findButton(view.layer, "Ignore")
assert(dismiss ~= nil and dismiss.p.disabled == "Requires board v2", "dismiss disabled without caps")

local live = roleNode(view.layer, "twb.live")
assert(live ~= nil, "live strip role")
assert(live.p.tone == "warning", "asking agent tones the strip warning")
local agentRow = findNode(live, function(n)
	return type(n) == "table" and n.p ~= nil and n.p.key == "agent"
end)
assert(agentRow ~= nil and agentRow.c[1].k == "text" and agentRow.c[1].p.spans[1].t == "\u{25CF} " and agentRow.c[1].p.spans[1].s == "warning", "drawer agent line starts with phase dot")
local jumpBtn = findButton(view.layer, "↗ Jump")
assert(jumpBtn ~= nil and jumpBtn.p.actions.click == "jump", "jump button")
local pills = findAll(view.layer, function(n)
	return type(n) == "table" and n.p ~= nil and n.p.role == "twb.pill"
end)
assert(#pills == 3, "three pills: " .. #pills)
assert(pills[1].p.t == "open" and pills[2].p.t == "CI ✕" and pills[3].p.t == "approved", "pr, ci and review pills")
assert(findButton(view.layer, "GitHub ↗") ~= nil, "github button")
assert(findButton(view.layer, "Teams ↗") ~= nil and findButton(view.layer, "Teams ↗").p.actions.click == "teams", "teams button")
assert(deepHas(view.layer, "PR #1696"), "pr line names the number")

local summary = findNode(view.layer, function(n)
	return type(n) == "table" and n.k == "md" and n.p ~= nil and n.p.key == "summary"
end)
assert(summary ~= nil and summary.p.run == false, "summary md, run disabled")
assert(string.find(summary.p.text, "@devkit confirmation", 1, true) ~= nil, "summary text")
assert(summary.p.marks ~= nil and summary.p.marks[1].t == "@devkit", "summary md keeps marks")

local timeline = roleNode(view.layer, "twb.timeline")
assert(timeline ~= nil, "timeline role")
local events = findAll(view.layer, function(n)
	return type(n) == "table" and n.p ~= nil and n.p.role == "twb.event"
end)
local comments = findAll(view.layer, function(n)
	return type(n) == "table" and n.p ~= nil and n.p.role == "twb.comment"
end)
assert(#events == 1 and #comments == 2, "one event and two comments: " .. #events .. "/" .. #comments)
assert(comments[1].p.text == "@devkit please check whether replay lag matches.", "newest comment first: " .. comments[1].p.text)
assert(comments[1].p.marks ~= nil, "comment md keeps marks")
assert(events[1].k == "text" and string.find(events[1].p.spans[1].t, "created by atlas", 1, true) ~= nil, "event is a muted line")
assert(findButton(view.layer, "Load older") == nil, "load older hidden when the window covers all")

local chips = roleNode(view.layer, "twb.chips")
assert(chips ~= nil and #chips.c == 2, "chips for enabled bots only: " .. tostring(chips and #chips.c))
assert(chips.c[1].p.t == "@atlas" and chips.c[2].p.t == "@devkit", "chip labels")
assert(chips.c[1].p.role == "twb.chip" and chips.c[1].p.tone == "success", "online chip carries role twb.chip and tone success")
assert(chips.c[2].p.role == "twb.chip" and chips.c[2].p.tone == "muted", "non-online chip carries role twb.chip and tone muted")
assert(chips.c[1].p.actions.click == "mention=atlas", "chip inserts a mention")
local input = findNode(view.layer, function(n)
	return type(n) == "table" and n.k == "input" and n.p ~= nil and n.p.key == "draft"
end)
assert(input ~= nil and input.p.placeholder == "Comment on #12", "composer placeholder")
assert(input.p.buttons[1].act == "send" and input.p.buttons[1].disabled == "Write a comment first", "send disabled on blank draft")
local closeBtn = findButton(view.layer, "✕")
assert(closeBtn ~= nil and closeBtn.p.actions.click == "close", "✕ button closes")
print("PASS U22 drawer shape, roles, live strip, timeline and composer render")

-- Drawer keys: j/k are consumed no-ops, ↑/↓ move the card and the drawer follows.
assert(def.key(state, { name = "j" }, cx) == true, "j is consumed")
assert(state.selected == 12, "j does not move the selection")
assert(def.key(state, { name = "k" }, cx) == true, "k is consumed")
assert(def.key(state, { name = "f" }, cx) == true and state.kind == "all", "f is consumed behind the modal")
assert(def.key(state, { name = "s" }, cx) == true and state.scope == "active", "s is consumed behind the modal")
assert(def.key(state, { name = "o" }, cx) == true and state.owner == "any", "o is consumed behind the modal")
assert(def.key(state, { name = "tab" }, cx) == true and state.tab == "cards", "tab is consumed behind the modal")
assert(def.key(state, { name = "down" }, cx) == true, "down moves the card")
assert(state.selected == 13, "selection moved: " .. tostring(state.selected))
view = def.view(state, cx)
ov = findNode(view.layer, function(n)
	return type(n) == "table" and n.k == "overlay"
end)
assert(ov ~= nil and ov.p.head == "#13 Audit worker retry backoff", "drawer follows the selection")
assert(def.key(state, { name = "up" }, cx) == true and state.selected == 12, "up moves back")

-- Drafts: type, Esc leaves the composer first, ↑/↓ and close keep the draft.
assert(def.key(state, { name = "c" }, cx) == true, "c focuses the composer")
assert(state.composer == true, "composer open")
assert(#cxr.frames >= 1 and cxr.frames[#cxr.frames][1][2] == "layer.drawer.composer.draft", "composer focuses the input")
assert(def.key(state, { name = "paste", text = "keep me" }, cx) == true, "paste the draft")
assert(state.drafts[12] ~= nil and state.drafts[12].text == "keep me", "draft holds the text")
assert(def.key(state, { name = "escape" }, cx) == true, "Esc leaves the composer")
assert(state.composer == false and state.drawer == true, "Esc keeps the drawer open")
assert(state.drafts[12] ~= nil and state.drafts[12].text == "keep me", "Esc keeps the draft")
assert(def.key(state, { name = "down" }, cx) == true, "down moves the card again")
assert(def.key(state, { name = "up" }, cx) == true, "up moves back again")
assert(state.drafts[12] ~= nil and state.drafts[12].text == "keep me", "↑/↓ keep the draft")
assert(def.key(state, { name = "escape" }, cx) == true, "Esc closes the drawer")
assert(state.drawer == false, "drawer closed")
assert(state.drafts[12] ~= nil and state.drafts[12].text == "keep me", "closing the drawer keeps the draft")
assert(def.key(state, { name = "enter" }, cx) == true, "Enter reopens the drawer")
assert(state.drawer == true, "drawer open again")
def.event(state, { ev = "action", id = "layer.drawer.close", act = "close" }, cx)
assert(state.drawer == false, "the ✕ action closes")
assert(def.key(state, { name = "enter" }, cx) == true, "Enter reopens again")
def.event(state, { ev = "action", id = "layer.drawer", act = "close" }, cx)
assert(state.drawer == false, "the outside action closes")
assert(state.drafts[12] ~= nil and state.drafts[12].text == "keep me", "the draft survives the close paths")

-- save/init roundtrip: drafts, drawer and filters persist.
local saved = def.save(state)
assert(saved.drafts["12"] == "keep me", "save persists the draft")
assert(saved.tab == "cards" and saved.selected == 12, "save persists tab and selection")
local cx2r = fake.cx()
local state2 = def.init(cx2r.cx, {}, saved)
assert(state2.drafts[12] ~= nil and state2.drafts[12].text == "keep me", "init restores the draft")
assert(state2.selected == 12, "init restores the selection")
print("PASS U22 drawer keys, drafts and save/init roundtrip")

-- Jump and PR opens (U23).
local want = model.jumpUrl({ pane = "26199300505603", host = "local", mux = "tern", name = "feat-x" })
assert(def.key(state, { name = "enter" }, cx) == true, "open the drawer for jump")
def.event(state, { ev = "action", id = "layer.drawer.live.jump", act = "jump" }, cx)
assert(#cxr.opens == 1, "one cx:open")
assert(cxr.opens[1].target == want, "jump opens the jump url: " .. tostring(cxr.opens[1].target))
assert(def.key(state, { name = "g" }, cx) == true, "g jumps")
assert(#cxr.opens == 2 and cxr.opens[2].target == want, "g opens the same jump url")
assert(def.key(state, { name = "p" }, cx) == true, "p opens the PR")
assert(#cxr.opens == 3 and cxr.opens[3].target == "https://github.com/devkit/widgets/pull/1696", "p opens the PR url")
do -- the main chunk is at Luau's 200-local limit
	local teamsUrl = "https://teams.microsoft.com/l/message/19%3Aabc%40thread.skype/1797?parentMessageId=1797"
	def.event(state, { ev = "action", id = "layer.drawer.live.teams", act = "teams" }, cx)
	assert(#cxr.opens == 4 and cxr.opens[4].target == teamsUrl, "Teams opens the thread url")
	assert(def.key(state, { name = "t" }, cx) == true, "t opens the Teams thread")
	assert(#cxr.opens == 5 and cxr.opens[5].target == teamsUrl, "t opens the same thread url")
end
print("PASS U23 the drawer records cx:open of the jump, PR and Teams thread URLs")

-- Dismiss without caps: x records no run and shows the reason (U24).
local runsBeforeX = #fake.runs
assert(def.key(state, { name = "x" }, cx) == true, "x is handled")
assert(#fake.runs == runsBeforeX, "x records no process.run while caps.dismissed is false")
assert(state.notice ~= nil and state.notice.text == "Requires board v2" and state.notice.sticky == true, "the reason shows in the dock")
assert(def.key(state, { name = "escape" }, cx) == true, "Esc closes the drawer for the comment tests")
assert(state.drawer == false, "drawer closed")
print("PASS U24 dismiss disabled without caps records no run")

-- Comment success: Enter sends through bin/board, the draft is consumed.
state.drafts[12] = nil -- a fresh draft for the argv assertions
assert(def.key(state, { name = "enter" }, cx) == true, "Enter opens the drawer")
assert(def.key(state, { name = "c" }, cx) == true, "c focuses the composer")
assert(def.key(state, { name = "paste", text = "hello @atlas" }, cx) == true, "type the body")
local runsBeforeSend = #fake.runs
assert(def.key(state, { name = "enter" }, cx) == true, "enter sends")
assert(#fake.runs == runsBeforeSend + 1, "one bin/board run for the comment")
local mut = fake.runs[#fake.runs]
assert(mut.argv[1] == "/fake/board", "mutation runs bin/board")
assert(mut.argv[2] == "comment" and mut.argv[3] == "12" and mut.argv[4] == "--", "comment argv")
assert(mut.argv[5] == "hello @atlas", "body is one argv entry")
assert(mut.opts.timeout_ms == 10000, "10s timeout")
assert(mut.opts.env.PATH == "/fake:/usr/bin", "mutation env puts the node dir first")
assert(state.composer == false, "composer closes on success")
assert(state.drafts[12] == nil, "the draft is dropped on success")
assert(state.pending ~= nil and state.pending.cb == true, "the lock holds after the comment callback")
assert(state.notice ~= nil and state.notice.text == "Commented on #12 · woke atlas", "notice names the wakes: " .. tostring(state.notice and state.notice.text))
local clearTimer = nil
for _, t in fake.timers do
	if t.ms == 6000 then
		clearTimer = t
	end
end
assert(clearTimer ~= nil, "a 6s clear is scheduled for the non-sticky notice")
assert(reader.written[#reader.written] == "refresh\n", "success forces a reader refresh")
reader.opts.stdout(snapshot({}))
assert(state.pending == nil, "the first snapshot after the comment callback releases the lock")

-- Comment failure: the draft is kept, the notice is sticky, the composer stays.
fake.runResults.comment = { status = 1, stdout = "", stderr = "Error: boom", timed_out = false }
assert(def.key(state, { name = "c" }, cx) == true, "c reopens the composer")
assert(def.key(state, { name = "paste", text = "retry me" }, cx) == true, "type the retry body")
assert(def.key(state, { name = "enter" }, cx) == true, "enter sends the failing comment")
assert(state.pending == nil, "a failed command releases at once")
assert(state.composer == true, "composer stays open on failure")
assert(state.drafts[12] ~= nil and state.drafts[12].text == "retry me", "draft kept on failure")
assert(state.notice ~= nil and state.notice.text == "#12 comment failed: boom" and state.notice.sticky == true, "sticky failure notice: " .. tostring(state.notice and state.notice.text))
assert(def.key(state, { name = "escape" }, cx) == true, "Esc closes the composer")
assert(state.composer == false and state.drawer == true, "composer closed, drawer kept")
assert(def.key(state, { name = "escape" }, cx) == true, "Esc closes the drawer")
fake.runResults.comment = COMMENT_OK

-- A failed comment's draft survives a reload through save/init.
saved = def.save(state)
assert(saved.drafts["12"] == "retry me", "save persists the failed draft")
local cx3r = fake.cx()
local state3 = def.init(cx3r.cx, {}, saved)
assert(state3.drafts[12] ~= nil and state3.drafts[12].text == "retry me", "init restores the failed draft")
print("PASS U24 comment success consumes the draft; failure keeps it sticky")

-- Dismiss with caps: x runs bin/board with --status dismissed; the 3 s cap releases.
reader.opts.stdout(snapshot({ dismissed = true }))
assert(def.key(state, { name = "enter" }, cx) == true, "Enter opens the drawer")
view = def.view(state, cx)
dismiss = findButton(view.layer, "Ignore")
assert(dismiss ~= nil and dismiss.p.disabled == nil, "dismiss enabled with caps")
local runsBeforeDismiss = #fake.runs
assert(def.key(state, { name = "x" }, cx) == true, "x dismisses")
assert(#fake.runs == runsBeforeDismiss + 1, "x runs bin/board")
local dis = fake.runs[#fake.runs]
assert(dis.argv[2] == "update" and dis.argv[3] == "12" and dis.argv[4] == "--status" and dis.argv[5] == "dismissed", "dismiss argv")
assert(state.pending ~= nil and state.pending.status == "dismissed" and state.pending.cb == true, "pending set before the callback, marked after")
local capTimer = nil
for _, t in fake.timers do
	if t.ms == 3000 then
		capTimer = t
	end
end
assert(capTimer ~= nil, "a 3 s cap timer starts at the callback")
capTimer.fn()
assert(state.pending == nil, "the 3 s cap releases the lock")
assert(state.notice ~= nil and state.notice.text == "#12 → dismissed", "dismiss notice: " .. tostring(state.notice and state.notice.text))

-- U26: the busy lock.
fake.deferRuns = true
runsBeforeSend = #fake.runs
assert(def.key(state, { name = "2" }, cx) == true, "2 starts a deferred status run")
assert(#fake.runs == runsBeforeSend + 1, "the status run was recorded")
assert(state.pending ~= nil and state.pending.status == "working" and state.pending.cb == false, "pending set synchronously before the callback")
view = def.view(state, cx)
local workingBtn = findButton(view.layer, "Working")
assert(workingBtn ~= nil and workingBtn.p.busy == true, "the pressed button renders busy")
assert(findButton(view.layer, "Open").p.disabled == "Busy", "other status buttons disabled")
assert(findButton(view.layer, "Waiting").p.disabled == "Busy", "other status buttons disabled")
assert(findButton(view.layer, "Ignore").p.disabled == "Busy", "dismiss disabled while busy")
-- A snapshot before the callback never releases the lock.
reader.opts.stdout(snapshot({ dismissed = true }))
assert(state.pending ~= nil, "a snapshot before the callback never releases the lock")
-- The callback alone does not release it either.
local lock = state.pending
fake.runs[#fake.runs].cb({ status = 0, stdout = "", stderr = "", timed_out = false })
assert(state.pending == lock, "the callback alone does not release the lock")
assert(state.notice ~= nil and state.notice.text == "#12 → working", "status notice")
-- A snapshot after the callback that shows the pending status releases it.
local w12 = card12()
w12.status = "working"
reader.opts.stdout(snapshot({ dismissed = true, cards = { w12, card13() } }))
assert(state.pending == nil, "a snapshot after the callback showing the pending status releases the lock")
-- A comment in flight: a snapshot during the flight does not clear the draft.
state.drafts[12] = nil -- the failed draft was kept on purpose; start the in-flight one clean
fake.runResults.comment = COMMENT_OK
assert(def.key(state, { name = "c" }, cx) == true, "c opens the composer")
assert(def.key(state, { name = "paste", text = "in flight draft" }, cx) == true, "type the in-flight body")
local runsBeforeFlight = #fake.runs
assert(def.key(state, { name = "enter" }, cx) == true, "enter starts the deferred comment")
assert(#fake.runs == runsBeforeFlight + 1, "the comment run was recorded")
assert(state.pending ~= nil and state.pending.status == nil and state.pending.cb == false, "comment pending without a status")
reader.opts.stdout(snapshot({ dismissed = true, cards = { w12, card13() } }))
assert(state.drafts[12] ~= nil and state.drafts[12].text == "in flight draft", "a snapshot while the comment is in flight keeps the draft")
assert(state.pending ~= nil, "the snapshot before the comment callback keeps the lock")
fake.runs[#fake.runs].cb(COMMENT_OK)
assert(state.composer == false and state.drafts[12] == nil, "the successful callback consumes the draft")
reader.opts.stdout(snapshot({ dismissed = true, cards = { w12, card13() } }))
assert(state.pending == nil, "the first snapshot after the comment callback releases the lock")
fake.deferRuns = false
-- A failed status command releases at once.
fake.runResults.update = { status = 1, stdout = "", stderr = "Error: nope", timed_out = false }
assert(def.key(state, { name = "1" }, cx) == true, "1 starts a failing status run")
assert(state.pending == nil, "a failed command releases at once")
assert(state.notice ~= nil and state.notice.text == "#12 update failed: nope" and state.notice.sticky == true, "sticky update-failed notice")
fake.runResults.update = nil
print("PASS U26 pending lock, 3 s cap, snapshot-before-callback and failed-command release")

-- U30: Load older over a 45-entry timeline.
local longCard = card12()
longCard.timeline = {}
for i = 1, 45 do
	if i % 3 == 0 then
		longCard.timeline[i] = { type = "comment", id = i, at = string.format("2026-12-09T07:%02d:00.000Z", i), actor = "atlas", kind = "comment", text = "Comment number " .. i, mentions = {} }
	else
		longCard.timeline[i] = { type = "event", id = i, at = string.format("2026-12-09T07:%02d:00.000Z", i), actor = "atlas", kind = "status", text = "atlas → working", mentions = {} }
	end
end
reader.opts.stdout(snapshot({ cards = { longCard, card13() } }))
view = def.view(state, cx)
local function entryCount(root)
	return #findAll(root, function(n)
		return type(n) == "table" and n.p ~= nil and (n.p.role == "twb.event" or n.p.role == "twb.comment")
	end)
end
assert(entryCount(view.layer) == 20, "page 0 shows the newest 20: " .. entryCount(view.layer))
comments = findAll(view.layer, function(n)
	return type(n) == "table" and n.p ~= nil and n.p.role == "twb.comment"
end)
assert(comments[1].p.text == "Comment number 45", "newest entry first: " .. comments[1].p.text)
local olderBtn = findButton(view.layer, "Load older")
assert(olderBtn ~= nil and olderBtn.p.disabled == nil, "Load older is enabled")
def.event(state, { ev = "action", id = "layer.drawer.timeline.older", act = "older" }, cx)
view = def.view(state, cx)
assert(entryCount(view.layer) == 40, "one press shows the newest 40: " .. entryCount(view.layer))
assert(findButton(view.layer, "Load older") ~= nil, "Load older stays enabled")
def.event(state, { ev = "action", act = "older" }, cx)
view = def.view(state, cx)
assert(entryCount(view.layer) == 45, "the window covers every entry: " .. entryCount(view.layer))
assert(findButton(view.layer, "Load older") == nil, "Load older is hidden once the window covers every entry")
assert(def.key(state, { name = "escape" }, cx) == true, "Esc closes the drawer")
print("PASS U30 Load older pages the timeline 20/40/45 and hides at the end")

-- A snapshot that no longer holds the open card closes the drawer with a notice.
assert(def.key(state, { name = "enter" }, cx) == true, "reopen the drawer")
assert(state.drawer == true, "drawer open on card 12")
reader.opts.stdout(snapshot({ cards = { card13() } }))
assert(state.drawer == false, "the drawer closes when the card leaves the snapshot")
assert(state.notice ~= nil and state.notice.text == "#12 no longer in view" and state.notice.sticky == true, "the notice names the card: " .. tostring(state.notice and state.notice.text))
print("PASS U22 a card leaving the snapshot closes the drawer with #id no longer in view")

-- Monitors (U21) --------------------------------------------------------------

reader.opts.stdout(populatedJson)
assert(def.key(state, { name = "tab" }, cx) == true, "tab switches to monitors")
assert(state.tab == "monitors", "monitors tab")
view = def.view(state, cx)
local monTabs = findNode(view, function(n)
	return type(n) == "table" and n.k == "tabs" and n.p ~= nil and n.p.key == "tabs" and n.p.variant == "segmented"
end)
assert(monTabs ~= nil, "monitors sub-tab strip")
assert(monTabs.p.items[1].label == "Agents 2", "agents count is one plain string")
assert(monTabs.p.items[2].label == "PRs 1", "prs count is one plain string")
assert(monTabs.p.items[3].label == "Crons 1", "crons count is one plain string")
assert(deepHas(view, "feat-x"), "agent row shows the name")
assert(deepHas(view, "atlas · local"), "agent row names the bot and host")
assert(deepHas(view, "Confirm the WAL replay lag"), "agent row shows the goal")
assert(deepHas(view, "scout-runner"), "second agent row")
do
	local monTable = roleNode(view, "twb.mon")
	assert(monTable ~= nil and monTable.k == "table" and monTable.p.key == "list", "monitors render a native table")
	assert(monTable.p.opts.selectable == true and monTable.p.opts.selected == "1", "the table selects the first row")
	assert(#monTable.p.rows == 2, "the table holds both agent rows")
	assert(#monTable.p.cols == 6 and monTable.p.cols[1].head == "Agent" and monTable.p.cols[6].head == "", "agent columns")
	assert(monTable.p.rows[1].cells[1].dot == "warning" and monTable.p.rows[1].cells[1].text == "feat-x", "agent cell carries its phase dot")
	assert(monTable.p.rows[1].cells[6].button.act == "mon-open", "the row ends in the open button")
	assert(monTable.p.rows[2].cells[4].tone == "accent", "a working phase is tinted")
end

-- Enter jumps for the selected agent row.
local opensBeforeMon = #cxr.opens
assert(state.monSelected == 1, "monSelected defaults to the first row")
assert(def.key(state, { name = "enter" }, cx) == true, "enter acts on the row")
assert(#cxr.opens == opensBeforeMon + 1 and cxr.opens[#cxr.opens].target == want, "a monitor row records the jump url")

-- ↑/↓ move monSelected; it is block state saved and restored.
assert(def.key(state, { name = "down" }, cx) == true, "down moves the monitor selection")
assert(state.monSelected == 2, "monSelected is 2")
assert(def.key(state, { name = "1" }, cx) == true, "1 picks agents")
assert(state.monTab == "agents", "sub-tab agents")

-- The PRs sub-tab changes the list; Enter opens GitHub.
assert(def.key(state, { name = "2" }, cx) == true, "2 picks prs")
assert(state.monTab == "prs", "sub-tab prs")
view = def.view(state, cx)
assert(deepHas(view, "widgets#1696"), "PR row label is the short repo")
assert(deepHas(view, "@atlas"), "PR row names the owner")
assert(deepHas(view, "side pane"), "PR row shows the note")
assert(deepHas(view, "CI ✕"), "PR row shows the CI pill")
assert(deepHas(view, "approved"), "PR row shows the review pill")
assert(not deepHas(view, "feat-x"), "the agents list is gone")
do
	local prTable = roleNode(view, "twb.mon")
	assert(prTable ~= nil and #prTable.p.cols == 7 and prTable.p.cols[1].head == "PR", "PR columns")
	assert(prTable.p.rows[1].cells[4].badge.text == "open" and prTable.p.rows[1].cells[4].badge.tone == "info", "PR state is a badge")
	assert(prTable.p.rows[1].cells[7].button.act == "mon-open", "the PR row ends in the open button")
end
local opensBeforePr = #cxr.opens
assert(def.key(state, { name = "enter" }, cx) == true, "enter opens the PR row")
assert(#cxr.opens == opensBeforePr + 1 and cxr.opens[#cxr.opens].target == "https://github.com/devkit/widgets/pull/1696", "a PR row opens GitHub")

-- The crons sub-tab.
assert(def.key(state, { name = "3" }, cx) == true, "3 picks crons")
assert(state.monTab == "crons", "sub-tab crons")
view = def.view(state, cx)
assert(deepHas(view, "atlas/daily-digest"), "cron row label")
assert(deepHas(view, "15:30"), "cron next time")
assert(deepHas(view, "Sent digest"), "cron detail is the first line")
assert(not deepHas(view, "Second line"), "only the first line of the last run shows")
do
	local cronTable = roleNode(view, "twb.mon")
	assert(cronTable ~= nil and #cronTable.p.cols == 3 and cronTable.p.cols[2].head == "Last Run", "cron columns")
	assert(cronTable.p.rows[1].cells[1].dot == "success", "a cron's last status dots the job")
	assert(cronTable.p.rows[1].cells[1].button == nil, "a cron row has no open button")
end
local opensBeforeCron = #cxr.opens
assert(def.key(state, { name = "enter" }, cx) == true, "enter on a cron row")
assert(#cxr.opens == opensBeforeCron, "a cron row opens nothing")

-- Empty sub-tabs read their empty text.
local emptyMon = { agents = {}, prs = {}, crons = {} }
reader.opts.stdout(snapshot({ monitors = emptyMon }))
view = def.view(state, cx)
assert(deepHas(view, "No scheduled jobs"), "empty crons")
assert(def.key(state, { name = "1" }, cx) == true, "back to agents")
view = def.view(state, cx)
assert(deepHas(view, "No watched agents"), "empty agents")
assert(def.key(state, { name = "2" }, cx) == true, "to prs")
view = def.view(state, cx)
assert(deepHas(view, "No watched PRs"), "empty prs")

-- A click only selects; a double click and the ↗ button act. The dotted id parses.
reader.opts.stdout(populatedJson)
def.event(state, { ev = "select", id = "main.mon.tabs", item = "agents" }, cx)
do
	local opensBeforeClick = #cxr.opens
	def.event(state, { ev = "select", id = "main.mon.list", item = "main.mon.list.2" }, cx)
	assert(state.monSelected == 2, "a click on a dotted item id moves monSelected")
	assert(#cxr.opens == opensBeforeClick, "a single click does not jump")
	def.event(state, { ev = "activate", id = "main.mon.list", item = "1" }, cx)
	assert(state.monSelected == 1, "a double click selects the row")
	assert(#cxr.opens == opensBeforeClick + 1, "a double click jumps")
	def.event(state, { ev = "action", id = "main.mon.list", act = "mon-open", item = "main.mon.list.2" }, cx)
	assert(state.monSelected == 2, "the open button selects its row")
	assert(#cxr.opens == opensBeforeClick + 2, "the open button jumps")
end

-- save/init restores the monitors state.
saved = def.save(state)
assert(saved.tab == "monitors" and saved.monTab == "agents" and saved.monSelected == 2, "save persists the monitors state")
local cx4r = fake.cx()
local state4 = def.init(cx4r.cx, {}, saved)
assert(state4.tab == "monitors" and state4.monTab == "agents" and state4.monSelected == 2, "init restores the monitors state")
print("PASS U21 monitors sub-tabs, selection, jumps and save/init")

-- The Bots tab: two-row items, wake badge only > 0, Jump, New/Edit/Enable/Disable/Delete.
assert(def.key(state, { name = "tab" }, cx) == true, "tab switches to bots")
assert(state.tab == "bots", "bots tab")
view = def.view(state, cx)
assert(deepHas(view, "Devkit"), "bots view shows the name")
assert(deepHas(view, "exited"), "bots view shows presence")
assert(deepHas(view, "↑↓ select · n new · e edit · d toggle · g jump"), "legend scoped to bots")
assert(findButton(view, "+ New Bot") ~= nil, "+ New Bot toolbar button")

-- Working pulse + PR pill polish across card list, drawer, and Monitors.
local wCard = card12()
wCard.status = "working"
wCard.agent.phase = "working"
wCard.pr.ciState = "pending"
wCard.pr.reviewVerdict = "CHANGES_REQUESTED"
local sCard = card13()
sCard.pr = {
	repo = "devkit/widgets",
	number = 1700,
	url = "https://github.com/devkit/widgets/pull/1700",
	prState = "merged",
	ciState = "success",
	reviewVerdict = "APPROVED",
	watched = true,
	inferred = false,
}
local l1Bots = {
	{
		slug = "atlas",
		name = "Atlas",
		role = "home",
		enabled = true,
		presence = "online",
		onlineSince = "2026-12-09T07:00:00.000Z",
		lastActivity = "2026-12-09T09:56:00.000Z",
		cards = { active = 2, needsYou = 1, waiting = 1 },
		pendingWakes = 2,
	},
	{
		slug = "devkit",
		name = "Devkit",
		role = "dev",
		enabled = true,
		presence = "exited",
		onlineSince = nil,
		lastActivity = "2026-12-09T09:50:00.000Z",
		cards = { active = 0, waiting = 0 },
		pendingWakes = 0,
	},
	{
		slug = "off-bot",
		name = "Off Bot",
		role = nil,
		enabled = false,
		presence = "disabled",
		cards = { active = 0, waiting = 0 },
		pendingWakes = 0,
	},
}
fake.paneList = {
	{ pane = 1, cwd = "/tmp" },
	{ pane = 42, cwd = HOME .. "/.wayne/bots/atlas/inbox" },
}
local l2Json = json({
	v = 2,
	at = "2026-12-09T10:00:05.000Z",
	board = {
		path = "/fake/b/wayne-bot.sqlite",
		state = "ok",
		schema = 2,
		caps = { kind = true, dismissed = true, agentName = true, prRef = true, prLive = true },
	},
	counts = { open = 1, working = 1, waiting = 0, done = 0, dismissed = 0, pendingWakes = 2, kinds = { work = 1, decision = 0, alert = 0, review = 0, routine = 1 } },
	cards = { wCard, sCard },
	monitors = {
		agents = { wCard.agent },
		prs = { wCard.pr, sCard.pr },
		crons = {},
	},
	bots = l1Bots,
	warnings = {},
})
local l2cxr = fake.cx()
local l2cx = l2cxr.cx
local l2state = def.init(l2cx, {}, nil)
reader.opts.stdout(l2Json)

-- Card list working pulse + sort select reordering & save/init persistence.
local l2View = def.view(l2state, l2cx)
local l2List = roleNode(l2View, "twb.list")
assert(l2List.c[1].p.key == "12" and l2List.c[2].p.key == "13", "default updated sort puts #12 first")
assert(l2List.c[1].p.value[1].fx == "pulse" and l2List.c[1].p.mark == "working", "working card value dot pulses")
assert(l2List.c[2].p.value[1].fx == nil and l2List.c[2].p.mark == nil, "open card value dot does not pulse")

def.event(l2state, { ev = "change", id = "main.cards.bar.filters.sort", value = "kind" }, l2cx)
assert(l2state.sort == "kind", "sort state updated to kind")
local savedSort = def.save(l2state)
assert(savedSort.sort == "kind", "save persists sort")
local restoredSort = def.init(fake.cx().cx, {}, savedSort)
assert(restoredSort.sort == "kind", "init restores sort")

-- Drawer working pulse + PR pills (pending -> CI ..., CHANGES_REQUESTED -> changes requested).
def.event(l2state, { ev = "select", id = "main.cards.list", item = "12" }, l2cx)
l2View = def.view(l2state, l2cx)
local pulseDot = roleNode(l2View.layer, "twb.pulse")
assert(pulseDot ~= nil and pulseDot.p.spans[1].fx == "pulse", "drawer working agent dot has role twb.pulse and fx pulse")
local l2Pills = findAll(l2View.layer, function(n)
	return type(n) == "table" and n.p ~= nil and n.p.role == "twb.pill"
end)
assert(l2Pills[2].p.t == "CI …" and l2Pills[3].p.t == "changes requested", "drawer PR pills human-mapped: " .. l2Pills[2].p.t .. " / " .. l2Pills[3].p.t)
def.key(l2state, { name = "escape" }, l2cx)

-- Monitors working agent pulse + PR human pills.
def.key(l2state, { name = "tab" }, l2cx)
l2View = def.view(l2state, l2cx)
local monWorking = roleNode(l2View, "twb.mon").p.rows[1].cells[1]
assert(monWorking.dot ~= nil and monWorking.tone == nil, "Monitors working agent carries its phase dot")
def.key(l2state, { name = "2" }, l2cx)
l2View = def.view(l2state, l2cx)
assert(deepHas(l2View, "CI …") and deepHas(l2View, "changes requested"), "Monitors PR row maps pending and CHANGES_REQUESTED")
assert(deepHas(l2View, "CI ✓") and deepHas(l2View, "approved"), "Monitors PR row maps success and APPROVED")

-- Bots tab with L1 fields: wake badge only > 0, Jump only when pane exists.
def.key(l2state, { name = "tab" }, l2cx)
assert(l2state.tab == "bots" and l2state.botSelected == "atlas", "Bots tab selects first bot")
l2View = def.view(l2state, l2cx)
assertUniqueChildKeys(l2View, "Bots tab")
local wakeBadges = findAll(l2View, function(n)
	return type(n) == "table" and n.p ~= nil and n.p.role == "twb.wakes"
end)
assert(#wakeBadges == 1 and wakeBadges[1].p.t == "2 wakes", "wake badge shown only when > 0")
local botNodes = findAll(l2View, function(n)
	return type(n) == "table" and n.p ~= nil and n.p.role == "twb.bot"
end)
assert(#botNodes == 3, "three bot rows")
assert(findButton(botNodes[1], "↗ Jump") ~= nil, "Jump shown for atlas with matching pane cwd")
assert(findButton(botNodes[2], "↗ Jump") == nil, "Jump hidden when no pane matches cwd")
assert(deepHas(botNodes[1], "2 active · 1 need you"), "bot counts shown when active > 0")
assert(findButton(botNodes[1], "Disable") ~= nil and findButton(botNodes[3], "Enable") ~= nil, "Disable/Enable button matches enabled state")

-- Jump via button click and via g key.
local opensBeforeBot = #l2cxr.opens
def.event(l2state, { ev = "action", act = "bot-jump", value = "atlas" }, l2cx)
assert(#l2cxr.opens == opensBeforeBot + 1, "Jump button calls cx:open")
assert(l2cxr.opens[#l2cxr.opens].target == model.jumpUrl({ pane = "42", host = "local", mux = "tern", name = "atlas" }), "Jump URL targets bot pane 42")
assert(def.key(l2state, { name = "g" }, l2cx) == true, "g key jumps on selected bot with pane")
assert(#l2cxr.opens == opensBeforeBot + 2, "g key calls cx:open")

-- New Bot bottom sheet: live slug validation + exact argv.
assert(def.key(l2state, { name = "n" }, l2cx) == true, "n opens New Bot sheet")
assert(l2state.botForm ~= nil, "botForm open")
l2View = def.view(l2state, l2cx)
local formOv = roleNode(l2View.layer, "twb.botform")
assert(formOv ~= nil and formOv.p.side == "bottom" and formOv.p.modal == true and formOv.p.size == 0.5, "New Bot sheet is modal bottom 0.5")
assert(findButton(formOv, "Create").p.disabled == "Slug is required", "Create disabled on empty slug")
assert(def.key(l2state, { name = "paste", text = "BadSlug" }, l2cx) == true, "type invalid slug")
l2View = def.view(l2state, l2cx)
assert(deepHas(l2View.layer, "Lowercase a-z, digits, dashes"), "invalid slug shows live error")
assert(findButton(l2View.layer, "Create").p.disabled ~= nil, "Create disabled on invalid slug")
-- Clear invalid slug, enter valid slug, Tab to Name, Tab to Role, Enter to submit.
for _ = 1, 7 do
	def.key(l2state, { name = "backspace" }, l2cx)
end
def.key(l2state, { name = "paste", text = "qa-bot" }, l2cx)
def.key(l2state, { name = "tab" }, l2cx)
def.key(l2state, { name = "paste", text = "QA Bot" }, l2cx)
def.key(l2state, { name = "tab" }, l2cx)
def.key(l2state, { name = "paste", text = "tester" }, l2cx)
fake.runResults.new = { status = 0, stdout = "bot qa-bot (QA Bot) is ready; inbox /x\n", stderr = "", timed_out = false }
local runsBeforeNew = #fake.runs
assert(def.key(l2state, { name = "enter" }, l2cx) == true, "Enter submits New Bot form")
assert(#fake.runs == runsBeforeNew + 1, "New Bot ran bin/bot")
local newArgv = fake.runs[#fake.runs].argv
assert(newArgv[1] == "/fake/bot" and newArgv[2] == "new" and newArgv[3] == "qa-bot", "bot new argv head")
assert(newArgv[4] == "--name" and newArgv[5] == "QA Bot" and newArgv[6] == "--role" and newArgv[7] == "tester", "bot new argv fields")
assert(l2state.botForm == nil, "sheet closes on success")
assert(l2state.botSelected == "qa-bot", "new bot becomes selected")

-- Edit Bot sheet: no Slug input, clearing role sends --role "".
def.event(l2state, { ev = "action", act = "bot-select", value = "atlas" }, l2cx)
assert(def.key(l2state, { name = "down" }, l2cx) == true and l2state.botSelected == "devkit", "down moves bot selection to devkit")
assert(def.key(l2state, { name = "e" }, l2cx) == true, "e opens Edit Bot sheet")
l2View = def.view(l2state, l2cx)
formOv = roleNode(l2View.layer, "twb.botform")
assert(formOv ~= nil and formOv.p.head == "Edit devkit", "Edit sheet titled Edit devkit")
assert(findNode(formOv, function(n) return type(n) == "table" and n.p ~= nil and n.p.key == "slugField" end) == nil, "Edit sheet has no slug input")
assert(findButton(formOv, "Save") ~= nil, "Edit sheet foot has Save")
def.key(l2state, { name = "tab" }, l2cx) -- move to role ("dev")
for _ = 1, 3 do
	def.key(l2state, { name = "backspace" }, l2cx)
end
fake.runResults.edit = { status = 0, stdout = "edited devkit: role dev -> -\n", stderr = "", timed_out = false }
local runsBeforeEdit = #fake.runs
def.key(l2state, { name = "enter" }, l2cx)
assert(#fake.runs == runsBeforeEdit + 1, "Edit Bot ran bin/bot")
local editArgv = fake.runs[#fake.runs].argv
assert(editArgv[1] == "/fake/bot" and editArgv[2] == "edit" and editArgv[3] == "devkit", "edit argv head")
assert(editArgv[4] == "--name" and editArgv[5] == "Devkit" and editArgv[6] == "--role" and editArgv[7] == "", "clearing role passes empty string")
assert(l2state.botForm == nil, "Edit sheet closes on success")

-- Enable/Disable: immediate run with busy pattern, dock notice.
fake.deferRuns = true
local runsBeforeToggle = #fake.runs
assert(def.key(l2state, { name = "d" }, l2cx) == true, "d toggles Disable on devkit")
assert(#fake.runs == runsBeforeToggle + 1 and fake.runs[#fake.runs].argv[2] == "disable" and fake.runs[#fake.runs].argv[3] == "devkit", "disable argv")
assert(l2state.botPending ~= nil and l2state.botPending.cb == false, "botPending set before callback")
l2View = def.view(l2state, l2cx)
local toggleNodes = findAll(l2View, function(n)
	return type(n) == "table" and n.p ~= nil and n.p.role == "twb.bot"
end)
local toggleBtn = findButton(toggleNodes[2], "Disable")
assert(toggleBtn ~= nil and toggleBtn.p.busy == true, "toggled bot button renders busy")
assert(findButton(toggleNodes[1], "Disable").p.disabled == "Busy", "other bot buttons disabled while busy")
fake.runs[#fake.runs].cb({ status = 0, stdout = "disabled devkit\n", stderr = "", timed_out = false })
assert(l2state.notice ~= nil and l2state.notice.text == "disabled devkit", "dock notice shows disable result")
assert(l2state.botPending ~= nil, "lock holds until snapshot confirms")
l1Bots[2].enabled = false
l1Bots[2].presence = "disabled"
reader.opts.stdout(json({
	v = 2,
	at = "2026-12-09T10:00:10.000Z",
	board = { path = "/fake/b/wayne-bot.sqlite", state = "ok", schema = 2, caps = { kind = true, dismissed = true, agentName = true, prRef = true, prLive = true } },
	counts = { open = 1, working = 1, waiting = 0, done = 0, dismissed = 0, pendingWakes = 2, kinds = { work = 1, decision = 0, alert = 0, review = 0, routine = 1 } },
	cards = { wCard, sCard },
	monitors = { agents = { wCard.agent }, prs = { wCard.pr, sCard.pr }, crons = {} },
	bots = l1Bots,
	warnings = {},
}))
assert(l2state.botPending == nil, "snapshot confirming disabled releases lock")
fake.deferRuns = false

-- Delete: needs confirm, refusal keeps sheet open and shows CLI error inside sheet, confirm ok closes.
assert(def.key(l2state, { name = "up" }, l2cx) == true and l2state.botSelected == "atlas", "up selects atlas")
local runsBeforeDelOpen = #fake.runs
assert(def.key(l2state, { name = "x" }, l2cx) == true, "x opens Delete confirm")
assert(#fake.runs == runsBeforeDelOpen, "opening Delete confirm does not run rm yet")
l2View = def.view(l2state, l2cx)
local delOv = roleNode(l2View.layer, "twb.botconfirm")
assert(delOv ~= nil and delOv.p.head == "Delete Atlas?" and delOv.p.modal == true and delOv.p.size == "sm", "Delete confirm modal head and size")
local delBtn = findButton(delOv, "Delete")
assert(delBtn ~= nil and delBtn.p.variant == "danger", "Delete button is danger variant")

fake.runResults.rm = { status = 1, stdout = "", stderr = "Error: refuses to remove bot 'atlas': still enabled\n", timed_out = false }
assert(def.key(l2state, { name = "enter" }, l2cx) == true, "Enter confirms delete")
local rmArgv = fake.runs[#fake.runs].argv
assert(rmArgv[1] == "/fake/bot" and rmArgv[2] == "rm" and rmArgv[3] == "atlas" and rmArgv[4] == "--yes", "rm argv includes --yes")
assert(l2state.botConfirm ~= nil, "refusal keeps confirm sheet open")
l2View = def.view(l2state, l2cx)
assert(deepHas(l2View.layer, "refuses to remove bot 'atlas': still enabled"), "refusal error rendered inside sheet")

fake.runResults.rm = { status = 0, stdout = "removed atlas\n", stderr = "", timed_out = false }
def.event(l2state, { ev = "action", act = "bot-delete-confirm" }, l2cx)
assert(l2state.botConfirm == nil, "confirm sheet closes on delete success")
assert(l2state.notice ~= nil and l2state.notice.text == "removed atlas", "delete notice in dock")
fake.runResults.new = nil
fake.runResults.edit = nil
fake.runResults.rm = nil
fake.paneList = { { pane = 1 } }
print("PASS L2 Bots tab, management sheets, Jump, sort, pulse, and PR pills")

-- Return to original state and test refresh/unload.
reader.opts.stdout(populatedJson)

-- Refresh key, widget_action refresh, and unload.
assert(def.key(state, { name = "r" }, cx) == true, "r refreshes")
assert(reader.written[#reader.written] == "refresh\n", "refresh reaches the reader stdin")
local writtenBeforeWidget = #reader.written
assert(fake.fire("widget_action", { widget = "board", row = "cards", act = "refresh" }) == true, "widget_action refresh consumes the click")
assert(#reader.written == writtenBeforeWidget + 1 and reader.written[#reader.written] == "refresh\n", "widget_action writes refresh to reader stdin")
fake.fire("unload")
assert(reader.closedStdin == true, "unload closes the reader stdin")
assert(reader.killed == true, "unload kills the reader")
print("PASS U18 populated board renders, mutations, monitors and unload run through the fake tern")

-- Feed edges: a v1 line is rejected, garbage is logged, a board error marks stale.
reader.opts.stdout(string.gsub(populatedJson, '"v":2', '"v":1', 1))
view = def.view(state, cx)
assert(deepHas(view, "Unsupported reader version (v1)"), "a v1 line is the unsupported-version error")
local logsBefore = #fake.logs
reader.opts.stdout("this is not json")
assert(#fake.logs > logsBefore, "a non-JSON line is logged")
assert(def.key(state, { name = "tab" }, cx) == true and state.tab == "cards", "back to the cards tab")
view = def.view(state, cx)
assert(deepHas(view, "Investigate WAL stall"), "the last snapshot is kept")
reader.opts.stdout(snapshot({ state = "error", error = "board read failed" }))
local vwStale = fake.widgets.board.render(nil)
assert(vwStale.text == "Board offline · 1/3 bots" and vwStale.tone == "error", "a failed read marks the feed offline: " .. vwStale.text)
reader.opts.stdout(populatedJson)

-- Feed exec (U28): a relaying window's request runs this host's bin/board with its args
-- and answers with the raw result as an m/ link; another tool is refused without a run.
do
local frec = fake.cx({ pane = 77 })
local fdef = fake.blocks.feed
local fstate = fdef.init(frec.cx, {}, nil)
local runsBeforeExec = #fake.runs
local execReq = '{"rid":"q1","tool":"board","args":["comment","12","--","hi"],"timeout_ms":10000}'
fdef.event(fstate, { ev = "action", id = "feed", act = "exec", value = execReq }, frec.cx)
local execRun = fake.runs[#fake.runs]
assert(#fake.runs == runsBeforeExec + 1 and execRun.argv[1] == "/fake/board" and execRun.argv[2] == "comment" and execRun.argv[5] == "hi",
	"exec runs this host's bin/board with the args")
local execRid, execBody = string.match(frec.opens[#frec.opens].target, "^tern%-wayne%-bot://m/(%w+)/(.+)$")
local execResult = fake.tern.json.decode(fake.tern.base64.decode(execBody))
assert(execRid == "q1" and execResult.status == 0 and execResult.stdout == COMMENT_OK.stdout, "the raw result answers as an m/ link")
fdef.event(fstate, { ev = "action", id = "feed", act = "exec", value = '{"rid":"q2","tool":"sh","args":["-c","x"]}' }, frec.cx)
local refusedBody = string.match(frec.opens[#frec.opens].target, "^tern%-wayne%-bot://m/q2/(.+)$")
local refused = fake.tern.json.decode(fake.tern.base64.decode(refusedBody))
assert(refused.status == -1 and #fake.runs == runsBeforeExec + 1, "another tool is refused without a run")
end
print("PASS U28 feed exec runs bin/board args and answers the raw result")

-- Idle host (U25): no bots directory, no reader, no pill; its Board waits for the relay.
fake.env.WAYNE_TWB_NODE = "/fake/node"
fake.env.PATH = "/usr/bin"
fake.fsExists[HOME .. "/.wayne/bots"] = nil
local spawnsBeforeIdle = #fake.spawns
fake.widgets.board = nil
reload("host")
assert(#fake.spawns == spawnsBeforeIdle, "an idle host spawns no reader")
assert(fake.widgets.board == nil, "an idle host offers no widget, so it cannot hide the box's pill")
local idleRec = fake.cx()
local idleState = fake.blocks.board.init(idleRec.cx, {}, nil)
local idleView = fake.blocks.board.view(idleState, idleRec.cx)
assert(deepHas(idleView, "Waiting for the board feed…"), "the idle body waits for the board feed")
assert(not deepHas(idleView, "Loading board…"), "the idle body does not read Loading board…")
print("PASS U25 idle host: no spawns, no widget, waits for the board feed")

-- Relay (U27): the window's feed document fills the idle host's Board; its bin/board
-- commands go to the box as an x/ link without the binary, the box's raw result comes
-- back as relay-result and runs the same callback, and bot Jump uses the box's pane.
-- Scoped: the test chunk sits at Luau's 200-locals limit.
do
local rdef = fake.blocks.board
local relayDoc = '{"health":"live","snap":' .. populatedJson .. ',"botPanes":{"atlas":4242}}'
rdef.event(idleState, { ev = "action", id = "relay", act = "relay-snap", value = relayDoc }, idleRec.cx)
assert(deepHas(rdef.view(idleState, idleRec.cx), "Investigate WAL stall"), "the relayed snapshot renders its cards")
idleState.selected = 12
assert(rdef.key(idleState, { name = "enter" }, idleRec.cx) == true, "Enter opens the drawer")
local runsBeforeRelay = #fake.runs
assert(rdef.key(idleState, { name = "2" }, idleRec.cx) == true, "2 asks for working")
assert(#fake.runs == runsBeforeRelay, "a relaying host runs nothing itself")
local xLink = idleRec.opens[#idleRec.opens].target
local xPane, xReq = string.match(xLink, "^tern%-wayne%-bot://x/(%d+)/(.+)$")
assert(xPane == tostring(idleRec.cx.pane), "the x link names the block's pane: " .. xLink)
local relayReq = fake.tern.json.decode(fake.tern.base64.decode(xReq))
assert(relayReq.tool == "board" and relayReq.args[1] == "update" and relayReq.args[2] == "12" and relayReq.args[4] == "working",
	"the request carries bin/board's args without the binary")
assert(idleState.pending ~= nil and idleState.pending.status == "working", "the lock holds while the box runs it")
local relayResult = { rid = relayReq.rid, result = { status = 0, stdout = "", stderr = "", timed_out = false } }
rdef.event(idleState, { ev = "action", id = "relay", act = "relay-result", value = fake.tern.json.encode(relayResult) }, idleRec.cx)
assert(idleState.notice ~= nil and idleState.notice.text == "#12 → working",
	"the box's result runs the same callback: " .. tostring(idleState.notice and idleState.notice.text))
assert(idleRec.opens[#idleRec.opens].target == "tern-wayne-bot://refresh", "a success asks the box for a fresh snapshot")
rdef.event(idleState, { ev = "action", act = "bot-jump", value = "atlas" }, idleRec.cx)
assert(idleRec.opens[#idleRec.opens].target == model.jumpUrl({ pane = "4242", host = "local", mux = "tern", name = "atlas" }),
	"bot Jump names the bot's pane on the box")
end
fake.fire("unload")
fake.fsExists[HOME .. "/.wayne/bots"] = true
print("PASS U27 relay: feed document renders, commands run on the box, bot jump uses the box's pane")

-- Qualifying PATH node resolves to an absolute path and nvm sorts numerically.
fake.env.WAYNE_TWB_NODE = nil
fake.env.PATH = "/qual/bin:/usr/bin"
fake.fsExists["/qual/bin/node"] = true
fake.versions["/qual/bin/node"] = "v22.22.1"
local spawnsBefore = #fake.spawns
reload("host")
assert(#fake.spawns == spawnsBefore + 1, "PATH node spawns reader")
local pathReader = fake.spawns[#fake.spawns]
assert(pathReader.argv[1] == "/qual/bin/node", "PATH candidate resolves to absolute path: " .. pathReader.argv[1])
assert(pathReader.opts.env.PATH == "/qual/bin:/qual/bin:/usr/bin", "PATH env uses binary dir, not dot: " .. pathReader.opts.env.PATH)
fake.fire("unload")

fake.env.PATH = "/usr/bin"
fake.fsExists["/usr/bin/node"] = true
fake.versions["/usr/bin/node"] = "v18.19.1"
fake.fsList["/faketest/.nvm/versions/node"] = { "v22.22.1", "v22.9.0", "v9.0.0" }
fake.fsExists["/faketest/.nvm/versions/node/v22.22.1/bin/node"] = true
fake.fsExists["/faketest/.nvm/versions/node/v22.9.0/bin/node"] = true
fake.fsExists["/faketest/.nvm/versions/node/v9.0.0/bin/node"] = true
fake.versions["/faketest/.nvm/versions/node/v22.22.1/bin/node"] = "v22.22.1"
fake.versions["/faketest/.nvm/versions/node/v22.9.0/bin/node"] = "v22.9.0"
fake.versions["/faketest/.nvm/versions/node/v9.0.0/bin/node"] = "v9.0.0"
reload("host")
local nvmReader = fake.spawns[#fake.spawns]
assert(nvmReader.argv[1] == "/faketest/.nvm/versions/node/v22.22.1/bin/node", "nvm picks v22.22.1 over v22.9.0: " .. nvmReader.argv[1])
fake.fire("unload")

-- F1: trim is only the emptiness check; the stored comment body keeps its spaces.
fake.env.WAYNE_TWB_NODE = "/fake/node"
fake.env.PATH = "/usr/bin"
reload("host")
local f1Reader = fake.spawns[#fake.spawns]
f1Reader.opts.stdout(populatedJson)
local f1Rec = fake.cx()
local f1State = fake.blocks.board.init(f1Rec.cx, {}, nil)
fake.blocks.board.event(f1State, { ev = "select", id = "main.cards.list", item = "12" }, f1Rec.cx)
assert(fake.blocks.board.key(f1State, { name = "c" }, f1Rec.cx) == true, "F1 opens the composer")
assert(fake.blocks.board.key(f1State, { name = "paste", text = "  hello  " }, f1Rec.cx) == true, "F1 types padded body")
local runsBeforeF1 = #fake.runs
assert(fake.blocks.board.key(f1State, { name = "enter" }, f1Rec.cx) == true, "F1 Send")
assert(#fake.runs == runsBeforeF1 + 1, "F1 recorded one run")
assert(fake.runs[#fake.runs].argv[#fake.runs[#fake.runs].argv] == "  hello  ", "F1 run argv last element keeps spaces: " .. tostring(fake.runs[#fake.runs].argv[#fake.runs[#fake.runs].argv]))
fake.fire("unload")
print("PASS F1 comment body is not trimmed")

-- F2: a snapshot that hides the selected card selects the first visible card.
fake.env.WAYNE_TWB_NODE = "/fake/node"
reload("host")
local f2Reader = fake.spawns[#fake.spawns]
f2Reader.opts.stdout(populatedJson)
local f2Rec = fake.cx()
local f2State = fake.blocks.board.init(f2Rec.cx, {}, nil)
fake.blocks.board.event(f2State, { ev = "select", id = "main.cards.list", item = "12" }, f2Rec.cx)
assert(f2State.selected == 12, "F2 selected card 12: " .. tostring(f2State.selected))
assert(f2State.scope == "active", "F2 scope stays Active")
assert(fake.blocks.board.key(f2State, { name = "escape" }, f2Rec.cx) == true, "F2 closes the drawer before the snapshot")
assert(f2State.drawer == false, "F2 drawer closed; with the drawer open the pin would keep #12")
local c12done = card12()
c12done.status = "done"
f2Reader.opts.stdout(snapshot({ cards = { c12done, card13() } }))
assert(f2State.selected == 13, "F2 selected the first visible card: " .. tostring(f2State.selected))
assert(f2State.timelinePage == 0, "F2 timelinePage reset")
fake.fire("unload")
print("PASS F2 hidden selection falls back to the first visible card")

-- F3: a Node-resolution error before the first snapshot is the error line.
fake.env.WAYNE_TWB_NODE = "/too/old"
fake.versions["/too/old"] = "v18.19.1"
fake.env.PATH = "/usr/bin"
fake.fsExists["/usr/bin/node"] = false
fake.fsList["/faketest/.nvm/versions/node"] = nil
reload("host")
local f3Rec = fake.cx()
local f3State = fake.blocks.board.init(f3Rec.cx, {}, nil)
local f3View = fake.blocks.board.view(f3State, f3Rec.cx)
assert(deepHas(f3View, "Needs Node 22.13+"), "F3 view contains Needs Node 22.13+")
assert(not deepHas(f3View, "Loading board…"), "F3 view is not the loading text")
print("PASS F3 early Node error replaces the loading text")

-- F4: stderr lines keep their line ends in the feed error text.
fake.env.WAYNE_TWB_NODE = "/fake/node"
fake.versions["/fake/node"] = "v22.22.1"
reload("host")
local f4Reader = fake.spawns[#fake.spawns]
f4Reader.opts.stderr("first reader error")
f4Reader.opts.stderr("second reader error")
f4Reader.opts.exit({ status = 1 })
local f4Rec = fake.cx()
local f4State = fake.blocks.board.init(f4Rec.cx, {}, nil)
local f4View = fake.blocks.board.view(f4State, f4Rec.cx)
assert(deepHas(f4View, "first reader error\nsecond reader error"), "F4 feed error text contains both stderr lines separated by a newline")
fake.fire("unload")
print("PASS F4 stderr lines stay separated")

-- I3R: an event and a comment that share id 1 are distinct timeline children.
fake.env.WAYNE_TWB_NODE = "/fake/node"
fake.versions["/fake/node"] = "v22.22.1"
reload("host")
local i3rReader = fake.spawns[#fake.spawns]
local sharedCard = card13()
sharedCard.id = 14
sharedCard.title = "Shared id timeline"
sharedCard.timeline = {
	{ type = "event", id = 1, at = "2026-12-09T08:00:00.000Z", actor = "atlas", kind = "status", text = "atlas → working", mentions = {} },
	{ type = "comment", id = 1, at = "2026-12-09T08:10:00.000Z", actor = "atlas", kind = "comment", text = "Comment with event id one.", mentions = {} },
}
i3rReader.opts.stdout(snapshot({ cards = { sharedCard } }))
local i3rRec = fake.cx()
local i3rState = fake.blocks.board.init(i3rRec.cx, {}, nil)
fake.blocks.board.event(i3rState, { ev = "select", id = "main.cards.list", item = "14" }, i3rRec.cx)
local i3rView = fake.blocks.board.view(i3rState, i3rRec.cx)
assertUniqueChildKeys(i3rView.layer, "I3R drawer")
assert(deepHas(i3rView.layer, "atlas → working"), "I3R event renders")
assert(deepHas(i3rView.layer, "Comment with event id one."), "I3R comment renders")
fake.fire("unload")
print("PASS I3R an event and a comment sharing id 1 render as distinct timeline children")

-- F3P: while the drawer is open, a snapshot that moves the card out of the Active
-- scope keeps the drawer pinned on it; the status buttons and Restore stay reachable.
fake.env.WAYNE_TWB_NODE = "/fake/node"
reload("host")
local f3pReader = fake.spawns[#fake.spawns]
f3pReader.opts.stdout(populatedJson)
local f3pRec = fake.cx()
local f3pState = fake.blocks.board.init(f3pRec.cx, {}, nil)
fake.blocks.board.event(f3pState, { ev = "select", id = "main.cards.list", item = "12" }, f3pRec.cx)
assert(f3pState.selected == 12 and f3pState.drawer == true, "F3P drawer open on #12")
local c12doneP = card12()
c12doneP.status = "done"
f3pReader.opts.stdout(snapshot({ cards = { c12doneP, card13() } }))
assert(f3pState.selected == 12, "F3P the drawer pins #12: " .. tostring(f3pState.selected))
assert(f3pState.drawer == true, "F3P the drawer stays open")
local f3pView = fake.blocks.board.view(f3pState, f3pRec.cx)
assert(deepHas(f3pView.layer, "#12 Investigate WAL stall on standby"), "F3P the drawer still shows #12")
local f3pOpen = findButton(f3pView.layer, "Open")
assert(f3pOpen ~= nil and f3pOpen.p.disabled == nil, "F3P the status buttons stay reachable on the pinned card")
local runsBeforeF3p = #fake.runs
assert(fake.blocks.board.key(f3pState, { name = "1" }, f3pRec.cx) == true, "F3P 1 sets the status from the pinned drawer")
assert(#fake.runs == runsBeforeF3p + 1, "F3P the status run is recorded")
assert(fake.runs[#fake.runs].argv[2] == "update" and fake.runs[#fake.runs].argv[4] == "--status" and fake.runs[#fake.runs].argv[5] == "open", "F3P restore-to-active argv")
local c12openP = card12()
c12openP.status = "open"
f3pReader.opts.stdout(snapshot({ cards = { c12openP, card13() } }))
assert(f3pState.pending == nil, "F3P the lock released on the confirming snapshot")
local c12disP = card12()
c12disP.status = "dismissed"
f3pReader.opts.stdout(snapshot({ dismissed = true, cards = { c12disP, card13() } }))
assert(f3pState.selected == 12 and f3pState.drawer == true, "F3P still pinned on the dismissed #12")
f3pView = fake.blocks.board.view(f3pState, f3pRec.cx)
local f3pRestore = findButton(f3pView.layer, "Restore")
assert(f3pRestore ~= nil and f3pRestore.p.disabled == nil, "F3P Restore is reachable")
runsBeforeF3p = #fake.runs
assert(fake.blocks.board.key(f3pState, { name = "x" }, f3pRec.cx) == true, "F3P x restores the dismissed card")
assert(#fake.runs == runsBeforeF3p + 1, "F3P the restore run is recorded")
assert(fake.runs[#fake.runs].argv[5] == "open", "F3P Restore sets status open")
assert(fake.blocks.board.key(f3pState, { name = "escape" }, f3pRec.cx) == true, "F3P Esc closes the drawer")
assert(f3pState.drawer == false, "F3P drawer closed")
f3pReader.opts.stdout(snapshot({ dismissed = true, cards = { c12disP, card13() } }))
assert(f3pState.selected == 13, "F3P with the drawer closed the snapshot refocuses: " .. tostring(f3pState.selected))
fake.fire("unload")
print("PASS F3P the open drawer pins its card; Restore and status stay reachable")

-- F3C: a comment send is rejected while its card is pending, and a success for one
-- card never closes another card's composer or wipes its draft. The sent card's
-- draft is dropped even if the drawer has already moved on.
fake.env.WAYNE_TWB_NODE = "/fake/node"
reload("host")
local f3cReader = fake.spawns[#fake.spawns]
f3cReader.opts.stdout(populatedJson)
local f3cRec = fake.cx()
local f3cState = fake.blocks.board.init(f3cRec.cx, {}, nil)
fake.blocks.board.event(f3cState, { ev = "select", id = "main.cards.list", item = "12" }, f3cRec.cx)
assert(fake.blocks.board.key(f3cState, { name = "c" }, f3cRec.cx) == true, "F3C composer open")
assert(fake.blocks.board.key(f3cState, { name = "paste", text = "for twelve" }, f3cRec.cx) == true, "F3C body typed")
fake.deferRuns = true
local runsBeforeF3c = #fake.runs
assert(fake.blocks.board.key(f3cState, { name = "enter" }, f3cRec.cx) == true, "F3C enter starts the comment")
assert(#fake.runs == runsBeforeF3c + 1, "F3C the comment run is recorded")
assert(f3cState.pending ~= nil and f3cState.pending.status == nil and f3cState.pending.id == 12, "F3C comment pending")
local f3cView = fake.blocks.board.view(f3cState, f3cRec.cx)
local f3cInput = findNode(f3cView.layer, function(n)
	return type(n) == "table" and n.k == "input" and n.p ~= nil and n.p.key == "draft"
end)
assert(f3cInput ~= nil and f3cInput.p.buttons[1].disabled == "Busy", "F3C send is disabled while the comment is pending")
assert(fake.blocks.board.key(f3cState, { name = "enter" }, f3cRec.cx) == true, "F3C enter again")
assert(#fake.runs == runsBeforeF3c + 1, "F3C a second send is rejected while pending")
assert(fake.blocks.board.key(f3cState, { name = "escape" }, f3cRec.cx) == true, "F3C Esc leaves the composer")
assert(fake.blocks.board.key(f3cState, { name = "down" }, f3cRec.cx) == true, "F3C down moves to #13")
assert(f3cState.selected == 13, "F3C the selection moved to #13")
assert(fake.blocks.board.key(f3cState, { name = "c" }, f3cRec.cx) == true, "F3C composer for #13")
assert(fake.blocks.board.key(f3cState, { name = "paste", text = "keep b" }, f3cRec.cx) == true, "F3C draft for #13")
local f3cRun = fake.runs[#fake.runs]
assert(f3cRun.argv[2] == "comment" and f3cRun.argv[3] == "12", "F3C the deferred run is the #12 comment")
f3cRun.cb(COMMENT_OK)
assert(f3cState.composer == true, "F3C the composer on #13 stays open after #12's success")
assert(f3cState.drafts[13] ~= nil and f3cState.drafts[13].text == "keep b", "F3C #13's draft is kept")
assert(f3cState.drafts[12] == nil, "F3C #12's sent draft is dropped even though #13 is selected")
assert(fake.blocks.board.key(f3cState, { name = "escape" }, f3cRec.cx) == true, "F3C Esc leaves #13's composer")
fake.blocks.board.event(f3cState, { ev = "select", id = "main.cards.list", item = "12" }, f3cRec.cx)
assert(f3cState.selected == 12, "F3C the selection is back on #12")
assert(fake.blocks.board.key(f3cState, { name = "c" }, f3cRec.cx) == true, "F3C reopen #12's composer")
assert(f3cState.composer == true, "F3C #12's composer is open")
assert(f3cState.drafts[12] == nil, "F3C reopening #12 shows an empty composer")
local f3cReopen = fake.blocks.board.view(f3cState, f3cRec.cx)
local f3cReopenInput = findNode(f3cReopen.layer, function(n)
	return type(n) == "table" and n.k == "input" and n.p ~= nil and n.p.key == "draft"
end)
assert(f3cReopenInput ~= nil and (f3cReopenInput.p.value == nil or f3cReopenInput.p.value == ""), "F3C #12's composer field is empty")
fake.blocks.board.event(f3cState, { ev = "select", id = "main.cards.list", item = "13" }, f3cRec.cx)
assert(f3cState.selected == 13 and f3cState.composer == true, "F3C #13's composer is still open")
assert(f3cState.drafts[13] ~= nil and f3cState.drafts[13].text == "keep b", "F3C #13's draft is still intact")
fake.deferRuns = false
fake.fire("unload")
print("PASS F3C comment send is blocked while pending; another card's success keeps the composer and draft")

-- F3F: while a comment on card A is in flight, every draft-editing path for A is
-- rejected. Typed text, paste, backspace, delete, an @bot chip and an input value
-- event leave drafts[A] untouched, so the success callback cannot silently drop
-- text typed during the send. Esc still leaves the composer. Editing card B's
-- draft while A is pending still works.
fake.env.WAYNE_TWB_NODE = "/fake/node"
reload("host")
local f3fReader = fake.spawns[#fake.spawns]
f3fReader.opts.stdout(populatedJson)
local f3fRec = fake.cx()
local f3fState = fake.blocks.board.init(f3fRec.cx, {}, nil)
fake.blocks.board.event(f3fState, { ev = "select", id = "main.cards.list", item = "12" }, f3fRec.cx)
assert(fake.blocks.board.key(f3fState, { name = "c" }, f3fRec.cx) == true, "F3F composer open on #12")
assert(fake.blocks.board.key(f3fState, { name = "paste", text = "frozen" }, f3fRec.cx) == true, "F3F seed the draft")
assert(fake.blocks.board.key(f3fState, { name = "home" }, f3fRec.cx) == true, "F3F cursor at start so delete would change the text")
fake.deferRuns = true
local runsBeforeF3f = #fake.runs
assert(fake.blocks.board.key(f3fState, { name = "enter" }, f3fRec.cx) == true, "F3F enter starts the comment")
assert(#fake.runs == runsBeforeF3f + 1, "F3F the comment run is recorded")
assert(f3fState.pending ~= nil and f3fState.pending.id == 12 and f3fState.pending.cb == false, "F3F #12 is pending")
assert(f3fState.drafts[12] ~= nil and f3fState.drafts[12].text == "frozen" and f3fState.drafts[12].cur == 0, "F3F the in-flight draft is frozen at the start")
local f3fFrozen = f3fState.drafts[12].text
local f3fCur = f3fState.drafts[12].cur
local function f3fUnchanged(why: string)
	assert(f3fState.drafts[12] ~= nil and f3fState.drafts[12].text == f3fFrozen and f3fState.drafts[12].cur == f3fCur, why)
end
assert(fake.blocks.board.key(f3fState, { name = "a", text = "x" }, f3fRec.cx) == true, "F3F typed text is consumed")
f3fUnchanged("F3F typing during the send does not change the draft")
assert(fake.blocks.board.key(f3fState, { name = "paste", text = "pasted" }, f3fRec.cx) == true, "F3F paste is consumed")
f3fUnchanged("F3F paste during the send does not change the draft")
assert(fake.blocks.board.key(f3fState, { name = "backspace" }, f3fRec.cx) == true, "F3F backspace is consumed")
f3fUnchanged("F3F backspace during the send does not change the draft")
assert(fake.blocks.board.key(f3fState, { name = "delete" }, f3fRec.cx) == true, "F3F delete is consumed")
f3fUnchanged("F3F delete during the send does not change the draft")
assert(fake.blocks.board.key(f3fState, { name = "left" }, f3fRec.cx) == true, "F3F left is consumed")
f3fUnchanged("F3F left during the send does not move the cursor")
assert(fake.blocks.board.key(f3fState, { name = "right" }, f3fRec.cx) == true, "F3F right is consumed")
f3fUnchanged("F3F right during the send does not move the cursor")
fake.blocks.board.event(f3fState, { ev = "action", id = "layer.drawer.composer.chips.atlas", act = "mention", value = "atlas" }, f3fRec.cx)
f3fUnchanged("F3F an @bot chip during the send does not insert a mention")
assert(f3fState.composer == true, "F3F a rejected chip does not reopen focus")
fake.blocks.board.event(f3fState, { ev = "change", id = "layer.drawer.composer.draft", value = "typed in the field" }, f3fRec.cx)
f3fUnchanged("F3F an input value event during the send does not replace the draft")
local f3fView = fake.blocks.board.view(f3fState, f3fRec.cx)
local f3fInput = findNode(f3fView.layer, function(n)
	return type(n) == "table" and n.k == "input" and n.p ~= nil and n.p.key == "draft"
end)
assert(f3fInput ~= nil and f3fInput.p.text == "frozen", "F3F the re-rendered field snaps back to the frozen draft")
assert(fake.blocks.board.key(f3fState, { name = "escape" }, f3fRec.cx) == true, "F3F Esc still leaves the composer")
assert(f3fState.composer == false and f3fState.drawer == true, "F3F Esc leaves the composer and keeps the drawer")
f3fUnchanged("F3F Esc does not touch the frozen draft")
-- Navigation that does not edit still works, and card B's draft is editable.
assert(fake.blocks.board.key(f3fState, { name = "down" }, f3fRec.cx) == true, "F3F down moves off #12")
assert(f3fState.selected == 13, "F3F the selection moved to #13")
assert(fake.blocks.board.key(f3fState, { name = "c" }, f3fRec.cx) == true, "F3F composer for #13")
assert(fake.blocks.board.key(f3fState, { name = "paste", text = "b still edits" }, f3fRec.cx) == true, "F3F type into #13")
assert(f3fState.drafts[13] ~= nil and f3fState.drafts[13].text == "b still edits", "F3F #13's draft accepts edits while #12 is pending")
f3fUnchanged("F3F editing #13 does not touch #12's frozen draft")
fake.blocks.board.event(f3fState, { ev = "action", id = "layer.drawer.composer.chips.atlas", act = "mention", value = "atlas" }, f3fRec.cx)
assert(f3fState.drafts[13] ~= nil and f3fState.drafts[13].text == "b still edits@atlas ", "F3F a chip on #13 still inserts")
f3fUnchanged("F3F a chip on #13 does not touch #12")
fake.runs[#fake.runs].cb(COMMENT_OK)
assert(f3fState.drafts[12] == nil, "F3F success drops #12's draft")
assert(f3fState.drafts[13] ~= nil and f3fState.drafts[13].text == "b still edits@atlas ", "F3F #13's draft survives #12's success")
fake.deferRuns = false
fake.fire("unload")
print("PASS F3F a pending comment freezes that card's draft; another card still edits")

-- F3R: a tern.process.run that raises synchronously clears the matching busy/pending
-- flag and shows a sticky notice (status, comment, bot op, bot form, bot confirm).
fake.env.WAYNE_TWB_NODE = "/fake/node"
reload("host")
local f3rReader = fake.spawns[#fake.spawns]
f3rReader.opts.stdout(populatedJson)
local f3rRec = fake.cx()
local f3rState = fake.blocks.board.init(f3rRec.cx, {}, nil)
-- status
fake.runErrors.update = "spawn /fake/board failed"
fake.blocks.board.event(f3rState, { ev = "select", id = "main.cards.list", item = "12" }, f3rRec.cx)
local runsBeforeF3r = #fake.runs
assert(fake.blocks.board.key(f3rState, { name = "1" }, f3rRec.cx) == true, "F3R 1 starts the status run")
assert(#fake.runs == runsBeforeF3r + 1, "F3R the raising status run was recorded")
assert(fake.runs[#fake.runs].argv[2] == "update", "F3R update argv")
assert(f3rState.pending == nil, "F3R pending cleared after the raise")
assert(f3rState.notice ~= nil and f3rState.notice.sticky == true, "F3R sticky notice set")
assert(f3rState.notice.text == "#12 update failed: spawn /fake/board failed", "F3R status notice: " .. tostring(f3rState.notice and f3rState.notice.text))
assert(f3rState.drawer == true, "F3R the drawer stays open")
-- comment
fake.runErrors.comment = "spawn /fake/board failed"
assert(fake.blocks.board.key(f3rState, { name = "c" }, f3rRec.cx) == true, "F3R composer opens")
assert(fake.blocks.board.key(f3rState, { name = "paste", text = "raise me" }, f3rRec.cx) == true, "F3R body typed")
runsBeforeF3r = #fake.runs
assert(fake.blocks.board.key(f3rState, { name = "enter" }, f3rRec.cx) == true, "F3R enter sends")
assert(#fake.runs == runsBeforeF3r + 1, "F3R the raising comment run was recorded")
assert(fake.runs[#fake.runs].argv[2] == "comment", "F3R comment argv")
assert(f3rState.pending == nil, "F3R pending cleared after the comment raise")
assert(f3rState.composer == true, "F3R the composer stays open")
assert(f3rState.drafts[12] ~= nil and f3rState.drafts[12].text == "raise me", "F3R the draft is kept")
assert(f3rState.notice.text == "#12 update failed: spawn /fake/board failed", "F3R comment notice: " .. tostring(f3rState.notice and f3rState.notice.text))
assert(fake.blocks.board.key(f3rState, { name = "escape" }, f3rRec.cx) == true, "F3R Esc leaves the composer")
assert(fake.blocks.board.key(f3rState, { name = "escape" }, f3rRec.cx) == true, "F3R Esc closes the drawer")
-- bot op
fake.runErrors.disable = "spawn /fake/bot failed"
assert(fake.blocks.board.key(f3rState, { name = "tab" }, f3rRec.cx) == true, "F3R tab to monitors")
assert(fake.blocks.board.key(f3rState, { name = "tab" }, f3rRec.cx) == true, "F3R tab to bots")
assert(f3rState.botSelected == "atlas", "F3R atlas selected")
runsBeforeF3r = #fake.runs
assert(fake.blocks.board.key(f3rState, { name = "d" }, f3rRec.cx) == true, "F3R d toggles")
assert(#fake.runs == runsBeforeF3r + 1, "F3R the raising bot run was recorded")
assert(fake.runs[#fake.runs].argv[2] == "disable" and fake.runs[#fake.runs].argv[3] == "atlas", "F3R disable argv")
assert(f3rState.botPending == nil, "F3R botPending cleared after the raise")
assert(f3rState.notice.text == "Could not run bin/bot: spawn /fake/bot failed", "F3R bot op notice: " .. tostring(f3rState.notice and f3rState.notice.text))
-- bot form
fake.runErrors.new = "spawn /fake/bot failed"
assert(fake.blocks.board.key(f3rState, { name = "n" }, f3rRec.cx) == true, "F3R n opens the form")
assert(f3rState.botForm ~= nil, "F3R form open")
assert(fake.blocks.board.key(f3rState, { name = "paste", text = "qa-bot" }, f3rRec.cx) == true, "F3R slug typed")
runsBeforeF3r = #fake.runs
assert(fake.blocks.board.key(f3rState, { name = "enter" }, f3rRec.cx) == true, "F3R enter submits")
assert(#fake.runs == runsBeforeF3r + 1, "F3R the raising bot-new run was recorded")
assert(fake.runs[#fake.runs].argv[2] == "new", "F3R new argv")
assert(f3rState.botForm ~= nil and f3rState.botForm.busy == false, "F3R form busy cleared")
assert(f3rState.notice.text == "Could not run bin/bot: spawn /fake/bot failed", "F3R bot form notice: " .. tostring(f3rState.notice and f3rState.notice.text))
assert(fake.blocks.board.key(f3rState, { name = "escape" }, f3rRec.cx) == true, "F3R Esc closes the form")
assert(f3rState.botForm == nil, "F3R form closed")
-- bot confirm
fake.runErrors.rm = "spawn /fake/bot failed"
assert(fake.blocks.board.key(f3rState, { name = "x" }, f3rRec.cx) == true, "F3R x opens the delete confirm")
assert(f3rState.botConfirm ~= nil, "F3R confirm open")
runsBeforeF3r = #fake.runs
assert(fake.blocks.board.key(f3rState, { name = "enter" }, f3rRec.cx) == true, "F3R enter confirms")
assert(#fake.runs == runsBeforeF3r + 1, "F3R the raising rm run was recorded")
assert(fake.runs[#fake.runs].argv[2] == "rm" and fake.runs[#fake.runs].argv[3] == "atlas", "F3R rm argv")
assert(f3rState.botConfirm ~= nil and f3rState.botConfirm.busy == false, "F3R confirm busy cleared")
assert(f3rState.notice.text == "Could not run bin/bot: spawn /fake/bot failed", "F3R bot confirm notice: " .. tostring(f3rState.notice and f3rState.notice.text))
fake.runErrors.update = nil
fake.runErrors.comment = nil
fake.runErrors.disable = nil
fake.runErrors.new = nil
fake.runErrors.rm = nil
fake.fire("unload")
print("PASS F3R a raising process.run clears the busy/pending flag and shows a sticky notice")

-- F3M: the monitor selection survives snapshots, is kept across tab re-entry when
-- valid, clamps when the list shrinks and clears when the list empties.
fake.env.WAYNE_TWB_NODE = "/fake/node"
reload("host")
local f3mReader = fake.spawns[#fake.spawns]
f3mReader.opts.stdout(populatedJson)
local f3mRec = fake.cx()
local f3mState = fake.blocks.board.init(f3mRec.cx, {}, nil)
assert(fake.blocks.board.key(f3mState, { name = "tab" }, f3mRec.cx) == true, "F3M to monitors")
assert(f3mState.monSelected == 1, "F3M the selection defaults to the first row")
assert(fake.blocks.board.key(f3mState, { name = "down" }, f3mRec.cx) == true, "F3M down moves the selection")
assert(f3mState.monSelected == 2, "F3M monSelected is 2")
f3mReader.opts.stdout(populatedJson)
assert(f3mState.monSelected == 2, "F3M a snapshot keeps the valid selection: " .. tostring(f3mState.monSelected))
assert(fake.blocks.board.key(f3mState, { name = "tab" }, f3mRec.cx) == true, "F3M to bots")
assert(fake.blocks.board.key(f3mState, { name = "tab" }, f3mRec.cx) == true, "F3M to cards")
assert(fake.blocks.board.key(f3mState, { name = "tab" }, f3mRec.cx) == true, "F3M back to monitors")
assert(f3mState.monSelected == 2, "F3M re-entry keeps the valid selection: " .. tostring(f3mState.monSelected))
f3mReader.opts.stdout(snapshot({ monitors = { agents = { agentObj() }, prs = {}, crons = {} } }))
assert(f3mState.monSelected == 1, "F3M a shrunken list clamps the selection: " .. tostring(f3mState.monSelected))
f3mReader.opts.stdout(snapshot({ monitors = { agents = {}, prs = {}, crons = {} } }))
assert(f3mState.monSelected == nil, "F3M an empty list clears the selection")
fake.fire("unload")
print("PASS F3M the monitor selection survives snapshots, clamps and clears")

-- F3A: the All kind tab counts the whole board (the sum of the board's kind counts),
-- not the cards the reader loaded.
fake.env.WAYNE_TWB_NODE = "/fake/node"
reload("host")
local f3aReader = fake.spawns[#fake.spawns]
local f3aDone = {}
for i = 1, 2 do
	local c = card13()
	c.id = 200 + i
	c.status = "done"
	f3aDone[i] = c
end
local f3aRec = fake.cx()
local f3aState = fake.blocks.board.init(f3aRec.cx, {}, nil)
f3aReader.opts.stdout(snapshot({
	cards = f3aDone,
	counts = { open = 0, working = 0, waiting = 0, done = 52, dismissed = 0, pendingWakes = 0, kinds = { work = 20, decision = 5, alert = 0, review = 0, routine = 27 } },
}))
local f3aView = fake.blocks.board.view(f3aState, f3aRec.cx)
local f3aKinds = roleNode(f3aView, "twb.kinds")
assert(f3aKinds ~= nil, "F3A the kinds tabs render")
assert(f3aKinds.p.items[1].label == "All 52", "F3A All counts the board: " .. f3aKinds.p.items[1].label)
assert(f3aKinds.p.items[2].label == "Work 20", "F3A the work count comes from the board")
assert(f3aKinds.p.items[4].label == "Routine 27", "F3A the routine count comes from the board")
assert(#f3aKinds.p.items == 4, "F3A the zero-count kinds stay hidden")
fake.fire("unload")
print("PASS F3A the All kind tab counts the board, not the loaded cards")

-- Fake additions this plan needs for the window half: cx:open, hosts, layout, session
-- and sessions recorders, and the command/route registration recorders.
local wRec = fake.windowCx({ hosts = { { id = 1, name = "local", state = "connected", current = true, panes = { 1 } } } })
assert(#wRec.cx.hosts:list() == 1, "hosts.list records and returns")
wRec.cx.hosts:switch(1)
wRec.cx.layout:focus(3)
wRec.cx.sessions:current()
wRec.cx.session:pane(3)
assert(#wRec.calls == 5, "every window cx call is recorded: " .. #wRec.calls)
assert(wRec.calls[2].kind == "hosts.switch" and wRec.calls[2].args[1] == 1, "switch records the host")
assert(wRec.calls[4].kind == "sessions.current", "sessions.current recorded")
assert(wRec.calls[5].kind == "session.pane" and wRec.calls[5].args[1] == 3, "session.pane recorded")
assert(#fake.cxRecords == 5, "fake.cxRecords mirrors the calls")
assert(type(fake.tern.command) == "function" and type(fake.tern.route.link) == "function", "command and route recorders exist")
fake.tern.command({ id = "toggle", run = function() end })
assert(#fake.commands == 1 and fake.commands[1].id == "toggle", "tern.command registrations are recorded")
fake.tern.route.link(function() end)
assert(#fake.routeLink == 1, "tern.route.link registrations are recorded")
print("PASS fake tern additions for the window half")

-- U27: v4 needs_you drawer keys 1-5, legend 1-5/1-4, v3 hiding, No cards need you,
-- phase word error, widget counts (unbound asking only), bots n active · m need you.
;(function()
	fake.env.WAYNE_TWB_NODE = "/fake/node"
	reload("host")
	local u27Reader = fake.spawns[#fake.spawns]
	local u27Rec = fake.cx()
	local u27State = fake.blocks.board.init(u27Rec.cx, {}, nil)

	local errAgent = {
		bot = "atlas",
		name = "feat-err",
		host = "local",
		mux = "tern",
		pane = "2",
		phase = "error",
		phaseAt = "2026-12-09T09:58:00.000Z",
		since = "2026-12-09T09:00:00.000Z",
		goal = "Recover turn error",
		inferred = false,
	}
	local unboundAsking = {
		bot = "devkit",
		name = "unbound-ask",
		host = "local",
		mux = "tmux",
		pane = "%9",
		phase = "asking",
		phaseAt = "2026-12-09T09:59:00.000Z",
		since = "2026-12-09T09:00:00.000Z",
		goal = "Ask without card",
		inferred = false,
	}
	local needCard = card12()
	needCard.id = 21
	needCard.status = "needs_you"
	needCard.agent = errAgent
	local workCard = card13()
	workCard.id = 22
	workCard.status = "working"
	workCard.updatedAt = "2026-12-09T09:59:00.000Z"
	local waitCard = card13()
	waitCard.id = 23
	waitCard.status = "waiting"
	waitCard.updatedAt = "2026-12-09T09:57:00.000Z"

	local v4Json = snapshot({
		schema = 4,
		dismissed = true,
		needsYou = true,
		counts = { open = 0, working = 1, waiting = 1, needs_you = 1, done = 0, dismissed = 0, pendingWakes = 0, kinds = { work = 1, decision = 0, alert = 0, review = 0, routine = 2 } },
		cards = { workCard, waitCard, needCard },
		monitors = { agents = { errAgent, unboundAsking }, prs = {}, crons = {} },
		bots = {
			{ slug = "atlas", name = "Atlas", role = "home", enabled = true, presence = "online", cards = { active = 2, needsYou = 1, waiting = 0 }, pendingWakes = 0 },
			{ slug = "devkit", name = "Devkit", role = "dev", enabled = true, presence = "offline", cards = { active = 1, needsYou = 0, waiting = 1 }, pendingWakes = 0 },
		},
	})
	u27Reader.opts.stdout(v4Json)

	-- Widget counts: 3 active · 1 need you · 1 asking · 1/2 bots, tone warn.
	local w4 = fake.widgets.board.render(nil)
	assert(w4.text == "3 active · 1 need you · 1 asking · 1/2 bots", "U27 widget text: " .. w4.text)
	assert(w4.tone == "warn", "U27 widget warn")

	-- List: needs_you pinned first with warning tone, 'needs you' word, mark 'needs-you', phase 'error'.
	local v4 = fake.blocks.board.view(u27State, u27Rec.cx)
	local l4 = roleNode(v4, "twb.list")
	assert(#l4.c == 3, "U27 three cards in active")
	assert(l4.c[1].p.key == "21", "U27 needs_you pinned first even with older updatedAt")
	assert(l4.c[1].p.mark == "needs-you", "U27 needs_you row carries mark needs-you")
	assert(l4.c[1].p.value[1].s == "warning" and l4.c[1].p.value[2].t == "needs you" and l4.c[1].p.value[2].s == "warning", "U27 row word 'needs you' warning")
	assert(string.find(l4.c[1].p.detail, "@atlas · error", 1, true) ~= nil, "U27 phase word error in detail: " .. tostring(l4.c[1].p.detail))
	assert(l4.c[2].p.key == "22" and l4.c[3].p.key == "23", "U27 working before waiting")
	assert(l4.c[3].p.value[2].t == "waiting" and l4.c[3].p.value[2].s == "muted", "U27 waiting is muted")

	-- Scope select includes Needs you on v4; filtered empty copy.
	local scope4 = findNode(v4, function(n)
		return type(n) == "table" and n.k == "select" and n.p ~= nil and n.p.key == "scope"
	end)
	assert(#scope4.p.options == 8 and scope4.p.options[2].value == "needs_you" and scope4.p.options[2].label == "Needs you", "U27 scope option Needs you")
	fake.blocks.board.event(u27State, { ev = "change", id = "main.cards.bar.filters.scope", value = "needs_you" }, u27Rec.cx)
	fake.blocks.board.event(u27State, { ev = "select", id = "main.cards.bar.kinds", item = "decision" }, u27Rec.cx)
	assert(deepHas(fake.blocks.board.view(u27State, u27Rec.cx), "No decision cards need you"), "U27 kind+needs_you empty text")
	u27Reader.opts.stdout(snapshot({
		schema = 4,
		dismissed = true,
		needsYou = true,
		counts = { open = 1, working = 0, waiting = 0, needs_you = 0, done = 0, dismissed = 0, pendingWakes = 0, kinds = { work = 1, decision = 0, alert = 0, review = 0, routine = 0 } },
		cards = { card13() },
	}))
	fake.blocks.board.event(u27State, { ev = "select", id = "main.cards.bar.kinds", item = "all" }, u27Rec.cx)
	assert(deepHas(fake.blocks.board.view(u27State, u27Rec.cx), "No cards need you"), "U27 needs_you empty text")

	-- Restore full v4 snapshot, open drawer on working card #22, verify keys 1-5 and legend 1-5.
	u27Reader.opts.stdout(v4Json)
	fake.blocks.board.event(u27State, { ev = "change", id = "main.cards.bar.filters.scope", value = "active" }, u27Rec.cx)
	fake.blocks.board.event(u27State, { ev = "select", id = "main.cards.list", item = "21" }, u27Rec.cx)
	v4 = fake.blocks.board.view(u27State, u27Rec.cx)
	local live4 = roleNode(v4.layer, "twb.live")
	assert(live4 ~= nil and live4.p.tone == "error", "U27 drawer liveStrip tones error phase")
	assert(deepHas(live4, "error"), "U27 drawer liveStrip shows error phase word")
	assert(deepHas(v4.dock, "Esc close · 1-5 status · x dismiss · g jump · c comment"), "U27 legend 1-5 status")
	assert(findButton(v4.layer, "Needs you") ~= nil and findButton(v4.layer, "Needs you").p.disabled == "Current status", "U27 Needs you button disabled when current")

	-- Move to #22 (working) and press key 5 -> bin/board update 22 --status needs_you.
	assert(fake.blocks.board.key(u27State, { name = "down" }, u27Rec.cx) == true, "U27 move to working card")
	assert(u27State.selected == 22, "U27 selected 22")
	local runsBefore5 = #fake.runs
	assert(fake.blocks.board.key(u27State, { name = "5" }, u27Rec.cx) == true, "U27 key 5 sets needs_you")
	assert(#fake.runs == runsBefore5 + 1, "U27 key 5 ran bin/board")
	assert(fake.runs[#fake.runs].argv[2] == "update" and fake.runs[#fake.runs].argv[3] == "22" and fake.runs[#fake.runs].argv[5] == "needs_you", "U27 key 5 argv")
	fake.runs[#fake.runs].cb({ status = 0, stdout = "updated #22\n", stderr = "", timed_out = false })
	u27Reader.opts.stdout(v4Json)
	assert(fake.blocks.board.key(u27State, { name = "escape" }, u27Rec.cx) == true, "U27 close drawer")

	-- Bots tab: n active · m need you.
	assert(fake.blocks.board.key(u27State, { name = "tab" }, u27Rec.cx) == true, "U27 to monitors")
	assert(fake.blocks.board.key(u27State, { name = "tab" }, u27Rec.cx) == true, "U27 to bots")
	local botsV4 = fake.blocks.board.view(u27State, u27Rec.cx)
	assert(deepHas(botsV4, "2 active · 1 need you"), "U27 bots view shows n active · m need you")
	assert(fake.blocks.board.key(u27State, { name = "tab" }, u27Rec.cx) == true, "U27 back to cards")

	-- v3 board hides Needs you in drawer and scope, legend stays 1-4 status, key 5 ignored.
	u27Reader.opts.stdout(snapshot({
		schema = 3,
		dismissed = true,
		needsYou = false,
		counts = { open = 1, working = 1, waiting = 0, needs_you = 0, done = 0, dismissed = 0, pendingWakes = 0, kinds = { work = 2, decision = 0, alert = 0, review = 0, routine = 0 } },
		cards = { workCard, card13() },
	}))
	local v3 = fake.blocks.board.view(u27State, u27Rec.cx)
	local scope3 = findNode(v3, function(n)
		return type(n) == "table" and n.k == "select" and n.p ~= nil and n.p.key == "scope"
	end)
	assert(#scope3.p.options == 7, "U27 v3 scope hides Needs you: " .. #scope3.p.options)
	for _, opt in scope3.p.options do
		assert(opt.value ~= "needs_you", "U27 v3 scope has no needs_you")
	end
	fake.blocks.board.event(u27State, { ev = "select", id = "main.cards.list", item = "22" }, u27Rec.cx)
	u27State.notice = nil
	v3 = fake.blocks.board.view(u27State, u27Rec.cx)
	assert(findButton(v3.layer, "Needs you") == nil, "U27 v3 drawer hides Needs you button")
	assert(deepHas(v3.dock, "Esc close · 1-4 status · x dismiss · g jump · c comment"), "U27 v3 legend 1-4 status")
	local runsBeforeV3_5 = #fake.runs
	assert(fake.blocks.board.key(u27State, { name = "5" }, u27Rec.cx) == false, "U27 v3 key 5 ignored")
	assert(#fake.runs == runsBeforeV3_5, "U27 v3 key 5 does not run bin/board")

	fake.fire("unload")
	print("PASS U27 v4/v3 drawer keys, legend, scope hiding, empty text, phase error, widget/bots counts")
end)()
