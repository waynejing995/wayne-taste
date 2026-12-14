import Model.Assembly.Main

namespace Model.Tests
open Model Model.Main

/-- The state after start: no lock held, connected. -/
def s0 : St := ⟨false, true, 0, none⟩

/-- GAP-01: the store acknowledges 257; the 8-bit cast leaves 1. -/
theorem cex_ack_wraps :
    (runTrace MainVariant s0 [.submit [1] (.ok 257)]).lastAck = some 1 := by
  decide

/-- OBL-EXT-01 violated: an error answer leaves no ack, though the request was sent. -/
theorem cex_store_error_clears_ack :
    let s := runTrace MainVariant s0 [.submit [1] (.ok 3), .submit [1] (.err 5)]
    s.lastAck = none ∧ s.submitted = 2 := by
  decide

/-- A crash after a send keeps the send count and drops the volatile ack. -/
theorem restart_keeps_durable :
    let s := runTrace MainVariant s0 [.submit [1] (.ok 3), .restart]
    s.lastAck = none ∧ s.submitted = 1 ∧ s.lockHeld = false := by
  decide

end Model.Tests
