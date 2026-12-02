import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

/** The fix's budget: an isolate sends at most 60 reports at once, and earns one back a second. */
const BURST = 60;

/**
 * A fresh isolate: a new copy of the middleware with its own limiter, created while the clock
 * reads `start`. Returns a function that sends one agent request at `at` ms and says whether it
 * was reported.
 */
async function isolate(start: number, userAgent: string): Promise<(at: number) => boolean> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  vi.stubEnv("VITE_DATABUDDY_CLIENT_ID", "site-1");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("ok")),
  );
  vi.resetModules();
  const { default: middleware } = await import("../../../../middleware");
  return (at) => {
    vi.setSystemTime(start + at);
    let reported = false;
    middleware(new Request("https://edit.here/", { headers: { "user-agent": userAgent } }), {
      waitUntil: () => {
        reported = true;
      },
    });
    return reported;
  };
}

describe("agent report flood (fix a181f8c)", () => {
  it("reports exactly the burst during a flood under a second, then one per second that passed", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 999 }), { minLength: 100, maxLength: 400 }),
        fc.constantFrom("GPTBot/1.2", "ClaudeBot/1.0", "PerplexityBot/1.0"),
        fc.integer({ min: 1, max: 90 }),
        fc.integer({ min: 1, max: 999 }),
        fc.integer({ min: 0, max: 80 }),
        async (offsets, userAgent, seconds, extraMs, later) => {
          const start = Date.UTC(2026, 10, 1);
          const send = await isolate(start, userAgent);
          // The flood starts with the isolate, so the bucket's refill counts from its first request.
          const flood = [0, ...offsets].toSorted((a, b) => a - b).map(send);
          expect(flood.filter(Boolean)).toHaveLength(BURST);
          expect(flood.slice(0, BURST).every(Boolean)).toBe(true);
          // A second wave, `seconds` whole seconds (and a bit) after the flood began.
          const at = seconds * 1000 + extraMs;
          const wave = Array.from({ length: later }, () => send(at));
          expect(wave.filter(Boolean)).toHaveLength(Math.min(later, seconds, BURST));
        },
      ),
      { numRuns: 25 },
    );
  }, 30_000);
});
