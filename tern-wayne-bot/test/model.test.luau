-- Unit tests for lib/model.luau: widget copy and hover-card bounds (U19), argv shapes
-- (U10), the result parser on captured CLI output (U11), notices (U18), backoff (U15),
-- bin resolution (U16), legend and paging (U20), wake labels and argv (U26), node picking
-- (U19), dismiss labels and mention marks (U15, U18), jump plans (U16), plus filters,
-- counts and ages (U14).
local model = require("model")

local CAPS_ALL = { kind = true, dismissed = true, needsYou = true, agentName = true, prRef = true, prLive = true }

local function makeSnap(over)
	local s = {
		v = 2,
		at = "",
		board = { path = "/bots/wayne-bot.sqlite", state = "ok", error = nil, schema = 4, caps = CAPS_ALL },
		counts = { open = 0, working = 0, waiting = 0, needs_you = 0, done = 0, dismissed = 0, pendingWakes = 0, kinds = {
			work = 0, decision = 0, alert = 0, review = 0, routine = 0,
		} },
		cards = {},
		monitors = { agents = {}, prs = {}, crons = {} },
		bots = {},
		warnings = {},
	}
	for k, v in pairs(over or {}) do
		s[k] = v
	end
	return s
end

local function makeCard(over)
	local c = {
		id = 1,
		title = "card",
		kind = "work",
		status = "open",
		owner = nil,
		watchers = {},
		links = {},
		summary = "",
		createdBy = "human",
		createdAt = "",
		updatedAt = "",
		commentCount = 0,
		pending = {},
		agent = nil,
		pr = nil,
		timeline = {},
	}
	for k, v in pairs(over or {}) do
		c[k] = v
	end
	return c
end

local function makeBots(n, online)
	local out = {}
	for i = 1, n do
		out[i] = {
			slug = "bot" .. i,
			name = "Bot " .. i,
			role = nil,
			enabled = true,
			presence = if i <= online then "online" else "offline",
			peer = nil,
		}
	end
	return out
end

local fourBots = makeBots(4, 2)

local function agentWith(phase, name)
	return {
		bot = "atlas", name = name, host = "local", mux = "tmux", pane = "%3", phase = phase,
		phaseAt = nil, since = nil, goal = "", result = nil, inferred = false,
	}
end

-- U19 — the pill: text, tone and command for every situation.
local before = model.widget(nil, "starting", nil)
assert(before.text == "Board", "before first snapshot: " .. before.text)
assert(before.tone == "muted", "before first snapshot is muted")
assert(before.command == "plugin.tern-wayne-bot.toggle", "widget command")

local missing = model.widget(makeSnap({
	board = { path = "/bots/wayne-bot.sqlite", state = "missing", error = nil, schema = nil, caps = CAPS_ALL },
	bots = fourBots,
}), "live", nil)
assert(missing.text == "No board · 2/4 bots", "missing board: " .. missing.text)
assert(missing.tone == "muted", "missing board is muted")
assert(missing.command == "plugin.tern-wayne-bot.toggle", "missing board command")

local activeSnap = makeSnap({
	counts = { open = 2, working = 2, waiting = 0, needs_you = 0, done = 4, dismissed = 0, pendingWakes = 0, kinds = {} },
	bots = fourBots,
})
local active = model.widget(activeSnap, "live", nil)
assert(active.text == "4 active · 2/4 bots", "active: " .. active.text)
assert(active.tone == nil, "active with none needs_you or unbound asking has no tone")

-- Waiting alone is muted; bound asking agent is not double-counted as asking.
local passiveWaitSnap = makeSnap({
	counts = { open = 2, working = 1, waiting = 1, needs_you = 0, done = 4, dismissed = 0, pendingWakes = 1, kinds = {} },
	cards = { makeCard({ id = 9, status = "working", agent = agentWith("asking", "atlas") }) },
	monitors = { agents = { agentWith("asking", "atlas") }, prs = {}, crons = {} },
	bots = fourBots,
})
local passiveWait = model.widget(passiveWaitSnap, "live", nil)
assert(passiveWait.text == "4 active · 2/4 bots", "passive waiting + bound asking: " .. passiveWait.text)
assert(passiveWait.tone == nil, "waiting alone does not warn")

-- needs_you + unbound asking agent warns; bound asking agent does not increment asking.
local needSnap = makeSnap({
	counts = { open = 2, working = 1, waiting = 1, needs_you = 2, done = 4, dismissed = 0, pendingWakes = 1, kinds = {} },
	cards = {
		makeCard({ id = 9, status = "needs_you", agent = agentWith("asking", "atlas") }),
		makeCard({ id = 10, status = "done", agent = agentWith("asking", "done-agent") }),
	},
	monitors = {
		agents = {
			agentWith("asking", "atlas"),
			agentWith("asking", "unbound-agent"),
			agentWith("working", "worker-agent"),
		},
		prs = {},
		crons = {},
	},
	bots = fourBots,
})
local needView = model.widget(needSnap, "live", nil)
assert(needView.text == "6 active · 2 need you · 1 asking · 2/4 bots", "needs_you and unbound asking: " .. needView.text)
assert(needView.tone == "warn", "needs_you or unbound asking is warn")

local needOnlySnap = makeSnap({
	counts = { open = 1, working = 1, waiting = 1, needs_you = 1, done = 0, dismissed = 0, pendingWakes = 0, kinds = {} },
	bots = fourBots,
})
local needOnly = model.widget(needOnlySnap, "live", nil)
assert(needOnly.text == "4 active · 1 need you · 2/4 bots", "needs_you only: " .. needOnly.text)
assert(needOnly.tone == "warn", "needs_you is warn")

local zero = model.widget(makeSnap({
	counts = { open = 0, working = 0, waiting = 0, needs_you = 0, done = 4, dismissed = 0, pendingWakes = 0, kinds = {} },
	bots = fourBots,
}), "live", nil)
assert(zero.text == "0 active · 2/4 bots", "zero active: " .. zero.text)
assert(zero.tone == nil, "zero active has no tone")

local alertSnap = makeSnap({
	counts = { open = 1, working = 0, waiting = 0, needs_you = 0, done = 0, dismissed = 0, pendingWakes = 0, kinds = { alert = 1 } },
	cards = { makeCard({ id = 3, kind = "alert", status = "open" }) },
	bots = fourBots,
})
assert(model.widget(alertSnap, "live", nil).tone == "error", "an active alert card is error tone")

