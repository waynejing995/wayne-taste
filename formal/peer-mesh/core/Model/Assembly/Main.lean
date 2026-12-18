import Model.Variant.Main.Impl
import Model.Features.Main.Delivery
import Model.Features.Main.Hop

namespace Model.Main

theorem main_hop_bounded (evs : List HEv) (i : Nat) (r : Row)
    (h : (hrun MainVariant hinit evs).rows i = some r) : r.hop ≤ 6 :=
  hop_bounded MainVariant evs i r h

theorem main_chain_terminates (evs : List HEv) (l : List Nat)
    (h : ParentChain (hrun MainVariant hinit evs).rows l) : l.length ≤ 7 :=
  chain_terminates MainVariant evs l h

theorem main_client_reply_exceeds_seen (evs : List HEv) (id : Nat) (rt : Option Nat) (h : Nat) (r : Row)
    (hseen : (hrun MainVariant hinit evs).seen = some h)
    (hfresh : (hrun MainVariant hinit evs).rows id = none)
    (hnew : (hstep MainVariant (hrun MainVariant hinit evs) (.clientSend id rt)).rows id = some r) :
    h < r.hop :=
  client_reply_exceeds_seen MainVariant evs id rt h r hseen hfresh hnew

def ledgers : List OpenObligation × List DesignVsCodeGap × List ApproxLedgerEntry :=
  (obligations, gaps, approximations)

end Model.Main
