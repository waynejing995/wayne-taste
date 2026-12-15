-- U27: list badge, drawer wake row, inline editor, busy lock.

local fake = fake_tern
fake.env.WAYNE_TWB_NODE = "/fake/node"
fake.env.PATH = "/usr/bin"
fake.env.HOME = "/faketest"
fake.env.WAYNE_BOARD_BIN = "/fake/board"
fake.env.WAYNE_BOT_BIN = "/fake/bot"
fake.versions["/fake/node"] = "v22.22.1"
fake.versions["node"] = "v18.19.1"
fake.fsExists["/fake/board"] = true
fake.fsExists["/fake/bot"] = true
fake.fsExists["/faketest/.wayne/bots"] = true
require("host")

local function json(v): string
	if v == nil then
		return "null"
	end
	local t = type(v)
	if t == "boolean" then
		return if v then "true" else "false"
	elseif t == "number" then
		return tostring(v)
	elseif t == "string" then
		return '"' .. (string.gsub(v, '["\\]', "\\%0")) .. '"'
	elseif #v > 0 or next(v) == nil then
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

local function snapshot(opts)
	return json({
		v = 2,
		at = "2026-12-09T10:00:05.000Z",
		board = {
			path = "/fake/b/wayne-bot.sqlite",
			state = "ok",
			schema = 1,
			caps = { kind = true, dismissed = true, needsYou = true, agentName = true, prRef = true, prLive = false, wake = if opts.wake == nil then true else opts.wake },
		},
		counts = { open = 1, working = 0, waiting = 0, done = 0, dismissed = 0, pendingWakes = 0, kinds = { work = 1 } },
		cards = opts.cards,
		monitors = { agents = {}, prs = {}, crons = {} },
		bots = {},
		warnings = {},
	})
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
	return if #found > 0 then found[1] else nil
end

local function roleNode(root, role)
	return findNode(root, function(n)
		return type(n) == "table" and n.p ~= nil and n.p.role == role
	end)
end

local function findButton(root, label)
	return findNode(root, function(n)
		return type(n) == "table" and n.k == "button" and n.p ~= nil and n.p.t == label
	end)
end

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

