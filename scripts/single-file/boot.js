// The single-file build's loader, run before the game's script (scripts/single-file/build.mjs puts it in the page).
// Like Eaglercraft's assets.epk, every file the game would fetch from the site sits inside the page, each in its own
// base64 block (zstd-compressed where that helps); this decodes a file the first time the game asks for it and answers the game's fetch(), <img> and worker requests from it, so the page
// runs from a file:// address with no network. Nothing is fetched from librecorsa.org: a path that is not in the
// archive answers 404.
(() => {
  /** "/surface/asphalt-h.jpg" -> its <script type="application/x-lc-file"> (base64; zstd-compressed when it has data-zstd, the size it decodes to) */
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
      const size = Number(block.dataset.zstd || 0);
      const blob = size
        ? window.__lcZstd.then((zstd) => new Blob([zstd.decode(bytes, size)], { type: mime(path) }))
        : new Blob([bytes], { type: mime(path) });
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
    if (!blocks.has(path)) {
      // fetch-hosted.mjs's recorder only: a file the page lacks comes from its local proxy, which notes it
      if (window.__lcRecord) return realFetch(window.__lcRecord + path, init);
      return new Response("Not in this offline build", { status: 404, statusText: "Not Found" });
    }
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
    if (path !== null && !blocks.has(path) && window.__lcRecord) return set(window.__lcRecord + path);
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

  /**
   * new FontFace(family, "url(/…)") (the cars' baked dashes: simhub-dash/display.ts) reads its URL itself, past
   * fetch(): a bundled font is handed over as its bytes instead. The game runs after the zstd decoder is ready
   */
  let zstdNow = null;
  void window.__lcZstd.then((zstd) => (zstdNow = zstd));
  const RealFontFace = window.FontFace;
  if (RealFontFace) {
    window.FontFace = function FontFace(family, source, descriptors) {
      const url = typeof source === "string" ? /^\s*url\(\s*["']?([^"')]+)["']?\s*\)/.exec(source)?.[1] : undefined;
      const path = url ? pathOf(url) : null;
      const block = path === null ? undefined : blocks.get(path);
      if (block?.textContent) {
        const bytes = Uint8Array.from(atob(block.textContent), (c) => c.charCodeAt(0));
        const size = Number(block.dataset.zstd || 0);
        source = size ? zstdNow.decode(bytes, size) : bytes;
      } else if (path !== null && !block && window.__lcRecord) {
        source = `url(${window.__lcRecord}${path})`;
      }
      return new RealFontFace(family, source, descriptors);
    };
    window.FontFace.prototype = RealFontFace.prototype;
  }

  /**
   * An audio worklet from a blob: URL (the granular engine, the replay clips, DualSense haptics) fails to load on a
   * file:// page, whose origin is opaque; the same script as a data: URL loads
   */
  if (window.AudioWorklet) {
    const addModule = AudioWorklet.prototype.addModule;
    AudioWorklet.prototype.addModule = async function (url, options) {
      if (typeof url === "string" && url.startsWith("blob:")) {
        const code = new Uint8Array(await (await realFetch(url)).arrayBuffer());
        let binary = "";
        for (let i = 0; i < code.length; i += 0x8000) binary += String.fromCharCode(...code.subarray(i, i + 0x8000));
        url = "data:text/javascript;base64," + btoa(binary);
      }
      return addModule.call(this, url, options);
    };
  }

  /** A worker the build bundled into the page (build.mjs replaces `new Worker(new URL("./x.ts", import.meta.url))`) */
  window.__lcWorkerUrl = (name) => {
    const path = "/__lc/worker-" + name + ".js";
    if (!blobUrls.has(path)) blobUrls.set(path, URL.createObjectURL(workerBlobs.get(name)));
    return blobUrls.get(path);
  };
  /** The workers' code, decoded before the game starts (the page makes its workers synchronously) */
  const workerBlobs = new Map();

  /**
   * Finds the file blocks once the page has been read, decodes the workers' code, then runs the game's script, which
   * is a block itself (it compresses to a fifth of its size)
   */
  const index = async () => {
    for (const block of document.querySelectorAll('script[type="application/x-lc-file"]')) blocks.set(block.dataset.path, block);
    for (const path of blocks.keys()) {
      const worker = /^\/__lc\/worker-(.+)\.js$/.exec(path);
      if (worker) workerBlobs.set(worker[1], await blobOf(path));
    }
    const app = document.createElement("script");
    app.src = URL.createObjectURL(await blobOf("/__lc/app.js"));
    document.body.append(app);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => void index(), { once: true });
  else void index();
})();
