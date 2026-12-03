#!/usr/bin/env node
/**
 * Crash-fuzz bench: kill the tab at any instant and lose nothing.
 *
 *   node apps/web/bench/crash-fuzz.mjs [--only <regex>] [--holdout <file> [--holdout-only]]
 *                                      [--jobs <n>] [--json out.json] [--list]
 *
 * Each scenario is a script of project-store calls (save, delete, clear all, open, go Home) in
 * one or two tabs of one origin, some with a small storage quota (CDP overrides it, so quota
 * errors are Chromium's own). The real store module runs in crash-harness.html, served by Vite.
 *
 * Kill points are fixed and enumerated, not random times. A dry run of the scenario counts every
 * IndexedDB boundary the killed tab crosses during the steps marked for killing: right after a
 * request is issued, when its result arrives, when a transaction commits or aborts, and when the
 * database opens. Then, for each kill point k, a fresh origin replays the scenario and the page
 * freezes at point k (a synchronous request the server never answers, so no transaction of that
 * tab can commit), an optional racing call starts in the other tab, and the bench crashes the
 * frozen tab's renderer (Page.crash). The crashed tab is reloaded, as after "Aw, Snap" > Reload
 * (sessionStorage survives), and the stored state is compared with the oracle.
 *
 * Oracle: a model of the store's documented behaviour, applied to the script in order. The step
 * that was running when the tab died is atomic: the stored state must equal the state before it
 * or after it (with the racing call applied on top). Steps that returned before the kill must
 * all be there. Near the quota the model branches, since Chromium's accounting decides whether a
 * save fits: a save either lands, after dropping any number of the oldest other projects, or
 * changes nothing. Dying while a landing save drops them may drop some early.
 *
 * Compared: the set of stored projects, each one's revision, time, file bytes and extra files, blobs nobody references, headers that don't decode, the shared pointer, and what
 * the app sees on reload (the project it reopens, the Home list, every project's contents).
 * Only "Clear all" and deleting a project remove it for good; a tab still editing a project
 * another tab evicted for space or pruned brings it back.
 *
 * Score: FAILING <n>, the failing cases of the main scenarios (lower is better): one per kill
 * point, plus each scenario's no-kill run (<id>@end), which must match the oracle too. A kill
 * point that never fires, a scenario with no kill points, a scenario left out (--only) or a run
 * that errors counts as failing; a case whose tab Chromium itself terminated runs once more
 * (RETRIED <n> counts them). The scenario list must be the frozen one, or the bench prints
 * the worst score and exits 2. With --holdout <file>, the scenarios in that file
 * (crash-holdout.json) run the same way, without per-case lines, and print HOLDOUT
 * <passed>/<total>; they are not in the score. --holdout-only runs just them and prints their
 * failures as FAILING <n>, for climb.py's --holdout.
 *
 * Chromium: CHROME_PATH, else Playwright's cached chrome-headless-shell or chromium. Each tab
 * gets its own renderer process (checked: crashing one tab must leave the other running).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");

/** The store keeps this many projects (MAX_RECENT_PROJECTS in @edit-here/core). */
const MAX_RECENT_PROJECTS = 12;
const MB = 1024 * 1024;
const KB = 1024;
const STEP_MS = 30_000;
const CASE_MS = 90_000;
const RACE_SETTLE_MS = 400;

// ---------------------------------------------------------------------------
// Scenarios (frozen: the bench refuses to score a different list)

/** A step: a tab and a store call. Times (t) are the saved updatedAt, so eviction order is fixed. */
const save = (tab, id, rev, t, size, extra = {}) => ({
  tab,
  op: "save",
  id,
  rev,
  t,
  size,
  ...extra,
});

