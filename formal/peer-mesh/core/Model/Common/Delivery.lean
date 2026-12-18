import Model.Common.Boundary

/-!
Delivery of one message id through the peer-mesh hub. Code: `omp-config/peer-mesh/hub.ts`,
`omp-config/peer-mesh/store.ts` and `omp-config/extensions/peer-mesh.ts` at the `sync_commit`
of `formal/peer-mesh/VERIFY.md`; citations name `<file>::<symbol>`.

Threat model: every actor is trusted (Wayne's own machines sharing one token). The bearer
check is modeled only as the boundary that keeps unauthenticated sockets from changing
state. The hub, the receiving extension and the transport are the modeled components; omp's
`sendUserMessage` and the file system are black boxes whose outcomes are event parameters.

One message id and one live process per address are modeled (OBL-CALLER-01, D21; the
`takeover` event names its violation). The deliver handler is asynchronous: it starts the
`sendUserMessage` call (`clientRecv`), other frames are read while the call is in flight
(`window`), and the call settles later (`clientMark` or `clientInjectFails`). Every
transition touches the state of one id only: the receiver set and the in-flight set are
per-id sets, and the receiver file is rewritten whole and synchronously, so another id's
write never drops this id's entry; dropping the other ids therefore only adds behaviors
(ledger APX-01, `over`).
-/

namespace Model

/-- `messages.status` for this id, plus `none` before the row exists (design.md `### Store`). -/
inductive Db where
  | none
  | queued
  | delivered
  | expired
  deriving Repr, DecidableEq

/-- Hub-to-client frames about this id (design.md `### Interfaces`, `HubFrame`). -/
inductive Down where
  | deliver
  | acked
  deriving Repr, DecidableEq

structure St where
  /-- Durable: SQLite row status. -/
  db : Db
  /-- Volatile: the recipient holds an authenticated socket registered under its address. -/
  connected : Bool
  /-- Volatile: frames on the recipient's socket, hub to client, in FIFO order (OBL-NET-01). -/
  down : List Down
  /-- Volatile: `ack` frames for this id on the socket, client to hub. -/
  up : Nat
  /-- Volatile: the id is in the extension's in-memory receiver set. -/
  mem : Bool
  /-- Durable: the id is in the receiver set file. -/
  pending : Bool
  /-- Volatile: a `sendUserMessage` call for the id is in flight (the id is in `injecting`). -/
  window : Bool
  /-- Ghost: `sendUserMessage` calls for this id that queued the text into an omp session,
  counted when the call settles, or at a process death while it is in flight. -/
  injections : Nat
  /-- Ghost: process deaths while the id was in flight or in memory without the file entry. -/
  crashes : Nat
  deriving Repr, DecidableEq

inductive Ev where
  /-- A sender's `send` frame for this id; `auth` is whether its socket passed the bearer check. -/
  | send (auth : Bool)
  /-- The recipient opens a socket and sends `hello`. -/
  | connect (auth : Bool)
  /-- The recipient's socket closes (network, lease 4408, client close). -/
  | disconnect
  /-- The hub process restarts: SIGTERM closes every socket with 1012; SQLite survives. -/
  | hubRestart
  /-- The client reads the head frame of its socket; a `deliver` of an id neither in memory
  nor in flight starts a `sendUserMessage` call. -/
  | clientRecv
  /-- The in-flight `sendUserMessage` call throws or its promise rejects; `queued` is whether
  omp queued the text anyway (OBL-OMP-01 says it never does). -/
  | clientInjectFails (queued : Bool)
  /-- Not a design transition: the client reads the newest frame first. It exists only so that
  OBL-NET-01 (FIFO transport) is an explicit hypothesis of the theorems that need it. -/
  | clientRecvReordered
  /-- The in-flight call resolves: the handler records the id and acks; `fileOk` is whether the
  `writeFileSync` + `renameSync` of the receiver set succeeded. -/
  | clientMark (fileOk : Bool)
  /-- The hub reads one `ack` frame. -/
  | hubRecvAck
  /-- The recipient's omp process dies or shuts down (no frame is read after
  `session_shutdown`); on restart the extension reloads the file. -/
  | clientCrash
  /-- The sweep finds the queued row past its TTL. -/
  | expire
  /-- Not a design transition: a second live omp process claims the address (design.md
  `## Failure and concurrency`, D21). The older process still reads the `deliver` already on
  its socket and injects it, and finishes a call already in flight; the newer one loads the
  file and connects. It exists only so that OBL-CALLER-01 (one live process per address) is
  an explicit hypothesis. -/
  | takeover
  deriving Repr, DecidableEq

