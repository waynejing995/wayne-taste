module

public import Veil

set_option veil.smt.trust false

/-!
Multi-node, multi-message delivery of the peer-mesh hub (code: hub.ts, store.ts, extensions/peer-mesh.ts; design.md
sections `### Hub transport`, `### Store`, `### Extension`, `## Failure and concurrency`).

Threat model: all actors are trusted machines sharing one token; unauthenticated sockets never
reach these actions (`auth_fail_closed` in the Lean core model). Each message has one recipient
`dst`; one live omp process per address (OBL-CALLER-01, D21). Channels are per recipient
socket. One boolean per frame kind and message suffices because the hub sends at most one
`deliver` per message per socket epoch (D20; `connect` resets the socket); `chAck m := *`
over-approximates repeated acks (APX-04). The deliver handler is asynchronous
(`extensions/peer-mesh.ts::deliver`): it starts a `sendUserMessage` call, other frames are read
while calls are in flight (`window`, the `injecting` set), and a call settles later (`mark` or
`injectFails`). `injected` counts a call when it starts; a call that fails restores the counts
saved at its start (`injectedBefore`, `twiceBefore`), since it queued nothing (OBL-OMP-01).
FIFO order between a message's `deliver` and its later `acked` is the guard `¬ chDel m` on
`recvAcked` (OBL-NET-01; the Lean core model `Sorted` proves the order is deliver-before-acked).
-/

veil module PeerMeshDelivery

type node
type msg

immutable function dst : msg → node

-- SQLite `messages` row (durable)
relation stored (m : msg) : Bool
relation queued (m : msg) : Bool
relation delivered (m : msg) : Bool
relation expired (m : msg) : Bool
-- hub socket map (volatile)
relation connected (n : node) : Bool
-- frames on the recipient's socket (volatile)
relation chDel (m : msg) : Bool
relation chAck (m : msg) : Bool
relation chAcked (m : msg) : Bool
-- receiver set: in memory (volatile) and in its file (durable, per address)
relation mem (m : msg) : Bool
relation pending (m : msg) : Bool
-- a `sendUserMessage` call in flight, the id is in `injecting` (volatile)
relation window (m : msg) : Bool
-- ghosts
relation injected (m : msg) : Bool
relation injectedTwice (m : msg) : Bool
relation crashedUnsafe (m : msg) : Bool
relation injectedBefore (m : msg) : Bool
relation twiceBefore (m : msg) : Bool

#gen_state

after_init {
  stored M := false
  queued M := false
  delivered M := false
  expired M := false
  connected N := false
  chDel M := false
  chAck M := false
  chAcked M := false
  mem M := false
  pending M := false
  window M := false
  injected M := false
  injectedTwice M := false
  crashedUnsafe M := false
  injectedBefore M := false
  twiceBefore M := false
}

-- `### Store` + `### Hub transport` (D20): a duplicate msg_id writes and pushes nothing, so only
-- a fresh id is an action.
action send (m : msg) {
  require ¬ stored m
  stored m := true
  queued m := true
  if connected (dst m) then
    chDel m := true
}

-- `### Hub transport`: hello registers the socket, then every queued row is delivered;
-- `### Extension`: on welcome the client acks every id in its receiver set.
action connect (n : node) {
  require ¬ connected n
  connected n := true
  chDel M := if dst M = n then queued M else chDel M
  chAck M := if dst M = n then mem M else chAck M
  chAcked M := if dst M = n then false else chAcked M
}

action disconnect (n : node) {
  connected n := false
  chDel M := if dst M = n then false else chDel M
  chAck M := if dst M = n then false else chAck M
  chAcked M := if dst M = n then false else chAcked M
}

-- SIGTERM: every socket closes with 1012; SQLite and receiver files survive.
action hubRestart {
  connected N := false
  chDel M := false
  chAck M := false
  chAcked M := false
}

