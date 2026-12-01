/* Product photo → transparent try-on PNG.
   TRYON_GENERATOR=local  (default, FREE): cut the ring out of the product photo's plain background.
   TRYON_GENERATOR=openai : OpenAI redraws the ring from above on white, then the same free cut-out makes it transparent. */
import sharp from "sharp";
import type { AssetView } from "@prisma/client";
import { cutOutRing } from "./cutout.server";
import { NonRetryable } from "./errors";
import { openaiTopView, type TopViewKind } from "./openai.server";
import { withWidth } from "./shared";

export const usesAI = (): boolean => (process.env.TRYON_GENERATOR || "local") === "openai";

/** How images made right now will be drawn: AI → top / front view (ring on the finger, bracelet fitted to the wrist). */
export const currentView = (_kind: TopViewKind = "ring"): AssetView => (usesAI() ? "top" : "photo");

/** kind: ring → seen from above as worn on a finger; bracelet → front half as worn on the wrist. */
export async function generateTryOnImage(sourceUrl: string, kind: TopViewKind = "ring"): Promise<Buffer> {
  const src = await fetch(withWidth(sourceUrl, 1200));
  if (!src.ok) throw new NonRetryable(`Could not download product photo (${src.status})`);
  const photo = Buffer.from(await src.arrayBuffer());
  if (!usesAI()) return cutOutRing(photo);
  const ai = await openaiTopView(photo, kind);
  // Already transparent (model background=transparent)? Keep it as made — cutting "white" would also remove white
  // diamonds. Only trim the empty margins. Otherwise (white backdrop) use the cut-out.
  const { channels, hasAlpha } = await sharp(ai).metadata();
  if (hasAlpha && channels === 4) {
    const { data, info } = await sharp(ai).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const N = info.width * info.height;
    let clear = 0; for (let i = 0; i < N; i += 16) if (data[i * 4 + 3] < 10) clear++;
    if (clear > N / 16 * 0.15) {
      // Model returned transparent background but left a dark vignette halo (semi-transparent dark pixels
      // from the AI's dramatic lighting). Zero those out so they don't show as a dark aura on the skin.
      for (let i = 0; i < N; i++) {
        const a = data[i * 4 + 3];
        if (a <= 0 || a >= 240) continue;                              // fully transparent or fully opaque: leave as-is
        const brightness = Math.max(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
        if (brightness < 160) data[i * 4 + 3] = 0;                    // dark semi-transparent pixel → transparent
      }
      return sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).trim({ threshold: 2 }).png().toBuffer();
    }
  }
  return cutOutRing(ai, { strictWhite: kind === "bracelet" });   // rings: unchanged cut-out
}

/** Merchant-uploaded PNG: must already be transparent; just trim the empty margins. */
export async function normaliseUpload(buffer: Buffer): Promise<Buffer> {
  const img = sharp(buffer);
  const meta = await img.metadata();
  if (!meta.hasAlpha) throw new NonRetryable("Upload a PNG with a transparent background");
  // The jewellery itself must be solid: a background removed from a dark / glowing photo often leaves the whole ring
  // semi-transparent, and the hand then shows through it on the try-on (looks broken / glassy).
  const { data, info } = await sharp(buffer).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true });
  let shown = 0, solid = 0;
  for (let i = 0; i < info.width * info.height; i++) { const a = data[i]; if (a > 10) { shown++; if (a >= 240) solid++; } }
  if (!shown) throw new NonRetryable("The image is empty (fully transparent)");
  if (solid / shown < 0.5) throw new NonRetryable(`The ring is see-through in this PNG (only ${Math.round(solid / shown * 100)}% of it is solid). Remove the background so the ring itself stays fully opaque — e.g. start from a white background, not black / glow.`);
  return img.trim({ threshold: 2 }).png().toBuffer();
}


/** False only when AI mode is on but no OpenAI key is configured. */
export const canGenerate = (): boolean => !usesAI() || !!process.env.OPENAI_API_KEY;
