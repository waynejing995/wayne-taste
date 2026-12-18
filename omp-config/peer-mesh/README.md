# peer-mesh — cross-host omp peer messaging

peer-mesh lets omp sessions on different machines send each other messages. One hub runs on a single host. Every other host reaches it through an SSH port forward, so no host opens an inbound port and the token never crosses the network in clear text.

## What's here

| File | Role | Installed to |
| --- | --- | --- |
| `hub.ts` | hub: WebSocket relay, queue and SQLite store | run in place from the repository |
| `peer-mesh-hub.service` | user unit that runs the hub on the hub host | `~/.config/systemd/user/` |
| `peer-mesh-tunnel.service` | user unit that forwards the hub port over SSH on each remote host | `~/.config/systemd/user/` |
| `../extensions/peer-mesh.ts` | omp extension: `peer_*` tools and `/peers` | `~/.omp/agent/extensions/` (symlink) |

## Topology

- **Hub host:** runs `peer-mesh-hub.service`, listening on `127.0.0.1:18790`. Local omp sessions connect to it directly.
- **Every other host:** runs `peer-mesh-tunnel.service`, which forwards its local `127.0.0.1:18790` to the hub host's `127.0.0.1:18790` over SSH. Its omp sessions connect to their own local port.

Each remote host needs a running tunnel. The hub host is the only relay.

## Environment files

Every file lives outside the repository. Use mode 600. The repository holds the names only.

### Hub: `~/.wayne/secrets/peer-mesh.env`

```bash
PEER_MESH_TOKEN=<token>
PEER_MESH_LISTEN=127.0.0.1:18790
PEER_MESH_DB=~/.wayne/peer-mesh/hub.db
PEER_MESH_MAX_HOPS=6
```

`PEER_MESH_TOKEN` is required and must be at least 16 characters. `PEER_MESH_LISTEN`, `PEER_MESH_DB` and `PEER_MESH_MAX_HOPS` may be omitted; the values shown are the defaults.

A leading `~/` in `PEER_MESH_DB` is expanded to the home directory by the hub; systemd does not expand it. `PEER_MESH_MAX_HOPS` must be an integer of at least 1. The hub unit runs with `UMask=0077`. The hub sets the database directory to mode 700 and the database files to mode 600, and refuses to start when that directory is writable by other users (such as `/tmp`) or owned by another user.

The hub unit also reads `~/.wayne/config.env`, which must define `WAYNE_SKILLS_DIR` as the path of this repository.

### Client: `~/.wayne/secrets/peer-mesh.env`

```bash
PEER_MESH_URL=ws://127.0.0.1:18790/ws
PEER_MESH_TOKEN=<token>
PEER_MESH_HOST=<host>        # optional
```