export const SCENARIOS = [
  {
    id: "edit-burst",
    tabs: ["A"],
    kill: "A",
    steps: [
      save("A", "p1", 1, 1, 300 * KB),
      save("A", "p1", 2, 2, 300 * KB),
      save("A", "p1", 3, 3, 300 * KB, { extras: [["e1", "v1", 100 * KB]] }),
      save("A", "p1", 4, 4, 300 * KB, {
        extras: [
          ["e1", "v1", 100 * KB],
          ["e2", "v1", 50 * KB],
        ],
      }),
      save("A", "p1", 5, 5, 300 * KB, { extras: [["e2", "v1", 50 * KB]] }),
    ],
  },
  {
    id: "delete-and-clear",
    tabs: ["A"],
    kill: "A",
    steps: [
      save("A", "p1", 1, 1, 200 * KB),
      save("A", "p2", 1, 2, 200 * KB),
      { tab: "A", op: "delete", id: "p1" },
      save("A", "p2", 2, 3, 200 * KB),
      save("A", "p1", 9, 4, 200 * KB),
      { tab: "A", op: "clear" },
      save("A", "p2", 3, 5, 200 * KB),
      save("A", "p3", 1, 6, 200 * KB),
    ],
  },
  {
    id: "home-and-reopen",
    tabs: ["A"],
    kill: "A",
    steps: [
      save("A", "p1", 1, 1, 200 * KB),
      { tab: "A", op: "home" },
      { tab: "A", op: "open", id: "p1" },
      save("A", "p1", 2, 2, 200 * KB),
      save("A", "p2", 1, 3, 200 * KB),
      save("A", "p1", 3, 4, 200 * KB, { activate: false }),
      { tab: "A", op: "home" },
    ],
  },
  {
    id: "quota-evicts-oldest",
    tabs: ["A"],
    kill: "A",
    quota: 4.5 * MB,
    steps: [
      save("A", "p1", 1, 1, 1 * MB),
      save("A", "p2", 1, 2, 1 * MB),
      save("A", "p3", 1, 3, 1 * MB),
      { ...save("A", "p4", 1, 4, 2 * MB), kill: true },
      { ...save("A", "p4", 2, 5, 2 * MB), kill: true },
    ],
  },
  {
    id: "quota-too-big",
    tabs: ["A"],
    kill: "A",
    quota: 4.5 * MB,
    steps: [
      save("A", "p1", 1, 1, 1 * MB),
      save("A", "p2", 1, 2, 1 * MB),
      save("A", "p3", 1, 3, 1 * MB),
      { ...save("A", "p4", 1, 4, 6 * MB), kill: true },
      { ...save("A", "p3", 2, 5, 1 * MB), kill: true },
    ],
  },
  {
    id: "quota-extra-file",
    tabs: ["A"],
    kill: "A",
    quota: 3.5 * MB,
    steps: [
      save("A", "p1", 1, 1, 1 * MB),
      save("A", "p2", 1, 2, 1 * MB),
      {
        ...save("A", "p2", 2, 3, 1 * MB, { extras: [["e1", "v1", Math.round(1.2 * MB)]] }),
        kill: true,
      },
      {
        ...save("A", "p2", 3, 4, 1 * MB, {
          extras: [
            ["e1", "v1", Math.round(1.2 * MB)],
            ["e2", "v1", 1 * MB],
          ],
        }),
        kill: true,
      },
    ],
  },
  {
    id: "prune-thirteenth",
    tabs: ["A"],
    kill: "A",
    steps: [
      ...Array.from({ length: MAX_RECENT_PROJECTS }, (_, i) =>
        save("A", "p" + (i + 1), 1, i + 1, 8 * KB),
      ),
      { ...save("A", "p13", 1, 13, 8 * KB), kill: true },
      { ...save("A", "p2", 2, 14, 8 * KB), kill: true },
    ],
  },
  {
    id: "handoff-stale-tab",
    tabs: ["A", "B"],
    kill: "A",
    steps: [
      save("A", "p1", 1, 1, 300 * KB, { extras: [["e1", "v1", 100 * KB]] }),
      { tab: "B", op: "open", id: "p1" },
      save("B", "p1", 2, 2, 300 * KB, {
        extras: [
          ["e1", "v1", 100 * KB],
          ["e2", "v1", 100 * KB],
        ],
      }),
      { ...save("A", "p1", 3, 3, 300 * KB, { extras: [["e1", "v1", 100 * KB]] }), kill: true },
      { ...save("A", "p1", 4, 4, 300 * KB), kill: true },
    ],
  },
  {
    id: "handoff-kill-new-owner",
    tabs: ["A", "B"],
    kill: "B",
    steps: [
      save("A", "p1", 1, 1, 300 * KB),
      { tab: "B", op: "open", id: "p1", kill: true },
      { ...save("B", "p1", 2, 2, 300 * KB, { extras: [["e1", "v1", 100 * KB]] }), kill: true },
    ],
    race: save("A", "p1", 3, 3, 300 * KB),
  },
  {
    id: "delete-races-edit",
    tabs: ["A", "B"],
    kill: "A",
    steps: [
      save("A", "p1", 1, 1, 200 * KB),
      save("A", "p2", 1, 2, 200 * KB),
      { tab: "B", op: "open", id: "p1" },
      { tab: "A", op: "delete", id: "p1", kill: true },
    ],
    race: save("B", "p1", 2, 3, 200 * KB),
  },
  {
    id: "clear-races-edit",
    tabs: ["A", "B"],
    kill: "A",
    steps: [
      save("A", "p1", 1, 1, 200 * KB),
      save("A", "p2", 1, 2, 200 * KB),
      { tab: "B", op: "open", id: "p2" },
      { tab: "A", op: "clear", kill: true },
    ],
    race: save("B", "p2", 2, 3, 200 * KB),
  },
  {
    id: "eviction-races-edit",
    tabs: ["A", "B"],
    kill: "A",
    quota: 4.5 * MB,
    steps: [
      save("B", "q1", 1, 1, 1 * MB),
      save("B", "q2", 1, 2, 1 * MB),
      save("B", "q3", 1, 3, 1 * MB),
      { ...save("A", "p4", 1, 4, 2 * MB), kill: true },
    ],
    race: save("B", "q1", 2, 5, 1 * MB, { activate: false }),
  },
];

