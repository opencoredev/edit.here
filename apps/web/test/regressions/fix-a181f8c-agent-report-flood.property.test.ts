import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("agent report flood (fix a181f8c)", () => {
  it("caps how many reports one isolate sends during a one-second flood", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 999 }), { minLength: 200, maxLength: 600 }),
        fc.constantFrom("GPTBot/1.2", "ClaudeBot/1.0", "PerplexityBot/1.0"),
        async (offsets, userAgent) => {
          vi.useFakeTimers({ toFake: ["Date"] });
          const start = Date.UTC(2026, 10, 1);
          vi.setSystemTime(start);
          vi.stubEnv("VITE_DATABUDDY_CLIENT_ID", "site-1");
          vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("ok")),
          );
          vi.resetModules();
          const { default: middleware } = await import("../../../../middleware");
          let reports = 0;
          for (const offset of offsets.toSorted((a, b) => a - b)) {
            vi.setSystemTime(start + offset);
            middleware(
              new Request("https://edit.here/", { headers: { "user-agent": userAgent } }),
              {
                waitUntil: () => void reports++,
              },
            );
          }
          expect(reports).toBeGreaterThan(0);
          expect(reports).toBeLessThanOrEqual(100);
        },
      ),
      { numRuns: 12 },
    );
  });
});
