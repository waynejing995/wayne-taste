import Model.Common.Contract

namespace Model.Main

/-- Holds for every variant. It fails the moment one path returns while holding the lock,
because each branch releases on its own line. -/
theorem step_releases_lock (V : Type) [Variant V] (s : St) (e : Ev)
    (h : s.lockHeld = false) : (step V s e).lockHeld = false := by
  cases e with
  | submit batch ext => cases ext <;> simp only [step] <;> split <;> (try split) <;> simp_all
  | restart => simp [step]

theorem over_cap_sends_nothing (V : Type) [Variant V] (s : St)
    (batch : List Nat) (ext : ExtOutcome Nat) (h : batch.length > Variant.batchCap V) :
    step V s (.submit batch ext) = s := by
  simp [step, h]

/-- Relies on OBL-EXT-01, which it takes as the hypothesis `hext`. -/
theorem accepted_submit_acks (V : Type) [Variant V] (s : St)
    (batch : List Nat) (ext : ExtOutcome Nat) (hcap : batch.length ≤ Variant.batchCap V)
    (hconn : s.connected = true) (hext : StoreAnswers ext) :
    (step V s (.submit batch ext)).lastAck.isSome := by
  obtain ⟨v, rfl⟩ := hext
  simp [step, Nat.not_lt.mpr hcap, hconn]

end Model.Main
