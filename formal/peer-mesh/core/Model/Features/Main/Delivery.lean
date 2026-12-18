import Model.Common.Delivery

namespace Model.Main
open Model

/-- No `deliver` frame follows an `acked` frame on the socket. -/
def Sorted : List Down → Prop
  | [] => True
  | .deliver :: t => Sorted t
  | .acked :: t => .deliver ∉ t

theorem sorted_of_no_deliver : ∀ l : List Down, .deliver ∉ l → Sorted l
  | [] , _ => trivial
  | .deliver :: _, h => absurd (List.mem_cons_self) h
  | .acked :: t, h => by
    simp only [Sorted]
    intro hm
    exact h (List.mem_cons_of_mem _ hm)

theorem sorted_tail : ∀ (f : Down) (l : List Down), Sorted (f :: l) → Sorted l
  | .deliver, _, h => h
  | .acked, l, h => sorted_of_no_deliver l h

theorem sorted_append_acked : ∀ l : List Down, Sorted l → Sorted (l ++ [.acked])
  | [], _ => by simp [Sorted]
  | .deliver :: t, h => sorted_append_acked t h
  | .acked :: t, h => by
    simp only [Sorted, List.cons_append, List.mem_append, List.mem_singleton] at h ⊢
    intro hm
    rcases hm with hm | hm
    · exact h hm
    · cases hm

/-- Fresh state of an id the hub has never stored. -/
def Fresh (s : St) : Prop :=
  s.injections = 0 ∧ s.crashes = 0 ∧ s.down = [] ∧ s.up = 0 ∧ s.mem = false ∧
    s.pending = false ∧ s.window = false

/-- The inductive invariant of the delivery model. -/
structure Inv (s : St) : Prop where
  lo : s.crashes ≤ s.injections
  hi : s.injections ≤ s.crashes + 1
  fresh : s.db = .none → Fresh s
  win : s.window = true → s.injections = s.crashes + 1 ∧ s.mem = false ∧ s.pending = false
  memU : s.mem = true → s.injections = s.crashes + 1
  pendMem : s.pending = true → s.mem = true
  prot : s.injections = s.crashes + 1 → s.window = false → s.mem = false →
    s.db ≠ .queued ∧ .deliver ∉ s.down
  sorted : Sorted s.down
  ackd : .acked ∈ s.down → s.db ≠ .queued ∧ s.db ≠ .none
  upInj : s.up ≠ 0 → 1 ≤ s.injections
  delInj : s.db = .delivered → 1 ≤ s.injections

theorem inv_init : Inv init := by
  refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩ <;> simp [init, Sorted, Fresh]

theorem db_ne_none_of_down (s : St) (h : Inv s) (f : Down) (rest : List Down)
    (hd : s.down = f :: rest) : s.db ≠ .none := fun h0 => by
  have := (h.fresh h0).2.2.1
  simp [this] at hd

theorem inv_recvFrame (s : St) (f : Down) (rest : List Down) (h : Inv s)
    (hd : s.down = f :: rest) (hw : s.window = false) : Inv (recvFrame s f rest) := by
  have hne := db_ne_none_of_down s h f rest hd
  obtain ⟨lo, hi, fresh, win, memU, pendMem, prot, sorted, ackd, upInj, delInj⟩ := h
  have hsr : Sorted rest := sorted_tail f rest (hd ▸ sorted)
  cases f with
  | acked =>
    simp only [recvFrame]
    have ha := ackd (by simp [hd])
    have hnd : .deliver ∉ rest := by rw [hd] at sorted; exact sorted
    refine ⟨lo, hi, ?_, ?_, ?_, ?_, ?_, hsr, ?_, upInj, delInj⟩
    · intro h0; exact absurd h0 hne
    · intro h1; simp [hw] at h1
    · intro h1; simp at h1
    · intro h1; simp at h1
    · intro _ _ _; exact ⟨ha.1, hnd⟩
    · intro _; exact ackd (by simp [hd])
  | deliver =>
    simp only [recvFrame]
    cases hm : s.mem with
    | true =>
      simp only [ite_true]
      have hu := memU hm
      refine ⟨lo, hi, ?_, ?_, ?_, ?_, ?_, hsr, ?_, ?_, delInj⟩
      · intro h0; exact absurd h0 hne
      · intro h1; simp [hw] at h1
      · intro _; exact hu
      · intro _; rfl
      · intro _ _ h2; simp at h2
      · intro hm'; exact ackd (by simp [hd, hm'])
      · intro _; simp; omega
    | false =>
      simp only [Bool.false_eq_true, ite_false]
      have hp : s.pending = false := by
        cases hp : s.pending
        · rfl
        · have := pendMem hp; simp [hm] at this
      have hlt : s.injections ≠ s.crashes + 1 := by
        intro heq
        have := (prot heq hw hm).2
        simp [hd] at this
      refine ⟨by simp; omega, by simp; omega, ?_, ?_, ?_, ?_, ?_, hsr, ?_, ?_, ?_⟩
      · intro h0; exact absurd h0 hne
      · intro _; exact ⟨by simp; omega, rfl, hp⟩
      · intro h2; simp at h2
      · intro h2; simp [hp] at h2
      · intro _ h2; simp at h2
      · intro hm'; exact ackd (by simp [hd, hm'])
      · intro _; simp
      · intro _; simp

