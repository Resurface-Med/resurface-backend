/**
 * Image shrink for MCP uploads — isolated so cold MCP tool listing does not
 * pull sharp (~30MB native) into the main tools bundle.
 *
 * Same settings as the app (src/lib/questionImage.js): 1600px long edge,
 * WebP quality 82.
 */
export const SHRINK = { maxEdge: 1600, quality: 82 };

export async function shrink(buf, type, ext) {
  const { default: sharp } = await import("sharp");
  const img = sharp(buf, { failOn: "none" }).rotate();
  const meta = await img.metadata();
  const webp = await img
    .resize({ width: SHRINK.maxEdge, height: SHRINK.maxEdge, fit: "inside", withoutEnlargement: true })
    .webp({ quality: SHRINK.quality })
    .toBuffer();
  const fits = Math.max(meta.width ?? 0, meta.height ?? 0) <= SHRINK.maxEdge;
  if (fits && buf.byteLength <= webp.byteLength) return { buf, type, ext };
  return { buf: new Uint8Array(webp), type: "image/webp", ext: "webp" };
}
