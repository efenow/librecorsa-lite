#!/usr/bin/env node
// LibreCorsa as one .html file that runs offline from a file:// address, after Eaglercraft's offline download: the
// game's code, styles, fonts, workers and every file it loads sit inside the page, and nothing is fetched.
//
//   node scripts/single-file/build.mjs [--out dist/librecorsa.html] [--content <dir>]...
//
// - The game (src/) is bundled with esbuild from entry.tsx, without Next.js: next/link and next/dynamic get the shims
//   in shims/, and each `new Worker(new URL("./x.ts", import.meta.url))` becomes a worker bundled into the page.
// - The styles are globals.css through Tailwind, with the fonts inlined.
// - The files are public/'s (less the press kit and home page art), test-content/'s Test Pad and Pontiac, and each
//   --content folder laid out as the site serves it (fetch-hosted.mjs writes one: the hosted cars and circuits). Each
//   file is its own base64 block (zstd-compressed where that helps) in the page, decoded only when the game asks for it (boot.js), so the page
//   needs no more memory than the files in use and no single string comes near a browser's length limit.
import { build } from "esbuild";
import postcss from "postcss";
import tailwind from "@tailwindcss/postcss";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, openSync, writeSync, closeSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync, constants as zlib } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const argv = process.argv.slice(2);
const opt = (name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));
const OUT = resolve(ROOT, opt("--out")[0] ?? "dist/librecorsa.html");
const CONTENT_DIRS = opt("--content").map((d) => resolve(ROOT, d));
const BUILD = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
})();

// ---- The game's code ----

/** process.env as the site's build inlines it, for the one page with everything in it */
const ENV = {
  NODE_ENV: "production",
  NEXT_PUBLIC_SINGLE_FILE: "1",
  NEXT_PUBLIC_BASE_PATH: "",
  NEXT_PUBLIC_BUILD: BUILD,
  // Every hosted car and circuit is listed when the page carries them (--content); none otherwise
  // (--hosted-listed: fetch-hosted.mjs's recorder, which lists them all to fetch them)
  NEXT_PUBLIC_HOSTED_CONTENT: CONTENT_DIRS.length || argv.includes("--hosted-listed") ? "1" : "",
  // The key the sealed hosted models open with, masked as next.config.ts does (docs/HOSTED-CONTENT.md)
  LC_CONTENT_SEAL: await contentSeal(),
};

async function contentSeal() {
  if (!process.env.LIBRECORSA_CONTENT_KEY) return "";
  const { build: b } = await import("esbuild");
  // content-key-mask.ts is TypeScript: bundle it for Node to read
  const out = await b({ entryPoints: [join(ROOT, "src/lib/content-key-mask.ts")], bundle: true, write: false, format: "esm", platform: "node" });
  const mod = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
  return mod.maskContentKeys(process.env.LIBRECORSA_CONTENT_KEY);
}

const define = {
  ...Object.fromEntries(Object.entries(ENV).map(([k, v]) => [`process.env.${k}`, JSON.stringify(v)])),
  // Any other process.env read finds nothing, as in the site's bundle
  "process.env": "{}",
  // A classic script has no import.meta: libraries that resolve a default file beside themselves (KTX2Loader) get the
  // page's address, and the game points them at its own files anyway
  "import.meta.url": "self.location.href",
};

/** One three.js for the bundle and the libraries (next.config.ts says why) */
const THREE = dirname(dirname(fileURLToPath(import.meta.resolve("three"))));
const alias = {
  "@": join(ROOT, "src"),
  "next/link": join(HERE, "shims/next-link.tsx"),
  "next/dynamic": join(HERE, "shims/next-dynamic.tsx"),
  three: join(THREE, "build/three.module.js"),
  "three/webgpu": join(THREE, "build/three.webgpu.js"),
  "three/tsl": join(THREE, "build/three.tsl.js"),
  "three/addons": join(THREE, "examples/jsm"),
  "three/examples/jsm": join(THREE, "examples/jsm"),
};

const common = {
  bundle: true,
  write: false,
  minify: !process.env.LC_NO_MINIFY,
  legalComments: "none",
  target: ["chrome111", "firefox115", "safari16.4"],
  define,
  alias,
  loader: { ".wasm": "binary", ".bin": "binary" },
  // The HUD's CSS modules come out as one stylesheet beside the script (nothing is written: write is false)
  outdir: join(ROOT, "dist/.single-file"),
  jsx: "automatic",
  logLevel: "warning",
  // A page's script ends at "</script": esbuild writes it as "<\/script" inside strings
  supported: { "inline-script": true },
};

