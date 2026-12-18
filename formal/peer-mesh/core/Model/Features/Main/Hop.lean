import Model.Common.Hop

namespace Model.Main
open Model

/-- Every stored row is within the cap, and every stored parent of a row has a smaller hop. -/
def StoreInv (V : Type) [Variant V] (rows : Rows) : Prop :=
  ∀ i r, rows i = some r → r.hop ≤ Variant.maxHops V ∧ ∀ p ∈ r.parents, ∃ pr, rows p = some pr ∧ pr.hop < r.hop

theorem insert_keeps (V : Type) [Variant V] (rows vis : Rows) (id : Nat) (rt ch cg : Option Nat)
    (i : Nat) (r : Row) (h : rows i = some r) : storeInsert V rows vis id rt ch cg i = some r := by
  unfold storeInsert
  split
  · exact h
  · split
    · exact h
    · split
      · exact h
      · rename_i hid _ _
        have : i ≠ id := by
          intro e; subst e; simp [h] at hid
        simp [this, h]

theorem maxOpt_left (x y : Option Nat) (a : Nat) (h : x = some a) :
    ∃ m, maxOpt x y = some m ∧ a ≤ m := by
  subst h; cases y with
  | none => exact ⟨a, rfl, Nat.le_refl a⟩
  | some b => exact ⟨max a b, rfl, Nat.le_max_left a b⟩

theorem maxOpt_right (x y : Option Nat) (b : Nat) (h : y = some b) :
    ∃ m, maxOpt x y = some m ∧ b ≤ m := by
  subst h; cases x with
  | none => exact ⟨b, rfl, Nat.le_refl b⟩
  | some a => exact ⟨max a b, rfl, Nat.le_max_right a b⟩

theorem lt_newHop_of (rows : Rows) (rt ch cg : Option Nat) (m a : Nat)
    (hm : maxOpt (maxOpt (hopOf rows rt) (hopOf rows ch)) cg = some m) (ha : a ≤ m) :
    a < newHop rows rt ch cg := by
  unfold newHop; simp only [hm]; omega

theorem hopOf_lt_newHop_left (rows : Rows) (rt ch cg : Option Nat) (a : Nat)
    (h : hopOf rows rt = some a) : a < newHop rows rt ch cg := by
  obtain ⟨m1, h1, l1⟩ := maxOpt_left _ (hopOf rows ch) a h
  obtain ⟨m2, h2, l2⟩ := maxOpt_left _ cg m1 h1
  exact lt_newHop_of rows rt ch cg m2 a h2 (Nat.le_trans l1 l2)

theorem hopOf_lt_newHop_right (rows : Rows) (rt ch cg : Option Nat) (b : Nat)
    (h : hopOf rows ch = some b) : b < newHop rows rt ch cg := by
  obtain ⟨m1, h1, l1⟩ := maxOpt_right (hopOf rows rt) _ b h
  obtain ⟨m2, h2, l2⟩ := maxOpt_left _ cg m1 h1
  exact lt_newHop_of rows rt ch cg m2 b h2 (Nat.le_trans l1 l2)

theorem chainHop_lt_newHop (rows : Rows) (rt ch cg : Option Nat) (c : Nat)
    (h : cg = some c) : c < newHop rows rt ch cg := by
  obtain ⟨m2, h2, l2⟩ := maxOpt_right (maxOpt (hopOf rows rt) (hopOf rows ch)) cg c h
  exact lt_newHop_of rows rt ch cg m2 c h2 l2

theorem stored_parent_lt (rows : Rows) (rt ch cg : Option Nat) (p : Nat)
    (hp : p ∈ storedParents rows rt ch) : ∃ pr, rows p = some pr ∧ pr.hop < newHop rows rt ch cg := by
  unfold storedParents at hp
  simp only [List.mem_append, Option.mem_toList, Option.filter_eq_some_iff] at hp
  rcases hp with ⟨rfl, hs⟩ | ⟨rfl, hs⟩
  · obtain ⟨pr, hpr⟩ := Option.isSome_iff_exists.mp hs
    refine ⟨pr, hpr, hopOf_lt_newHop_left rows (some p) ch cg pr.hop ?_⟩
    simp [hopOf, hpr]
  · obtain ⟨pr, hpr⟩ := Option.isSome_iff_exists.mp hs
    refine ⟨pr, hpr, hopOf_lt_newHop_right rows rt (some p) cg pr.hop ?_⟩
    simp [hopOf, hpr]

/-- The store never writes a row whose hop is above the cap. -/
theorem insert_respects_cap (V : Type) [Variant V] (rows vis : Rows) (id : Nat) (rt ch cg : Option Nat)
    (r : Row) (hfresh : rows id = none) (h : storeInsert V rows vis id rt ch cg id = some r) :
    r.hop ≤ Variant.maxHops V := by
  unfold storeInsert at h
  simp only [hfresh, Option.isSome_none, Bool.false_eq_true, ite_false] at h
  split at h
  · simp [hfresh] at h
  · split at h
    · simp [hfresh] at h
    · rename_i hcap
      simp only [ite_true, Option.some.injEq] at h
      subst h
      simp only
      omega

