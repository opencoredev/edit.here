import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { publicFiles, servedUrl, serviceWorkerSource, type SiteFile } from "../offline-sw";

const ORIGIN = "https://edit.here";
const publicDir = fileURLToPath(new URL("../public", import.meta.url));
const vercelJson: unknown = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../vercel.json", import.meta.url)), "utf8"),
);

/** vercel.json's redirects, the only routing rules the deploy has besides static files. */
const redirects = new Map<string, string>(
  typeof vercelJson === "object" &&
    vercelJson !== null &&
    "redirects" in vercelJson &&
    Array.isArray(vercelJson.redirects)
    ? vercelJson.redirects.flatMap((rule: unknown) =>
        typeof rule === "object" &&
        rule !== null &&
        "source" in rule &&
        "destination" in rule &&
        typeof rule.source === "string" &&
        typeof rule.destination === "string"
          ? [[rule.source, rule.destination] as const]
          : [],
      )
    : [],
);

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

  async open(name: string) {
    const entries = this.stores.get(name) ?? new Map<string, Stored>();
    this.stores.set(name, entries);
    return {
      put: async (input: string | WorkerRequest, response: Response) => {
        const body = new Uint8Array(await response.arrayBuffer());
        entries.set(keyOf(input, false), {
          body,
          status: response.status,
          headers: new Headers(response.headers),
        });
      },
      addAll: async (urls: readonly string[]) => {
        const responses = await Promise.all(urls.map((url) => network.fetch(workerRequest(url))));
        for (const [index, response] of responses.entries()) {
          const url = urls[index];
          if (url === undefined || !response.ok) throw new TypeError("addAll failed");
          const body = new Uint8Array(await response.arrayBuffer());
          entries.set(keyOf(url, false), {
            body,
            status: response.status,
            headers: new Headers(response.headers),
          });
        }
      },
    };
  }

  async keys(): Promise<string[]> {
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

/** The origin as Vercel's static hosting answers it: folder indexes, vercel.json redirects, 404.html. */
const network = {
  online: true,
  site: new Map<string, SiteFile>(),
  requests: [] as WorkerRequest[],

  async fetch(input: string | WorkerRequest): Promise<Response> {
    const request = workerRequest(input);
    this.requests.push(request);
    if (!this.online) throw new TypeError("Failed to fetch");
    let url = new URL(request.url);
    let redirected = false;
    const destination = redirects.get(url.pathname);
    if (destination !== undefined) {
      if (request.mode === "navigate")
        return new Response(null, { status: 308, headers: { location: destination } });
      url = new URL(destination, ORIGIN);
      redirected = true;
    }
    const name = url.pathname.slice(1);
    const file =
      this.site.get(name) ?? this.site.get(name === "" ? "index.html" : `${name}/index.html`);
    const response =
      file === undefined
        ? new Response(bytes(this.site.get("404.html")?.content ?? ""), { status: 404 })
        : new Response(bytes(file.content), { status: 200 });
    if (redirected) Object.defineProperty(response, "redirected", { value: true });
    return response;
  },

  serve(files: readonly SiteFile[]) {
    this.site = new Map(files.map((file) => [file.name, file]));
  },
};

interface WorkerEvent {
  readonly request?: WorkerRequest;
  waitUntil(promise: Promise<unknown>): void;
  respondWith(response: Promise<Response> | Response): void;
}

interface Worker {
  readonly cacheName: string;
  lifecycle(type: "install" | "activate"): Promise<void>;
  fetch(request: WorkerRequest): Promise<Response>;
}

/** Runs one deploy's generated sw.js the way the browser does, in its own global scope. */
function startWorker(files: readonly SiteFile[], caches: FakeCaches): Worker {
  const source = serviceWorkerSource(files);
  const listeners = new Map<string, (event: WorkerEvent) => void>();
  const self = {
    location: new URL("/sw.js", ORIGIN),
    addEventListener: (type: string, listener: (event: WorkerEvent) => void) =>
      listeners.set(type, listener),
    skipWaiting: async () => {},
    clients: { claim: async () => {} },
  };
  vm.runInNewContext(source, {
    self,
    caches,
    fetch: (input: string | WorkerRequest) => network.fetch(input),
    Request: workerRequest,
    Response,
    URL,
  });
  const cacheName = /const CACHE = "([^"]+)"/.exec(source)?.[1] ?? "";
  return {
    cacheName,
    async lifecycle(type) {
      const pending: Promise<unknown>[] = [];
      listeners.get(type)?.({
        waitUntil: (promise) => pending.push(promise),
        respondWith: () => {},
      });
      await Promise.all(pending);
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

/** One online visit to a deploy: its worker installs and takes over, then the network drops. */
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

  it("offline, a folder page answers with or without the trailing slash and index.html", async () => {
    const { worker } = await visitedThenOffline(site);
    const served: [string, string][] = [];
    const expected: [string, string][] = [];
    for (const file of pages.filter((page) => page.name.endsWith("index.html"))) {
      const folder = servedUrl(file.name).replace(/\/$/, "");
      for (const alias of new Set([folder || "/", `${folder}/`, `${folder}/index.html`])) {
        served.push([alias, await textOf(await worker.fetch(navigate(alias)))]);
        expected.push([alias, text(file.content)]);
      }
    }
    expect(served).toEqual(expected);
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

  it("precaches past the HTTP cache", async () => {
    network.requests = [];
    await visitedThenOffline(site);
    const installs = network.requests.filter((request) => request.mode !== "navigate");
    expect(installs.length).toBe(site.length);
    expect(installs.every((request) => request.cache === "no-cache")).toBe(true);
  });

  it("a deploy while a tab is open leaves no stale or mixed cache", async () => {
    const pixelateB = {
      name: "pixelate-image/index.html",
      content: "<!doctype html><title>Pixelate, build b</title>",
    };
    const pagesCssB = { name: "pages.css", content: "body{--build:b}" };
    const siteB = deploy("b", [pixelateB, pagesCssB]);
    const { caches, worker: workerA } = await visitedThenOffline(site);

    network.online = true;
    network.serve(siteB);
    const workerB = startWorker(siteB, caches);
    await workerB.lifecycle("install");
    await workerB.lifecycle("activate");
    network.online = false;

    expect(await caches.keys()).toEqual([workerA.cacheName, workerB.cacheName]);
    // The open tab still runs build a and lazy-loads its own editor chunk.
    expect(await textOf(await workerB.fetch(subresource("/assets/ImageEditor-a.js")))).toContain(
      '"a"',
    );
    // Everything else comes from build b only, files that keep their names included.
    expect(await textOf(await workerB.fetch(navigate("/")))).toContain("/assets/index-b.js");
    expect(await textOf(await workerB.fetch(navigate("/pixelate-image")))).toBe(pixelateB.content);
    expect(await textOf(await workerB.fetch(subresource("/pages.css?v=2026-11-25")))).toBe(
      pagesCssB.content,
    );
    const storeB = caches.stores.get(workerB.cacheName);
    expect([...(storeB?.keys() ?? [])].some((key) => key.includes("-a."))).toBe(false);

    network.online = true;
    const siteC = deploy("c");
    network.serve(siteC);
    const workerC = startWorker(siteC, caches);
    await workerC.lifecycle("install");
    await workerC.lifecycle("activate");
    expect(await caches.keys()).toEqual([workerB.cacheName, workerC.cacheName]);
  });

  it("refuses a page from a newer deploy and keeps serving the previous build", async () => {
    const { caches, worker: workerA } = await visitedThenOffline(site);
    const siteB = deploy("b");
    network.online = true;
    // The server already answers with build c's page while build b's worker installs.
    network.serve([
      ...siteB.filter((file) => file.name !== "index.html"),
      ...deploy("c").filter((file) => file.name === "index.html"),
    ]);
    const workerB = startWorker(siteB, caches);
    await expect(workerB.lifecycle("install")).rejects.toThrow(/another deploy/);
    expect(await caches.keys()).toEqual([workerA.cacheName]);
    network.online = false;
    expect(await textOf(await workerA.fetch(navigate("/")))).toContain("/assets/index-a.js");
  });
});
