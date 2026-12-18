import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  HISTORY_MAX_LIMIT,
  QUEUE_TTL_MS,
  RETAIN_MS,
  type DeliverAs,
  type MessageStatus,
  type MessageView,
  type PeerInfo,
} from "./protocol.ts";

export interface Store {
  upsertPeer(p: { peer: string; host: string; name: string; session: string; cwd: string }, now: number): void;
  touchPeer(peer: string, now: number): void;
  knownPeers(): Omit<PeerInfo, "online">[];
  insertMessage(m: {
    msg_id: string;
    from: string;
    to: string;
    text: string;
    deliver_as: DeliverAs;
    reply_to?: string;
    chain?: string;
    chainHop?: number;
    now: number;
    maxHops: number;
  }): { status: "inserted" | "duplicate"; hop: number } | { error: "hop_limit" | "bad_reply_to"; hop?: number };
  ack(msg_id: string, now: number): MessageStatus | "unknown";
  findMessage(msg_id: string): { to: string; hop: number } | undefined;
  queuedFor(peer: string, now: number): MessageView[];
  history(peer: string, counterpart: string | undefined, limit: number): MessageView[];
  sweep(now: number): MessageView[];
  close(): void;
}

interface RawMessageRow {
  msg_id: string;
  from_peer: string;
  to_peer: string;
  text: string;
  hop: number;
  deliver_as: DeliverAs;
  status: MessageStatus;
  created_at: number;
  delivered_at: number | null;
}

interface RawPeerRow {
  peer: string;
  host: string;
  name: string;
  last_seen: number;
  session: string | null;
  cwd: string | null;
}

function toMessageView(row: RawMessageRow, statusOverride?: MessageStatus): MessageView {
  return {
    msg_id: row.msg_id,
    from: row.from_peer,
    to: row.to_peer,
    text: row.text,
    hop: row.hop,
    deliver_as: row.deliver_as,
    status: statusOverride ?? row.status,
    created_at: row.created_at,
    delivered_at: row.delivered_at,
  };
}