const EXPECTED_SCENARIOS = [
  "edit-burst",
  "delete-and-clear",
  "home-and-reopen",
  "quota-evicts-oldest",
  "quota-too-big",
  "quota-extra-file",
  "prune-thirteenth",
  "handoff-stale-tab",
  "handoff-kill-new-owner",
  "delete-races-edit",
  "clear-races-edit",
  "eviction-races-edit",
];

// ---------------------------------------------------------------------------
// Oracle

/**
 * Stored state: projects by id ({ rev, t, size, extras: { [extraId]: { version, size } } }), the
 * shared pointer, the clear epoch, delete markers, and whether a save has met the quota yet. Per
 * tab: the projects it saw stored (with the epoch and marker then) and its own pointer (undefined
 * until it chooses, null for Home).
 */
const emptyState = () => ({
  projects: {},
  active: undefined,
  epoch: 0,
  markers: {},
  strained: false,
});
const newTab = () => ({ seen: {}, pointer: undefined });
const clone = (value) => structuredClone(value);

const storedBytes = (state) =>
  Object.values(state.projects).reduce(
    (sum, p) => sum + p.size + Object.values(p.extras).reduce((s, e) => s + e.size, 0),
    0,
  );

/** Ids newest first (every scenario time is distinct). */
const byAge = (state) =>
  Object.entries(state.projects)
    .toSorted((a, b) => b[1].t - a[1].t)
    .map(([id]) => id);

/** A save that leaves this share of the quota free, before any save met the quota, must fit. */
const SURE_FIT = 0.75;

const drop = (state, ids) => {
  for (const id of ids) {
    delete state.projects[id];
    if (state.active === id) state.active = undefined;
  }
};

/**
 * Applies one step to one stored state; returns every { state, tab, result, evicted, unpruned }
 * the store may reach (unpruned: the landed save before pruning, if it prunes). Never mutates its
 * inputs.
 */
export function applyStep(stateIn, tabIn, step, quota) {
  const state = clone(stateIn);
  const tab = clone(tabIn);
  switch (step.op) {
    case "save": {
      if (step.activate !== false) tab.pointer = step.id;
      const seen = tab.seen[step.id];
      const stored = state.projects[step.id];
      if (
        seen !== undefined &&
        (state.epoch !== seen.epoch ||
          (stored === undefined && (state.markers[step.id] ?? 0) !== seen.marker))
      ) {
        return [{ state, tab, result: false, evicted: [] }];
      }
      const extras = Object.fromEntries(
        (step.extras ?? []).map(([id, version, size]) => [id, { version, size }]),
      );
      // Bytes this save puts: the file when the project isn't stored, and each extra file whose
      // stored version differs.
      let incoming = stored === undefined ? step.size : 0;
      for (const [id, extra] of Object.entries(extras))
        if (stored?.extras[id]?.version !== extra.version) incoming += extra.size;
      const land = (base, evicted) => {
        const next = clone(base);
        drop(next, evicted);
        next.projects[step.id] = { rev: step.rev, t: step.t, size: step.size, extras };
        if (step.activate !== false) next.active = step.id;
        const pruned = byAge(next)
          .filter((id) => id !== step.id)
          .slice(MAX_RECENT_PROJECTS - 1);
        const unpruned = pruned.length === 0 ? null : clone(next);
        drop(next, pruned);
        const nextTab = clone(tab);
        nextTab.seen[step.id] = { epoch: next.epoch, marker: next.markers[step.id] ?? 0 };
        return { state: next, tab: nextTab, result: true, evicted, unpruned };
      };
      if (
        quota === undefined ||
        (!state.strained && storedBytes(state) + incoming <= quota * SURE_FIT)
      )
        return [land(state, [])];
      // More than the whole quota never fits, whatever the store drops.
      if (incoming > quota)
        return [{ state: { ...state, strained: true }, tab, result: false, evicted: [] }];
      // Near the quota, Chromium's own accounting decides (it also counts the bytes of writes
      // that aborted, until it cleans them up). The store may land the save after dropping any
      // number of the oldest other projects, or not save and change nothing. It never drops a
      // project without the save landing.
      const strained = { ...state, strained: true };
      const oldestFirst = byAge(state)
        .filter((id) => id !== step.id)
        .toReversed();
      return [
        { state: strained, tab, result: false, evicted: [] },
        ...Array.from({ length: oldestFirst.length + 1 }, (_, j) =>
          land(strained, oldestFirst.slice(0, j)),
        ),
      ];
    }
    case "delete": {
      drop(state, [step.id]);
      state.markers[step.id] = (state.markers[step.id] ?? 0) + 1;
      return [{ state, tab, result: true, evicted: [] }];
    }
    case "clear": {
      tab.pointer = null;
      state.projects = {};
      state.active = undefined;
      state.markers = {};
      state.epoch += 1;
      return [{ state, tab, result: true, evicted: [] }];
    }
    case "open": {
      if (state.projects[step.id] === undefined)
        return [{ state, tab, result: false, evicted: [] }];
      tab.seen[step.id] = { epoch: state.epoch, marker: state.markers[step.id] ?? 0 };
      tab.pointer = step.id;
      state.active = step.id;
      return [{ state, tab, result: true, evicted: [] }];
    }
    case "home": {
      tab.pointer = null;
      state.active = undefined;
      return [{ state, tab, result: true, evicted: [] }];
    }
    default:
      throw new Error("Unknown op " + step.op);
  }
}

