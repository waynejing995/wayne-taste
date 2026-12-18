import * as crypto from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import type { Server, ServerWebSocket } from "bun";
import {
  DEFAULT_MAX_HOPS,
  LEASE_MS,
  MAX_TEXT_BYTES,
  parseClientFrame,
  type HubFrame,
  type PeerInfo,
} from "./protocol.ts";
import { openStore, type Store } from "./store.ts";

export interface HubOptions {
  listen: string;
  token: string;
  dbPath: string;
  maxHops: number;
  now?: () => number;
  sweepMs?: number;
  store?: Store;
}

export interface RunningHub {
  port: number;
  stop(): Promise<void>;
}

interface SocketState {
  peer?: string;
  lastFrame: number;
}

const DEFAULT_LISTEN = "127.0.0.1:18790";
const DEFAULT_SWEEP_MS = 30_000;
const NOTICE_DEDUPE_MS = 10 * 60_000;
const MIN_TOKEN_LENGTH = 16;
const STOP_GRACE_MS = 20;

function parseListen(listen: string): { hostname: string; port: number } {
  const idx = listen.lastIndexOf(":");
  if (idx <= 0 || idx === listen.length - 1) {
    throw new Error(`invalid listen address: ${listen}`);
  }
  let hostname = listen.slice(0, idx);
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    hostname = hostname.slice(1, -1);
  }
  const port = Number(listen.slice(idx + 1));
  if (!hostname || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid listen address: ${listen}`);
  }
  return { hostname, port };
}

function checkBearer(req: Request, expectedToken: Buffer): boolean {
  const auth = req.headers.get("authorization");
  if (!auth || !auth.startsWith("Bearer ")) return false;
  const candidate = Buffer.from(auth.slice(7), "utf8");
  if (candidate.length !== expectedToken.length) return false;
  return crypto.timingSafeEqual(candidate, expectedToken);
}

function sendFrame(ws: ServerWebSocket<SocketState>, frame: HubFrame): void {
  try {
    ws.send(JSON.stringify(frame));
  } catch {
    // socket may already be closing
  }
}

export function startHub(opts: HubOptions): RunningHub {
  if (typeof opts.token !== "string" || opts.token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`token must be at least ${MIN_TOKEN_LENGTH} characters`);
  }

  const { hostname, port: requestedPort } = parseListen(opts.listen);
  const now = opts.now ?? Date.now;
  const sweepMs = opts.sweepMs ?? DEFAULT_SWEEP_MS;
  const tokenBuf = Buffer.from(opts.token, "utf8");
  const ownsStore = !opts.store;
  const store = opts.store ?? openStore(opts.dbPath);

  const sockets = new Map<string, ServerWebSocket<SocketState>>();
  const allSockets = new Set<ServerWebSocket<SocketState>>();
  const lastNoticeAt = new Map<string, number>();
  let lastError: string | null = null;
  let stopPromise: Promise<void> | null = null;

  function logEvent(event: string, fields: Record<string, unknown> = {}): void {
    const line = JSON.stringify({ ts: new Date(now()).toISOString(), event, ...fields });
    process.stderr.write(line + "\n");
  }

  function recordDatabaseFault(err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    lastError = msg;
    const currentNow = now();
    logEvent("fault", { message: msg });
    const prev = lastNoticeAt.get(msg);
    if (prev === undefined || currentNow - prev >= NOTICE_DEDUPE_MS) {
      lastNoticeAt.set(msg, currentNow);
      const notice: HubFrame = { t: "notice", kind: "hub_error", message: msg };
      for (const s of sockets.values()) {
        sendFrame(s, notice);
      }
    }
    return msg;
  }

  function runSweep(): void {
    const currentNow = now();
    for (const ws of Array.from(allSockets)) {
      if (currentNow - ws.data.lastFrame > LEASE_MS) {
        const peer = ws.data.peer;
        if (peer !== undefined && sockets.get(peer) === ws) {
          sockets.delete(peer);
        }
        allSockets.delete(ws);
        try {
          ws.close(4408, "lease expired");
        } catch {
          // ignore
        }
      }
    }

    try {
      const expired = store.sweep(currentNow);
      for (const m of expired) {
        const senderWs = sockets.get(m.from);
        if (senderWs) {
          sendFrame(senderWs, {
            t: "notice",
            kind: "expired",
            msg_id: m.msg_id,
            message: `message ${m.msg_id} to ${m.to} expired`,
          });
        }
      }
      lastError = null;
    } catch (err) {
      recordDatabaseFault(err);
    }
  }

  let server: Server<SocketState>;
  try {
    server = Bun.serve<SocketState>({
      hostname,
      port: requestedPort,
      fetch(req, srv) {
        const url = new URL(req.url);
        if (req.method !== "GET") {
          return new Response("Not Found", { status: 404 });
        }

        if (url.pathname === "/healthz") {
          if (lastError !== null) {
            return Response.json({ ok: false, last_error: lastError }, { status: 503 });
          }
          try {
            const peers = store.knownPeers();
            let queued = 0;
            for (const p of peers) {
              queued += store.queuedFor(p.peer).length;
            }
            return Response.json({ ok: true, online: sockets.size, queued }, { status: 200 });
          } catch (err) {
            const msg = recordDatabaseFault(err);
            return Response.json({ ok: false, last_error: msg }, { status: 503 });
          }
        }

        if (url.pathname === "/v1/auth") {
          return checkBearer(req, tokenBuf)
            ? new Response(null, { status: 204 })
            : new Response("Unauthorized", { status: 401 });
        }

        if (url.pathname === "/ws") {
          if (!checkBearer(req, tokenBuf)) {
            return new Response("Unauthorized", { status: 401 });
          }
          const upgraded = srv.upgrade(req, { data: { lastFrame: now() } });
          if (!upgraded) {
            return new Response("Upgrade failed", { status: 400 });
          }
          return undefined;
        }

        return new Response("Not Found", { status: 404 });
      },
      websocket: {
        open(ws) {
          ws.data.lastFrame = now();
          allSockets.add(ws);
        },
        close(ws, code) {
          allSockets.delete(ws);
          const peer = ws.data.peer;
          if (peer !== undefined && sockets.get(peer) === ws) {
            sockets.delete(peer);
          }
          logEvent("close", { peer: peer ?? null, code });
        },
        message(ws, raw) {
          let currentReq: string | undefined;
          try {
            const rawText =
              typeof raw === "string"
                ? raw
                : raw instanceof Uint8Array
                  ? Buffer.from(raw).toString("utf8")
                  : String(raw);
            const currentNow = now();
            ws.data.lastFrame = currentNow;

            const parsed = parseClientFrame(rawText);
            if (ws.data.peer === undefined) {
              if ("error" in parsed || parsed.t !== "hello") {
                ws.close(4400, "first frame must be hello");
                return;
              }
            }

            if ("error" in parsed) {
              sendFrame(ws, { t: "error", code: "bad_frame", message: parsed.message });
              return;
            }

            switch (parsed.t) {
              case "hello": {
                store.upsertPeer(
                  {
                    peer: parsed.peer,
                    host: parsed.host,
                    name: parsed.name,
                    session: parsed.session,
                    cwd: parsed.cwd,
                  },
                  currentNow,
                );
                if (ws.data.peer !== undefined && ws.data.peer !== parsed.peer && sockets.get(ws.data.peer) === ws) {
                  sockets.delete(ws.data.peer);
                }
                const prev = sockets.get(parsed.peer);
                sockets.set(parsed.peer, ws);
                if (prev && prev !== ws) {
                  logEvent("supersede", { peer: parsed.peer });
                  try {
                    prev.close(4409, "superseded");
                  } catch {
                    // ignore
                  }
                }
                ws.data.peer = parsed.peer;
                logEvent("register", { peer: parsed.peer });

                sendFrame(ws, {
                  t: "welcome",
                  peer: parsed.peer,
                  max_hops: opts.maxHops,
                  lease_ms: LEASE_MS,
                });

                const queued = store.queuedFor(parsed.peer);
                for (const m of queued) {
                  sendFrame(ws, {
                    t: "deliver",
                    msg_id: m.msg_id,
                    from: m.from,
                    text: m.text,
                    hop: m.hop,
                    max_hops: opts.maxHops,
                    deliver_as: m.deliver_as,
                    created_at: m.created_at,
                  });
                }
                break;
              }

              case "hb": {
                store.touchPeer(ws.data.peer!, currentNow);
                sendFrame(ws, { t: "hb_ok" });
                break;
              }

              case "send": {
                currentReq = parsed.req;
                if (Buffer.byteLength(parsed.text, "utf8") > MAX_TEXT_BYTES) {
                  sendFrame(ws, {
                    t: "error",
                    req: parsed.req,
                    code: "too_large",
                    message: `message text exceeds ${MAX_TEXT_BYTES} bytes`,
                  });
                  return;
                }

                const known = store.knownPeers();
                let resolvedTo: string;
                if (known.some((p) => p.peer === parsed.to)) {
                  resolvedTo = parsed.to;
                } else {
                  const hostPeers = known.filter((p) => p.host === parsed.to);
                  const onlineHostPeers = hostPeers.filter((p) => sockets.has(p.peer));
                  if (onlineHostPeers.length === 1) {
                    resolvedTo = onlineHostPeers[0].peer;
                  } else if (onlineHostPeers.length > 1) {
                    sendFrame(ws, {
                      t: "error",
                      req: parsed.req,
                      code: "ambiguous_target",
                      message: `ambiguous host target: ${parsed.to}`,
                      candidates: onlineHostPeers.map((p) => p.peer).sort(),
                    });
                    return;
                  } else if (hostPeers.length === 1) {
                    resolvedTo = hostPeers[0].peer;
                  } else if (hostPeers.length > 1) {
                    sendFrame(ws, {
                      t: "error",
                      req: parsed.req,
                      code: "ambiguous_target",
                      message: `ambiguous host target: ${parsed.to}`,
                      candidates: hostPeers.map((p) => p.peer).sort(),
                    });
                    return;
                  } else {
                    sendFrame(ws, {
                      t: "error",
                      req: parsed.req,
                      code: "unknown_peer",
                      message: `unknown peer: ${parsed.to}`,
                    });
                    return;
                  }
                }

                if (resolvedTo === ws.data.peer) {
                  sendFrame(ws, {
                    t: "error",
                    req: parsed.req,
                    code: "self_send",
                    message: "cannot send message to self",
                  });
                  return;
                }

                const inserted = store.insertMessage({
                  msg_id: parsed.msg_id,
                  from: ws.data.peer!,
                  to: resolvedTo,
                  text: parsed.text,
                  deliver_as: parsed.deliver_as,
                  reply_to: parsed.reply_to,
                  chain: parsed.chain,
                  chainHop: parsed.chain_hop,
                  now: currentNow,
                  maxHops: opts.maxHops,
                });

                if ("error" in inserted) {
                  sendFrame(ws, {
                    t: "error",
                    req: parsed.req,
                    code: inserted.error,
                    message:
                      inserted.error === "hop_limit"
                        ? `hop limit (${opts.maxHops}) exceeded`
                        : `unknown reply_to: ${parsed.reply_to}`,
                  });
                  return;
                }

                if (inserted.status === "duplicate") {
                  sendFrame(ws, {
                    t: "sent",
                    req: parsed.req,
                    msg_id: parsed.msg_id,
                    to: resolvedTo,
                    status: "duplicate",
                    hop: inserted.hop,
                  });
                  return;
                }

                const recipientWs = sockets.get(resolvedTo);
                const status = recipientWs ? "pushed" : "queued";
                sendFrame(ws, {
                  t: "sent",
                  req: parsed.req,
                  msg_id: parsed.msg_id,
                  to: resolvedTo,
                  status,
                  hop: inserted.hop,
                });
                if (recipientWs) {
                  sendFrame(recipientWs, {
                    t: "deliver",
                    msg_id: parsed.msg_id,
                    from: ws.data.peer!,
                    text: parsed.text,
                    hop: inserted.hop,
                    max_hops: opts.maxHops,
                    deliver_as: parsed.deliver_as,
                    created_at: currentNow,
                  });
                }
                break;
              }

              case "ack": {
                const status = store.ack(parsed.msg_id, currentNow);
                sendFrame(ws, { t: "acked", msg_id: parsed.msg_id, status });
                break;
              }

              case "list": {
                currentReq = parsed.req;
                const known = store.knownPeers();
                const peers: PeerInfo[] = known.map((p) => ({
                  ...p,
                  online: sockets.has(p.peer),
                }));
                sendFrame(ws, { t: "peers", req: parsed.req, peers });
                break;
              }

              case "history": {
                currentReq = parsed.req;
                const messages = store.history(ws.data.peer!, parsed.peer, parsed.limit);
                sendFrame(ws, { t: "history", req: parsed.req, messages });
                break;
              }
            }
          } catch (err) {
            const msg = recordDatabaseFault(err);
            sendFrame(ws, {
              t: "error",
              ...(currentReq !== undefined ? { req: currentReq } : {}),
              code: "internal",
              message: msg,
            });
          }
        },
      },
    });
  } catch (err) {
    if (ownsStore) {
      try {
        store.close();
      } catch {
        // ignore
      }
    }
    throw err;
  }

  const timer = setInterval(runSweep, sweepMs);
  const actualPort = server.port ?? requestedPort;
  logEvent("listening", { port: actualPort, listen: opts.listen });

  return {
    port: actualPort,
    stop(): Promise<void> {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        clearInterval(timer);
        logEvent("stop");
        const hadSockets = allSockets.size > 0;
        if (hadSockets) {
          for (const ws of Array.from(allSockets)) {
            try {
              ws.close(1012, "hub restart");
            } catch {
              allSockets.delete(ws);
            }
          }
          // Let loopback sockets flush the 1012 close frame before stopping the listener.
          const flush = Promise.withResolvers<void>();
          const flushTimer = setTimeout(flush.resolve, STOP_GRACE_MS);
          await flush.promise;
          clearTimeout(flushTimer);
        }
        allSockets.clear();
        sockets.clear();

        const stopGrace = Promise.withResolvers<void>();
        const stopTimer = setTimeout(stopGrace.resolve, STOP_GRACE_MS);
        try {
          await Promise.race([server.stop(true), stopGrace.promise]);
        } finally {
          clearTimeout(stopTimer);
          if (ownsStore) {
            try {
              store.close();
            } catch {
              // ignore
            }
          }
        }
      })();
      return stopPromise;
    },
  };
}

if (import.meta.main) {
  const token = process.env.PEER_MESH_TOKEN;
  if (!token || token.length < MIN_TOKEN_LENGTH) {
    process.stderr.write(
      JSON.stringify({
        ts: new Date().toISOString(),
        event: "fault",
        message: `PEER_MESH_TOKEN must be set and at least ${MIN_TOKEN_LENGTH} characters`,
      }) + "\n",
    );
    process.exit(1);
  }

  const listen = process.env.PEER_MESH_LISTEN || DEFAULT_LISTEN;
  const dbPath =
    process.env.PEER_MESH_DB || path.join(os.homedir(), ".wayne", "peer-mesh", "hub.db");
  const rawMaxHops = process.env.PEER_MESH_MAX_HOPS;
  let maxHops = DEFAULT_MAX_HOPS;
  if (rawMaxHops !== undefined && rawMaxHops !== "") {
    const parsed = Number(rawMaxHops);
    if (!Number.isInteger(parsed) || parsed < 0) {
      process.stderr.write(
        JSON.stringify({
          ts: new Date().toISOString(),
          event: "fault",
          message: `PEER_MESH_MAX_HOPS must be a non-negative integer`,
        }) + "\n",
      );
      process.exit(1);
    }
    maxHops = parsed;
  }

  let hub: RunningHub;
  try {
    hub = startHub({ listen, token, dbPath, maxHops });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      JSON.stringify({ ts: new Date().toISOString(), event: "fault", message: msg }) + "\n",
    );
    process.exit(1);
  }

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void hub.stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