def init : St := ⟨.none, false, [], 0, false, false, false, 0, 0⟩

/-- `extensions/peer-mesh.ts::handleFrame` on one frame `f`, with `rest` the other frames in order. -/
def recvFrame (s : St) (f : Down) (rest : List Down) : St :=
  match f with
  | .acked => { s with down := rest, mem := false, pending := false }   -- handleFrame `acked`
  | .deliver =>
    if s.mem then { s with down := rest, up := s.up + 1 }              -- deliver: known id, ack
    else if s.window then { s with down := rest }                      -- deliver: in flight, drop
    else { s with down := rest, window := true }                       -- deliver: start the call

def step (s : St) : Ev → St
  | .send auth =>
    if !auth then s                                -- hub.ts::checkBearer at /ws
    else if s.db ≠ .none then s                    -- hub.ts::startHub `send`: findMessage duplicate, nothing pushed (D20)
    else { s with db := .queued,                   -- hub.ts::startHub `send`: insert, then push if online
                  down := if s.connected then s.down ++ [.deliver] else s.down }
  | .connect auth =>
    -- hub.ts::checkBearer: 401; extensions/peer-mesh.ts::connect: no new socket while `current`
    -- is set (one live process per address, OBL-CALLER-01)
    if !auth || s.connected then s
    else { s with connected := true,
                  -- hub.ts::startHub `hello`: welcome, then every queued unexpired row as deliver
                  down := if s.db = .queued then [.deliver] else [],
                  -- extensions/peer-mesh.ts::handleFrame `welcome`: ack every id in the receiver set
                  up := if s.mem then 1 else 0 }
  | .disconnect => { s with connected := false, down := [], up := 0 }
  | .hubRestart => { s with connected := false, down := [], up := 0 }
  | .clientRecv =>
    match s.down with
    | [] => s
    | f :: rest => recvFrame s f rest
  | .clientInjectFails q =>
    if !s.window then s
    -- extensions/peer-mesh.ts::deliver catch: nothing recorded, nothing acked
    else { s with window := false, injections := if q then s.injections + 1 else s.injections }
  | .clientRecvReordered =>
    match s.down.reverse with
    | [] => s
    | f :: restRev => recvFrame s f restRev.reverse
  | .clientMark fileOk =>
    if !s.window then s
    else { s with window := false, mem := true,     -- extensions/peer-mesh.ts::deliver: memory, file, ack
                  injections := s.injections + 1,
                  pending := s.pending || fileOk,
                  up := if s.connected then s.up + 1 else s.up }
  | .hubRecvAck =>
    if s.up = 0 then s
    else { s with up := s.up - 1,                   -- store.ts::openStore ackTx: delivered only from queued
                  db := if s.db = .queued then .delivered else s.db,
                  down := s.down ++ [.acked] }       -- hub.ts::startHub `ack` always answers `acked`
  | .clientCrash =>
    { s with window := false, mem := s.pending,     -- restart reloads the set from the file
             injections := if s.window then s.injections + 1 else s.injections,
             crashes := if s.window || (s.mem && !s.pending) then s.crashes + 1 else s.crashes,
             connected := false, down := [], up := 0 }
  | .expire => if s.db = .queued then { s with db := .expired } else s
  | .takeover =>
    { s with injections := s.injections + (if .deliver ∈ s.down && !s.mem && !s.window then 1 else 0)
                                        + (if s.window then 1 else 0),
             connected := true, window := false, mem := s.pending,
             down := if s.db = .queued then [.deliver] else [],
             up := if s.pending then 1 else 0 }

def runTrace (s : St) (evs : List Ev) : St := evs.foldl step s

/-- OBL-NET-01: frames on one WebSocket arrive in the order they were sent (TCP + RFC 6455):
no trace reads a newer frame before an older one. -/
def FifoTrace (evs : List Ev) : Prop := ∀ e ∈ evs, e ≠ .clientRecvReordered

/-- OBL-OMP-01: a `sendUserMessage` call that throws or rejects queued nothing. -/
def ThrowQueuesNothing (evs : List Ev) : Prop := ∀ e ∈ evs, e ≠ .clientInjectFails true

/-- OBL-CALLER-01: one live omp process per address. -/
def OneProcessPerAddress (evs : List Ev) : Prop := ∀ e ∈ evs, e ≠ .takeover

/-- Traces in which the recipient's omp process never dies. -/
def NoClientCrash (evs : List Ev) : Prop := ∀ e ∈ evs, e ≠ .clientCrash

end Model
