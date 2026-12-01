# The agent probe: one JSON object for one watched pane. `inbox agent probe` runs it as
# `bash -c "$(cat probe.sh)" probe MUX PANE RESULT WANT EVENTS`, locally or over ssh where the pane lives. It never writes.
# `$HOME/.local/bin` and `$HOME/.bun/bin` hold tern and omp on hosts where they are installed per user.
# WANT=1 adds `kind` and `tail` (gzip, base64 -w0): from the whole omp session, its newest assistant lines that carry
# text and its newest todo result (a long tool-only run cannot push them out), else the pane text.
# EVENTS=1 (`inbox agent add`) adds `events`: how many lines of this host's agent-events.jsonl the pane's omp session
# wrote, 0 when the pane has no session file or no reporter ever wrote for it.
# RESULT is a path. The file read is the newest `RESULT*.md` in its directory: a run directory belongs to one watch,
# so two watches must not share one. None means no result.
# tern and tmux also say which process in the pane is the agent (`agent_pid`, 0 when the pane holds only shells)
# and where it runs (`cwd`). `ask` is the session's last assistant line when that line is an `ask` call still pending.
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
mux=$1 pane=$2 result=$3 want=$4 count=$5
# `cap` is the one capture per run. `printf x` keeps its trailing newlines, so the hash matches the old pipe.
alive=false agent= state= session= text= cap= mux_error= agent_pid=0
# The agent under process $1: among it and every descendant (nearest first), the one that holds a session jsonl,
# else the first whose command is not a shell. `bash -lc "omp …"` leaves bash in front and omp as its child.
find_agent() {
	[ -n "$1" ] || return 0
	[ -d "/proc/$1" ] || return 0
	has_children=false
	for f in /proc/"$1"/task/*/children; do
		[ -r "$f" ] && { has_children=true; break; }
	done
	if [ "$has_children" = true ]; then
		queue=$1 seen=" $1 "
		while [ -n "$queue" ]; do
			next=
			for p in $queue; do
				s=$(ls -l /proc/$p/fd 2>/dev/null | grep -oE '/[^ ]*/sessions/[^/ ]+/[^/ ]+\.jsonl$' | head -1)
				c=$(cat /proc/$p/comm 2>/dev/null)
				if [ -n "$s" ]; then session=$s agent=$c agent_pid=$p; return 0; fi
				case $c in ''|bash|sh|zsh|fish|dash|ksh) ;; *) [ "$agent_pid" = 0 ] && agent=$c agent_pid=$p ;; esac
				for f in /proc/"$p"/task/*/children; do
					[ -r "$f" ] || continue
					{ kids=$(<"$f"); } 2>/dev/null || true
					for k in $kids; do
						case $seen in *" $k "*) ;; *) seen="$seen$k " next="$next $k" ;; esac
					done
				done
			done
			queue=$next
		done
		return 0
	fi
	for p in $(ps -eo pid=,ppid= | awk -v root="$1" '
		{ kids[$2, ++cnt[$2]] = $1 }
		END { q[1] = root; seen[root] = 1; head = 1; tail = 1
		      while (head <= tail) { p = q[head++]; print p; n = cnt[p]
		        for (i = 1; i <= n; i++) { c = kids[p, i]; if (!seen[c]++) q[++tail] = c } } }'); do
		s=$(ls -l /proc/$p/fd 2>/dev/null | grep -oE '/[^ ]*/sessions/[^/ ]+/[^/ ]+\.jsonl$' | head -1)
		c=$(cat /proc/$p/comm 2>/dev/null)
		if [ -n "$s" ]; then session=$s agent=$c agent_pid=$p; break; fi
		case $c in ''|bash|sh|zsh|fish|dash|ksh) ;; *) [ "$agent_pid" = 0 ] && agent=$c agent_pid=$p ;; esac
	done
}
run_mux() {
	tmp=$(mktemp)
	"$@" >"$tmp" 2>&1
	mux_status=$?
	mux_output=$(cat "$tmp"; printf x)
	mux_output=${mux_output%x}
	rm -f "$tmp"
	if [ "$mux_status" -eq 127 ]; then add_error "$mux_output"; mux_status=2
	elif [ "$mux_status" -ne 0 ] && missing_target "$mux" "$mux_output"; then mux_status=1
	elif [ "$mux_status" -ne 0 ]; then add_error "$mux_output"; mux_status=2
	else mux_status=0; fi
	return "$mux_status"
}
# Every failed mux command is kept: a later capture failure must not hide the query's error.
add_error() { mux_error=${mux_error:+$mux_error
}$1; }
# A capture that fails: an operational error stays an error; a target gone since the query means not alive.
capture_failed() {
	if [ "$mux_status" -eq 2 ]; then alive=error
	elif [ "$alive" != error ]; then alive=false; fi
}
missing_target() {
	mux=$1; text=$2
	case $mux in
		tern) case $text in *"no block is called"*|*"no window has key"*) return 0 ;; esac ;;
		hc) case $text in *'"kind":"not_found"'*) return 0 ;; esac ;;
		herdr) case $text in *agent_not_found*|*pane_not_found*) return 0 ;; esac ;;
		tmux) case $text in *"can't find pane"*|*"can't find window"*|*"can't find session"*) return 0 ;; esac ;;
	esac
	return 1
}
capture_mux() {
	tmp=$(mktemp)
	"$@" >"$tmp" 2>&1
	mux_status=$?
	value=$(cat "$tmp"; printf x)
	value=${value%x}
	rm -f "$tmp"
	if [ "$mux_status" -eq 127 ]; then add_error "$value"; mux_status=2
	elif [ "$mux_status" -ne 0 ] && missing_target "$mux" "$value"; then mux_status=1
	elif [ "$mux_status" -ne 0 ]; then add_error "$value"; mux_status=2; fi
}
case $mux in
tern)
  win_args=() info=
  if run_mux tern process "$pane" --json; then info=$mux_output alive=true
  elif [ "$mux_status" -eq 2 ]; then alive=error
  else
    # A moved pane's processes can keep a stale (empty or old) window key, so the pane's own keys are tried first, then
    # every key any process on the host carries. Each distinct key is tried once.
    declare -A seen_windows=()
    window_keys=()
    while IFS= read -r -d '' env_file; do
      while IFS= read -r -d '' entry; do
        case $entry in TERN_WINDOW_KEY=?*) window_keys+=("${entry#TERN_WINDOW_KEY=}") ;; esac
      done 2>/dev/null < "$env_file"
    done < <(grep -alZzxF -- "TERN_PANE=$pane" /proc/[0-9]*/environ 2>/dev/null)
    while IFS= read -r -d '' entry; do window_keys+=("${entry#TERN_WINDOW_KEY=}"); done < <(grep -aozh '^TERN_WINDOW_KEY=..*' /proc/[0-9]*/environ 2>/dev/null)
    for window in "${window_keys[@]}"; do
      [ -n "${seen_windows[$window]+x}" ] && continue
      seen_windows[$window]=1
      if run_mux tern process --window "$window" "$pane" --json; then
        info=$mux_output alive=true win_args=(--window "$window")
        break
      elif [ "$mux_status" -eq 2 ]; then alive=error; break; fi
    done
  fi
  pid=$(printf '%s' "$info" | sed -n 's/.*"foreground": *{ *"pid": *\([0-9]*\).*/\1/p' | head -1)
  [ -z "$pid" ] && pid=$(printf '%s' "$info" | tr -d '\n' | sed -n 's/.*"foreground": *{[^}]*"pid": *\([0-9]*\).*/\1/p')
  find_agent "$pid"
  capture_mux tern capture "${win_args[@]}" "$pane"; [ "$mux_status" -eq 0 ] && cap=$value || { capture_failed; cap=; }
  text=$(printf '%s' "$cap" | md5sum | cut -c1-16) ;;