-- `extensions/peer-mesh.ts::deliver`: a known id is acked, an id in flight is dropped, any
-- other id starts a `sendUserMessage` call.
action recvDeliver (m : msg) {
  require chDel m
  chDel m := false
  if mem m then
    chAck m := true
  else
    if ¬ window m then
      injectedBefore m := injected m
      twiceBefore m := injectedTwice m
      if injected m then
        injectedTwice m := true
      injected m := true
      window m := true
}

-- `deliver` catch: the call threw or rejected and queued nothing (OBL-OMP-01): nothing
-- recorded, nothing acked.
action injectFails (m : msg) {
  require window m
  window m := false
  injected m := injectedBefore m
  injectedTwice m := twiceBefore m
}

-- `deliver` after the call resolved: memory, then the file (which may fail), then ack.
action mark (m : msg) (fileOk : Bool) {
  require window m
  window m := false
  mem m := true
  if fileOk then
    pending m := true
  if connected (dst m) then
    chAck m := true
}

-- `### Store`: ack sets delivered only from queued; the hub always answers `acked`.
action hubAck (m : msg) {
  require chAck m
  chAck m := *
  if queued m then
    queued m := false
    delivered m := true
  chAcked m := true
}

action recvAcked (m : msg) {
  require chAcked m
  require ¬ chDel m
  chAcked m := false
  mem m := false
  pending m := false
}

-- The recipient's omp process dies or shuts down (no frame is read after `session_shutdown`);
-- on restart it reloads the receiver set from the file.
action crash (n : node) {
  crashedUnsafe M := if dst M = n ∧ (window M ∨ (mem M ∧ ¬ pending M)) then true else crashedUnsafe M
  window M := if dst M = n then false else window M
  mem M := if dst M = n then pending M else mem M
  connected n := false
  chDel M := if dst M = n then false else chDel M
  chAck M := if dst M = n then false else chAck M
  chAcked M := if dst M = n then false else chAcked M
}

action expire (m : msg) {
  require queued m
  queued m := false
  expired m := true
}

safety [no_duplicate_injection] injectedTwice M → crashedUnsafe M
safety [delivered_was_injected] delivered M → injected M
safety [accepted_row_kept] stored M → (queued M ∨ delivered M ∨ expired M)

invariant [row_states] (queued M → stored M ∧ ¬ delivered M ∧ ¬ expired M) ∧ (delivered M → stored M ∧ ¬ expired M) ∧ (expired M → stored M)
invariant [unstored_clean] ¬ stored M → (¬ injected M ∧ ¬ chDel M ∧ ¬ chAck M ∧ ¬ chAcked M ∧ ¬ mem M ∧ ¬ pending M ∧ ¬ window M)
invariant [window_fresh] window M → (injected M ∧ ¬ mem M ∧ ¬ pending M)
invariant [window_before] (window M ∧ (injectedBefore M ∨ twiceBefore M)) → crashedUnsafe M
invariant [window_first] (window M ∧ ¬ injectedBefore M) → (¬ delivered M ∧ ¬ chAck M)
invariant [pending_in_memory] pending M → mem M
invariant [mem_injected] mem M → injected M
invariant [ack_injected] chAck M → injected M
invariant [reinjection_guarded] (injected M ∧ ¬ window M ∧ ¬ mem M ∧ ¬ crashedUnsafe M) → (¬ queued M ∧ ¬ chDel M)
invariant [acked_settled] chAcked M → (stored M ∧ ¬ queued M)
invariant [frames_need_socket] (chDel M ∨ chAck M ∨ chAcked M) → connected (dst M)

#gen_spec

sat trace [initial_state] { }

-- Action traces under `veil.smt.trust false` stop with a cvc5 sort error in this Veil build;
-- non-vacuity of the actions comes from `#model_check` and from the executable traces of the
-- Lean core model (`Model.Tests`). Instance A sends each message to its own node; instance B
-- sends both messages to one node, which exercises two calls in flight in one process.

#model_check { node := Fin 2, msg := Fin 2 } { dst := fun m => if m.val = 0 then 0 else 1 }

#model_check { node := Fin 2, msg := Fin 2 } { dst := fun _ => 0 }

#check_invariants

end PeerMeshDelivery