const dedupe = (items, key) => [...new Map(items.map((item) => [key(item), item])).values()];

/**
 * The stored states (with the killed tab's pointer) the bench may find after killing during step
 * \`index\` (or after every step for null), with the race applied on top.
 */
function allowedOutcomes(scenario, index) {
  let worlds = [
    {
      state: emptyState(),
      tabs: Object.fromEntries(scenario.tabs.map((name) => [name, newTab()])),
    },
  ];
  const steps = index === null ? scenario.steps : scenario.steps.slice(0, index);
  for (const step of steps) {
    worlds = dedupe(
      worlds.flatMap((world) =>
        applyStep(world.state, world.tabs[step.tab], step, scenario.quota).map((next) => ({
          state: next.state,
          tabs: { ...world.tabs, [step.tab]: next.tab },
        })),
      ),
      stable,
    );
  }
  const killed = scenario.kill;
  const outcomes = [];
  for (const world of worlds) {
    const before = world.tabs[killed].pointer;
    if (index === null) {
      outcomes.push({ state: world.state, tabs: world.tabs, pointer: before, label: "end" });
      continue;
    }
    // Kill points are only in steps of the killed tab.
    const step = scenario.steps[index];
    for (const after of applyStep(world.state, world.tabs[step.tab], step, scenario.quota)) {
      const tabs = world.tabs;
      const set = after.tab.pointer;
      outcomes.push({ state: world.state, tabs, pointer: before, label: "before step " + index });
      outcomes.push({
        state: world.state,
        tabs,
        pointer: set,
        label: "before step " + index + " (tab pointer set)",
      });
      outcomes.push({ state: after.state, tabs, pointer: set, label: "after step " + index });
      // Pruning past the recents cap runs after the save commits; dying in between keeps the
      // projects it would prune, which loses nothing.
      if (after.unpruned)
        outcomes.push({
          state: after.unpruned,
          tabs,
          pointer: set,
          label: "step " + index + " before prune",
        });
      // A save that fits only by dropping the oldest projects frees their space first, in
      // separate commits (Chromium counts a transaction's puts against the quota before its
      // deletes). Dying in between may drop some of them early: they were gone once it landed.
      if (!after.result) continue;
      for (let j = 1; j <= after.evicted.length; j++) {
        const partial = clone(world.state);
        drop(partial, after.evicted.slice(0, j));
        for (const pointer of [before, set])
          outcomes.push({
            state: partial,
            tabs,
            pointer,
            label: "step " + index + " evicted " + j,
          });
      }
    }
  }
  if (scenario.race === undefined || index === null) return outcomes;
  const race = scenario.race;
  return outcomes.flatMap((outcome) =>
    applyStep(outcome.state, outcome.tabs[race.tab], race, scenario.quota).map((next) => ({
      state: next.state,
      pointer: outcome.pointer,
      label: outcome.label + " + race",
    })),
  );
}

/** What the bench should read back for one outcome. */
function expectedView(outcome) {
  const { state, pointer } = outcome;
  const projects = {};
  for (const [id, p] of Object.entries(state.projects)) {
    projects[id] = {
      rev: p.rev,
      t: p.t,
      file: id + ":" + p.size,
      extras: Object.fromEntries(
        Object.entries(p.extras)
          .map(([eid, e]) => [eid, id + "/" + eid + "@" + e.version + ":" + e.size])
          .toSorted(),
      ),
    };
  }
  const reopenId = pointer !== undefined ? pointer : (state.active ?? null);
  const reopened =
    reopenId !== null && state.projects[reopenId] !== undefined
      ? { kind: "restored", id: reopenId, rev: state.projects[reopenId].rev }
      : { kind: "none" };
  const recents = Object.entries(state.projects)
    .toSorted((a, b) => b[1].t - a[1].t)
    .slice(0, MAX_RECENT_PROJECTS)
    .map(([id]) => id);
  return {
    projects,
    active: state.active ?? null,
    orphans: [],
    damaged: [],
    reopened,
    recents,
    loaded: Object.fromEntries(
      recents.map((id) => [
        id,
        {
          rev: state.projects[id].rev,
          file: id,
          extras: Object.entries(state.projects[id].extras)
            .map(([eid, e]) => id + "/" + eid + "@" + e.version)
            .toSorted(),
        },
      ]),
    ),
  };
}