fake.env.WAYNE_TWB_NODE = "/fake/node"
reload("host")
local u27Reader = fake.spawns[#fake.spawns]
local u27Rec = fake.cx()
local u27 = fake.blocks.board.init(u27Rec.cx, {}, nil)

local function u27Wake(at, cron, note)
	return { at = at, cron = cron, note = note, offsetMin = 0 }
end

local function u27Sig(wake)
	if wake == nil then
		return ""
	end
	return (wake.at or "") .. "|" .. (wake.cron or "") .. "|" .. (wake.note or "")
end

local function u27Snap(cards, wakeCap)
	return snapshot({ wake = if wakeCap == nil then true else wakeCap, cards = cards })
end

local function u27Open()
	return { id = 42, title = "Deploy window", kind = "work", status = "open", owner = "atlas", watchers = {}, links = {}, summary = "", createdBy = "atlas", createdAt = "2026-12-09T08:00:00.000Z", updatedAt = "2026-12-09T09:00:00.000Z", commentCount = 0, pending = {}, timeline = {}, wake = nil }
end

local function u27ListItem(root, id)
	return findNode(root, function(n)
		return type(n) == "table" and n.k == "item" and n.p ~= nil and n.p.key == tostring(id)
	end)
end

local function u27Inputs(root)
	return findAll(root, function(n)
		return type(n) == "table" and n.k == "input" and n.p ~= nil and n.p.key ~= "draft"
	end)
end

fake.runResults.update = { status = 0, stdout = "updated #42\nwake 2026-12-16 21:30\n", stderr = "", timed_out = false }
u27Reader.opts.stdout(u27Snap({ u27Open() }))
assert(fake.blocks.board.key(u27, { name = "enter" }, u27Rec.cx) == true, "U27 open the drawer")
local u27View = fake.blocks.board.view(u27, u27Rec.cx)
local wakeRow = roleNode(u27View.layer, "twb.wake")
assert(wakeRow ~= nil, "U27 unarmed drawer has a wake row")
assert(findButton(wakeRow, "+30m") ~= nil and findButton(wakeRow, "+2h") ~= nil and findButton(wakeRow, "+1d") ~= nil, "U27 presets")
assert(findButton(wakeRow, "09:00") ~= nil and findButton(wakeRow, "…") ~= nil, "U27 09:00 and editor button")
assert(deepHas(wakeRow, "⏰"), "U27 unarmed row leads with the clock")
local runsBeforePreset = #fake.runs
local def = fake.blocks.board
assert(def.event ~= nil, "U27 board event exists")
-- Press +2h through Tern's split click action shape.
local plus2 = findButton(wakeRow, "+2h")
def.event(u27, { ev = "action", id = "layer.drawer.wake", act = "wake", value = "+2h" }, u27Rec.cx)
assert(#fake.runs == runsBeforePreset + 1, "U27 +2h records one run")
local presetRun = fake.runs[#fake.runs]
assert(presetRun.argv[1] == "/fake/board" and presetRun.argv[2] == "update" and presetRun.argv[3] == "--wake-at" and presetRun.argv[4] == "+2h", "U27 +2h argv: " .. table.concat(presetRun.argv, " "))
assert(presetRun.argv[#presetRun.argv] == "42", "U27 +2h targets the card")
assert(u27.pending ~= nil and u27.pending.act == "+2h" and u27.pending.wake == "", "U27 pending records the pressed preset and the unarmed signature")
u27View = def.view(u27, u27Rec.cx)
wakeRow = roleNode(u27View.layer, "twb.wake")
plus2 = findButton(wakeRow, "+2h")
assert(plus2 ~= nil and plus2.p.busy == true, "U27 the pressed preset is busy")
assert(findButton(wakeRow, "+30m").p.disabled ~= nil and findButton(wakeRow, "+1d").p.disabled ~= nil and findButton(wakeRow, "09:00").p.disabled ~= nil and findButton(wakeRow, "…").p.disabled ~= nil, "U27 every other wake control is disabled while busy")
assert(findButton(u27View.layer, "Open").p.disabled == "Busy", "U27 status buttons disabled while a wake is in flight")
-- A snapshot with the old signature keeps the lock.
u27Reader.opts.stdout(u27Snap({ u27Open() }))
assert(u27.pending ~= nil, "U27 a snapshot with the old signature keeps the lock")
-- A snapshot with a different signature releases it.
local armed = u27Open()
armed.wake = u27Wake("2026-12-16T21:30:00.000Z", nil, "check prod")
u27Reader.opts.stdout(u27Snap({ armed }))
assert(u27.pending == nil, "U27 a different wake signature releases the lock")
u27View = def.view(u27, u27Rec.cx)
local item = u27ListItem(u27View, 42)
assert(item ~= nil and string.find(item.p.detail, "@atlas · ⏰ ", 1, true) == 1, "U27 list detail shows the badge after the owner: " .. tostring(item and item.p.detail))
wakeRow = roleNode(u27View.layer, "twb.wake")
assert(deepHas(wakeRow, "⏰ "), "U27 armed row shows the badge")
assert(roleNode(u27View.layer, "twb.wakenote") ~= nil and deepHas(roleNode(u27View.layer, "twb.wakenote"), "check prod"), "U27 note line")
assert(findButton(wakeRow, "Edit") ~= nil and findButton(wakeRow, "✕") ~= nil, "U27 Edit and clear")
assert(findButton(wakeRow, "✕").p.title == "Clear wake", "U27 clear title")
local wakeLine = wakeRow.c[1]
assert(#wakeLine.c == 2 and deepHas(wakeLine.c[1], "⏰ ") and findButton(wakeLine.c[1], "Edit") ~= nil, "U27 Edit sits beside the badge in the first child")
assert(wakeLine.c[2].k == "button" and wakeLine.c[2].p.t == "✕", "U27 ✕ is the flush-right last child")

-- ✕ runs --wake-clear.
local runsBeforeClear = #fake.runs
local clearBtn = findButton(wakeRow, "✕")
def.event(u27, { ev = "action", act = clearBtn.p.actions.click }, u27Rec.cx)
assert(#fake.runs == runsBeforeClear + 1, "U27 clear records one run")
local clearRun = fake.runs[#fake.runs]
assert(clearRun.argv[3] == "--wake-clear" and clearRun.argv[#clearRun.argv] == "42", "U27 clear argv: " .. table.concat(clearRun.argv, " "))
assert(u27.pending ~= nil and u27.pending.act == "clear" and u27.pending.wake == u27Sig(armed.wake), "U27 clear pending keeps the armed signature")
u27Reader.opts.stdout(u27Snap({ u27Open() }))
assert(u27.pending == nil, "U27 clear releases when the signature changes")

-- 09:00 also uses Tern's split click action shape.
runsBeforePreset = #fake.runs
def.event(u27, { ev = "action", id = "layer.drawer.wake", act = "wake", value = "09:00" }, u27Rec.cx)
assert(#fake.runs == runsBeforePreset + 1, "U27 09:00 records one run")
presetRun = fake.runs[#fake.runs]
assert(presetRun.argv[1] == "/fake/board" and presetRun.argv[2] == "update" and presetRun.argv[3] == "--wake-at" and presetRun.argv[4] == "09:00", "U27 09:00 argv: " .. table.concat(presetRun.argv, " "))
assert(presetRun.argv[#presetRun.argv] == "42", "U27 09:00 targets the card")
assert(u27.pending ~= nil and u27.pending.act == "09:00" and u27.pending.wake == "", "U27 09:00 pending records the pressed preset")
u27Reader.opts.stdout(u27Snap({ armed }))
assert(u27.pending == nil, "U27 09:00 releases when the wake signature changes")

-- A focused wake input owns the keyboard, even when the composer was active.
def.event(u27, { ev = "focus", id = "layer.drawer.composer.draft" }, u27Rec.cx)
assert(u27.composer == true, "U27 focusing the draft activates the composer")
local wakeRunsBeforeFocus = #fake.runs
def.event(u27, { ev = "action", act = "wake-edit" }, u27Rec.cx)
assert(u27.composer == false, "U27 opening the wake editor deactivates the composer")
def.event(u27, { ev = "change", id = "layer.drawer.wake.when", value = "+2h" }, u27Rec.cx)
fake.runResults.update = { status = 1, stdout = "", stderr = "Error: focus check", timed_out = false }
assert(def.key(u27, { name = "enter" }, u27Rec.cx) == true, "U27 Enter saves the focused wake editor")
assert(#fake.runs == wakeRunsBeforeFocus + 1, "U27 focused wake Enter records only one mutation")
local wakeFocusRun = fake.runs[#fake.runs]
assert(wakeFocusRun.argv[1] == "/fake/board" and wakeFocusRun.argv[2] == "update" and wakeFocusRun.argv[3] == "--wake-at" and wakeFocusRun.argv[4] == "+2h" and wakeFocusRun.argv[#wakeFocusRun.argv] == "42", "U27 focused wake Enter runs board update --wake-at +2h ... 42: " .. table.concat(wakeFocusRun.argv, " "))
def.event(u27, { ev = "focus", id = "layer.drawer.composer.draft" }, u27Rec.cx)
assert(u27.composer == true, "U27 focusing the draft takes keyboard ownership back")
def.event(u27, { ev = "focus", id = "layer.drawer.wake.when" }, u27Rec.cx)
assert(u27.composer == false, "U27 focusing the wake input deactivates the composer again")
def.event(u27, { ev = "action", act = "wake-cancel" }, u27Rec.cx)
assert(u27.wakeEdit == nil, "U27 focus handoff test leaves the editor closed")
fake.runResults.update = { status = 0, stdout = "updated #42\nwake 2026-12-16 21:30\n", stderr = "", timed_out = false }

-- w / … / Edit open the editor with a prefill; Tab moves focus; Esc closes only the editor.
armed.wake = u27Wake("2026-12-16T21:30:00.000Z", "0 9 * * 1-5", "nightly CI")
u27Reader.opts.stdout(u27Snap({ armed }))
u27.notice = nil
assert(def.key(u27, { name = "w" }, u27Rec.cx) == true, "U27 w opens the editor")
assert(u27.wakeEdit ~= nil and u27.wakeEdit.focus == "when" and u27.wakeEdit.when.text == "0 9 * * 1-5", "U27 cron prefill: " .. tostring(u27.wakeEdit and u27.wakeEdit.when.text))
assert(u27.wakeEdit.note.text == "nightly CI", "U27 note prefill")
u27View = def.view(u27, u27Rec.cx)
assert(deepHas(u27View.dock, "Tab next · Enter save · Esc cancel"), "U27 wakeEdit legend")
local inputs = u27Inputs(u27View.layer)
assert(#inputs == 2 and inputs[1].p.placeholder == "+2h, 21:30, or 0 9 * * 1-5" and inputs[2].p.placeholder == "What to check", "U27 editor placeholders")
assert(def.key(u27, { name = "tab" }, u27Rec.cx) == true and u27.wakeEdit.focus == "note", "U27 Tab moves to the note")
assert(def.key(u27, { name = "tab", shift = true }, u27Rec.cx) == true and u27.wakeEdit.focus == "when", "U27 shift-Tab moves back")
assert(def.key(u27, { name = "escape" }, u27Rec.cx) == true, "U27 Esc closes the editor")
assert(u27.wakeEdit == nil and u27.drawer == true, "U27 Esc closes the editor only")

-- Save failure keeps the text and shows the error line, with no dock notice.
def.event(u27, { ev = "action", act = "wake-edit" }, u27Rec.cx)
assert(u27.wakeEdit ~= nil, "U27 Edit reopens the editor")
fake.runResults.update = { status = 1, stdout = "", stderr = "Error: can't read 'bogus'", timed_out = false }
assert(def.key(u27, { name = "paste", text = "bogus" }, u27Rec.cx) == true, "U27 type a refusal")
local noticeBefore = u27.notice
assert(def.key(u27, { name = "enter" }, u27Rec.cx) == true, "U27 Enter saves")
assert(u27.wakeEdit ~= nil and u27.wakeEdit.error == "can't read 'bogus'", "U27 refusal stays on the error line: " .. tostring(u27.wakeEdit and u27.wakeEdit.error))
assert(u27.wakeEdit.when.text == "0 9 * * 1-5bogus", "U27 Save failure keeps the text")
assert(u27.notice == noticeBefore, "U27 Save failure posts no dock notice")
assert(u27.pending == nil, "U27 a failed save releases at once")

-- Esc waits for a pending Save so its refusal can stay in the editor.
fake.deferRuns = true
local pendingSaveRuns = #fake.runs
assert(def.key(u27, { name = "enter" }, u27Rec.cx) == true, "U27 pending Save handles Enter")
assert(#fake.runs == pendingSaveRuns + 1 and u27.pending ~= nil and u27.pending.act == "save", "U27 Save is pending before Esc")
local pendingSave = fake.runs[#fake.runs]
assert(def.key(u27, { name = "escape" }, u27Rec.cx) == true, "U27 Esc is consumed during Save")
assert(u27.wakeEdit ~= nil, "U27 Esc during Save keeps the editor open")
pendingSave.cb({ status = 1, stdout = "", stderr = "Error: save refused", timed_out = false })
assert(u27.wakeEdit ~= nil and u27.wakeEdit.error == "save refused", "U27 pending Save refusal stays in the editor: " .. tostring(u27.wakeEdit and u27.wakeEdit.error))
fake.deferRuns = false

-- Save success closes the editor and posts the wake notice.
fake.runResults.update = { status = 0, stdout = "updated #42\nwake 2026-12-16 21:30\n", stderr = "", timed_out = false }
u27.wakeEdit.when.text = "21:30"
u27.wakeEdit.note.text = "check prod"
assert(def.key(u27, { name = "enter" }, u27Rec.cx) == true, "U27 Enter saves the good text")
presetRun = fake.runs[#fake.runs]
assert(presetRun.argv[3] == "--wake-at" and presetRun.argv[4] == "21:30", "U27 save uses --wake-at")
assert(presetRun.argv[5] == "--wake-note" and presetRun.argv[6] == "check prod", "U27 save carries the note")
assert(u27.wakeEdit == nil, "U27 Save success closes the editor")
assert(u27.notice ~= nil and u27.notice.text == "#42 wake set for 2026-12-16 21:30", "U27 wake notice: " .. tostring(u27.notice and u27.notice.text))
fake.runResults.update = nil

-- needs_you cards keep wake capability; w opens the editor and the presets stay visible.
armed = u27Open()
armed.status = "needs_you"
u27Reader.opts.stdout(u27Snap({ armed }))
u27View = def.view(u27, u27Rec.cx)
wakeRow = roleNode(u27View.layer, "twb.wake")
assert(wakeRow ~= nil, "U27 needs_you drawer has a wake row")
assert(findButton(wakeRow, "+30m") ~= nil and findButton(wakeRow, "+2h") ~= nil and findButton(wakeRow, "+1d") ~= nil and findButton(wakeRow, "09:00") ~= nil, "U27 needs_you wake presets")
assert(def.key(u27, { name = "w" }, u27Rec.cx) == true, "U27 w on a needs_you card opens the editor")
assert(u27.wakeEdit ~= nil, "U27 needs_you w opens the wake editor")
assert(def.key(u27, { name = "escape" }, u27Rec.cx) == true and u27.wakeEdit == nil, "U27 needs_you editor closes")

-- w on a done card, or without caps.wake, is not handled; closed cards have no wake row.
armed = u27Open()
armed.status = "done"
u27Reader.opts.stdout(u27Snap({ armed }))
assert(def.key(u27, { name = "w" }, u27Rec.cx) == false, "U27 w on a done card is not handled")
u27View = def.view(u27, u27Rec.cx)
assert(roleNode(u27View.layer, "twb.wake") == nil, "U27 no wake row on a done card")
armed = u27Open()
u27Reader.opts.stdout(u27Snap({ armed }, false))
assert(def.key(u27, { name = "w" }, u27Rec.cx) == false, "U27 w without caps.wake is not handled")
u27View = def.view(u27, u27Rec.cx)
assert(roleNode(u27View.layer, "twb.wake") == nil, "U27 no wake row without caps.wake")
assert(u27ListItem(u27View, 42).p.detail == "@atlas", "U27 no badge when unarmed: " .. tostring(u27ListItem(u27View, 42).p.detail))

-- T3: Esc closes the editor first, then the drawer.
u27Reader.opts.stdout(u27Snap({ u27Open() }))
if not u27.drawer then
	assert(def.key(u27, { name = "enter" }, u27Rec.cx) == true, "T3 open drawer")
end
def.event(u27, { ev = "action", act = "wake-edit" }, u27Rec.cx)
assert(def.key(u27, { name = "escape" }, u27Rec.cx) == true, "T3 first Esc handled")
assert(u27.wakeEdit == nil and u27.drawer == true, "T3 first Esc closes only editor")
assert(def.key(u27, { name = "escape" }, u27Rec.cx) == true, "T3 second Esc handled")
assert(u27.wakeEdit == nil and u27.drawer == false, "T3 second Esc closes drawer")
print("PASS T3 Esc closes editor then drawer")

-- T2: snapshots that make the card no longer wake-capable clear the live editor.
for _, closedStatus in { "done", "dismissed" } do
	local openCard = u27Open()
	u27Reader.opts.stdout(u27Snap({ openCard }))
	if not u27.drawer then
		assert(def.key(u27, { name = "enter" }, u27Rec.cx) == true, "T2 open drawer for " .. closedStatus)
	end
	def.event(u27, { ev = "action", act = "wake-edit" }, u27Rec.cx)
	openCard.status = closedStatus
	u27Reader.opts.stdout(u27Snap({ openCard }))
	assert(u27.wakeEdit == nil, "T2 " .. closedStatus .. " snapshot clears wake editor")
	u27View = def.view(u27, u27Rec.cx)
	assert(not deepHas(u27View.dock, "Tab next · Enter save · Esc cancel"), "T2 " .. closedStatus .. " snapshot restores non-editor legend")
	local t2Runs = #fake.runs
	def.key(u27, { name = "enter" }, u27Rec.cx)
	assert(#fake.runs == t2Runs, "T2 " .. closedStatus .. " Enter does not run board update")
end

-- T1: closing the drawer also closes the wake editor and returns keys to the list.
u27Reader.opts.stdout(u27Snap({ u27Open() }))
if not u27.drawer then
	assert(def.key(u27, { name = "enter" }, u27Rec.cx) == true, "T1 open drawer")
end
def.event(u27, { ev = "action", act = "wake-edit" }, u27Rec.cx)
def.event(u27, { ev = "change", id = "layer.drawer.wake.when", value = "+2h" }, u27Rec.cx)
def.event(u27, { ev = "action", act = "close" }, u27Rec.cx)
assert(u27.wakeEdit == nil, "T1 close action clears wake editor")
u27View = def.view(u27, u27Rec.cx)
assert(not deepHas(u27View.dock, "Tab next · Enter save · Esc cancel"), "T1 close action restores list legend")
local t1Runs = #fake.runs
assert(def.key(u27, { name = "enter" }, u27Rec.cx) == true, "T1 list handles Enter")
assert(#fake.runs == t1Runs, "T1 list Enter does not run board update")

fake.fire("unload")
print("PASS U27 list badge, drawer wake row, editor and busy lock")
