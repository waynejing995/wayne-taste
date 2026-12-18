import Model.Common.Delivery
import Model.Common.Hop

namespace Model.Main

/-- `DEFAULT_MAX_HOPS`, `omp-config/peer-mesh/protocol.ts:10` (default 6). -/
def maxHops : Nat := 6

def obligations : List OpenObligation := [
  { id := "OBL-NET-01", owner := "platform"
    source := { file := "omp-config/extensions/peer-mesh.ts", lines := "341-385 (connect: one WebSocket)", rev := "sync_commit" }
    assumption := "Frames on one WebSocket reach the peer in the order they were sent (TCP, RFC 6455)."
    hypothesis := ``Model.FifoTrace
    ifViolated := "An acked frame overtaking a deliver frame removes the id from the receiver set first; the id is injected twice. See Model.Tests.trace_reorder_duplicates." },
  { id := "OBL-OMP-01", owner := "external"
    source := { file := "omp-config/extensions/peer-mesh.ts", lines := "232-237", rev := "sync_commit" }
    assumption := "A pi.sendUserMessage call that throws queued nothing into the session."
    hypothesis := ``Model.ThrowQueuesNothing
    ifViolated := "The unrecorded id is redelivered after reconnect and injected again. See Model.Tests.trace_throw_after_queue_duplicates." },
  { id := "OBL-CALLER-01", owner := "caller"
    source := { file := "omp-config/peer-mesh/protocol.ts", lines := "486-487 (PEER_MESH_NAME from env only)", rev := "sync_commit" }
    assumption := "One live omp process per peer address (PEER_MESH_NAME comes from the process environment only)."
    hypothesis := ``Model.OneProcessPerAddress
    ifViolated := "A deliver already on the older socket and the redelivery to the newer one are each injected once. See Model.Tests.trace_takeover_duplicates." }
]

def approximations : List ApproxLedgerEntry := [
  { id := "APX-01", element := "Lean core delivery: one message id"
    kind := "over"
    evidence := "Hub and extension transitions touch one id; the synchronous deliver handler (extensions/peer-mesh.ts:227-244, D19) blocks other ids while it runs, so dropping them only adds interleavings."
    trust := .agentReviewed },
  { id := "APX-02", element := "Deliver handler as clientRecv then clientMark, with crash points between and after"
    kind := "exact"
    evidence := "extensions/peer-mesh.ts:227-246 (D19): check, sendUserMessage (returns void), memory, writeFileSync+renameSync, ack, with no await."
    trust := .agentReviewed },
  { id := "APX-03", element := "SQLite rows survive hubRestart"
    kind := "exact"
    evidence := "store.ts:79 (WAL, synchronous=FULL); hub.ts answers each frame after the store call returns."
    trust := .unreviewed },
  { id := "APX-04", element := "Veil: one boolean per frame kind and message; chAck kept nondeterministically after hubAck"
    kind := "over"
    evidence := "At most one deliver per message per socket epoch (send pushes only a fresh row, D20; connect resets the socket). Several ack/acked frames collapse into one boolean; a repeated acked is idempotent and no deliver follows an acked (Lean core invariant Sorted). chAck := * allows extra hub acks."
    trust := .agentReviewed },
  { id := "APX-05", element := "Veil: FIFO as guard not chDel on recvAcked"
    kind := "exact"
    evidence := "Lean core invariant Sorted (Model.Main.Inv.sorted): no deliver frame follows an acked frame of the same id."
    trust := .proved },
  { id := "APX-06", element := "omp keeps a follow-up it accepted"
    kind := "under"
    evidence := "Outside the model: an omp crash after sendUserMessage returned may drop the queued follow-up; design.md ## Failure and concurrency states it."
    trust := .unknown },
  { id := "APX-07", element := "Second live process per address modeled as one takeover event"
    kind := "over"
    evidence := "takeover lets the older process inject an in-flight deliver and connects the newer one; theorems exclude it through OBL-CALLER-01."
    trust := .agentReviewed },
  { id := "APX-08", element := "Retention: finished rows are deleted after 30 days"
    kind := "under"
    evidence := "Hop model: retain hides a row from the store's reads (visible) and client_reply_exceeds_seen holds across it (Model.Tests.trace_retained_chain_keeps_hop); msg_ids are never reused (fresh UUIDs, resent only within the 15 s pending window), so the duplicate check reads every row ever stored. Delivery model: rows are kept; a reused msg_id after deletion could be delivered again."
    trust := .agentReviewed },
  { id := "APX-09", element := "connect requires the hub to hold no socket for the address"
    kind := "under"
    evidence := "The hub can still hold the old socket of the same process (lease lag) when hello arrives; acks buffered on it may be processed after the new hello. A bounded explicit-state variant run by the round-2 reviewer (530 and 756 states) found no violation of injections <= crashes + 1."
    trust := .agentReviewed },
  { id := "APX-10", element := "acked path: removing the id from the receiver file succeeds"
    kind := "under"
    evidence := "A failed removal leaves a stale id in the file; after a restart the id is known and only acked, never injected; no safety claim depends on the removal; the auxiliary invariant pendMem holds only for a successful removal."
    trust := .agentReviewed }
]

end Model.Main
