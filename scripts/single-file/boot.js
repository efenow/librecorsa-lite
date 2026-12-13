// The single-file build's loader, run before the game's script (scripts/single-file/build.mjs puts it in the page).
// Like Eaglercraft's assets.epk, every file the game would fetch from the site sits inside the page, each in its own
// base64 block (gzipped where that helps); this decodes a file the first time the game asks for it and answers the game's fetch(), <img> and worker requests from it, so the page
// runs from a file:// address with no network. Nothing is fetched from librecorsa.org: a path that is not in the
// archive answers 404.
(() => {
  /** "/surface/asphalt-h.jpg" -> its <script type="application/x-lc-file"> (base64, gzipped if data-gz) */
  const blocks = new Map();
  const blobs = new Map(); // path -> Promise<Blob>, once decoded
  const blobUrls = new Map();
  const realFetch = window.fetch.bind(window);
  // Imported mods sit in this cache (src/lib/mods/mod-store.ts MODS_CACHE); public/sw.js answers /mods/ from it online
  const MODS_CACHE = "librecorsa-mods-v1";
  const SITE = /^https?:\/\/(www\.)?librecorsa\.org$/;

  /** The archive path a URL names, or null for a URL that is not the game's own (another site, data:, blob:) */
  function pathOf(input) {
    let url;
    try {
      url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
    } catch {
      return null;
    }
    const own = url.protocol === "file:" || url.origin === location.origin || SITE.test(url.origin);
    return own ? decodeURIComponent(url.pathname) : null;
  }

  const mime = (path) =>
    ({ json: "application/json", js: "text/javascript", wasm: "application/wasm", svg: "image/svg+xml", png: "image/png",
       jpg: "image/jpeg", webp: "image/webp", ogg: "audio/ogg", wav: "audio/wav", glb: "model/gltf-binary",
       ktx2: "image/ktx2" })[path.split(".").pop()] ?? "application/octet-stream";

  /** A file's bytes, decoded from its block the first time they are asked for */
  function blobOf(path) {
    if (!blobs.has(path)) {
      const block = blocks.get(path);
      const bytes = Uint8Array.from(atob(block.textContent), (c) => c.charCodeAt(0));
      let blob = new Blob([bytes], { type: mime(path) });
      if (block.hasAttribute("data-gz")) {
        blob = new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).blob()
          .then((b) => new Blob([b], { type: mime(path) }));
      }
      blobs.set(path, Promise.resolve(blob));
      // The base64 text is not needed again
      block.textContent = "";
    }
    return blobs.get(path);
  }

  window.fetch = async (input, init) => {
    const path = pathOf(input);
    if (path === null) return realFetch(input, init);
    if (path.startsWith("/mods/") && typeof caches !== "undefined") {
      try {
        const hit = await (await caches.open(MODS_CACHE)).match(new URL(path, location.href).href);
        if (hit) return hit;
      } catch {
        // No Cache Storage on this address: the bundled packages still answer
      }
    }
    if (!blocks.has(path)) return new Response("Not in this offline build", { status: 404, statusText: "Not Found" });
    const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
    const blob = await blobOf(path);
    return new Response(method === "HEAD" ? null : blob, {
      status: 200,
      // X-File-Size: the loading screen's progress (docs/HOSTED-CONTENT.md)
      headers: { "Content-Type": blob.type, "Content-Length": String(blob.size), "X-File-Size": String(blob.size) },
    });
  };

  /**
   * <img src> and the like (three.js TextureLoader, the menus' pictures): a bundled file's element gets its blob: URL
   * once the file is decoded. `set` is the element's own setter, called with the URL to load
   */
  const mapSrc = (el, value, set) => {
    const path = typeof value === "string" ? pathOf(value) : null;
    if (path === null || !blocks.has(path)) return set(value);
    if (blobUrls.has(path)) return set(blobUrls.get(path));
    el.__lcSrc = value;
    void blobOf(path).then((blob) => {
      if (!blobUrls.has(path)) blobUrls.set(path, URL.createObjectURL(blob));
      // Unless the element was pointed elsewhere meanwhile
      if (el.__lcSrc === value) set(blobUrls.get(path));
    });
  };
  for (const proto of [HTMLImageElement.prototype, HTMLSourceElement.prototype, HTMLMediaElement.prototype]) {
    const desc = Object.getOwnPropertyDescriptor(proto, "src");
    if (!desc?.set) continue;
    Object.defineProperty(proto, "src", {
      ...desc,
      set(v) {
        this.__lcSrc = undefined;
        mapSrc(this, v, (url) => desc.set.call(this, url));
      },
    });
  }
  const setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    if ((name === "src" || name === "href") && (this instanceof HTMLImageElement || this instanceof HTMLSourceElement ||
        this instanceof HTMLMediaElement || this instanceof HTMLLinkElement || this instanceof SVGImageElement)) {
      this.__lcSrc = undefined;
      return mapSrc(this, value, (url) => setAttribute.call(this, name, url));
    }
    return setAttribute.call(this, name, value);
  };

  /** A worker the build bundled into the page (build.mjs replaces `new Worker(new URL("./x.ts", import.meta.url))`) */
  window.__lcWorkerUrl = (name) => {
    const key = "worker:" + name;
    if (!blobUrls.has(key)) {
      const code = document.getElementById("lc-worker-" + name).textContent;
      blobUrls.set(key, URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
    }
    return blobUrls.get(key);
  };

  /** Finds the file blocks once the page has been read (the game's script, last in the page, waits for this) */
  window.__lcAssetsReady = new Promise((done) => {
    const index = () => {
      for (const block of document.querySelectorAll('script[type="application/x-lc-file"]')) blocks.set(block.dataset.path, block);
      done();
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", index, { once: true });
    else index();
  });
})();
