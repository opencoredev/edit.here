import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  publicFiles,
  servedUrl,
  serviceWorkerSource,
  vercelRedirects,
  type SiteFile,
} from "../offline-sw";

const ORIGIN = "https://edit.here";
const publicDir = fileURLToPath(new URL("../public", import.meta.url));
const vercelJson: unknown = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../vercel.json", import.meta.url)), "utf8"),
);

/** vercel.json's redirects, the only routing rules the deploy has besides static files. */
const redirects = vercelRedirects(vercelJson);

/** A deploy: the real public/ files plus a built shell whose hashed asset names carry `build`. */
function deploy(build: string, overrides: readonly SiteFile[] = []): SiteFile[] {
  const files: SiteFile[] = [
    ...publicFiles(publicDir),
    {
      name: "index.html",
      content: `<!doctype html><title>edit.here</title><link rel="stylesheet" href="/assets/index-${build}.css"><script type="module" src="/assets/index-${build}.js"></script>`,
    },
    { name: `assets/index-${build}.js`, content: `import("/assets/ImageEditor-${build}.js");` },
    { name: `assets/index-${build}.css`, content: `body{--build:${build}}` },
    { name: `assets/ImageEditor-${build}.js`, content: `export const build = "${build}";` },
  ];
  const names = new Set(overrides.map((file) => file.name));
  return [...files.filter((file) => !names.has(file.name)), ...overrides];
}

const bytes = (content: string | Uint8Array): Uint8Array<ArrayBuffer> =>
  typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);

interface WorkerRequest {
  readonly url: string;
  readonly method: string;
  readonly mode: "navigate" | "same-origin" | "no-cors" | "cors";
  readonly cache: "default" | "no-cache" | "reload";
}

function workerRequest(
  input: string | WorkerRequest,
  init: { readonly cache?: WorkerRequest["cache"] } = {},
): WorkerRequest {
  if (typeof input !== "string") return input;
  return {
    url: new URL(input, ORIGIN).href,
    method: "GET",
    mode: "same-origin",
    cache: init.cache ?? "default",
  };
}

interface Stored {
  readonly body: Uint8Array<ArrayBuffer>;
  readonly status: number;
  readonly headers: Headers;
}

const keyOf = (input: string | WorkerRequest, ignoreSearch: boolean): string => {
  const url = new URL(typeof input === "string" ? input : input.url, ORIGIN);
  if (ignoreSearch) url.search = "";
  return url.href;
};

function lookup(
  entries: ReadonlyMap<string, Stored>,
  input: string | WorkerRequest,
  ignoreSearch: boolean,
): Response | undefined {
  const wanted = keyOf(input, ignoreSearch);
  for (const [key, stored] of entries) {
    if (keyOf(key, ignoreSearch) !== wanted) continue;
    return new Response(stored.body.slice(), {
      status: stored.status,
      headers: new Headers(stored.headers),
    });
  }
  return undefined;
}

/** CacheStorage as far as the worker uses it, shared by every deploy's worker like the browser's. */
class FakeCaches {
  readonly stores = new Map<string, Map<string, Stored>>();
  /** The origin's service worker registration, which every deploy's worker shares like caches. */
  readonly registration: { installing: object | null; waiting: object | null } = {
    installing: null,
    waiting: null,
  };
  /** While set, listing the caches waits for it, to hold a takeover part-way through. */
  keysHeldUntil: Promise<void> | undefined;
  /** While set, every write waits for it, to hold an install part-way through. */
  writesHeldUntil: Promise<void> | undefined;

  async open(name: string) {
    const entries = this.stores.get(name) ?? new Map<string, Stored>();
    this.stores.set(name, entries);
    return {
      put: async (input: string | WorkerRequest, response: Response) => {
        await this.writesHeldUntil;
        const body = new Uint8Array(await response.arrayBuffer());
        entries.set(keyOf(input, false), {
          body,
          status: response.status,
          headers: new Headers(response.headers),
        });
      },
    };
  }

  async keys(): Promise<string[]> {
    await this.keysHeldUntil;
    return [...this.stores.keys()];
  }

