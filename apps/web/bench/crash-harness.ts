/**
 * Browser half of the crash-fuzz bench (`crash-fuzz.mjs` drives it over CDP). One page is one
 * tab of the app's project store. The bench runs scripted store calls here and, at a chosen kill
 * point, freezes the page in a synchronous request so nothing more runs in it while the bench
 * crashes its renderer.
 *
 * Kill points are counted while armed, in order: right after the store issues an IndexedDB
 * request (the transaction is still active), when a request's result arrives (before the store
 * sees it), when a transaction commits or aborts (before the store hears), and when the database
 * opens. A frozen page never returns to its event loop, so an active transaction can't commit.
 */
import {
  clearActivePointer,
  clearAllWorkspaces,
  decodeExtra,
  decodeHeader,
  deleteWorkspaceById,
  listRecentWorkspaces,
  loadWorkspaceById,
  openActiveWorkspace,
  saveWorkspace,
  setActivePointer,
} from "../src/lib/workspace-store";

const params = new URLSearchParams(location.search);
const TAB = params.get("tab") ?? "A";
const CASE = params.get("case") ?? "";

// ---------------------------------------------------------------------------
// Kill points

let armed = false;
let killAt = 0;
let count = 0;
const trace: string[] = [];

/** The last IndexedDB boundaries this page crossed, armed or not, for a step that hangs. */
const recent: string[] = [];

function point(label: string): void {
  recent.push(label);
  if (recent.length > 400) recent.shift();
  if (!armed) return;
  count += 1;
  trace.push(label);
  if (count !== killAt) return;
  const request = new XMLHttpRequest();
  request.open(
    "POST",
    "/__kill?case=" + encodeURIComponent(CASE) + "&tab=" + TAB + "&n=" + count,
    false,
  );
  try {
    request.send(label);
  } catch {
    // The renderer is crashed while this waits; reaching here means it wasn't.
  }
  for (;;) {
    // Never let the store go on after its kill point.
  }
}

function watchRequest(request: IDBRequest, label: string): IDBRequest {
  point("issue " + label);
  request.addEventListener("success", () => point("result " + label));
  request.addEventListener("error", () => point("error " + label));
  return request;
}

type RequestMethod =
  | "get"
  | "getAll"
  | "getAllKeys"
  | "getKey"
  | "put"
  | "add"
  | "delete"
  | "clear"
  | "count"
  | "openCursor";

const METHODS: readonly RequestMethod[] = [
  "get",
  "getAll",
  "getAllKeys",
  "getKey",
  "put",
  "add",
  "delete",
  "clear",
  "count",
  "openCursor",
];

const storeProto: Record<RequestMethod, (...args: unknown[]) => IDBRequest> =
  IDBObjectStore.prototype as unknown as Record<RequestMethod, (...args: unknown[]) => IDBRequest>;
for (const method of METHODS) {
  const original = storeProto[method];
  storeProto[method] = function (this: IDBObjectStore, ...args: unknown[]) {
    return watchRequest(original.apply(this, args), this.name + "." + method);
  };
}

const continueCursor = IDBCursor.prototype.continue;
IDBCursor.prototype.continue = function (this: IDBCursor, key?: IDBValidKey) {
  continueCursor.call(this, key);
  point("issue cursor.continue");
};

/** Transactions the store started that haven't ended, so a step returns only once all have. */
const running = new Set<Promise<void>>();

const transaction = IDBDatabase.prototype.transaction;
IDBDatabase.prototype.transaction = function (
  this: IDBDatabase,
  ...args: Parameters<IDBDatabase["transaction"]>
) {
  const tx = transaction.apply(this, args);
  const scope = [...tx.objectStoreNames].join("+") + " " + tx.mode;
  const ended = new Promise<void>((resolve) => {
    tx.addEventListener("complete", () => {
      point("commit " + scope);
      resolve();
    });
    tx.addEventListener("abort", () => {
      point("abort " + scope + (tx.error === null ? "" : " (" + tx.error.name + ")"));
      resolve();
    });
  });
  running.add(ended);
  void ended.then(() => running.delete(ended));
  return tx;
};

