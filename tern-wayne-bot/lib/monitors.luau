--!strict
-- The Monitors tab table. Its own module so the host chunk stays inside the Luau
-- compiler's per-function register limit.

local model = require("./model")

local PHASE_TONE: { [string]: string } = {
	working = "accent",
	asking = "warning",
	idle = "muted",
	gone = "error",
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

local function firstLine(s: string): string
	return (string.match(s, "^([^\r\n]*)") or "")
end

local monitors = {}

-- One native table for the active sub-tab: Agents, PRs or Crons. Rows are numbered
-- from 1, which is what the block's selection and the open button report back.
function monitors.table(ui: any, tab: string, list: { any }, selected: string?, emptyText: string): Node
	local cols: { Col }
	local rows: { TableRow } = {}
	if tab == "prs" then
		cols = {
			{ id = "pr", head = "PR", mono = true, grow = 1, priority = 3, truncate = "end" },
			{ id = "owner", head = "Owner", priority = 2, truncate = "end" },
			{ id = "note", head = "Note", grow = 2, priority = 1, truncate = "end" },
			{ id = "state", head = "State", priority = 3 },
			{ id = "ci", head = "CI", priority = 3 },
			{ id = "review", head = "Review", priority = 2 },
			{ id = "open", head = "", align = "end", priority = 3 },
		}
		for i = 1, #list do
			local p = list[i]
			rows[i] = {
				id = tostring(i),
				title = p.repo .. "#" .. tostring(p.number),
				cells = {
					(string.match(p.repo, "[^/]+$") or p.repo) .. "#" .. tostring(p.number),
					if p.owner ~= nil and p.owner ~= "" then "@" .. p.owner else "",
					p.note or "",
					if p.prState ~= nil and p.prState ~= "" then { badge = { text = p.prState, tone = PILL_TONE[string.lower(p.prState)] or "muted" } } else "",
					if p.ciState ~= nil and p.ciState ~= "" then { badge = { text = model.prPill("ciState", p.ciState), tone = PILL_TONE[string.lower(p.ciState)] or "muted" } } else "",
					if p.reviewVerdict ~= nil and p.reviewVerdict ~= "" then { badge = { text = model.prPill("reviewVerdict", p.reviewVerdict), tone = PILL_TONE[string.lower(p.reviewVerdict)] or "muted" } } else "",
					{ button = { text = "↗", act = "mon-open", variant = "quiet" } },
				},
			}
		end
	elseif tab == "crons" then
		cols = {
			{ id = "job", head = "Job", mono = true, grow = 1, priority = 3 },
			{ id = "last", head = "Last Run", grow = 2, priority = 1, truncate = "end" },
			{ id = "next", head = "Next", align = "end", mono = true, priority = 3 },
		}
		for i = 1, #list do
			local c = list[i]
			rows[i] = {
				id = tostring(i),
				cells = {
					{ text = c.bot .. "/" .. c.job, dot = CRON_TONE[c.lastStatus] or "muted" },
					firstLine(c.lastDetail or ""),
					if type(c.next) == "string" then string.sub(c.next :: string, 12, 16) else "—",
				},
			}
		end
	else
		cols = {
			{ id = "agent", head = "Agent", mono = true, grow = 1, priority = 3, truncate = "end" },
			{ id = "host", head = "Host", priority = 2, truncate = "end" },
			{ id = "goal", head = "Goal", grow = 2, priority = 1, truncate = "end" },
			{ id = "status", head = "Status", align = "end", priority = 3 },
			{ id = "age", head = "Age", align = "end", mono = true, priority = 2 },
			{ id = "open", head = "", align = "end", priority = 3 },
		}
		for i = 1, #list do
			local a = list[i]
			local tone = PHASE_TONE[a.phase] or "muted"
			local host: { string } = {}
			if a.bot ~= nil and a.bot ~= "" then
				host[#host + 1] = a.bot
			end
			if a.host ~= nil and a.host ~= "" then
				host[#host + 1] = a.host
			end
			rows[i] = {
				id = tostring(i),
				cells = {
					{ text = a.name, dot = tone },
					table.concat(host, " · "),
					firstLine(a.goal or ""),
					{ text = a.phase, tone = tone },
					if a.phaseAt ~= nil then model.ago(a.phaseAt, os.time()) else "",
					{ button = { text = "↗", act = "mon-open", variant = "quiet" } },
				},
			}
		end
	end
	return ui.table(cols, rows, {
		selectable = true,
		selected = selected,
		empty = { ui.span(emptyText, "muted") },
	})
end

return monitors
