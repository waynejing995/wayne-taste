import { afterEach, describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseHubFrame, type HubFrame } from "../peer-mesh/protocol.ts";

const VALID_TOKEN = "peer-mesh-test-token-fixture";
const HUB_ENTRY = path.resolve(import.meta.dir, "../peer-mesh/hub.ts");

const tempDirs: string[] = [];
const procs: Subprocess[] = [];
const sockets: WebSocket[] = [];

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peer-mesh-restart-"));
  tempDirs.push(dir);
  return path.join(dir, "hub.db");
}

async function spawnCliHub(dbPath: string): Promise<{
  proc: Subprocess;
  port: number;
}> {
  const proc = Bun.spawn(["bun", "run", HUB_ENTRY], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      PEER_MESH_TOKEN: VALID_TOKEN,
      PEER_MESH_LISTEN: "127.0.0.1:0",
      PEER_MESH_DB: dbPath,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(proc);

  const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + 5000;

  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    for (const line of buf.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { event?: string; port?: number };
        if (parsed.event === "listening" && typeof parsed.port === "number") {
          reader.releaseLock();
          return { proc, port: parsed.port };
        }
      } catch {
        // ignore non-json line
      }
    }
  }
  reader.releaseLock();
  throw new Error(`Hub CLI did not emit listening event in time. stderr=${buf}`);
}

async function openPeer(port: number, peer: string) {
  const [host, name] = peer.split(":");
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { Authorization: `Bearer ${VALID_TOKEN}` },
  });
  sockets.push(ws);

  const frames: HubFrame[] = [];
  const waiters: Array<{
    predicate: (f: HubFrame) => boolean;
    resolve: (f: HubFrame) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const closedDeferred = Promise.withResolvers<{ code: number; reason: string }>();

  ws.addEventListener("message", (ev) => {
    const parsed = parseHubFrame(typeof ev.data === "string" ? ev.data : String(ev.data));
    if ("error" in parsed) return;
    for (let i = 0; i < waiters.length; i++) {
      const w = waiters[i];
      if (w.predicate(parsed)) {
        waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(parsed);
        return;
      }
    }
    frames.push(parsed);
  });

  ws.addEventListener("close", (ev) => {
    closedDeferred.resolve({ code: ev.code, reason: ev.reason });
    while (waiters.length > 0) {
      const w = waiters.shift()!;
      clearTimeout(w.timer);
      w.reject(new Error(`WebSocket closed (${ev.code})`));
    }
  });

  const opened = Promise.withResolvers<void>();
  ws.addEventListener("open", () => opened.resolve(), { once: true });
  ws.addEventListener("error", () => opened.reject(new Error("WebSocket error")), { once: true });
  await opened.promise;

  ws.send(
    JSON.stringify({
      t: "hello",
      v: 1,
      peer,
      host,
      name,
      session: `sess-${peer}`,
      cwd: "/tmp",
    }),
  );

  function nextFrame(predicate: (f: HubFrame) => boolean = () => true, timeoutMs = 3000): Promise<HubFrame> {
    const idx = frames.findIndex(predicate);
    if (idx >= 0) return Promise.resolve(frames.splice(idx, 1)[0]);
    const deferred = Promise.withResolvers<HubFrame>();
    const timer = setTimeout(() => {
      const i = waiters.findIndex((w) => w.resolve === deferred.resolve);
      if (i >= 0) waiters.splice(i, 1);
      deferred.reject(new Error(`Timed out waiting for frame (${timeoutMs}ms)`));
    }, timeoutMs);
    waiters.push({ predicate, resolve: deferred.resolve, reject: deferred.reject, timer });
    return deferred.promise;
  }

  await nextFrame((f) => f.t === "welcome");

  return {
    ws,
    frames,
    closed: closedDeferred.promise,
    nextFrame,
    send(frame: unknown) {
      ws.send(JSON.stringify(frame));
    },
  };
}

afterEach(async () => {
  while (sockets.length > 0) {
    const ws = sockets.pop()!;
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close();
      }
    } catch {
      // ignore
    }
  }
  while (procs.length > 0) {
    const p = procs.pop()!;
    try {
      p.kill("SIGKILL");
      await p.exited;
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("U23: CLI hub SIGTERM restart persistence", () => {
  test("queues for offline B, closes A with 1012 on SIGTERM, delivers once after restart, and ack marks delivered", async () => {
    const dbPath = makeTempDb();

    // 1. Start first hub child process
    const hub1 = await spawnCliHub(dbPath);
    const a1 = await openPeer(hub1.port, "h1:a");

    // Register B once so it is a known peer, then disconnect B
    const b1 = await openPeer(hub1.port, "h1:b");
    b1.ws.close();
    await b1.closed;

    // A queues message for offline B
    a1.send({
      t: "send",
      req: "s1",
      msg_id: "persist-1",
      to: "h1:b",
      text: "survives restart",
      deliver_as: "followUp",
    });
    const sent = (await a1.nextFrame((f) => f.t === "sent" && f.req === "s1")) as Extract<HubFrame, { t: "sent" }>;
    expect(sent.status).toBe("queued");

    // 2. SIGTERM -> A's socket closes with 1012 and child exits 0
    hub1.proc.kill("SIGTERM");
    const closedA = await a1.closed;
    expect(closedA.code).toBe(1012);
    const exit1 = await hub1.proc.exited;
    expect(exit1).toBe(0);

    // 3. Restart child hub on same DB
    const hub2 = await spawnCliHub(dbPath);
    const b2 = await openPeer(hub2.port, "h1:b");

    const deliv = (await b2.nextFrame((f) => f.t === "deliver")) as Extract<HubFrame, { t: "deliver" }>;
    expect(deliv).toMatchObject({
      t: "deliver",
      msg_id: "persist-1",
      from: "h1:a",
      text: "survives restart",
      hop: 0,
    });

    // Sync via hb_ok before asserting only one deliver arrived
    b2.send({ t: "hb" });
    await b2.nextFrame((f) => f.t === "hb_ok");
    expect(b2.frames.filter((f) => f.t === "deliver")).toHaveLength(0);

    // 4. Ack -> delivered
    b2.send({ t: "ack", msg_id: "persist-1" });
    const acked = (await b2.nextFrame((f) => f.t === "acked")) as Extract<HubFrame, { t: "acked" }>;
    expect(acked).toEqual({ t: "acked", msg_id: "persist-1", status: "delivered" });

    // Cleanly stop second hub via SIGTERM
    hub2.proc.kill("SIGTERM");
    const closedB = await b2.closed;
    expect(closedB.code).toBe(1012);
    const exit2 = await hub2.proc.exited;
    expect(exit2).toBe(0);
  });
});
