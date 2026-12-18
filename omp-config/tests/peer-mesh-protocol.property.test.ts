import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { parseEnvFile, peerAddress, resolveConfig } from "../peer-mesh/protocol.ts";

describe("U3: parseEnvFile and resolveConfig properties", () => {
  const keyArb = fc.stringMatching(/^[A-Z][A-Z0-9_]{0,15}$/);
  // Values without CR/LF and without outer quotes that could be confused with matching wrapper quotes
  const valArb = fc.stringMatching(/^[A-Za-z0-9_./:@$#=\- ]{0,32}$/);
  const commentArb = fc.stringMatching(/^[A-Za-z0-9 _.-]{0,24}$/);

  test("generated KEY=VALUE maps with random comments/quotes/export parse back identically", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            key: keyArb,
            val: valArb,
            quote: fc.constantFrom<"none" | "single" | "double">("none", "single", "double"),
            exported: fc.boolean(),
            comment: fc.option(commentArb, { nil: undefined }),
            blankBefore: fc.boolean(),
          }),
          { minLength: 0, maxLength: 20 },
        ),
        (entries) => {
          const expected: Record<string, string> = {};
          const lines: string[] = [];

          for (const e of entries) {
            if (e.blankBefore) lines.push("");
            if (e.comment !== undefined) lines.push(`# ${e.comment}`);

            // Unquoted values are trimmed by env-file parsing; quote any value with leading/trailing spaces
            const hasOuterSpace = e.val !== e.val.trim();
            const q = e.quote === "none" && hasOuterSpace ? "double" : e.quote;
            const renderedVal = q === "single" ? `'${e.val}'` : q === "double" ? `"${e.val}"` : e.val;
            const prefix = e.exported ? "export " : "";

            lines.push(`${prefix}${e.key}=${renderedVal}`);
            expected[e.key] = e.val;
          }

          expect(parseEnvFile(lines.join("\n"))).toEqual(expected);
        },
      ),
      { numRuns: 150 },
    );
  });

  test("resolveConfig picks non-empty env over file for URL, TOKEN, HOST and ignores file NAME", () => {
    const optValArb = fc.option(fc.stringMatching(/^[A-Za-z0-9:/._-]{0,24}$/), { nil: undefined });

    fc.assert(
      fc.property(
        fc.record({
          PEER_MESH_URL: optValArb,
          PEER_MESH_TOKEN: optValArb,
          PEER_MESH_HOST: optValArb,
          PEER_MESH_NAME: optValArb,
        }),
        fc.record({
          PEER_MESH_URL: fc.stringMatching(/^[A-Za-z0-9:/._-]{0,24}$/),
          PEER_MESH_TOKEN: fc.stringMatching(/^[A-Za-z0-9:/._-]{0,24}$/),
          PEER_MESH_HOST: fc.stringMatching(/^[A-Za-z0-9:/._-]{0,24}$/),
          PEER_MESH_NAME: fc.stringMatching(/^[A-Za-z0-9:/._-]{0,24}$/),
        }),
        (env, file) => {
          const pick = (k: keyof typeof env & keyof typeof file) =>
            env[k] !== undefined && env[k] !== "" ? env[k] : file[k] !== "" ? file[k] : undefined;

          const url = pick("PEER_MESH_URL");
          const token = pick("PEER_MESH_TOKEN");
          const host = pick("PEER_MESH_HOST");
          const name = env.PEER_MESH_NAME !== undefined && env.PEER_MESH_NAME !== "" ? env.PEER_MESH_NAME : undefined;

          const res = resolveConfig(env, file);
          if (!url && !token) {
            expect(res).toEqual({ kind: "off" });
          } else if (!url) {
            expect(res).toEqual({ kind: "partial", missing: "PEER_MESH_URL" });
          } else if (!token) {
            expect(res).toEqual({ kind: "partial", missing: "PEER_MESH_TOKEN" });
          } else {
            expect(res.kind).toBe("on");
            if (res.kind === "on") {
              expect(res.config.url).toBe(url);
              expect(res.config.token).toBe(token);
              expect(res.config.host).toBe(host);
              expect(res.config.name).toBe(name);
            }
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("U6: peerAddress properties", () => {
  test("always emits safe host:name and respects name and host precedence", () => {
    fc.assert(
      fc.property(
        fc.record({
          host: fc.option(fc.string(), { nil: undefined }),
          hostname: fc.string(),
          name: fc.option(fc.string(), { nil: undefined }),
          envPeerMeshName: fc.option(fc.string(), { nil: undefined }),
          ternPane: fc.option(fc.string(), { nil: undefined }),
          tmuxPane: fc.option(fc.string(), { nil: undefined }),
          herdrPane: fc.option(fc.string(), { nil: undefined }),
          sessionId: fc.string(),
        }),
        (d) => {
          const env: Record<string, string | undefined> = {
            PEER_MESH_NAME: d.envPeerMeshName,
            TERN_PANE: d.ternPane,
            TMUX_PANE: d.tmuxPane,
            HERDR_PANE_ID: d.herdrPane,
          };

          const addr = peerAddress({
            host: d.host,
            hostname: d.hostname,
            name: d.name,
            env,
            sessionId: d.sessionId,
          });

          expect(addr).toMatch(/^[A-Za-z0-9._-]+:[A-Za-z0-9._-]+$/);

          const [actualHost, actualName] = addr.split(":");
          const expectedRawHost = d.host !== undefined && d.host !== "" ? d.host : (d.hostname.split(".")[0] ?? "");
          expect(actualHost).toBe(expectedRawHost.replace(/[^A-Za-z0-9._-]/gu, "-") || "x");

          const nonEmpty = (s: string | undefined) => (s !== undefined && s !== "" ? s : undefined);
          const expectedRawName =
            nonEmpty(d.name) ??
            nonEmpty(d.envPeerMeshName) ??
            (nonEmpty(d.ternPane) ? `tern-${d.ternPane}` : undefined) ??
            (nonEmpty(d.tmuxPane) ? `tmux-${d.tmuxPane}` : undefined) ??
            (nonEmpty(d.herdrPane) ? `herdr-${d.herdrPane}` : undefined) ??
            `s-${d.sessionId.slice(0, 8)}`;

          expect(actualName).toBe(expectedRawName.replace(/[^A-Za-z0-9._-]/gu, "-") || "x");
        },
      ),
      { numRuns: 200 },
    );
  });
});
