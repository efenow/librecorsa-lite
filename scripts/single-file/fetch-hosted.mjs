#!/usr/bin/env node
// Downloads every hosted car and circuit from librecorsa.org into dist/hosted/raw/, laid out as the site serves them,
// for build.mjs to put inside the single-file page (after compress-hosted.mjs). This is the only step that uses the
// network; the page it feeds never does.
//
//   node scripts/single-file/fetch-hosted.mjs [--only <car or circuit id>,...] [--skip-record]
//   node scripts/single-file/fetch-hosted.mjs --from-list    only the files hosted-files.json lists (CI: no browser)
//
// The files found are written to hosted-files.json beside this script, which is kept in git.
//
// The site has no listing of its files, so they are found the way the game finds them:
// 1. The game's own registries (car-registry.ts, track-registry.ts with every hosted id listed) give the cars, their
//    liveries and the circuits.
// 2. The single-file page is opened in Chromium with each circuit, then each car (and each livery that brings its own
//    body or sound), and driven for a moment; every file it asks for and lacks goes through a local proxy that fetches
//    it from the site and keeps it (boot.js `__lcRecord`).
// 3. A livery's files are named by its body (the GLB's skinMaps), so each livery folder is tried with the file names
//    the recorded ones of its car used. Music and venue art are tried by name. A file the site doesn't have is skipped.
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadRegistry, rebuiltFile, venueFiles } from "./registry.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../..");
const ORIGIN = "https://librecorsa.org";
const RAW = join(ROOT, "dist/hosted/raw");
const RECORDED = join(HERE, "hosted-files.json");
const argv = process.argv.slice(2);
const only = new Set((argv[argv.indexOf("--only") + 1] ?? "").split(",").filter((s) => argv.includes("--only") && s));
/** How long the page must ask for nothing before a step is done, and the most a step may take (ms) */
const IDLE_MS = 6000;
const STEP_MAX_MS = 180_000;
const PARALLEL = 12;

// ---- 1. The registries ----

const { cars, tracks, venues, rebuilt } = await loadRegistry();
const wanted = (id) => only.size === 0 || only.has(id);
console.log(`${cars.length} cars, ${tracks.length} circuits in the registries`);

// ---- The proxy: a file is fetched from the site once and kept ----

const known = new Set(existsSync(RECORDED) ? JSON.parse(readFileSync(RECORDED, "utf8")) : []);

const missing = new Set();
let lastAsked = Date.now();

/** A hosted file into RAW (once); false when the site has no such file */
async function fetchFile(path) {
  if (!/^\/[\w./%-]+$/.test(path) || path.includes("..")) return false;
  const dest = join(RAW, decodeURIComponent(path));
  if (existsSync(dest)) return true;
  if (missing.has(path)) return false;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(ORIGIN + path);
      if (res.status === 404 || (res.headers.get("content-type") ?? "").startsWith("text/html")) {
        await res.body?.cancel();
        missing.add(path);
        return false;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = Buffer.from(await res.arrayBuffer());
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest + ".part", body);
      renameSync(dest + ".part", dest);
      return true;
    } catch (err) {
      if (attempt >= 3) {
        console.warn(`  ${path}: ${err instanceof Error ? err.message : err}`);
        return false;
      }
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
}

if (argv.includes("--from-list")) {
  const queue = [...known];
  let failed = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let path; (path = queue.shift()); ) if (!(await fetchFile(path))) (failed++, console.warn(`  not on the site: ${path}`));
  }));
  console.log(`${known.size - failed} of ${known.size} listed files in ${RAW}`);
  process.exit(0);
}

/** Only the site's content: not its API, pages or accounts */
const CONTENT = /^\/(cars|tracks|lc26|gt3|music|audio|ai|surface|sky|basis|branding|drivers-art|scenery)\//;

