--!strict
-- A program-owned text field for the board block's composer: text plus a byte cursor
-- kept on UTF-8 boundaries. Adapted from the scheduler plugin's field; single-line
-- editing only (insert, backspace, delete, left/right, home/end, paste). Every mutator
-- returns true when the text or the cursor changed.

local textfield = {}

export type Field = { text: string, cur: number }

-- True when byte `i` (1-based) is a UTF-8 continuation byte.
local function is_cont(s: string, i: number): boolean
	local b = string.byte(s, i)
	return b ~= nil and b >= 0x80 and b < 0xC0
end

-- Cursor (byte offset) of the codepoint boundary before `cur`.
local function prev_boundary(s: string, cur: number): number
	if cur <= 0 then
		return 0
	end
	local i = cur -- 1-based index of the byte just before the cursor
	while i > 1 and is_cont(s, i) do
		i -= 1
	end
	return i - 1
end

-- Cursor (byte offset) of the codepoint boundary after `cur`.
local function next_boundary(s: string, cur: number): number
	local n = #s
	if cur >= n then
		return n
	end
	local i = cur + 2 -- 1-based index of the byte after the one at the cursor
	while i <= n and is_cont(s, i) do
		i += 1
	end
	return i - 1
end

local function set(f: Field, text: string, cur: number): boolean
	if f.text == text and f.cur == cur then
		return false
	end
	f.text = text
	f.cur = cur
	return true
end

function textfield.new(text: string?): Field
	local t = text or ""
	return { text = t, cur = #t }
end

function textfield.insert(f: Field, s: string): boolean
	if s == "" then
		return false
	end
	local t = f.text
	return set(f, string.sub(t, 1, f.cur) .. s .. string.sub(t, f.cur + 1), f.cur + #s)
end

function textfield.backspace(f: Field): boolean
	if f.cur <= 0 then
		return false
	end
	local p = prev_boundary(f.text, f.cur)
	return set(f, string.sub(f.text, 1, p) .. string.sub(f.text, f.cur + 1), p)
end

function textfield.delete(f: Field): boolean
	if f.cur >= #f.text then
		return false
	end
	local n = next_boundary(f.text, f.cur)
	return set(f, string.sub(f.text, 1, f.cur) .. string.sub(f.text, n + 1), f.cur)
end

function textfield.left(f: Field): boolean
	return set(f, f.text, prev_boundary(f.text, f.cur))
end

function textfield.right(f: Field): boolean
	return set(f, f.text, next_boundary(f.text, f.cur))
end

function textfield.line_start(f: Field): boolean
	return set(f, f.text, 0)
end

function textfield.line_end(f: Field): boolean
	return set(f, f.text, #f.text)
end

-- Replaces the text and puts the cursor at the end.
function textfield.set(f: Field, text: string)
	f.text = text
	f.cur = #text
end

-- Pastes one line of text: newlines and carriage returns become spaces.
function textfield.paste(f: Field, s: string): boolean
	if s == "" then
		return false
	end
	local t = string.gsub(s, "\r\n", " ")
	t = string.gsub(t, "[\r\n]", " ")
	return textfield.insert(f, t)
end

-- The cursor in UTF-16 code units (codepoints above 0xFFFF, 4-byte UTF-8, count 2).
function textfield.utf16(f: Field): number
	local s = f.text
	local n = 0
	for i = 1, f.cur do
		local b = string.byte(s, i) :: number
		if b < 0x80 or b >= 0xC0 then
			n += if b >= 0xF0 then 2 else 1
		end
	end
	return n
end

return textfield