export function openStore(dbPath: string): Store {
  if (dbPath !== ":memory:") {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirStat = fs.statSync(dir);
    if ((dirStat.mode & 0o002) !== 0 || dirStat.uid !== process.getuid!()) {
      throw new Error(`database directory ${dir} must be a private directory owned by this user`);
    }
    fs.chmodSync(dir, 0o700);
    if (!fs.existsSync(dbPath)) {
      fs.closeSync(fs.openSync(dbPath, "a", 0o600));
    }
    fs.chmodSync(dbPath, 0o600);
  }

  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS peers(
        peer TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        name TEXT NOT NULL,
        session TEXT,
        cwd TEXT,
        first_seen INTEGER NOT NULL,
        last_seen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages(
        msg_id TEXT PRIMARY KEY,
        from_peer TEXT NOT NULL,
        to_peer TEXT NOT NULL,
        text TEXT NOT NULL,
        hop INTEGER NOT NULL,
        parent_id TEXT,
        deliver_as TEXT NOT NULL CHECK(deliver_as IN ('followUp','steer')),
        status TEXT NOT NULL CHECK(status IN ('queued','delivered','expired')),
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_to_status ON messages(to_peer, status, created_at);
    `);
    if (dbPath !== ":memory:") {
      for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
        if (fs.existsSync(sidecar)) fs.chmodSync(sidecar, 0o600);
      }
    }
  } catch (err) {
    db.close();
    throw err;
  }

  const upsertPeerStmt = db.query(`
    INSERT INTO peers(peer, host, name, session, cwd, first_seen, last_seen)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(peer) DO UPDATE SET
      host = excluded.host,
      name = excluded.name,
      session = excluded.session,
      cwd = excluded.cwd,
      last_seen = excluded.last_seen
  `);
  const touchPeerStmt = db.query("UPDATE peers SET last_seen = ? WHERE peer = ?");
  const knownPeersStmt = db.query("SELECT peer, host, name, last_seen, session, cwd FROM peers");
  const findMessageStmt = db.query<{ to_peer: string; hop: number }, [string]>(
    "SELECT to_peer, hop FROM messages WHERE msg_id = ?",
  );
  const insertMsgStmt = db.query(`
    INSERT INTO messages(
      msg_id, from_peer, to_peer, text, hop, parent_id,
      deliver_as, status, created_at, delivered_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL, ?)
  `);
  const getStatusStmt = db.query<{ status: MessageStatus }, [string]>(
    "SELECT status FROM messages WHERE msg_id = ?",
  );
  const ackStmt = db.query(
    "UPDATE messages SET status = 'delivered', delivered_at = ? WHERE msg_id = ? AND status = 'queued'",
  );
  const queuedForStmt = db.query<RawMessageRow, [string, number]>(`
    SELECT msg_id, from_peer, to_peer, text, hop, deliver_as, status, created_at, delivered_at
    FROM messages
    WHERE status = 'queued' AND to_peer = ? AND expires_at > ?
    ORDER BY created_at ASC, rowid ASC
  `);
  const historyAllStmt = db.query<RawMessageRow, [string, string, number]>(`
    SELECT msg_id, from_peer, to_peer, text, hop, deliver_as, status, created_at, delivered_at
    FROM messages
    WHERE from_peer = ? OR to_peer = ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?
  `);
  const historyPairStmt = db.query<RawMessageRow, [string, string, string, string, number]>(`
    SELECT msg_id, from_peer, to_peer, text, hop, deliver_as, status, created_at, delivered_at
    FROM messages
    WHERE (from_peer = ? AND to_peer = ?) OR (from_peer = ? AND to_peer = ?)
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?
  `);
  const selectExpiredStmt = db.query<RawMessageRow, [number]>(`
    SELECT msg_id, from_peer, to_peer, text, hop, deliver_as, status, created_at, delivered_at
    FROM messages
    WHERE status = 'queued' AND expires_at <= ?
    ORDER BY created_at ASC, rowid ASC
  `);
  const markExpiredStmt = db.query("UPDATE messages SET status = 'expired' WHERE status = 'queued' AND expires_at <= ?");
  const deleteRetainedStmt = db.query(
    "DELETE FROM messages WHERE status IN ('delivered', 'expired') AND coalesce(delivered_at, expires_at) < ?",
  );

  const insertTx = db.transaction(
    (m: Parameters<Store["insertMessage"]>[0]): ReturnType<Store["insertMessage"]> => {
      const existing = findMessageStmt.get(m.msg_id);
      if (existing) {
        return { status: "duplicate", hop: existing.hop };
      }

      const candidates: number[] = [];
      let replyParentStored = false;
      if (m.reply_to !== undefined) {
        const replyRow = findMessageStmt.get(m.reply_to);
        if (!replyRow) {
          return { error: "bad_reply_to" };
        }
        replyParentStored = true;
        candidates.push(replyRow.hop);
      }

      let chainParentStored = false;
      if (m.chain !== undefined) {
        const chainRow = findMessageStmt.get(m.chain);
        if (chainRow) {
          chainParentStored = true;
          candidates.push(chainRow.hop);
        }
      }

      if (m.chainHop !== undefined) {
        candidates.push(m.chainHop);
      }

      const hop = candidates.length === 0 ? 0 : 1 + Math.max(...candidates);
      if (hop > m.maxHops) {
        return { error: "hop_limit", hop };
      }

      const parentId = replyParentStored ? m.reply_to! : chainParentStored ? m.chain! : null;
      insertMsgStmt.run(
        m.msg_id,
        m.from,
        m.to,
        m.text,
        hop,
        parentId,
        m.deliver_as,
        m.now,
        m.now + QUEUE_TTL_MS,
      );
      return { status: "inserted", hop };
    },
  );

  const ackTx = db.transaction((msgId: string, now: number): MessageStatus | "unknown" => {
    const row = getStatusStmt.get(msgId);
    if (!row) return "unknown";
    if (row.status === "queued") {
      ackStmt.run(now, msgId);
      return "delivered";
    }
    return row.status;
  });

  const sweepTx = db.transaction((now: number): MessageView[] => {
    const expiredRows = selectExpiredStmt.all(now);
    if (expiredRows.length > 0) {
      markExpiredStmt.run(now);
    }
    deleteRetainedStmt.run(now - RETAIN_MS);
    return expiredRows.map((r) => toMessageView(r, "expired"));
  });

  return {
    upsertPeer(p, now) {
      upsertPeerStmt.run(p.peer, p.host, p.name, p.session, p.cwd, now, now);
    },
    touchPeer(peer, now) {
      touchPeerStmt.run(now, peer);
    },
    knownPeers() {
      const rows = knownPeersStmt.all() as RawPeerRow[];
      return rows.map((r) => ({
        peer: r.peer,
        host: r.host,
        name: r.name,
        last_seen: r.last_seen,
        session: r.session ?? "",
        cwd: r.cwd ?? "",
      }));
    },
    insertMessage(m) {
      return insertTx(m);
    },
    ack(msgId, now) {
      return ackTx(msgId, now);
    },
    findMessage(msgId) {
      const row = findMessageStmt.get(msgId);
      return row ? { to: row.to_peer, hop: row.hop } : undefined;
    },
    queuedFor(peer, now) {
      return queuedForStmt.all(peer, now).map((r) => toMessageView(r));
    },
    history(peer, counterpart, limit) {
      const raw = Number.isFinite(limit) ? Math.trunc(limit) : 1;
      const clamped = Math.max(1, Math.min(HISTORY_MAX_LIMIT, raw));
      const rows =
        counterpart !== undefined
          ? historyPairStmt.all(peer, counterpart, counterpart, peer, clamped)
          : historyAllStmt.all(peer, peer, clamped);
      return rows.map((r) => toMessageView(r));
    },
    sweep(now) {
      return sweepTx(now);
    },
    close() {
      db.close();
    },
  };
}