const WORKER_RE = /new Worker\(\s*new URL\(\s*["'`]\.\/([\w-]+)\.ts["'`]\s*,\s*import\.meta\.url\s*\)\s*,?/g;
const workers = new Map(); // name -> absolute path

/** Points each `new Worker(new URL("./x.ts", import.meta.url), opts)` at the worker bundled into the page */
const workerPlugin = {
  name: "lc-workers",
  setup(b) {
    b.onLoad({ filter: /\.tsx?$/ }, (args) => {
      if (args.path.includes(`${sep}node_modules${sep}`)) return undefined;
      const source = readFileSync(args.path, "utf8");
      if (!source.includes("import.meta.url")) return undefined;
      const contents = source.replace(WORKER_RE, (_, name) => {
        workers.set(name, join(dirname(args.path), `${name}.ts`));
        // A classic worker: the page's bundle of it is one script, not a module
        return `new Worker(window.__lcWorkerUrl(${JSON.stringify(name)}),`;
      });
      return { contents: contents.replace(/,\s*\{\s*type:\s*"module",/g, ", {"), loader: extname(args.path).slice(1) };
    });
  },
};

console.log("Bundling the game…");
const app = await build({ ...common, entryPoints: [join(HERE, "entry.tsx")], format: "iife", plugins: [workerPlugin] });
const workerCode = new Map();
for (const [name, path] of workers) {
  const out = await build({ ...common, entryPoints: [path], format: "iife", plugins: [workerPlugin] });
  workerCode.set(name, out.outputFiles.find((f) => f.path.endsWith(".js")).text);
}
const appJs = app.outputFiles.find((f) => f.path.endsWith(".js")).text;
// For fetch-hosted.mjs, which reads the file paths the code names
mkdirSync(join(ROOT, "dist/.single-file"), { recursive: true });
writeFileSync(join(ROOT, "dist/.single-file/app.js"), appJs);
const moduleCss = app.outputFiles.filter((f) => f.path.endsWith(".css")).map((f) => f.text).join("\n");

// ---- Styles and fonts ----

console.log("Building the styles…");
const cssSource = readFileSync(join(ROOT, "src/app/globals.css"), "utf8");
const css = await postcss([tailwind({ base: ROOT })]).process(cssSource, { from: join(ROOT, "src/app/globals.css") });
const fontUrl = (file) => `url(data:font/woff2;base64,${readFileSync(join(ROOT, "src/app/fonts", file)).toString("base64")})`;
const inlineUrls = (text) => text.replace(/url\(["']?\.\/fonts\/([^"')]+)["']?\)/g, (_, file) => fontUrl(file));
// What next/font/local writes for layout.tsx's three faces
const FONT_FACES = `
@font-face{font-family:"LC Geist";src:${fontUrl("geist-variable.woff2")} format("woff2");font-weight:100 900;font-display:swap}
@font-face{font-family:"LC Geist Mono";src:${fontUrl("geist-mono-variable.woff2")} format("woff2");font-weight:100 900;font-display:swap}
${[600, 700].flatMap((w) => ["normal", "italic"].map((s) => `@font-face{font-family:"LC Chakra";src:${fontUrl(`chakra-petch-${w}-${s}.woff2`)} format("woff2");font-weight:${w};font-style:${s};font-display:swap}`)).join("\n")}
:root{--font-geist:"LC Geist";--font-geist-mono:"LC Geist Mono";--font-chakra:"LC Chakra"}`;
const allCss = FONT_FACES + inlineUrls(css.css) + moduleCss;

// ---- The files ----

/** public/ files the game loads; the rest is the site's (press kit, home page, its service worker) */
const PUBLIC_SKIP = /^(press|home|tracks)\/|^(_headers|sw\.js|favicon\.ico)$/;
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name.startsWith(".") ? [] : e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
const files = new Map(); // URL path -> absolute file
const add = (dir, prefix, skip) => {
  if (!existsSync(dir)) return;
  for (const file of walk(dir)) {
    const rel = relative(dir, file).split(sep).join("/");
    if (skip?.test(rel) || rel.endsWith(".part") || /(^|\/)(README|LICENSE)\.md$/.test(rel)) continue;
    files.set(`${prefix}/${rel}`, file);
  }
};
add(join(ROOT, "public"), "", PUBLIC_SKIP);
// The Test Pad as the dev server serves it (scripts/lib/dev-test-content.ts), the Pontiac as a folder mod package
add(join(ROOT, "test-content/tracks/test_pad"), "/tracks/test_pad");
const packages = [];
for (const dir of walk(join(ROOT, "test-content/cars")).filter((f) => f.endsWith(`${sep}mod.json`)).map(dirname)) {
  const id = JSON.parse(readFileSync(join(dir, "mod.json"), "utf8")).id;
  packages.push({ id });
  add(dir, `/mods/${id}`);
}
for (const dir of CONTENT_DIRS) add(dir, "");
const generated = new Map([
  ["/mods/_index.json", Buffer.from(JSON.stringify({ packages }))],
  // The game's script and its workers', as files too: boot.js decodes and runs them
  ["/__lc/app.js", Buffer.from(appJs)],
  ...[...workerCode].map(([name, code]) => [`/__lc/worker-${name}.js`, Buffer.from(code)]),
]);

// Formats that are compressed already gain nothing from zstd but time
const STORED = /\.(webp|jpg|jpeg|png|ogg|mp3|mp4|woff2|ktx2|zip)$/i;

// ---- The page ----

console.log(`Writing ${relative(ROOT, OUT)}…`);
mkdirSync(dirname(OUT), { recursive: true });
const fd = openSync(OUT, "w");
const put = (s) => writeSync(fd, s);
// The zstd decoder three.js carries for KTX2 (a wasm module inlined in its script), for boot.js
const zstd = await build({
  ...common,
  stdin: {
    contents: `import { ZSTDDecoder } from "three/examples/jsm/libs/zstddec.module.js";
      window.__lcZstd = (async () => { const d = new ZSTDDecoder(); await d.init(); return d; })();`,
    resolveDir: ROOT,
  },
  format: "iife",
});
const boot = zstd.outputFiles.find((f) => f.path.endsWith(".js")).text + readFileSync(join(HERE, "boot.js"), "utf8");
put(`<!DOCTYPE html>
<html lang="en" class="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#08090D">
<meta name="color-scheme" content="dark">
${BUILD ? `<meta name="lc-build" content="${BUILD}">` : ""}
<title>LibreCorsa</title>
<link rel="icon" href="data:image/svg+xml;base64,${readFileSync(join(ROOT, "public/branding/librecorsa-mark.svg")).toString("base64")}">
<style>${allCss.replace(/<\/style/gi, "<\\/style")}</style>
</head>
<body class="bg-lc-void text-lc-chalk antialiased">
<!-- LibreCorsa, https://github.com/librecorsa/librecorsa: AGPL-3.0-or-later. Its cars and circuits keep their own
     licences (CREDITS.md). -->
<div id="lc-root"></div>
`);
let total = 0;
const putFile = (path, bytes) => {
  // zstd at its highest ordinary level; kept only where it saves something
  const packed = STORED.test(path) ? bytes : zstdCompressSync(bytes, { params: { [zlib.ZSTD_c_compressionLevel]: 19 } });
  const z = packed.length < bytes.length * 0.97;
  const body = z ? packed : bytes;
  total += body.length;
  // The path is HTML-escaped where it could close the attribute; base64 has no characters that need it
  put(`<script type="application/x-lc-file" data-path="${path.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"${z ? ` data-zstd="${bytes.length}"` : ""}>`);
  put(body.toString("base64"));
  put("</script>\n");
};
for (const [path, bytes] of generated) putFile(path, bytes);
for (const [path, file] of [...files].sort()) putFile(path, readFileSync(file));
if (/<\/script/i.test(boot)) throw new Error('boot.js holds "</script"');
put(`<script>${boot}</script>\n</body>\n</html>\n`);
closeSync(fd);
const size = statSync(OUT).size;
console.log(
  `${relative(ROOT, OUT)}: ${(size / 1e6).toFixed(1)} MB (${files.size + generated.size} files, ${(total / 1e6).toFixed(1)} MB packed; ` +
    `code ${(appJs.length / 1e6).toFixed(1)} MB, ${workerCode.size} workers)`,
);
