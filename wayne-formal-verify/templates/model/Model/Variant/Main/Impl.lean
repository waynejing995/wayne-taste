import Model.Common.Contract
import Model.Variant.Main.Substrate

namespace Model.Main

/-- The concrete variant, mirroring <repo> at <sha>. -/
structure MainVariant

instance : Variant MainVariant where
  batchCap := batchCap
  keepsAck := true   -- <file>:<line>: copies the payload into the ack

def gaps : List DesignVsCodeGap := [
  { id := "GAP-01"
    design := { file := "<design>.md", lines := "<line>", rev := "<doc revision>" }
    code := { file := "<file>", lines := "<line>", rev := "<sha>" }
    designSays := "The acknowledgement carries the store status, up to 16 bits."
    codeDoes := "The acknowledgement is cast to 8 bits, so a status above 255 wraps."
    witness := some "cex_ack_wraps" }
]

end Model.Main
