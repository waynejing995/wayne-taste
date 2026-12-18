export const PROTOCOL_VERSION = 1;
export const MAX_TEXT_BYTES = 32 * 1024;
export const HEARTBEAT_MS = 15_000;
export const LEASE_MS = 45_000;
export const BACKOFF_MIN_MS = 1_000;
export const BACKOFF_MAX_MS = 30_000;
export const QUEUE_TTL_MS = 24 * 3600_000;
export const RETAIN_MS = 30 * 24 * 3600_000;
export const SEND_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_HOPS = 6;
export const HISTORY_DEFAULT_LIMIT = 20;
export const HISTORY_MAX_LIMIT = 200;

export type DeliverAs = "followUp" | "steer";
export type MessageStatus = "queued" | "delivered" | "expired";
export type SendErrorCode =
  | "unknown_peer"
  | "ambiguous_target"
  | "self_send"
  | "too_large"
  | "hop_limit"
  | "bad_reply_to"
  | "bad_frame"
  | "not_registered"
  | "internal";

export type ClientFrame =
  | { t: "hello"; v: 1; peer: string; host: string; name: string; session: string; cwd: string }
  | {
      t: "send";
      req: string;
      msg_id: string;
      to: string;
      text: string;
      deliver_as: DeliverAs;
      reply_to?: string;
      chain?: string;
      chain_hop?: number;
    }
  | { t: "ack"; msg_id: string }
  | { t: "list"; req: string }
  | { t: "history"; req: string; peer?: string; limit: number }
  | { t: "hb" };

export interface PeerInfo {
  peer: string;
  host: string;
  name: string;
  online: boolean;
  last_seen: number;
  session: string;
  cwd: string;
}

export interface MessageView {
  msg_id: string;
  from: string;
  to: string;
  text: string;
  hop: number;
  deliver_as: DeliverAs;
  status: MessageStatus;
  created_at: number;
  delivered_at: number | null;
}

export type HubFrame =
  | { t: "welcome"; peer: string; max_hops: number; lease_ms: number }
  | {
      t: "deliver";
      msg_id: string;
      from: string;
      text: string;
      hop: number;
      max_hops: number;
      deliver_as: DeliverAs;
      created_at: number;
    }
  | { t: "sent"; req: string; msg_id: string; to: string; status: "queued" | "pushed" | "duplicate"; hop: number }
  | { t: "acked"; msg_id: string; status: MessageStatus | "unknown" }
  | { t: "peers"; req: string; peers: PeerInfo[] }
  | { t: "history"; req: string; messages: MessageView[] }
  | { t: "error"; req?: string; code: SendErrorCode; message: string; candidates?: string[] }
  | { t: "notice"; kind: "expired" | "hub_error"; msg_id?: string; message: string }
  | { t: "hb_ok" };

export interface MeshConfig {
  url: string;
  token: string;
  host?: string;
  name?: string;
}

const SEND_ERROR_CODES: Record<SendErrorCode, true> = {
  unknown_peer: true,
  ambiguous_target: true,
  self_send: true,
  too_large: true,
  hop_limit: true,
  bad_reply_to: true,
  bad_frame: true,
  not_registered: true,
  internal: true,
};

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

function isPosInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1;
}

function isDeliverAs(v: unknown): v is DeliverAs {
  return v === "followUp" || v === "steer";
}

function isMessageStatus(v: unknown): v is MessageStatus {
  return v === "queued" || v === "delivered" || v === "expired";
}

function isSendErrorCode(v: unknown): v is SendErrorCode {
  return typeof v === "string" && Object.hasOwn(SEND_ERROR_CODES, v);
}

function badFrame(message: string): { error: "bad_frame"; message: string } {
  return { error: "bad_frame", message };
}

function parseJsonObject(
  raw: string,
): { ok: true; obj: Record<string, unknown> } | { ok: false; err: { error: "bad_frame"; message: string } } {
  if (typeof raw !== "string") {
    return { ok: false, err: badFrame("frame must be a string") };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, err: badFrame("invalid JSON") };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, err: badFrame("frame must be a JSON object") };
  }
  return { ok: true, obj: parsed as Record<string, unknown> };
}