theorem inv_step (s : St) (e : Ev) (h : Inv s) (he : e ≠ .clientRecvReordered)
    (ht : e ≠ .clientRecvThrows true) (hk : e ≠ .takeover) : Inv (step s e) := by
  have h0 := h
  obtain ⟨lo, hi, fresh, win, memU, pendMem, prot, sorted, ackd, upInj, delInj⟩ := h
  cases e with
  | clientRecvReordered => exact absurd rfl he
  | takeover => exact absurd rfl hk
  | send auth =>
    simp only [step]
    by_cases ha : auth = false
    · simp [ha]; exact h0
    · have ha' : auth = true := by simpa using ha
      simp only [ha', Bool.not_true, Bool.false_eq_true, ite_false]
      by_cases hdb : s.db = .none
      · obtain ⟨hi0, hc0, hd0, hu0, hm0, hp0, hw0⟩ := fresh hdb
        simp only [hdb, ne_eq, not_true_eq_false, ite_false]
        refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
        · simp; omega
        · simp; omega
        · intro h1; simp at h1
        · intro h1; simp [hw0] at h1
        · intro h1; simp [hm0] at h1
        · intro h1; simp [hp0] at h1
        · intro h1; simp [hi0, hc0] at h1
        · split <;> simp [hd0, Sorted]
        · split <;> simp [hd0]
        · intro h1; simp [hu0] at h1
        · intro h1; simp at h1
      · simp only [hdb, ne_eq, not_false_eq_true, ite_true]; exact h0
  | connect auth =>
    simp only [step]
    by_cases hc : (!auth || s.connected) = true
    · simp only [hc, ite_true]; exact h0
    · simp only [hc, Bool.false_eq_true, ite_false]
      refine ⟨lo, hi, ?_, win, memU, pendMem, ?_, ?_, ?_, ?_, delInj⟩
      · intro h1
        simp only at h1
        obtain ⟨hi0, hc0, _, _, hm0, hp0, hw0⟩ := fresh h1
        refine ⟨hi0, hc0, ?_, ?_, hm0, hp0, hw0⟩
        · simp [h1]
        · simp [hm0]
      · intro h1 h2 h3
        have := prot h1 h2 h3
        refine ⟨this.1, ?_⟩
        simp [this.1]
      · split <;> simp [Sorted]
      · split <;> simp
      · intro h1
        simp only at h1 ⊢
        cases hm : s.mem
        · simp [hm] at h1
        · have := memU hm; omega
  | disconnect =>
    refine ⟨lo, hi, ?_, win, memU, pendMem, ?_, ?_, ?_, ?_, delInj⟩ <;> simp [step] <;> try trivial
    · intro h1; obtain ⟨a, b, _, _, c, d, e⟩ := fresh h1; exact ⟨a, b, rfl, rfl, c, d, e⟩
    · intro h1 h2 h3; exact (prot h1 h2 h3).1
  | hubRestart =>
    refine ⟨lo, hi, ?_, win, memU, pendMem, ?_, ?_, ?_, ?_, delInj⟩ <;> simp [step] <;> try trivial
    · intro h1; obtain ⟨a, b, _, _, c, d, e⟩ := fresh h1; exact ⟨a, b, rfl, rfl, c, d, e⟩
    · intro h1 h2 h3; exact (prot h1 h2 h3).1
  | clientRecv =>
    simp only [step]
    cases hw : s.window with
    | true => simp only [ite_true]; exact h0
    | false =>
      simp only [Bool.false_eq_true, ite_false]
      cases hd : s.down with
      | nil => exact h0
      | cons f rest => exact inv_recvFrame s f rest h0 hd hw
  | clientRecvThrows q =>
    have hq : q = false := by
      cases q
      · rfl
      · exact absurd rfl ht
    subst hq
    simp only [step]
    cases hw : s.window with
    | true => simp only [ite_true]; exact h0
    | false =>
      simp only [Bool.false_eq_true, ite_false]
      cases hd : s.down with
      | nil => exact h0
      | cons f rest =>
        cases f with
        | acked => exact inv_recvFrame s .acked rest h0 hd hw
        | deliver =>
          simp only
          cases hm : s.mem with
          | true => simp only [ite_true]; exact inv_recvFrame s .deliver rest h0 hd hw
          | false =>
            simp only [Bool.false_eq_true, ite_false]
            have hne := db_ne_none_of_down s h0 .deliver rest hd
            have hsr : Sorted rest := sorted_tail .deliver rest (hd ▸ sorted)
            refine ⟨lo, hi, ?_, ?_, ?_, ?_, ?_, hsr, ?_, upInj, delInj⟩
            · intro h1; exact absurd h1 hne
            · intro h1; simp at h1
            · intro h1; simp at h1
            · intro h1; have := pendMem h1; simp [hm] at this
            · intro h1 _ _
              have := (prot h1 hw hm).2
              simp [hd] at this
            · intro hm'; exact ackd (by simp [hd, hm'])
  | clientMark fileOk =>
    simp only [step]
    cases hw : s.window with
    | false => simp only [Bool.not_false, ite_true]; exact h0
    | true =>
      simp only [Bool.not_true, Bool.false_eq_true, ite_false]
      have hwi := win hw
      have hne : s.db ≠ .none := fun h1 => by
        have := (fresh h1).2.2.2.2.2.2; simp [hw] at this
      refine ⟨lo, hi, ?_, ?_, ?_, ?_, ?_, sorted, ackd, ?_, delInj⟩
      · intro h1; exact absurd h1 hne
      · intro h1; simp at h1
      · intro _; exact hwi.1
      · intro _; rfl
      · intro _ _ h3; simp at h3
      · intro _; simp; omega
  | hubRecvAck =>
    simp only [step]
    by_cases hu : s.up = 0
    · simp only [hu, ite_true]; exact h0
    · simp only [hu, ite_false]
      have hi1 := upInj hu
      have hne : s.db ≠ .none := fun h1 => hu (fresh h1).2.2.2.1
      refine ⟨lo, hi, ?_, win, memU, pendMem, ?_, sorted_append_acked _ sorted, ?_, ?_, ?_⟩
      · intro h1; split at h1 <;> simp_all
      · intro h1 h2 h3
        have := prot h1 h2 h3
        refine ⟨?_, ?_⟩
        · split <;> simp_all
        · simp [this.2]
      · intro _
        constructor <;> split <;> simp_all
      · intro _; exact hi1
      · intro _; exact hi1
  | clientCrash =>
    simp only [step]
    cases hw : s.window with
    | true =>
      have hwi := win hw
      refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
      · simp; omega
      · simp; omega
      · intro h1; have := (fresh h1).2.2.2.2.2.2; simp [hw] at this
      · intro h1; simp at h1
      · intro h1; simp [hwi.2.2] at h1
      · intro h1; exact h1
      · intro h1; simp at h1; omega
      · simp [Sorted]
      · simp
      · intro h1; simp at h1
      · intro h1; exact delInj h1
    | false =>
      cases hm : s.mem with
      | true =>
        cases hp : s.pending with
        | false =>
          have hu := memU hm
          refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
          · simp; omega
          · simp; omega
          · intro h1; have := (fresh h1).2.2.2.2.1; simp [hm] at this
          · intro h1; simp at h1
          · intro h1; simp at h1
          · intro h1; exact h1
          · intro h1; simp at h1; omega
          · simp [Sorted]
          · simp
          · intro h1; simp at h1
          · intro h1; exact delInj h1
        | true =>
          have hu := memU hm
          refine ⟨?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
          · simpa using lo
          · simpa using hi
          · intro h1; have := (fresh h1).2.2.2.2.1; simp [hm] at this
          · intro h1; simp at h1
          · intro _; simpa using hu
          · intro h1; exact h1
          · intro _ _ h3; simp at h3
          · simp [Sorted]
          · simp
          · intro h1; simp at h1
          · intro h1; exact delInj h1
      | false =>
        have hp : s.pending = false := by
          cases hp : s.pending
          · rfl
          · have := pendMem hp; simp [hm] at this
        refine ⟨by simpa using lo, by simpa using hi, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
        · intro h1
          obtain ⟨a, b, _, _, c, d, e⟩ := fresh h1
          exact ⟨a, by simp [b], rfl, rfl, by simp [hp], d, rfl⟩
        · intro h1; simp at h1
        · intro h1; simp [hp] at h1
        · intro h1; exact h1
        · intro h1 _ _
          have := prot (by simpa [hw, hm] using h1) hw hm
          exact ⟨this.1, by simp⟩
        · simp [Sorted]
        · simp
        · intro h1; simp at h1
        · intro h1; exact delInj h1
  | expire =>
    simp only [step]
    by_cases hq : s.db = .queued
    · simp only [hq, ite_true]
      refine ⟨lo, hi, ?_, win, memU, pendMem, ?_, sorted, ?_, upInj, ?_⟩
      · intro h1; simp at h1
      · intro h1 h2 h3
        have := prot h1 h2 h3
        exact absurd hq this.1
      · intro h1; have := ackd h1; exact absurd hq this.1
      · intro h1; simp at h1
    · simp only [hq, ite_false]; exact h0

