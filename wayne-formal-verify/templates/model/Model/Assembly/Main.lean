import Model.Variant.Main.Impl
import Model.Features.Main.Feature

namespace Model.Main

theorem main_over_cap_sends_nothing (s : St) (batch : List Nat) (ext : ExtOutcome Nat)
    (h : batch.length > batchCap) : step MainVariant s (.submit batch ext) = s :=
  over_cap_sends_nothing MainVariant s batch ext h

theorem main_accepted_submit_acks (s : St) (batch : List Nat) (ext : ExtOutcome Nat)
    (hcap : batch.length ≤ batchCap) (hconn : s.connected = true) (hext : StoreAnswers ext) :
    (step MainVariant s (.submit batch ext)).lastAck.isSome :=
  accepted_submit_acks MainVariant s batch ext hcap hconn hext

/-- The ledgers in one place: report tables are generated from this value, never retyped. -/
def ledgers : List OpenObligation × List DesignVsCodeGap := (obligations, gaps)

end Model.Main
