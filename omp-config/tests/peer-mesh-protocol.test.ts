import { describe, expect, test } from "bun:test";
import {
  BACKOFF_MAX_MS,
  BACKOFF_MIN_MS,
  DEFAULT_MAX_HOPS,
  HEARTBEAT_MS,
  HISTORY_DEFAULT_LIMIT,
  HISTORY_MAX_LIMIT,
  LEASE_MS,
  MAX_TEXT_BYTES,
  PROTOCOL_VERSION,
  QUEUE_TTL_MS,
  RETAIN_MS,
  SEND_TIMEOUT_MS,
  formatInbound,
  nextBackoff,
  parseClientFrame,
  parseEnvFile,
  parseHubFrame,
  resolveConfig,
  type ClientFrame,
  type HubFrame,
} from "../peer-mesh/protocol.ts";

describe("protocol constants", () => {
  test("match specification values", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(MAX_TEXT_BYTES).toBe(32 * 1024);
    expect(HEARTBEAT_MS).toBe(15_000);
    expect(LEASE_MS).toBe(45_000);
    expect(BACKOFF_MIN_MS).toBe(1_000);
    expect(BACKOFF_MAX_MS).toBe(30_000);
    expect(QUEUE_TTL_MS).toBe(24 * 3600_000);
    expect(RETAIN_MS).toBe(30 * 24 * 3600_000);
    expect(SEND_TIMEOUT_MS).toBe(15_000);
    expect(DEFAULT_MAX_HOPS).toBe(6);
    expect(HISTORY_DEFAULT_LIMIT).toBe(20);
    expect(HISTORY_MAX_LIMIT).toBe(200);
  });
});

describe("U1: parseEnvFile and resolveConfig", () => {
  test("parses comments, quotes, export, missing =, duplicates, and no $ expansion", () => {
    const raw = [
      "",
      "   ",
      "# top comment",
      "  # indented comment",
      "not a key value line",
      "PEER_MESH_URL=http://127.0.0.1:8787",
      'export PEER_MESH_TOKEN="tok-with-$DOLLAR-and-#hash"',
      "SINGLE='hello world'",
      "MISMATCH=\"abc'",
      "WITH_EQ=a=b=c",
      "DUP=first",
      "export DUP='second'",
      "EMPTY=",
      "QUOTED_EMPTY=\"\"",
    ].join("\n");

    expect(parseEnvFile(raw)).toEqual({
      PEER_MESH_URL: "http://127.0.0.1:8787",
      PEER_MESH_TOKEN: "tok-with-$DOLLAR-and-#hash",
      SINGLE: "hello world",
      MISMATCH: "\"abc'",
      WITH_EQ: "a=b=c",
      DUP: "second",
      EMPTY: "",
      QUOTED_EMPTY: "",
    });
  });

  test("resolveConfig handles off, partial, on, env precedence, and D21 name isolation", () => {
    expect(resolveConfig({}, {})).toEqual({ kind: "off" });
    expect(resolveConfig({ PEER_MESH_URL: "" }, { PEER_MESH_TOKEN: "" })).toEqual({ kind: "off" });

    expect(resolveConfig({ PEER_MESH_URL: "http://127.0.0.1:8787" }, {})).toEqual({
      kind: "partial",
      missing: "PEER_MESH_TOKEN",
    });

    expect(resolveConfig({}, { PEER_MESH_TOKEN: "tok-1" })).toEqual({
      kind: "partial",
      missing: "PEER_MESH_URL",
    });

    const fromFileOnlyName = resolveConfig(
      { PEER_MESH_URL: "http://127.0.0.1:8787" },
      {
        PEER_MESH_URL: "http://127.0.0.1:9999",
        PEER_MESH_TOKEN: "file-tok",
        PEER_MESH_HOST: "host-from-file",
        PEER_MESH_NAME: "shared-name-ignored",
      },
    );
    expect(fromFileOnlyName).toEqual({
      kind: "on",
      config: {
        url: "http://127.0.0.1:8787",
        token: "file-tok",
        host: "host-from-file",
      },
    });
    if (fromFileOnlyName.kind === "on") {
      expect(fromFileOnlyName.config.name).toBeUndefined();
    }

    const fullEnv = resolveConfig(
      {
        PEER_MESH_URL: "http://127.0.0.1:7000",
        PEER_MESH_TOKEN: "env-tok",
        PEER_MESH_HOST: "host-from-env",
        PEER_MESH_NAME: "pane-1",
      },
      {
        PEER_MESH_URL: "http://127.0.0.1:8000",
        PEER_MESH_TOKEN: "file-tok",
        PEER_MESH_HOST: "host-from-file",
        PEER_MESH_NAME: "file-name",
      },
    );
    expect(fullEnv).toEqual({
      kind: "on",
      config: {
        url: "http://127.0.0.1:7000",
        token: "env-tok",
        host: "host-from-env",
        name: "pane-1",
      },
    });
  });
});

