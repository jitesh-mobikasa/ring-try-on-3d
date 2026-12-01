/* One step of try-on image history per product: replacing the image (Upload / Regenerate) keeps the current one as
   `previous` instead of deleting it, so "Restore previous" brings it back without a new (paid) generation.
   Only one backup: the version before it is deleted from Shopify Files. The store always shows the current image. */
import type { Admin } from "./graphql.server";
import type { TryOnAsset } from "@prisma/client";
import { deleteFile } from "./files.server";

/** Everything that makes up one try-on image version. */
export interface Snapshot {
  status: TryOnAsset["status"];
  resultFileId: string | null;
  resultUrl: string | null;
  view: TryOnAsset["view"];
  metalImages: unknown;
  sourceMediaId: string | null;
  sourceUrl: string | null;
  scale: number;
  offsetY: number;
  shownCarat: number | null;
  savedAt: string;
}

/** The asset's current version, or null when it has no image yet. */
export function snapshotOf(a: TryOnAsset | null | undefined): Snapshot | null {
  if (!a?.resultUrl) return null;
  return {
    status: a.status === "manual" ? "manual" : "ready", resultFileId: a.resultFileId, resultUrl: a.resultUrl, view: a.view,
    metalImages: a.metalImages ?? null, sourceMediaId: a.sourceMediaId, sourceUrl: a.sourceUrl,
    scale: a.scale, offsetY: a.offsetY, shownCarat: a.shownCarat, savedAt: new Date().toISOString(),
  };
}

export const previousOf = (a: TryOnAsset | null | undefined): Snapshot | null =>
  a?.previous && typeof a.previous === "object" && (a.previous as unknown as Snapshot).resultUrl ? (a.previous as unknown as Snapshot) : null;

/** Shopify file ids used by a version (main image + per-metal images). */
export function filesOf(s: { resultFileId?: string | null; metalImages?: unknown } | null | undefined): string[] {
  if (!s) return [];
  const metal = Object.values((s.metalImages ?? {}) as Record<string, { fileId?: string }>).map((m) => m?.fileId);
  return [s.resultFileId, ...metal].filter((x): x is string => !!x);
}

/** Delete the files of the backup that is being dropped, except those still used by the versions we keep. */
export async function dropFiles(admin: Admin, gone: string[], keep: string[]): Promise<void> {
  const k = new Set(keep);
  for (const id of new Set(gone)) if (!k.has(id)) await deleteFile(admin, id).catch(() => undefined);
}

/** The fields a version sets on the asset row (Restore). */
export const fieldsOf = (s: Snapshot) => ({
  status: s.status, resultFileId: s.resultFileId, resultUrl: s.resultUrl, view: s.view, metalImages: s.metalImages as object | null,
  sourceMediaId: s.sourceMediaId, sourceUrl: s.sourceUrl, scale: s.scale, offsetY: s.offsetY, shownCarat: s.shownCarat, error: null,
});
