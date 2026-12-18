import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import * as fc from "fast-check";
import { QUEUE_TTL_MS, type MessageView } from "../peer-mesh/protocol.ts";
import { openStore, type Store } from "../peer-mesh/store.ts";

function withTempDb<T>(fn: (dbPath: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peer-mesh-prop-"));
  const dbPath = path.join(dir, "mesh.db");
  try {
    return fn(dbPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("U11: insertMessage hop invariants", () => {
  test("every stored hop <= cap, equals 0 or 1+max(stored parent hops), and every parent chain length <= cap+1", () => {
    const opArb = fc.record({
      idSeed: fc.integer({ min: 0, max: 39 }),
      replyTarget: fc.option(fc.integer({ min: 0, max: 45 }), { nil: undefined }),
      chainTarget: fc.option(fc.integer({ min: 0, max: 45 }), { nil: undefined }),
    });

    fc.assert(
      fc.property(fc.integer({ min: 1, max: 8 }), fc.array(opArb, { minLength: 1, maxLength: 60 }), (cap, ops) => {
        withTempDb((dbPath) => {
          const store = openStore(dbPath);
          const storedHops = new Map<string, number>();

          try {
            for (let i = 0; i < ops.length; i++) {
              const op = ops[i];
              const msgId = `id-${op.idSeed}`;
              const replyTo = op.replyTarget !== undefined ? `id-${op.replyTarget}` : undefined;
              const chain = op.chainTarget !== undefined ? `id-${op.chainTarget}` : undefined;

              const res = store.insertMessage({
                msg_id: msgId,
                from: "h1:a",
                to: "h2:b",
                text: `t-${i}`,
                deliver_as: "followUp",
                reply_to: replyTo,
                chain,
                now: 1000 + i,
                maxHops: cap,
              });

              if (storedHops.has(msgId)) {
                expect(res).toEqual({ status: "duplicate", hop: storedHops.get(msgId)! });
                continue;
              }
              if (replyTo !== undefined && !storedHops.has(replyTo)) {
                expect(res).toEqual({ error: "bad_reply_to" });
                continue;
              }

              const parents: number[] = [];
              if (replyTo !== undefined) parents.push(storedHops.get(replyTo)!);
              if (chain !== undefined && storedHops.has(chain)) parents.push(storedHops.get(chain)!);
              const expectedHop = parents.length === 0 ? 0 : 1 + Math.max(...parents);

              if (expectedHop > cap) {
                expect(res).toEqual({ error: "hop_limit", hop: expectedHop });
              } else {
                expect(res).toEqual({ status: "inserted", hop: expectedHop });
                storedHops.set(msgId, expectedHop);
              }
            }
          } finally {
            store.close();
          }

          const rawDb = new Database(dbPath);
          try {
            const rows = rawDb.query("SELECT msg_id, hop, parent_id FROM messages").all() as Array<{
              msg_id: string;
              hop: number;
              parent_id: string | null;
            }>;
            const byId = new Map(rows.map((r) => [r.msg_id, r]));
            expect(rows.length).toBe(storedHops.size);

            for (const row of rows) {
              expect(row.hop).toBeLessThanOrEqual(cap);
              expect(row.hop).toBeGreaterThanOrEqual(0);
              if (row.parent_id === null) {
                expect(row.hop).toBe(0);
              } else {
                const p = byId.get(row.parent_id);
                expect(p).toBeDefined();
                expect(row.hop).toBeGreaterThanOrEqual(1 + p!.hop);
              }

              // Walk parent chain
              let len = 1;
              let cur: string | null = row.parent_id;
              const seen = new Set([row.msg_id]);
              while (cur !== null) {
                expect(seen.has(cur)).toBe(false);
                seen.add(cur);
                len += 1;
                cur = byId.get(cur)!.parent_id;
              }
              expect(len).toBeLessThanOrEqual(cap + 1);
            }
          } finally {
            rawDb.close();
          }
        });
      }),
      { numRuns: 60 },
    );
  });
});

describe("U12: model-based store + simulated client delivery", () => {
  interface ModelState {
    nextId: number;
    now: number;
    online: boolean;
    channelLen: number;
    inserted: Map<string, { expiresAt: number; expired: boolean }>;
    durableSet: Set<string>;
    injectCount: Map<string, number>;
  }

  interface RealSystem {
    dbPath: string;
    store: Store;
    online: boolean;
    channel: MessageView[];
    durableSet: Set<string>;
    injectCount: Map<string, number>;
    now: number;
  }

  class SendCmd implements fc.Command<ModelState, RealSystem> {
    constructor(readonly advanceMs: number) {}
    check() {
      return true;
    }
    run(m: ModelState, r: RealSystem) {
      m.now += this.advanceMs;
      r.now += this.advanceMs;
      const msg_id = `msg-${m.nextId++}`;
      const res = r.store.insertMessage({
        msg_id,
        from: "h1:sender",
        to: "h2:recv",
        text: `body-${msg_id}`,
        deliver_as: "followUp",
        now: r.now,
        maxHops: 6,
      });
      expect(res).toEqual({ status: "inserted", hop: 0 });
      m.inserted.set(msg_id, { expiresAt: r.now + QUEUE_TTL_MS, expired: false });

      if (r.online) {
        const view: MessageView = {
          msg_id,
          from: "h1:sender",
          to: "h2:recv",
          text: `body-${msg_id}`,
          hop: 0,
          deliver_as: "followUp",
          status: "queued",
          created_at: r.now,
          delivered_at: null,
        };
        r.channel.push(view);
        m.channelLen += 1;
      }
    }
    toString() {
      return `Send(${this.advanceMs})`;
    }
  }

  class ConnectCmd implements fc.Command<ModelState, RealSystem> {
    check(m: Readonly<ModelState>) {
      return !m.online;
    }
    run(m: ModelState, r: RealSystem) {
      m.online = true;
      r.online = true;
      const queued = r.store.queuedFor("h2:recv", r.now);
      for (const item of queued) {
        r.channel.push(item);
      }
      m.channelLen = r.channel.length;
    }
    toString() {
      return "Connect";
    }
  }

  class DisconnectCmd implements fc.Command<ModelState, RealSystem> {
    check(m: Readonly<ModelState>) {
      return m.online;
    }
    run(m: ModelState, r: RealSystem) {
      m.online = false;
      r.online = false;
      r.channel.length = 0;
      m.channelLen = 0;
    }
    toString() {
      return "Disconnect";
    }
  }

  class HubRestartCmd implements fc.Command<ModelState, RealSystem> {
    check() {
      return true;
    }
    run(m: ModelState, r: RealSystem) {
      r.store.close();
      r.store = openStore(r.dbPath);
      m.online = false;
      r.online = false;
      r.channel.length = 0;
      m.channelLen = 0;
    }
    toString() {
      return "HubRestart";
    }
  }

  class RecvCmd implements fc.Command<ModelState, RealSystem> {
    check(m: Readonly<ModelState>) {
      return m.online && m.channelLen > 0;
    }
    run(m: ModelState, r: RealSystem) {
      const msg = r.channel.shift()!;
      m.channelLen = r.channel.length;
      if (!r.durableSet.has(msg.msg_id)) {
        r.durableSet.add(msg.msg_id);
        m.durableSet.add(msg.msg_id);
        const nextCount = (r.injectCount.get(msg.msg_id) ?? 0) + 1;
        r.injectCount.set(msg.msg_id, nextCount);
        m.injectCount.set(msg.msg_id, nextCount);
        expect(nextCount).toBe(1);
      }
      r.store.ack(msg.msg_id, r.now);
    }
    toString() {
      return "Recv";
    }
  }

  class AckLossCmd implements fc.Command<ModelState, RealSystem> {
    check(m: Readonly<ModelState>) {
      return m.online && m.channelLen > 0;
    }
    run(m: ModelState, r: RealSystem) {
      const msg = r.channel.shift()!;
      m.channelLen = r.channel.length;
      if (!r.durableSet.has(msg.msg_id)) {
        r.durableSet.add(msg.msg_id);
        m.durableSet.add(msg.msg_id);
        const nextCount = (r.injectCount.get(msg.msg_id) ?? 0) + 1;
        r.injectCount.set(msg.msg_id, nextCount);
        m.injectCount.set(msg.msg_id, nextCount);
        expect(nextCount).toBe(1);
      }
      // Ack intentionally dropped on the wire
    }
    toString() {
      return "AckLoss";
    }
  }

  class SweepCmd implements fc.Command<ModelState, RealSystem> {
    constructor(readonly jumpMs: number) {}
    check() {
      return true;
    }
    run(m: ModelState, r: RealSystem) {
      m.now += this.jumpMs;
      r.now += this.jumpMs;
      const expired = r.store.sweep(r.now);
      for (const e of expired) {
        const meta = m.inserted.get(e.msg_id);
        if (meta) meta.expired = true;
      }
    }
    toString() {
      return `Sweep(${this.jumpMs})`;
    }
  }

  test("each msg_id injected <= 1 and every non-expired row is delivered after final reconnect", () => {
    const cmdArb = fc.commands(
      [
        fc.integer({ min: 1, max: 5000 }).map((d) => new SendCmd(d)),
        fc.constant(new ConnectCmd()),
        fc.constant(new DisconnectCmd()),
        fc.constant(new HubRestartCmd()),
        fc.constant(new RecvCmd()),
        fc.constant(new AckLossCmd()),
        fc.constantFrom(1000, QUEUE_TTL_MS + 10).map((d) => new SweepCmd(d)),
      ],
      { maxCommands: 40 },
    );

    fc.assert(
      fc.property(cmdArb, (cmds) => {
        withTempDb((dbPath) => {
          const initialNow = 1_000_000_000;
          const model: ModelState = {
            nextId: 0,
            now: initialNow,
            online: false,
            channelLen: 0,
            inserted: new Map(),
            durableSet: new Set(),
            injectCount: new Map(),
          };
          const real: RealSystem = {
            dbPath,
            store: openStore(dbPath),
            online: false,
            channel: [],
            durableSet: new Set(),
            injectCount: new Map(),
            now: initialNow,
          };

          try {
            fc.modelRun(() => ({ model, real }), cmds);

            // Final reconnect with no ack losses
            if (real.online) {
              real.online = false;
              real.channel.length = 0;
            }
            real.online = true;
            for (const q of real.store.queuedFor("h2:recv", real.now)) {
              real.channel.push(q);
            }
            while (real.channel.length > 0) {
              const msg = real.channel.shift()!;
              if (!real.durableSet.has(msg.msg_id)) {
                real.durableSet.add(msg.msg_id);
                real.injectCount.set(msg.msg_id, (real.injectCount.get(msg.msg_id) ?? 0) + 1);
              }
              real.store.ack(msg.msg_id, real.now);
            }

            expect(real.store.queuedFor("h2:recv", real.now)).toEqual([]);
            for (const [id, meta] of model.inserted.entries()) {
              const count = real.injectCount.get(id) ?? 0;
              expect(count).toBeLessThanOrEqual(1);
              if (!meta.expired) {
                expect(count).toBe(1);
              }
            }
          } finally {
            real.store.close();
          }
        });
      }),
      { numRuns: 50 },
    );
  });
});
