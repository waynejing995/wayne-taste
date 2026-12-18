import Model.Assembly.Main

namespace Model.Tests
open Model Model.Main

/-- A recipient online: send, inject, record, ack, acked. One injection; the row is delivered and
the receiver set is empty again. -/
theorem trace_round_trip :
    let s := runTrace init [.connect true, .send true, .clientRecv, .clientMark true, .hubRecvAck, .clientRecv]
    s.db = .delivered ∧ s.injections = 1 ∧ s.pending = false := by
  decide

/-- The ack is lost in a hub restart; after reconnect the row is delivered again and acked
without a second injection. -/
theorem trace_lost_ack_hub_restart_no_duplicate :
    let s := runTrace init [.connect true, .send true, .clientRecv, .clientMark true, .hubRestart,
      .connect true, .clientRecv, .hubRecvAck, .hubRecvAck, .clientRecv]
    s.injections = 1 ∧ s.db = .delivered := by
  decide

/-- D10 accepted cost: omp dies while the `sendUserMessage` call is in flight; the id is
injected again. -/
theorem trace_crash_in_window_duplicates :
    let s := runTrace init [.connect true, .send true, .clientRecv, .clientCrash, .connect true, .clientRecv,
      .clientMark true]
    s.injections = 2 ∧ s.crashes = 1 := by
  decide

/-- The call is in flight when the socket drops; the redelivery on the new socket is dropped,
and the settling call acks on the new socket. One injection, row delivered. -/
theorem trace_redelivery_in_flight_no_duplicate :
    let s := runTrace init [.connect true, .send true, .clientRecv, .disconnect, .connect true, .clientRecv,
      .clientMark true, .hubRecvAck]
    s.injections = 1 ∧ s.db = .delivered := by
  decide

/-- The call rejects asynchronously (OBL-OMP-01 holds: nothing queued): nothing is recorded or
acked, the row stays queued, and the next redelivery injects it once. -/
theorem trace_inject_fails_redelivered_once :
    let s := runTrace init [.connect true, .send true, .clientRecv, .clientInjectFails false, .disconnect,
      .connect true, .clientRecv, .clientMark true, .hubRecvAck]
    s.injections = 1 ∧ s.db = .delivered := by
  decide

/-- OBL-NET-01 violated: the acked frame overtakes the redelivered deliver frame. -/
theorem trace_reorder_duplicates :
    let s := runTrace init [.connect true, .send true, .clientRecv, .clientMark true, .disconnect,
      .connect true, .hubRecvAck, .clientRecvReordered, .clientRecv, .clientMark true]
    s.injections = 2 ∧ s.crashes = 0 := by
  decide

/-- A row queued for an offline recipient survives a hub restart and is delivered on connect. -/
theorem trace_queued_survives_restart :
    let s := runTrace init [.send true, .hubRestart, .connect true]
    s.db = .queued ∧ s.down = [.deliver] := by
  decide

/-- Ping-pong: seven replies each naming the previous row are stored with hops 0..6; the eighth
is refused. -/
theorem trace_pingpong_stops :
    let s := hrun MainVariant hinit
      [.insert 0 none none none, .insert 1 (some 0) none none, .insert 2 (some 1) none none, .insert 3 (some 2) none none,
       .insert 4 (some 3) none none, .insert 5 (some 4) none none, .insert 6 (some 5) none none, .insert 7 (some 6) none none]
    (s.rows 6).map (·.hop) = some 6 ∧ s.rows 7 = none := by
  decide

/-- The client's model omits reply_to; the chain parent still raises the hop. -/
theorem trace_implicit_chain :
    let s := hrun MainVariant hinit [.insert 0 none none none, .inject 0, .clientSend 1 none]
    (s.rows 1).map (·.hop) = some 1 := by
  decide

/-- A human prompt clears the chain parent: the next send starts at hop 0. -/
theorem trace_human_resets_chain :
    let s := hrun MainVariant hinit [.insert 0 none none none, .inject 0, .humanInput, .clientSend 1 none]
    (s.rows 1).map (·.hop) = some 0 := by
  decide

/-- D19: the file write fails after injection; the id stays in memory, the ack is sent, and a
hub restart before the ack commits redelivers without a second injection. -/
theorem trace_file_write_fails_no_duplicate :
    let s := runTrace init [.connect true, .send true, .clientRecv, .clientMark false, .hubRestart,
      .connect true, .clientRecv, .hubRecvAck, .hubRecvAck, .clientRecv]
    s.injections = 1 ∧ s.db = .delivered ∧ s.pending = false := by
  decide

/-- D19 accepted cost: the file write failed and omp died before the ack committed. -/
theorem trace_file_fail_then_crash_duplicates :
    let s := runTrace init [.connect true, .send true, .clientRecv, .clientMark false, .clientCrash,
      .connect true, .clientRecv, .clientMark true]
    s.injections = 2 ∧ s.crashes = 1 := by
  decide

/-- OBL-OMP-01 violated: sendUserMessage queued the text and then rejected. -/
theorem trace_throw_after_queue_duplicates :
    let s := runTrace init [.connect true, .send true, .clientRecv, .clientInjectFails true, .disconnect,
      .connect true, .clientRecv, .clientMark true]
    s.injections = 2 ∧ s.crashes = 0 := by
  decide

/-- D22: a client chain hop raises the next hop even when the chain row is not stored. -/
theorem trace_chain_hop_without_row :
    let s := hrun MainVariant hinit [.insert 9 none none (some 3)]
    (s.rows 9).map (·.hop) = some 4 := by
  decide

/-- D22: retention deleted the chain parent's row; the client's chain_hop still raises the hop. -/
theorem trace_retained_chain_keeps_hop :
    let s := hrun MainVariant hinit [.insert 0 none none none, .inject 0, .retain 0, .clientSend 1 none]
    (s.rows 1).map (·.hop) = some 1 := by
  decide

/-- OBL-CALLER-01 violated: a second live process takes the address while a deliver is on the
older socket; each process injects the id once. -/
theorem trace_takeover_duplicates :
    let s := runTrace init [.connect true, .send true, .takeover, .clientRecv, .clientMark true]
    s.injections = 2 ∧ s.crashes = 0 := by
  decide

end Model.Tests
