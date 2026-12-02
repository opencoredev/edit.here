import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReportLimiter } from "../../../../middleware";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const request = () =>
  new Request("https://edit.here/", { headers: { "user-agent": "GPTBot/1.2" } });

describe("report limiter (fix 6ea2a95)", () => {
  it("never allows more than the burst plus what the clock's furthest advance refilled", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 0, max: 20_000 }),
        fc.array(fc.integer({ min: 0, max: 20_000 }), { minLength: 1, maxLength: 40 }),
        (burst, refill, first, readings) => {
          let time = first;
          const allow = createReportLimiter(burst, refill, () => time);
          let allowed = 0;
          let furthest = first;
          for (const reading of readings) {
            time = reading;
            furthest = Math.max(furthest, reading);
            if (allow()) allowed++;
          }
          expect(allowed).toBeLessThanOrEqual(
            burst + Math.floor(((furthest - first) * refill) / 1000),
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  it("refills a whole token once a second has passed, however the second is split", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 400 }), { minLength: 2, maxLength: 12 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        (weights, start) => {
          const total = weights.reduce((sum, w) => sum + w, 0);
          const steps = weights.map((w) => Math.floor((w * 1000) / total));
          steps[steps.length - 1]! += 1000 - steps.reduce((sum, s) => sum + s, 0);
          let time = start;
          const allow = createReportLimiter(1, 1, () => time);
          expect(allow()).toBe(true);
          const results = steps.map((step) => {
            time += step;
            return allow();
          });
          expect(results.at(-1)).toBe(true);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("spends no token on a request it cannot report", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 61, max: 200 }),
        fc.boolean(),
        async (silent, withEmptyContext) => {
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(Date.UTC(2026, 10, 1));
          vi.stubEnv("VITE_DATABUDDY_CLIENT_ID", "site-1");
          vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("ok")),
          );
          vi.resetModules();
          const { default: middleware } = await import("../../../../middleware");
          for (let i = 0; i < silent; i++) middleware(request(), withEmptyContext ? {} : undefined);
          let reports = 0;
          middleware(request(), { waitUntil: () => void reports++ });
          expect(reports).toBe(1);
        },
      ),
      { numRuns: 10 },
    );
  });
});