herdr)
  if run_mux herdr agent get "$pane"; then info=$mux_output alive=true
  elif [ $? -eq 2 ]; then alive=error; fi
  state=$(printf '%s' "$info" | tr -d '\n' | sed -n 's/.*"agent_status": *"\([a-z]*\)".*/\1/p')
  capture_mux herdr agent read "$pane"; [ "$mux_status" -eq 0 ] && cap=$value || { capture_failed; cap=; }
  text=$(printf '%s' "$cap" | md5sum | cut -c1-16) ;;
hc)
  # `hc get` exits non-zero for an unknown terminal; a finished one stays listed with state != live.
  run_mux hc get "$pane"
  info=$mux_output
  [ "$mux_status" -eq 0 ] && printf '%s' "$info" | tr -d '\n' | grep -q '"state": *"live"' && alive=true
  [ "$mux_status" -eq 2 ] && alive=error
  state=$(printf '%s' "$info" | tr -d '\n' | sed -n 's/.*"status": *{[^}]*"state": *"\([a-z]*\)".*/\1/p')
  # hc's blocked = waiting on a question; working/done map onto herdr's working/idle.
  [ "$state" = done ] && state=idle
  run_mux hc read "$pane"
  [ "$mux_status" -eq 0 ] && cap=$(printf %s "$mux_output" | tail -c 20000) || { capture_failed; cap=; }
  text=$(printf '%s' "$cap" | md5sum | cut -c1-16) ;;