local stale = model.widget(activeSnap, "stale", "database is locked")
assert(stale.text == "Board offline · 2/4 bots", "stale reads as offline: " .. stale.text)
assert(stale.tone == "error", "stale is error tone")
assert(stale.title == "database is locked", "stale carries the error tooltip")
local staleAlert = model.widget(alertSnap, "stale", "database is locked")
assert(staleAlert.text == "Board offline · 2/4 bots", "a dead feed is not read as an alert card: " .. staleAlert.text)

local erring = model.widget(nil, "error", "Needs Node 22.13+")
assert(erring.text == "Board error", "error without cards: " .. erring.text)
assert(erring.tone == "error", "error is error tone")
assert(erring.title == "Needs Node 22.13+", "error carries the tooltip")
assert(erring.command == "plugin.tern-wayne-bot.toggle", "error keeps the command")
print("PASS U19 widget pill copy, tone and command")

-- U19 — hover-card bounds on 500 cards, 50 bots, 500-char titles.
local bigCards = {}
for i = 1, 500 do
	local status = if i % 5 == 0 then "needs_you" elseif i % 5 == 1 then "working" elseif i % 5 == 2 then "waiting" elseif i % 5 == 3 then "open" else "done"
	bigCards[i] = makeCard({
		id = i,
		title = string.rep("x", 500),
		status = status,
		owner = if i % 2 == 0 then "atlas" else nil,
	})