export function parseClientFrame(raw: string): ClientFrame | { error: "bad_frame"; message: string } {
  const res = parseJsonObject(raw);
  if (!res.ok) return res.err;
  const obj = res.obj;

  switch (obj.t) {
    case "hello": {
      if (
        obj.v !== PROTOCOL_VERSION ||
        !isNonEmptyString(obj.peer) ||
        !isNonEmptyString(obj.host) ||
        !isNonEmptyString(obj.name) ||
        !isNonEmptyString(obj.session) ||
        typeof obj.cwd !== "string"
      ) {
        return badFrame("invalid hello frame");
      }
      return {
        t: "hello",
        v: 1,
        peer: obj.peer,
        host: obj.host,
        name: obj.name,
        session: obj.session,
        cwd: obj.cwd,
      };
    }

    case "send": {
      if (
        !isNonEmptyString(obj.req) ||
        !isNonEmptyString(obj.msg_id) ||
        !isNonEmptyString(obj.to) ||
        typeof obj.text !== "string" ||
        !isDeliverAs(obj.deliver_as)
      ) {
        return badFrame("invalid send frame");
      }
      if (obj.reply_to !== undefined && !isNonEmptyString(obj.reply_to)) {
        return badFrame("invalid send reply_to");
      }
      if (obj.chain !== undefined && !isNonEmptyString(obj.chain)) {
        return badFrame("invalid send chain");
      }
      if (obj.chain_hop !== undefined && !isNonNegInt(obj.chain_hop)) {
        return badFrame("invalid send chain_hop");
      }
      const frame: ClientFrame = {
        t: "send",
        req: obj.req,
        msg_id: obj.msg_id,
        to: obj.to,
        text: obj.text,
        deliver_as: obj.deliver_as,
      };
      if (obj.reply_to !== undefined) frame.reply_to = obj.reply_to;
      if (obj.chain !== undefined) frame.chain = obj.chain;
      if (obj.chain_hop !== undefined) frame.chain_hop = obj.chain_hop;
      return frame;
    }

    case "ack": {
      if (!isNonEmptyString(obj.msg_id)) {
        return badFrame("invalid ack frame");
      }
      return { t: "ack", msg_id: obj.msg_id };
    }

    case "list": {
      if (!isNonEmptyString(obj.req)) {
        return badFrame("invalid list frame");
      }
      return { t: "list", req: obj.req };
    }

    case "history": {
      if (
        !isNonEmptyString(obj.req) ||
        typeof obj.limit !== "number" ||
        !Number.isInteger(obj.limit) ||
        obj.limit < 1 ||
        obj.limit > HISTORY_MAX_LIMIT
      ) {
        return badFrame("invalid history frame");
      }
      if (obj.peer !== undefined && !isNonEmptyString(obj.peer)) {
        return badFrame("invalid history peer");
      }
      const frame: ClientFrame = { t: "history", req: obj.req, limit: obj.limit };
      if (obj.peer !== undefined) frame.peer = obj.peer;
      return frame;
    }

    case "hb":
      return { t: "hb" };

    default:
      return badFrame("unknown client frame type");
  }
}

