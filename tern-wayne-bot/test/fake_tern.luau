-- A minimal fake of the Tern host API for host_*.test.luau files: test/run.ts
-- prepends this to the prelude, so it sets the global `tern` the host half sees and
-- exposes the recorder as the global `fake_tern`. Everything the host calls is
-- recorded; `process.run` calls its callback at once with a configured result and
-- `process.spawn` returns a fake child whose opts the test drives by hand.

-- JSON -----------------------------------------------------------------------

-- luau-web's Luau build has no bitwise operators, so the UTF-8 bytes are arithmetic.
local function utf8Char(cp: number): string
	if cp < 0x80 then
		return string.char(cp)
	elseif cp < 0x800 then
		return string.char(192 + math.floor(cp / 64), 128 + cp % 64)
	elseif cp < 0x10000 then
		return string.char(224 + math.floor(cp / 4096), 128 + math.floor(cp / 64) % 64, 128 + cp % 64)
	end
	return string.char(240 + math.floor(cp / 262144), 128 + math.floor(cp / 4096) % 64, 128 + math.floor(cp / 64) % 64, 128 + cp % 64)
end

local JSON_ESCAPES = { n = "\n", t = "\t", r = "\r", b = "\b", f = "\f", ['"'] = '"', ["\\"] = "\\", ["/"] = "/" }

local JSON_WS = { [9] = true, [10] = true, [13] = true, [32] = true }

local function jsonSkip(s: string, i: number): number
	while i <= #s and JSON_WS[string.byte(s, i)] do
		i += 1
	end
	return i
end