end
local big = makeSnap({
	counts = { open = 100, working = 100, waiting = 100, needs_you = 100, done = 100, dismissed = 0, pendingWakes = 3, kinds = {} },
	cards = bigCards,
	bots = makeBots(50, 20),
})
local rows = model.hoverCard(big, "live", nil)
assert(#rows <= 32, "at most 32 rows: " .. #rows)
assert(rows[1].label == nil, "summary row has no label")
assert(rows[1].text == "100 need you · 100 open · 100 working · 100 waiting · 100 done", "Cards row: " .. rows[1].text)
assert(rows[1].actions ~= nil and #rows[1].actions == 1, "Cards row has actions")
assert(rows[1].actions[1].id == "refresh" and rows[1].actions[1].label == "Refresh", "Cards row Refresh action")
assert(rows[2].label == "Wakes" and rows[2].text == "3 pending", "Wakes row: " .. tostring(rows[2].label))
local cardRows = 0
for i = 1, #rows do
	local r = rows[i]
	assert(utf8.len(r.text) ~= nil and utf8.len(r.text) <= 200, "row " .. i .. " text within 200 chars")
	if r.label ~= nil then
		assert(utf8.len(r.label) <= 200, "row " .. i .. " label within 200 chars")
		assert(utf8.len(r.label) <= 7, "row " .. i .. " label fits the label column: " .. r.label)
	end
	if string.match(r.text, "^#%d+ ") then
		cardRows += 1
		assert(r.label == nil, "card row has no label: " .. r.text)
	end
end
assert(cardRows == 8, "at most 8 card rows: " .. cardRows)
assert(string.sub(rows[3].text, 1, 15) == "#5 needs you ·", "first hover card row is needs_you: " .. rows[3].text)
assert(string.sub(rows[3].text, -3) == "…", "long title truncated with ellipsis")

local noBoard = model.hoverCard(makeSnap({
	board = { path = "/bots/wayne-bot.sqlite", state = "missing", error = nil, schema = nil, caps = CAPS_ALL },
}), "live", nil)
assert(noBoard[1].text == "No board yet", "missing board hover: " .. noBoard[1].text)
assert(noBoard[1].actions ~= nil and noBoard[1].actions[1].id == "refresh", "missing board keeps Refresh")

-- U19 — the hover card lists the asking agent, the failing CI and each snapshot warning.
local hoverSnap = makeSnap({
	counts = { open = 1, working = 0, waiting = 0, done = 0, dismissed = 0, pendingWakes = 0, kinds = {} },
	cards = {
		makeCard({ id = 5, title = "Ship", status = "open", agent = agentWith("asking", "atlas"),
			pr = { repo = "acme/widgets", number = 7, url = "", prState = "open", ciState = "failure",
				reviewVerdict = nil, headSha = nil, syncedAt = nil, watched = true, inferred = false } }),
	},
	warnings = { { scope = "bots", text = "missing name" } },
})
local hover = model.hoverCard(hoverSnap, "live", nil)
local function rowByTextPrefix(list, want)
	for i = 1, #list do
		if string.sub(list[i].text, 1, #want) == want then
			return list[i]
		end
	end
	return nil
end
local askingRow = rowByTextPrefix(hover, "asking · ")
assert(askingRow ~= nil, "asking agent row")
assert(askingRow.label == nil, "asking row has no label")
assert(askingRow.text == "asking · atlas · atlas", "asking agent row text: " .. askingRow.text)
local ciRow = rowByTextPrefix(hover, "CI ✕ ")
assert(ciRow ~= nil, "CI failing row")
assert(ciRow.label == nil, "CI failing row has no label")
assert(ciRow.text == "CI ✕ widgets#7 · Ship", "CI failing row text: " .. ciRow.text)
local warnRow = rowByTextPrefix(hover, "bots: ")
assert(warnRow ~= nil, "warning row")
assert(warnRow.label == nil, "warning row has no label")
assert(warnRow.text == "bots: missing name", "warning row text: " .. warnRow.text)
assert(warnRow.tone == "warn", "warning row keeps the warn tone")
print("PASS U19 hover card bounds, asking, CI and warning rows")

-- U10 — argv shapes; the body is one entry after `--`.
local argv = model.statusArgv("/faketest/wayne-skills/pi-config/extensions/wayne-bot/bin/board", 12, "waiting")
assert(#argv == 5, "statusArgv length")
assert(argv[1] == "/faketest/wayne-skills/pi-config/extensions/wayne-bot/bin/board", "statusArgv bin")
assert(argv[2] == "update" and argv[3] == "12" and argv[4] == "--status" and argv[5] == "waiting", "statusArgv entries")

local cargv = model.commentArgv("/b/board", 12, "--status done? @atlas see `x`")
assert(#cargv == 5, "commentArgv length")
assert(cargv[1] == "/b/board" and cargv[2] == "comment" and cargv[3] == "12", "commentArgv head")
assert(cargv[4] == "--", "commentArgv separator")
assert(cargv[5] == "--status done? @atlas see `x`", "commentArgv body is one entry")

local multiWord = model.commentArgv("/b/board", 7, "hello world")
assert(#multiWord == 5 and multiWord[5] == "hello world", "body stays one entry")
print("PASS U10 statusArgv and commentArgv shapes")

-- U11 — the parser on captured real CLI output.
local ok = model.parseResult(
	0,
	"comment #4 on #8\nignored @alferd (not a bot)\nwake atlas: queued (offline)\nwake devkit: delivered\n",
	"",
	false
)
assert(ok.ok == true, "exit 0 parses ok")
assert(ok.head == "comment #4 on #8", "head is the first stdout line: " .. ok.head)
assert(#ok.wakes == 2, "two wakes")
assert(ok.wakes[1].bot == "atlas" and ok.wakes[1].state == "queued (offline)", "wake 1")
assert(ok.wakes[2].bot == "devkit" and ok.wakes[2].state == "delivered", "wake 2")
assert(#ok.ignored == 1 and ok.ignored[1] == "alferd", "ignored mention")

local updated = model.parseResult(0, "updated #6\n", "", false)
assert(updated.ok == true and updated.head == "updated #6" and #updated.wakes == 0, "update success")

local noCard = model.parseResult(1, "", "Error: no card #99\n", false)
assert(noCard.ok == false and noCard.error == "no card #99", "Error: line without its prefix: " .. noCard.error)

local timedOut = model.parseResult(-1, "", "", true)
assert(timedOut.ok == false and timedOut.error == "Board command timed out after 10s", "timeout copy")

local exit2 = model.parseResult(2, "", "", false)
assert(exit2.ok == false and exit2.error == "Board command failed (exit 2)", "empty stderr fallback: " .. exit2.error)

local plainStderr = model.parseResult(1, "", "boom happened\nmore lines\n", false)
assert(plainStderr.ok == false and plainStderr.error == "boom happened", "stderr first line: " .. plainStderr.error)
print("PASS U11 parseResult on captured outputs")

-- U14 — the dock notice built from parsed results.
local wakeResult = model.parseResult(
	0,
	"updated #12\nwake atlas: delivered\nwake devkit: queued (offline)\n",
	"",
	false
)
local n1 = model.notice("status", 12, "waiting", wakeResult)
assert(n1.text == "#12 → waiting · woke atlas · devkit queued (offline)", "status notice: " .. n1.text)
assert(n1.tone == nil and n1.sticky == false, "success notice is not sticky and untinted")

local commentResult = model.parseResult(0, "comment #5 on #12\n", "", false)
local n2 = model.notice("comment", 12, nil, commentResult)
assert(n2.text == "Commented on #12", "comment notice: " .. n2.text)
assert(n2.sticky == false, "comment success not sticky")

local ignoredResult = model.parseResult(0, "comment #5 on #12\nignored @alferd (not a bot)\n", "", false)
local n3 = model.notice("comment", 12, nil, ignoredResult)
assert(n3.text == "Commented on #12 · Not a bot: @alferd", "ignored notice: " .. n3.text)
assert(n3.tone == "warn" and n3.sticky == true, "ignored notice warns and stays")

local failResult = model.parseResult(1, "", "Error: no card #12\n", false)
local n4 = model.notice("comment", 12, nil, failResult)
assert(n4.text == "#12 comment failed: no card #12", "comment failure: " .. n4.text)
assert(n4.tone == "error" and n4.sticky == true, "failure stays in error tone")
local n5 = model.notice("status", 12, "waiting", failResult)
assert(n5.text == "#12 update failed: no card #12", "status failure: " .. n5.text)
assert(n5.sticky == true and n5.tone == "error", "status failure is sticky and error")

-- F5 — delivered wakes share one `woke` segment, in delivery order; each non-delivered
-- wake stays its own `· <slug> queued (<why>)` segment.
local twoDelivered = model.parseResult(
	0,
	"comment #6 on #12\nwake atlas: delivered\nwake scout: delivered\nwake devkit: queued (offline)\n",
	"",
	false
)
local n6 = model.notice("comment", 12, nil, twoDelivered)
assert(
	n6.text == "Commented on #12 · woke atlas, scout · devkit queued (offline)",
	"two delivered, one queued: " .. n6.text
)
print("PASS U14 notice copy, tone and stickiness")

-- U15 — backoff sequence and the reset after a snapshot.
assert(model.backoff(1) == 2, "backoff 1")
assert(model.backoff(2) == 4, "backoff 2")
assert(model.backoff(3) == 8, "backoff 3")
assert(model.backoff(4) == 16, "backoff 4")
assert(model.backoff(5) == 30, "backoff 5 caps at 30")
assert(model.backoff(6) == 30, "backoff 6 stays 30")

local attempt = 0
for _ = 1, 6 do
	attempt = model.nextAttempt(attempt, "exit")
end
assert(attempt == 6, "six exits raise the attempt")
assert(model.backoff(attempt) == 30, "sixth exit waits 30s")
attempt = model.nextAttempt(attempt, "snapshot")
assert(attempt == 0, "a snapshot resets the attempt")
attempt = model.nextAttempt(attempt, "exit")
assert(attempt == 1 and model.backoff(attempt) == 2, "after a snapshot the next exit waits 2s")
print("PASS U15 backoff sequence and snapshot reset")

-- U16 — bin/board resolution.
local function envOf(t)
	return function(k)
		return t[k]
	end
end
assert(
	model.boardBin(envOf({ WAYNE_BOARD_BIN = "/custom/board", WAYNE_SKILLS_DIR = "/skills" })) == "/custom/board",
	"WAYNE_BOARD_BIN wins"
)
assert(
	model.boardBin(envOf({ WAYNE_SKILLS_DIR = "/skills" })) == "/skills/pi-config/extensions/wayne-bot/bin/board",
	"WAYNE_SKILLS_DIR path"
)
assert(
	model.boardBin(envOf({ HOME = "/faketest" })) == "/faketest/wayne-skills/pi-config/extensions/wayne-bot/bin/board",
	"default path"
)
assert(
	model.boardBin(envOf({ WAYNE_BOARD_BIN = "", HOME = "/faketest" })) == "/faketest/wayne-skills/pi-config/extensions/wayne-bot/bin/board",
	"empty WAYNE_BOARD_BIN falls through"
)
print("PASS U16 boardBin resolution")

-- U20 — the dock legend: each mode at most five keys; the drawer has no `j` key.
local legends = {
	{ model.legend("list", true, true), "↑↓ select · Enter open · f kind · s scope · o owner", "list with rows" },
	{ model.legend("list", true, false), "f kind · s scope · o owner · Tab tabs · r refresh", "list without rows" },
	{ model.legend("list", false, false), "Tab tabs · r refresh", "list without board" },
	{ model.legend("drawer", true, true), "Esc close · 1-5 status · x dismiss · c comment · w wake", "drawer" },
	{ model.legend("drawer", true, true, false), "Esc close · 1-4 status · x dismiss · c comment · w wake", "drawer v3" },
	{ model.legend("composer", true, true), "Enter send · Esc close", "composer" },
	{ model.legend("monitors", true, true), "1-3 tab · ↑↓ select · Enter open", "monitors" },
	{ model.legend("bots", true, true), "↑↓ select · n new · e edit · d toggle · g jump", "bots with rows" },
	{ model.legend("bots", true, false), "n new · Tab tabs · r refresh", "bots without rows" },
	{ model.legend("botform", true, true), "Tab next · Enter submit · Esc cancel", "botform" },
	{ model.legend("botconfirm", true, true), "Enter delete · Esc cancel", "botconfirm" },
	{ model.legend("wakeEdit", true, true), "Tab next · Enter save · Esc cancel", "wakeEdit" },
}
for _, entry in ipairs(legends) do
	assert(entry[1] == entry[2], entry[3] .. ": " .. entry[1])
	local _, keys = string.gsub(entry[1], " · ", "")
	assert(keys + 1 <= 5, entry[3] .. " has at most five keys")
end
assert(string.find(model.legend("drawer", true, true), "%f[%w]j%f[%W]") == nil, "drawer legend has no j key")
print("PASS U20 legend per mode, at most five keys")

-- U26 — wake labels at the day boundaries, the badge and prefill stamp, the wake argv,
-- the CLI wake line, the wake notice and the wake legends. The snapshot offset is UTC+8
-- and `NOW` is Tue 2026-12-15 18:00 local.
local OFF = 480
local NOW = 1797328800
local function wakeOf(iso, cron)
	return { at = iso, cron = cron, offsetMin = OFF }
end
assert(model.wakeLabel(wakeOf("2026-12-15T13:30:00Z"), NOW) == "21:30", "day 0 is HH:MM")
assert(model.wakeLabel(wakeOf("2026-12-16T13:30:00Z"), NOW) == "Wed 21:30", "day 1 is Ddd HH:MM")
assert(model.wakeLabel(wakeOf("2026-12-21T13:30:00Z"), NOW) == "Mon 21:30", "day 6 is Ddd HH:MM")
assert(model.wakeLabel(wakeOf("2026-12-22T13:30:00Z"), NOW) == "Dec 22", "day 7 is Mon D")
assert(model.wakeLabel(wakeOf("2026-12-24T13:30:00Z"), NOW) == "Dec 24", "Dec 24")
assert(model.wakeLabel(wakeOf("2026-12-15T16:01:00Z"), NOW) == "Wed 00:01", "local day, not UTC day: 00:01 Wed at UTC+8")
assert(model.wakeBadge(wakeOf("2026-12-15T13:30:00Z"), NOW) == "⏰ 21:30", "one-shot badge")
assert(model.wakeBadge(wakeOf("2026-12-15T13:30:00Z", "30 21 * * *"), NOW) == "↻ 21:30", "cron badge")
assert(model.wakeStamp(wakeOf("2026-12-24T20:00:00Z")) == "2026-12-25 04:00", "prefill stamp is local")

assert(
	table.concat(model.wakeArgv("tern", 12, " 0 9 * * 1 ", nil), "|") == "tern|update|--wake-cron|0 9 * * 1|--|12",
	"five trimmed fields are cron"
)
assert(
	table.concat(model.wakeArgv("tern", 12, "0 9 * * 1", ""), "|")
		== "tern|update|--wake-cron|0 9 * * 1|--wake-note||--|12",
	"an empty note is still passed"
)
assert(
	table.concat(model.wakeArgv("tern", 12, "0 9 * * 1", "ping"), "|")
		== "tern|update|--wake-cron|0 9 * * 1|--wake-note|ping|--|12",
	"a note follows the cron"
)
assert(
	table.concat(model.wakeArgv("tern", 12, "0 9 * *", nil), "|") == "tern|update|--wake-at|0 9 * *|--|12",
	"four fields are a time"
)
assert(
	table.concat(model.wakeArgv("tern", 12, "0 9 * * 1 2026", nil), "|") == "tern|update|--wake-at|0 9 * * 1 2026|--|12",
	"six fields are a time"
)
assert(
	table.concat(model.wakeArgv("tern", 12, "2026-12-24 21:30", nil), "|") == "tern|update|--wake-at|2026-12-24 21:30|--|12",
	"a stamp is a time"
)
assert(table.concat(model.wakeClearArgv("tern", 12), "|") == "tern|update|--wake-clear|--|12", "clear argv")

local setLine = model.parseResult(0, "wake 2026-12-24 21:30 (cron 0 9 * * 1)\n", "", false)
assert(setLine.ok == true and setLine.wakeLine == "2026-12-24 21:30" and #setLine.wakes == 0, "wake line without cron suffix")
local plainLine = model.parseResult(0, "wake 2026-12-24 21:30\n", "", false)
assert(plainLine.wakeLine == "2026-12-24 21:30", "wake line without suffix")
local clearedLine = model.parseResult(0, "wake cleared\n", "", false)
assert(clearedLine.wakeLine == "cleared" and #clearedLine.wakes == 0, "wake cleared line")

local wakeSet = model.notice("wake", 12, nil, setLine)
assert(wakeSet.text == "#12 wake set for 2026-12-24 21:30", "wake set notice: " .. wakeSet.text)
assert(wakeSet.tone == nil and wakeSet.sticky == false, "wake set notice is not sticky")
local wakeClear = model.notice("wake", 12, nil, clearedLine)
assert(wakeClear.text == "#12 wake cleared" and wakeClear.tone == nil and wakeClear.sticky == false, "wake cleared notice")
local wakeFail = model.notice("wake", 12, nil, model.parseResult(1, "", "Error: no card #12\n", false))
assert(wakeFail.text == "#12 wake failed: no card #12", "wake failure notice: " .. wakeFail.text)
assert(wakeFail.tone == "error" and wakeFail.sticky == true, "wake failure is sticky and error")

assert(model.legend("drawer", true, true) == "Esc close · 1-5 status · x dismiss · c comment · w wake", "drawer legend names w")
assert(model.legend("wakeEdit", true, true) == "Tab next · Enter save · Esc cancel", "wakeEdit legend")
print("PASS U26 wake labels, argv, result line, notices and legends")

-- Paging: `page` returns the newest min(#timeline, 20*(k+1)) entries, newest first.
local timeline = {}
for i = 1, 45 do
	timeline[i] = { type = "comment", id = i, at = "", actor = "human", kind = nil, text = "", mentions = {} }
end
local p0 = model.page(timeline, 0)
assert(#p0 == 20 and p0[1].id == 45 and p0[20].id == 26, "page 0 is the newest 20, newest first")
local p1 = model.page(timeline, 1)
assert(#p1 == 40 and p1[40].id == 6, "page 1 grows the window cumulatively to 40")
local p2 = model.page(timeline, 2)
assert(#p2 == 45 and p2[45].id == 1, "the window stops at the full timeline")
assert(#model.page(timeline, 9) == 45, "past the end the window stays full")
assert(#model.page({}, 0) == 0, "an empty timeline shows nothing")
print("PASS U20 timeline paging, cumulative and newest first")

-- U19 — node candidate picking.
assert(
	model.pickNode({
		{ path = "/env/node", version = "v22.22.1" },
		{ path = "/usr/bin/node", version = "v18.19.1" },
		{ path = "/nvm/node", version = "v22.22.1" },
	}) == "/env/node",
	"WAYNE_TWB_NODE candidate wins"
)
assert(
	model.pickNode({
		{ path = "/usr/bin/node", version = "v18.19.1" },
		{ path = "/nvm/node", version = "v22.22.1" },
	}) == "/nvm/node",
	"PATH node rejected, nvm chosen"
)
assert(model.pickNode({ { path = "/old/node", version = "v22.12.0" } }) == nil, "v22.12.0 rejected")
assert(model.pickNode({ { path = "/n/node", version = "v22.13.0" } }) == "/n/node", "v22.13.0 accepted")
assert(model.pickNode({ { path = "/n/node", version = "v23.0.0" } }) == "/n/node", "v23 accepted")
assert(model.pickNode({}) == nil, "no candidates")
assert(model.pickNode({ { path = "/a", version = "v18.19.1" }, { path = "/b", version = "v22.12.0" } }) == nil,
	"all too old")
print("PASS U19 pickNode priority and version floor")

-- U14 — the kind, scope and owner filter; kind counts.
local cards = {
	makeCard({ id = 1, kind = "work", status = "open", owner = "atlas" }),
	makeCard({ id = 2, kind = "decision", status = "waiting", owner = nil }),
	makeCard({ id = 3, kind = "alert", status = "done", owner = "scout" }),
	makeCard({ id = 4, kind = "work", status = "working", owner = "atlas" }),
	makeCard({ id = 5, kind = "review", status = "dismissed", owner = "atlas" }),
	makeCard({ id = 6, kind = "decision", status = "needs_you", owner = "atlas" }),
}
assert(#model.visible(cards, "all", "active", "any") == 4, "active includes needs_you and excludes done/dismissed")
assert(#model.visible(cards, "all", "needs_you", "any") == 1, "needs_you scope")
assert(#model.visible(cards, "all", "all", "any") == 6, "scope all keeps everything")
assert(#model.visible(cards, "all", "done", "any") == 1, "done scope")
assert(#model.visible(cards, "all", "dismissed", "any") == 1, "dismissed scope")
assert(#model.visible(cards, "all", "active", "none") == 1, "owner none matches the unowned card")
assert(#model.visible(cards, "all", "all", "atlas") == 4, "owner slug filter")
assert(#model.visible(cards, "work", "all", "any") == 2, "kind filter")
assert(#model.visible(cards, "decision", "open", "any") == 0, "kind and scope both apply")
local ordered = model.visible(cards, "all", "all", "any")
assert(ordered[1].id == 1 and ordered[6].id == 6, "input order preserved")
print("PASS U14 kind, scope and owner filter")

-- U18 — dismiss labels and the dismissed status argv.
assert(model.dismissLabel(makeCard({ kind = "decision", status = "open" })) == "Reject", "decision reads Reject")
assert(model.dismissLabel(makeCard({ kind = "work", status = "open" })) == "Ignore", "other kinds read Ignore")
assert(model.dismissLabel(makeCard({ kind = "decision", status = "dismissed" })) == "Restore", "dismissed reads Restore")
local dargv = model.statusArgv("/b/board", 4, "dismissed")
assert(dargv[4] == "--status" and dargv[5] == "dismissed", "dismissed status argv")
local oargv = model.statusArgv("/b/board", 4, "open")
assert(oargv[4] == "--status" and oargv[5] == "open", "open status argv")
print("PASS U18 dismiss label and status argv")

-- U15 — mention marks: an accent span per known slug (enabled or not) that occurs as a
-- whole token, a plain span for a token that extends a known slug, nothing for others.
local mmBots = {
	{ slug = "atlas", name = "Atlas", role = nil, enabled = true, presence = "online", peer = nil },
	{ slug = "devkit", name = "Devkit", role = nil, enabled = false, presence = "offline", peer = nil },
}
local marks = model.mentionMarks(mmBots, "hi @atlas @atlaso @devkit @nobody")
local accents, plains = {}, {}
for i = 1, #marks do
	assert(marks[i].t ~= "@nobody", "no span for @nobody")
	if marks[i].s == "accent" then
		accents[#accents + 1] = marks[i].t
	elseif marks[i].s == nil then
		plains[#plains + 1] = marks[i].t
	end
end
assert(#accents == 2, "exactly two accent spans: " .. #accents)
assert(accents[1] == "@atlas" and accents[2] == "@devkit", "accents cover @atlas and @devkit")
assert(#plains == 1 and plains[1] == "@atlaso", "a plain span keeps @atlaso unmarked: " .. table.concat(plains, ","))

-- A token's `@` is not preceded by a letter or digit; repeats collapse to one span.
local edge = model.mentionMarks(mmBots, "a@atlas @@scout e@devkit2 @devkitx (@devkit @atlas @atlas")
assert(#edge == 3, "three spans after invalid tokens and repeats: " .. #edge)
assert(edge[1].t == "@devkitx" and edge[1].s == nil, "an extending token is a plain span")
assert(edge[2].t == "@devkit" and edge[2].s == "accent", "a token after ( is whole")
assert(edge[3].t == "@atlas" and edge[3].s == "accent", "a letter-preceded @atlas does not count, a later one does")
print("PASS U15 mention marks, whole tokens and plain shadows")

-- U16 — the jump plan, one action each: a local pane on the board's host focuses it first.
local hosts = {
	{ id = 1, name = "laptop", address = nil, state = "connected", current = true, panes = { 111 } },
	{ id = 2, name = "box", address = "dev@box.example", state = "connected", current = false, panes = { 26199300505603 } },
}
local focusLocal = model.jumpPlan({ pane = "111", host = "local", mux = "tern", name = "a" }, hosts, 111)
assert(focusLocal.kind == "focus" and focusLocal.host == 1 and focusLocal.switch == false and focusLocal.pane == 111,
	"local pane on the board host focuses there")

local remotePane = model.jumpPlan({ pane = "26199300505603", host = "box", mux = "tern", name = "b" }, hosts, 111)
assert(remotePane.kind == "focus" and remotePane.host == 2 and remotePane.switch == true, "another host listing the pane focuses it")

local byAddress = model.jumpPlan({ pane = "9", host = "box", mux = "none", name = "c" }, hosts, 111)
assert(byAddress.kind == "focus" and byAddress.host == 2 and byAddress.pane == nil,
	"a connected host matched by user@-stripped address focuses without non-tern pane")

local tmuxLocal = model.jumpPlan({ pane = "main:1.0", host = "local", mux = "tmux", name = "d" }, hosts, 111)
assert(tmuxLocal.kind == "terminal" and tmuxLocal.command == "tmux attach -t 'main:1.0'", "tmux local attaches raw pane")
local tmuxRemote = model.jumpPlan({ pane = "5", host = "gpu", mux = "tmux", name = "e" }, hosts, 111)
assert(tmuxRemote.kind == "terminal" and tmuxRemote.command == "ssh -t -- 'gpu' 'tmux attach -t '\\''5'\\'''", "tmux remote goes over ssh with -- before the host")
local tmuxSpaced = model.jumpPlan({ pane = "my session:1.0", host = "example-host", mux = "tmux", name = "e2" }, hosts, 111)
assert(tmuxSpaced.kind == "terminal" and tmuxSpaced.command == "ssh -t -- 'example-host' 'tmux attach -t '\\''my session:1.0'\\'''",
	"tmux remote double-quotes spaces in pane: " .. tostring(tmuxSpaced.command))
local shell = model.jumpPlan({ pane = nil, host = "gpu", mux = "none", name = "f" }, hosts, 111)
assert(shell.kind == "terminal" and shell.command == "ssh -t -- 'gpu'", "a non-tmux remote opens ssh with -- before the host")
local gone = model.jumpPlan({ pane = "777", host = "local", mux = "tern", name = "g" }, hosts, 111)
assert(gone.kind == "toast" and gone.text == "Pane closed (g)", "a gone local pane toasts")

-- Remote hosts list a pane by a window id packing the daemon's id (live ids from
-- box-a and box-b): the jump's daemon id focuses that window pane, `local`
-- resolves on the board's host even with a laptop pane focused, and a named host whose
-- pane is gone toasts instead of showing whatever that host showed last.
local liveHosts = {
	{ id = 0, name = "laptop", kind = "local", state = "connected", current = true, panes = { 1009317314562 } },
	{ id = 1, name = "box-a", kind = "remote", address = "wayne@box-a", state = "connected", current = false, panes = { 4522998652469251 } },
	{ id = 4, name = "box-b", kind = "remote", address = "root@192.0.2.10", state = "connected", current = false, panes = { 4574094183890957, 4574094368440323 } },
}
assert(model.daemonPane(4522998652469251) == 462550797910019, "a window id unpacks to its daemon id")
local packed = model.jumpPlan({ pane = "462550797910019", host = "wayne@box-a", mux = "tern", name = "h" }, liveHosts, 1009317314562)
assert(packed.kind == "focus" and packed.host == 1 and packed.switch == true and packed.pane == 4522998652469251,
	"a daemon pane id focuses the window pane it packs into: " .. tostring((packed :: any).pane))
local boardLocal = model.jumpPlan({ pane = "32255204392963", host = "local", mux = "tern", name = "rca" }, liveHosts, 4574094183890957)
assert(boardLocal.kind == "focus" and boardLocal.host == 4 and boardLocal.pane == 4574094368440323,
	"local names the board's host, found through its packed id")
local laptopDecode = model.jumpPlan({ pane = tostring(model.daemonPane(1009317314562)), host = "local", mux = "tern", name = "x" }, liveHosts, 4574094183890957)
assert(laptopDecode.kind == "toast", "a local host's ids are never unpacked")
local goneRemote = model.jumpPlan({ pane = "480774344146947", host = "box-a", mux = "tern", name = "lean" }, liveHosts, 4574094183890957)
assert(goneRemote.kind == "toast" and goneRemote.text == "Pane closed (lean)", "a gone pane on a named host toasts")
print("PASS U16 jump plan, six rules")

-- U17 — the jump URL round-trips any value; terminal commands quote host and pane only.
local nasty = { pane = "main:1.0 'x'", host = "a&b=c d", mux = "tmux", name = "$(rm) `x` 中文 %" }
local parsed = model.parseJumpUrl(model.jumpUrl(nasty))
assert(parsed ~= nil and parsed.pane == nasty.pane and parsed.host == nasty.host
	and parsed.mux == nasty.mux and parsed.name == nasty.name, "jump URL round-trips")
assert(model.parseJumpUrl("https://example.com/jump?pane=1") == nil, "another scheme is rejected")
assert(model.parseJumpUrl("tern-wayne-bot://other?host=a") == nil, "another path is rejected")
local quoted = model.jumpPlan({ pane = "x'y", host = "h'z", mux = "tmux", name = "n" }, hosts, nil)
assert(quoted.kind == "terminal" and quoted.command == [[ssh -t -- 'h'\''z' 'tmux attach -t '\''x'\''\'\'''\''y'\''']], "embedded quote is escaped: " .. quoted.command)
print("PASS U17 jump URL round-trip and quoting")

-- U19 — jump safety: a hostile host never reaches a command line, only a Tern pane id
-- focuses by number, addresses compare with `user@`/`:port` stripped from both sides,
-- and an empty pane param reads as no pane.
local optHost = model.jumpPlan({ pane = "s:1.0", host = "-oProxyCommand=x", mux = "tmux", name = "p" }, hosts, 111)
assert(optHost.kind == "toast" and optHost.text == "Can't jump: bad host",
	"an option-shaped host is refused before any rule")
local emptyHost = model.jumpPlan({ pane = nil, host = "", mux = "none", name = "p" }, hosts, 111)
assert(emptyHost.kind == "toast" and emptyHost.text == "Can't jump: bad host", "an empty host is refused")
local dashHost = model.jumpPlan({ pane = "9", host = "-x", mux = "tern", name = "p" }, hosts, 111)
assert(dashHost.kind == "toast" and dashHost.text == "Can't jump: bad host",
	"a dash host is refused even when a pane id could match")

local gateHosts = {
	{ id = 1, name = "laptop", address = nil, state = "connected", current = true, panes = { 5 } },
	{ id = 2, name = "gpu", address = nil, state = "connected", current = false, panes = {} },
}
local tmuxNumeric = model.jumpPlan({ pane = "5", host = "elsewhere", mux = "tmux", name = "t" }, gateHosts, 5)
assert(tmuxNumeric.kind == "terminal", "a tmux pane id 5 does not focus a local Tern pane 5")
local ternNumeric = model.jumpPlan({ pane = "5", host = "local", mux = "tern", name = "t2" }, gateHosts, 5)
assert(ternNumeric.kind == "focus" and ternNumeric.host == 1 and ternNumeric.pane == 5, "a tern pane id still focuses")

-- Rule 3 must not intercept tmux: a tmux jump to a connected host attaches, it does
-- not focus a pane or switch host without the attach.
local tmuxHostNumeric = model.jumpPlan({ pane = "7", host = "box", mux = "tmux", name = "t3" }, hosts, 111)
assert(tmuxHostNumeric.kind == "terminal"
	and tmuxHostNumeric.command == [[ssh -t -- 'box' 'tmux attach -t '\''7'\''']],
	"a numeric tmux pane on a connected host attaches rather than focuses: " .. tostring(tmuxHostNumeric.command))
local tmuxHostNamed = model.jumpPlan({ pane = "main:0", host = "box", mux = "tmux", name = "t4" }, hosts, 111)
assert(tmuxHostNamed.kind == "terminal"
	and tmuxHostNamed.command == [[ssh -t -- 'box' 'tmux attach -t '\''main:0'\''']],
	"a named tmux pane on a connected host attaches rather than focuses: " .. tostring(tmuxHostNamed.command))

local addrHosts = {
	{ id = 7, name = "srv", address = "dev@198.51.100.10:22", state = "connected", current = false, panes = {} },
	{ id = 8, name = "dev@198.51.100.10", address = nil, state = "connected", current = false, panes = {} },
}
local byBareIp = model.jumpPlan({ pane = nil, host = "198.51.100.10", mux = "none", name = "h1" }, addrHosts, nil)
assert(byBareIp.kind == "focus" and byBareIp.host == 7, "an address matches with user@ and :port stripped")
local byUserIp = model.jumpPlan({ pane = nil, host = "dev@198.51.100.10", mux = "none", name = "h2" }, addrHosts, nil)
assert(byUserIp.kind == "focus" and byUserIp.host == 7, "a user@-carrying jump host matches a bared address")
local byNamedIp = model.jumpPlan({ pane = nil, host = "198.51.100.10", mux = "none", name = "h3" }, { addrHosts[2] }, nil)
assert(byNamedIp.kind == "focus" and byNamedIp.host == 8, "a host name matches with user@ stripped")

local emptyPane = model.parseJumpUrl("tern-wayne-bot://jump?pane=&host=h&mux=none&name=n")
assert(emptyPane ~= nil and emptyPane.pane == nil and emptyPane.host == "h", "an empty pane param reads as no pane")
print("PASS U19 jump safety: bad hosts, mux-gated pane focus, bared addresses")

local iso = "2026-12-09T15:30:00.000Z"
local epoch = 1796830200 -- Date.parse("2026-12-09T15:30:00.000Z") / 1000
assert(model.ago(iso, epoch + 30) == "just now", "seconds read as just now")
assert(model.ago(iso, epoch + 125) == "2m ago", "minutes")
assert(model.ago(iso, epoch + 3700) == "1h ago", "hours")
assert(model.ago(iso, epoch + 90000) == "1d ago", "days")
print("PASS filters, counts and ages")

-- L2: sortCards, botBin, botArgv, validSlug, botRow, botPane, parseBotResult, prPill.
assert(#model.SORTS == 5 and model.SORTS[1] == "updated" and model.SORTS[5] == "id", "SORTS list")
local sc = {
	makeCard({ id = 1, kind = "routine", status = "open", createdAt = "2026-12-09T01:00:00Z", updatedAt = "2026-12-09T05:00:00Z" }),
	makeCard({ id = 2, kind = "alert", status = "waiting", createdAt = "2026-12-09T03:00:00Z", updatedAt = "2026-12-09T03:00:00Z" }),
	makeCard({ id = 3, kind = "decision", status = "working", createdAt = "2026-12-09T02:00:00Z", updatedAt = "2026-12-09T04:00:00Z" }),
	makeCard({ id = 4, kind = "review", status = "done", createdAt = "2026-12-09T04:00:00Z", updatedAt = "2026-12-09T04:00:00Z" }),
	makeCard({ id = 5, kind = "work", status = "dismissed", createdAt = "2026-12-09T00:00:00Z", updatedAt = "2026-12-09T01:00:00Z" }),
	makeCard({ id = 0, kind = "routine", status = "needs_you", createdAt = "2026-12-08T00:00:00Z", updatedAt = "2026-12-08T00:00:00Z" }),
}
local byUpd = model.sortCards(sc, "updated")
assert(byUpd[1].status == "needs_you" and byUpd[2].id == 1 and byUpd[3].id == 4 and byUpd[4].id == 3, "updated sort pins needs_you + id desc tie")
assert(sc[1].id == 1 and sc[2].id == 2, "sortCards does not mutate input")
local byCre = model.sortCards(sc, "created")
assert(byCre[1].status == "needs_you" and byCre[2].id == 4 and byCre[3].id == 2 and byCre[6].id == 5, "created sort pins needs_you, newest first")
local bySt = model.sortCards(sc, "status")
assert(
	bySt[1].status == "needs_you"
		and bySt[2].status == "working"
		and bySt[3].status == "open"
		and bySt[4].status == "waiting"
		and bySt[5].status == "done"
		and bySt[6].status == "dismissed",
	"status order"
)
local byKi = model.sortCards(sc, "kind")
assert(byKi[1].status == "needs_you" and byKi[2].kind == "alert" and byKi[3].kind == "decision" and byKi[4].kind == "review" and byKi[5].kind == "work" and byKi[6].kind == "routine", "kind order pins needs_you")
local byId = model.sortCards(sc, "id")
assert(byId[1].status == "needs_you" and byId[2].id == 5 and byId[6].id == 1, "id descending pins needs_you")
-- Stability on equal sort key + tie-breakers:
local dup1 = makeCard({ id = 7, title = "first", updatedAt = "2026-12-09T05:00:00Z" })
local dup2 = makeCard({ id = 7, title = "second", updatedAt = "2026-12-09T05:00:00Z" })
local stab = model.sortCards({ dup1, dup2 }, "updated")
assert(stab[1].title == "first" and stab[2].title == "second", "sortCards preserves input order on full tie")

assert(model.botBin(envOf({ WAYNE_BOT_BIN = "/custom/bot", WAYNE_SKILLS_DIR = "/skills" })) == "/custom/bot", "WAYNE_BOT_BIN wins")
assert(model.botBin(envOf({ WAYNE_SKILLS_DIR = "/skills" })) == "/skills/pi-config/extensions/wayne-bot/bin/bot", "WAYNE_SKILLS_DIR bot path")
assert(model.botBin(envOf({ WAYNE_BOT_BIN = "", HOME = "/faketest" })) == "/faketest/wayne-skills/pi-config/extensions/wayne-bot/bin/bot", "default botBin")

local aNew = model.botArgv("/b/bot", "new", "scout", { name = "Scout", role = "qa" })
assert(#aNew == 7 and aNew[2] == "new" and aNew[3] == "scout" and aNew[4] == "--name" and aNew[5] == "Scout" and aNew[6] == "--role" and aNew[7] == "qa", "botArgv new")
local aNewMin = model.botArgv("/b/bot", "new", "scout")
assert(#aNewMin == 3 and aNewMin[2] == "new" and aNewMin[3] == "scout", "botArgv new minimal")
local aEditClear = model.botArgv("/b/bot", "edit", "scout", { role = "" })
assert(#aEditClear == 5 and aEditClear[2] == "edit" and aEditClear[3] == "scout" and aEditClear[4] == "--role" and aEditClear[5] == "", "botArgv edit clear role passes empty string")
local aEn = model.botArgv("/b/bot", "enable", "scout")
assert(#aEn == 3 and aEn[2] == "enable" and aEn[3] == "scout", "botArgv enable")
local aDis = model.botArgv("/b/bot", "disable", "scout")
assert(#aDis == 3 and aDis[2] == "disable" and aDis[3] == "scout", "botArgv disable")
local aRm = model.botArgv("/b/bot", "rm", "scout")
assert(#aRm == 4 and aRm[2] == "rm" and aRm[3] == "scout" and aRm[4] == "--yes", "botArgv rm --yes")

assert(model.validSlug("a") == true, "1-char slug valid")
assert(model.validSlug("devkit-2") == true, "slug with digits and hyphen valid")
assert(model.validSlug(string.rep("a", 31)) == true, "31-char slug valid")
assert(model.validSlug(string.rep("a", 32)) == false, "32-char slug rejected")
assert(model.validSlug("") == false, "empty slug rejected")
assert(model.validSlug("1bot") == false, "leading digit rejected")
assert(model.validSlug("-bot") == false, "leading hyphen rejected")
assert(model.validSlug("Bot") == false, "uppercase rejected")
assert(model.validSlug("a_b") == false, "underscore rejected")

local now = 1796830200 -- 2026-12-09T15:30:00Z
local rFull = model.botRow({
	slug = "atlas",
	name = "Atlas",
	role = "home",
	enabled = true,
	presence = "online",
	onlineSince = "2026-12-09T12:30:00.000Z",
	lastActivity = "2026-12-09T15:26:00.000Z",
	cards = { active = 2, needsYou = 1, waiting = 1 },
	pendingWakes = 3,
}, now)
assert(rFull.title == "Atlas", "botRow title")
assert(rFull.meta == "home · up 3h · active 4m ago", "botRow full meta: " .. rFull.meta)
assert(rFull.counts == "2 active · 1 need you", "botRow counts: " .. tostring(rFull.counts))
assert(rFull.wakes == 3, "botRow wakes")

local rOffline = model.botRow({
	slug = "off",
	name = "Off",
	role = nil,
	enabled = true,
	presence = "offline",
	onlineSince = nil,
	lastActivity = nil,
	cards = { active = 0, needsYou = 0, waiting = 0 },
	pendingWakes = 0,
}, now)
assert(rOffline.meta == "offline", "botRow offline omits nulls: " .. rOffline.meta)
assert(rOffline.counts == nil, "botRow omits 0 active")
assert(rOffline.wakes == 0, "botRow 0 wakes")

local rActiveNoWait = model.botRow({
	slug = "scout",
	name = "Scout",
	role = "qa",
	enabled = true,
	presence = "online",
	onlineSince = "2026-12-09T15:29:40.000Z",
	cards = { active = 1, needsYou = 0, waiting = 1 },
}, now)
assert(rActiveNoWait.meta == "qa · up <1m", "botRow sub-minute uptime: " .. rActiveNoWait.meta)
assert(rActiveNoWait.counts == "1 active", "botRow active without needs_you: " .. tostring(rActiveNoWait.counts))

local panes = {
	{ pane = 10, cwd = "/bots/atlaso" },
	{ pane = 11, cwd = nil },
	{ pane = 12, cwd = "/bots/atlas/inbox" },
	{ pane = 13, cwd = "/bots/atlas" },
}
assert(model.botPane(panes, "/bots/", "atlas") == 12, "botPane skips prefix trap and matches first subdir or exact")
assert(model.botPane(panes, "/bots", "atlaso") == 10, "botPane exact match")
assert(model.botPane(panes, "/bots", "missing") == nil, "botPane nil when absent")

local bOk = model.parseBotResult(0, "disabled atlas\ncolleagues: refreshed 2 bot(s)\n", "", false)
assert(bOk.ok == true and bOk.head == "disabled atlas", "parseBotResult ok")
local bRefuse = model.parseBotResult(1, "", "Error: refuses to remove bot 'atlas': still enabled\n", false)
assert(bRefuse.ok == false and bRefuse.error == "refuses to remove bot 'atlas': still enabled", "parseBotResult Error: line")
local bErr = model.parseBotResult(1, "", "plain err\nsecond\n", false)
assert(bErr.ok == false and bErr.error == "plain err", "parseBotResult first stderr line")
local bColon = model.parseBotResult(1, "", "Error: refuses to remove a: a live lease is held:\n  host pid 99 on devbox\n", false)
assert(
	bColon.ok == false and bColon.error == "refuses to remove a: a live lease is held: host pid 99 on devbox",
	"parseBotResult keeps lines after a trailing colon: " .. tostring(bColon.error)
)
local bTo = model.parseBotResult(-1, "", "", true)
assert(bTo.ok == false and bTo.error == "Bot command timed out after 10s", "parseBotResult timeout")

assert(model.prPill("ciState", "success") == "CI ✓", "prPill success")
assert(model.prPill("ciState", "failure") == "CI ✕", "prPill failure")
assert(model.prPill("ciState", "pending") == "CI …", "prPill pending")
assert(model.prPill("reviewVerdict", "CHANGES_REQUESTED") == "changes requested", "prPill CHANGES_REQUESTED")
assert(model.prPill("reviewVerdict", "APPROVED") == "approved", "prPill APPROVED")
assert(model.prPill("prState", "open") == "open", "prPill prState")
print("PASS L2 model helpers: sortCards, botBin, botArgv, validSlug, botRow, botPane, parseBotResult, prPill")