-- Unit tests for lib/textfield.luau (U17): insert, backspace, delete, movement,
-- home/end and one-line paste, including CJK and multi-byte text.
local textfield = require("textfield")

local f = textfield.new()
assert(f.text == "" and f.cur == 0, "new field is empty")

assert(textfield.insert(f, "hello") == true, "insert changes the field")
assert(f.text == "hello" and f.cur == 5, "insert appends at the cursor")
assert(textfield.insert(f, "") == false, "empty insert is a no-op")

assert(textfield.backspace(f) == true, "backspace removes a byte")
assert(f.text == "hell" and f.cur == 4, "backspace result")
assert(textfield.backspace(f) and textfield.backspace(f) and textfield.backspace(f) and textfield.backspace(f),
	"backspace to empty")
assert(f.text == "" and f.cur == 0, "empty after backspaces")
assert(textfield.backspace(f) == false, "backspace at 0 is a no-op")

-- CJK: each codepoint is one step, whatever its byte width.
local cjk = textfield.new()
textfield.insert(cjk, "你好")
assert(cjk.text == "你好" and cjk.cur == 6, "CJK insert: " .. cjk.text)
assert(textfield.backspace(cjk) == true, "CJK backspace")
assert(cjk.text == "你" and cjk.cur == 3, "CJK backspace lands on the boundary")
assert(textfield.left(cjk) == true and cjk.cur == 0, "left moves to the start")
assert(textfield.right(cjk) and cjk.cur == 3, "right moves one codepoint")
assert(textfield.left(cjk) and cjk.cur == 0, "left again")
assert(textfield.delete(cjk) == true, "CJK delete")
assert(cjk.text == "" and cjk.cur == 0, "delete removes the whole codepoint")

-- Movement and home/end.
local m = textfield.new("abc")
assert(m.cur == 3, "new text puts the cursor at the end")
assert(textfield.left(m) and m.cur == 2, "left")
assert(textfield.line_start(m) and m.cur == 0, "line_start (home)")
assert(textfield.left(m) == false, "left at 0 is a no-op")
assert(textfield.right(m) and m.cur == 1, "right")
assert(textfield.line_end(m) and m.cur == 3, "line_end (end)")

-- Delete at the cursor.
local d = textfield.new("axc")
d.cur = 1
assert(textfield.delete(d) == true, "delete")
assert(d.text == "ac" and d.cur == 1, "delete removes the codepoint after the cursor")
assert(textfield.line_end(d) and d.cur == 2, "line_end")
assert(textfield.delete(d) == false, "delete at the end is a no-op")

-- Paste folds newlines into spaces (single-line composer).
local p = textfield.new("a")
p.cur = 1
assert(textfield.paste(p, "b\nc") == true, "paste inserts")
assert(p.text == "ab c" and p.cur == 4, "paste newlines become spaces: " .. p.text)
assert(textfield.paste(p, "") == false, "empty paste is a no-op")
local p2 = textfield.new()
textfield.paste(p2, "x\r\ny\ry")
assert(p2.text == "x y y", "CR and CRLF fold: " .. p2.text)

-- Paste keeps multi-byte text intact and the cursor follows it.
local p3 = textfield.new()
assert(textfield.paste(p3, "🎉你好") == true, "emoji paste")
assert(p3.text == "🎉你好", "emoji paste text")
assert(p3.cur == #p3.text, "cursor at the end")
assert(textfield.utf16(p3) == 4, "utf16 counts the emoji as 2 units: " .. textfield.utf16(p3))

-- set replaces and moves the cursor to the end.
local s = textfield.new("old")
textfield.set(s, "new text")
assert(s.text == "new text" and s.cur == 8, "set replaces")

-- Insert at a middle cursor splits the text.
local mid = textfield.new("ac")
mid.cur = 1
assert(textfield.insert(mid, "b") == true, "middle insert")
assert(mid.text == "abc" and mid.cur == 2, "middle insert result")
print("PASS textfield insert, backspace, delete, movement, paste (CJK, emoji, newlines)")