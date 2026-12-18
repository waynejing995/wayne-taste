import { afterEach, describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  DEFAULT_MAX_HOPS,
  LEASE_MS,
  MAX_TEXT_BYTES,
  QUEUE_TTL_MS,
  parseHubFrame,
  type HubFrame,
} from "../peer-mesh/protocol.ts";
import { openStore, type Store } from "../peer-mesh/store.ts";
import { startHub, type HubOptions, type RunningHub } from "../peer-mesh/hub.ts";

const VALID_TOKEN = "peer-mesh-test-token-fixture";
const HUB_ENTRY = path.resolve(import.meta.dir, "../peer-mesh/hub.ts");

const tempDirs: string[] = [];
const hubs: RunningHub[] = [];
const stores: Store[] = [];
const sockets: WebSocket[] = [];
const procs: Subprocess[] = [];

function makeTempDb(name = "hub.db"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peer-mesh-hub-test-"));
  tempDirs.push(dir);
  return path.join(dir, name);
}

function trackHub(h: RunningHub): RunningHub {
  hubs.push(h);
  return h;
}

function trackStore(s: Store): Store {
  stores.push(s);
  return s;
}

interface TestClient {
  ws: WebSocket;
  frames: HubFrame[];
  closed: Promise<{ code: number; reason: string }>;
  nextFrame(predicate?: (f: HubFrame) => boolean, timeoutMs?: number): Promise<HubFrame>;
  send(frame: unknown): void;
  close(): void;
}

async function connectWs(
  port: number,
  token: string | undefined = VALID_TOKEN,
): Promise<TestClient> {
  const headers: Record<string, string> = {};
  if (token !== undefined) {
    headers.Authorization = `Bearer ${token}`;
  }
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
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
    const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
    const parsed = parseHubFrame(raw);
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
      w.reject(new Error(`WebSocket closed (${ev.code}) before matching frame`));
    }
  });

  const opened = Promise.withResolvers<void>();
  const onOpen = () => {
    cleanup();
    opened.resolve();
  };
  const onErr = () => {
    cleanup();
    opened.reject(new Error("WebSocket failed to open"));
  };
  const onClose = (ev: CloseEvent) => {
    cleanup();
    opened.reject(new Error(`WebSocket closed before open: ${ev.code}`));
  };
  const cleanup = () => {
    ws.removeEventListener("open", onOpen);
    ws.removeEventListener("error", onErr);
    ws.removeEventListener("close", onClose);
  };
  ws.addEventListener("open", onOpen);
  ws.addEventListener("error", onErr);
  ws.addEventListener("close", onClose);
  await opened.promise;

  return {
    ws,
    frames,
    closed: closedDeferred.promise,
    nextFrame(predicate = () => true, timeoutMs = 3000): Promise<HubFrame> {
      const idx = frames.findIndex(predicate);
      if (idx >= 0) {
        return Promise.resolve(frames.splice(idx, 1)[0]);
      }
      const deferred = Promise.withResolvers<HubFrame>();
      const timer = setTimeout(() => {
        const i = waiters.findIndex((w) => w.resolve === deferred.resolve);
        if (i >= 0) waiters.splice(i, 1);
        deferred.reject(new Error(`Timed out waiting for frame (${timeoutMs}ms)`));
      }, timeoutMs);
      waiters.push({ predicate, resolve: deferred.resolve, reject: deferred.reject, timer });
      return deferred.promise;
    },
    send(frame: unknown) {
      ws.send(typeof frame === "string" ? frame : JSON.stringify(frame));
    },
    close() {
      ws.close();
    },
  };
}

async function registerClient(
  port: number,
  peer: string,
  opts: { host?: string; name?: string; session?: string; cwd?: string } = {},
): Promise<{ client: TestClient; welcome: Extract<HubFrame, { t: "welcome" }> }> {
  const [defaultHost, defaultName] = peer.split(":");
  const client = await connectWs(port);
  client.send({
    t: "hello",
    v: 1,
    peer,
    host: opts.host ?? defaultHost,
    name: opts.name ?? defaultName,
    session: opts.session ?? `sess-${peer}`,
    cwd: opts.cwd ?? "/tmp",
  });
  const frame = await client.nextFrame((f) => f.t === "welcome");
  return { client, welcome: frame as Extract<HubFrame, { t: "welcome" }> };
}

