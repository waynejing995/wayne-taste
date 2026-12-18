import Model.Variant.Main.Impl

namespace Model.Witness
open Model Model.Main

/-- After injecting a hop-0 message, a send without reply_to is stored at hop 0, not above it. -/
theorem m4_reply_not_above_seen :
    (hrun MainVariant hinit [.insert 0 none none none, .inject 0]).seen = some 0 ∧
    (hstep MainVariant (hrun MainVariant hinit [.insert 0 none none none, .inject 0]) (.clientSend 1 none)).rows 1
      = some ⟨0, []⟩ := by
  decide

end Model.Witness
