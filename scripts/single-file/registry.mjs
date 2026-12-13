// The game's own lists, read from its TypeScript with every hosted car and circuit listed: the cars and their
// liveries (car-registry.ts), the circuits (track-registry.ts), the venues' shared models (venue-models.ts) and the
// circuits' KTX2 conversions (ktx2-models.ts) and rebuilt models (model-builds.ts). fetch-hosted.mjs fetches by them, compress-hosted.mjs packs by them.
import { build } from "esbuild";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export async function loadRegistry() {
  const out = await build({
    stdin: {
      contents: `import { CARS } from "@/lib/cars/car-registry"; import { TRACKS } from "@/lib/track-registry";
        import { VENUE_MODELS } from "@/lib/venue-models"; import { KTX2_MODELS } from "@/lib/ktx2-models";
        import { MODEL_BUILDS } from "@/lib/model-builds";
        export default { cars: CARS, tracks: TRACKS, venues: VENUE_MODELS, ktx2: KTX2_MODELS, rebuilt: MODEL_BUILDS };`,
      resolveDir: ROOT,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    alias: { "@": join(ROOT, "src") },
    define: { "process.env.NEXT_PUBLIC_HOSTED_CONTENT": '"1"', "process.env.NODE_ENV": '"production"' },
    logLevel: "error",
  });
  const mod = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
  return JSON.parse(JSON.stringify(mod.default));
}

/** A venue's pair of files for one build: the shared scenery and each layout's own part */
export const venueFiles = (venue, build) => [
  `/tracks/${venue.venue}/${venue.venue}.shared.${build}.glb`,
  ...venue.layouts.map((layout) => `/tracks/${layout}/${layout}.layout.${build}.glb`),
];

/** A rebuilt circuit model's file (model-builds.ts `modelBuildUrl`) */
export const rebuiltFile = (m) => m.model.replace(/\.glb$/, `.${m.build}.glb`);

/**
 * The circuit files the single page leaves out because it holds the same circuit in another form, which the game
 * falls back to by itself when these are missing (ktx2-models.ts, venue-models.ts): the KTX2 conversions (the WebP
 * ones shrink further, compress-hosted.mjs), a venue layout's full GLB (its share of the venue pair is there) and a
 * model that was rebuilt (model-builds.ts: the game loads the rebuild)
 */
export function redundantFiles({ venues, ktx2, tracks, rebuilt }) {
  const out = new Set(rebuilt.map((m) => m.model));
  for (const m of ktx2) {
    out.add(m.model.replace(/\.glb$/, `.ktx2.${m.build}.glb`));
    if (m.hires) out.add(m.model.replace(/\.glb$/, `.ktx2-4k.${m.hires}.glb`));
  }
  for (const v of venues) {
    if (v.ktx2Build) for (const f of venueFiles(v, v.ktx2Build)) out.add(f);
    for (const layout of v.layouts) {
      const track = tracks.find((t) => t.id === layout);
      out.add(`/tracks/${layout}/${layout}.glb`);
      if (track?.dataUrl) out.add(track.dataUrl.replace(/track_data\.json$/, `${layout}.glb`));
    }
  }
  return out;
}