/** Runs `step`, then waits until every transaction it started has committed or aborted. */
async function runSettled(step: Step): Promise<unknown> {
  const result = await run(step);
  while (running.size > 0) await Promise.all(running);
  return result;
}

const open = IDBFactory.prototype.open;
IDBFactory.prototype.open = function (this: IDBFactory, name: string, version?: number) {
  const request = version === undefined ? open.call(this, name) : open.call(this, name, version);
  request.addEventListener("success", () => point("open " + name));
  return request;
};

// ---------------------------------------------------------------------------
// Scripted store calls

type ExtraSpec = readonly [id: string, version: string, size: number];

export type Step =
  | {
      readonly op: "save";
      readonly id: string;
      readonly rev: number;
      readonly t: number;
      readonly size: number;
      readonly extras?: readonly ExtraSpec[];
      readonly activate?: boolean;
    }
  | { readonly op: "delete"; readonly id: string }
  | { readonly op: "clear" }
  | { readonly op: "open"; readonly id: string }
  | { readonly op: "home" };

/** The file of each project this tab has open or saved, as the editor would hold it. */
const files = new Map<string, Blob>();
/** Extra files by project, then `<extra id>@<version>`. */
const extras = new Map<string, Map<string, Blob>>();

function bytes(tag: string, size: number): Blob {
  const body = new Uint8Array(size).fill(0x2e);
  const head = new TextEncoder().encode("EH|" + tag + "|");
  body.set(head.subarray(0, Math.min(head.length, size)));
  return new Blob([body]);
}

function fileOf(id: string, size: number): Blob {
  let file = files.get(id);
  if (file === undefined) {
    file = new File([bytes(id, size)], id + ".png", { type: "image/png" });
    files.set(id, file);
  }
  return file;
}

function extraOf(id: string, [extraId, version, size]: ExtraSpec): Blob {
  let byKey = extras.get(id);
  if (byKey === undefined) {
    byKey = new Map();
    extras.set(id, byKey);
  }
  const key = extraId + "@" + version;
  let blob = byKey.get(key);
  if (blob === undefined) {
    // The name carries the version, so a tab that loads it knows it without reading the bytes.
    blob = new File([bytes(id + "/" + key, size)], key + ".png", { type: "image/png" });
    byKey.set(key, blob);
  }
  return blob;
}

async function run(step: Step): Promise<unknown> {
  switch (step.op) {
    case "save": {
      const file = fileOf(step.id, step.size);
      return saveWorkspace(
        {
          id: step.id,
          meta: {
            id: step.id,
            name: step.id + ".png",
            mimeType: "image/png",
            size: file.size,
            kind: "image",
          },
          file,
          fileName: step.id + ".png",
          fileType: "image/png",
          state: { rev: step.rev },
          extraFiles: (step.extras ?? []).map((spec) => ({
            id: spec[0],
            name: spec[0] + "@" + spec[1] + ".png",
            type: "image/png",
            blob: extraOf(step.id, spec),
          })),
          updatedAt: step.t,
        },
        { activate: step.activate ?? true },
      );
    }
    case "delete":
      await deleteWorkspaceById(step.id);
      return true;
    case "clear":
      await clearAllWorkspaces();
      return true;
    case "open": {
      const record = await loadWorkspaceById(step.id);
      if (record === null) return false;
      files.set(step.id, record.file);
      const byKey = new Map<string, Blob>();
      for (const extra of record.extraFiles)
        byKey.set(extra.name.replace(/\.png$/, ""), extra.blob);
      extras.set(step.id, byKey);
      await setActivePointer(step.id);
      return true;
    }
    case "home":
      await clearActivePointer();
      return true;
    default: {
      const exhaustive: never = step;
      return exhaustive;
    }
  }
}

// ---------------------------------------------------------------------------
// Reading back what is stored

