--!strict
-- tern-wayne-bot, window half. Keeps this window's view of the board live wherever the
-- focused pane lives. One `feed` block in a "board-feed" session on the board's host
-- (`tern.kv` key `host`, default empty) answers block action events (`pull`,
-- `exec`, `refresh`) with tern-wayne-bot:// links: `s/<seq>/<i>/<last>/<piece>` snapshot
-- pieces, `k/<seq>` keepalives and `m/<rid>/<piece>` command results. The window shows
-- the counts as a status segment and relays for Board blocks on hosts without a board
-- (this laptop): it sends them each feed document (`relay-snap`), takes their
-- `x/<pane>/<request>` and `refresh` links, runs those on the board's host and hands the
-- raw results back (`relay-result`). Toggle Board opens the Board block beside the
-- focused pane, and the route turns `tern-wayne-bot://jump` links into one focus,
-- terminal or toast action, resolving `local` on the board's host.

local model = require("./lib/model")

local KIND = tern.plugin.id .. ".board"
local FEED_KIND = tern.plugin.id .. ".feed"
local SCHEME = "tern-wayne-bot://"
local FEED_SESSION = "board-feed"
local TICK_MS = 3000
local OPEN_RETRY_MS = 30000
local SILENT_MS = 45000

local function readStoredHost(): string
	local stored = tern.kv.get("host")
	if type(stored) ~= "string" then
		return ""
	end
	return string.match(stored, "^%s*(.-)%s*$") or ""
end

local live = {
	snap = nil :: any,
	botPanes = {} :: { [string]: number },
	health = "starting",
	err = nil :: string?,
	seq = -1,
	heardAt = 0,
	openedAt = 0,
	pane = nil :: number?,
	hostName = readStoredHost(),
	-- The document local Board blocks get, re-encoded when anything in it changes.
	doc = nil :: string?,
	docVersion = 0,
}
local pieces: { string } = {}
local piecesSeq = -1
local fed: { [number]: number } = {} -- local Board pane -> docVersion it holds
local requests: { [string]: number } = {} -- exec rid -> local Board pane that asked
local back: number? = nil
local shownSegment = ""

-- Hosts, sessions and panes -----------------------------------------------------------

local function sessionOf(cx: WindowCx, pane: number): number?
	local tab = cx.session:tab_of(pane)
	if tab == nil then
		return nil
	end
	for _, s in cx.session:sessions() do
		if table.find(s.tabs, tab) then
			return s.id
		end
	end
	return nil
end

local function boardHost(cx: WindowCx): ManagedHost?
	local want = string.lower(live.hostName)
	for _, h in cx.hosts:list() do
		if string.lower(h.name) == want or (h.address ~= nil and string.lower(h.address :: string) == want) then
			return h
		end
	end
	return nil
end

local function localHost(cx: WindowCx): ManagedHost?
	for _, h in cx.hosts:list() do
		if h.kind == "local" then
			return h
		end
	end
	return nil
end

-- Panes of session `id`, from its tabs' split trees.
local function sessionPanes(cx: WindowCx, id: number): { number }
	local out: { number } = {}
	local function walk(node: any)
		if node == nil then
			return
		end
		if node.pane then
			table.insert(out, node.pane)
		end
		walk(node[1])
		walk(node[2])
	end
	for _, s in cx.session:sessions() do
		if s.id == id then
			for _, tab in s.tabs do
				local layout = cx.session:layout(tab)
				if layout then
					walk(layout.root)
				end
			end
		end
	end
	return out
end

-- Opens the feed block in the board host's "board-feed" session, creating the session
-- when missing. Sessions are made on the shown host, so that costs a switch there and
-- back to the host and session the user was on.
local function openFeed(cx: WindowCx, host: ManagedHost)
	local session: number? = nil
	for _, s in cx.sessions:list() do
		if s.host == host.id and s.name == FEED_SESSION then
			session = s.id
		end
	end
	if session == nil then
		local backSession = cx.sessions:current()
		local backHost = cx.hosts:current().id
		if backHost ~= host.id then
			cx.hosts:switch(host.id)
		end
		local ok, made = pcall(function()
			return cx.sessions:create({ name = FEED_SESSION })
		end)
		if backHost ~= host.id then
			cx.hosts:switch(backHost)
		end
		cx.sessions:switch(backSession.id)
		if not ok then
			live.health, live.err = "error", `Cannot open a session on {host.name}: {made}`
			return
		end
		session = (made :: any).id
	end
	local shell: number? = nil
	for _, pane in sessionPanes(cx, session :: number) do
		local info = cx.session:pane(pane)
		if info ~= nil and info.kind == "terminal" then
			shell = pane
		end
	end
	if shell == nil then
		live.health, live.err = "error", `No shell in the {FEED_SESSION} session on {host.name}`
		return
	end
	if cx.layout:split(shell :: number, "right", { block = FEED_KIND }, { focus = false }) == nil then
		live.health, live.err = "error", `tern-wayne-bot is not ready on {host.name}`
	end
