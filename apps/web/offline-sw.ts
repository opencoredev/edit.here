import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** A file a deploy serves, named by its path from the site root, such as "pixelate-image/index.html". */
export interface SiteFile {
  readonly name: string;
  readonly content: string | Uint8Array;
}

/**
 * The URL a deploy serves a file at. Like Vercel's static hosting, a folder's `index.html` answers
 * for the folder (`/pixelate-image`) and the root `index.html` for `/`; every other file keeps its name.
 */
export function servedUrl(name: string): string {
  if (name === "index.html") return "/";
  if (name.endsWith("/index.html")) return `/${name.slice(0, -"/index.html".length)}`;
  return `/${name}`;
}

/** A redirect the host answers for one exact path, as vercel.json declares it. */
export interface Redirect {
  readonly source: string;
  readonly destination: string;
  readonly status: 307 | 308;
}

/**
 * The exact-path redirects in a parsed vercel.json. Rules with patterns (`:slug`, `(.*)`) are
 * left out: the worker only replays redirects it can match exactly.
 */
export function vercelRedirects(config: unknown): Redirect[] {
  if (typeof config !== "object" || config === null || !("redirects" in config)) return [];
  if (!Array.isArray(config.redirects)) return [];
  return config.redirects.flatMap((rule: unknown): Redirect[] => {
    if (typeof rule !== "object" || rule === null) return [];
    if (!("source" in rule) || typeof rule.source !== "string" || /[:(*]/.test(rule.source))
      return [];
    if (!("destination" in rule) || typeof rule.destination !== "string") return [];
    const permanent = "permanent" in rule && rule.permanent === true;
    return [{ source: rule.source, destination: rule.destination, status: permanent ? 308 : 307 }];
  });
}

/** Every file under `dir` (Vite's `public/`), which the build copies to the site root as it is. */
export function publicFiles(dir: string): SiteFile[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      return {
        name: path.relative(dir, file).split(path.sep).join("/"),
        content: readFileSync(file),
      };
    });
}

/**
 * The service worker's own code. It reads the constants `serviceWorkerSource` puts above it.
 * Nothing here sends data anywhere.
 */