local function jsonParseString(s: string, i: number): (string, number)
	-- s[i] is the opening quote
	local out = {}
	local start = i + 1
	i = start
	while true do
		local b = string.byte(s, i)
		if b == nil then
			error("json: unterminated string")
		elseif b == 34 then
			break
		elseif b == 92 then
			out[#out + 1] = string.sub(s, start, i - 1)
			local e = string.sub(s, i + 1, i + 1)
			if e == "u" then
				local cp = tonumber(string.sub(s, i + 2, i + 5), 16)
				if cp == nil then
					error("json: bad unicode escape")
				end
				local nextI = i + 6
				if cp >= 0xD800 and cp <= 0xDBFF and string.sub(s, nextI, nextI + 1) == "\\u" then
					local lo = tonumber(string.sub(s, nextI + 2, nextI + 5), 16)
					if lo ~= nil and lo >= 0xDC00 and lo <= 0xDFFF then
						cp = 0x10000 + (cp - 0xD800) * 1024 + (lo - 0xDC00)
						nextI += 6
					end
				end
				out[#out + 1] = utf8Char(cp)
				i = nextI
			else
				local c = JSON_ESCAPES[e]
				if c == nil then
						error("json: bad escape '" .. e .. "'")
				end
				out[#out + 1] = c
				i += 2
			end
			start = i
		else
			i += 1
		end
	end
	out[#out + 1] = string.sub(s, start, i - 1)
	return table.concat(out), i + 1
end

local function jsonParseNumber(s: string, i: number): (number, number)
	local j = i
	if string.sub(s, j, j) == "-" then
		j += 1
	end
	while string.find(string.sub(s, j, j), "[%d%.eE%+%-]") ~= nil do
		j += 1
	end
	local n = tonumber(string.sub(s, i, j - 1))
	if n == nil then
		error("json: bad number at " .. i)
	end
	return n, j
end

local function jsonParseValue(s: string, i: number): (any, number)
	i = jsonSkip(s, i)
	local c = string.sub(s, i, i)
	if c == "{" then
		local obj = {}
		i = jsonSkip(s, i + 1)
		if string.sub(s, i, i) == "}" then
			return obj, i + 1
		end
		while true do
			i = jsonSkip(s, i)
			local key
			key, i = jsonParseString(s, i)
			i = jsonSkip(s, i + 1) -- skip the ':'
			local v
			v, i = jsonParseValue(s, i)
			if v ~= nil then -- null members drop, as tern.json.decode does
				obj[key] = v
			end
			i = jsonSkip(s, i)
			local d = string.sub(s, i, i)
			if d == "," then
				i += 1
			elseif d == "}" then
				return obj, i + 1
			else
				error("json: bad object at " .. i)
			end
		end
	elseif c == "[" then
		local arr = {}
		i = jsonSkip(s, i + 1)
		if string.sub(s, i, i) == "]" then
			return arr, i + 1
		end
		while true do
			local v
			v, i = jsonParseValue(s, i)
			arr[#arr + 1] = v
			i = jsonSkip(s, i)
			local d = string.sub(s, i, i)
			if d == "," then
				i += 1
			elseif d == "]" then
				return arr, i + 1
			else
				error("json: bad array at " .. i)
			end
		end
	elseif c == '"' then
		return jsonParseString(s, i)
	elseif c == "t" then
		return true, i + 4
	elseif c == "f" then
		return false, i + 5
	elseif c == "n" then
		return nil, i + 4
	else
		return jsonParseNumber(s, i)
	end
end

local function jsonDecode(text: string): any
	return (jsonParseValue(text, 1))
end

local function jsonEncode(v: any): string
	local t = type(v)
	if v == nil then
		return "null"
	elseif t == "boolean" or t == "number" then
		return tostring(v)
	elseif t == "string" then
		return '"' .. string.gsub(v, '[%c"\\]', function(c: string): string
			local named = ({ ['"'] = '\\"', ["\\"] = "\\\\", ["\n"] = "\\n", ["\r"] = "\\r", ["\t"] = "\\t" })[c]
			return named or string.format("\\u%04x", string.byte(c))
		end) .. '"'
	end
	local parts: { string } = {}
	if #v > 0 or next(v) == nil then
		for _, x in v do
			parts[#parts + 1] = jsonEncode(x)
		end
		return "[" .. table.concat(parts, ",") .. "]"
	end
	for k, x in v do
		parts[#parts + 1] = jsonEncode(tostring(k)) .. ":" .. jsonEncode(x)
	end
	return "{" .. table.concat(parts, ",") .. "}"
end

local B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

local function base64Encode(s: string, opts: any): string
	local out: { string } = {}
	for i = 1, #s, 3 do
		local a, b, c = string.byte(s, i, i + 2)
		local n = a * 65536 + (b or 0) * 256 + (c or 0)
		local chars = 2 + (if b then 1 else 0) + (if c then 1 else 0)
		for j = 1, 4 do
			local idx = math.floor(n / 64 ^ (4 - j)) % 64
			out[#out + 1] = if j <= chars then string.sub(B64, idx + 1, idx + 1) else "="
		end
	end
	local text = table.concat(out)
	if opts ~= nil and opts.url then
		text = (string.gsub(text, "%+", "-"))
		text = (string.gsub(text, "/", "_"))
		text = (string.gsub(text, "=", ""))
	end
	return text
end

local function base64Decode(s: string): string
	s = (string.gsub(s, "%-", "+"))
	s = (string.gsub(s, "_", "/"))
	s = (string.gsub(s, "=", ""))
	local out: { string } = {}
	local bits, count = 0, 0
	for i = 1, #s do
		local idx = string.find(B64, string.sub(s, i, i), 1, true)
		if idx == nil then
			error("base64: bad character")
		end
		bits = bits * 64 + (idx - 1)
		count += 6
		if count >= 8 then
			count -= 8
			out[#out + 1] = string.char(math.floor(bits / 2 ^ count) % 256)
			bits = bits % 2 ^ count
		end
	end
	return table.concat(out)
end

-- Recorder --------------------------------------------------------------------

local fake = {
	env = {}, -- what tern.getenv sees
	kv = {}, -- what tern.kv.get/set reads and writes
	versions = {}, -- argv[1] -> stdout of its `--version` run
	defaultVersion = "v18.19.1",
	runResults = {}, -- argv[2] ("comment"/"update") -> the run result
	runErrors = {}, -- argv[2] -> a message process.run raises synchronously
	fsList = {}, -- path -> entry names
	fsExists = {}, -- path -> true
	fsCalls = {}, -- every tern.fs call, { name, args }
	paneList = { { pane = 1 } },
	blocks = {}, -- block id -> def
	widgets = {}, -- widget id -> spec
	statusFns = {}, -- tern.chrome.status formatters
	handlers = {}, -- tern.on subscriptions: { name, fn }
	timers = {}, -- { ms, fn, cancelled }
	spawns = {}, -- { argv, opts, child, written, closedStdin, killed }
	runs = {}, -- { argv, opts, cb }
	deferRuns = false, -- when true (and not --version), process.run records cb without calling it
	logs = {},
	opens = {}, -- every cx:open target
	toasts = {},
	prompts = {}, -- { opts, nextFn }
	commands = {}, -- tern.command registrations
	routeOpen = {}, -- tern.route.open handlers
	routeLink = {}, -- tern.route.link handlers
	cxRecords = {}, -- fake.windowCx calls, { kind, args }
	refreshCount = 0,
	clock = 1000,
}

local function node(k: string, p: any, c: any): any
	return { k = k, p = p, c = c }
end

local ui = {
	node = node,
	span = function(t: any, s: any) return { t = t, s = s } end,
	link = function(t: any, href: any, s: any) return { t = t, href = href, s = s } end,
	path = function(p: any, cwd: any) return { t = p, isPath = true, cwd = cwd } end,
	text = function(spans: any) return node("text", { spans = spans }) end,
	col = function(children: any) return node("col", nil, children) end,
	lines = function(children: any) return node("lines", nil, children) end,
	row = function(children: any) return node("row", nil, children) end,
	card = function(head: any, children: any, props: any)
		local p = if type(props) == "table" then props else {}
		p.head = head
		return node("card", p, children)
	end,
	section = function(head: any, children: any) return node("section", { head = head }, children) end,
	rule = function(label: any) return node("rule", { label = label }) end,
	badge = function(t: any, tone: any) return node("badge", { t = t, tone = tone }) end,
	button = function(text: any, props: any)
		local p = if type(props) == "table" then props else {}
		p.t = text
		return node("button", p)
	end,
	kv = function(items: any) return node("kv", { items = items }) end,
	md = function(text: any, opts: any)
		local p: { [string]: any } = { text = text, run = if opts ~= nil then opts.run else nil }
		if opts ~= nil and opts.marks ~= nil then
			p.marks = opts.marks
		end
		return node("md", p)
	end,
	table = function(cols: any, rows: any, opts: any) return node("table", { cols = cols, rows = rows, opts = opts }) end,
	list = function(items: any) return node("list", { items = items }) end,
	code = function(text: any, lang: any) return node("code", { text = text, lang = lang }) end,
	progress = function(v: any, label: any) return node("progress", { value = v, label = label }) end,
	overflow = function(n: any) return node("overflow", { hidden = n }) end,
	meter_cell = function(v: any) return { meter = { value = v } } end,
	el = function(tag: any, props: any, children: any) return node(tag, props, children) end,
}

local function logRec(level: string)
	return function(...)
		local parts = {}
		for i = 1, select("#", ...) do
			parts[#parts + 1] = tostring((select(i, ...)))
		end
		fake.logs[#fake.logs + 1] = level .. " " .. table.concat(parts, "\t")
	end
end

-- Records every tern.fs call in fake.fsCalls while keeping the configured behavior.
local function fsRec(name: string, fn: any)
	return function(...)
		local args = {}
		for i = 2, select("#", ...) do
			args[i - 1] = select(i, ...)
		end
		fake.fsCalls[#fake.fsCalls + 1] = { name = name, args = args }
		return fn(...)
	end
end

fake.tern = {
	plugin = { id = "tern-wayne-bot", name = "Wayne Bot Board", dir = "/fake/plugin", data = "/fake/data" },
	context = "host",
	getenv = function(name: string): string?
		return fake.env[name]
	end,
	now = function(): number
		return fake.clock
	end,
	json = { decode = jsonDecode, encode = jsonEncode },
	base64 = { encode = base64Encode, decode = base64Decode },
	log = { debug = logRec("debug"), info = logRec("info"), warn = logRec("warn"), error = logRec("error") },
	kv = {
		get = function(key: string): any
			return fake.kv[key]
		end,
		set = function(key: string, value: any)
			fake.kv[key] = value
		end,
	},
	fs = {
		list = fsRec("fs.list", function(path: string): { string }
			return fake.fsList[path] or {}
		end),
		exists = fsRec("fs.exists", function(path: string): boolean
			return fake.fsExists[path] == true
		end),
		read = fsRec("fs.read", function() return "" end),
		write = fsRec("fs.write", function() end),
		mkdir = fsRec("fs.mkdir", function() end),
		remove = fsRec("fs.remove", function() end),
	},
	timer = function(ms: number, fn: any): any
		local h = { ms = ms, fn = fn, cancelled = false }
		fake.timers[#fake.timers + 1] = h
		return { cancel = function()
			h.cancelled = true
		end }
	end,
	process = {
		run = function(argv: { string }, opts: any, cb: any)
			fake.runs[#fake.runs + 1] = { argv = argv, opts = opts, cb = cb }
			if fake.runErrors[argv[2]] ~= nil then
				error(fake.runErrors[argv[2]], 0)
			end
			if cb == nil then
				return
			end
			if fake.deferRuns and argv[2] ~= "--version" then
				return
			end
			local result
			if argv[2] == "--version" then
				result = { status = 0, stdout = (fake.versions[argv[1]] or fake.defaultVersion) .. "\n", stderr = "", timed_out = false }
			elseif fake.runResults[argv[2]] ~= nil then
				result = fake.runResults[argv[2]]
			else
				result = { status = 0, stdout = "", stderr = "", timed_out = false }
			end
			cb(result)
		end,
		spawn = function(argv: { string }, opts: any): any
			local rec = { argv = argv, opts = opts, written = {}, closedStdin = false, killed = false }
			local child = {
				pid = 1000 + #fake.spawns,
				write = function(_, data: string)
					rec.written[#rec.written + 1] = data
				end,
				close_stdin = function()
					rec.closedStdin = true
				end,
				kill = function()
					rec.killed = true
				end,
			}
			rec.child = child
			fake.spawns[#fake.spawns + 1] = rec
			return child
		end,
	},
	ui = ui,
	pane = {
		list = function(): { any }
			return fake.paneList
		end,
	},
	chrome = {
		widget = function(id: string, spec: any)
			fake.widgets[id] = spec
		end,
		refresh = function()
			fake.refreshCount += 1
		end,
		status = function(fn: any)
			fake.statusFns[#fake.statusFns + 1] = fn
		end,
	},
	block = {
		define = function(id: string, def: any)
			fake.blocks[id] = def
		end,
	},
	on = function(name: string, fn: any)
		fake.handlers[#fake.handlers + 1] = { name = name, fn = fn }
	end,
	command = function(def: any)
		fake.commands[#fake.commands + 1] = def
	end,
	route = {
		open = function(fn: any)
			fake.routeOpen[#fake.routeOpen + 1] = fn
		end,
		link = function(fn: any)
			fake.routeLink[#fake.routeLink + 1] = fn
		end,
	},
}

-- Fires every subscribed handler of `name` with the given arguments; returns the first non-nil return.
function fake.fire(name: string, ...): any
	local out = nil
	for _, h in fake.handlers do
		if h.name == name then
			local r = h.fn(...)
			if out == nil and r ~= nil then
				out = r
			end
		end
	end
	return out
end

-- A fake BlockCx for the host half: render/save/frame/toast/open are recorded on the
-- returned record (rec.cx is the cx, rec.opens the cx:open targets).
function fake.cx(opts: any): any
	opts = opts or {}
	local rec: any = { opens = {}, frames = {}, toasts = {}, renders = 0, saves = 0 }
	local cx = {
		pane = opts.pane or 1,
		cwd = opts.cwd or "/tmp",
		cols = opts.cols or 120,
		rows = opts.rows or 40,
		render = function()
			rec.renders += 1
		end,
		save = function()
			rec.saves += 1
		end,
		frame = function(_self: any, ops: any)
			rec.frames[#rec.frames + 1] = ops
		end,
		open = function(_self: any, target: string, o: any)
			rec.opens[#rec.opens + 1] = { target = target, opts = o }
		end,
		toast = function(_self: any, level: string, text: string, sub: string?)
			rec.toasts[#rec.toasts + 1] = { level = level, text = text, sub = sub }
		end,
		copy = function() end,
		exit = function() end,
		blob = function() return "blob" end,
		status = function() end,
	}
	rec.cx = cx
	return rec
end

-- A fake WindowCx for the window half's route and command tests: hosts, sessions,
-- session.pane, session.tab_of, session.sessions, layout and toast calls are recorded
-- in the returned record's `calls` as { kind = "hosts.switch", args = { ... } } (self
-- dropped); fake.cxRecords mirrors them. `opts.paneInfos` maps pane id -> { pane,
-- parked, tab } for per-pane session answers; `opts.paneInfo` answers every pane.
function fake.windowCx(opts: any): any
	opts = opts or {}
	local out: any = { calls = {} }
	local function track(kind: string, fn: any)
		return function(...)
			local args = {}
			for i = 2, select("#", ...) do
				args[i - 1] = select(i, ...)
			end
			out.calls[#out.calls + 1] = { kind = kind, args = args }
			fake.cxRecords[#fake.cxRecords + 1] = out.calls[#out.calls]
			if fn ~= nil then
				return fn(...)
			end
		end
	end
	local cx = {
		session = {
			focused = track("session.focused", function()
				return opts.focused
			end),
			pane = track("session.pane", function(_, pane: number)
				if opts.paneInfos ~= nil then
					return opts.paneInfos[pane]
				end
				return opts.paneInfo
			end),
			tab_of = track("session.tab_of", function(_, pane: number)
				local info = if opts.paneInfos ~= nil then opts.paneInfos[pane] else opts.paneInfo
				if info ~= nil and not info.parked then
					return info.tab
				end
				return nil
			end),
			sessions = track("session.sessions", function() return opts.sessions or {} end),
			panes = track("session.panes", function() return opts.panes or {} end),
			event = track("session.event"),
		},
		sessions = {
			current = track("sessions.current", function() return opts.currentSession end),
			switch = track("sessions.switch"),
			list = function() return opts.sessions or {} end,
		},
		hosts = {
			list = track("hosts.list", function() return opts.hosts or {} end),
			current = track("hosts.current", function() return if opts.hosts ~= nil and #opts.hosts > 0 then opts.hosts[1] else nil end),
			switch = track("hosts.switch"),
			terminal = track("hosts.terminal", function() return opts.terminalPane or 9 end),
		},
		layout = {
			focus = track("layout.focus"),
			unpark = track("layout.unpark", function() return true end),
		},
	}
	cx.open = track("open")
	cx.toast = track("toast")
	cx.new_block = track("new_block", function()
		return opts.newBlockPane
	end)
	cx.prompt = track("prompt", function(_, promptOpts: any)
		local entry: any = { opts = promptOpts, nextFn = nil }
		fake.prompts[#fake.prompts + 1] = entry
		return {
			next = function(_self: any, fn: any)
				entry.nextFn = fn
			end,
		}
	end)
	out.cx = cx
	return out
end

tern = fake.tern
fake_tern = fake