/** The same view, from what the page read back. */
function actualView(dump, seenByApp) {
  const projects = {};
  const damaged = [];
  const referenced = new Set();
  if (dump.exists) {
    for (const [key, header] of Object.entries(dump.projects)) {
      if (!header.ok || header.id !== key) {
        damaged.push(key + ": header does not decode");
        continue;
      }
      const fileKey = key + ":file";
      referenced.add(fileKey);
      const file = dump.blobs[fileKey];
      if (file === undefined || file.kind !== "file") damaged.push(key + ": file missing");
      const extras = {};
      for (const eid of header.extraFileIds) {
        const extraKey = key + ":extra:" + eid;
        referenced.add(extraKey);
        const extra = dump.blobs[extraKey];
        if (extra === undefined || extra.kind !== "extra" || extra.id !== eid) {
          damaged.push(key + ": extra " + eid + " missing");
          continue;
        }
        if (typeof header.extraTokens[eid] !== "string")
          damaged.push(key + ": extra " + eid + " has no token");
        extras[eid] = extra.tag + ":" + extra.size;
      }
      projects[key] = {
        rev: header.state?.rev,
        t: header.updatedAt,
        file: file === undefined ? null : file.tag + ":" + file.size,
        extras: Object.fromEntries(Object.entries(extras).toSorted()),
      };
    }
  }
  const orphans = dump.exists
    ? Object.keys(dump.blobs)
        .filter((key) => !referenced.has(key))
        .toSorted()
    : [];
  const reopened =
    seenByApp.active.kind === "restored"
      ? { kind: "restored", id: seenByApp.active.id, rev: seenByApp.active.state?.rev }
      : seenByApp.active.kind === "unreadable"
        ? { kind: "unreadable", reason: seenByApp.active.reason }
        : { kind: "none" };
  return {
    projects,
    active: dump.exists ? (dump.pointers.active ?? null) : null,
    orphans,
    damaged,
    reopened,
    recents: seenByApp.recents,
    loaded: Object.fromEntries(
      Object.entries(seenByApp.loaded).map(([id, record]) => [
        id,
        record === null
          ? null
          : { rev: record.state?.rev, file: record.file, extras: record.extras.toSorted() },
      ]),
    ),
  };
}

const stable = (value) =>
  JSON.stringify(value, (_, v) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );

function differences(want, got) {
  const out = [];
  for (const key of Object.keys(want)) {
    if (stable(want[key]) !== stable(got[key]))
      out.push(key + ": want " + stable(want[key]) + ", got " + stable(got[key]));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Browser

function arg(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? null : (process.argv[index + 1] ?? null);
}

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = path.join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(cache)) return null;
  const dirs = readdirSync(cache).toSorted().toReversed();
  const candidates = [
    ...dirs
      .filter((d) => d.startsWith("chromium_headless_shell-"))
      .map((d) => path.join(cache, d, "chrome-headless-shell-linux64", "chrome-headless-shell")),
    ...dirs
      .filter((d) => d.startsWith("chromium-"))
      .map((d) => path.join(cache, d, "chrome-linux64", "chrome")),
  ];
  return candidates.find((c) => existsSync(c)) ?? null;
}

function cdp(url) {
  const socket = new WebSocket(url);
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id === undefined) {
      for (const fn of listeners) fn(message.method, message.params, message.sessionId);
      return;
    }
    const waiter = pending.get(message.id);
    if (waiter === undefined) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(waiter.method + ": " + message.error.message));
    else waiter.resolve(message.result);
  });
  const opened = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("CDP connection failed")), {
      once: true,
    });
  });
  return {
    opened,
    send(method, params = {}, sessionId) {
      const id = nextId++;
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject, method }));
    },
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close: () => socket.close(),
  };
}

const CHROMIUM_KILLED = "(crashed by Chromium: ";

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(what + " timed out after " + ms / 1000 + " s")),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Kill requests from frozen pages, by case id. */
const killWaiters = new Map();

function onKill(caseKey) {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  killWaiters.set(caseKey, { resolve, response: null });
  return promise;
}

