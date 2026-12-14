--!strict
-- tern-wayne-bot, window half. Registers the Toggle Board command (`plugin.tern-wayne-bot.toggle`)
-- used by the command palette and the host widget, and the jump route that turns a
-- `tern-wayne-bot://jump` link into one focus, terminal or toast action.

local model = require("./lib/model")

local KIND = tern.plugin.id .. ".board"
local back: number? = nil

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

	back = focusedId
	local focusedTab = if focusedId ~= nil then cx.session:tab_of(focusedId) else nil
	local existing = findBoardPaneInCurrentSession(cx, focusedTab)
	if existing ~= nil then
		cx.layout:focus(existing)
		return
	end

	local created = cx:new_block(KIND, {}, "beside", { dir = "right" })
	if created == nil then
		back = nil
	end
end

tern.on("pane_closed", function(ev, _cx: WindowCx)
	if ev.pane == back then
		back = nil
	end
end)

tern.command({
	id = "toggle",
	title = "Toggle Board",
	icon = "kanban",
	run = toggle,
})

-- The jump route: the model decides the one action for a `tern-wayne-bot://jump`
-- link, the window executes it and claims the URL; another scheme returns nil so the
-- built-in runs. A terminal or toast plan is logged at info with its reason. A plan
-- that raises is dropped by Tern, which toasts on its own, so errors are not caught
-- here and no second toast is added.
tern.route.link(function(link: LinkRequest, cx: WindowCx): RouteDecision?
	local params = model.parseJumpUrl(link.url)
	if params == nil then
		return nil
	end
	local action = model.jumpPlan(params, cx.hosts:list(), link.pane)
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
		local termOpts = { command = action.command }
		cx.hosts:terminal(action.host, termOpts)
	else
		tern.log.info(`jump toast: {action.text}`)
		cx:toast("info", action.text)
	end
	local decision: RouteDecision = { handled = true }
	return decision
end)
