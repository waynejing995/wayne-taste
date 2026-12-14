import Model.Common.Contract

namespace Model.Main

/-- `MAX_BATCH`, <file>:<line> at <sha>. -/
def batchCap : Nat := 256

def obligations : List OpenObligation := [
  { id := "OBL-EXT-01", owner := "external"
    source := { file := "<design>.md", lines := "<line>", rev := "<doc revision>" }
    assumption := "The store answers every request it accepts with a payload."
    hypothesis := ``Model.StoreAnswers
    ifViolated := "No acknowledgement is recorded; see cex_store_error_clears_ack." }
]

end Model.Main