const server = createServer(async (req, res) => {
  const path = decodeURI((req.url ?? "/").split("?")[0]);
  lastAsked = Date.now();
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "X-File-Size, Content-Length" };
  if (!CONTENT.test(path) || !(await fetchFile(path))) {
    res.writeHead(404, cors).end();
    return;
  }
  if (!known.has(path)) {
    known.add(path);
    console.log(`  + ${path}`);
  }
  const body = readFileSync(join(RAW, path));
  res.writeHead(200, { ...cors, "Content-Length": body.length, "X-File-Size": body.length });
  res.end(req.method === "HEAD" ? undefined : body);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const PROXY = `http://127.0.0.1:${server.address().port}`;

// ---- 2. The recording ----

if (!argv.includes("--skip-record")) {
  const page = join(ROOT, "dist/.record.html");
  mkdirSync(RAW, { recursive: true });
  const made = spawnSync(process.execPath, [join(HERE, "build.mjs"), "--out", page, "--hosted-listed"], { cwd: ROOT, stdio: "inherit" });
  if (made.status !== 0) process.exit(made.status ?? 1);

  // The project's playwright-core, with a browser from `npx playwright install chromium` or LC_CHROMIUM's path
  const require = createRequire(import.meta.url);
  const { chromium } = (() => {
    try {
      return require("playwright");
    } catch {
      return require("playwright-core");
    }
  })();
  const browser = await chromium.launch({ executablePath: process.env.LC_CHROMIUM || undefined, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--autoplay-policy=no-user-gesture-required"] });

  /** Opens the page with `query` (and the liveries in `skins`), waits for its files, starts a drive, waits again */
  async function record(label, query, skins = {}) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await context.addInitScript(
      ([proxy, skinsJson]) => {
        window.__lcRecord = proxy;
        localStorage.setItem("librecorsa.carSkins", skinsJson);
        // Past the first start's setup questions (player-settings.ts ONBOARDED_STORAGE_KEY), so Enter drives
        localStorage.setItem("bugesera.onboarded", "1");
      },
      [PROXY, JSON.stringify(skins)],
    );
    const tab = await context.newPage();
    const before = known.size;
    const settle = async () => {
      const start = Date.now();
      lastAsked = Date.now();
      while (Date.now() - lastAsked < IDLE_MS && Date.now() - start < STEP_MAX_MS) await tab.waitForTimeout(1000);
    };
    try {
      await tab.goto(pathToFileURL(page).href + query);
      await settle();
      // Sounds start on the first key press; Enter starts the quick drive (the cockpit, the start lights, the AI files)
      await tab.keyboard.press("Shift");
      await tab.keyboard.press("Enter");
      await settle();
      // Every camera, the cockpit's model among them
      for (let i = 0; i < 6; i++) await tab.keyboard.press("KeyC");
      await settle();
    } catch (err) {
      console.warn(`  ${label}: ${err instanceof Error ? err.message : err}`);
    }
    await context.close();
    writeFileSync(RECORDED, JSON.stringify([...known].sort(), null, 1));
    console.log(`${label}: ${known.size - before} new files (${known.size} in all)`);
  }

  for (const track of tracks.filter((t) => wanted(t.id))) await record(`circuit ${track.id}`, `?track=${encodeURIComponent(track.id)}&car=amg-gt3`);
  for (const car of cars.filter((c) => wanted(c.id))) {
    await record(`car ${car.id}`, `?track=test_pad&car=${encodeURIComponent(car.id)}`);
    // A livery that brings its own body or sound (the F1 2007 teams), and the first that brings its own files
    const own = (car.skins ?? []).filter((s, i) => i > 0 && (s.modelUrl || s.sound));
    const painted = (car.skins ?? []).find((s, i) => i > 0 && !s.procedural && !s.useModelPaint && !s.atlas);
    for (const skin of [...own, ...(painted && !own.includes(painted) ? [painted] : [])]) {
      await record(`car ${car.id} livery ${skin.id}`, `?track=test_pad&car=${encodeURIComponent(car.id)}`, { [car.id]: skin.id });
    }
  }
  await browser.close();
}

// ---- 3. What the recording can't reach: every livery, music, venue art ----

const tries = new Set();
const strings = (v) => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(strings) : v && typeof v === "object" ? Object.values(v).flatMap(strings) : []);
for (const s of strings({ cars, tracks })) if (/^\/(cars|tracks|lc26|gt3|music)\/[\w./-]+\.\w+$/.test(s)) tries.add(s);
// The files the game's code names outright (cockpits, shared tyre art); build.mjs leaves the code beside the page
const code = join(ROOT, "dist/.single-file/app.js");
if (existsSync(code) && only.size === 0) {
  for (const [, p] of readFileSync(code, "utf8").matchAll(/["'`](\/(?:cars|tracks|lc26|gt3|music)\/[\w./-]+\.(?:glb|json|webp|png|jpg|ktx2|ogg|wav|mp3|bin))["'`]/g)) tries.add(p);
}
for (const car of cars.filter((c) => wanted(c.id))) {
  const dir = `/cars/${car.id}/skins/`;
  // The file names its recorded liveries used
  const names = new Set(["thumb.webp"]);
  for (const path of known) if (path.startsWith(dir)) names.add(path.slice(path.lastIndexOf("/") + 1));
  for (const skin of car.skins ?? []) {
    if (skin.atlas) tries.add(skin.atlas);
    if (skin.procedural) continue;
    const base = skin.baseUrl ?? `${dir}${skin.id}/`;
    for (const name of skin.files ?? names) tries.add(base.replace(/\/?$/, "/") + name);
    tries.add(`${base.replace(/\/?$/, "/")}thumb.webp`);
  }
}
// Both builds of each venue's pair: the recorder's software GPU loads the KTX2 one
for (const venue of venues.filter((v) => v.layouts.some(wanted))) for (const b of [venue.build, venue.ktx2Build].filter(Boolean)) for (const f of venueFiles(venue, b)) tries.add(f);
for (const m of rebuilt) tries.add(rebuiltFile(m));
for (const track of tracks.filter((t) => wanted(t.id))) {
  tries.add(`/music/${track.id}.mp3`);
  for (const w of [960, 1600]) tries.add(`/tracks/${track.id}/hero-${w}.webp`);
}
/** The site paths a fetched JSON file names (a circuit's models in its track_data.json, a sound bank's files) */
const named = (path) => {
  if (!path.endsWith(".json")) return [];
  try {
    const dir = path.slice(0, path.lastIndexOf("/") + 1);
    return strings(JSON.parse(readFileSync(join(RAW, path), "utf8")))
      .filter((s) => /^[\w./-]+\.(glb|json|webp|png|jpg|ktx2|ogg|wav|mp3|bin|woff2|woff|ttf|otf)$/.test(s) && !s.includes(".."))
      .map((s) => (s.startsWith("/") ? s : dir + s));
  } catch {
    return [];
  }
};
for (const path of known) for (const p of named(path)) tries.add(p);
const queue = [...tries].filter((p) => !known.has(p));
console.log(`Trying ${queue.length} more files by name…`);
let found = 0;
await Promise.all(
  Array.from({ length: PARALLEL }, async () => {
    for (let path; (path = queue.shift()); ) {
      if (await fetchFile(path)) {
        known.add(path);
        found++;
        for (const p of named(path)) if (!known.has(p) && !tries.has(p)) (tries.add(p), queue.push(p));
      }
    }
  }),
);
writeFileSync(RECORDED, JSON.stringify([...known].sort(), null, 1));
server.close();
console.log(`${found} found by name; ${known.size} hosted files in ${RAW}`);