async function startServer() {
  const { createServer } = await import("vite");
  const vite = await createServer({
    root: webRoot,
    configFile: path.join(webRoot, "vite.config.ts"),
    logLevel: "error",
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
  });
  const held = new Set();
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/__kill") {
      const waiter = killWaiters.get(url.searchParams.get("case") ?? "");
      held.add(res);
      let label = "";
      req.on("data", (chunk) => (label += chunk));
      req.on("end", () => {
        if (waiter === undefined) return;
        waiter.response = res;
        waiter.resolve({
          tab: url.searchParams.get("tab"),
          n: Number(url.searchParams.get("n")),
          label,
        });
      });
      return;
    }
    if (url.pathname === "/bench/crash-harness.html") {
      const html = readFileSync(path.join(here, "crash-harness.html"), "utf8");
      vite
        .transformIndexHtml(url.pathname, html)
        .then((out) => res.writeHead(200, { "content-type": "text/html" }).end(out))
        .catch((cause) => res.writeHead(500).end(String(cause)));
      return;
    }
    vite.middlewares(req, res, () => res.writeHead(404).end());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: server.address().port,
    close: async () => {
      for (const res of held) res.destroy();
      server.close();
      await vite.close();
    },
  };
}

class Tab {
  constructor(browser, name) {
    this.browser = browser;
    this.name = name;
    this.crashed = false;
    this.killing = false;
  }

  async open(url) {
    const { targetId } = await this.browser.send("Target.createTarget", { url: "about:blank" });
    this.targetId = targetId;
    const { sessionId } = await this.browser.send("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    this.sessionId = sessionId;
    this.off = this.browser.on((method, _params, session) => {
      if (session === this.sessionId && method === "Inspector.targetCrashed") this.crashed = true;
    });
    await this.browser.send("Inspector.enable", {}, sessionId);
    await this.browser.send("Page.enable", {}, sessionId);
    await this.browser.send("Page.navigate", { url }, sessionId);
    await this.ready();
  }

  async ready() {
    await withTimeout(
      (async () => {
        for (;;) {
          try {
            if ((await this.evaluate("typeof window.crashBench")) === "object") return;
          } catch {
            // Still loading.
          }
          await sleep(50);
        }
      })(),
      30_000,
      "Harness load in tab " + this.name,
    );
  }

  async evaluate(expression) {
    const result = await this.browser.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      this.sessionId,
    );
    if (result.exceptionDetails)
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
      );
    return result.result.value;
  }

  async crash() {
    this.killing = true;
    this.browser.send("Page.crash", {}, this.sessionId).catch(() => undefined);
    await withTimeout(
      (async () => {
        while (!this.crashed) await sleep(20);
      })(),
      10_000,
      "Crash of tab " + this.name,
    );
  }

  async reload() {
    this.crashed = false;
    this.killing = false;
    await this.browser.send("Page.reload", {}, this.sessionId);
    await this.ready();
  }

  async close() {
    this.off?.();
    if (this.targetId !== undefined)
      await this.browser
        .send("Target.closeTarget", { targetId: this.targetId })
        .catch(() => undefined);
  }
}

let originCounter = 0;

/**
 * Runs \`scenario\` once. killAt: null for no kill (the dry run and the control), else the 1-based
 * kill point. Returns the kill points counted (dry run) or the verdict.
 */
async function runScenario(env, scenario, killAt) {
  const caseKey = scenario.id + "#" + (killAt ?? "none") + "#" + originCounter;
  const origin = "http://c" + originCounter++ + ".localhost:" + env.port;
  const tabs = {};
  const killed = onKill(caseKey);
  let phase = "opening tabs";
  let stuck = null;
  try {
    for (const name of scenario.tabs) {
      tabs[name] = new Tab(env.browser, name);
      await tabs[name].open(
        origin + "/bench/crash-harness.html?tab=" + name + "&case=" + encodeURIComponent(caseKey),
      );
    }
    // Chromium only takes a quota override for an origin a page has opened.
    if (scenario.quota !== undefined)
      await env.browser.send(
        "Storage.overrideQuotaForOrigin",
        { origin, quotaSize: scenario.quota },
        tabs[scenario.tabs[0]].sessionId,
      );
    const victim = tabs[scenario.kill];
    const counts = [];
    let kill = null;
    for (let index = 0; index < scenario.steps.length; index++) {
      const step = scenario.steps[index];
      const tab = tabs[step.tab];
      phase = "step " + index;
      stuck = tab;
      const armedStep = step.tab === scenario.kill && killable(scenario, step);
      if (armedStep) await tab.evaluate("window.crashBench.arm(" + (killAt ?? 0) + ")");
      const { tab: _t, kill: _k, ...call } = step;
      const running = tab.evaluate("window.crashBench.run(" + JSON.stringify(call) + ")");
      const outcome = await withTimeout(
        Promise.race([running.then((value) => ({ done: value })), killed.then((hit) => ({ hit }))]),
        STEP_MS,
        "Step " + index + " of " + scenario.id,
      );
      if ("hit" in outcome) {
        running.catch(() => undefined);
        kill = { index, ...outcome.hit };
        break;
      }
      if (armedStep) counts.push((await tab.evaluate("window.crashBench.disarm()")).count);
    }
    if (killAt === null && kill === null) {
      // Dry run or control: kill points per armed step, then the end state.
      const verdict = await verify(env, scenario, tabs, null, victim);
      return { counts, verdict };
    }
    if (kill === null)
      return { verdict: { pass: false, detail: "kill point " + killAt + " never fired" } };
    let race = null;
    phase = "race";
    if (scenario.race !== undefined) {
      const { tab: raceTab, ...call } = scenario.race;
      race = tabs[raceTab].evaluate("window.crashBench.run(" + JSON.stringify(call) + ")");
      race.catch(() => undefined);
      await Promise.race([race, sleep(RACE_SETTLE_MS)]).catch(() => undefined);
    }
    await victim.crash();
    killWaiters.get(caseKey)?.response?.destroy();
    for (const tab of Object.values(tabs))
      if (tab !== victim && tab.crashed)
        throw new Error("Crashing tab " + victim.name + " also crashed tab " + tab.name);
    if (race !== null) await withTimeout(race, STEP_MS, "Race in " + scenario.race.tab);
    phase = "reload";
    await victim.reload();
    phase = "verify";
    const verdict = await verify(env, scenario, tabs, kill.index, victim);
    return { verdict: { ...verdict, point: kill.label } };
  } catch (cause) {
    // A step that hangs: what its tab last did in IndexedDB.
    const last =
      stuck === null || phase === "verify"
        ? null
        : await withTimeout(stuck.evaluate("window.crashBench.recent()"), 3000, "recent").catch(
            () => null,
          );
    const dead = Object.values(tabs)
      .filter((tab) => tab.crashed && !tab.killing)
      .map((tab) => tab.name);
    const why =
      phase +
      ": " +
      String(cause?.message ?? cause) +
      (dead.length === 0 ? "" : " " + CHROMIUM_KILLED + dead.join(",") + ")");
    throw new Error(why + (last === null ? "" : " " + JSON.stringify(last)), {
      cause,
    });
  } finally {
    killWaiters.delete(caseKey);
    for (const tab of Object.values(tabs)) await tab.close();
    await env.browser
      .send("Storage.clearDataForOrigin", { origin, storageTypes: "all" })
      .catch(() => undefined);
  }
}

