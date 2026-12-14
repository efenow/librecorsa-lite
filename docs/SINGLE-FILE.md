# Single-file offline build

LibreCorsa can be built as one `.html` file that runs with no server and no network: open it from disk
(`file://`) in Chrome, Edge or Firefox. Like Eaglercraft's offline download, the page holds the game's code, styles,
fonts, workers and every file it loads. Nothing is fetched at run time.

```bash
npm run single-file          # the game, public/ and test-content/ only (about 17 MB)
npm run single-file:full     # every hosted car and circuit too (about 1.1 GB)
npm run single-file:lite     # every hosted car and circuit at low quality
```

The first two write `dist/librecorsa.html`, the lite build `dist/librecorsa-lite.html`. The **Release single-file
builds** workflow (`.github/workflows/release-single-file.yml`, started from the Actions tab) builds the full and lite
pages and publishes each as a GitHub release. It fetches the hosted files listed in
`scripts/single-file/hosted-files.json`, so it needs no browser. Run `npm run single-file:fetch` on a machine with
Chromium to rewrite that list after the site's cars or circuits change.

## How it works

| File | What it does |
| :-- | :-- |
| `scripts/single-file/build.mjs` | Bundles `entry.tsx` (what `src/app/layout.tsx` and `src/app/play/page.tsx` render) with esbuild, without Next.js. `next/link` and `next/dynamic` get the shims in `shims/`. Each `new Worker(new URL("./x.ts", import.meta.url))` becomes a worker bundled into the page. Tailwind builds `globals.css` with the fonts inlined. Every file goes into the page as its own base64 `<script type="application/x-lc-file">` block, zstd-compressed (level 19) where that helps. The game's script and its workers' are such blocks too. |
| `scripts/single-file/boot.js` | Runs first. It indexes the blocks, decodes the game's script and runs it, and answers the game's `fetch()`, `<img src>` and worker requests from the blocks. A block is decoded on first use (three.js's `zstddec`) and its text dropped, so no single string comes near a browser's length limit. Any path that is not in the page answers 404. |
| `scripts/single-file/fetch-hosted.mjs` | Downloads the hosted cars and circuits into `dist/hosted/raw/`. The site has no file listing, so the files are found the way the game finds them: from its registries (`registry.mjs`), and from a recorded run of each circuit and car in headless Chromium, which drives and cycles every camera. In that run, files the page lacks go through a local proxy to librecorsa.org. Then come livery folders, track data, sound manifests and the paths the code names. This is the only step that uses the network. |
| `scripts/single-file/compress-hosted.mjs --lite` | Writes `dist/hosted/lite/` for the lite page, in the style of Eaglercraft's low settings. Textures are at most 256 px on cars and 512 px on circuits (WebP quality 45). Visual meshes keep about a tenth of their triangles (circuits by meshopt's sloppy simplifier, which ignores seams); physics meshes keep every one, so cars drive as in the full build. Sound is mono 20 kbit/s Opus (Ogg) and music 32 kbit/s. Venues use each layout's full GLB, because the shared pair points into one file by texture index, which a rewrite renumbers. Sealed models are left out without the key, since the game draws the same stand-ins for a missing model. |
| `scripts/single-file/compress-hosted.mjs` | Writes `dist/hosted/packed/`. GLB images are re-encoded as WebP (cars at most 1024 px, circuits at most 2048 px) in place, so every index, extension and meshopt stream keeps its bytes. Loose images become WebP of at most 1024 px. Sounds become low-rate Vorbis and music 64 kbit/s MP3. Each circuit is kept in one form: its KTX2 conversions, the full GLBs of venue layouts, and models replaced by a rebuild are left out, and the game falls back from them by design. |

`NEXT_PUBLIC_SINGLE_FILE=1` turns on the Test Pad and the bundled mod package (`test-content/`). It also turns off the
service worker, which a `file://` page cannot register.

## Limits

- **Sealed models.** Some hosted GLBs are sealed (docs/HOSTED-CONTENT.md). Without `LIBRECORSA_CONTENT_KEY` they go
  into the page unchanged and the game draws stand-ins for them. With the key, `compress-hosted.mjs` opens them,
  shrinks them and seals them again, and `build.mjs` embeds the masked key the way `next.config.ts` does.
- **Size.** The full page is about 1.1 GB. Chrome opens it in a few seconds; the game then holds only the files in use.
- **Online features.** Accounts, multiplayer, lap boards and the mod catalogue need the site, so they do not work
  from a file.
- **Licences.** The hosted cars and circuits keep their own licences (CREDITS.md). Several are "used with
  permission", so check those before you hand a full page to anyone else.