  async delete(name: string): Promise<boolean> {
    return this.stores.delete(name);
  }

  async match(
    input: string | WorkerRequest,
    options: { readonly cacheName?: string; readonly ignoreSearch?: boolean } = {},
  ): Promise<Response | undefined> {
    for (const [name, entries] of this.stores) {
      if (options.cacheName !== undefined && name !== options.cacheName) continue;
      const hit = lookup(entries, input, options.ignoreSearch ?? false);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
}

/** Connections a browser opens to one host over HTTP/1.1. */
const CONNECTIONS = 6;

/** A body that holds its connection open until it is read to the end or cancelled. */
function streamed(
  data: Uint8Array<ArrayBuffer>,
  release: () => void,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  return new ReadableStream(
    {
      pull(controller) {
        controller.enqueue(data);
        controller.close();
        release();
      },
      cancel: release,
    },
    { highWaterMark: 0 },
  );
}

/**
 * Where Cloudflare's `auto-trailing-slash` asset handling redirects a path: a folder gains its
 * trailing slash, and `.html` files drop the extension (`/404.html` to `/404`, an index to its folder).
 */
function trailingSlashHost(pathname: string, site: ReadonlyMap<string, SiteFile>): string {
  if (pathname.endsWith("/index.html")) return pathname.slice(0, -"index.html".length);
  if (pathname.endsWith(".html")) return pathname.slice(0, -".html".length);
  const isFolder =
    pathname !== "/" && site.has(`${pathname.slice(1).replace(/\/$/, "")}/index.html`);
  return isFolder && !pathname.endsWith("/") ? `${pathname}/` : pathname;
}

/**
 * The origin as Vercel's static hosting answers it: folder indexes, vercel.json redirects,
 * 404.html. Like a browser, it has a few connections, and a response keeps one until its body is
 * read, so a worker that holds bodies while it waits for more responses hangs here too.
 */
const network = {
  online: true,
  site: new Map<string, SiteFile>(),
  requests: [] as WorkerRequest[],
  open: 0,
  waiting: [] as (() => void)[],
  /** Answer like Cloudflare's `auto-trailing-slash` assets instead of Vercel. */
  trailingSlashes: false,

  async connect(): Promise<() => void> {
    while (this.open >= CONNECTIONS) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.open += 1;
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      this.open -= 1;
      this.waiting.shift()?.();
    };
  },

  async fetch(input: string | WorkerRequest): Promise<Response> {
    const request = workerRequest(input);
    this.requests.push(request);
    if (!this.online) throw new TypeError("Failed to fetch");
    let url = new URL(request.url);
    const redirect = redirects.find((rule) => rule.source === url.pathname);
    if (redirect !== undefined) {
      if (request.mode === "navigate") {
        return new Response(null, {
          status: redirect.status,
          headers: { location: redirect.destination },
        });
      }
      url = new URL(redirect.destination, ORIGIN);
    }
    if (this.trailingSlashes) url = new URL(trailingSlashHost(url.pathname, this.site), ORIGIN);
    const release = await this.connect();
    const name = url.pathname.slice(1).replace(/(^|\/)$/, "$1index.html");
    const file =
      this.site.get(name) ??
      this.site.get(`${name}/index.html`) ??
      (this.trailingSlashes ? this.site.get(`${name}.html`) : undefined);
    const response =
      file === undefined
        ? new Response(streamed(bytes(this.site.get("404.html")?.content ?? ""), release), {
            status: 404,
          })
        : new Response(streamed(bytes(file.content), release), { status: 200 });
    Object.defineProperty(response, "url", { value: url.href });
    if (url.href !== new URL(request.url).href) {
      Object.defineProperty(response, "redirected", { value: true });
    }
    return response;
  },

  serve(files: readonly SiteFile[]) {
    this.site = new Map(files.map((file) => [file.name, file]));
    this.open = 0;
    this.waiting = [];
    this.trailingSlashes = false;
  },
};

interface WorkerEvent {
  readonly request?: WorkerRequest;
  waitUntil(promise: Promise<unknown>): void;
  respondWith(response: Promise<Response> | Response): void;
}

interface Worker {
  readonly cacheName: string;
  readonly skippedWaiting: boolean;
  lifecycle(type: "install" | "activate"): Promise<void>;
  fetch(request: WorkerRequest): Promise<Response>;
}

/** Runs one deploy's generated sw.js the way the browser does, in its own global scope. */
function startWorker(files: readonly SiteFile[], caches: FakeCaches): Worker {
  const source = serviceWorkerSource({ files, redirects });
  const listeners = new Map<string, (event: WorkerEvent) => void>();
  let skippedWaiting = false;
  const self = {
    location: new URL("/sw.js", ORIGIN),
    addEventListener: (type: string, listener: (event: WorkerEvent) => void) =>
      listeners.set(type, listener),
    skipWaiting: async () => {
      skippedWaiting = true;
    },
    clients: { claim: async () => {} },
    registration: caches.registration,
  };
  vm.runInNewContext(source, {
    self,
    caches,
    fetch: (input: string | WorkerRequest) => network.fetch(input),
    Request: workerRequest,
    Response,
    URL,
    crypto,
  });
  const cacheName = /const CACHE = "([^"]+)"/.exec(source)?.[1] ?? "";
  return {
    cacheName,
    get skippedWaiting() {
      return skippedWaiting;
    },
    async lifecycle(type) {
      const pending: Promise<unknown>[] = [];
      const registration = caches.registration;
      if (type === "install") registration.installing = self;
      if (type === "activate" && registration.waiting === self) registration.waiting = null;
      try {
        listeners.get(type)?.({
          waitUntil: (promise) => pending.push(promise),
          respondWith: () => {},
        });
        await Promise.all(pending);
        if (type === "install") registration.waiting = self;
      } finally {
        if (registration.installing === self) registration.installing = null;
      }
    },
    async fetch(request) {
      let responded: Promise<Response> | undefined;
      listeners.get("fetch")?.({
        request,
        waitUntil: () => {},
        respondWith: (response) => {
          responded = Promise.resolve(response);
        },
      });
      return responded ?? network.fetch(request);
    },
  };
}

