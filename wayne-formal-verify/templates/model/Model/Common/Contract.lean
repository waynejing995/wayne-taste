import Model.Common.Boundary

namespace Model

/-- Per-variant parameters. Each field is read from that variant's code or design; none has a default. -/
class Variant (V : Type) where
  /-- Largest batch one request carries. -/
  batchCap : Nat
  /-- Whether the variant copies the store's acknowledgement into its state. -/
  keepsAck : Bool

/-- State the modeled component owns. Black-box state is never a field here. -/
structure St where
  lockHeld : Bool
  connected : Bool
  submitted : Nat
  /-- The wire field is 8 bits wide; the model keeps the width. -/
  lastAck : Option UInt8
  deriving Repr, DecidableEq

inductive Ev where
  | submit (batch : List Nat) (ext : ExtOutcome Nat)
  /-- Crash and restart: volatile fields reset, durable fields survive. -/
  | restart
  deriving Repr

/-- One transition. Each branch cites the design section or source line it mirrors. -/
def step (V : Type) [Variant V] (s : St) : Ev → St
  | .submit batch ext =>
    if batch.length > Variant.batchCap V then s          -- <cite>: cap check, the only guard
    else if !s.connected then s                          -- <cite>: no connection: return before the lock
    else
      let s := { s with lockHeld := true, submitted := s.submitted + 1 }  -- <cite>: lock, send
      match ext with
      | .ok v =>                                         -- <cite>: 8-bit ack, unlock
        { s with lastAck := some (if Variant.keepsAck V then v.toUInt8 else 0), lockHeld := false }
      | .err _ =>                                        -- <cite>: error path unlocks too
        { s with lastAck := none, lockHeld := false }
  | .restart => { s with lockHeld := false, lastAck := none }  -- <cite>: volatile state only

/-- OBL-EXT-01 as a proposition: the store answers an accepted request with a payload. -/
def StoreAnswers (ext : ExtOutcome Nat) : Prop := ∃ v, ext = .ok v

def runTrace (V : Type) [Variant V] (s : St) (evs : List Ev) : St :=
  evs.foldl (step V) s

end Model