theorem inv_run (s : St) (evs : List Ev) (h : Inv s) (hf : FifoTrace evs)
    (ht : ThrowQueuesNothing evs) (hk : OneProcessPerAddress evs) : Inv (runTrace s evs) := by
  induction evs generalizing s with
  | nil => exact h
  | cons e rest ih =>
    simp only [runTrace, List.foldl_cons]
    exact ih (step s e) (inv_step s e h (hf e (by simp)) (ht e (by simp)) (hk e (by simp)))
      (fun e' he' => hf e' (List.mem_cons_of_mem _ he'))
      (fun e' he' => ht e' (List.mem_cons_of_mem _ he'))
      (fun e' he' => hk e' (List.mem_cons_of_mem _ he'))

theorem step_crashes (s : St) (e : Ev) (he : e ≠ .clientCrash) : (step s e).crashes = s.crashes := by
  cases e <;> simp only [step] <;> (repeat' split) <;> (try simp only [recvFrame]) <;> (repeat' split) <;>
    first | rfl | exact absurd rfl he

theorem crashes_stay_zero (s : St) (evs : List Ev) (h0 : s.crashes = 0) (hn : NoClientCrash evs) :
    (runTrace s evs).crashes = 0 := by
  induction evs generalizing s with
  | nil => exact h0
  | cons e rest ih =>
    simp only [runTrace, List.foldl_cons]
    apply ih
    · have he : e ≠ .clientCrash := hn e (by simp)
      rw [step_crashes s e he]; exact h0
    · exact fun e' he' => hn e' (List.mem_cons_of_mem _ he')