end

local function send(cx: WindowCx, act: string, value: string?)
	local pane = live.pane
	if pane ~= nil then
		cx.session:event(pane, { ev = "action", id = "feed", act = act, value = value })
	end
end

-- Relay ---------------------------------------------------------------------------------

-- Board blocks on this machine's host: they have no board of their own and relay.
local function localBoards(cx: WindowCx): { number }
	local out: { number } = {}
	local host = localHost(cx)
	if host == nil then
		return out
	end
	for _, p in cx.session:panes() do
		if p.block == KIND and table.find((host :: ManagedHost).panes, p.pane) then
			out[#out + 1] = p.pane
		end
	end
	return out
end

local function bump()
	live.docVersion += 1
	live.doc = nil
end

-- Sends every local Board block the latest feed document it doesn't hold yet.
local function feedBoards(cx: WindowCx)
	for _, pane in localBoards(cx) do
		if fed[pane] ~= live.docVersion then
			if live.doc == nil then
				live.doc = tern.json.encode({ health = live.health, err = live.err, snap = live.snap, botPanes = live.botPanes })
			end
			fed[pane] = live.docVersion
			cx.session:event(pane, { ev = "action", id = "relay", act = "relay-snap", value = live.doc })
		end
	end
end

local function answer(cx: WindowCx, pane: number, rid: string, result: { [string]: any })
	cx.session:event(pane, { ev = "action", id = "relay", act = "relay-result", value = tern.json.encode({ rid = rid, result = result }) })
end

-- A local Board block's command: run it on the board's host, or refuse at once.
local function relayExec(cx: WindowCx, pane: number, encoded: string)
	local okb, json = pcall(tern.base64.decode, encoded)
	local ok, req = false, nil
	if okb then
		ok, req = pcall(tern.json.decode, json)
	end
	if not ok or type(req) ~= "table" or type(req.rid) ~= "string" or string.match(req.rid, "^%w+$") == nil then
		return
	end
	if live.pane == nil then
		local msg = if live.hostName == ""
			then "Error: the board feed is not connected (set host with Board: Set board host)"
			else `Error: the board feed on {live.hostName} is not connected`
		answer(cx, pane, req.rid, { status = -1, stdout = "", stderr = msg, timed_out = false })
		return
	end
	requests[req.rid] = pane
	send(cx, "exec", json)
end

-- Jump ------------------------------------------------------------------------------------

-- Runs the one action the model plans for a jump. `boardPane` is a pane on the board's
-- host, where `local` panes live.
local function runJump(cx: WindowCx, params: model.JumpParams, boardPane: number?)
	local action = model.jumpPlan(params, cx.hosts:list(), boardPane)
	if action.kind == "focus" then
		if action.switch then
			cx.hosts:switch(action.host)
		end
		local pane = action.pane
		if pane ~= nil then
			local targetSession = sessionOf(cx, pane)
			local curSession = cx.sessions:current().id
			if targetSession ~= nil and targetSession ~= curSession then
				cx.sessions:switch(targetSession)
			end
			local info = cx.session:pane(pane)
			if info ~= nil and info.parked then
				cx.layout:unpark(pane)
			end
			cx.layout:focus(pane)
		end
	elseif action.kind == "terminal" then
		tern.log.info(`jump terminal: {action.command}`)
		cx.hosts:terminal(action.host, { command = action.command })
	else
		tern.log.info(`jump toast: {action.text}`)
		cx:toast("info", action.text)
	end
end

-- Toggle Board ------------------------------------------------------------------------------

local function isBoardPane(pane: PaneInfo?): boolean
	return pane ~= nil and pane.block == KIND
end

local function findBoardPaneInCurrentSession(cx: WindowCx, focusedTab: number?): number?
	local cur = cx.sessions:current()
	local currentSessionId = if cur then cur.id else nil
	local inTab: number? = nil
	local inSession: number? = nil
	for _, p in cx.session:panes() do
		if p.block == KIND and not p.parked then
			local tab = p.tab or cx.session:tab_of(p.pane)
			if tab ~= nil then
				if focusedTab ~= nil and tab == focusedTab then
					inTab = inTab or p.pane
				elseif currentSessionId ~= nil and sessionOf(cx, p.pane) == currentSessionId then
					inSession = inSession or p.pane
				end
			end
		end
	end
	return inTab or inSession
end

local function refreshChrome()
	local segment: string
	if live.hostName == "" then
		segment = "Board: set host|muted"
	else
		local w = model.widget(live.snap, live.health, live.err)
		segment = w.text .. "|" .. tostring(w.tone)
	end
	if segment ~= shownSegment then
		shownSegment = segment
		tern.chrome.refresh()
	end
end

local function syncHost()
	local want = readStoredHost()
	if want ~= live.hostName then
		live.hostName, live.pane, live.snap, live.seq, live.openedAt = want, nil, nil, -1, 0
		if want == "" then
			live.health, live.err = "starting", nil
		end
		bump()
	end
end

local function promptHost(cx: WindowCx)
	cx:prompt({ value = live.hostName, placeholder = "Tern host name or address of the board, e.g. my-box", icon = "server" })
		:next(function(text, err, pcx)
			local name = if err == nil and text ~= nil then string.match(text :: string, "^%s*(.-)%s*$") else nil
			if name == nil or name == "" or pcx == nil then
				return
			end
			tern.kv.set("host", name)
			live.hostName, live.pane, live.snap, live.seq, live.openedAt = name, nil, nil, -1, 0
			live.health, live.err = "starting", nil
			bump()
			refreshChrome()
			feedBoards(pcx)
		end)
end

local function toggle(cx: WindowCx)
	local focusedId = cx.session:focused()
	local focusedPane = if focusedId ~= nil then cx.session:pane(focusedId) else nil
	if isBoardPane(focusedPane) then
		local target = back
		back = nil
		if target ~= nil then
			local info = cx.session:pane(target)
			if info ~= nil and not info.parked then
				local targetSession = sessionOf(cx, target)
				local curSession = cx.sessions:current().id
				if targetSession ~= nil and targetSession ~= curSession then
					cx.sessions:switch(targetSession)
				end
				cx.layout:focus(target)
			end
		end
		return
	end

	syncHost()
	if live.hostName == "" then
		promptHost(cx)
		return
	end

	back = focusedId
	local focusedTab = if focusedId ~= nil then cx.session:tab_of(focusedId) else nil
	local existing = findBoardPaneInCurrentSession(cx, focusedTab)
	if existing ~= nil then
		cx.layout:focus(existing)
		return
	end

	if cx:new_block(KIND, {}, "beside", { dir = "right" }) == nil then
		back = nil
		return
	end
	feedBoards(cx)
end

tern.on("pane_closed", function(ev, _cx: WindowCx)
	if ev.pane == back then
		back = nil
	end
	fed[ev.pane] = nil
end)

tern.command({
	id = "toggle",
	title = "Toggle Board",
	icon = "kanban",
	run = toggle,
})

tern.command({
	id = "host",
	title = "Board: Set board host",
	icon = "server",
	run = promptHost,
})

-- The status segment: the board's counts, a click toggles the Board.
tern.chrome.status(function(_pane)
	if live.hostName == "" then
		return { { text = "Board: set host", icon = "kanban", tone = "muted", command = "plugin.tern-wayne-bot.toggle" } }
	end
	local w = model.widget(live.snap, live.health, live.err)
	return { { text = w.text, icon = "kanban", tone = w.tone, command = "plugin.tern-wayne-bot.toggle" } }
end)

local function later(fn: (cx: WindowCx) -> ())
	tern.timer(0, function(tcx: WindowCx?)
		if tcx ~= nil then
			fn(tcx :: WindowCx)
		end
	end)
end

local function setHealth(health: string, err: string?)
	if health ~= live.health or err ~= live.err then
		live.health, live.err = health, err
		bump()
	end
end

-- Feed links ---------------------------------------------------------------------------------

local function accept(doc: string)
	local ok, d = pcall(tern.json.decode, doc)
	if not ok or type(d) ~= "table" then
		tern.log.warn("board feed: bad snapshot document")
		return
	end
	live.seq = tonumber(d.seq) or -1
	live.health = if type(d.health) == "string" then d.health else "error"
	live.err = if type(d.err) == "string" then d.err else nil
	if type(d.snap) == "table" then
		live.snap = d.snap
	end
	live.botPanes = if type(d.botPanes) == "table" then d.botPanes else {}
	bump()
end

-- Handles one feed link (`rest` is the URL after the scheme); false when it is none.
local function onFeedLink(rest: string, linkPane: number?): boolean
	local seq, i, last, piece = string.match(rest, "^s/(%d+)/(%d+)/([01])/(.*)$")
	if seq ~= nil then
		local n = tonumber(seq) :: number
		if n ~= piecesSeq or tonumber(i) == 0 then
			pieces, piecesSeq = {}, n
		end
		pieces[(tonumber(i) :: number) + 1] = piece :: string
		live.heardAt = tern.now()
		if last == "1" then
			local okb, doc = pcall(tern.base64.decode, table.concat(pieces))
			pieces = {}
			if okb then
				accept(doc)
			end
			later(function(tcx)
				refreshChrome()
				feedBoards(tcx)
			end)
		end
		return true
	end
	if string.match(rest, "^k/%d+$") ~= nil then
		live.heardAt = tern.now()
		return true
	end
	local rid, body = string.match(rest, "^m/(%w+)/(.*)$")
	if rid ~= nil then
		live.heardAt = tern.now()
		local pane = requests[rid :: string]
		requests[rid :: string] = nil
		local okb, json = pcall(tern.base64.decode, body :: string)
		local okj, result = false, nil
		if okb then
			okj, result = pcall(tern.json.decode, json)
		end
		if pane ~= nil and okj and type(result) == "table" then
			later(function(tcx)
				answer(tcx, pane :: number, rid :: string, result)
			end)
		end
		return true
	end
	local xPane, request = string.match(rest, "^x/(%d+)/(.*)$")
	if xPane ~= nil then
		local from = tonumber(xPane) :: number
		later(function(tcx)
			-- The block names its daemon pane; on this machine's host that is the window's id.
			relayExec(tcx, from, request :: string)
		end)
		return true
	end
	if rest == "refresh" then
		later(function(tcx)
			send(tcx, "refresh")
		end)
		return true
	end
	return false
end

-- The route: feed and relay links first, then jumps. Another scheme returns nil so the
-- built-in runs. A jump resolves `local` on the board's host (through the feed pane) when
-- the feed is known, else on the clicked pane's host. A plan that raises is dropped by
-- Tern, which toasts on its own, so errors are not caught here.
tern.route.link(function(link: LinkRequest, cx: WindowCx): RouteDecision?
	if string.sub(link.url, 1, #SCHEME) ~= SCHEME then
		return nil
	end
	if onFeedLink(string.sub(link.url, #SCHEME + 1), link.pane) then
		local handled: RouteDecision = { handled = true }
		return handled
	end
	local params = model.parseJumpUrl(link.url)
	if params == nil then
		return nil
	end
	runJump(cx, params, live.pane or link.pane)
	local decision: RouteDecision = { handled = true }
	return decision
end)

-- Feed upkeep ---------------------------------------------------------------------------------

local function tick(cx: WindowCx)
	syncHost()
	if live.hostName == "" then
		live.pane = nil
		setHealth("starting", nil)
		refreshChrome()
		feedBoards(cx)
		return
	end
	local now = tern.now()
	local host = boardHost(cx)
	if host == nil or (host :: ManagedHost).state ~= "connected" then
		live.pane = nil
		setHealth("error", live.hostName .. (if host == nil then " is not an attached host" else " is " .. (host :: ManagedHost).state))
	else
		local pane: number? = nil
		for _, p in cx.session:panes() do
			if p.block == FEED_KIND and table.find((host :: ManagedHost).panes, p.pane) then
				pane = p.pane
			end
		end
		if pane ~= live.pane then
			live.pane, live.seq = pane, -1
		end
		if pane == nil then
			if now - live.openedAt > OPEN_RETRY_MS then
				live.openedAt = now
				openFeed(cx, host :: ManagedHost)
			end
		else
			if live.heardAt > 0 and now - live.heardAt > SILENT_MS and live.health == "live" then
				setHealth("stale", "No answer from the board feed on " .. live.hostName)
			end
			-- Every tick asks for what changed; an unchanged board answers with a keepalive.
			send(cx, "pull", tostring(live.seq))
		end
	end
	refreshChrome()
	feedBoards(cx)
end

local function loop(cx: WindowCx?)
	if cx ~= nil then
		local ok, err = pcall(tick, cx :: WindowCx)
		if not ok then
			tern.log.warn("board feed tick failed: ", tostring(err))
		end
	end
	tern.timer(TICK_MS, loop)
end
tern.timer(0, loop)