theorem storeInsert_cases (V : Type) [Variant V] (rows vis : Rows) (id : Nat) (rt ch cg : Option Nat)
    (i : Nat) (r : Row) (hr : storeInsert V rows vis id rt ch cg i = some r) :
    rows i = some r ∨ (i = id ∧ rows id = none ∧ r = ⟨newHop vis rt ch cg, storedParents vis rt ch⟩) := by
  by_cases hi : i = id
  · subst hi
    cases hold : rows i with
    | some r0 =>
      left
      have := insert_keeps V rows vis i rt ch cg i r0 hold
      rw [this] at hr; rw [hr]
    | none =>
      have hk : storeInsert V rows vis i rt ch cg i = none ∨
          storeInsert V rows vis i rt ch cg i = some ⟨newHop vis rt ch cg, storedParents vis rt ch⟩ := by
        unfold storeInsert
        (repeat' split) <;> simp_all
      rcases hk with hk | hk
      · rw [hk] at hr; cases hr
      · rw [hk] at hr; cases hr; exact Or.inr ⟨rfl, rfl, rfl⟩
  · left
    unfold storeInsert at hr
    (repeat' split at hr) <;> simp_all

theorem insert_inv (V : Type) [Variant V] (rows vis : Rows) (id : Nat) (rt ch cg : Option Nat)
    (hvis : ∀ i r, vis i = some r → rows i = some r)
    (h : StoreInv V rows) : StoreInv V (storeInsert V rows vis id rt ch cg) := by
  intro i r hr
  rcases storeInsert_cases V rows vis id rt ch cg i r hr with hold | ⟨rfl, hfresh, hrow⟩
  · obtain ⟨hb, hpar⟩ := h i r hold
    refine ⟨hb, fun p hp => ?_⟩
    obtain ⟨pr, hpr, hlt⟩ := hpar p hp
    exact ⟨pr, insert_keeps V rows vis id rt ch cg p pr hpr, hlt⟩
  · refine ⟨insert_respects_cap V rows vis i rt ch cg r hfresh hr, fun p hp => ?_⟩
    subst hrow
    obtain ⟨pr, hpr, hlt⟩ := stored_parent_lt vis rt ch cg p hp
    exact ⟨pr, insert_keeps V rows vis i rt ch cg p pr (hvis p pr hpr), hlt⟩

theorem visible_sub (s : HSt) : ∀ i r, visible s i = some r → s.rows i = some r := by
  intro i r h; unfold visible at h; split at h
  · cases h
  · exact h

/-- The client's chain parent names a stored row with the recorded hop, and that hop is the
highest injected since the last human prompt. -/
def CtxInv (s : HSt) : Prop :=
  (∀ c h, s.ctx = some (c, h) → ∃ r, s.rows c = some r ∧ r.hop = h) ∧ s.ctx.map (·.2) = s.seen

theorem hstep_inv (V : Type) [Variant V] (s : HSt) (e : HEv)
    (hs : StoreInv V s.rows) (hc : CtxInv s) : StoreInv V (hstep V s e).rows ∧ CtxInv (hstep V s e) := by
  obtain ⟨hc1, hc2⟩ := hc
  cases e with
  | insert id r c ch =>
    refine ⟨insert_inv V _ _ id r c ch (visible_sub s) hs, ?_, hc2⟩
    intro c' h' he
    obtain ⟨r', hr', hh⟩ := hc1 c' h' he
    exact ⟨r', insert_keeps V _ _ id r c ch c' r' hr', hh⟩
  | humanInput => exact ⟨hs, by simp [hstep], by simp [hstep]⟩
  | retain id => exact ⟨hs, hc1, hc2⟩
  | clientSend id r =>
    refine ⟨insert_inv V _ _ id r _ _ (visible_sub s) hs, ?_, hc2⟩
    intro c' h' he
    obtain ⟨r', hr', hh⟩ := hc1 c' h' he
    exact ⟨r', insert_keeps V _ _ id r _ _ c' r' hr', hh⟩
  | inject id =>
    simp only [hstep]
    cases hrow : s.rows id with
    | none => exact ⟨hs, hc1, hc2⟩
    | some row =>
      simp only
      refine ⟨hs, ?_, ?_⟩
      · intro c' h' he
        cases hctx : s.ctx with
        | none =>
          simp [hctx] at he
          obtain ⟨rfl, rfl⟩ := he
          exact ⟨row, hrow, rfl⟩
        | some p =>
          obtain ⟨c0, h0⟩ := p
          simp only [hctx] at he
          split at he
          · simp at he; obtain ⟨rfl, rfl⟩ := he; exact ⟨row, hrow, rfl⟩
          · exact hc1 c' h' (by rw [hctx]; exact he)
      · cases hctx : s.ctx with
        | none =>
          rw [hctx] at hc2
          simp at hc2
          simp [← hc2]
        | some p =>
          obtain ⟨c0, h0⟩ := p
          rw [hctx] at hc2
          simp at hc2
          rw [← hc2]
          by_cases hg : row.hop > h0
          · simp [hg]; omega
          · simp [hg]; omega

theorem hrun_inv (V : Type) [Variant V] (s : HSt) (evs : List HEv)
    (hs : StoreInv V s.rows) (hc : CtxInv s) : StoreInv V (hrun V s evs).rows ∧ CtxInv (hrun V s evs) := by
  induction evs generalizing s with
  | nil => exact ⟨hs, hc⟩
  | cons e rest ih =>
    obtain ⟨h1, h2⟩ := hstep_inv V s e hs hc
    exact ih (hstep V s e) h1 h2

theorem hinit_inv (V : Type) [Variant V] : StoreInv V hinit.rows ∧ CtxInv hinit := by
  refine ⟨?_, ?_, ?_⟩
  · intro i r h; simp [hinit] at h
  · intro c h he; simp [hinit] at he
  · simp [hinit]

/-- R7: every row any trace stores has a hop within the cap. -/
theorem hop_bounded (V : Type) [Variant V] (evs : List HEv) (i : Nat) (r : Row)
    (h : (hrun V hinit evs).rows i = some r) : r.hop ≤ Variant.maxHops V :=
  ((hrun_inv V hinit evs (hinit_inv V).1 (hinit_inv V).2).1 i r h).1

theorem chain_len (V : Type) [Variant V] (rows : Rows) (hs : StoreInv V rows) :
    ∀ (l : List Nat) (a : Nat), ParentChain rows (a :: l) →
      ∃ ra, rows a = some ra ∧ (a :: l).length + ra.hop ≤ Variant.maxHops V + 1
  | [], a, h => by
    obtain ⟨ra, hra⟩ := Option.isSome_iff_exists.mp h
    exact ⟨ra, hra, by have := (hs a ra hra).1; simp; omega⟩
  | b :: t, a, h => by
    obtain ⟨⟨rb, hrb, hpa⟩, hrest⟩ := h
    obtain ⟨rb', hrb', hlen⟩ := chain_len V rows hs t b hrest
    rw [hrb] at hrb'; cases hrb'
    obtain ⟨pr, hpr, hlt⟩ := (hs b rb hrb).2 a hpa
    exact ⟨pr, hpr, by simp at hlen ⊢; omega⟩

/-- R7: in any trace, a chain of replies (each message a stored parent of the next) holds at
most `maxHops + 1` messages, so agents answering each other stop. -/
theorem chain_terminates (V : Type) [Variant V] (evs : List HEv) (l : List Nat)
    (h : ParentChain (hrun V hinit evs).rows l) : l.length ≤ Variant.maxHops V + 1 := by
  have hs := (hrun_inv V hinit evs (hinit_inv V).1 (hinit_inv V).2).1
  cases l with
  | nil => simp
  | cons a t =>
    obtain ⟨ra, _, hlen⟩ := chain_len V _ hs t a h
    omega

/-- R7, D22: after the client injected a message, a `peer_send` it makes before any human prompt
is stored with a hop above every hop it injected, whatever `reply_to` the model passed and
whether or not retention has deleted the chain parent's row. -/
theorem client_reply_exceeds_seen (V : Type) [Variant V] (evs : List HEv) (id : Nat)
    (rt : Option Nat) (h : Nat) (r : Row)
    (hseen : (hrun V hinit evs).seen = some h)
    (hfresh : (hrun V hinit evs).rows id = none)
    (hnew : (hstep V (hrun V hinit evs) (.clientSend id rt)).rows id = some r) : h < r.hop := by
  have hc := (hrun_inv V hinit evs (hinit_inv V).1 (hinit_inv V).2).2
  generalize hrun V hinit evs = s at hseen hfresh hnew hc
  obtain ⟨_, hc2⟩ := hc
  cases hctx : s.ctx with
  | none => rw [hctx] at hc2; simp [hseen] at hc2
  | some p =>
    obtain ⟨c, hc'⟩ := p
    rw [hctx] at hc2; simp [hseen] at hc2
    simp only [hstep, hctx, Option.map_some] at hnew
    rcases storeInsert_cases V s.rows _ id rt _ _ id r hnew with hold | ⟨_, _, hrow⟩
    · rw [hfresh] at hold; cases hold
    · subst hrow
      have := chainHop_lt_newHop (visible s) rt (some c) (some hc') hc' rfl
      simp only; omega

/-- R7: in any trace, every stored parent of a stored row has a strictly smaller hop. -/
theorem stored_parent_hop_lt (V : Type) [Variant V] (evs : List HEv) (i p : Nat) (r : Row)
    (h : (hrun V hinit evs).rows i = some r) (hp : p ∈ r.parents) :
    ∃ pr, (hrun V hinit evs).rows p = some pr ∧ pr.hop < r.hop :=
  ((hrun_inv V hinit evs (hinit_inv V).1 (hinit_inv V).2).1 i r h).2 p hp

end Model.Main
