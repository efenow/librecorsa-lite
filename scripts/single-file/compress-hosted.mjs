#!/usr/bin/env node
// Shrinks the hosted files fetch-hosted.mjs downloaded (dist/hosted/raw/) into dist/hosted/packed/, for build.mjs's
// --content. Every file keeps its path, so the game asks for it as before; what changes is how it is stored:
//
// - GLB: each embedded image re-encoded as WebP, no larger than MAX_TEXTURE_CAR / MAX_TEXTURE_TRACK px, in place
//   (shrinkGlb). Geometry, indices, names, extras and the files' meshopt compression stay byte for byte (the circuits'
//   physics meshes are read from them: scripts/tracks/compress-track-glb.mjs). A sealed model (docs/HOSTED-CONTENT.md) is
//   opened, shrunk and sealed again when LIBRECORSA_CONTENT_KEY is set; without the key it is copied unchanged.
// - Images (liveries, art): WebP no larger than MAX_IMAGE px, whatever their name says (browsers read the bytes).
// - Sounds: Ogg Vorbis at a low quality, WAV included (the game decodes with decodeAudioData, which reads the bytes);
//   music as low-rate MP3.
// - Left out: a circuit's second and third forms (registry.mjs `redundantFiles`): its KTX2 conversion and, at a venue
//   with a shared model, each layout's full GLB. The game falls back from them to the WebP models kept here.
//
// --lite writes dist/hosted/lite/ instead, for a page a tenth the size, as Eaglercraft's low settings do: textures at
// most 256 px on cars and 512 px on circuits, visual meshes cut to a tenth of their triangles (physics meshes
// untouched: scripts/tracks/physics-nodes.mjs), mono 20 kbit/s Opus sound and 32 kbit/s music. A venue's layouts keep their
// full GLBs rather than its shared pair (the pair points into one file by index, which a rewrite would break), and
// sealed models are left out: without the key the game draws the same stand-ins for a missing model.
//
//   node scripts/single-file/compress-hosted.mjs [--lite] [--force]
import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS, EXTMeshoptCompression } from "@gltf-transform/extensions";
import { compactPrimitive, simplifyPrimitive } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from "meshoptimizer";
import sharp from "sharp";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isSealed, loadContentKeys, open, seal, SEAL_MAGIC } from "../lib/content-seal.mjs";
import { collectPhysicsMeshes, loadBarrierNames } from "../tracks/physics-nodes.mjs";
import { loadRegistry, redundantFiles, venueFiles } from "./registry.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RAW = join(ROOT, "dist/hosted/raw");
const LITE = process.argv.includes("--lite");
const PACKED = join(ROOT, LITE ? "dist/hosted/lite" : "dist/hosted/packed");
const FORCE = process.argv.includes("--force");
const MAX_TEXTURE_CAR = LITE ? 256 : 1024;
const MAX_TEXTURE_TRACK = LITE ? 512 : 2048;
const MAX_IMAGE = LITE ? 256 : 1024;
const WEBP = { quality: LITE ? 45 : 72, effort: 6, smartSubsample: true };
/** --lite: the share of a visual mesh's triangles kept, and the error allowed (of the mesh's size) */
const LITE_RATIO = 0.1;
const LITE_ERROR = 0.02;
// Lite: Opus, whose headers are a few bytes where Vorbis's run to 4 KB (the engine banks are thousands of short files)
const VORBIS = LITE ? ["-c:a", "libopus", "-b:a", "20k", "-ac", "1"] : ["-c:a", "libvorbis", "-q:a", "1"];
const MP3 = LITE ? ["-b:a", "32k", "-ar", "22050"] : ["-b:a", "64k"];
const PARALLEL = Math.max(1, Math.min(8, cpus().length));

const keys = (() => {
  try {
    return loadContentKeys().keys;
  } catch {
    return [];
  }
})();

/**
 * A GLB with each embedded PNG, JPEG or WebP image re-encoded as WebP no larger than `maxSize`, and nothing else
 * changed: the JSON keeps every index (a venue's layout files point into its shared file by index: venue-model.ts),
 * every extension and extra, and each buffer range other than the images (meshopt streams included) keeps its bytes;
 * only offsets move to close up the binary chunk.
 */
