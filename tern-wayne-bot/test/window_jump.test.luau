-- U28/U29 — window.luau's tern.route.link handler under the fake tern: a jump URL
-- becomes exactly one focus, terminal or toast action with no process, filesystem or
-- network call and only the window cx calls the plan allows; a non-jump URL returns
-- nil so the built-in runs.

local fake = fake_tern
local model = require("model")

local window = require("window")
assert(window ~= nil, "window module loads")
assert(#fake.routeLink == 1, "one tern.route.link handler registered: " .. #fake.routeLink)
assert(fake.commands[1].id == "toggle", "Toggle Board command still registered")
local jump = fake.routeLink[1]

-- The calls U28 allows: mutations hosts.switch, hosts.terminal, layout.focus,
-- layout.unpark, sessions.switch and toast; reads hosts.list, session.pane,
-- session.tab_of, session.sessions and sessions.current.
local ALLOWED = {
	["hosts.list"] = true,
	["hosts.switch"] = true,
	["hosts.terminal"] = true,
	["session.pane"] = true,
	["session.tab_of"] = true,
	["session.sessions"] = true,
	["sessions.current"] = true,
	["sessions.switch"] = true,
	["layout.focus"] = true,
	["layout.unpark"] = true,
	["toast"] = true,
}

local function callJump(url, linkPane, opts)
	local rec = fake.windowCx(opts)
	local link = { url = url, pane = linkPane, mods = { cmd = false, alt = false, shift = false, ctrl = false } }
	return rec, jump(link, rec.cx)
end

local function findCall(rec, kind)
	for _, c in rec.calls do
		if c.kind == kind then
			return c
		end
	end
	return nil
end

local function indexOf(rec, kind)
	for i, c in rec.calls do
		if c.kind == kind then
			return i
		end
	end
	return nil
end

-- Every recorded call kind must be allowed; returns the kinds for order checks.
local function kindsOf(rec)
	local out = {}
	for i, c in rec.calls do
		assert(ALLOWED[c.kind], "disallowed window cx call: " .. c.kind)
		out[i] = c.kind
	end
	return out
end

local function infoLog(text)
	for _, l in fake.logs do
		if string.sub(l, 1, 5) == "info " and string.find(l, text, 1, true) ~= nil then
			return l
		end
	end
	return nil
end

-- Fixtures ---------------------------------------------------------------------

-- Two hosts: the box (id 1, holds the board pane 3 and pane 7) and the laptop (id 2,
-- current), so rule 1 must focus through a host switch.
local twoHosts = {
	{ id = 1, name = "box", state = "connected", current = false, panes = { 3, 7 } },
	{ id = 2, name = "laptop", state = "connected", current = true, panes = { 1 } },
}
local localHost = { { id = 1, name = "box", state = "connected", current = true, panes = { 3, 7 } } }
local urlLocal = model.jumpUrl({ pane = "7", host = "local", mux = "tern", name = "atlas" })

-- U29: a host that lists the pane records hosts.switch then layout.focus.
local recA, resA = callJump(urlLocal, 3, {
	hosts = twoHosts,
	paneInfos = { [7] = { pane = 7, parked = false, tab = 2 } },
	sessions = { { id = 11, tabs = { 2 } } },
	currentSession = { id = 11 },
})
assert(type(resA) == "table" and resA.handled == true, "a jump URL returns handled = true")
kindsOf(recA)
local swA = findCall(recA, "hosts.switch")
assert(swA ~= nil and swA.args[1] == 1, "switches to the host listing the pane")
local focusA = findCall(recA, "layout.focus")
assert(focusA ~= nil and focusA.args[1] == 7, "focuses the jumped pane")
assert(indexOf(recA, "hosts.switch") < indexOf(recA, "layout.focus"), "switch is recorded before focus")
assert(findCall(recA, "hosts.terminal") == nil, "no terminal for a listed pane")
assert(findCall(recA, "layout.unpark") == nil, "no unpark for a tiled pane")
assert(findCall(recA, "sessions.switch") == nil, "no session switch within the current session")
assert(findCall(recA, "toast") == nil, "no toast for a listed pane")
print("PASS U29 focus: hosts.switch then layout.focus, no other mutation")

-- A pane in another session switches session first, without a host switch (host current).
local recB, resB = callJump(urlLocal, 3, {
	hosts = localHost,
	paneInfos = { [7] = { pane = 7, parked = false, tab = 2 } },
	sessions = { { id = 11, tabs = { 1 } }, { id = 12, tabs = { 2 } } },
	currentSession = { id = 11 },
})
assert(type(resB) == "table" and resB.handled == true, "handled")
kindsOf(recB)
assert(findCall(recB, "hosts.switch") == nil, "no host switch when the host is current")
local swB = findCall(recB, "sessions.switch")
assert(swB ~= nil and swB.args[1] == 12, "switches to the pane's session")
assert(indexOf(recB, "sessions.switch") < indexOf(recB, "layout.focus"), "session switch precedes focus")
print("PASS U29 focus: session switch before focus")

-- A parked pane unparks before focus; a parked pane has no tab, so no session switch.
local recC, resC = callJump(urlLocal, 3, {
	hosts = localHost,
	paneInfos = { [7] = { pane = 7, parked = true } },
	sessions = { { id = 11, tabs = { 1 } } },
	currentSession = { id = 11 },
})
assert(type(resC) == "table" and resC.handled == true, "handled")
kindsOf(recC)
assert(findCall(recC, "sessions.switch") == nil, "no session switch for a parked pane")
local unparkC = findCall(recC, "layout.unpark")
assert(unparkC ~= nil and unparkC.args[1] == 7, "unparks the parked pane")
assert(indexOf(recC, "layout.unpark") < indexOf(recC, "layout.focus"), "unpark precedes focus")
print("PASS U29 focus: parked pane unparks before focus")

-- U29: an unlisted remote host records hosts.terminal with the model's quoted command
-- as one argument and an info log line naming the plan.
local recD, resD = callJump(model.jumpUrl({ host = "box.lan", mux = "screen", name = "atlas" }), 3, { hosts = localHost })
assert(type(resD) == "table" and resD.handled == true, "handled")
kindsOf(recD)
local termD = findCall(recD, "hosts.terminal")
assert(termD ~= nil, "terminal recorded for an unlisted remote host")
assert(termD.args[1] == 1, "terminal opens on the board's host")
assert(type(termD.args[2]) == "table" and termD.args[2].command == "ssh -t -- 'box.lan'", "the model's command, one argument")
assert(#termD.args == 2, "command passed as one opts table, not split")
assert(findCall(recD, "layout.focus") == nil and findCall(recD, "hosts.switch") == nil and findCall(recD, "toast") == nil, "terminal plan takes no focus, switch or toast")
assert(infoLog("jump terminal: ssh -t -- 'box.lan'") ~= nil, "info log names the terminal plan and its command")
print("PASS U29 terminal: quoted command as one argument, info log names the plan")

-- A tmux target attaches through the board's host with the target quoted.
local recT, resT = callJump(model.jumpUrl({ pane = "main:1.0", host = "local", mux = "tmux", name = "beta" }), 3, { hosts = localHost })
assert(type(resT) == "table" and resT.handled == true, "handled")
kindsOf(recT)
local termT = findCall(recT, "hosts.terminal")
assert(termT ~= nil and termT.args[2].command == "tmux attach -t 'main:1.0'", "tmux attach command quoted")
assert(infoLog("jump terminal: tmux attach -t 'main:1.0'") ~= nil, "info log names the terminal plan")
print("PASS U29 terminal: tmux target attaches with the quoted command")

-- U29: a missing local pane records toast with Pane closed and an info log.
local recE, resE = callJump(model.jumpUrl({ pane = "42", host = "local", mux = "screen", name = "atlas" }), 3, { hosts = localHost })
assert(type(resE) == "table" and resE.handled == true, "handled")
kindsOf(recE)
local toastE = findCall(recE, "toast")
assert(toastE ~= nil and toastE.args[1] == "info" and toastE.args[2] == "Pane closed (atlas)", "toast with Pane closed")
assert(findCall(recE, "layout.focus") == nil and findCall(recE, "hosts.terminal") == nil and findCall(recE, "hosts.switch") == nil, "toast plan takes no pane action")
assert(infoLog("jump toast: Pane closed (atlas)") ~= nil, "info log names the toast plan and its text")
print("PASS U29 toast: Pane closed with an info log")

-- A non-jump URL returns nil and records nothing.
local recF, resF = callJump("https://example.com/agent", 3, { hosts = localHost })
assert(resF == nil, "a non-jump URL returns nil for the built-in")
assert(#recF.calls == 0, "a non-jump URL records no window cx call: " .. #recF.calls)
print("PASS U28 non-jump URL returns nil, no cx call")

-- U31: a relaying Board block's x/ request is taken by the route and, with no board feed
-- connected yet, answered at once on that block with a refusal its callback can parse.
local xRequest = fake.tern.base64.encode('{"rid":"q1","tool":"board","args":["update","12","--status","done"]}', { url = true })
local recX, resX = callJump("tern-wayne-bot://x/5/" .. xRequest, 3, { hosts = localHost })
assert(type(resX) == "table" and resX.handled == true, "an x/ link is handled")
fake.timers[#fake.timers].fn(recX.cx)
local answerX = findCall(recX, "session.event")
assert(answerX ~= nil and answerX.args[1] == 5 and answerX.args[2].act == "relay-result", "the asking block gets a relay-result")
local answered = fake.tern.json.decode(answerX.args[2].value)
assert(answered.rid == "q1" and answered.result.status == -1 and string.find(answered.result.stderr, "not connected", 1, true) ~= nil,
	"refused while no board feed is connected")
print("PASS U31 relay: x/ request answered on the asking block")

-- U28: no tern.process, filesystem or network call anywhere above.
assert(#fake.runs == 0 and #fake.spawns == 0, "the route runs no process")
assert(#fake.fsCalls == 0, "the route makes no filesystem call")
print("PASS U28 route records no process or filesystem call")

-- Empty default host: status segment prompts to set host, and toggling opens the
-- Board: Set board host prompt until tern.kv has a non-empty host.
do
	assert(#fake.statusFns == 1, "one status formatter registered")
	local segEmpty = fake.statusFns[1](nil)
	assert(type(segEmpty) == "table" and #segEmpty == 1, "one status segment")
	assert(segEmpty[1].text == "Board: set host", "empty host status text: " .. tostring(segEmpty[1].text))
	assert(segEmpty[1].tone == "muted" and segEmpty[1].command == "plugin.tern-wayne-bot.toggle", "empty host segment opens toggle")

	local toggleCmd = fake.commands[1]
	assert(toggleCmd.id == "toggle", "toggle command")
	local recEmpty = fake.windowCx({
		focused = 1,
		paneInfos = { [1] = { pane = 1, parked = false, tab = 1, block = nil } },
		sessions = { { id = 11, tabs = { 1 } } },
		currentSession = { id = 11 },
		newBlockPane = 9,
	})
	toggleCmd.run(recEmpty.cx)
	assert(#fake.prompts == 1, "toggling with empty host opens host prompt")
	assert(fake.prompts[1].opts.value == "", "prompt initial value is empty")
	assert(string.find(fake.prompts[1].opts.placeholder, "e.g. my-box", 1, true) ~= nil, "prompt placeholder uses my-box")
	assert(findCall(recEmpty, "new_block") == nil, "toggling with empty host does not open Board block yet")

	-- Blank submission is ignored and keeps the empty-host state.
	fake.prompts[1].nextFn("   ", nil, recEmpty.cx)
	assert(fake.kv.host == nil, "blank host submission is not saved")
	assert(fake.statusFns[1](nil)[1].text == "Board: set host", "segment stays Board: set host after blank input")

	-- Valid host submission saves to tern.kv, refreshes status segment, and lets toggle open Board.
	local refreshesBefore = fake.refreshCount
	fake.prompts[1].nextFn("  box-a  ", nil, recEmpty.cx)
	assert(fake.kv.host == "box-a", "host saved to tern.kv")
	assert(fake.refreshCount == refreshesBefore + 1, "chrome refreshed after setting host")
	assert(fake.statusFns[1](nil)[1].text == "Board", "segment leaves set-host copy once configured")

	local recSet = fake.windowCx({
		focused = 1,
		hosts = localHost,
		paneInfos = { [1] = { pane = 1, parked = false, tab = 1, block = nil } },
		sessions = { { id = 11, tabs = { 1 } } },
		currentSession = { id = 11 },
		newBlockPane = 9,
	})
	toggleCmd.run(recSet.cx)
	assert(#fake.prompts == 1, "toggle with configured host does not prompt again")
	local nb = findCall(recSet, "new_block")
	assert(nb ~= nil and nb.args[1] == "tern-wayne-bot.board", "toggle opens Board block once host is set")

	-- Clearing host in tern.kv and ticking restores the empty-host status segment.
	fake.kv.host = nil
	fake.timers[1].fn(recEmpty.cx)
	assert(fake.statusFns[1](nil)[1].text == "Board: set host", "tick after clearing host restores Board: set host")
	print("PASS empty default host: status segment and toggle prompt")
end
