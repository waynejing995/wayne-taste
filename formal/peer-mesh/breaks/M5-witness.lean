import Model.Variant.Main.Impl

namespace Model.Witness
open Model Model.Main

/-- Retention deleted the chain parent; without chain_hop the reply is stored at hop 0. -/
theorem m5_reply_not_above_seen :
    (hrun MainVariant hinit [.insert 0 none none none, .inject 0, .retain 0]).seen = some 0 ∧
    (hstep MainVariant (hrun MainVariant hinit [.insert 0 none none none, .inject 0, .retain 0])
      (.clientSend 1 none)).rows 1 = some ⟨0, []⟩ := by
  decide

end Model.Witness
