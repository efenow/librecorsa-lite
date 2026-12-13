#!/usr/bin/env node
// Shrinks the hosted files fetch-hosted.mjs downloaded (dist/hosted/raw/) into dist/hosted/packed/, for build.mjs's
// --content. Every file keeps its path, so the game asks for it as before; what changes is how it is stored:
//
// - GLB: each texture re-encoded as WebP (EXT_texture_webp), no larger than MAX_TEXTURE_CAR / MAX_TEXTURE_TRACK px.
//   Geometry, names, extras and the meshopt compression the files already have stay as they are (the circuits' physics
//   meshes are read from them: scripts/tracks/compress-track-glb.mjs). A sealed model (docs/HOSTED-CONTENT.md) is
//   opened, shrunk and sealed again when LIBRECORSA_CONTENT_KEY is set; without the key it is copied unchanged.
// - Images (liveries, art): WebP no larger than MAX_IMAGE px, whatever their name says (browsers read the bytes).
// - Sounds: Ogg Vorbis at a low quality, WAV included (the game decodes with decodeAudioData, which reads the bytes);
//   music as low-rate MP3.
//
//   node scripts/single-file/compress-hosted.mjs [--force]
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS, EXTTextureWebP } from "@gltf-transform/extensions";
import { MeshoptDecoder, MeshoptEncoder } from "meshoptimizer";
import sharp from "sharp";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, renameSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isSealed, loadContentKeys, open, seal } from "../lib/content-seal.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RAW = join(ROOT, "dist/hosted/raw");
const PACKED = join(ROOT, "dist/hosted/packed");
const FORCE = process.argv.includes("--force");
const MAX_TEXTURE_CAR = 1024;
const MAX_TEXTURE_TRACK = 2048;
const MAX_IMAGE = 1024;
const WEBP = { quality: 72, effort: 6, smartSubsample: true };
const PARALLEL = Math.max(1, Math.min(8, cpus().length));

const keys = (() => {
  try {
    return loadContentKeys().keys;
  } catch {
    return [];
  }
})();

await MeshoptDecoder.ready;
await MeshoptEncoder.ready;
const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ "meshopt.decoder": MeshoptDecoder, "meshopt.encoder": MeshoptEncoder });

async function shrinkGlb(bytes, maxSize) {
  const doc = await io.readBinary(new Uint8Array(bytes));
  let changed = false;
  for (const texture of doc.getRoot().listTextures()) {
    const image = texture.getImage();
    // KTX2 (phone models) is GPU-compressed already
    if (!image || !/^image\/(png|jpeg|webp)$/.test(texture.getMimeType())) continue;
    const meta = await sharp(image).metadata();
    const out = await sharp(image)
      .resize({ width: maxSize, height: maxSize, fit: "inside", withoutEnlargement: true })
      .webp({ ...WEBP, alphaQuality: 80, lossless: false })
      .toBuffer();
    if (out.length >= image.length && (meta.width ?? 0) <= maxSize && (meta.height ?? 0) <= maxSize) continue;
    texture.setImage(out).setMimeType("image/webp");
    changed = true;
  }
  if (!changed) return bytes;
  doc.createExtension(EXTTextureWebP).setRequired(true);
  return Buffer.from(await io.writeBinary(doc));
}

async function shrink(path, bytes) {
  const ext = extname(path).toLowerCase();
  if (ext === ".glb") {
    const max = path.startsWith("/tracks/") ? MAX_TEXTURE_TRACK : MAX_TEXTURE_CAR;
    if (!isSealed(bytes)) return shrinkGlb(bytes, max);
    if (!keys.length) return bytes;
    return seal(await shrinkGlb(open(bytes, keys), max), keys[0]);
  }
  if (/\.(png|jpe?g|webp)$/.test(ext)) {
    const out = await sharp(bytes).resize({ width: MAX_IMAGE, height: MAX_IMAGE, fit: "inside", withoutEnlargement: true }).webp(WEBP).toBuffer();
    return out.length < bytes.length ? out : bytes;
  }
  if (ext === ".ogg" || ext === ".wav") {
    // Same rate and channels, so the banks' loop lengths stay; Vorbis rather than Opus keeps the sample count exact
    const out = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-c:a", "libvorbis", "-q:a", "1", "-f", "ogg", "pipe:1"], { input: bytes, maxBuffer: 1 << 30 });
    return out.length < bytes.length ? out : bytes;
  }
  if (ext === ".mp3") {
    const out = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-c:a", "libmp3lame", "-b:a", "64k", "-ac", "1", "-f", "mp3", "pipe:1"], { input: bytes, maxBuffer: 1 << 30 });
    return out.length < bytes.length ? out : bytes;
  }
  return bytes;
}

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".part") ? [] : [join(dir, e.name)]));
const queue = walk(RAW);
let before = 0;
let after = 0;
let sealedKept = 0;
await Promise.all(
  Array.from({ length: PARALLEL }, async () => {
    for (let file; (file = queue.shift()); ) {
      const path = "/" + relative(RAW, file).split(sep).join("/");
      const dest = join(PACKED, relative(RAW, file));
      before += statSync(file).size;
      if (!FORCE && existsSync(dest) && statSync(dest).mtimeMs >= statSync(file).mtimeMs) {
        after += statSync(dest).size;
        continue;
      }
      const bytes = readFileSync(file);
      let out = bytes;
      try {
        out = await shrink(path, bytes);
      } catch (err) {
        console.warn(`${path}: kept as it is (${err instanceof Error ? err.message : err})`);
      }
      if (out === bytes && isSealed(bytes)) sealedKept++;
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest + ".part", out);
      renameSync(dest + ".part", dest);
      after += out.length;
      if (out.length < bytes.length * 0.9 && bytes.length > 1e6) console.log(`${path}: ${(bytes.length / 1e6).toFixed(1)} → ${(out.length / 1e6).toFixed(1)} MB`);
    }
  }),
);
console.log(`dist/hosted/packed: ${(before / 1e6).toFixed(0)} → ${(after / 1e6).toFixed(0)} MB`);
if (sealedKept) console.log(`${sealedKept} sealed models copied unchanged: set LIBRECORSA_CONTENT_KEY to shrink them (and open them in the game)`);