describe("U2: frame parsers, formatInbound, nextBackoff", () => {
  test("every ClientFrame round-trips and unknown fields are ignored", () => {
    const frames: ClientFrame[] = [
      { t: "hello", v: 1, peer: "h1:p1", host: "h1", name: "p1", session: "sess-1", cwd: "/tmp/work" },
      { t: "send", req: "r1", msg_id: "m1", to: "h2:p2", text: "hi", deliver_as: "followUp" },
      {
        t: "send",
        req: "r2",
        msg_id: "m2",
        to: "h2",
        text: "steer me",
        deliver_as: "steer",
        reply_to: "m0",
        chain: "c1",
        chain_hop: 2,
      },
      { t: "ack", msg_id: "m1" },
      { t: "list", req: "r3" },
      { t: "history", req: "r4", limit: 20 },
      { t: "history", req: "r5", peer: "h2:p2", limit: 200 },
      { t: "hb" },
    ];

    for (const frame of frames) {
      const withExtra = { ...frame, extra_unknown_field: 123 };
      const parsed = parseClientFrame(JSON.stringify(withExtra));
      expect(parsed).toEqual(frame);
    }
  });

  test("invalid ClientFrame inputs return bad_frame without throwing", () => {
    const badInputs = [
      "",
      "{not json",
      "null",
      "[]",
      '"hello"',
      "{}",
      JSON.stringify({ t: "unknown_type" }),
      JSON.stringify({ t: "hello", v: 2, peer: "h:p", host: "h", name: "p", session: "s", cwd: "/" }),
      JSON.stringify({ t: "hello", v: 1, peer: "", host: "h", name: "p", session: "s", cwd: "/" }),
      JSON.stringify({ t: "hello", v: 1, peer: "h:p", host: "h", name: "p", session: "s" }),
      JSON.stringify({ t: "send", req: "r", msg_id: "m", to: "x", text: "hi", deliver_as: "invalid" }),
      JSON.stringify({ t: "send", req: "r", msg_id: "", to: "x", text: "hi", deliver_as: "followUp" }),
      JSON.stringify({ t: "send", req: "r", msg_id: "m", to: "x", text: 42, deliver_as: "followUp" }),
      JSON.stringify({ t: "send", req: "r", msg_id: "m", to: "x", text: "hi", deliver_as: "followUp", chain_hop: -1 }),
      JSON.stringify({ t: "ack" }),
      JSON.stringify({ t: "ack", msg_id: "" }),
      JSON.stringify({ t: "list", req: 123 }),
      JSON.stringify({ t: "history", req: "r", limit: 0 }),
      JSON.stringify({ t: "history", req: "r", limit: 201 }),
      JSON.stringify({ t: "history", req: "r", limit: 1.5 }),
      JSON.stringify({ t: "history", req: "r", peer: "", limit: 10 }),
    ];

    for (const raw of badInputs) {
      const parsed = parseClientFrame(raw);
      expect(parsed).toMatchObject({ error: "bad_frame" });
      if ("error" in parsed) {
        expect(typeof parsed.message).toBe("string");
        expect(parsed.message.length).toBeGreaterThan(0);
      }
    }
  });

  test("every HubFrame round-trips and unknown fields are ignored", () => {
    const frames: HubFrame[] = [
      { t: "welcome", peer: "h1:p1", max_hops: 6, lease_ms: 45_000 },
      {
        t: "deliver",
        msg_id: "m1",
        from: "h2:p2",
        text: "hello",
        hop: 1,
        max_hops: 6,
        deliver_as: "followUp",
        created_at: 1_700_000_000_000,
      },
      { t: "sent", req: "r1", msg_id: "m1", to: "h2:p2", status: "queued", hop: 1 },
      { t: "sent", req: "r2", msg_id: "m2", to: "h2:p2", status: "pushed", hop: 2 },
      { t: "sent", req: "r3", msg_id: "m3", to: "h2:p2", status: "duplicate", hop: 1 },
      { t: "acked", msg_id: "m1", status: "delivered" },
      { t: "acked", msg_id: "m9", status: "unknown" },
      {
        t: "peers",
        req: "r4",
        peers: [
          {
            peer: "h1:p1",
            host: "h1",
            name: "p1",
            online: true,
            last_seen: 1_700_000_000_000,
            session: "sess-1",
            cwd: "/tmp",
          },
        ],
      },
      {
        t: "history",
        req: "r5",
        messages: [
          {
            msg_id: "m1",
            from: "h1:p1",
            to: "h2:p2",
            text: "hi",
            hop: 1,
            deliver_as: "steer",
            status: "queued",
            created_at: 1000,
            delivered_at: null,
          },
          {
            msg_id: "m2",
            from: "h2:p2",
            to: "h1:p1",
            text: "yo",
            hop: 2,
            deliver_as: "followUp",
            status: "delivered",
            created_at: 2000,
            delivered_at: 2500,
          },
        ],
      },
      { t: "error", code: "bad_frame", message: "oops" },
      {
        t: "error",
        req: "r6",
        code: "ambiguous_target",
        message: "multiple peers",
        candidates: ["h2:p1", "h2:p2"],
      },
      { t: "notice", kind: "expired", msg_id: "m1", message: "expired after 24h" },
      { t: "notice", kind: "hub_error", message: "sqlite busy" },
      { t: "hb_ok" },
    ];

    for (const frame of frames) {
      const withExtra = { ...frame, extra_unknown: "ignored" };
      const parsed = parseHubFrame(JSON.stringify(withExtra));
      expect(parsed).toEqual(frame);
    }
  });

  test("invalid HubFrame inputs return bad_frame without throwing", () => {
    const badInputs = [
      "",
      "{broken",
      "123",
      "null",
      JSON.stringify({ t: "nope" }),
      JSON.stringify({ t: "welcome", peer: "", max_hops: 6, lease_ms: 45_000 }),
      JSON.stringify({ t: "welcome", peer: "h:p", max_hops: 0, lease_ms: 45_000 }),
      JSON.stringify({ t: "deliver", msg_id: "m", from: "a", text: "x", hop: 1, max_hops: 6, deliver_as: "bad", created_at: 1 }),
      JSON.stringify({ t: "sent", req: "r", msg_id: "m", to: "b", status: "bad", hop: 1 }),
      JSON.stringify({ t: "acked", msg_id: "m", status: "nope" }),
      JSON.stringify({ t: "peers", req: "r", peers: "not-array" }),
      JSON.stringify({ t: "peers", req: "r", peers: [{ peer: "h:p" }] }),
      JSON.stringify({ t: "history", req: "r", messages: [{ msg_id: "m", delivered_at: "bad" }] }),
      JSON.stringify({ t: "error", code: "not_a_code", message: "m" }),
      JSON.stringify({ t: "error", code: "internal", message: "m", candidates: [1] }),
      JSON.stringify({ t: "notice", kind: "other", message: "m" }),
    ];

    for (const raw of badInputs) {
      const parsed = parseHubFrame(raw);
      expect(parsed).toMatchObject({ error: "bad_frame" });
      if ("error" in parsed) {
        expect(typeof parsed.message).toBe("string");
        expect(parsed.message.length).toBeGreaterThan(0);
      }
    }
  });

  test("formatInbound produces exact bytes for hop 1/6 and hop 6/6", () => {
    expect(
      formatInbound({
        from: "host-a:tern-1",
        msg_id: "msg-001",
        hop: 1,
        max_hops: 6,
        text: "line one\nline two",
      }),
    ).toBe(
      [
        "[peer-mesh from=host-a:tern-1 msg_id=msg-001 hop=1/6]",
        "line one\nline two",
        "[/peer-mesh]",
        'Reply with peer_send to="host-a:tern-1"; this chain is at hop 1 of 6.',
      ].join("\n"),
    );

    expect(
      formatInbound({
        from: "host-b:tmux-2",
        msg_id: "msg-006",
        hop: 6,
        max_hops: 6,
        text: "final hop",
      }),
    ).toBe(
      [
        "[peer-mesh from=host-b:tmux-2 msg_id=msg-006 hop=6/6]",
        "final hop",
        "[/peer-mesh]",
        "This chain reached its hop limit; a reply on it will be refused until a human prompts this session.",
      ].join("\n"),
    );
  });

  test("nextBackoff starts at 1000±20%, doubles, caps at 30000±20%, never below 1", () => {
    expect(nextBackoff(0, () => 0)).toBe(800);
    expect(nextBackoff(0, () => 0.5)).toBe(1000);
    expect(nextBackoff(0, () => 1)).toBe(1200);
    expect(nextBackoff(-100, () => 0.5)).toBe(1000);

    expect(nextBackoff(1000, () => 0.5)).toBe(2000);
    expect(nextBackoff(2000, () => 0.5)).toBe(4000);
    expect(nextBackoff(8000, () => 0.5)).toBe(16000);

    expect(nextBackoff(20000, () => 0)).toBe(24000);
    expect(nextBackoff(20000, () => 0.5)).toBe(30000);
    expect(nextBackoff(20000, () => 1)).toBe(36000);
    expect(nextBackoff(30000, () => 1)).toBe(36000);

    expect(nextBackoff(1, () => 0)).toBeGreaterThanOrEqual(1);
    expect(nextBackoff(0.1, () => 0)).toBeGreaterThanOrEqual(1);
  });
});