async function shrinkGlb(bytes, maxSize) {
  if (bytes.readUInt32LE(0) !== 0x46546c67) return bytes;
  const jsonLength = bytes.readUInt32LE(12);
  const json = JSON.parse(bytes.subarray(20, 20 + jsonLength).toString("utf8"));
  const binStart = 20 + jsonLength + 8;
  if (binStart > bytes.length || bytes.readUInt32LE(20 + jsonLength + 4) !== 0x004e4942) return bytes;
  const bin = bytes.subarray(binStart, binStart + bytes.readUInt32LE(20 + jsonLength));
  const views = json.bufferViews ?? [];
  // Each range of the binary chunk something points at: buffer views of buffer 0, and meshopt's compressed streams
  const refs = [];
  views.forEach((v, i) => {
    if ((v.buffer ?? 0) === 0 && v.byteLength) refs.push({ owner: v, start: v.byteOffset ?? 0, end: (v.byteOffset ?? 0) + v.byteLength, view: i });
    const m = v.extensions?.EXT_meshopt_compression;
    if (m && (m.buffer ?? 0) === 0) refs.push({ owner: m, start: m.byteOffset ?? 0, end: (m.byteOffset ?? 0) + m.byteLength });
  });
  // New bytes for the views that hold a shrinkable image
  const replaced = new Map();
  for (const image of json.images ?? []) {
    if (image.bufferView === undefined || !/^image\/(png|jpeg|webp)$/.test(image.mimeType ?? "")) continue;
    const v = views[image.bufferView];
    if ((v.buffer ?? 0) !== 0 || replaced.has(image.bufferView)) continue;
    const source = bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength);
    const meta = await sharp(source).metadata();
    const out = await sharp(source)
      .resize({ width: maxSize, height: maxSize, fit: "inside", withoutEnlargement: true })
      .webp({ ...WEBP, alphaQuality: 80 })
      .toBuffer();
    const smaller = (meta.width ?? 0) > maxSize || (meta.height ?? 0) > maxSize || out.length < source.length;
    if (!smaller) continue;
    replaced.set(image.bufferView, out);
    image.mimeType = "image/webp";
  }
  if (replaced.size === 0) return bytes;
  // Lay the ranges out again in their order, an image's at its new length; ranges that overlap move as one block
  refs.sort((a, b) => a.start - b.start || b.end - a.end);
  const chunks = [];
  let at = 0;
  for (let i = 0; i < refs.length; ) {
    let end = refs[i].end;
    let j = i + 1;
    while (j < refs.length && refs[j].start < end) end = Math.max(end, refs[j++].end);
    const group = refs.slice(i, j);
    at = Math.ceil(at / 16) * 16;
    const image = group.length === 1 && group[0].view !== undefined ? replaced.get(group[0].view) : undefined;
    const data = image ?? bin.subarray(group[0].start, end);
    for (const r of group) {
      r.owner.byteOffset = at + (r.start - group[0].start);
      if (image) r.owner.byteLength = image.length;
    }
    chunks.push({ at, data });
    at += data.length;
    i = j;
  }
  const newBin = Buffer.alloc(Math.ceil(at / 4) * 4);
  for (const c of chunks) Buffer.from(c.data.buffer, c.data.byteOffset, c.data.length).copy(newBin, c.at);
  json.buffers[0].byteLength = newBin.length;
  let jsonBytes = Buffer.from(JSON.stringify(json), "utf8");
  jsonBytes = Buffer.concat([jsonBytes, Buffer.alloc((4 - (jsonBytes.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(20);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonBytes.length + 8 + newBin.length, 8);
  header.writeUInt32LE(jsonBytes.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(newBin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonBytes, binHeader, newBin]);
}

await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready, MeshoptSimplifier.ready]);
const io = new NodeIO()
  .registerExtensions(ALL_EXTENSIONS)
  .registerDependencies({ "meshopt.decoder": MeshoptDecoder, "meshopt.encoder": MeshoptEncoder });

/**
 * --lite: a circuit's visual mesh cut to LITE_RATIO of its triangles regardless of its UV and normal seams, which stop
 * the careful simplifier at about half (meshopt's sloppy simplifier). Scenery seen at speed takes it; a car's body
 * keeps the careful one
 */
function sloppy(prim) {
  const indices = prim.getIndices();
  const position = prim.getAttribute("POSITION");
  const points = new Float32Array(position.getCount() * 3);
  const p = [0, 0, 0];
  for (let i = 0; i < position.getCount(); i++) points.set(position.getElement(i, p), i * 3);
  const target = Math.max(3, Math.floor((indices.getCount() * LITE_RATIO) / 3) * 3);
  const [kept] = MeshoptSimplifier.simplifySloppy(Uint32Array.from(indices.getArray()), points, 3, null, target, LITE_ERROR);
  indices.setArray(position.getCount() > 65535 ? kept : Uint16Array.from(kept));
  compactPrimitive(prim);
}

/**
 * --lite: a GLB with each visual mesh simplified, meshopt-compressed again. Physics meshes (and morphing or skinned
 * ones) keep every triangle. `file` is its place in RAW, beside its circuit's track_data.json (the barriers it names)
 */
async function simplifyGlb(bytes, file) {
  const doc = await io.readBinary(new Uint8Array(bytes));
  const track = file.includes(`${sep}tracks${sep}`);
  const physics = collectPhysicsMeshes(doc, track ? loadBarrierNames(file) : []);
  for (const mesh of doc.getRoot().listMeshes()) {
    if (physics.has(mesh)) continue;
    for (const prim of mesh.listPrimitives()) {
      if (prim.getMode() !== 4 || prim.listTargets().length || prim.getAttribute("JOINTS_0") || !prim.getIndices()) continue;
      if (prim.getIndices().getCount() < 300) continue;
      if (track) sloppy(prim);
      // Borders move too: a crack between two pieces of scenery is the lite page's price
      else simplifyPrimitive(prim, { simplifier: MeshoptSimplifier, ratio: LITE_RATIO, error: LITE_ERROR, lockBorder: false });
      if (prim.getIndices().getCount() === 0) prim.dispose();
    }
  }
  // The streams a dropped primitive leaves behind (the meshopt encoder refuses an empty one)
  for (const a of doc.getRoot().listAccessors()) if (a.getCount() === 0 && a.listParents().length <= 1) a.dispose();
  doc.createExtension(EXTMeshoptCompression).setRequired(true).setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.FILTER });
  return Buffer.from(await io.writeBinary(doc));
}

