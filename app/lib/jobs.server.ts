/* Try-on image pipeline. Nothing runs automatically — the merchant clicks Generate.
   - enqueue():      mark a product "queued" (dashboard "Generate" / "Generate all").
   - processQueue(): picks queued products one by one and generates their image.
   - startWorker():  runs processQueue every few seconds inside the app server (also picks up jobs left by a restart). */
import { Prisma, type JewelleryKind, type Shop, type TryOnAsset } from "@prisma/client";
import db from "../db.server";
import { unauthenticated } from "../shopify.server";
import { errorMessage, NonRetryable } from "./errors";
import { uploadPng } from "./files.server";
import { currentView, generateTryOnImage, usesAI } from "./generator.server";
import { gql, type Admin } from "./graphql.server";
import { writeAssetMetafield } from "./metafields.server";
import { dropFiles, filesOf, previousOf, snapshotOf } from "./history.server";
import { metalKey, metalOf } from "./shared";
import { detectKind } from "./shared";

const MAX_ATTEMPTS = 3;
const STUCK_MS = 10 * 60 * 1000;         // a "processing" job older than this crashed mid-way → retry
const PERIOD_MS = 30 * 24 * 3600 * 1000; // counting period for the optional AI image limit
// No plans / billing (custom app). Optional safety cap on OpenAI cost: AI_MONTHLY_LIMIT=200 in the server env.
// Unset or 0 = no limit. Free cut-outs (TRYON_GENERATOR=local) never count.
const AI_MONTHLY_LIMIT = Number(process.env.AI_MONTHLY_LIMIT) || 0;
const POLL_MS = 15_000;

/** A product as the pipeline needs it: its main photo is the source of the try-on image. */
export interface ProductRef {
  id: string;            // gid://shopify/Product/…
  title: string;
  mediaId: string | null;
  mediaUrl: string | null;
  detectedKind: JewelleryKind; // ring / bracelet / other, from Shopify category, type, tags, title
  metalPhotos?: Record<string, { mediaId: string; url: string }>;   // photo of each metal value, keyed by metalKey() (fetchProduct only)
  images?: { id: string; url: string }[];   // every product photo, in Shopify's order (fetchProduct only)
}

/** The photo to generate from: the one the owner chose (if it is still on the product), else the featured photo. */
export function withChosenPhoto<T extends ProductRef>(product: T, asset?: Pick<TryOnAsset, "chosenMediaId"> | null): T {
  const pick = asset?.chosenMediaId && product.images?.find((i) => i.id === asset.chosenMediaId);
  return pick ? { ...product, mediaId: pick.id, mediaUrl: pick.url } : product;
}

/** The kind the product is treated as: the merchant's choice if set, else what was detected. */
export const effectiveKind = (product: ProductRef, asset?: Pick<TryOnAsset, "kind" | "kindManual"> | null): JewelleryKind =>
  asset?.kindManual ? asset.kind : product.detectedKind;

/* ---------- shop + optional AI limit ---------- */

export async function getShop(shop: string): Promise<Shop> {
  let s = await db.shop.upsert({ where: { shop }, create: { shop }, update: {} });
  if (Date.now() - s.periodStart.getTime() > PERIOD_MS) {
    s = await db.shop.update({ where: { shop }, data: { usedThisPeriod: 0, periodStart: new Date() } });
  }
  return s;
}

export async function quotaLeft(shop: string): Promise<number> {
  if (!AI_MONTHLY_LIMIT) return Infinity;
  const s = await getShop(shop);
  return Math.max(0, AI_MONTHLY_LIMIT - s.usedThisPeriod);
}

/* ---------- queue ---------- */