const killable = (scenario, step) =>
  scenario.steps.some((s) => s.kill) ? step.kill === true : true;

async function verify(env, scenario, tabs, index, victim) {
  const dump = await victim.evaluate("window.crashBench.dump()");
  const seenByApp = await victim.evaluate("window.crashBench.inspect()");
  const got = actualView(dump, seenByApp);
  let best = null;
  for (const outcome of allowedOutcomes(scenario, index)) {
    const diff = differences(expectedView(outcome), got);
    if (diff.length === 0) return { pass: true, detail: outcome.label };
    if (best === null || diff.length < best.diff.length) best = { label: outcome.label, diff };
  }
  return { pass: false, detail: "closest " + best.label + ": " + best.diff.join("; ") };
}

// ---------------------------------------------------------------------------
// Main

async function main() {
  const only = arg("--only") === null ? null : new RegExp(arg("--only"));
  const jobs = Number(arg("--jobs") ?? 6);
  const holdoutFile = arg("--holdout");
  const jsonOut = arg("--json");

  const ids = SCENARIOS.map((s) => s.id);
  if (stable(ids) !== stable(EXPECTED_SCENARIOS) || new Set(ids).size !== ids.length) {
    process.stdout.write("FAILING 9999" + "\n");
    console.error("Scenario list is not the frozen one");
    process.exit(2);
  }
  const holdout =
    holdoutFile === null ? [] : JSON.parse(readFileSync(holdoutFile, "utf8")).scenarios;
  if (process.argv.includes("--list")) {
    for (const s of SCENARIOS) process.stdout.write(s.id + "\n");
    return;
  }

  const chromePath = findChrome();
  if (chromePath === null) throw new Error("No Chromium: set CHROME_PATH or install Playwright's");
  const scratch = mkdtempSync(path.join(tmpdir(), "crash-fuzz-"));
  const cleanup = [() => rmSync(scratch, { recursive: true, force: true })];
  process.on("exit", () => cleanup.toReversed().forEach((fn) => fn()));
  const server = await startServer();
  cleanup.push(() => void server.close());
  const chrome = spawn(
    chromePath,
    [
      "--headless",
      "--no-sandbox",
      "--no-first-run",
      "--site-per-process",
      "--disable-features=ProcessPerSiteUpToMainFrameThreshold,SpareRendererForSitePerProcess",
      "--remote-debugging-port=0",
      "--user-data-dir=" + path.join(scratch, "profile"),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  cleanup.push(() => chrome.kill("SIGKILL"));
  const wsUrl = await withTimeout(
    new Promise((resolve, reject) => {
      let log = "";
      chrome.stderr.on("data", (chunk) => {
        log += chunk;
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(log);
        if (match) resolve(match[1]);
      });
      chrome.on("exit", (code) => reject(new Error("Chromium exited with " + code + ":\n" + log)));
    }),
    30_000,
    "Chromium start",
  );
  const browser = cdp(wsUrl);
  await browser.opened;
  cleanup.push(() => browser.close());
  const env = { browser, port: server.port };

  const pool = async (items, fn) => {
    const out = Array.from({ length: items.length });
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.max(1, jobs) }, async () => {
        while (next < items.length) {
          const i = next++;
          out[i] = await fn(items[i]);
        }
      }),
    );
    return out;
  };

  let retried = 0;
  // Chromium sometimes terminates a tab the bench never killed ("Bad blob references in
  // BlobRegistry::Register", about 1 case in 200); that case runs once more. A second such
  // crash fails it.
  const retryOnce = async (run) => {
    try {
      return await run();
    } catch (cause) {
      if (!String(cause?.message ?? cause).includes(CHROMIUM_KILLED)) throw cause;
      retried += 1;
      return await run();
    }
  };

  const runSet = async (scenarios, label) => {
    // Dry runs: the controls, and how many kill points each scenario has.
    const dry = await pool(scenarios, async (scenario) => {
      try {
        const { counts, verdict } = await retryOnce(() =>
          withTimeout(runScenario(env, scenario, null), CASE_MS, scenario.id),
        );
        return { scenario, counts, control: verdict };
      } catch (cause) {
        return {
          scenario,
          counts: [],
          control: { pass: false, detail: String(cause?.message ?? cause) },
        };
      }
    });
    const cases = [];
    for (const { scenario, counts, control } of dry) {
      // The page counts kill points across the scenario, so the last armed step has the total.
      const total = counts.at(-1) ?? 0;
      if (label !== "holdout")
        console.warn(
          (control.pass ? "ctrl  " : "CTRL! ") +
            label +
            " " +
            scenario.id +
            "  [" +
            total +
            " kill points; " +
            control.detail +
            "]",
        );
      cases.push({ scenario, killAt: null, control });
      if (total === 0) cases.push({ scenario, killAt: null, missing: true });
      for (let k = 1; k <= total; k++) cases.push({ scenario, killAt: k });
    }
    const rows = await pool(cases, async ({ scenario, killAt, missing, control }) => {
      if (control !== undefined) return { id: scenario.id + "@end", ...control };
      const id = scenario.id + "@" + (killAt ?? "none");
      if (missing) return { id, pass: false, detail: "no kill points" };
      let verdict;
      try {
        verdict = (
          await retryOnce(() => withTimeout(runScenario(env, scenario, killAt), CASE_MS, id))
        ).verdict;
      } catch (cause) {
        verdict = {
          pass: false,
          detail: "error: " + String(cause?.message ?? cause).split("\n")[0],
        };
      }
      const detail =
        verdict.detail.length > 400 ? verdict.detail.slice(0, 400) + "…" : verdict.detail;
      if (label !== "holdout")
        console.warn(
          (verdict.pass ? "pass  " : "FAIL  ") +
            id +
            "  {" +
            (verdict.point ?? "") +
            "}  [" +
            detail +
            "]",
        );
      return { id, ...verdict };
    });
    return { dry, rows };
  };

  if (process.argv.includes("--holdout-only")) {
    // The holdout's own score, with no per-case lines: the climber never sees its cases.
    const holdoutResult = await runSet(holdout, "holdout");
    const passed = holdoutResult.rows.filter((r) => r.pass).length;
    process.stdout.write("HOLDOUT " + passed + "/" + holdoutResult.rows.length + "\n");
    process.stdout.write(
      "FAILING " + (holdoutResult.rows.length - passed + (holdout.length === 0 ? 9999 : 0)) + "\n",
    );
    return;
  }
  const mainSet = SCENARIOS.filter((s) => only === null || only.test(s.id));
  const result = await runSet(mainSet, "main");
  const skipped = SCENARIOS.length - mainSet.length;
  const failing = result.rows.filter((r) => !r.pass).length + skipped;
  let holdoutResult = null;
  if (holdout.length > 0) holdoutResult = await runSet(holdout, "holdout");

  if (jsonOut !== null)
    writeFileSync(
      jsonOut,
      JSON.stringify(
        {
          failing,
          rows: result.rows,
          holdout: holdoutResult?.rows ?? null,
          controls: result.dry.map((d) => ({ id: d.scenario.id, ...d.control })),
        },
        null,
        2,
      ),
    );
  process.stdout.write("CASES " + result.rows.length + "\n");
  process.stdout.write("RETRIED " + retried + "\n");
  if (holdoutResult !== null) {
    const passed = holdoutResult.rows.filter((r) => r.pass).length;
    process.stdout.write("HOLDOUT " + passed + "/" + holdoutResult.rows.length + "\n");
  }
  process.stdout.write("FAILING " + failing + "\n");
}

await main()
  .then(() => process.exit(0))
  .catch((cause) => {
    console.error(cause);
    process.stdout.write("FAILING 9999" + "\n");
    process.exit(2);
  });