async function shrink(path, bytes, file) {
  const ext = extname(path).toLowerCase();
  if (ext === ".glb") {
    const max = path.startsWith("/tracks/") ? MAX_TEXTURE_TRACK : MAX_TEXTURE_CAR;
    if (LITE && !isSealed(bytes)) {
      try {
        bytes = await simplifyGlb(bytes, file);
      } catch (err) {
        console.warn(`${path}: not simplified (${err instanceof Error ? err.message : err})`);
      }
    }
    if (!isSealed(bytes)) return shrinkGlb(bytes, max);
    if (!keys.length) return bytes;
    let plain = open(bytes, keys);
    if (LITE) plain = await simplifyGlb(plain, file).catch(() => plain);
    return seal(await shrinkGlb(plain, max), keys[0]);
  }
  if (/\.(png|jpe?g|webp)$/.test(ext)) {
    const out = await sharp(bytes).resize({ width: MAX_IMAGE, height: MAX_IMAGE, fit: "inside", withoutEnlargement: true }).webp(WEBP).toBuffer();
    return out.length < bytes.length ? out : bytes;
  }
  if (ext === ".ogg" || ext === ".wav") {
    // Same rate and channels, so the banks' loop lengths stay; Vorbis rather than Opus keeps the sample count exact
    const out = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", ...VORBIS, "-f", "ogg", "pipe:1"], { input: bytes, maxBuffer: 1 << 30 });
    return out.length < bytes.length ? out : bytes;
  }
  if (ext === ".mp3") {
    const out = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-c:a", "libmp3lame", ...MP3, "-ac", "1", "-f", "mp3", "pipe:1"], { input: bytes, maxBuffer: 1 << 30 });
    return out.length < bytes.length ? out : bytes;
  }
  return bytes;
}

const registry = await loadRegistry();
const redundant = redundantFiles(registry);
if (LITE) {
  // The venues' full layout GLBs instead of their pairs
  for (const v of registry.venues) {
    for (const f of venueFiles(v, v.build)) redundant.add(f);
    for (const layout of v.layouts) redundant.delete(`/tracks/${layout}/${layout}.glb`);
  }
}

/** Whether a file on disk is a sealed container, from its first bytes */
const sealedFile = (file) => {
  const fd = openSync(file, "r");
  const head = Buffer.alloc(4);
  readSync(fd, head, 0, 4, 0);
  closeSync(fd);
  return SEAL_MAGIC.equals(head);
};

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".part") ? [] : [join(dir, e.name)]));
const queue = walk(RAW).filter(
  (file) => !redundant.has("/" + relative(RAW, file).split(sep).join("/")) && !(LITE && !keys.length && file.endsWith(".glb") && sealedFile(file)),
);
// A packed file whose source is gone or now left out goes too
if (existsSync(PACKED)) {
  const keep = new Set(queue.map((file) => relative(RAW, file)));
  for (const file of walk(PACKED)) if (!keep.has(relative(PACKED, file))) rmSync(file);
}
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
        out = await shrink(path, bytes, file);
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
console.log(`${relative(ROOT, PACKED)}: ${(before / 1e6).toFixed(0)} → ${(after / 1e6).toFixed(0)} MB`);
if (sealedKept) console.log(`${sealedKept} sealed models copied unchanged: set LIBRECORSA_CONTENT_KEY to shrink them (and open them in the game)`);