export async function enqueue(shop: string, product: ProductRef, { force = false } = {}): Promise<TryOnAsset> {
  const { id: productId, title, mediaId, mediaUrl } = product;
  const where = { shop_productId: { shop, productId } };
  const existing = await db.tryOnAsset.findUnique({ where });

  if (existing && !force) {
    if (existing.status === "manual") return existing;                                      // merchant's own image wins
    if (existing.status === "queued" || existing.status === "processing") return existing;
    if (existing.status === "ready" && existing.sourceMediaId === mediaId) return existing;  // same photo → nothing to do
  }

  const fail = (error: string) => db.tryOnAsset.upsert({
    where,
    create: { shop, productId, productTitle: title, sourceMediaId: mediaId, sourceUrl: mediaUrl, status: "failed", error },
    update: { productTitle: title, status: "failed", error },
  });
  if (!mediaId || !mediaUrl) return fail("Product has no photo");
  const kind = effectiveKind(product, existing);
  if (kind === "other") return fail("Not a ring or bracelet. Change the type on the product page if this is wrong.");
  if (usesAI() && (await quotaLeft(shop)) <= 0) return fail("Monthly AI image limit reached (AI_MONTHLY_LIMIT)");

  const row = await db.tryOnAsset.upsert({
    where,
    create: { shop, productId, productTitle: title, sourceMediaId: mediaId, sourceUrl: mediaUrl, status: "queued", kind },
    update: { productTitle: title, sourceMediaId: mediaId, sourceUrl: mediaUrl, status: "queued", error: null, attempts: 0, kind },
  });
  kick();
  return row;
}

/* ---------- pause / resume / cancel (dashboard) ---------- */

export async function setPaused(shop: string, paused: boolean): Promise<void> {
  await db.shop.upsert({ where: { shop }, create: { shop, queuePaused: paused }, update: { queuePaused: paused } });
  if (!paused) kick();
}

/** Takes every queued product out of the queue (back to "Not generated"). One already generating finishes. */
export async function cancelQueued(shop: string): Promise<number> {
  const r = await db.tryOnAsset.updateMany({ where: { shop, status: "queued" }, data: { status: "none", error: null } });
  return r.count;
}

/* ---------- worker ---------- */

let running = false;

export async function processQueue(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (;;) {
      // Shops that pressed "Pause": their queued products wait (one already generating still finishes)
      const paused = (await db.shop.findMany({ where: { queuePaused: true }, select: { shop: true } })).map((s) => s.shop);
      const job = await db.tryOnAsset.findFirst({
        where: {
          ...(paused.length ? { shop: { notIn: paused } } : {}),
          OR: [
            { status: "queued" },
            { status: "processing", updatedAt: { lt: new Date(Date.now() - STUCK_MS) } },
          ],
        },
        orderBy: { updatedAt: "asc" },
      });
      if (!job) break;
      // Claim it atomically, so two app instances never process the same product
      const claimed = await db.tryOnAsset.updateMany({
        where: { id: job.id, status: job.status, updatedAt: job.updatedAt },
        data: { status: "processing", attempts: { increment: 1 } },
      });
      if (claimed.count) await runJob(job);
    }
  } finally {
    running = false;
  }
}

