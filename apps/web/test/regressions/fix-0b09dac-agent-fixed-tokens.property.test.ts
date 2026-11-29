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

const word = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_-]{9,15}$/).map((s) => `Z${s}`);
const version = fc
  .tuple(
    fc.integer({ min: 100, max: 99_999 }),
    fc.integer({ min: 100, max: 99_999 }),
    fc.integer({ min: 100, max: 99_999 }),
  )
  .map(([a, b, c]) => `${a}.${b}.${c}`);

describe("agents named by fixed tokens (fix 0b09dac)", () => {
  it("never sends the request's own agent suffixes or versions", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          word.map((w) => ({ userAgent: `GitHubCopilot${w}/1.0`, own: w })),
          version.map((v) => ({ userAgent: `Claude-User (claude-code/${v}; agent)`, own: v })),
          version.map((v) => ({ userAgent: `claude-code/${v}`, own: v })),
          version.map((v) => ({ userAgent: `Zed/${v} (macos)`, own: v })),
        ),
        async ({ userAgent, own }) => {
          const { sent } = await send("/llms.txt", { "user-agent": userAgent });
          expect(sent.join("\n")).not.toContain(own);
        },
      ),
      { numRuns: 60 },
    );
  });
});
