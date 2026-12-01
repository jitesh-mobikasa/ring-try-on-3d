/* One product: source photo vs try-on image, live preview on the hand, fine-tuning, own upload, regenerate. */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { useFetcher, useLoaderData, useRevalidator } from "@remix-run/react";
import { Badge, Banner, BlockStack, Box, Button, Card, Checkbox, DropZone, InlineGrid, InlineStack, Layout, Page, RangeSlider, Select, Text, TextField } from "@shopify/polaris";
import { useAppBridge } from "@shopify/app-bridge-react";
import type { AssetStatus, JewelleryKind } from "@prisma/client";
import { useEffect, useMemo, useState } from "react";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { effectiveKind, enqueue, fetchProduct, withChosenPhoto } from "../lib/jobs.server";
import { Prisma } from "@prisma/client";
import { uploadPng } from "../lib/files.server";
import { dropFiles, fieldsOf, filesOf, previousOf, snapshotOf } from "../lib/history.server";
import { canGenerate, normaliseUpload, usesAI } from "../lib/generator.server";
import { deleteAssetMetafield, writeAssetMetafield } from "../lib/metafields.server";
import { productStoreInfo } from "../lib/products.server";
import { errorMessage } from "../lib/errors";
import { encodeViewerConfig, isBusy, isReady, KIND_LABEL, STATUS, withWidth } from "../lib/shared";
import { CompareModal } from "../components/CompareModal";

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
// "Preview on the hand / wrist" on the product page: hidden for now (2026-11-30, on request). true = show it again.
const SHOW_HAND_PREVIEW = false;
// Size / position sliders and the "Use your own image" card: hidden (2026-11-30) — sizing / placement are automatic,
// and uploading is done with "Upload image" in the product list. true = show them again.
const SHOW_FIT_SLIDERS = false;
const SHOW_UPLOAD_CARD = false;
// The whole "Try-on settings" card (carat in the photo, show try-on on/off, Save): hidden (2026-11-30, on request).
// Saved values keep working; the carat then defaults to the product's first carat option. true = show it again.
const SHOW_SETTINGS_CARD = false;
const gidFor = (id: string | undefined) => `gid://shopify/Product/${id}`;

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const productId = gidFor(params.id);
  const fetched = await fetchProduct(admin, productId);
  if (!fetched) throw new Response("Product not found", { status: 404 });

  const [info, asset] = await Promise.all([
    productStoreInfo(admin, productId),
    db.tryOnAsset.findUnique({ where: { shop_productId: { shop: session.shop, productId } } }),
  ]);
  const product = withChosenPhoto(fetched, asset);   // "Product photo" = the one the try-on is made from
  return {
    product: { ...product, ...info },
    photos: fetched.images ?? [],                       // every product photo, for "Photo for the try-on"
    chosenMediaId: asset?.chosenMediaId && fetched.images?.some((i) => i.id === asset.chosenMediaId) ? asset.chosenMediaId : null,
    kind: effectiveKind(product, asset),
    kindManual: !!asset?.kindManual,
    madeAs: asset?.resultUrl ? asset.kind : null,   // the kind the current try-on image was made for
    asset: asset && {
      status: asset.status,
      image: asset.resultUrl,
      view: asset.view,
      error: asset.error,
      scale: asset.scale,
      offsetY: asset.offsetY,
      enabled: asset.enabled,
      shownCarat: asset.shownCarat,
      stale: asset.status === "ready" && !!asset.sourceMediaId && !!product.mediaId && asset.sourceMediaId !== product.mediaId,
      previous: previousOf(asset) && { image: previousOf(asset)!.resultUrl, savedAt: previousOf(asset)!.savedAt },   // backup for "Restore previous"
    },
    canGenerate: canGenerate(),
    aiMode: usesAI(),
  };
};

type ActionData = { ok: boolean; message?: string; error?: string };