async function runJob(job: TryOnAsset): Promise<void> {
  const label = `[tryon] ${job.shop} ${job.productId}`;
  try {
    const { admin } = await unauthenticated.admin(job.shop);

    // Always use the product's CURRENT main photo (it may have changed since queuing)
    const fetched = await fetchProduct(admin, job.productId);
    if (!fetched) { await db.tryOnAsset.delete({ where: { id: job.id } }); return; }
    const product = withChosenPhoto(fetched, job);   // the owner's chosen photo, else the featured one
    if (!product.mediaUrl) throw new NonRetryable("Product has no photo");

    const kind = effectiveKind(product, job);
    if (kind === "other") throw new NonRetryable("Not a ring or bracelet");
    console.log(label, `generating ${kind}…`);
    const png = await generateTryOnImage(product.mediaUrl, kind);
    const file = await uploadPng(admin, png, {
      filename: `tryon-${job.productId.split("/").pop()}-${Date.now()}.png`,
      alt: `Try-on image: ${product.title}`,
    });
    if (usesAI()) await db.shop.update({ where: { shop: job.shop }, data: { usedThisPeriod: { increment: 1 } } });

    // One try-on image per metal: each metal variant with its own photo gets its own image (a real yellow gold
    // bracelet instead of a recoloured white one). The metal shown in the main photo reuses the main image.
    // A metal that fails is skipped (the viewer then recolours the main image); the product is still ready.
    // Keyed by the store's own value ("v:silver - 1", "v:18k champagne" …), so any naming works.
    const metalImages: Record<string, { url: string; fileId: string; sourceMediaId: string }> = {};
    const byMedia: Record<string, { url: string; fileId: string; sourceMediaId: string }> = {};
    if (product.mediaId) byMedia[product.mediaId] = { url: file.url, fileId: file.id, sourceMediaId: product.mediaId };
    for (const [m, ph] of Object.entries(product.metalPhotos ?? {})) {
      if (byMedia[ph.mediaId]) { metalImages[m] = byMedia[ph.mediaId]; continue; }   // same photo → same image, no 2nd AI call
      if (usesAI() && (await quotaLeft(job.shop)) <= 0) { console.warn(label, `metal ${m}: monthly AI limit reached, skipped`); continue; }
      try {
        console.log(label, `generating ${kind} (metal ${m})…`);
        const mf = await uploadPng(admin, await generateTryOnImage(ph.url, kind), {
          filename: `tryon-${job.productId.split("/").pop()}-${m.replace(/[^a-z0-9]+/gi, "-")}-${Date.now()}.png`,
          alt: `Try-on image: ${product.title} (${m.replace(/^v:/, "")})`,
        });
        metalImages[m] = byMedia[ph.mediaId] = { url: mf.url, fileId: mf.id, sourceMediaId: ph.mediaId };
        if (usesAI()) await db.shop.update({ where: { shop: job.shop }, data: { usedThisPeriod: { increment: 1 } } });
      } catch (e) {
        console.warn(label, `metal ${m} failed:`, errorMessage(e));
      }
    }
    // History: the image this replaces becomes the backup ("Restore previous"); the backup before it is deleted
    const backup = snapshotOf(job);
    await dropFiles(admin, filesOf(previousOf(job)), [file.id, ...Object.values(metalImages).map((x) => x!.fileId), ...filesOf(backup)]);

    const done = await db.tryOnAsset.update({
      where: { id: job.id },
      data: {
        status: "ready", error: null, productTitle: product.title,
        sourceMediaId: product.mediaId, sourceUrl: product.mediaUrl,
        resultFileId: file.id, resultUrl: file.url, view: currentView(kind), kind,
        metalImages: Object.keys(metalImages).length ? metalImages : Prisma.DbNull,
        ...(backup ? { previous: backup as object } : {}),
      },
    });
    await writeAssetMetafield(admin, done);
    console.log(label, "ready", file.url);
  } catch (e) {
    const message = errorMessage(e);
    console.error(label, "failed:", message);
    const fresh = await db.tryOnAsset.findUnique({ where: { id: job.id } });
    const retry = !!fresh && fresh.attempts < MAX_ATTEMPTS && !(e instanceof NonRetryable)
      && !/limit|safety|rejected/i.test(message);
    await db.tryOnAsset
      .update({ where: { id: job.id }, data: { status: retry ? "queued" : "failed", error: message.slice(0, 500) } })
      .catch(() => undefined);
  }
}

interface ProductQuery {
  product: {
    id: string;
    title: string;
    productType: string;
    tags: string[];
    category: { fullName: string } | null;
    featuredMedia: { id: string; image?: { url: string } | null } | null;
    media: { nodes: { id: string; mediaContentType: string; image?: { url: string } | null }[] };
    options: { name: string; values: string[] }[];
    variants: { nodes: { selectedOptions: { name: string; value: string }[]; media: { nodes: { id: string; image?: { url: string } | null }[] } }[] };
  } | null;
}