const WORKER = `const PRECACHED = new Map(PRECACHE);

// Install downloads every file of this build past the HTTP cache (fonts and assets are served
// immutable for a year), reads each body as it arrives, and checks it against this build's
// digest, so a file from an older or newer deploy fails the install instead of mixing builds.
// Nothing is written until every file checks out; a failed install leaves the current worker.
self.addEventListener("install", (event) => {
  event.waitUntil(precache());
});

async function precache() {
  const files = await Promise.all(
    PRECACHE.map(async ([url, digest]) => {
      const response = await fetch(new Request(url, { cache: "no-cache" }));
      // Hosts may redirect to their canonical form (Cloudflare adds a folder's trailing slash);
      // the digest proves the bytes, and the copy is stored under this build's URL.
      const sameOrigin = new URL(response.url).origin === self.location.origin;
      if (!response.ok || !sameOrigin) throw new Error("Could not precache " + url);
      const body = await response.arrayBuffer();
      const actual = [...new Uint8Array(await crypto.subtle.digest("SHA-256", body))]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      if (actual !== digest) throw new Error(url + " does not match this build");
      const type = response.headers.get("content-type");
      return [url, new Response(body, type === null ? {} : { headers: { "content-type": type } })];
    }),
  );
  const cache = await caches.open(CACHE);
  try {
    await Promise.all(files.map(([url, response]) => cache.put(url, response)));
  } catch (error) {
    await caches.delete(CACHE);
    throw error;
  }
}

// No skipWaiting: a new build takes over only once no tab runs the previous one, so an open tab
// keeps its worker and its build's cache however many deploys land meanwhile. When this build
// takes over, every other build's cache goes, unless another worker is installing or waiting:
// its cache could be among them (deploys need not arrive in build order), so cleanup waits for
// the next takeover. The check runs once the keys are in, right before the deletes.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        self.registration.installing === null && self.registration.waiting === null
          ? Promise.all(
              keys
                .filter((key) => key.startsWith("edit-here-") && key !== CACHE)
                .map((key) => caches.delete(key)),
            )
          : undefined,
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    // Network first so a new deploy shows up. Offline, every URL gets this build's copy of its
    // own page or file, and any other URL the not-found page, as the server would answer.
    event.respondWith(fetch(request).catch(() => offlineNavigation(url)));
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    // Hashed names never change bytes: this build's copy, else the copy of the build a page
    // loaded from the network (installed and waiting) runs, else the network.
    event.respondWith(
      caches
        .match(request, { cacheName: CACHE })
        .then((hit) => hit ?? caches.match(request))
        .then((hit) => hit ?? fetch(request)),
    );
    return;
  }

  // Every other file keeps its name across deploys, so online the network answers (a page from
  // a newer deploy gets its own pages.css) and offline this build's copy, whose queries such as
  // pages.css?v= only bust the HTTP cache.
  event.respondWith(
    fetch(request).catch(() =>
      caches
        .match(request, { cacheName: CACHE, ignoreSearch: true })
        .then((hit) => hit ?? Response.error()),
    ),
  );
});

// Answers as the host would: its exact redirects, then every file at its own path and a folder's
// index.html at the folder and at /folder/index.html, each with or without a trailing slash,
// else 404.html.
async function offlineNavigation(url) {
  const redirect = REDIRECTS.find(([source]) => source === url.pathname);
  if (redirect) return Response.redirect(new URL(redirect[1] + url.search, url).href, redirect[2]);
  const trimmed = url.pathname.replace(/(.)\\/$/, "$1");
  const folder = trimmed.replace(/\\/(index\\.html)?$/, "") || "/";
  const key =
    [url.pathname, trimmed].find((path) => PRECACHED.has(path)) ??
    (FOLDERS.includes(folder) ? folder : null);
  const page = key === null ? undefined : await caches.match(key, { cacheName: CACHE });
  if (page) return page;
  const missing =
    NOT_FOUND === null ? undefined : await caches.match(NOT_FOUND, { cacheName: CACHE });
  if (!missing) return Response.error();
  return new Response(missing.body, {
    status: 404,
    statusText: "Not Found",
    headers: missing.headers,
  });
}
`;

/**
 * Builds `sw.js` for a deploy that serves `files` with the host's `redirects`. Every file is
 * precached under the URL it is served at, with the SHA-256 of its bytes, so each page and file
 * opens offline after one online visit and only this build's bytes are stored. The cache name is
 * a hash of every file, the redirects and the worker code, so each deploy gets its own cache.
 */
export function serviceWorkerSource(build: {
  readonly files: readonly SiteFile[];
  readonly redirects: readonly Redirect[];
}): string {
  if (!build.files.some((file) => file.name === "index.html")) {
    throw new Error("The build has no index.html, so the service worker could not precache Home.");
  }
  const sorted = build.files.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const precache = sorted.map(
    (file) =>
      [servedUrl(file.name), createHash("sha256").update(file.content).digest("hex")] as const,
  );
  const folders = sorted
    .filter((file) => file.name === "index.html" || file.name.endsWith("/index.html"))
    .map((file) => servedUrl(file.name));
  const redirects = build.redirects.map(
    ({ source, destination, status }) => [source, destination, status] as const,
  );
  const notFound = precache.some(([url]) => url === "/404.html") ? "/404.html" : null;
  const hash = createHash("sha256")
    .update(WORKER)
    .update(JSON.stringify([precache, redirects]))
    .digest("hex");
  const cacheName = `edit-here-${hash.slice(0, 16)}`;
  return `// Generated by apps/web/offline-sw.ts. Nothing here sends data anywhere.
const CACHE = ${JSON.stringify(cacheName)};
const PRECACHE = ${JSON.stringify(precache)};
const FOLDERS = ${JSON.stringify(folders)};
const REDIRECTS = ${JSON.stringify(redirects)};
const NOT_FOUND = ${JSON.stringify(notFound)};

${WORKER}`;
}