/-- R9: with FIFO sockets (OBL-NET-01) and a `sendUserMessage` that queues nothing when it
throws (OBL-OMP-01), an id is injected at most once more than the number of times the
recipient's omp died while the id was injected but not yet durable, whatever the hub
restarts, reconnects, lost acks, failed file writes and duplicate sends. -/
theorem inject_bounded_by_crashes (evs : List Ev) (hf : FifoTrace evs) (ht : ThrowQueuesNothing evs)
    (hk : OneProcessPerAddress evs) :
    (runTrace init evs).injections ≤ (runTrace init evs).crashes + 1 :=
  (inv_run init evs inv_init hf ht hk).hi

/-- R9, R11: without a client death, every id is injected at most once, across any number of
hub restarts, disconnects, lost acks, failed file writes and duplicate sends. -/
theorem inject_at_most_once (evs : List Ev) (hf : FifoTrace evs) (ht : ThrowQueuesNothing evs)
    (hk : OneProcessPerAddress evs) (hn : NoClientCrash evs) : (runTrace init evs).injections ≤ 1 := by
  have h1 := inject_bounded_by_crashes evs hf ht hk
  have h2 := crashes_stay_zero init evs rfl hn
  omega

/-- R9, R11: the hub marks a row delivered only after the recipient injected it. -/
theorem delivered_implies_injected (evs : List Ev) (hf : FifoTrace evs) (ht : ThrowQueuesNothing evs)
    (hk : OneProcessPerAddress evs)
    (hd : (runTrace init evs).db = .delivered) : 1 ≤ (runTrace init evs).injections :=
  (inv_run init evs inv_init hf ht hk).delInj hd