Use the same token as the hub. The client reads this file on the hub host as well as on remote hosts. `PEER_MESH_ENV` in the process environment points the client at another file. `PEER_MESH_NAME` (the session's name in its `host:name` address) is read only from the process environment, never from this file, so that two sessions cannot share a name by accident.

### Tunnel: `~/.wayne/secrets/peer-mesh-tunnel.env` (remote hosts only)

```bash
PEER_MESH_HUB_SSH=<hub-host>
PEER_MESH_PORT=18790
```

`PEER_MESH_HUB_SSH` is the SSH destination of the hub host: a host name, an `ssh_config` alias, or `user@host`. The SSH key for that destination must already work without a password prompt. The tunnel unit runs `ssh -N`, so there is no shell on the remote end. The tunnel binds only `127.0.0.1` on the remote host whatever `GatewayPorts` says in ssh_config, and runs with `BatchMode=yes`, so a missing key fails the unit instead of waiting for a password.

## Token

Generate one token and copy it to the hub's env file and to each client's env file:

```bash
openssl rand -hex 32
```

Never commit it, paste it into a chat, or put it in a file under the repository.

## Install

On the hub host:

```bash
mkdir -p ~/.config/systemd/user ~/.wayne/secrets
cp omp-config/peer-mesh/peer-mesh-hub.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now peer-mesh-hub.service
```

On each remote host:

```bash
mkdir -p ~/.config/systemd/user ~/.wayne/secrets
cp omp-config/peer-mesh/peer-mesh-tunnel.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now peer-mesh-tunnel.service
```

On every host that runs omp, `omp-config/sync.sh` links the extension into `~/.omp/agent/extensions/`. Start a new omp session after that.

User units stop when the user's last session ends. To keep the hub and tunnels running across logouts and reboots, enable lingering once per host: `loginctl enable-linger "$USER"`.

## Check

```bash
systemctl --user status peer-mesh-hub.service
curl -sS http://127.0.0.1:18790/healthz
```

`/healthz` returns `200 {"ok":true,...}` when the hub is serving. It returns `503 {"ok":false,"last_error":"..."}` when it is not. On a remote host, run the same `curl` to check the tunnel: it reaches the hub through the forward.

## Same machine or other machine

peer-mesh is only for sessions on different machines. Sessions on the same machine must use omp's built-in local peer talk: list them with `agent://peers?all` and message one with `agent://<pid>`. `peer_send` refuses a target on the sender's own host with `same_host`.

## Use

In an omp session:

| Input | Effect |
| --- | --- |
| `/peers` | shows your own address, the connection state and the peer list |
| `/peers reconnect` | resets the backoff and reconnects now |

The model has three tools:

| Tool | Use |
| --- | --- |
| `peer_list` | list peers with online state and last-seen time |
| `peer_send` | send `text` to a peer `to`; `deliver_as` is `followUp` or `steer`; `reply_to` threads a reply |
| `peer_history` | read recent messages, optionally filtered by `peer`; `limit` defaults to 20, maximum 200 |

Use the address exactly as `/peers` or `peer_list` prints it.

Each address belongs to one live omp process. A session takes a lock file `~/.wayne/peer-mesh/client/<address>.lock`; a second live session on the same host with the same address (for example `PEER_MESH_NAME` exported in a shell rc) does not connect and shows `mesh: address in use by pid <pid>` (or `by another process` when the lock file holds no pid) until the first exits and `/peers reconnect` runs. Give every host its own `PEER_MESH_HOST` (or a distinct hostname): two hosts with one host label are not detected, and the hub keeps only the newest connection (close code 4409).

Messages are capped at 32 KiB. `PEER_MESH_MAX_HOPS` bounds how many hops a chain of messages may take. A host offline for more than 24 hours loses its queued mail as expired, and the sender is told.

## Tests

```bash
cd omp-config && bun install && bun test tests/peer-mesh
```

## Teardown

Stop the unit and remove its file. On the hub host:

```bash
systemctl --user disable --now peer-mesh-hub.service
rm ~/.config/systemd/user/peer-mesh-hub.service
systemctl --user daemon-reload
```

On each remote host:

```bash
systemctl --user disable --now peer-mesh-tunnel.service
rm ~/.config/systemd/user/peer-mesh-tunnel.service
systemctl --user daemon-reload
```

Remove the extension and its env file:

```bash
rm ~/.omp/agent/extensions/peer-mesh.ts
rm ~/.wayne/secrets/peer-mesh.env ~/.wayne/secrets/peer-mesh-tunnel.env
```

The database at `~/.wayne/peer-mesh/hub.db`, the receiver files and the `.lock` files in `~/.wayne/peer-mesh/client/` remain until you delete them. Delete them only after the extension is removed.

## Rollback

| Action | Result |
| --- | --- |
| Remove `~/.omp/agent/extensions/peer-mesh.ts` or the client env file | the extension is off at the next omp start, with no residue |
| Stop the hub unit | all cross-host messaging stops; queued rows stay in the database and are delivered when the hub starts again |
| Delete the hub database | queued messages are lost; nothing else depends on it |
| Delete `~/.wayne/peer-mesh/client/` | receiver files are gone; delete only after the extension is removed |