function makeHub(overrides: Partial<HubOptions> = {}): RunningHub {
  return trackHub(
    startHub({
      listen: "127.0.0.1:0",
      token: VALID_TOKEN,
      dbPath: overrides.store ? "" : makeTempDb(),
      maxHops: DEFAULT_MAX_HOPS,
      ...overrides,
    }),
  );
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
  while (hubs.length > 0) {
    const h = hubs.pop()!;
    try {
      await h.stop();
    } catch {
      // ignore
    }
  }
  while (stores.length > 0) {
    const s = stores.pop()!;
    try {
      s.close();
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

describe("U13: HTTP auth and healthz", () => {
  test("/ws and /v1/auth reject missing/wrong bearer with 401, accept valid bearer, and /healthz returns 200 shape", async () => {
    const hub = makeHub();
    const base = `http://127.0.0.1:${hub.port}`;

    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, online: 0, queued: 0 });

    const authNo = await fetch(`${base}/v1/auth`);
    expect(authNo.status).toBe(401);

    const authShort = await fetch(`${base}/v1/auth`, {
      headers: { Authorization: "Bearer wrong" },
    });
    expect(authShort.status).toBe(401);

    const authSameLenWrong = await fetch(`${base}/v1/auth`, {
      headers: { Authorization: `Bearer ${"x".repeat(VALID_TOKEN.length)}` },
    });
    expect(authSameLenWrong.status).toBe(401);

    const authOk = await fetch(`${base}/v1/auth`, {
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });
    expect(authOk.status).toBe(204);

    const wsNo = await fetch(`${base}/ws`);
    expect(wsNo.status).toBe(401);

    const wsWrong = await fetch(`${base}/ws`, {
      headers: { Authorization: "Bearer wrong-token-value" },
    });
    expect(wsWrong.status).toBe(401);

    const notFound = await fetch(`${base}/unknown`);
    expect(notFound.status).toBe(404);

    const { client } = await registerClient(hub.port, "h1:a");
    const healthAfter = await fetch(`${base}/healthz`);
    expect(healthAfter.status).toBe(200);
    expect(await healthAfter.json()).toEqual({ ok: true, online: 1, queued: 0 });
    client.close();
  });
});

describe("U14: token validation on startHub and CLI", () => {
  test("startHub throws when token is shorter than 16 chars", () => {
    expect(() =>
      startHub({
        listen: "127.0.0.1:0",
        token: "short",
        dbPath: makeTempDb(),
        maxHops: DEFAULT_MAX_HOPS,
      }),
    ).toThrow(/16/);
  });

  test("CLI exits 1 without PEER_MESH_TOKEN or with 10-char token and names PEER_MESH_TOKEN on stderr", async () => {
    for (const tokenEnv of [undefined, "1234567890"]) {
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "/tmp",
        PEER_MESH_LISTEN: "127.0.0.1:0",
        PEER_MESH_DB: makeTempDb(),
      };
      if (tokenEnv !== undefined) env.PEER_MESH_TOKEN = tokenEnv;

      const proc = Bun.spawn(["bun", "run", HUB_ENTRY], {
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      procs.push(proc);
      const exitCode = await proc.exited;
      const stderr = await new Response(proc.stderr).text();
      expect(exitCode).toBe(1);
      expect(stderr).toContain("PEER_MESH_TOKEN");
    }
  });
});

describe("hub path and range validation", () => {
  test("CLI expands a leading tilde in PEER_MESH_DB relative to HOME", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "peer-mesh-path-test-"));
    tempDirs.push(root);
    const home = path.join(root, "home");
    const cwd = path.join(root, "cwd");
    fs.mkdirSync(home);
    fs.mkdirSync(cwd);

    const proc = Bun.spawn(["bun", "run", HUB_ENTRY], {
      cwd,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        PEER_MESH_TOKEN: VALID_TOKEN,
        PEER_MESH_LISTEN: "127.0.0.1:0",
        PEER_MESH_DB: "~/db/hub.db",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(proc);

    const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let listening = false;
    while (!listening) {
      const { value, done } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      listening = text.split("\n").some((line) => {
        try {
          const parsed: unknown = JSON.parse(line);
          return typeof parsed === "object" && parsed !== null && "event" in parsed && parsed.event === "listening";
        } catch {
          return false;
        }
      });
    }
    reader.releaseLock();
    expect(listening).toBe(true);
    expect(fs.existsSync(path.join(home, "db", "hub.db"))).toBe(true);
    expect(fs.existsSync(path.join(cwd, "~"))).toBe(false);
  });

  test("startHub rejects maxHops outside the positive integer range", () => {
    for (const maxHops of [0, 1.5]) {
      expect(() => makeHub({ maxHops })).toThrow(/positive integer/);
    }
  });

  test("CLI rejects PEER_MESH_MAX_HOPS=0 through startHub validation", async () => {
    const proc = Bun.spawn(["bun", "run", HUB_ENTRY], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "/tmp",
        PEER_MESH_TOKEN: VALID_TOKEN,
        PEER_MESH_LISTEN: "127.0.0.1:0",
        PEER_MESH_DB: makeTempDb(),
        PEER_MESH_MAX_HOPS: "0",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(proc);

    const exitCode = await proc.exited;
    const stderr = await new Response(proc.stderr).text();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("maxHops must be a positive integer");
  });
});

describe("U15: hello, list, history, and pre-hello 4400", () => {
  test("hello returns welcome with max_hops and lease_ms; list shows peer online; first frame list closes 4400", async () => {
    const hub = makeHub();
    const { client, welcome } = await registerClient(hub.port, "h1:a");
    expect(welcome).toEqual({
      t: "welcome",
      peer: "h1:a",
      max_hops: DEFAULT_MAX_HOPS,
      lease_ms: LEASE_MS,
    });

    client.send({ t: "list", req: "r1" });
    const listFrame = (await client.nextFrame((f) => f.t === "peers")) as Extract<HubFrame, { t: "peers" }>;
    expect(listFrame.req).toBe("r1");
    expect(listFrame.peers).toHaveLength(1);
    expect(listFrame.peers[0]).toMatchObject({
      peer: "h1:a",
      host: "h1",
      name: "a",
      online: true,
    });

    // Post-hello malformed frame gives bad_frame error without closing socket
    client.send("{bad json");
    const badFrame = (await client.nextFrame((f) => f.t === "error")) as Extract<HubFrame, { t: "error" }>;
    expect(badFrame.code).toBe("bad_frame");

    // Pre-hello non-hello frame closes with 4400
    const badClient = await connectWs(hub.port);
    badClient.send({ t: "list", req: "r2" });
    const closeInfo = await badClient.closed;
    expect(closeInfo.code).toBe(4400);
  });
});

describe("U16: lease expiration", () => {
  test("advancing now past 45s closes silent socket with 4408 and marks peer offline in list", async () => {
    let clock = 1_000_000;
    const hub = makeHub({ now: () => clock, sweepMs: 20 });

    const { client: a } = await registerClient(hub.port, "h1:a");
    const { client: b } = await registerClient(hub.port, "h1:b");

    clock += LEASE_MS + 1000;
    b.send({ t: "hb" });
    await b.nextFrame((f) => f.t === "hb_ok");

    const closedA = await a.closed;
    expect(closedA.code).toBe(4408);

    b.send({ t: "list", req: "l1" });
    const peersFrame = (await b.nextFrame((f) => f.t === "peers")) as Extract<HubFrame, { t: "peers" }>;
    const peerA = peersFrame.peers.find((p) => p.peer === "h1:a");
    const peerB = peersFrame.peers.find((p) => p.peer === "h1:b");
    expect(peerA?.online).toBe(false);
    expect(peerB?.online).toBe(true);
  });
});

describe("U17: supersede", () => {
  test("second hello with same address closes first socket 4409 and routes deliveries to second", async () => {
    const hub = makeHub();
    const { client: a1 } = await registerClient(hub.port, "h1:a");
    const { client: b } = await registerClient(hub.port, "h1:b");

    const { client: a2 } = await registerClient(hub.port, "h1:a");
    const closedA1 = await a1.closed;
    expect(closedA1.code).toBe(4409);

    b.send({
      t: "send",
      req: "s1",
      msg_id: "m-sup-1",
      to: "h1:a",
      text: "hello new socket",
      deliver_as: "followUp",
    });
    const sent = (await b.nextFrame((f) => f.t === "sent")) as Extract<HubFrame, { t: "sent" }>;
    expect(sent.status).toBe("pushed");

    const delivered = (await a2.nextFrame((f) => f.t === "deliver")) as Extract<HubFrame, { t: "deliver" }>;
    expect(delivered.msg_id).toBe("m-sup-1");
    expect(delivered.text).toBe("hello new socket");
  });
});

describe("U18: send routing and errors", () => {
  test("handles online push, offline queue, unknown_peer, self_send, single host label, and ambiguous_target sorted", async () => {
    const hub = makeHub();
    const { client: a } = await registerClient(hub.port, "h1:a");
    const { client: b } = await registerClient(hub.port, "h2:b");
    const { client: off } = await registerClient(hub.port, "h3:off");
    off.close();
    await off.closed;

    // Online exact address -> pushed + deliver
    a.send({
      t: "send",
      req: "r1",
      msg_id: "m1",
      to: "h2:b",
      text: "hi b",
      deliver_as: "followUp",
    });
    const sent1 = (await a.nextFrame((f) => f.t === "sent" && f.req === "r1")) as Extract<HubFrame, { t: "sent" }>;
    expect(sent1).toMatchObject({ t: "sent", req: "r1", msg_id: "m1", to: "h2:b", status: "pushed", hop: 0 });
    const deliv1 = (await b.nextFrame((f) => f.t === "deliver")) as Extract<HubFrame, { t: "deliver" }>;
    expect(deliv1.msg_id).toBe("m1");

    // Known offline -> queued
    a.send({
      t: "send",
      req: "r2",
      msg_id: "m2",
      to: "h3:off",
      text: "for later",
      deliver_as: "steer",
    });
    const sent2 = (await a.nextFrame((f) => f.t === "sent" && f.req === "r2")) as Extract<HubFrame, { t: "sent" }>;
    expect(sent2).toMatchObject({ status: "queued", to: "h3:off", hop: 0 });

    // Host label resolving to single known offline peer
    a.send({
      t: "send",
      req: "r2b",
      msg_id: "m2b",
      to: "h3",
      text: "by offline host",
      deliver_as: "followUp",
    });
    const sent2b = (await a.nextFrame((f) => f.t === "sent" && f.req === "r2b")) as Extract<HubFrame, { t: "sent" }>;
    expect(sent2b).toMatchObject({ status: "queued", to: "h3:off", hop: 0 });

    // Unknown peer
    a.send({
      t: "send",
      req: "r3",
      msg_id: "m3",
      to: "missing:peer",
      text: "nope",
      deliver_as: "followUp",
    });
    const err3 = (await a.nextFrame((f) => f.t === "error" && f.req === "r3")) as Extract<HubFrame, { t: "error" }>;
    expect(err3.code).toBe("unknown_peer");

    // Self send
    a.send({
      t: "send",
      req: "r4",
      msg_id: "m4",
      to: "h1:a",
      text: "mirror",
      deliver_as: "followUp",
    });
    const err4 = (await a.nextFrame((f) => f.t === "error" && f.req === "r4")) as Extract<HubFrame, { t: "error" }>;
    expect(err4.code).toBe("self_send");

    // Host label -> single online peer on host h2 (even when another offline peer exists on h2)
    const { client: bOff } = await registerClient(hub.port, "h2:zoff");
    bOff.close();
    await bOff.closed;

    a.send({
      t: "send",
      req: "r5",
      msg_id: "m5",
      to: "h2",
      text: "by host",
      deliver_as: "followUp",
    });
    const sent5 = (await a.nextFrame((f) => f.t === "sent" && f.req === "r5")) as Extract<HubFrame, { t: "sent" }>;
    expect(sent5).toMatchObject({ to: "h2:b", status: "pushed" });
    const deliv5 = (await b.nextFrame((f) => f.t === "deliver" && f.msg_id === "m5")) as Extract<
      HubFrame,
      { t: "deliver" }
    >;
    expect(deliv5.msg_id).toBe("m5");

    // Two online on host h2 -> ambiguous_target with sorted candidates
    const { client: b2 } = await registerClient(hub.port, "h2:a2");
    a.send({
      t: "send",
      req: "r6",
      msg_id: "m6",
      to: "h2",
      text: "ambiguous",
      deliver_as: "followUp",
    });
    const err6 = (await a.nextFrame((f) => f.t === "error" && f.req === "r6")) as Extract<HubFrame, { t: "error" }>;
    expect(err6.code).toBe("ambiguous_target");
    expect(err6.candidates).toEqual(["h2:a2", "h2:b"]);
    b2.close();

    // History frame returns messages involving caller filtered by counterpart
    a.send({ t: "history", req: "h1", peer: "h2:b", limit: 10 });
    const hist = (await a.nextFrame((f) => f.t === "history" && f.req === "h1")) as Extract<HubFrame, { t: "history" }>;
    expect(hist.messages.map((m) => m.msg_id)).toEqual(["m5", "m1"]);
  });
});

describe("U19: payload byte limit", () => {
  test("accepts exactly 32768 UTF-8 bytes and rejects 32769 UTF-8 bytes with too_large", async () => {
    const hub = makeHub();
    const { client: a } = await registerClient(hub.port, "h1:a");
    const { client: b } = await registerClient(hub.port, "h1:b");

    const exactText = "a".repeat(MAX_TEXT_BYTES);
    a.send({
      t: "send",
      req: "ok-size",
      msg_id: "m-exact",
      to: "h1:b",
      text: exactText,
      deliver_as: "followUp",
    });
    const sent = (await a.nextFrame((f) => f.t === "sent" && f.req === "ok-size")) as Extract<HubFrame, { t: "sent" }>;
    expect(sent.status).toBe("pushed");
    await b.nextFrame((f) => f.t === "deliver" && f.msg_id === "m-exact");

    const overAscii = "a".repeat(MAX_TEXT_BYTES + 1);
    a.send({
      t: "send",
      req: "over-ascii",
      msg_id: "m-over-1",
      to: "h1:b",
      text: overAscii,
      deliver_as: "followUp",
    });
    const err1 = (await a.nextFrame((f) => f.t === "error" && f.req === "over-ascii")) as Extract<
      HubFrame,
      { t: "error" }
    >;
    expect(err1.code).toBe("too_large");

    const overUtf8 = "中".repeat(10923);
    expect(Buffer.byteLength(overUtf8, "utf8")).toBe(MAX_TEXT_BYTES + 1);
    a.send({
      t: "send",
      req: "over-utf8",
      msg_id: "m-over-2",
      to: "h1:b",
      text: overUtf8,
      deliver_as: "followUp",
    });
    const err2 = (await a.nextFrame((f) => f.t === "error" && f.req === "over-utf8")) as Extract<
      HubFrame,
      { t: "error" }
    >;
    expect(err2.code).toBe("too_large");
  });
});

describe("U20: duplicate send and hop limit", () => {
  test("duplicate msg_id is accepted with the original target before host-label resolution", async () => {
    const hub = makeHub();
    const { client: sender } = await registerClient(hub.port, "h1:sender");
    const { client: first } = await registerClient(hub.port, "h2:x");
    first.close();
    await first.closed;

    sender.send({
      t: "send",
      req: "orig",
      msg_id: "host-duplicate",
      to: "h2",
      text: "first",
      deliver_as: "followUp",
    });
    const original = (await sender.nextFrame((f) => f.t === "sent" && f.req === "orig")) as Extract<
      HubFrame,
      { t: "sent" }
    >;
    expect(original).toMatchObject({ to: "h2:x", status: "queued", hop: 0 });

    const { client: second } = await registerClient(hub.port, "h2:y");
    sender.send({
      t: "send",
      req: "retry",
      msg_id: "host-duplicate",
      to: "h2",
      text: "changed",
      deliver_as: "steer",
    });
    const retry = (await sender.nextFrame((f) => f.t === "sent" && f.req === "retry")) as Extract<
      HubFrame,
      { t: "sent" }
    >;
    expect(retry).toEqual({
      t: "sent",
      req: "retry",
      msg_id: "host-duplicate",
      to: "h2:x",
      status: "duplicate",
      hop: 0,
    });
    second.send({ t: "hb" });
    await second.nextFrame((f) => f.t === "hb_ok");
  });

  test("duplicate msg_id (including after ack) returns sent duplicate without second deliver; 8-step ping-pong hits hop_limit", async () => {
    const hub = makeHub();
    const { client: a } = await registerClient(hub.port, "h1:a");
    const { client: b } = await registerClient(hub.port, "h1:b");

    a.send({
      t: "send",
      req: "d1",
      msg_id: "dup-1",
      to: "h1:b",
      text: "once",
      deliver_as: "followUp",
    });
    await a.nextFrame((f) => f.t === "sent" && f.req === "d1");
    await b.nextFrame((f) => f.t === "deliver" && f.msg_id === "dup-1");

    // Duplicate before ack
    a.send({
      t: "send",
      req: "d2",
      msg_id: "dup-1",
      to: "h1:b",
      text: "once",
      deliver_as: "followUp",
    });
    const sentDup1 = (await a.nextFrame((f) => f.t === "sent" && f.req === "d2")) as Extract<HubFrame, { t: "sent" }>;
    expect(sentDup1.status).toBe("duplicate");

    // Ack by recipient
    b.send({ t: "ack", msg_id: "dup-1" });
    const acked = (await b.nextFrame((f) => f.t === "acked")) as Extract<HubFrame, { t: "acked" }>;
    expect(acked).toEqual({ t: "acked", msg_id: "dup-1", status: "delivered" });

    // Duplicate after ack
    a.send({
      t: "send",
      req: "d3",
      msg_id: "dup-1",
      to: "h1:b",
      text: "once",
      deliver_as: "followUp",
    });
    const sentDup2 = (await a.nextFrame((f) => f.t === "sent" && f.req === "d3")) as Extract<HubFrame, { t: "sent" }>;
    expect(sentDup2.status).toBe("duplicate");

    // Sync via b heartbeat to confirm any hub-emitted frames before hb_ok arrived, then assert no extra deliver
    b.send({ t: "hb" });
    await b.nextFrame((f) => f.t === "hb_ok");
    expect(b.frames.filter((f) => f.t === "deliver" && f.msg_id === "dup-1")).toHaveLength(0);

    // 8-step ping-pong over the wire (hop 0..6 succeed, 8th step = hop 7 -> hop_limit)
    let prevId: string | undefined;
    for (let step = 0; step < 7; step++) {
      const sender = step % 2 === 0 ? a : b;
      const receiver = step % 2 === 0 ? b : a;
      const to = step % 2 === 0 ? "h1:b" : "h1:a";
      const msgId = `pp-${step}`;
      sender.send({
        t: "send",
        req: `pp-req-${step}`,
        msg_id: msgId,
        to,
        text: `hop ${step}`,
        deliver_as: "followUp",
        ...(prevId ? { reply_to: prevId } : {}),
      });
      const sent = (await sender.nextFrame(
        (f) => f.t === "sent" && f.req === `pp-req-${step}`,
      )) as Extract<HubFrame, { t: "sent" }>;
      expect(sent.hop).toBe(step);
      await receiver.nextFrame((f) => f.t === "deliver" && f.msg_id === msgId);
      prevId = msgId;
    }

    // Eighth send -> hop_limit
    b.send({
      t: "send",
      req: "pp-req-7",
      msg_id: "pp-7",
      to: "h1:a",
      text: "hop 7",
      deliver_as: "followUp",
      reply_to: prevId,
    });
    const err8 = (await b.nextFrame((f) => f.t === "error" && f.req === "pp-req-7")) as Extract<
      HubFrame,
      { t: "error" }
    >;
    expect(err8.code).toBe("hop_limit");
  });
});

describe("U21: hello drain and sweep expiration notice", () => {
  test("startup sweep expires queued rows before the recipient hello", async () => {
    const t0 = 20_000_000;
    const dbPath = makeTempDb();
    const store = openStore(dbPath);
    store.insertMessage({
      msg_id: "expired-on-restart",
      from: "h1:a",
      to: "h2:b",
      text: "stale",
      deliver_as: "followUp",
      now: t0,
      maxHops: DEFAULT_MAX_HOPS,
    });
    store.close();

    const hub = makeHub({ dbPath, now: () => t0 + QUEUE_TTL_MS + 1, sweepMs: 3_600_000 });
    const { client } = await registerClient(hub.port, "h2:b");
    client.send({ t: "hb" });
    await client.nextFrame((f) => f.t === "hb_ok");
    expect(client.frames.filter((f) => f.t === "deliver")).toHaveLength(0);

    const raw = openStore(dbPath);
    stores.push(raw);
    expect(raw.history("h2:b", undefined, 10)).toMatchObject([{ msg_id: "expired-on-restart", status: "expired" }]);
  });

  test("queued rows delivered in order on hello; expired row notifies online sender", async () => {
    let clock = 5_000_000;
    const hub = makeHub({ now: () => clock, sweepMs: 20 });

    const { client: a } = await registerClient(hub.port, "h1:a");
    const { client: bInit } = await registerClient(hub.port, "h1:b");
    bInit.close();
    await bInit.closed;

    const { client: cInit } = await registerClient(hub.port, "h1:c");
    cInit.close();
    await cInit.closed;

    for (const id of ["q1", "q2", "q3"]) {
      clock += 10;
      a.send({
        t: "send",
        req: `req-${id}`,
        msg_id: id,
        to: "h1:b",
        text: `msg ${id}`,
        deliver_as: "followUp",
      });
      await a.nextFrame((f) => f.t === "sent" && f.req === `req-${id}`);
    }

    a.send({
      t: "send",
      req: "req-exp",
      msg_id: "m-exp",
      to: "h1:c",
      text: "will expire",
      deliver_as: "followUp",
    });
    await a.nextFrame((f) => f.t === "sent" && f.req === "req-exp");

    const { client: b } = await registerClient(hub.port, "h1:b");
    const d1 = (await b.nextFrame((f) => f.t === "deliver")) as Extract<HubFrame, { t: "deliver" }>;
    const d2 = (await b.nextFrame((f) => f.t === "deliver")) as Extract<HubFrame, { t: "deliver" }>;
    const d3 = (await b.nextFrame((f) => f.t === "deliver")) as Extract<HubFrame, { t: "deliver" }>;
    expect([d1.msg_id, d2.msg_id, d3.msg_id]).toEqual(["q1", "q2", "q3"]);

    for (const id of ["q1", "q2", "q3"]) {
      b.send({ t: "ack", msg_id: id });
      await b.nextFrame((f) => f.t === "acked" && f.msg_id === id);
    }

    clock += QUEUE_TTL_MS + 1000;
    a.send({ t: "hb" });
    await a.nextFrame((f) => f.t === "hb_ok");

    const notice = (await a.nextFrame((f) => f.t === "notice" && f.kind === "expired")) as Extract<
      HubFrame,
      { t: "notice" }
    >;
    expect(notice.msg_id).toBe("m-exp");
  });
});

describe("U22: fault isolation and healthz 503", () => {
  test("insertMessage throw isolates error to caller socket; sweep throw sets healthz 503 and deduplicates hub_error notices", async () => {
    const realStore = trackStore(openStore(makeTempDb()));
    let failInsert = true;
    let failSweep = false;
    let clock = 10_000_000;
    let sweepWaiters: Array<() => void> = [];

    function nextSweep(): Promise<void> {
      const deferred = Promise.withResolvers<void>();
      sweepWaiters.push(deferred.resolve);
      return deferred.promise;
    }

    const wrappedStore: Store = {
      upsertPeer: (p, now) => realStore.upsertPeer(p, now),
      touchPeer: (p, now) => realStore.touchPeer(p, now),
      knownPeers: () => realStore.knownPeers(),
      insertMessage: (m) => {
        if (failInsert) throw new Error("disk full");
        return realStore.insertMessage(m);
      },
      ack: (id, now) => realStore.ack(id, now),
      findMessage: (id) => realStore.findMessage(id),
      queuedFor: (p, now) => realStore.queuedFor(p, now),
      history: (p, c, l) => realStore.history(p, c, l),
      sweep: (now) => {
        try {
          if (failSweep) throw new Error("sweep db locked");
          return realStore.sweep(now);
        } finally {
          queueMicrotask(() => {
            const ws = sweepWaiters;
            sweepWaiters = [];
            for (const r of ws) r();
          });
        }
      },
      close: () => realStore.close(),
    };

    const hub = makeHub({ store: wrappedStore, now: () => clock, sweepMs: 15 });
    const base = `http://127.0.0.1:${hub.port}`;

    const { client: a } = await registerClient(hub.port, "h1:a");
    const { client: b } = await registerClient(hub.port, "h1:b");

    // 1. insertMessage throws -> a gets internal error + hub_error notice; b's list still works
    a.send({
      t: "send",
      req: "fail-1",
      msg_id: "m-fail",
      to: "h1:b",
      text: "boom",
      deliver_as: "followUp",
    });
    const errFrame = (await a.nextFrame((f) => f.t === "error" && f.req === "fail-1")) as Extract<
      HubFrame,
      { t: "error" }
    >;
    expect(errFrame.code).toBe("internal");

    const noticeFromInsert = (await b.nextFrame((f) => f.t === "notice" && f.kind === "hub_error")) as Extract<
      HubFrame,
      { t: "notice" }
    >;
    expect(noticeFromInsert.message).toContain("disk full");
    await a.nextFrame((f) => f.t === "notice" && f.kind === "hub_error");

    b.send({ t: "list", req: "list-ok" });
    const listOk = (await b.nextFrame((f) => f.t === "peers" && f.req === "list-ok")) as Extract<
      HubFrame,
      { t: "peers" }
    >;
    expect(listOk.peers).toHaveLength(2);

    // Wait for a clean sweep to clear last_error from insert fault
    failInsert = false;
    await nextSweep();
    const hRecovered = await fetch(`${base}/healthz`);
    expect(hRecovered.status).toBe(200);

    // 2. Two failing sweeps within 10 min -> /healthz 503 + exactly ONE hub_error notice
    failSweep = true;
    await nextSweep();

    const hDown = await fetch(`${base}/healthz`);
    expect(hDown.status).toBe(503);
    const hDownBody = (await hDown.json()) as { ok: boolean; last_error: string };
    expect(hDownBody.ok).toBe(false);
    expect(hDownBody.last_error).toContain("sweep db locked");

    const noticeSweep = (await b.nextFrame((f) => f.t === "notice" && f.kind === "hub_error")) as Extract<
      HubFrame,
      { t: "notice" }
    >;
    expect(noticeSweep.message).toContain("sweep db locked");

    // Second failing sweep within 10 min produces no duplicate notice
    clock += 1000;
    await nextSweep();
    b.send({ t: "hb" });
    await b.nextFrame((f) => f.t === "hb_ok");
    const extraNotices = b.frames.filter(
      (f) => f.t === "notice" && f.kind === "hub_error" && f.message.includes("sweep db locked"),
    );
    expect(extraNotices).toHaveLength(0);

    // Clean sweep restores /healthz to 200
    failSweep = false;
    await nextSweep();
    const hOk = await fetch(`${base}/healthz`);
    expect(hOk.status).toBe(200);
    expect(await hOk.json()).toMatchObject({ ok: true, online: 2, queued: 0 });
  });
});
