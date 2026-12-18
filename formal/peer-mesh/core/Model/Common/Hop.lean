import Model.Common.Boundary

/-!
Hop counting and the client chain parent: `omp-config/peer-mesh/store.ts::openStore` (insertTx) and
`omp-config/extensions/peer-mesh.ts` (chain parent: `deliver`, `peer_send`, the `input` handler).

The store computes a new row's hop from the stored hops of its parents and the client's
`chain_hop` (D22); the client passes as `chain` and `chain_hop` the highest-hop message it
injected since the last human prompt. Every actor
is trusted; a `send` from a peer other than the client under study is the raw `insert` event.
-/

namespace Model

class Variant (V : Type) where
  /-- `PEER_MESH_MAX_HOPS`, default `DEFAULT_MAX_HOPS`. -/
  maxHops : Nat

structure Row where
  hop : Nat
  /-- Parents the store found when it inserted the row. -/
  parents : List Nat
  deriving Repr, DecidableEq

abbrev Rows := Nat → Option Row

/-- Hop of a referenced parent, when the store has it. -/
def hopOf (rows : Rows) (p : Option Nat) : Option Nat :=
  p.bind fun i => (rows i).map (·.hop)

def maxOpt : Option Nat → Option Nat → Option Nat
  | none, y => y
  | some a, none => some a
  | some a, some b => some (max a b)

/-- `store.ts::openStore` insertTx (D22): `0` when no parent hop is known, else one more than the highest of the
stored `reply_to` hop, the stored `chain` hop and the client's `chain_hop`. -/
def newHop (rows : Rows) (replyTo chain chainHop : Option Nat) : Nat :=
  match maxOpt (maxOpt (hopOf rows replyTo) (hopOf rows chain)) chainHop with
  | none => 0
  | some m => m + 1

def storedParents (rows : Rows) (replyTo chain : Option Nat) : List Nat :=
  (replyTo.filter fun r => (rows r).isSome).toList ++ (chain.filter fun c => (rows c).isSome).toList

/-- `### Store` insert over the stored rows `rows` and the rows the hub can still read `vis`
(retention removes finished rows from `vis`). Duplicate id writes nothing; an explicit `reply_to` that is not stored is
refused (`bad_reply_to`); a hop above the cap is refused (`hop_limit`) without a row. -/
def storeInsert (V : Type) [Variant V] (rows vis : Rows) (id : Nat) (replyTo chain chainHop : Option Nat) : Rows :=
  if (rows id).isSome then rows
  else if replyTo.isSome ∧ hopOf vis replyTo = none then rows
  else if newHop vis replyTo chain chainHop > Variant.maxHops V then rows
  else fun j => if j = id then some ⟨newHop vis replyTo chain chainHop, storedParents vis replyTo chain⟩ else rows j

structure HSt where
  /-- Every row ever stored; a msg_id is never reused (APX-08). -/
  rows : Rows
  /-- Rows deleted by retention (`### Store` sweep, 30 days after they finished). -/
  gone : Nat → Bool
  /-- The client's chain parent: id and hop. -/
  ctx : Option (Nat × Nat)
  /-- Ghost: highest hop injected since the last human prompt. -/
  seen : Option Nat

inductive HEv where
  /-- Any peer's `send`, as the store receives it. -/
  | insert (id : Nat) (replyTo chain chainHop : Option Nat)
  /-- The client under study starts injecting stored row `id` (`extensions/peer-mesh.ts::deliver`, before the await). -/
  | inject (id : Nat)
  /-- An `input` event with source `interactive` (D23, `extensions/peer-mesh.ts` `input` handler). -/
  | humanInput
  /-- The sweep deletes a finished row (`store.ts::openStore` sweepTx). -/
  | retain (id : Nat)
  /-- The client under study calls `peer_send`; the extension adds its chain parent (`extensions/peer-mesh.ts` `peer_send`). -/
  | clientSend (id : Nat) (replyTo : Option Nat)

def hinit : HSt := ⟨fun _ => none, fun _ => false, none, none⟩

/-- The rows the hub can still read. -/
def visible (s : HSt) : Rows := fun i => if s.gone i then none else s.rows i

def hstep (V : Type) [Variant V] (s : HSt) : HEv → HSt
  | .insert id r c ch => { s with rows := storeInsert V s.rows (visible s) id r c ch }
  | .inject id =>
    match s.rows id with
    | none => s
    | some row =>
      let higher := match s.ctx with
        | none => true
        | some (_, h) => row.hop > h
      { s with ctx := if higher then some (id, row.hop) else s.ctx,
               seen := some (match s.seen with | none => row.hop | some h => max h row.hop) }
  | .humanInput => { s with ctx := none, seen := none }
  | .retain id => { s with gone := fun j => if j = id then true else s.gone j }
  | .clientSend id r => { s with rows := storeInsert V s.rows (visible s) id r (s.ctx.map (·.1)) (s.ctx.map (·.2)) }

def hrun (V : Type) [Variant V] (s : HSt) (evs : List HEv) : HSt := evs.foldl (hstep V) s

/-- Each consecutive pair is parent then child in the stored rows. -/
def ParentChain (rows : Rows) : List Nat → Prop
  | [] => True
  | [a] => (rows a).isSome
  | a :: b :: t => (∃ rb, rows b = some rb ∧ a ∈ rb.parents) ∧ ParentChain rows (b :: t)

end Model