/-- R11: a queued row leaves `queued` only by an ack after injection, or by expiry. A hub
restart, a disconnect or a client death never removes it. -/
theorem queued_leaves_only_by_ack_or_expiry (evs : List Ev) (e : Ev) (hf : FifoTrace evs)
    (ht : ThrowQueuesNothing evs) (hk : OneProcessPerAddress evs)
    (hq : (runTrace init evs).db = .queued) (hn : (step (runTrace init evs) e).db ≠ .queued) :
    (e = .hubRecvAck ∧ 1 ≤ (runTrace init evs).injections) ∨ e = .expire := by
  have hinv := inv_run init evs inv_init hf ht hk
  generalize runTrace init evs = s at hinv hq hn ⊢
  have recv_db : ∀ f rest, (recvFrame s f rest).db = s.db := by
    intro f rest; cases f <;> simp only [recvFrame] <;> (try split) <;> rfl
  cases e with
  | hubRecvAck =>
    left; refine ⟨rfl, ?_⟩
    by_cases hu : s.up = 0
    · simp [step, hu, hq] at hn
    · exact hinv.upInj hu
  | expire => right; rfl
  | send a => exfalso; apply hn; cases a <;> simp [step, hq]
  | connect a => exfalso; apply hn; simp only [step]; split <;> simp [hq]
  | disconnect => exfalso; apply hn; simp [step, hq]
  | hubRestart => exfalso; apply hn; simp [step, hq]
  | clientCrash => exfalso; apply hn; simp [step, hq]
  | takeover => exfalso; apply hn; simp [step, hq]
  | clientMark b => exfalso; apply hn; simp only [step]; split <;> simp [hq]
  | clientRecv =>
    exfalso; apply hn; simp only [step]; split
    · exact hq
    · split
      · exact hq
      · rw [recv_db]; exact hq
  | clientRecvReordered =>
    exfalso; apply hn; simp only [step]; split
    · exact hq
    · split
      · exact hq
      · rw [recv_db]; exact hq
  | clientRecvThrows q =>
    exfalso; apply hn; simp only [step]; split
    · exact hq
    · split
      · split
        · rw [recv_db]; exact hq
        · exact hq
      · rw [recv_db]; exact hq
      · exact hq

/-- Definitional check of the hello branch: a recipient that connects while its row is queued
gets the row as its only frame. -/
theorem connect_redelivers_queued (s : St) (hq : s.db = .queued) (hc : s.connected = false) :
    (step s (.connect true)).down = [.deliver] := by
  simp [step, hq, hc]

/-- Definitional check of the auth branch: a socket that failed the bearer check changes no state. -/
theorem auth_fail_closed (s : St) :
    step s (.connect false) = s ∧ step s (.send false) = s := by
  simp [step]

end Model.Main
