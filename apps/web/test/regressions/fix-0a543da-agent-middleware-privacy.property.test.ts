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

describe("agent middleware privacy (fix 0a543da)", () => {
  it("sends no query, cookie, referrer or address text to Databuddy", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("/", "/llms.txt", "/robots.txt"),
        agentName,
        secret,
        secret,
        secret,
        secret,
        async (path, agent, query, cookie, referrer, address) => {
          const { sent } = await send(`${path}?f=${query}`, {
            "user-agent": `Mozilla/5.0 (compatible; ${agent}/1.2)`,
            cookie: `session=${cookie}`,
            referer: `https://elsewhere.test/${referrer}`,
            "x-forwarded-for": address,
            "x-real-ip": address,
          });
          expect(sent).toHaveLength(1);
          for (const text of [query, cookie, referrer, address])
            expect(sent.join("\n")).not.toContain(text);
        },
      ),
      { numRuns: 40 },
    );
  });

  it("reports nothing under Global Privacy Control or Do Not Track", async () => {
    await fc.assert(
      fc.asyncProperty(
        agentName,
        fc.constantFrom({ "sec-gpc": "1" }, { dnt: "1" }),
        async (agent, optOut) => {
          const { sent } = await send("/", { "user-agent": `${agent}/1.0`, ...optOut });
          expect(sent).toEqual([]);
        },
      ),
      { numRuns: 20 },
    );
  });

  it("passes every request through unchanged", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("/", "/llms.txt", "/image", "/x/y"),
        fc.constantFrom("GET", "HEAD", "POST"),
        fc.oneof(
          agentName.map((a) => `${a}/1.0`),
          fc.constant("Mozilla/5.0 Chrome/142"),
        ),
        async (path, method, userAgent) => {
          const { response } = await send(path, { "user-agent": userAgent }, method);
          if (!(response instanceof Response)) {
            throw new Error("the middleware returned " + String(response) + ", not a Response");
          }
          expect(response.headers.get("x-middleware-next")).toBe("1");
        },
      ),
      { numRuns: 30 },
    );
  });
});
