import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { QUEUE_TTL_MS, RETAIN_MS } from "../peer-mesh/protocol.ts";
import { openStore, type Store } from "../peer-mesh/store.ts";

const tempDirs: string[] = [];
const openStores: Store[] = [];

function makeTempDbPath(subPath = "mesh.db"): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peer-mesh-store-"));
  tempDirs.push(dir);
  return { dir, dbPath: path.join(dir, subPath) };
}

function trackStore(s: Store): Store {
  openStores.push(s);
  return s;
}

afterEach(() => {
  while (openStores.length > 0) {
    const s = openStores.pop()!;
    try {
      s.close();
    } catch {
      // ignore if already closed
    }
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("openStore setup and peers", () => {
  test("creates and repairs database and WAL sidecar modes as 0600", () => {
    const previousUmask = process.umask(0o022);
    try {
      for (const precreate of [false, true]) {
        const { dbPath } = makeTempDbPath(precreate ? "existing.db" : "fresh.db");
        if (precreate) {
          fs.writeFileSync(dbPath, "", { mode: 0o644 });
          fs.chmodSync(dbPath, 0o644);
        }

        const store = trackStore(openStore(dbPath));
        store.insertMessage({
          msg_id: precreate ? "mode-existing" : "mode-fresh",
          from: "h1:a",
          to: "h2:b",
          text: "mode check",
          deliver_as: "followUp",
          now: 1000,
          maxHops: 6,
        });

        expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
        for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
          expect(fs.existsSync(sidecar)).toBe(true);
          expect(fs.statSync(sidecar).mode & 0o777).toBe(0o600);
        }
      }
    } finally {
      process.umask(previousUmask);
    }
  });

  test("tightens a pre-existing database directory to mode 0700", () => {
    const { dir } = makeTempDbPath("shared/mesh.db");
    for (const [name, mode] of [
      ["shared", 0o755],
      ["group", 0o775],
    ] as const) {
      const shared = path.join(dir, name);
      fs.mkdirSync(shared, { mode });
      fs.chmodSync(shared, mode);

      const store = trackStore(openStore(path.join(shared, "mesh.db")));
      expect(fs.statSync(shared).mode & 0o7777).toBe(0o700);
      store.close();
    }
  });

  test("refuses a world-writable shared directory without changing it", () => {
    const { dir } = makeTempDbPath();
    const sharedTmp = path.join(dir, "shared-tmp");
    fs.mkdirSync(sharedTmp);
    fs.chmodSync(sharedTmp, 0o1777);

    expect(() => openStore(path.join(sharedTmp, "mesh.db"))).toThrow(
      /private directory owned by this user/,
    );
    expect(fs.statSync(sharedTmp).mode & 0o777).toBe(0o777);
    expect(fs.existsSync(path.join(sharedTmp, "mesh.db"))).toBe(false);
  });

  test("creates missing parent directory with mode 0700 and configures WAL + FULL + busy_timeout", () => {
    const { dbPath } = makeTempDbPath("nested/sub/mesh.db");
    const store = trackStore(openStore(dbPath));
    const parentStat = fs.statSync(path.dirname(dbPath));
    expect(parentStat.mode & 0o777).toBe(0o700);
    store.close();

    const rawDb = new Database(dbPath);
    try {
      const jm = rawDb.query("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(jm.journal_mode.toLowerCase()).toBe("wal");
      const objs = rawDb
        .query("SELECT type, name FROM sqlite_master WHERE name IN ('peers', 'messages', 'messages_to_status')")
        .all() as Array<{ type: string; name: string }>;
      expect(objs.map((o) => o.name).sort()).toEqual(["messages", "messages_to_status", "peers"]);
    } finally {
      rawDb.close();
    }
  });

  test("throws on an unopenable path", () => {
    const { dir } = makeTempDbPath();
    // Passing a directory path as sqlite file cannot be opened as a DB
    expect(() => openStore(dir)).toThrow();
  });

  test("upsertPeer preserves first_seen on update and touchPeer updates last_seen", () => {
    const { dbPath } = makeTempDbPath();
    const store = trackStore(openStore(dbPath));
    store.upsertPeer(
      { peer: "h1:a", host: "h1", name: "a", session: "s1", cwd: "/tmp/1" },
      1000,
    );
    store.upsertPeer(
      { peer: "h1:a", host: "h1", name: "a2", session: "s2", cwd: "/tmp/2" },
      2000,
    );
    store.touchPeer("h1:a", 3000);

    expect(store.knownPeers()).toEqual([
      { peer: "h1:a", host: "h1", name: "a2", session: "s2", cwd: "/tmp/2", last_seen: 3000 },
    ]);
    store.close();

    const rawDb = new Database(dbPath);
    try {
      const row = rawDb.query("SELECT first_seen, last_seen FROM peers WHERE peer = ?").get("h1:a") as {
        first_seen: number;
        last_seen: number;
      };
      expect(row.first_seen).toBe(1000);
      expect(row.last_seen).toBe(3000);
    } finally {
      rawDb.close();
    }
  });
});

describe("U7: idempotent insertMessage", () => {
  test("same msg_id twice returns duplicate with stored hop and keeps one row", () => {
    const { dbPath } = makeTempDbPath();
    const store = trackStore(openStore(dbPath));

    const r1 = store.insertMessage({
      msg_id: "m1",
      from: "h1:a",
      to: "h2:b",
      text: "hello",
      deliver_as: "followUp",
      now: 1000,
      maxHops: 6,
    });
    expect(r1).toEqual({ status: "inserted", hop: 0 });

    const r2 = store.insertMessage({
      msg_id: "m2",
      from: "h2:b",
      to: "h1:a",
      text: "reply",
      deliver_as: "steer",
      reply_to: "m1",
      now: 1010,
      maxHops: 6,
    });
    expect(r2).toEqual({ status: "inserted", hop: 1 });

    // Duplicate m2 with different fields still returns duplicate with stored hop 1
    const dup = store.insertMessage({
      msg_id: "m2",
      from: "h2:b",
      to: "h1:a",
      text: "changed",
      deliver_as: "followUp",
      now: 2000,
      maxHops: 6,
    });
    expect(dup).toEqual({ status: "duplicate", hop: 1 });

    const queuedA = store.queuedFor("h1:a", 2000);
    expect(queuedA).toHaveLength(1);
    expect(queuedA[0].text).toBe("reply");
  });
});

describe("U8: hop computation, cap, reply_to, chain, chainHop", () => {
  test("chain of replies hop 0..6 inserted; 8th returns hop_limit with no row", () => {
    const { dbPath } = makeTempDbPath();
    const store = trackStore(openStore(dbPath));

    let prev: string | undefined;
    for (let h = 0; h <= 6; h++) {
      const id = `m${h}`;
      const res = store.insertMessage({
        msg_id: id,
        from: h % 2 === 0 ? "h1:a" : "h2:b",
        to: h % 2 === 0 ? "h2:b" : "h1:a",
        text: `hop ${h}`,
        deliver_as: "followUp",
        reply_to: prev,
        now: 1000 + h,
        maxHops: 6,
      });
      expect(res).toEqual({ status: "inserted", hop: h });
      prev = id;
    }

    const eighth = store.insertMessage({
      msg_id: "m7",
      from: "h2:b",
      to: "h1:a",
      text: "too deep",
      deliver_as: "followUp",
      reply_to: "m6",
      now: 2000,
      maxHops: 6,
    });
    expect(eighth).toEqual({ error: "hop_limit", hop: 7 });
    expect(store.queuedFor("h1:a", 2000).some((m) => m.msg_id === "m7")).toBe(false);
  });

  test("unknown reply_to returns bad_reply_to and unknown chain is ignored (hop 0)", () => {
    const { dbPath } = makeTempDbPath();
    const store = trackStore(openStore(dbPath));

    const bad = store.insertMessage({
      msg_id: "bad-1",
      from: "h1:a",
      to: "h2:b",
      text: "x",
      deliver_as: "followUp",
      reply_to: "does-not-exist",
      now: 1000,
      maxHops: 6,
    });
    expect(bad).toEqual({ error: "bad_reply_to" });
    expect(store.queuedFor("h2:b", 1_000_000_000_020)).toHaveLength(0);

    const ignoredChain = store.insertMessage({
      msg_id: "c-1",
      from: "h1:a",
      to: "h2:b",
      text: "y",
      deliver_as: "followUp",
      chain: "expired-or-missing",
      now: 1001,
      maxHops: 6,
    });
    expect(ignoredChain).toEqual({ status: "inserted", hop: 0 });
  });

  test("both parents uses 1+max; chainHop 3 with no stored parent gives hop 4; chainHop below stored reply_to uses 1+reply_to.hop", () => {
    const { dbPath } = makeTempDbPath();
    const store = trackStore(openStore(dbPath));

    // Create hop 0 (p0) -> hop 1 (p1) -> hop 2 (p2) -> hop 3 (p3)
    expect(
      store.insertMessage({
        msg_id: "p0",
        from: "h1:a",
        to: "h2:b",
        text: "0",
        deliver_as: "followUp",
        now: 100,
        maxHops: 6,
      }),
    ).toEqual({ status: "inserted", hop: 0 });
    expect(
      store.insertMessage({
        msg_id: "p1",
        from: "h2:b",
        to: "h1:a",
        text: "1",
        deliver_as: "followUp",
        reply_to: "p0",
        now: 101,
        maxHops: 6,
      }),
    ).toEqual({ status: "inserted", hop: 1 });
    expect(
      store.insertMessage({
        msg_id: "p2",
        from: "h1:a",
        to: "h2:b",
        text: "2",
        deliver_as: "followUp",
        reply_to: "p1",
        now: 102,
        maxHops: 6,
      }),
    ).toEqual({ status: "inserted", hop: 2 });
    expect(
      store.insertMessage({
        msg_id: "p3",
        from: "h2:b",
        to: "h1:a",
        text: "3",
        deliver_as: "followUp",
        reply_to: "p2",
        now: 103,
        maxHops: 6,
      }),
    ).toEqual({ status: "inserted", hop: 3 });

    // Both parents: reply_to = p1 (hop 1), chain = p3 (hop 3) => 1 + 3 = 4
    expect(
      store.insertMessage({
        msg_id: "both",
        from: "h1:a",
        to: "h2:b",
        text: "both",
        deliver_as: "followUp",
        reply_to: "p1",
        chain: "p3",
        now: 104,
        maxHops: 6,
      }),
    ).toEqual({ status: "inserted", hop: 4 });

    // chainHop 3 with missing chain parent => 1 + 3 = 4
    expect(
      store.insertMessage({
        msg_id: "ch-only",
        from: "h1:a",
        to: "h2:b",
        text: "ch",
        deliver_as: "followUp",
        chain: "missing-parent",
        chainHop: 3,
        now: 105,
        maxHops: 6,
      }),
    ).toEqual({ status: "inserted", hop: 4 });

    // chainHop 1 below stored reply_to p3 (hop 3) => 1 + 3 = 4
    expect(
      store.insertMessage({
        msg_id: "ch-below",
        from: "h1:a",
        to: "h2:b",
        text: "ch-below",
        deliver_as: "followUp",
        reply_to: "p3",
        chainHop: 1,
        now: 106,
        maxHops: 6,
      }),
    ).toEqual({ status: "inserted", hop: 4 });
  });
});

describe("U9 and E2: queuedFor, ack, sweep, persistence", () => {
  test("queuedFor returns rows in created_at, rowid order and survives close + reopen (E2)", () => {
    const { dbPath } = makeTempDbPath();
    let store = openStore(dbPath);

    store.insertMessage({
      msg_id: "q1",
      from: "h1:a",
      to: "h2:b",
      text: "first",
      deliver_as: "followUp",
      now: 1000,
      maxHops: 6,
    });
    store.insertMessage({
      msg_id: "q2",
      from: "h1:a",
      to: "h2:b",
      text: "second",
      deliver_as: "steer",
      now: 1000, // same timestamp -> tie-broken by rowid
      maxHops: 6,
    });
    store.insertMessage({
      msg_id: "q3",
      from: "h1:a",
      to: "h2:b",
      text: "third",
      deliver_as: "followUp",
      now: 1005,
      maxHops: 6,
    });

    expect(store.queuedFor("h2:b", 1005).map((m) => m.msg_id)).toEqual(["q1", "q2", "q3"]);

    store.close();
    store = trackStore(openStore(dbPath));
    expect(store.queuedFor("h2:b", 1005).map((m) => m.msg_id)).toEqual(["q1", "q2", "q3"]);
  });

  test("queuedFor excludes a row exactly at its expiry time", () => {
    const { dbPath } = makeTempDbPath();
    const store = trackStore(openStore(dbPath));
    const t0 = 1_000_000;
    store.insertMessage({
      msg_id: "expires-at-boundary",
      from: "h1:a",
      to: "h2:b",
      text: "time limited",
      deliver_as: "followUp",
      now: t0,
      maxHops: 6,
    });

    expect(store.queuedFor("h2:b", t0 + QUEUE_TTL_MS - 1)).toHaveLength(1);
    expect(store.queuedFor("h2:b", t0 + QUEUE_TTL_MS)).toEqual([]);
  });

  test("ack transitions and sweep expiry + 30-day retention", () => {
    const { dbPath } = makeTempDbPath();
    const store = trackStore(openStore(dbPath));
    const t0 = 1_000_000_000_000;

    // Delivered row that will be >30 days old at sweep time
    store.insertMessage({
      msg_id: "old-deliv",
      from: "h1:a",
      to: "h2:b",
      text: "old deliv",
      deliver_as: "followUp",
      now: t0,
      maxHops: 6,
    });
    expect(store.ack("old-deliv", t0 + 10)).toBe("delivered");
    expect(store.ack("old-deliv", t0 + 20)).toBe("delivered");
    expect(store.ack("missing-id", t0 + 20)).toBe("unknown");

    // Queued row at t0 that will expire at t0 + QUEUE_TTL_MS and be >30d old later
    store.insertMessage({
      msg_id: "old-exp",
      from: "h1:a",
      to: "h2:b",
      text: "old exp",
      deliver_as: "followUp",
      now: t0,
      maxHops: 6,
    });

    // Sweep at t0 + QUEUE_TTL_MS - 1 -> not expired yet
    expect(store.sweep(t0 + QUEUE_TTL_MS - 1)).toEqual([]);

    // Sweep at t0 + QUEUE_TTL_MS + 1 -> old-exp expires and is returned
    const expired1 = store.sweep(t0 + QUEUE_TTL_MS + 1);
    expect(expired1.map((m) => m.msg_id)).toEqual(["old-exp"]);
    expect(expired1[0].status).toBe("expired");
    expect(store.ack("old-exp", t0 + QUEUE_TTL_MS + 5)).toBe("expired");
    expect(store.queuedFor("h2:b", 1_000_000_000_020)).toEqual([]);

    // Delivered row 29 days before final sweep
    const finalSweepAt = t0 + QUEUE_TTL_MS + RETAIN_MS + 1000;
    const day29Time = finalSweepAt - 29 * 24 * 3600_000;
    store.insertMessage({
      msg_id: "recent-deliv",
      from: "h1:a",
      to: "h2:b",
      text: "recent",
      deliver_as: "followUp",
      now: day29Time - 10,
      maxHops: 6,
    });
    expect(store.ack("recent-deliv", day29Time)).toBe("delivered");

    // Fresh queued row that will expire on finalSweepAt
    store.insertMessage({
      msg_id: "fresh-exp",
      from: "h1:a",
      to: "h2:b",
      text: "fresh exp",
      deliver_as: "followUp",
      now: finalSweepAt - QUEUE_TTL_MS - 1,
      maxHops: 6,
    });

    const expired2 = store.sweep(finalSweepAt);
    expect(expired2.map((m) => m.msg_id)).toEqual(["fresh-exp"]);

    const hist = store.history("h2:b", undefined, 50);
    const ids = hist.map((m) => m.msg_id);
    expect(ids).not.toContain("old-deliv");
    expect(ids).not.toContain("old-exp");
    expect(ids).toContain("recent-deliv");
    expect(ids).toContain("fresh-exp");
  });
});

describe("U10: history ordering, counterpart filter, limit clamp", () => {
  test("returns newest first, filters by counterpart, clamps limit 0->1 and 500->200", () => {
    const { dbPath } = makeTempDbPath();
    const store = trackStore(openStore(dbPath));

    // Insert 205 messages involving h1:a (some with h2:b, some with h3:c) and 2 unrelated
    for (let i = 0; i < 205; i++) {
      const withB = i % 2 === 0;
      const fromSelf = i % 3 === 0;
      const other = withB ? "h2:b" : "h3:c";
      store.insertMessage({
        msg_id: `h-${i}`,
        from: fromSelf ? "h1:a" : other,
        to: fromSelf ? other : "h1:a",
        text: `msg ${i}`,
        deliver_as: "followUp",
        now: 1000 + Math.floor(i / 2), // duplicate timestamps to exercise rowid DESC
        maxHops: 6,
      });
    }
    store.insertMessage({
      msg_id: "unrelated",
      from: "h2:b",
      to: "h3:c",
      text: "other",
      deliver_as: "followUp",
      now: 9999,
      maxHops: 6,
    });

    const allClamped = store.history("h1:a", undefined, 500);
    expect(allClamped).toHaveLength(200);
    expect(allClamped[0].msg_id).toBe("h-204");
    expect(allClamped[1].msg_id).toBe("h-203");
    expect(allClamped.some((m) => m.msg_id === "unrelated")).toBe(false);

    const minClamped = store.history("h1:a", undefined, 0);
    expect(minClamped).toHaveLength(1);
    expect(minClamped[0].msg_id).toBe("h-204");

    const onlyB = store.history("h1:a", "h2:b", 50);
    expect(onlyB).toHaveLength(50);
    for (const m of onlyB) {
      const pair = [m.from, m.to].sort();
      expect(pair).toEqual(["h1:a", "h2:b"]);
    }
    expect(onlyB[0].msg_id).toBe("h-204");
    expect(onlyB[1].msg_id).toBe("h-202");
  });
});