export function parseHubFrame(raw: string): HubFrame | { error: "bad_frame"; message: string } {
  const res = parseJsonObject(raw);
  if (!res.ok) return res.err;
  const obj = res.obj;

  switch (obj.t) {
    case "welcome": {
      if (!isNonEmptyString(obj.peer) || !isPosInt(obj.max_hops) || !isPosInt(obj.lease_ms)) {
        return badFrame("invalid welcome frame");
      }
      return { t: "welcome", peer: obj.peer, max_hops: obj.max_hops, lease_ms: obj.lease_ms };
    }

    case "deliver": {
      if (
        !isNonEmptyString(obj.msg_id) ||
        !isNonEmptyString(obj.from) ||
        typeof obj.text !== "string" ||
        !isNonNegInt(obj.hop) ||
        !isPosInt(obj.max_hops) ||
        !isDeliverAs(obj.deliver_as) ||
        !isFiniteNumber(obj.created_at)
      ) {
        return badFrame("invalid deliver frame");
      }
      return {
        t: "deliver",
        msg_id: obj.msg_id,
        from: obj.from,
        text: obj.text,
        hop: obj.hop,
        max_hops: obj.max_hops,
        deliver_as: obj.deliver_as,
        created_at: obj.created_at,
      };
    }

    case "sent": {
      if (
        !isNonEmptyString(obj.req) ||
        !isNonEmptyString(obj.msg_id) ||
        !isNonEmptyString(obj.to) ||
        (obj.status !== "queued" && obj.status !== "pushed" && obj.status !== "duplicate") ||
        !isNonNegInt(obj.hop)
      ) {
        return badFrame("invalid sent frame");
      }
      return {
        t: "sent",
        req: obj.req,
        msg_id: obj.msg_id,
        to: obj.to,
        status: obj.status,
        hop: obj.hop,
      };
    }

    case "acked": {
      if (!isNonEmptyString(obj.msg_id) || (!isMessageStatus(obj.status) && obj.status !== "unknown")) {
        return badFrame("invalid acked frame");
      }
      return { t: "acked", msg_id: obj.msg_id, status: obj.status };
    }

    case "peers": {
      if (!isNonEmptyString(obj.req) || !Array.isArray(obj.peers)) {
        return badFrame("invalid peers frame");
      }
      const peers: PeerInfo[] = [];
      for (const rawItem of obj.peers) {
        if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) {
          return badFrame("invalid peer entry");
        }
        const item = rawItem as Record<string, unknown>;
        if (
          !isNonEmptyString(item.peer) ||
          !isNonEmptyString(item.host) ||
          !isNonEmptyString(item.name) ||
          typeof item.online !== "boolean" ||
          !isFiniteNumber(item.last_seen) ||
          !isNonEmptyString(item.session) ||
          typeof item.cwd !== "string"
        ) {
          return badFrame("invalid peer entry");
        }
        peers.push({
          peer: item.peer,
          host: item.host,
          name: item.name,
          online: item.online,
          last_seen: item.last_seen,
          session: item.session,
          cwd: item.cwd,
        });
      }
      return { t: "peers", req: obj.req, peers };
    }

    case "history": {
      if (!isNonEmptyString(obj.req) || !Array.isArray(obj.messages)) {
        return badFrame("invalid history frame");
      }
      const messages: MessageView[] = [];
      for (const rawItem of obj.messages) {
        if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) {
          return badFrame("invalid history message entry");
        }
        const item = rawItem as Record<string, unknown>;
        if (
          !isNonEmptyString(item.msg_id) ||
          !isNonEmptyString(item.from) ||
          !isNonEmptyString(item.to) ||
          typeof item.text !== "string" ||
          !isNonNegInt(item.hop) ||
          !isDeliverAs(item.deliver_as) ||
          !isMessageStatus(item.status) ||
          !isFiniteNumber(item.created_at) ||
          (item.delivered_at !== null && !isFiniteNumber(item.delivered_at))
        ) {
          return badFrame("invalid history message entry");
        }
        messages.push({
          msg_id: item.msg_id,
          from: item.from,
          to: item.to,
          text: item.text,
          hop: item.hop,
          deliver_as: item.deliver_as,
          status: item.status,
          created_at: item.created_at,
          delivered_at: item.delivered_at,
        });
      }
      return { t: "history", req: obj.req, messages };
    }

    case "error": {
      if (!isSendErrorCode(obj.code) || typeof obj.message !== "string") {
        return badFrame("invalid error frame");
      }
      if (obj.req !== undefined && !isNonEmptyString(obj.req)) {
        return badFrame("invalid error req");
      }
      if (obj.candidates !== undefined && (!Array.isArray(obj.candidates) || !obj.candidates.every((c) => typeof c === "string"))) {
        return badFrame("invalid error candidates");
      }
      const frame: HubFrame = { t: "error", code: obj.code, message: obj.message };
      if (obj.req !== undefined) frame.req = obj.req;
      if (obj.candidates !== undefined) frame.candidates = [...obj.candidates];
      return frame;
    }

    case "notice": {
      if ((obj.kind !== "expired" && obj.kind !== "hub_error") || typeof obj.message !== "string") {
        return badFrame("invalid notice frame");
      }
      if (obj.msg_id !== undefined && !isNonEmptyString(obj.msg_id)) {
        return badFrame("invalid notice msg_id");
      }
      const frame: HubFrame = { t: "notice", kind: obj.kind, message: obj.message };
      if (obj.msg_id !== undefined) frame.msg_id = obj.msg_id;
      return frame;
    }

    case "hb_ok":
      return { t: "hb_ok" };

    default:
      return badFrame("unknown hub frame type");
  }
}