export const action = async ({ request, params }: ActionFunctionArgs): Promise<ActionData> => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const productId = gidFor(params.id);
  const where = { shop_productId: { shop, productId } };
  const form = await request.formData();

  switch (form.get("intent")) {
    case "generate": {
      const product = await fetchProduct(admin, productId);
      if (!product) return { ok: false, error: "Product not found" };
      const row = await enqueue(shop, product, { force: true });
      return row.status === "failed" ? { ok: false, error: row.error ?? "Could not queue" } : { ok: true };
    }

    case "kind": {
      // "auto" = use what was detected from Shopify; otherwise the merchant's choice wins
      const v = String(form.get("kind"));
      const manual = v !== "auto";
      const product = await fetchProduct(admin, productId);
      if (!product) return { ok: false, error: "Product not found" };
      const kind: JewelleryKind = manual ? (["ring", "bracelet", "other"].includes(v) ? v as JewelleryKind : "ring") : product.detectedKind;
      const row = await db.tryOnAsset.upsert({
        where,
        create: { shop, productId, productTitle: product.title, kind, kindManual: manual },
        update: { kind, kindManual: manual },
      });
      if (row.resultUrl) await writeAssetMetafield(admin, row);
      return { ok: true, message: `Type: ${KIND_LABEL[kind]}${manual ? "" : " (auto)"}` };
    }

    case "upload": {
      const file = form.get("file");
      if (!(file instanceof File)) return { ok: false, error: "Choose a PNG file" };
      if (file.size > MAX_UPLOAD_BYTES) return { ok: false, error: "Max 8 MB" };
      try {
        const fetchedP = await fetchProduct(admin, productId);
        if (!fetchedP) return { ok: false, error: "Product not found" };
        const product = withChosenPhoto(fetchedP, await db.tryOnAsset.findUnique({ where }));
        const png = await normaliseUpload(Buffer.from(await file.arrayBuffer()));
        const up = await uploadPng(admin, png, { filename: `tryon-${params.id}-manual-${Date.now()}.png`, alt: `Try-on image: ${product.title}` });
        const old = await db.tryOnAsset.findUnique({ where });
        // History: the current image (with its per-metal images) becomes the backup ("Restore previous"); the
        // backup before it is deleted. The uploaded image is used for every metal (no per-metal images).
        const backup = snapshotOf(old);
        await dropFiles(admin, filesOf(previousOf(old)), [up.id, ...filesOf(backup)]);
        const fields = {
          status: "manual" as const, view: "top" as const, error: null, metalImages: Prisma.DbNull,
          ...(backup ? { previous: backup as object } : {}),
          resultFileId: up.id, resultUrl: up.url, sourceMediaId: product.mediaId, sourceUrl: product.mediaUrl,
        };
        const row = await db.tryOnAsset.upsert({
          where,
          create: { shop, productId, productTitle: product.title, ...fields },
          update: fields,
        });
        await writeAssetMetafield(admin, row);
        return { ok: true, message: "Image uploaded" };
      } catch (e) {
        return { ok: false, error: errorMessage(e) };
      }
    }

    case "enabled": {
      // "Show on store" toggle: only the on/off, nothing else changes
      const row = await db.tryOnAsset.update({ where, data: { enabled: form.get("enabled") === "true" } });
      if (row.resultUrl) await writeAssetMetafield(admin, row);
      return { ok: true, message: row.enabled ? "Try-on shown on the store" : "Try-on hidden on the store" };
    }

    case "save": {
      const row = await db.tryOnAsset.update({
        where,
        data: {
          scale: clamp(Number(form.get("scale")), 0.5, 2, 1),
          offsetY: clamp(Number(form.get("offsetY")), -0.5, 0.5, 0),
          enabled: form.get("enabled") === "true",
          shownCarat: Number(form.get("shownCarat")) > 0 ? Math.min(20, Number(form.get("shownCarat"))) : null,
        },
      });
      if (row.resultUrl) await writeAssetMetafield(admin, row);
      return { ok: true, message: "Saved" };
    }

    case "photo": {
      // the owner picks which product photo the try-on image is made from ("" = back to the first / featured photo)
      const id = String(form.get("mediaId") || "");
      const fetchedP = await fetchProduct(admin, productId);
      if (!fetchedP) return { ok: false, error: "Product not found" };
      if (id && !fetchedP.images?.some((i) => i.id === id)) return { ok: false, error: "That photo is no longer on the product" };
      await db.tryOnAsset.upsert({
        where,
        create: { shop, productId, productTitle: fetchedP.title, kind: fetchedP.detectedKind === "bracelet" ? "bracelet" : "ring", chosenMediaId: id || null },
        update: { chosenMediaId: id || null },
      });
      return { ok: true, message: id ? "Photo chosen. Generate to make the try-on image from it." : "Using the first photo again" };
    }

    case "restore": {
      // swap: the backup becomes the current image, the current one becomes the backup (so it can be undone)
      const old = await db.tryOnAsset.findUnique({ where });
      const prev = previousOf(old);
      if (!old || !prev) return { ok: false, error: "No previous image to restore" };
      const row = await db.tryOnAsset.update({
        where,
        data: { ...fieldsOf(prev), metalImages: prev.metalImages ? (prev.metalImages as object) : Prisma.DbNull, previous: (snapshotOf(old) as object | null) ?? Prisma.DbNull },
      });
      await writeAssetMetafield(admin, row);
      return { ok: true, message: "Previous image restored" };
    }

    case "remove": {
      const old = await db.tryOnAsset.findUnique({ where });
      await dropFiles(admin, [...filesOf(old), ...filesOf(previousOf(old))], []);
      await db.tryOnAsset.deleteMany({ where: { shop, productId } });
      await deleteAssetMetafield(admin, productId);
      return { ok: true, message: "Try-on image removed" };
    }

    default:
      return { ok: false, error: "Unknown action" };
  }
};