/** The tag written into the bytes, "?" for foreign bytes, or "unreadable" when the bytes are gone. */
async function tagOf(blob: Blob): Promise<string> {
  let text: string;
  try {
    text = await blob.slice(0, 160).text();
  } catch (cause) {
    return "unreadable " + (cause instanceof DOMException ? cause.name : "error");
  }
  const parts = text.split("|");
  return parts[0] === "EH" && parts[1] !== undefined ? parts[1] : "?";
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Every record as stored, read on a separate connection without any kill points. */
async function dump(): Promise<unknown> {
  const wasArmed = armed;
  armed = false;
  try {
    const names = (await indexedDB.databases()).map((info) => info.name);
    if (!names.includes("edit-here-db")) return { exists: false };
    const db = await requestValue(open.call(indexedDB, "edit-here-db"));
    try {
      const stores = [...db.objectStoreNames];
      const read = async (name: string) => {
        if (!stores.includes(name)) return [];
        const tx = transaction.call(db, name, "readonly");
        const store = tx.objectStore(name);
        const keys = await requestValue(store.getAllKeys());
        const values = await requestValue(store.getAll());
        return keys.map((key, index) => [String(key), values[index]] as const);
      };
      const projects: Record<string, unknown> = {};
      for (const [key, value] of await read("projects")) {
        const header = decodeHeader(value);
        projects[key] =
          header === null
            ? { ok: false }
            : {
                ok: true,
                id: header.id,
                state: header.state,
                updatedAt: header.updatedAt,
                extraFileIds: header.extraFileIds,
                fileToken: header.fileToken,
                extraTokens: header.extraTokens,
              };
      }
      const blobs: Record<string, unknown> = {};
      for (const [key, value] of await read("blobs")) {
        if (value instanceof Blob)
          blobs[key] = { kind: "file", size: value.size, tag: await tagOf(value) };
        else {
          const extra = decodeExtra(value);
          blobs[key] =
            extra === null
              ? { kind: "bad" }
              : {
                  kind: "extra",
                  id: extra.id,
                  size: extra.blob.size,
                  tag: await tagOf(extra.blob),
                };
        }
      }
      const pointers: Record<string, unknown> = {};
      for (const [key, value] of await read("pointers")) pointers[key] = value;
      return { exists: true, stores, projects, blobs, pointers };
    } finally {
      db.close();
    }
  } finally {
    armed = wasArmed;
  }
}

/** What the app itself sees: the reopened project, the Home list and each project's contents. */
async function inspect(): Promise<unknown> {
  armed = false;
  const active = await openActiveWorkspace();
  const recents = await listRecentWorkspaces();
  const loaded: Record<string, unknown> = {};
  for (const entry of recents) {
    const record = await loadWorkspaceById(entry.id);
    loaded[entry.id] =
      record === null
        ? null
        : {
            state: record.state,
            file: await tagOf(record.file),
            extras: await Promise.all(record.extraFiles.map((extra) => tagOf(extra.blob))),
          };
  }
  return {
    active:
      active.kind === "restored"
        ? { kind: "restored", id: active.workspace.id, state: active.workspace.state }
        : active.kind === "unreadable"
          ? { kind: "unreadable", reason: active.reason }
          : { kind: "none" },
    recents: recents.map((entry) => entry.id),
    loaded,
  };
}

declare global {
  interface Window {
    crashBench?: {
      readonly arm: (at: number) => void;
      readonly disarm: () => { readonly count: number; readonly trace: readonly string[] };
      readonly run: (step: Step) => Promise<unknown>;
      readonly dump: () => Promise<unknown>;
      readonly inspect: () => Promise<unknown>;
      readonly session: () => string | null;
      readonly recent: () => { readonly running: number; readonly recent: readonly string[] };
    };
  }
}

window.crashBench = {
  arm: (at) => {
    armed = true;
    killAt = at;
  },
  disarm: () => {
    armed = false;
    return { count, trace: [...trace] };
  },
  run: runSettled,
  dump,
  inspect,
  session: () => sessionStorage.getItem("edit-here:active-project"),
  recent: () => ({ running: running.size, recent: [...recent] }),
};