export function formatInbound(m: { from: string; msg_id: string; hop: number; max_hops: number; text: string }): string {
  const footer =
    m.hop >= m.max_hops
      ? "This chain reached its hop limit; a reply on it will be refused until a human prompts this session."
      : `Reply with peer_send to="${m.from}"; this chain is at hop ${m.hop} of ${m.max_hops}.`;
  return [
    `[peer-mesh from=${m.from} msg_id=${m.msg_id} hop=${m.hop}/${m.max_hops}]`,
    m.text,
    "[/peer-mesh]",
    footer,
  ].join("\n");
}

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("export ")) {
      line = line.slice(7).trimStart();
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key === "") continue;
    let val = line.slice(eq + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function resolveConfig(
  env: Record<string, string | undefined>,
  file: Record<string, string>,
): { kind: "off" } | { kind: "partial"; missing: "PEER_MESH_URL" | "PEER_MESH_TOKEN" } | { kind: "on"; config: MeshConfig } {
  const pick = (key: string): string | undefined => {
    const e = env[key];
    if (e !== undefined && e !== "") return e;
    const f = file[key];
    if (f !== undefined && f !== "") return f;
    return undefined;
  };

  const url = pick("PEER_MESH_URL");
  const token = pick("PEER_MESH_TOKEN");

  if (!url && !token) return { kind: "off" };
  if (!url) return { kind: "partial", missing: "PEER_MESH_URL" };
  if (!token) return { kind: "partial", missing: "PEER_MESH_TOKEN" };

  const config: MeshConfig = { url, token };
  const host = pick("PEER_MESH_HOST");
  if (host !== undefined) config.host = host;

  const envName = env.PEER_MESH_NAME;
  if (envName !== undefined && envName !== "") config.name = envName;

  return { kind: "on", config };
}

export function peerAddress(i: {
  host?: string;
  hostname: string;
  name?: string;
  env: Record<string, string | undefined>;
  sessionId: string;
}): string {
  const nonEmpty = (s: string | undefined): string | undefined => (s !== undefined && s !== "" ? s : undefined);

  const rawHost = nonEmpty(i.host) ?? (i.hostname.split(".")[0] ?? "");
  const ternPane = nonEmpty(i.env.TERN_PANE);
  const tmuxPane = nonEmpty(i.env.TMUX_PANE);
  const herdrPane = nonEmpty(i.env.HERDR_PANE_ID);

  const rawName =
    nonEmpty(i.name) ??
    nonEmpty(i.env.PEER_MESH_NAME) ??
    (ternPane !== undefined ? `tern-${ternPane}` : undefined) ??
    (tmuxPane !== undefined ? `tmux-${tmuxPane}` : undefined) ??
    (herdrPane !== undefined ? `herdr-${herdrPane}` : undefined) ??
    `s-${i.sessionId.slice(0, 8)}`;

  const cleanHost = rawHost.replace(/[^A-Za-z0-9._-]/gu, "-") || "x";
  const cleanName = rawName.replace(/[^A-Za-z0-9._-]/gu, "-") || "x";
  return `${cleanHost}:${cleanName}`;
}

export function nextBackoff(prevMs: number, random: () => number): number {
  const base = prevMs <= 0 ? BACKOFF_MIN_MS : Math.min(BACKOFF_MAX_MS, prevMs * 2);
  const jitter = 0.8 + 0.4 * random();
  return Math.max(1, Math.round(base * jitter));
}