tmux)
  capture_mux tmux display-message -p -t "$pane" '#{pane_dead} #{pane_pid}'
  if [ "$mux_status" -eq 0 ]; then
    case $value in "0 "*|0) alive=true ;; esac
    find_agent "$(printf %s "$value" | sed -n 's/^[01] \([0-9][0-9]*\).*/\1/p')"
  elif [ "$mux_status" -eq 2 ]; then alive=error; fi
  [ -z "$agent" ] && agent=$(run_mux tmux display-message -p -t "$pane" '#{pane_current_command}' >/dev/null || true; printf '%s' "$mux_output")
  capture_mux tmux capture-pane -p -t "$pane"; [ "$mux_status" -eq 0 ] && cap=$value || { capture_failed; cap=; }
  text=$(printf '%s' "$cap" | md5sum | cut -c1-16) ;;
esac
[ "$alive" = error ] && { printf 'probe command failed: %s\n' "$mux_error" >&2; exit 1; }
smtime=0 waiting=false ask64= pending_jobs=0
if [ -n "$session" ]; then
  smtime=$(stat -c %Y "$session" 2>/dev/null || echo 0)
  # Async jobs the session still waits on, from the newest 2 MB only (big jsonl files): a spawn pushed out
  # of that window by newer activity is treated as settled, and a long-running job over a quiet session
  # stays inside it, because the window is bytes of activity, not time. The window's first line may be cut
  # mid-record; a suffix of a real line never forms a new match, so it is skipped whole.
  # A job settles by any of three records, and omp writes only the one that happened: delivered into the
  # session (custom_message async-result, details.jobs[].jobId), collected by the wait tool (details.op wait,
  # jobs[] entries with a non-running status), or cancelled (details.proc op cancel). Process records in
  # order: bg_N ids are reused after resume, and jobs die with the process at session_exit. Quoted text
  # inside content strings escapes its quotes, so these shapes only match real structure.
  cut=no
  [ "$(stat -c %s "$session" 2>/dev/null || echo 0)" -gt 2000000 ] && cut=yes
  pending_jobs=$(tail -c 2000000 "$session" | awk -v cut="$cut" '
    cut == "yes" && NR == 1 { next }
    /"message":\{"role":"toolResult"/ && match($0, /"async":\{[^}]*\}/) {
      async = substr($0, RSTART, RLENGTH)
      if (async ~ /"state":"running"/) {
        if (match(async, /"jobId":"[^"]+"/)) {
          value = substr(async, RSTART, RLENGTH); sub(/^"jobId":"/, "", value); sub(/"$/, "", value)
          running[value] = 1
        }
        # Multi-agent `task` calls put only the first job in `details.async`; every spawned job is in `details.progress[]`.
        if (match($0, /"progress":\[/)) {
          rest = substr($0, RSTART)
          while (match(rest, /\{"index":[0-9]+,"id":"[^"]+"/)) {
            value = substr(rest, RSTART, RLENGTH); sub(/^.*"id":"/, "", value); sub(/"$/, "", value)
            running[value] = 1; rest = substr(rest, RSTART + RLENGTH)
          }
        }
      }
    }
    /"message":\{"role":"toolResult"/ && (match($0, /"op":"wait"/) || match($0, /"op":"cancel"/)) {
      rest = $0
      while (match(rest, /"id":"[^"]+","type":"[^"]*","status":"[^"]+"/)) {
        entry = substr(rest, RSTART, RLENGTH); rest = substr(rest, RSTART + RLENGTH)
        if (entry !~ /"status":"running"/) {
          sub(/^"id":"/, "", entry); sub(/","type":.*/, "", entry)
          delete running[entry]
        }
      }
      if (match($0, /"cancelled":\[[^]]*\]/)) {
        rest = substr($0, RSTART, RLENGTH)
        while (match(rest, /"id":"[^"]+"/)) {
          value = substr(rest, RSTART, RLENGTH); sub(/^"id":"/, "", value); sub(/"$/, "", value)
          delete running[value]; rest = substr(rest, RSTART + RLENGTH)
        }
      }
    }
    /"type":"custom_message"/ && /"customType":"async-result"/ && match($0, /"jobs":\[/) {
      rest = substr($0, RSTART)
      while (match(rest, /"jobId":"[^"]+"/)) {
        value = substr(rest, RSTART, RLENGTH); sub(/^"jobId":"/, "", value); sub(/"$/, "", value)
        delete running[value]; rest = substr(rest, RSTART + RLENGTH)
      }
    }
    /"type":"custom"/ && /"customType":"session_exit"/ { for (id in running) delete running[id] }
    END { count = 0; for (id in running) count++; print count }
  ') || { printf 'cannot read async jobs from %s\n' "$session" >&2; exit 1; }
  # omp waits for input when its last message is an assistant turn that ended (not a tool call).
  last=$(tail -c 200000 "$session" | grep '"message":{"role":"' | tail -1)
  case $last in
    *'"role":"assistant"'*)
      case $last in
        *'"stopReason":"toolUse"'*) case $last in *'"name":"ask","arguments":'*) [ -z "$state" ] && state=blocked; ask64=$(printf '%s' "$last" | gzip -c | base64 -w0) ;; esac ;;
        *'"stopReason":"'*) waiting=true ;;
      esac ;;
  esac