const clamp = (n: number, min: number, max: number, fallback: number) =>
  Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;

const CHECKER = "repeating-conic-gradient(#eee 0 25%, #fff 0 50%) 0 0/16px 16px";

export default function ProductPage() {
  const { product, asset, canGenerate, aiMode, kind, kindManual, madeAs, photos, chosenMediaId } = useLoaderData<typeof loader>();
  const isBracelet = kind === "bracelet";
  const fetcher = useFetcher<typeof action>();
  const revalidator = useRevalidator();
  const shopify = useAppBridge();
  const status: AssetStatus = asset?.status ?? "none";
  const st = STATUS[status];

  const [scale, setScale] = useState(asset?.scale ?? 1);
  const [offsetY, setOffsetY] = useState(asset?.offsetY ?? 0);
  const [shownCarat, setShownCarat] = useState(asset?.shownCarat ? String(asset.shownCarat) : "");
  const [enabled, setEnabled] = useState(asset?.enabled ?? true);
  const [compareOpen, setCompareOpen] = useState(false);
  useEffect(() => {
    setScale(asset?.scale ?? 1);
    setOffsetY(asset?.offsetY ?? 0);
    setShownCarat(asset?.shownCarat ? String(asset.shownCarat) : "");
    setEnabled(asset?.enabled ?? true);
  }, [asset?.scale, asset?.offsetY, asset?.enabled]);

  // Poll while the image is being generated
  useEffect(() => {
    if (!isBusy(status)) return;
    const t = setInterval(() => revalidator.state === "idle" && revalidator.revalidate(), 4000);
    return () => clearInterval(t);
  }, [status, revalidator]);

  useEffect(() => {
    if (fetcher.data?.message) shopify.toast.show(fetcher.data.message);
    if (fetcher.data?.error) shopify.toast.show(fetcher.data.error, { isError: true });
  }, [fetcher.data, shopify]);

  // Live preview: the same viewer shoppers see, fed with the unsaved slider values
  const previewSrc = useMemo(() => {
    if (!asset?.image) return null;
    return "/viewer/index.html#c=" + encodeViewerConfig({
      currency: "USD",
      origin: typeof window !== "undefined" ? window.location.origin : "",
      current: "p",
      preview: true,
      products: [{ key: "p", title: product.title, image: product.mediaUrl, price: product.price, tryon: { kind: isBracelet ? "bracelet" : "ring", image: asset.image, scale, offsetY, view: asset.view, shownCarat: Number(shownCarat) || null } }],
    });
  }, [asset?.image, asset?.view, scale, offsetY, shownCarat, product.title, product.mediaUrl, product.price, isBracelet]);

  const busy = isBusy(status);
  const submitting = (intent: string) => fetcher.state !== "idle" && fetcher.formData?.get("intent") === intent;
  const submit = (data: Record<string, string>) => fetcher.submit(data, { method: "post" });
  const generateLabel = `${asset?.image ? "Regenerate" : "Generate"}${aiMode ? " with AI" : ""}`;

  return (
    <Page
      backAction={{ content: "Products", url: "/app" }}
      title={product.title}
      titleMetadata={<InlineStack gap="100"><Badge tone={st.tone}>{st.label}</Badge>{asset?.stale && <Badge tone="warning">Photo changed</Badge>}</InlineStack>}
      secondaryActions={product.url ? [{ content: "View in store", url: product.url, target: "_blank" }] : []}
    >
      <Layout>
        {status === "failed" && asset?.error && (
          <Layout.Section><Banner tone="critical" title="Generation failed">{asset.error}</Banner></Layout.Section>
        )}
        {asset?.stale && (
          <Layout.Section><Banner tone="warning">The main photo changed since this try-on image was made. Regenerate to update it.</Banner></Layout.Section>
        )}

        <Layout.Section>
          <Card>
            <BlockStack gap="400">
              <InlineGrid columns={2} gap="400">
                <BlockStack gap="200">
                  <Text as="h3" variant="headingSm">Product photo</Text>
                  <Box background="bg-surface-secondary" borderRadius="200" padding="200">
                    {product.mediaUrl
                      ? <img src={withWidth(product.mediaUrl, 500)} alt="" onClick={() => setCompareOpen(true)} title="Click to compare" style={{ width: "100%", display: "block", cursor: "zoom-in" }} />
                      : <Text as="p" tone="subdued">No photo</Text>}
                  </Box>
                </BlockStack>
                <BlockStack gap="200">
                  <Text as="h3" variant="headingSm">Try-on image</Text>
                  <Box background="bg-surface-secondary" borderRadius="200" padding="200" minHeight="200px">
                    {asset?.image
                      ? <img src={asset.image} alt="" onClick={() => setCompareOpen(true)} title="Click to compare" style={{ width: "100%", display: "block", cursor: "zoom-in", background: CHECKER }} />
                      : <Text as="p" tone="subdued">{busy ? "Generating… this can take up to a minute." : "Not generated yet."}</Text>}
                  </Box>
                </BlockStack>
              </InlineGrid>
              <InlineStack gap="200">
                <Button variant="primary" disabled={!canGenerate || !product.mediaUrl || busy || kind === "other"} loading={busy || submitting("generate")}
                  onClick={() => submit({ intent: "generate" })}>
                  {generateLabel}
                </Button>
                <Button onClick={() => setCompareOpen(true)} disabled={!product.mediaUrl}>Compare side by side</Button>
                {asset && <Button tone="critical" variant="plain" onClick={() => submit({ intent: "remove" })}>Remove try-on</Button>}
              </InlineStack>
            </BlockStack>
          </Card>
          {photos.length > 1 && (
            <Box paddingBlockStart="400">
              <Card>
                <BlockStack gap="300">
                  <InlineStack align="space-between" blockAlign="center">
                    <Text as="h3" variant="headingSm">Photo for the try-on</Text>
                    {chosenMediaId && <Button variant="plain" loading={submitting("photo") && !fetcher.formData?.get("mediaId")} onClick={() => submit({ intent: "photo", mediaId: "" })}>Use the first photo again</Button>}
                  </InlineStack>
                  <Text as="p" tone="subdued">Choose the clearest photo of the {isBracelet ? "bracelet" : "ring"} on its own (front or top view, plain background). Generate / Regenerate and "Generate all" use it. {chosenMediaId ? "" : "Now: the first photo."}</Text>
                  <InlineStack gap="200">
                    {photos.map((ph, i) => {
                      const on = chosenMediaId ? ph.id === chosenMediaId : i === 0;
                      return (
                        <button key={ph.id} type="button" title={on ? "Used for the try-on" : "Use this photo"}
                          onClick={() => !on && submit({ intent: "photo", mediaId: ph.id })}
                          style={{ position: "relative", padding: 0, width: 88, height: 88, borderRadius: 10, overflow: "hidden", cursor: on ? "default" : "pointer", background: "#fff",
                            border: on ? "2px solid #303030" : "1px solid #e3e3e3", boxShadow: on ? "0 0 0 2px #fff inset" : "none" }}>
                          <img src={withWidth(ph.url, 200)} alt={`Photo ${i + 1}`} style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
                          {on && <span style={{ position: "absolute", left: 4, bottom: 4, background: "#303030", color: "#fff", fontSize: 11, padding: "1px 6px", borderRadius: 6 }}>Used</span>}
                        </button>
                      );
                    })}
                  </InlineStack>
                </BlockStack>
              </Card>
            </Box>
          )}
        </Layout.Section>

        {madeAs && madeAs !== kind && kind !== "other" && (
          <Layout.Section><Banner tone="warning">This try-on image was made for a {KIND_LABEL[madeAs].toLowerCase()}. Regenerate it as a {KIND_LABEL[kind].toLowerCase()}.</Banner></Layout.Section>
        )}
        {SHOW_HAND_PREVIEW && previewSrc && (
          <Layout.Section>
            <Card>
              <BlockStack gap="300">
                <Text as="h3" variant="headingSm">{isBracelet ? "Preview on the wrist" : "Preview on the hand"}</Text>
                <iframe title="Try-on preview" src={previewSrc} style={{ width: "100%", height: 620, border: 0, borderRadius: 8 }} />
              </BlockStack>
            </Card>
          </Layout.Section>
        )}

        <Layout.Section variant="oneThird">
          <BlockStack gap="400">
            <Card>
              <BlockStack gap="200">
                <Text as="h3" variant="headingSm">Type</Text>
                <Select label="Type" labelHidden value={kindManual ? kind : "auto"}
                  options={[
                    { label: `Auto: ${KIND_LABEL[product.detectedKind]}`, value: "auto" },
                    { label: "Ring", value: "ring" },
                    { label: "Bracelet", value: "bracelet" },
                    { label: "Not a ring or bracelet (shop only)", value: "other" },
                  ]}
                  onChange={(v) => submit({ intent: "kind", kind: v })} disabled={submitting("kind")} />
                <Text as="p" tone="subdued" variant="bodySm">Auto uses the product's Shopify category, type, tags or title. Rings go on a finger, bracelets on the wrist.</Text>
              </BlockStack>
            </Card>
            {isReady(status) && (
              <Card>
                <InlineStack align="space-between" blockAlign="center" wrap={false} gap="300">
                  <BlockStack gap="050">
                    <Text as="h3" variant="headingSm">Show on store</Text>
                    <Text as="p" tone="subdued" variant="bodySm">{enabled ? "Shoppers can try this on." : "Hidden: no “Try it on” for this product."}</Text>
                  </BlockStack>
                  <button type="button" role="switch" aria-checked={enabled} aria-label="Show on store"
                    disabled={submitting("enabled")}
                    onClick={() => { const v = !enabled; setEnabled(v); submit({ intent: "enabled", enabled: String(v) }); }}
                    style={{ position: "relative", width: 44, height: 24, flex: "none", borderRadius: 12, border: 0, padding: 0, cursor: "pointer",
                      background: enabled ? "#303030" : "#cccccc", transition: "background .15s", opacity: submitting("enabled") ? .6 : 1 }}>
                    <span style={{ position: "absolute", top: 2, left: enabled ? 22 : 2, width: 20, height: 20, borderRadius: "50%", background: "#fff",
                      boxShadow: "0 1px 2px rgba(0,0,0,.3)", transition: "left .15s" }} />
                  </button>
                </InlineStack>
              </Card>
            )}
            {SHOW_SETTINGS_CARD && isReady(status) && (
              <Card>
                <BlockStack gap="300">
                  <Text as="h3" variant="headingSm">Try-on settings</Text>
                  {/* Size / position sliders: hidden (2026-11-30) — the try-on sizes the piece in real mm and places it itself;
                      without the on-hand preview they could only be set by guessing. SHOW_FIT_SLIDERS = true to bring them back. */}
                  {SHOW_FIT_SLIDERS && <RangeSlider label="Size" min={0.5} max={2} step={0.05} value={scale} onChange={(v) => setScale(Number(v))} output />}
                  {SHOW_FIT_SLIDERS && <RangeSlider label="Move up / down" min={-0.5} max={0.5} step={0.01} value={offsetY} onChange={(v) => setOffsetY(Number(v))} output />}
                  {!isBracelet && (
                    <TextField label="Carat of the centre stone in the product photo" type="number" min={0} step={0.05} suffix="ct" autoComplete="off"
                      value={shownCarat} onChange={setShownCarat}
                      helpText="E.g. 1 if the photo shows a 1 ct stone. Shoppers choosing another carat then see the stone at its real size. Leave empty to use the first carat option." />
                  )}
                  <Checkbox label="Show try-on for this product" checked={enabled} onChange={setEnabled} />
                  <Button variant="primary" loading={submitting("save")}
                    onClick={() => submit({ intent: "save", scale: String(scale), offsetY: String(offsetY), enabled: String(enabled), shownCarat })}>
                    Save
                  </Button>
                </BlockStack>
              </Card>
            )}
            {asset?.previous?.image && (
              <Card>
                <BlockStack gap="300">
                  <Text as="h3" variant="headingSm">Previous image</Text>
                  <InlineStack gap="300" blockAlign="center" wrap={false}>
                    <div style={{ width: 96, height: 64, border: "1px solid #e3e3e3", borderRadius: 8, background: "repeating-conic-gradient(#f1f1f1 0% 25%, #fff 0% 50%) 50% / 12px 12px", overflow: "hidden", flex: "none" }}>
                      <img src={asset.previous.image} alt="Previous try-on" style={{ width: "100%", height: "100%", objectFit: "contain" }} />
                    </div>
                    <Text as="p" tone="subdued">The image before the current one. The store always shows the current image; restoring swaps them, so you can switch back again.</Text>
                  </InlineStack>
                  <InlineStack>
                    <Button loading={submitting("restore")} onClick={() => submit({ intent: "restore" })}>Restore previous</Button>
                  </InlineStack>
                </BlockStack>
              </Card>
            )}
            {SHOW_UPLOAD_CARD && <Card>
              <BlockStack gap="300">
                <Text as="h3" variant="headingSm">Use your own image</Text>
                <Text as="p" tone="subdued">{isBracelet
                  ? "PNG with a transparent background: the front half of the bracelet as worn, running left-to-right."
                  : "PNG with a transparent background, ring seen from above with the band left-to-right."}</Text>
                <DropZone accept="image/png" type="image" allowMultiple={false}
                  onDrop={(files: File[]) => {
                    const fd = new FormData();
                    fd.append("intent", "upload");
                    fd.append("file", files[0]);
                    fetcher.submit(fd, { method: "post", encType: "multipart/form-data" });
                  }}>
                  {submitting("upload") ? <Box padding="400"><Text as="p">Uploading…</Text></Box> : <DropZone.FileUpload actionHint="PNG, max 8 MB" />}
                </DropZone>
              </BlockStack>
            </Card>}
          </BlockStack>
        </Layout.Section>
      </Layout>

      <CompareModal open={compareOpen} onClose={() => setCompareOpen(false)} title={product.title}
        photo={product.mediaUrl} tryon={asset?.image ?? null} view={asset?.view ?? "photo"} kind={isBracelet ? "bracelet" : "ring"} />
    </Page>
  );
}
