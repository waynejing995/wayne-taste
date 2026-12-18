import Model.Variant.Main.Impl

namespace Model.Witness
open Model Model.Main

/-- Eight chained inserts: without the cap the eighth row is stored with hop 7 > 6. -/
theorem m3_hop_exceeds_cap :
    ∃ r, (hrun MainVariant hinit
      [.insert 0 none none none, .insert 1 (some 0) none none, .insert 2 (some 1) none none, .insert 3 (some 2) none none,
       .insert 4 (some 3) none none, .insert 5 (some 4) none none, .insert 6 (some 5) none none, .insert 7 (some 6) none none]).rows 7 = some r
      ∧ r.hop > 6 := by
  refine ⟨⟨7, [6]⟩, ?_, by decide⟩
  decide

end Model.Witness