fi
rmtime=0 rstatus= ropen= ropen_text= rverified= rquestions=false rfile= rhash= rretro=false
if [ -n "$result" ]; then
  rdir=$(dirname "$result")
  # Newest by mtime. A run directory belongs to one watch, so the newest RESULT*.md is this watch's.
  rfile=$(ls -t "$rdir"/RESULT*.md 2>/dev/null | head -1)
fi
if [ -n "$rfile" ] && [ -f "$rfile" ]; then
  rmtime=$(stat -c %Y "$rfile")
  rhash=$(sha256sum "$rfile" | cut -c1-16)
  if tr -d '\r' < "$rfile" | grep -qE '^##[[:space:]]+Retro([^a-zA-Z0-9_]|$)'; then rretro=true; fi
  # The contract block is the last one that carries a status line: a later bare `Result` heading in the body
  # (prose, not the contract) must not replace it.
  block=$(tr -d '\r' < "$rfile" | awk '
    function keep() { if (tolower(buf) ~ /(^|\n)[ \t]*([-*] )?[*`]*status[*`]*:/) last = buf }
    tolower($0) ~ /^[[:space:]]*result[[:space:]]*$/ { keep(); buf = ""; next }
    { buf = buf $0 "\n" }
    END { keep(); printf "%s", last }')
  # Only the contract's own status template contains `|`. Open text may contain one.
  rstatus=$(printf '%s\n' "$block" | sed -n '/^ *\([-*] \)\?\(\*\*status\(\*\*:\?\|:\*\*\)\|`status`:\|`status:`\|status:\) .*|/!s/^ *\([-*] \)\?\(\*\*status\(\*\*:\?\|:\*\*\)\|`status`:\|`status:`\|status:\) *\([a-z_][a-z_]*\).*/\4/p' | tail -1)
  ropen_text=$(printf '%s\n' "$block" | sed -n 's/^ *\([-*] \)\?\(\*\*open\(\*\*:\?\|:\*\*\)\|`open`:\|`open:`\|open:\) *\(.*\)/\4/p' | tail -1)
  rverified=$(printf '%s\n' "$block" | sed -n 's/^ *\([-*] \)\?\(\*\*verified\(\*\*:\?\|:\*\*\)\|`verified`:\|`verified:`\|verified:\) *\(.*\)/\4/p' | tail -1)
  ropen=$(printf '%s' "$ropen_text" | md5sum | cut -c1-16)
fi
extra=
case $mux in tern|tmux)
  cwd=
  [ "$agent_pid" != 0 ] && cwd=$(readlink "/proc/$agent_pid/cwd" 2>/dev/null)
  extra=",\"agent_pid\":$agent_pid,\"cwd\":\"$(printf %s "$cwd" | base64 -w0)\"" ;;
