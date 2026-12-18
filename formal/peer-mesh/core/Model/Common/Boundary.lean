namespace Model

/-- A source location: file, line range, and the commit or document revision it was read at. -/
structure Cite where
  file : String
  lines : String
  rev : String
  deriving Repr

/-- What the modeled component observes from one call into a black box (another service,
the OS, a store, hardware). The model takes it as an input and never decides it. -/
inductive ExtOutcome (α : Type) where
  | ok (payload : α)
  | err (code : Nat)
  deriving Repr, DecidableEq

/-- An assumption about a component the model does not own. Every theorem that relies on it
takes `hypothesis` as an explicit hypothesis, so the dependency is visible in its type. -/
structure OpenObligation where
  id : String
  /-- `external`, `caller`, `platform` or `later`. -/
  owner : String
  source : Cite
  assumption : String
  hypothesis : Lean.Name
  /-- What the component observes when it does not hold, and the trace that shows it. -/
  ifViolated : String
  deriving Repr

/-- A place where the code (or a later design revision) departs from the design it implements. -/
structure DesignVsCodeGap where
  id : String
  design : Cite
  code : Cite
  designSays : String
  codeDoes : String
  /-- The `Tests/` theorem that executes the departure, or `none` when it is not observable. -/
  witness : Option String
  deriving Repr

end Model

namespace Model

inductive TrustStatus where
  | unreviewed | agentReviewed | humanReviewed | enforced | proved | unknown
  deriving Repr, DecidableEq

/-- How a modeled element relates to the system: `exact`, `over` (more behaviors than the
system), `under` (fewer) or `divergent`. -/
structure ApproxLedgerEntry where
  id : String
  element : String
  kind : String
  evidence : String
  trust : TrustStatus
  deriving Repr

end Model
