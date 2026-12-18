# Formal check: peer-mesh

Each message id is injected into an omp session at most once more than the number of times the receiving omp process died mid-delivery. An accepted message survives hub restarts until it is acknowledged or expires. Agent-to-agent chains stop at the hop cap, and a reply always sits above every hop the session injected since the last human prompt. When this breaks, a session repeats a peer's instruction, loses one, or two agents ping-pong without end.

sync_commit: 1adfa186d506d3d76b477bd917dd719b0e50b5cb
tool: Lean 4.35.0 (`core/lean-toolchain`), Veil 6f3645f79e4d75dcaea6d68c8878e6c19a7b9da4
run: `bash wayne-formal-verify/scripts/lean_gate.sh formal/peer-mesh/core` and `bash wayne-formal-verify/scripts/lean_gate.sh formal/peer-mesh/veil --veil <prebuilt Veil checkout>`
able-to-fail (each must report `mutation: caught`):

```bash
M=wayne-formal-verify/scripts/mutation_check.sh; B=formal/peer-mesh/breaks; V=<prebuilt Veil checkout>
bash $M formal/peer-mesh/veil $B/M1-no-memory-check.patch --property no_duplicate_injection --veil $V
bash $M formal/peer-mesh/veil $B/M2-restart-drops-queued.patch --property accepted_row_kept --veil $V
bash $M formal/peer-mesh/core $B/M3-no-hop-cap.patch --property Model.Main.insert_respects_cap --witness $B/M3-witness.lean
bash $M formal/peer-mesh/core $B/M4-client-drops-chain.patch --property Model.Main.client_reply_exceeds_seen --witness $B/M4-witness.lean
bash $M formal/peer-mesh/core $B/M5-client-drops-chain-hop.patch --property Model.Main.client_reply_exceeds_seen --witness $B/M5-witness.lean
```

The gate and mutation scripts ship once in this repository under `wayne-formal-verify/scripts/`, so they are referenced there and not copied here.

## Covers

| Property (theorem) | Files and functions | Bound | Obligations |
| --- | --- | --- | --- |
| `Model.Main.inject_bounded_by_crashes`, `inject_at_most_once`, `delivered_implies_injected` | `omp-config/extensions/peer-mesh.ts::deliver` (async, `injecting` set), `handleFrame` (welcome, acked), `connect` (listener guards), `session_shutdown`; `omp-config/peer-mesh/hub.ts::startHub` (hello, send with `findMessage`, ack) | none (one message id; APX-01 over-approximates) | OBL-NET-01, OBL-OMP-01, OBL-CALLER-01 |
| `Model.Main.queued_leaves_only_by_ack_or_expiry`, `connect_redelivers_queued` | `hub.ts::startHub` (startup sweep, hello drain, ack, sweep), `omp-config/peer-mesh/store.ts::openStore` (`queuedFor`, `ackTx`, `sweepTx`) | none | none |
| `Model.Main.auth_fail_closed` | `hub.ts::checkBearer`, `/ws` and `/v1/auth`; `extensions/peer-mesh.ts::probeAuth` | none | none |
| `Model.Main.insert_respects_cap`, `hop_bounded`, `chain_terminates`, `stored_parent_hop_lt` | `store.ts::openStore` (`insertTx`) | none | none |
| `Model.Main.client_reply_exceeds_seen` | `extensions/peer-mesh.ts::deliver` (chain parent), `peer_send`, `input` handler; `store.ts::openStore` (`insertTx`) | none (includes retention) | none |
| Veil `no_duplicate_injection`, `accepted_row_kept` (model check) | the same delivery transitions, several nodes and messages, several calls in flight per process | 29584 and 38048 states (instances in `veil/Model/Features/Main/MeshVeil.lean`) | OBL-CALLER-01 |

`core/Model/Variant/Main/Substrate.lean` lists the obligations and the approximation ledger (APX-01 to APX-10); `core/claims.txt` lists every theorem counted as proved.

## Does not cover

- Target resolution, `too_large`, `self_send`, list and history: request validation, covered by `omp-config/tests/peer-mesh-hub.test.ts`.
- The address lock, `same_host` refusal and the `probeAuth` timeout and generation check: covered by `omp-config/tests/peer-mesh-extension.test.ts`; the model takes one live process per address as OBL-CALLER-01.
- Lease expiry timing, heartbeats and reconnect backoff: liveness, covered by the hub and extension tests; the model lets sockets close at any time.
- omp dropping a follow-up it already accepted when omp itself crashes or shuts down, including a `sendUserMessage` call that resolves after `session_shutdown` (APX-06): outside the extension's control.
- A `msg_id` reused after retention deleted its row (APX-08): ids are fresh UUIDs, resent only within the 15 s pending window.

## When a change touches covered code

1. Run the check. A pass on an old description proves nothing; read the diff since `sync_commit` first.
2. If the model no longer describes the code, update the model from the code, rerun, and rerun every break in `breaks/`.
3. If a theorem fails, replay its counterexample against the code. A step the code cannot take is a model error. A trace the code can follow is a bug: report it, do not weaken the theorem.
4. Move `sync_commit` only after the model describes the code at the new commit and the check passes.