esac
if [ "$count" = 1 ]; then
  events=0
  log=${WAYNE_INBOX_DIR:-$HOME/.wayne/inbox}/agent-events.jsonl
  # The session id is the part of the file name after the last `_`, as the reporter sends it.
  sid=${session##*/} sid=${sid%.jsonl} sid=${sid##*_}
  [ -n "$sid" ] && [ -f "$log" ] && events=$(grep -cF "\"session\":\"$sid\"" "$log")
  extra="$extra,\"events\":$events"
fi
# The newest assistant line that carries a text item, from the same 200 KB tail the wait check reads.
last64=
if [ -n "$session" ]; then
  last64=$(tail -c 200000 "$session" | awk '
    /"message":\{"role":"assistant"/ && /"type":"text"/ { line = $0 }
    END { printf "%s", line }' | gzip -c | base64 -w0)
fi
if [ "$want" = 1 ]; then
  if [ -n "$session" ]; then
    kind=jsonl
    # JSON escapes quotes inside strings, so a bare `"type":"text"` is a real content item, never quoted text.
    tail64=$( { grep -F '"message":{"role":"assistant"' "$session" | grep -F '"type":"text"' | tail -n 20
                grep -F '"message":{"role":"toolResult"' "$session" | grep -F '"toolName":"todo"' | tail -n 1; } | gzip -c | base64 -w0)
  else kind=pane; tail64=$(printf '%s' "$cap" | gzip -c | base64 -w0); fi
  extra="$extra,\"kind\":\"$kind\",\"tail\":\"$tail64\""
fi
b64() { printf %s "$1" | base64 -w0; }
printf '{"alive":%s,"agent":"%s","state":"%s","session":"%s","smtime":%s,"waiting":%s,"pending_jobs":%s,"text":"%s","rmtime":%s,"rfile":"%s","rhash":"%s","rstatus":"%s","rretro":%s,"ropen":"%s","ropen_text":"%s","rverified":"%s","rquestions":%s,"last":"%s","ask":"%s","now":%s%s}\n' \
  "$alive" "$(b64 "$agent")" "$(b64 "$state")" "$(b64 "$session")" "$smtime" "$waiting" "$pending_jobs" "$text" "$rmtime" "$(b64 "$rfile")" "$rhash" "$(b64 "$rstatus")" "$rretro" "$ropen" "$(b64 "$ropen_text")" "$(b64 "$rverified")" "$rquestions" "$last64" "$ask64" "$(date +%s)" "$extra"
