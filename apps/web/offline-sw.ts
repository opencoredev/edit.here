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
const WORKER = `const PRECACHED = new Set(PRECACHE);

// Install fetches every file of this build before it writes any, past the HTTP cache (fonts and
// assets are served immutable for a year, so a plain fetch could return an older build's bytes),
// and refuses a page that names hashed assets this build does not have: that page came from a
// newer deploy. A failed install stores nothing and the previous build keeps serving.
self.addEventListener("install", (event) => {
  event.waitUntil(precache().then(() => self.skipWaiting()));
});

async function precache() {
  const entries = await Promise.all(
    PRECACHE.map(async (url) => {
      const response = await fetch(new Request(url, { cache: "no-cache" }));
      if (!response.ok || response.redirected) throw new Error("Could not precache " + url);
      if (PAGES.includes(url)) {
        const html = await response.clone().text();
        for (const [, asset] of html.matchAll(/["'(](\\/assets\\/[^"'()?#\\s]+)/g)) {
          if (!PRECACHED.has(asset)) throw new Error(url + " is from another deploy: " + asset);
        }
      }
      return [url, response];
    }),
  );
  const cache = await caches.open(CACHE);
  try {
    await Promise.all(entries.map(([url, response]) => cache.put(url, response)));
  } catch (error) {
    await caches.delete(CACHE);
    throw error;
  }
}

// Keep the previous build's cache too: tabs still running it lazy-load their editor chunks
// from there after this worker takes over. Anything older is deleted.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => {
        const older = keys.filter((key) => key.startsWith("edit-here-") && key !== CACHE);
        return Promise.all(older.slice(0, -1).map((key) => caches.delete(key)));
      })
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

  // This build's copy first; queries such as pages.css?v= only bust the HTTP cache. Only hashed
  // assets fall back to older caches, for tabs still running a previous build: a file that keeps
  // its name across deploys must never come from an older build.
  event.respondWith(
    caches
      .match(request, { cacheName: CACHE, ignoreSearch: true })
      .then((hit) => hit ?? (url.pathname.startsWith("/assets/") ? caches.match(request) : undefined))
      .then((hit) => hit ?? fetch(request)),
  );
});

async function offlineNavigation(url) {
  const path = url.pathname.replace(/\\/index\\.html$/, "/").replace(/(.)\\/$/, "$1");
  const page = PRECACHED.has(path) ? await caches.match(path, { cacheName: CACHE }) : undefined;
  if (page) return page;
  const missing = NOT_FOUND === null ? undefined : await caches.match(NOT_FOUND, { cacheName: CACHE });
  if (!missing) return Response.error();
  return new Response(missing.body, { status: 404, statusText: "Not Found", headers: missing.headers });
}
`;

/**
 * Builds `sw.js` for a deploy that serves `files`. Every file is precached under the URL it is
 * served at, so each page and file opens offline after one online visit. The cache name is a hash
 * of every file and of the worker code, so each deploy installs into its own cache.
 */
export function serviceWorkerSource(files: readonly SiteFile[]): string {
  if (!files.some((file) => file.name === "index.html")) {
    throw new Error("The build has no index.html, so the service worker could not precache Home.");
  }
  const sorted = files.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const precache = sorted.map((file) => servedUrl(file.name));
  const pages = sorted
    .filter((file) => file.name.endsWith(".html"))
    .map((file) => servedUrl(file.name));
  const notFound = precache.includes("/404.html") ? "/404.html" : null;
  const hash = createHash("sha256").update(WORKER);
  for (const file of sorted) hash.update(`\0${file.name}\0`).update(file.content);
  return `// Generated by apps/web/offline-sw.ts. Nothing here sends data anywhere.
const CACHE = ${JSON.stringify(`edit-here-${hash.digest("hex").slice(0, 16)}`)};
const PRECACHE = ${JSON.stringify(precache)};
const PAGES = ${JSON.stringify(pages)};
const NOT_FOUND = ${JSON.stringify(notFound)};

${WORKER}`;
}