const navigate = (path: string): WorkerRequest => ({
  url: new URL(path, ORIGIN).href,
  method: "GET",
  mode: "navigate",
  cache: "default",
});
const subresource = (path: string): WorkerRequest => workerRequest(path);

/** A first online visit to a deploy: its worker installs and takes over, then the network drops. */
async function visitedThenOffline(
  files: readonly SiteFile[],
): Promise<{ worker: Worker; caches: FakeCaches }> {
  const caches = new FakeCaches();
  network.online = true;
  network.serve(files);
  const worker = startWorker(files, caches);
  await worker.lifecycle("install");
  await worker.lifecycle("activate");
  network.online = false;
  return { worker, caches };
}

async function textOf(response: Response): Promise<string> {
  return new TextDecoder().decode(await response.arrayBuffer());
}

const text = (content: string | Uint8Array): string => new TextDecoder().decode(bytes(content));

const fileOf = (files: readonly SiteFile[], name: string): string =>
  text(files.find((file) => file.name === name)?.content ?? "missing");

const site = deploy("a");
const pages = site.filter((file) => file.name.endsWith(".html"));
const otherFiles = site.filter((file) => !file.name.endsWith(".html"));
const sitemapPaths = [
  ...text(site.find((file) => file.name === "sitemap.xml")?.content ?? "").matchAll(
    /<loc>https:\/\/edit\.here([^<]*)<\/loc>/g,
  ),
].map(([, path]) => path ?? "");