/** The photo of each metal value. The option: named Metal…, else Colour / Material / Finish / Tone, else the one whose
    values are metal words. Every value that has a variant photo gets one, keyed by its own text (metalKey), whatever
    the merchant called it ("Silver - 1", "18K Champagne"). A recognised metal word also gets its colour key (Y/W/R/P)
    as a fallback. Only when 2+ values have different photos. */
function metalPhotos(p: NonNullable<ProductQuery["product"]>): ProductRef["metalPhotos"] {
  const named = [
    p.options.find((o) => /metal/i.test(o.name)),
    p.options.find((o) => /colou?r|material|finish|tone/i.test(o.name)),
    p.options.find((o) => new Set(o.values.map(metalOf).filter(Boolean)).size >= 2),
  ].filter((o): o is NonNullable<typeof o> => !!o);
  // The photos decide: the option whose values really change the photo (each value always has the same photo, and
  // 2+ values have different ones). E.g. "Color: Gold / Silver" + "metal: Silver - 1 / Gold - 1" with the photos set
  // per Color → Color is used (the metal option there doesn't match the photos at all).
  const photoOf = (v: (typeof p.variants.nodes)[number]) => v.media.nodes.find((n) => n.image?.url)?.id;
  const follows = (name: string) => {
    const per: Record<string, Set<string>> = {};
    for (const v of p.variants.nodes) {
      const val = v.selectedOptions.find((o) => o.name === name)?.value, ph = photoOf(v);
      if (val && ph) (per[val] ??= new Set()).add(ph);
    }
    const sets = Object.values(per);
    return sets.length >= 2 && sets.every((s) => s.size === 1) && new Set(sets.map((s) => [...s][0])).size >= 2;
  };
  const opt = [...named, ...p.options].find((o) => follows(o.name)) ?? named[0];
  if (!opt) return undefined;
  const out: NonNullable<ProductRef["metalPhotos"]> = {};
  for (const v of p.variants.nodes) {
    const value = v.selectedOptions.find((o) => o.name === opt.name)?.value;
    const media = v.media.nodes.find((n) => n.image?.url);
    if (!value || !media) continue;
    const ph = { mediaId: media.id, url: media.image!.url };
    out[metalKey(value)] ??= ph;
    const m = metalOf(value);
    if (m) out[m] ??= ph;
  }
  return new Set(Object.values(out).map((x) => x.mediaId)).size >= 2 ? out : undefined;
}

export async function fetchProduct(admin: Admin, productId: string): Promise<ProductRef | null> {
  const { product: p } = await gql<ProductQuery>(admin, `#graphql
    query P($id: ID!) {
      product(id: $id) {
        id title productType tags category { fullName }
        featuredMedia { id ... on MediaImage { image { url } } }
        media(first: 20) { nodes { id mediaContentType ... on MediaImage { image { url } } } }
        options { name values }
        variants(first: 100) { nodes { selectedOptions { name value } media(first: 1) { nodes { id ... on MediaImage { image { url } } } } } }
      }
    }`, { id: productId });
  if (!p) return null;
  return {
    id: p.id, title: p.title, mediaId: p.featuredMedia?.id ?? null, mediaUrl: p.featuredMedia?.image?.url ?? null,
    detectedKind: detectKind({ category: p.category?.fullName, productType: p.productType, tags: p.tags, title: p.title }),
    metalPhotos: metalPhotos(p),
    images: p.media.nodes.filter((m) => m.image?.url).map((m) => ({ id: m.id, url: m.image!.url })),
  };
}

function kick(): void {
  setTimeout(() => processQueue().catch((e) => console.error("[tryon] worker", e)), 50);
}

export function startWorker(): void {
  if (process.env.WORKER === "off" || globalThis.__tryonWorker) return;
  globalThis.__tryonWorker = setInterval(() => processQueue().catch((e) => console.error("[tryon] worker", e)), POLL_MS);
  kick();
}
