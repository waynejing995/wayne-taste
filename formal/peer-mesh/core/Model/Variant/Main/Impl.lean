import Model.Variant.Main.Substrate

namespace Model.Main

/-- The code at the `sync_commit` of `formal/peer-mesh/VERIFY.md`. -/
structure MainVariant

instance : Variant MainVariant where
  maxHops := maxHops

/-- Code mode: every modeled transition was read against the code; no departure found. -/
def gaps : List DesignVsCodeGap := []

end Model.Main