describe("offline service worker", () => {
  it("knows every page the site serves, the sitemap's included", () => {
    const routes = pages.map((file) => servedUrl(file.name));
    expect(routes).toEqual(expect.arrayContaining(["/", "/pixelate-image", "/404.html"]));
    expect(sitemapPaths.length).toBeGreaterThan(0);
    expect(routes).toEqual(expect.arrayContaining(sitemapPaths));
  });

  it.each(pages.map((file) => [servedUrl(file.name), file] as const))(
    "offline, %s opens its own page",
    async (route, file) => {
      const { worker } = await visitedThenOffline(site);
      const response = await worker.fetch(navigate(route));
      expect(response.status).toBe(200);
      expect(await textOf(response)).toBe(text(file.content));
    },
  );

  it.each(otherFiles.map((file) => [servedUrl(file.name), file] as const))(
    "offline, %s opens as itself",
    async (url, file) => {
      const { worker } = await visitedThenOffline(site);
      for (const request of [navigate(url), subresource(url)]) {
        const response = await worker.fetch(request);
        expect(response.status).toBe(200);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes(file.content));
      }
    },
  );

  it("offline, URLs answer as the host does: its redirects, folder indexes, everything else 404", async () => {
    const { worker } = await visitedThenOffline(site);
    expect(redirects.map((rule) => rule.source)).toEqual(
      expect.arrayContaining(["/pixelate-image/", "/pixelate-image/index.html"]),
    );
    for (const rule of redirects) {
      const response = await worker.fetch(navigate(`${rule.source}?ref=search`));
      expect([rule.source, response.status, response.headers.get("location")]).toEqual([
        rule.source,
        rule.status,
        `${ORIGIN}${rule.destination}?ref=search`,
      ]);
    }
    const home = await worker.fetch(navigate("/index.html"));
    expect(home.status).toBe(200);
    expect(await textOf(home)).toBe(fileOf(site, "index.html"));
    const slashed: [string, number, string][] = [];
    for (const [path, name] of [
      ["/robots.txt/", "robots.txt"],
      ["/index.html/", "index.html"],
      ["/pixelate-image/index.html/", "pixelate-image/index.html"],
    ] as const) {
      const response = await worker.fetch(navigate(path));
      const served = (await textOf(response)) === fileOf(site, name) ? name : "other";
      slashed.push([path, response.status, served]);
    }
    expect(slashed).toEqual([
      ["/robots.txt/", 200, "robots.txt"],
      ["/index.html/", 200, "index.html"],
      ["/pixelate-image/index.html/", 200, "pixelate-image/index.html"],
    ]);
    const unknownInFolder = await worker.fetch(navigate("/llms.txt/index.html"));
    expect(unknownInFolder.status).toBe(404);
    expect(await textOf(unknownInFolder)).toBe(fileOf(site, "404.html"));
  });

  it("offline, a page keeps its query string and its stylesheet's cache buster", async () => {
    const { worker } = await visitedThenOffline(site);
    const pixelate = site.find((file) => file.name === "pixelate-image/index.html");
    expect(await textOf(await worker.fetch(navigate("/pixelate-image?ref=search")))).toBe(
      text(pixelate?.content ?? ""),
    );
    const stylesheet = /href="(\/pages\.css[^"]*)"/.exec(text(pixelate?.content ?? ""))?.[1];
    expect(stylesheet).toBeDefined();
    const css = await worker.fetch(subresource(stylesheet ?? ""));
    expect(await textOf(css)).toBe(
      text(site.find((file) => file.name === "pages.css")?.content ?? "x"),
    );
  });

  it("installs on a host that redirects to its canonical paths, as Cloudflare does", async () => {
    const caches = new FakeCaches();
    network.online = true;
    network.serve(site);
    network.trailingSlashes = true;
    network.requests = [];
    const worker = startWorker(site, caches);
    await worker.lifecycle("install");
    await worker.lifecycle("activate");
    expect(caches.stores.get(worker.cacheName)?.size).toBe(site.length);
    network.online = false;
    expect(await textOf(await worker.fetch(navigate("/pixelate-image")))).toBe(
      fileOf(site, "pixelate-image/index.html"),
    );
    expect(await textOf(await worker.fetch(navigate("/no-such-page")))).toBe(
      fileOf(site, "404.html"),
    );
  });

  it("offline, an unknown URL gets the not-found page, not Home", async () => {
    const { worker } = await visitedThenOffline(site);
    const response = await worker.fetch(navigate("/no-such-page"));
    expect(response.status).toBe(404);
    expect(await textOf(response)).toBe(
      text(site.find((file) => file.name === "404.html")?.content ?? "x"),
    );
  });

  it("every landing page registers the worker, so a first visit to any page is enough", () => {
    const unregistered = pages
      .filter((page) => page.name !== "index.html")
      .filter((page) => !text(page.content).includes('navigator.serviceWorker.register("/sw.js")'))
      .map((page) => page.name);
    expect(unregistered).toEqual([]);
  });

  it("precaches past the HTTP cache, reading each file as it arrives", async () => {
    network.requests = [];
    const { caches, worker } = await visitedThenOffline(site);
    const installs = network.requests.filter((request) => request.mode !== "navigate");
    expect(installs.length).toBe(site.length);
    expect(installs.every((request) => request.cache === "no-cache")).toBe(true);
    // More files than connections: an install that held bodies would never get here.
    expect(site.length).toBeGreaterThan(CONNECTIONS);
    expect(caches.stores.get(worker.cacheName)?.size).toBe(site.length);
  });

  it("a deploy while a tab is open leaves no stale or mixed cache", async () => {
    const siteB = deploy("b", [
      {
        name: "pixelate-image/index.html",
        content: "<!doctype html><title>Pixelate, build b</title>",
      },
      { name: "pages.css", content: "body{--build:b}" },
    ]);
    const siteC = deploy("c", [{ name: "pages.css", content: "body{--build:c}" }]);
    const { caches, worker: workerA } = await visitedThenOffline(site);

    // Build b deploys and the tab reloads online: build a's worker passes build b's page and the
    // files that keep their names through from the network, cache busters included.
    network.online = true;
    network.serve(siteB);
    expect(await textOf(await workerA.fetch(navigate("/")))).toContain("/assets/index-b.js");
    expect(await textOf(await workerA.fetch(subresource("/pages.css?v=b")))).toBe(
      fileOf(siteB, "pages.css"),
    );

    // Build b's worker installs and waits while a tab runs build a.
    const workerB = startWorker(siteB, caches);
    await workerB.lifecycle("install");
    expect(workerB.skippedWaiting).toBe(false);
    expect(await caches.keys()).toEqual([workerA.cacheName, workerB.cacheName]);

    // Offline, a tab still on build a and a tab reloaded onto build b both lazy-load their own
    // editor chunk, and a new navigation gets build a's page with build a's files.
    network.online = false;
    expect(await textOf(await workerA.fetch(subresource("/assets/ImageEditor-a.js")))).toContain(
      '"a"',
    );
    expect(await textOf(await workerA.fetch(subresource("/assets/ImageEditor-b.js")))).toContain(
      '"b"',
    );
    expect(await textOf(await workerA.fetch(navigate("/")))).toContain("/assets/index-a.js");
    expect(await textOf(await workerA.fetch(subresource("/pages.css?v=b")))).toBe(
      fileOf(site, "pages.css"),
    );

    // Build c deploys before the tab closes and replaces b as the waiting worker. Build a's chunks
    // are gone from the server, and the open tab still gets them.
    network.online = true;
    network.serve(siteC);
    const workerC = startWorker(siteC, caches);
    await workerC.lifecycle("install");
    expect(await textOf(await workerA.fetch(subresource("/assets/ImageEditor-a.js")))).toContain(
      '"a"',
    );

    // The tab closes and build c takes over: only its cache is left, holding only its files.
    await workerC.lifecycle("activate");
    expect(await caches.keys()).toEqual([workerC.cacheName]);
    network.online = false;
    expect(await textOf(await workerC.fetch(navigate("/pixelate-image")))).toBe(
      fileOf(siteC, "pixelate-image/index.html"),
    );
    expect(await textOf(await workerC.fetch(subresource("/pages.css?v=2026-11-25")))).toBe(
      fileOf(siteC, "pages.css"),
    );
  });

  it.each([
    ["a page", "index.html"],
    ["a file that keeps its name", "pages.css"],
  ])("refuses %s from another deploy and keeps serving the previous build", async (_kind, name) => {
    const { caches, worker: workerA } = await visitedThenOffline(site);
    const siteB = deploy("b", [{ name: "pages.css", content: "body{--build:b}" }]);
    const siteC = deploy("c", [{ name: "pages.css", content: "body{--build:c}" }]);
    network.online = true;
    // Build c lands on the server while build b's worker installs.
    network.serve([
      ...siteB.filter((file) => file.name !== name),
      ...siteC.filter((file) => file.name === name),
    ]);
    const workerB = startWorker(siteB, caches);
    await expect(workerB.lifecycle("install")).rejects.toThrow(/does not match this build/);
    expect(await caches.keys()).toEqual([workerA.cacheName]);
    network.online = false;
    expect(await textOf(await workerA.fetch(navigate("/")))).toContain("/assets/index-a.js");
  });

  it("a takeover never deletes the cache of a build installing meanwhile, whatever its age", async () => {
    const { caches, worker: workerA } = await visitedThenOffline(site);
    network.online = true;
    const siteB = deploy("b");
    network.serve(siteB);
    const workerB = startWorker(siteB, caches);
    await workerB.lifecycle("install");

    // Another build (newer, or an older one promoted again) lands and its worker starts writing
    // its cache; then the last build a tab closes and build b, still waiting, takes over.
    const siteC = deploy("c");
    network.serve(siteC);
    const workerC = startWorker(siteC, caches);
    let releaseWrites: (() => void) | undefined;
    caches.writesHeldUntil = new Promise<void>((resolve) => {
      releaseWrites = resolve;
    });
    const installingC = workerC.lifecycle("install");
    await vi.waitFor(() => expect(caches.stores.has(workerC.cacheName)).toBe(true));
    await workerB.lifecycle("activate");
    expect(await caches.keys()).toContain(workerC.cacheName);

    releaseWrites?.();
    caches.writesHeldUntil = undefined;
    await installingC;
    expect(caches.stores.get(workerC.cacheName)?.size).toBe(siteC.length);

    // With nothing installing, the next takeover clears every other build's cache.
    await workerC.lifecycle("activate");
    expect(await caches.keys()).toEqual([workerC.cacheName]);
    expect(await caches.keys()).not.toContain(workerA.cacheName);
    network.online = false;
    expect(await textOf(await workerC.fetch(navigate("/")))).toContain("/assets/index-c.js");
  });

  it("a takeover never deletes the cache of a build that finished installing meanwhile", async () => {
    const { caches } = await visitedThenOffline(site);
    network.online = true;
    const siteB = deploy("b");
    network.serve(siteB);
    const workerB = startWorker(siteB, caches);
    await workerB.lifecycle("install");

    // Build b starts taking over; before it lists the caches, build c installs and waits.
    let releaseKeys: (() => void) | undefined;
    caches.keysHeldUntil = new Promise<void>((resolve) => {
      releaseKeys = resolve;
    });
    const activatingB = workerB.lifecycle("activate");
    const siteC = deploy("c");
    network.serve(siteC);
    const workerC = startWorker(siteC, caches);
    caches.keysHeldUntil = undefined;
    await workerC.lifecycle("install");
    releaseKeys?.();
    await activatingB;
    expect(caches.stores.get(workerC.cacheName)?.size).toBe(siteC.length);

    await workerC.lifecycle("activate");
    expect(await caches.keys()).toEqual([workerC.cacheName]);
    network.online = false;
    expect(await textOf(await workerC.fetch(navigate("/")))).toContain("/assets/index-c.js");
  });

  it("taking over deletes every other build's cache, the old worker's naming included", async () => {
    const caches = new FakeCaches();
    await caches.open("edit-here-1blkrfl");
    network.online = true;
    network.serve(site);
    const worker = startWorker(site, caches);
    await worker.lifecycle("install");
    await worker.lifecycle("activate");
    expect(await caches.keys()).toEqual([worker.cacheName]);
  });
});
