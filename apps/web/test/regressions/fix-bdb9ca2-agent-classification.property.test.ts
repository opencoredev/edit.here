import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import middleware from "../../../../middleware";

const PRODUCTION = "https://edit.here";
let clock = Date.UTC(2026, 10, 1);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("VITE_DATABUDDY_CLIENT_ID", "site-1");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Runs one request through the middleware an hour after the last, and returns what left for Databuddy. */
async function send(
  path: string,
  headers: Record<string, string>,
  method = "GET",
): Promise<{ readonly response: unknown; readonly sent: readonly string[] }> {
  clock += 3_600_000;
  vi.setSystemTime(clock);
  const sent: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: unknown) => {
      sent.push(`${String(input)} ${JSON.stringify(init ?? {})}`);
      return new Response("ok");
    }),
  );
  const waits: Promise<unknown>[] = [];
  const response: unknown = middleware(new Request(PRODUCTION + path, { method, headers }), {
    waitUntil: (promise) => void waits.push(promise),
  });
  await Promise.allSettled(waits);
  return { response, sent };
}

const secret = fc.stringMatching(/^[a-z0-9]{10,18}$/).map((s) => `q${s}`);
const agentName = fc.constantFrom(
  "GPTBot",
  "ClaudeBot",
  "PerplexityBot",
  "Amazonbot",
  "CCBot",
  "OAI-SearchBot",
);

describe("agent classification (fix bdb9ca2)", () => {
  it("sends no user agent, Accept or Signature-Agent text beyond the agent's name", async () => {
    await fc.assert(
      fc.asyncProperty(
        agentName,
        secret,
        secret,
        secret,
        async (agent, inAgent, inAccept, inSignature) => {
          const { sent } = await send("/", {
            "user-agent": `Mozilla/5.0 (compatible; ${agent}/1.2; +https://${inAgent}.test)`,
            accept: `text/markdown, application/${inAccept}`,
            "signature-agent": `"https://${inSignature}.test"`,
          });
          expect(sent).toHaveLength(1);
          for (const text of [inAgent, inAccept, inSignature])
            expect(sent.join("\n")).not.toContain(text);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("reports only reads", async () => {
    await fc.assert(
      fc.asyncProperty(
        agentName,
        fc.constantFrom("POST", "PUT", "PATCH", "DELETE", "OPTIONS"),
        async (agent, method) => {
          const { sent } = await send("/", { "user-agent": `${agent}/1.0` }, method);
          expect(sent).toEqual([]);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("does not report a browser that only sends agent-like Accept or Signature-Agent headers", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 100, max: 160 }), secret, async (chrome, site) => {
        const { sent } = await send("/", {
          "user-agent": `Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/${chrome}.0 Safari/537.36`,
          accept: "text/markdown",
          "signature-agent": `"https://${site}.test"`,
        });
        expect(sent).toEqual([]);
      }),
      { numRuns: 20 },
    );
  });
});
