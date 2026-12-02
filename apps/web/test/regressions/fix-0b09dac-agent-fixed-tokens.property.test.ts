import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import middleware from "../../../../middleware";

const PRODUCTION = "https://edit.here";
// After the middleware's rate limiter was created (on import, from the real clock), so each
// request an hour later finds the limiter refilled.
let clock = Date.now();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("VITE_DATABUDDY_CLIENT_ID", "site-1");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** The user agent field of one report Databuddy received. */
function reportedUserAgent(body: unknown): string {
  const parsed: unknown = JSON.parse(String(body));
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("userAgent" in parsed) ||
    typeof parsed.userAgent !== "string"
  ) {
    throw new Error(`a report without a user agent: ${String(body)}`);
  }
  return parsed.userAgent;
}

/**
 * Runs one request through the middleware an hour after the last (so no rate limit applies), and
 * returns the user agent of every report that left for Databuddy.
 */
async function reportedAgents(userAgent: string): Promise<readonly string[]> {
  clock += 3_600_000;
  vi.setSystemTime(clock);
  const sent: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: unknown, init?: { readonly body?: unknown }) => {
      sent.push(reportedUserAgent(init?.body));
      return new Response("ok");
    }),
  );
  const waits: Promise<unknown>[] = [];
  middleware(new Request(PRODUCTION + "/llms.txt", { headers: { "user-agent": userAgent } }), {
    waitUntil: (promise) => void waits.push(promise),
  });
  await Promise.allSettled(waits);
  return sent;
}

const version = fc
  .tuple(fc.nat({ max: 999 }), fc.nat({ max: 999 }), fc.nat({ max: 9_999 }))
  .map(([a, b, c]) => [a, b, c].join("."));
const suffix = fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/);
/** The agent's name as the client spelled it: user agents are matched without regard to case. */
const spelled = (name: string): fc.Arbitrary<string> =>
  fc
    .array(fc.boolean(), { minLength: name.length, maxLength: name.length })
    .map((upper) =>
      [...name].map((c, i) => (upper[i] === true ? c.toUpperCase() : c.toLowerCase())).join(""),
    );

type KnownAgent = { readonly userAgent: string; readonly token: string };

/** Known agents, as their clients send them, and the one fixed token each is reported as. */
const knownAgents: fc.Arbitrary<KnownAgent> = fc.oneof(
  fc.tuple(spelled("GPTBot"), version).map(([name, v]) => ({
    userAgent:
      "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; " +
      name +
      "/" +
      v +
      "; +https://openai.com/gptbot)",
    token: "GPTBot",
  })),
  fc.tuple(spelled("ClaudeBot"), version).map(([name, v]) => ({
    userAgent: "Mozilla/5.0 (compatible; " + name + "/" + v + "; +claudebot@anthropic.com)",
    token: "ClaudeBot",
  })),
  version.map((v) => ({ userAgent: "claude-code/" + v, token: "Claude-User (claude-code/" })),
  version.map((v) => ({
    userAgent: "Claude-User (claude-code/" + v + "; +https://support.anthropic.com/)",
    token: "Claude-User (claude-code/",
  })),
  fc.tuple(suffix, version).map(([s, v]) => ({
    userAgent: "GitHubCopilot" + s + "/" + v,
    token: "GitHubCopilot",
  })),
  version.map((v) => ({ userAgent: "Cursor/" + v + " (darwin arm64)", token: "Cursor/1.0 (" })),
  fc.tuple(spelled("PerplexityBot"), version).map(([name, v]) => ({
    userAgent:
      "Mozilla/5.0 (compatible; " + name + "/" + v + "; +https://perplexity.ai/perplexitybot)",
    token: "PerplexityBot/",
  })),
  fc.tuple(spelled("OAI-SearchBot"), version).map(([name, v]) => ({
    userAgent: "Mozilla/5.0 (compatible; " + name + "/" + v + "; +https://openai.com/searchbot)",
    token: "OAI-SearchBot",
  })),
  version.map((v) => ({
    userAgent:
      "meta-externalagent/" +
      v +
      " (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
    token: "meta-externalagent/",
  })),
);

/** Agents Databuddy's SDK recognizes but edit.here has no fixed token for. */
const unknownAgents: fc.Arbitrary<string> = fc.oneof(
  version.map((v) => "Zed/" + v + " (macos; aarch64)"),
  version.map((v) => "Aider/" + v + " +https://aider.chat"),
  fc.integer({ min: 1, max: 99 }).map((major) => "Devin/" + major + ".0"),
  version.map((v) => "QwenCode/" + v + " (linux; x64)"),
  version.map((v) => "KiroServer/" + v),
  version.map((v) => "opencode/" + v),
);

describe("agents named by fixed tokens (fix 0b09dac)", () => {
  it("reports a known agent as exactly its fixed token, whatever version or spelling it sent", async () => {
    await fc.assert(
      fc.asyncProperty(knownAgents, async ({ userAgent, token }) => {
        expect(await reportedAgents(userAgent)).toEqual([token]);
      }),
      { numRuns: 80 },
    );
  });

  it("reports nothing for an agent that has no fixed token", async () => {
    await fc.assert(
      fc.asyncProperty(unknownAgents, async (userAgent) => {
        expect(await reportedAgents(userAgent)).toEqual([]);
      }),
      { numRuns: 40 },
    );
  });
});
