/* Dashboard: every product with its try-on status, Generate / Regenerate (manual, one product at a time).
   Products are listed from our own copy (Product table, see app/lib/catalog.server.ts) — "Sync products"
   refreshes it from Shopify, and webhooks keep it current — so listing, search and filters never call Shopify.
   "Generate all" queues every ring / bracelet without a try-on image (after a confirmation) and returns at once;
   the background worker (app/lib/jobs.server.ts) generates them one by one. */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { useFetcher, useLoaderData, useNavigate, useRevalidator, useSearchParams } from "@remix-run/react";
import { useIndexResourceState, ActionList, Popover, Badge, Banner, BlockStack, Box, Button, ButtonGroup, Card, IndexTable, InlineStack, Layout, Modal, Page, ProgressBar, Select, SkeletonBodyText, Text, TextField } from "@shopify/polaris";
import type { AssetStatus, AssetView, JewelleryKind } from "@prisma/client";
import { useEffect, useRef, useState } from "react";
import { useAppBridge } from "@shopify/app-bridge-react";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { cancelQueued, effectiveKind, enqueue, fetchProduct, getShop, quotaLeft, setPaused } from "../lib/jobs.server";
import { canGenerate, usesAI } from "../lib/generator.server";
import { bulkCandidates, bulkCounts, catalogCounts, isSyncing, queueInBackground, selectedCandidates, stopBulk, type BulkKind, listFromDb, startSync, type TryOnFilter } from "../lib/catalog.server";
import type { Admin } from "../lib/graphql.server";
import { isBusy, KIND_LABEL, numericId, STATUS } from "../lib/shared";
import { ClickableThumb, CompareModal } from "../components/CompareModal";
import { previousOf } from "../lib/history.server";
import { ClientOnly } from "../components/ClientOnly";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);
  const shop = session.shop;
  const url = new URL(request.url);
  const q = url.searchParams.get("q") || "";
  const kindFilter = (url.searchParams.get("kind") || "all") as "all" | JewelleryKind;
  const tryonFilter = (url.searchParams.get("tryon") || "all") as TryOnFilter;
  const statusFilter = (url.searchParams.get("status") || "all") as "all" | "ACTIVE" | "DRAFT" | "ARCHIVED";
  const page = Number(url.searchParams.get("page")) || 1;

  // Products come from our database. The first time (nothing synced yet), start a sync automatically.
  let shopRow = await getShop(shop);
  if (!shopRow.productsSyncedAt && !isSyncing(shopRow) && !shopRow.syncError) {
    await startSync(shop, admin as unknown as Admin);
    shopRow = await getShop(shop);
  }

  const [list, catalog, counts, bulk, quota] = await Promise.all([
    listFromDb(shop, { q, kind: kindFilter, tryon: tryonFilter, status: statusFilter, page }),
    catalogCounts(shop),
    // only images of products that still exist (a deleted / re-imported product leaves its old row behind)
    db.product.findMany({ where: { shop }, select: { productId: true } })
      .then((ps) => db.tryOnAsset.groupBy({ by: ["status"], where: { shop, productId: { in: ps.map((p) => p.productId) } }, _count: true })),
    bulkCounts(shop),
    usesAI() ? quotaLeft(shop) : Promise.resolve(Infinity),
  ]);
  const assets = await db.tryOnAsset.findMany({ where: { shop, productId: { in: list.rows.map((p) => p.productId) } } });
  const byId = new Map(assets.map((a) => [a.productId, a]));

  return {
    q, kindFilter, tryonFilter, statusFilter,
    page: list.page, pages: list.pages, total: list.total,
    catalog,
    bulk,
    quota: Number.isFinite(quota) ? quota : null,   // null = no AI_MONTHLY_LIMIT
    usesAI: usesAI(),
    paused: shopRow.queuePaused,
    sync: { running: isSyncing(shopRow), at: shopRow.productsSyncedAt?.toISOString() ?? null, error: shopRow.syncError },
    canGenerate: canGenerate(),
    counts: Object.fromEntries(counts.map((c) => [c.status, c._count])) as Partial<Record<AssetStatus, number>>,
    products: list.rows.map((r) => {
      const p = { id: r.productId, title: r.title, mediaId: r.mediaId, mediaUrl: r.mediaUrl, detectedKind: r.detectedKind };
      const a = byId.get(r.productId);
      return {
        ...p,
        thumb: r.thumbUrl,
        description: r.description,
        productType: r.productType,
        status: r.status,
        kind: effectiveKind(p, a),   // ring / bracelet / other (merchant's choice, else detected)
        kindManual: !!a?.kindManual,
        tryon: {
          status: (a?.status ?? "none") as AssetStatus,
          image: a?.resultUrl ?? null,
          view: (a?.view ?? "photo") as AssetView,
          error: a?.error ?? null,
          // the main photo is newer than the one the try-on image was made from
          stale: !!a && a.status === "ready" && !!(a.chosenMediaId ?? p.mediaId) && !!a.sourceMediaId && a.sourceMediaId !== (a.chosenMediaId ?? p.mediaId),   // vs the chosen photo
          enabled: a?.enabled ?? true,   // "On store" toggle
          hasPrevious: !!previousOf(a),   // a backup image exists → "Restore"
          previousImage: previousOf(a)?.resultUrl ?? null,   // shown next to the current one, to compare
        },
      };
    }),
  };
};

type ActionData = { ok: boolean; queued?: number; limited?: boolean; skipped?: number; cancelled?: number; error?: string; sync?: "started" | "running" };

export const action = async ({ request }: ActionFunctionArgs): Promise<ActionData> => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");

  if (intent === "sync") {
    const started = await startSync(session.shop, admin as unknown as Admin);
    return { ok: true, sync: started ? "started" : "running" };
  }

  if (intent === "generate") {
    // Only the id comes from the browser; the photo is looked up from Shopify
    const product = await fetchProduct(admin, String(form.get("productId")));
    if (!product) return { ok: false, error: "Product not found" };
    const row = await enqueue(session.shop, product, { force: true });
    return { ok: row.status === "queued", error: row.status === "failed" ? row.error ?? undefined : undefined };
  }

  if (intent === "bulk") {
    // Picks the products from our database (no Shopify calls), answers at once, and queues them in the
    // background. The worker then generates them one by one; the dashboard shows the progress.
    const kind = (["ring", "bracelet"].includes(String(form.get("kind"))) ? form.get("kind") : "all") as BulkKind;
    let list = await bulkCandidates(session.shop, kind);
    const left = usesAI() ? await quotaLeft(session.shop) : Infinity;
    const limited = list.length > left;
    if (limited) list = list.slice(0, left);
    await setPaused(session.shop, false);
    queueInBackground(session.shop, list, (shop, p) => enqueue(shop, p));
    return { ok: true, queued: list.length, limited };
  }

  if (intent === "selected") {
    // The ticked rows. Regenerates ready / failed ones too (the merchant chose them); skips queued, generating, uploaded.
    let ids: string[] = [];
    try { ids = JSON.parse(String(form.get("ids") || "[]")).filter((x: unknown) => typeof x === "string").slice(0, 250); } catch { /* bad input */ }
    let list = await selectedCandidates(session.shop, ids);
    const left = usesAI() ? await quotaLeft(session.shop) : Infinity;
    const limited = list.length > left;
    if (limited) list = list.slice(0, left);
    await setPaused(session.shop, false);
    queueInBackground(session.shop, list, (shop, p) => enqueue(shop, p, { force: true }));
    return { ok: true, queued: list.length, limited, skipped: ids.length - list.length };
  }

  if (intent === "pause" || intent === "resume") {
    await setPaused(session.shop, intent === "pause");
    return { ok: true };
  }
  if (intent === "cancel") {
    stopBulk(session.shop);
    const n = await cancelQueued(session.shop);
    await setPaused(session.shop, false);
    return { ok: true, cancelled: n };
  }
  return { ok: false, error: "Unknown action" };
};

type ProductItem = ReturnType<typeof useLoaderData<typeof loader>>["products"][number];



const ago = (iso: string | null) => {
  if (!iso) return "never";
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(iso).toLocaleDateString();
};
const PRODUCT_STATUS: Record<string, { label: string; tone?: "success" | "info" | "attention" }> = {
  ACTIVE: { label: "Active", tone: "success" }, DRAFT: { label: "Draft", tone: "info" }, ARCHIVED: { label: "Archived" },
};

export default function Dashboard() {
  const { products, page, pages, total, q, counts, canGenerate, kindFilter, tryonFilter, statusFilter, catalog, sync, bulk, quota, usesAI, paused } = useLoaderData<typeof loader>();
  const { selectedResources, allResourcesSelected, handleSelectionChange, clearSelection } = useIndexResourceState(products);
  const selectedIds = allResourcesSelected ? products.map((p) => p.id) : selectedResources;
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkKind, setBulkKind] = useState<"all" | "ring" | "bracelet">("all");
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(q);
  const fetcher = useFetcher<typeof action>();
  const revalidator = useRevalidator();
  const [compare, setCompare] = useState<ProductItem | null>(null);

  // While a sync or a generation is running, refresh every 4 seconds
  const busy = sync.running || products.some((p) => isBusy(p.tryon.status)) || (counts.queued ?? 0) + (counts.processing ?? 0) > 0;
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => revalidator.state === "idle" && revalidator.revalidate(), 4000);
    return () => clearInterval(t);
  }, [busy, revalidator]);

  const post = (data: Record<string, string>) => fetcher.submit(data, { method: "post" });
  const pendingIntent = fetcher.state !== "idle" ? fetcher.formData?.get("intent") : null;
  const ready = (counts.ready ?? 0) + (counts.manual ?? 0);
  const tryable = catalog.byKind.ring + catalog.byKind.bracelet;   // products that can have a try-on image
  const result = fetcher.data;
  // Change one filter, keep the others, go back to page 1
  const setFilter = (key: string, value: string) => {
    const next = Object.fromEntries(params);
    if (!value || value === "all") delete next[key]; else next[key] = value;
    delete next.page;
    setParams(next);
  };
  const syncing = sync.running || pendingIntent === "sync";

  return (
    <Page
      title="Virtual Try-On"
      subtitle="Create try-on images for your rings and bracelets. Shoppers see them with “Try it on” on each product page."
      primaryAction={{ content: "Generate all", onAction: () => setBulkOpen(true), disabled: !canGenerate || !bulk.all || syncing, loading: pendingIntent === "bulk" }}
      secondaryActions={[{ content: syncing ? "Syncing…" : "Sync products", onAction: () => post({ intent: "sync" }), loading: syncing, disabled: syncing }]}
    >
      <style>{STYLES}</style>
      <Layout>
        {!canGenerate && (
          <Layout.Section>
            <Banner tone="critical" title="OpenAI key missing">Set OPENAI_API_KEY on the server, or use TRYON_GENERATOR=local.</Banner>
          </Layout.Section>
        )}
        {sync.error && !sync.running && (
          <Layout.Section>
            <Banner tone="critical" title="Product sync failed" action={{ content: "Try again", onAction: () => post({ intent: "sync" }) }}>{sync.error}</Banner>
          </Layout.Section>
        )}
        {((counts.queued ?? 0) > 0 || paused) && (
          <Layout.Section>
            <Banner
              tone={paused ? "warning" : "info"}
              title={paused ? `Paused · ${counts.queued ?? 0} waiting` : `Generating · ${counts.queued ?? 0} waiting, ${counts.processing ?? 0} in progress`}
              action={paused
                ? { content: "Resume", onAction: () => post({ intent: "resume" }), loading: pendingIntent === "resume" }
                : { content: "Pause", onAction: () => post({ intent: "pause" }), loading: pendingIntent === "pause" }}
              secondaryAction={{ content: "Cancel all waiting", onAction: () => post({ intent: "cancel" }) }}
            >
              {paused
                ? "Nothing new is generated until you resume. Cancel takes the waiting products out of the queue (no cost)."
                : "Images are made one by one in the background. Pause stops new ones from starting (the one in progress finishes)."}
            </Banner>
          </Layout.Section>
        )}
        {result?.cancelled !== undefined && (
          <Layout.Section><Banner tone="success">{result.cancelled} waiting product(s) taken out of the queue.</Banner></Layout.Section>
        )}
        {result?.queued !== undefined && (
          <Layout.Section>
            <Banner tone={result.limited ? "warning" : "success"}>
              {result.queued} product(s) queued. They are generated one by one in the background; you can close this page.
              {result.limited ? " Stopped at the monthly AI image limit (AI_MONTHLY_LIMIT)." : ""}
              {result.skipped ? ` ${result.skipped} skipped (no photo, "Other" type, uploaded, or already generating).` : ""}
            </Banner>
          </Layout.Section>
        )}

        <Layout.Section>
          <Card padding="0">
            <div className="tryon-stats">
              <Stat label="Products" value={catalog.products} note={sync.running ? "Syncing with Shopify…" : `Synced ${ago(sync.at)}`} />
              <Stat label="Rings" value={catalog.byKind.ring} note="Tried on a finger" onClick={() => setFilter("kind", "ring")} />
              <Stat label="Bracelets" value={catalog.byKind.bracelet} note="Tried on the wrist" onClick={() => setFilter("kind", "bracelet")} />
              <Stat label="Try-on ready" value={ready} of={tryable}
                note={(counts.queued ?? 0) + (counts.processing ?? 0) > 0
                  ? `${(counts.queued ?? 0) + (counts.processing ?? 0)} in progress`
                  : counts.failed ? `${counts.failed} failed` : tryable && ready >= tryable ? "All done" : `${Math.max(0, tryable - ready)} to generate`}
                noteTone={counts.failed && !((counts.queued ?? 0) + (counts.processing ?? 0)) ? "critical" : undefined}
                progress={tryable ? Math.round(ready / tryable * 100) : 0} />
            </div>
          </Card>
        </Layout.Section>

        <Layout.Section>
          <Card padding="0">
            <div style={{ padding: 12, display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
              <ButtonGroup variant="segmented">
                {(["all", "ring", "bracelet", "other"] as const).map((k) => (
                  <Button key={k} pressed={kindFilter === k} onClick={() => setFilter("kind", k)}>
                    {k === "all" ? "All" : k === "ring" ? "Rings" : k === "bracelet" ? "Bracelets" : "Other"}
                  </Button>
                ))}
              </ButtonGroup>
              <div style={{ minWidth: 170 }}>
                <Select label="Try-on" labelInline value={tryonFilter} onChange={(v) => setFilter("tryon", v)} options={[
                  { label: "Any", value: "all" }, { label: "Not generated", value: "none" }, { label: "Ready", value: "ready" },
                  { label: "Generating", value: "busy" }, { label: "Failed", value: "failed" }, { label: "Photo changed", value: "stale" },
                ]} />
              </div>
              <div style={{ minWidth: 150 }}>
                <Select label="Status" labelInline value={statusFilter} onChange={(v) => setFilter("status", v)} options={[
                  { label: "Any", value: "all" }, { label: "Active", value: "ACTIVE" }, { label: "Draft", value: "DRAFT" }, { label: "Archived", value: "ARCHIVED" },
                ]} />
              </div>
              <div style={{ flex: 1, minWidth: 220 }}>
                <TextField
                  label="Search" labelHidden placeholder="Search title, type, tag" value={search} onChange={setSearch} autoComplete="off"
                  clearButton onClearButtonClick={() => { setSearch(""); setFilter("q", ""); }}
                  onBlur={() => search !== q && setFilter("q", search)}
                  connectedRight={<Button onClick={() => setFilter("q", search)}>Search</Button>}
                />
              </div>
            </div>
            {!products.length ? (
              <Box padding="600">
                <BlockStack gap="200" inlineAlign="center">
                  <Text as="p" variant="headingSm">
                    {sync.running ? "Loading your products from Shopify…" : catalog.products ? "No products match these filters" : "No products yet"}
                  </Text>
                  {!sync.running && !catalog.products && <Button onClick={() => post({ intent: "sync" })}>Sync products</Button>}
                </BlockStack>
              </Box>
            ) : (
            <ClientOnly fallback={<Box padding="400"><SkeletonBodyText lines={6} /></Box>}>{() => (
            <IndexTable
              resourceName={{ singular: "product", plural: "products" }}
              itemCount={products.length}
              selectedItemsCount={allResourcesSelected ? "All" : selectedResources.length}
              onSelectionChange={handleSelectionChange}
              promotedBulkActions={[{
                content: `Generate selected (${selectedIds.length})`,
                disabled: !canGenerate,
                onAction: () => { post({ intent: "selected", ids: JSON.stringify(selectedIds) }); clearSelection(); },
              }]}
              headings={[{ title: "Product" }, { title: "Status" }, { title: "Show try-on" }, { title: "Try-on image" }, { title: "", alignment: "end" }]}
              pagination={{
                hasNext: page < pages,
                hasPrevious: page > 1,
                label: `Page ${page} of ${pages} · ${total} products`,
                onNext: () => setParams({ ...Object.fromEntries(params), page: String(page + 1) }),
                onPrevious: () => setParams({ ...Object.fromEntries(params), page: String(page - 1) }),
              }}
            >
              {products.map((p, i) => {
                const st = STATUS[p.tryon.status];
                const ps = PRODUCT_STATUS[p.status] ?? { label: p.status };
                const pending = pendingIntent === "generate" && fetcher.formData?.get("productId") === p.id;
                return (
                  <IndexTable.Row id={p.id} key={p.id} position={i} selected={selectedIds.includes(p.id)}>
                    {/* Product: photo, name (2 lines max), type · store status */}
                    <IndexTable.Cell>
                      <div style={{ display: "flex", gap: 12, alignItems: "center", width: 330 }}>
                        <ClickableThumb src={p.thumb} alt={p.title} onClick={() => setCompare(p)} size={44} />
                        <div style={{ minWidth: 0, whiteSpace: "normal" }}>
                          <a href={`/app/products/${numericId(p.id)}`} title={p.title}
                            onClick={(e) => { e.preventDefault(); e.stopPropagation(); navigate(`/app/products/${numericId(p.id)}`); }}
                            style={{ ...CLAMP(2), color: "#303030", fontWeight: 600, fontSize: 13, lineHeight: "18px", textDecoration: "none" }}
                            className="tryon-title">{p.title}</a>
                          <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 4, fontSize: 12, color: "#616161" }}>
                            <span>{KIND_LABEL[p.kind]}{p.kindManual ? " (set by you)" : ""}</span>
                            <span style={{ color: "#c9c9c9" }}>•</span>
                            <span style={{ color: p.status === "ACTIVE" ? "#0c5132" : "#616161" }}>{ps.label}</span>
                          </div>
                        </div>
                      </div>
                    </IndexTable.Cell>
                    {/* Status: badge(s) + error, all starting on the same line in every row */}
                    <IndexTable.Cell>
                      <div style={{ width: 230, whiteSpace: "normal" }}>
                        <InlineStack gap="100">
                          <Badge tone={st.tone}>{st.label}</Badge>
                          {p.tryon.stale && <Badge tone="warning">Photo changed</Badge>}
                        </InlineStack>
                        {p.tryon.status === "failed" && p.tryon.error &&
                          <div title={p.tryon.error} style={{ ...CLAMP(2), color: "#8e1f0b", fontSize: 12, lineHeight: "16px", marginTop: 4 }}>{p.tryon.error}</div>}
                      </div>
                    </IndexTable.Cell>
                    {/* Show try-on: only when there is a try-on image */}
                    <IndexTable.Cell>
                      {p.tryon.image && (p.tryon.status === "ready" || p.tryon.status === "manual")
                        ? <ShowOnStoreToggle productId={p.id} enabled={p.tryon.enabled} />
                        : <Text as="span" tone="subdued">—</Text>}
                    </IndexTable.Cell>
                    {/* Try-on image: only the current one (previous + Restore are on the product page) */}
                    <IndexTable.Cell>
                      {p.tryon.image
                        ? <ClickableThumb src={p.tryon.image} alt="Try-on" onClick={() => setCompare(p)} size={44} />
                        : <div style={{ width: 44, height: 44, borderRadius: 8, border: "1px dashed #c9cccf", display: "flex", alignItems: "center", justifyContent: "center", color: "#8c9196" }}>—</div>}
                    </IndexTable.Cell>
                    {/* Actions: the main one + ⋯ for the rest */}
                    <IndexTable.Cell>
                      <RowActions p={p} pending={pending} canGenerate={canGenerate}
                        onGenerate={() => post({ intent: "generate", productId: p.id })}
                        onCompare={() => setCompare(p)}
                        onOpen={() => navigate(`/app/products/${numericId(p.id)}`)} />
                    </IndexTable.Cell>
                  </IndexTable.Row>
                );
              })}
            </IndexTable>
            )}</ClientOnly>
            )}
          </Card>
        </Layout.Section>
      </Layout>

      <Modal
        open={bulkOpen} onClose={() => setBulkOpen(false)} title="Generate try-on images"
        primaryAction={{ content: `Generate ${bulk[bulkKind]} image${bulk[bulkKind] === 1 ? "" : "s"}`, disabled: !bulk[bulkKind],
          onAction: () => { post({ intent: "bulk", kind: bulkKind }); setBulkOpen(false); } }}
        secondaryActions={[{ content: "Cancel", onAction: () => setBulkOpen(false) }]}
      >
        <Modal.Section>
          <BlockStack gap="300">
            <Text as="p">Makes a try-on image for every ring and bracelet that doesn't have one yet (active and draft products with a photo). Products that are ready, uploaded, generating or failed are skipped.</Text>
            <Select label="Which products" value={bulkKind} onChange={(v) => setBulkKind(v as typeof bulkKind)} options={[
              { label: `Rings and bracelets (${bulk.all})`, value: "all" },
              { label: `Only rings (${bulk.ring})`, value: "ring" },
              { label: `Only bracelets (${bulk.bracelet})`, value: "bracelet" },
            ]} />
            <Text as="p" tone="subdued">
              Takes about 30–60 seconds per image, one at a time ({Math.max(1, Math.round(bulk[bulkKind] * 45 / 60))} min for {bulk[bulkKind]}). It runs in the background, so you can close this page.
            </Text>
            {usesAI && <Banner tone="warning">Each image is a paid OpenAI request.{quota !== null ? ` Monthly limit left: ${quota}${quota < bulk[bulkKind] ? ` — only the first ${quota} will be queued.` : "."}` : " No monthly limit is set (AI_MONTHLY_LIMIT)."}</Banner>}
          </BlockStack>
        </Modal.Section>
      </Modal>

      <CompareModal
        open={!!compare} onClose={() => setCompare(null)} title={compare?.title ?? ""}
        photo={compare?.mediaUrl ?? null} tryon={compare?.tryon.image ?? null} view={compare?.tryon.view ?? "photo"} kind={compare?.kind}
        previous={compare?.tryon.previousImage ?? null}
      />
    </Page>
  );
}



/** CSS for "at most n lines, then …" */
const CLAMP = (n: number): React.CSSProperties => ({ display: "-webkit-box", WebkitLineClamp: n, WebkitBoxOrient: "vertical", overflow: "hidden" });

/* "On store" in a row: show / hide this product's try-on on the store (saved at once, like the product page). */
function ShowOnStoreToggle({ productId, enabled }: { productId: string; enabled: boolean }) {
  const f = useFetcher<{ ok: boolean; message?: string; error?: string }>();
  const shopify = useAppBridge();
  const revalidator = useRevalidator();
  const [on, setOn] = useState(enabled);
  useEffect(() => setOn(enabled), [enabled]);
  useEffect(() => {
    if (f.state !== "idle" || !f.data) return;
    if (f.data.ok) shopify.toast.show(f.data.message || "Saved");
    else { shopify.toast.show(f.data.error || "Could not save", { isError: true }); setOn(enabled); }
    revalidator.revalidate();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [f.state, f.data]);
  const busy = f.state !== "idle";
  return (
    <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} role="presentation"
      style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <button type="button" role="switch" aria-checked={on} aria-label="Show the try-on on the store" disabled={busy}
        title={on ? "Shown on the store: click to hide" : "Hidden on the store: click to show"}
        onClick={() => { const v = !on; setOn(v); f.submit({ intent: "enabled", enabled: String(v) }, { method: "post", action: `/app/products/${numericId(productId)}` }); }}
        style={{ position: "relative", width: 40, height: 22, flex: "none", borderRadius: 11, border: 0, padding: 0, cursor: "pointer",
          background: on ? "#303030" : "#cccccc", transition: "background .15s", opacity: busy ? .6 : 1 }}>
        <span style={{ position: "absolute", top: 2, left: on ? 20 : 2, width: 18, height: 18, borderRadius: "50%", background: "#fff",
          boxShadow: "0 1px 2px rgba(0,0,0,.3)", transition: "left .15s" }} />
      </button>
      <span style={{ fontSize: 12, color: on ? "#303030" : "#8a8a8a" }}>{on ? "Shown" : "Hidden"}</span>
    </div>
  );
}

const STYLES = `
  .tryon-stats { display: grid; grid-template-columns: repeat(4, 1fr); }
  .tryon-stats > * + * { border-left: 1px solid #ebebeb; }
  @media (max-width: 760px) { .tryon-stats { grid-template-columns: repeat(2, 1fr); } .tryon-stats > *:nth-child(3) { border-left: 0; } .tryon-stats > *:nth-child(n+3) { border-top: 1px solid #ebebeb; } }
  .tryon-stat { padding: 16px 20px; min-height: 112px; display: flex; flex-direction: column; gap: 6px; text-align: left; background: none; border: 0; font: inherit; }
  button.tryon-stat { cursor: pointer; } button.tryon-stat:hover { background: #f7f7f7; }
  .tryon-title:hover { text-decoration: underline !important; color: #005bd3 !important; }
`;

/** One part of the summary card: label, big number (optionally "of N" + progress), a short note. */
function Stat({ label, value, of, note, noteTone, progress, onClick }: {
  label: string; value: number; of?: number; note: string; noteTone?: "critical"; progress?: number; onClick?: () => void;
}) {
  const body = (
    <>
      <Text as="span" variant="bodySm" tone="subdued" fontWeight="medium">{label}</Text>
      <InlineStack gap="100" blockAlign="baseline">
        <Text as="span" variant="heading2xl">{value}</Text>
        {of != null && <Text as="span" tone="subdued">of {of}</Text>}
      </InlineStack>
      {progress != null && <ProgressBar progress={progress} size="small" tone="success" />}
      <Text as="span" variant="bodySm" tone={noteTone ?? "subdued"}>{note}</Text>
    </>
  );
  return onClick
    ? <button type="button" className="tryon-stat" onClick={onClick} title={`Show only ${label.toLowerCase()}`}>{body}</button>
    : <div className="tryon-stat">{body}</div>;
}

/** Toasts the result of a row fetcher (upload) and refreshes the list. */
function useResultToast(f: { state: string; data?: { ok: boolean; message?: string; error?: string } }) {
  const shopify = useAppBridge();
  const revalidator = useRevalidator();
  useEffect(() => {
    if (f.state !== "idle" || !f.data) return;
    if (f.data.ok) shopify.toast.show(f.data.message || "Done");
    else shopify.toast.show(f.data.error || "Something went wrong", { isError: true });
    revalidator.revalidate();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [f.state, f.data]);
}

/* Row actions: the main one (Generate / Regenerate) and a ⋯ menu with Upload image (the merchant's own try-on PNG),
   Compare and Open product (previous image + Restore are on the product page). Clicks never select the table row. */
function RowActions({ p, pending, canGenerate, onGenerate, onCompare, onOpen }: {
  p: { id: string; kind: string; mediaUrl: string | null; tryon: { status: AssetStatus; hasPrevious: boolean } };
  pending: boolean; canGenerate: boolean; onGenerate: () => void; onCompare: () => void; onOpen: () => void;
}) {
  const [open, setOpen] = useState(false);
  const upload = useFetcher<{ ok: boolean; message?: string; error?: string }>();
  useResultToast(upload);
  const input = useRef<HTMLInputElement>(null);
  const action = `/app/products/${numericId(p.id)}`;
  const busy = isBusy(p.tryon.status), other = p.kind === "other";
  return (
    <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()} role="presentation"
      style={{ display: "flex", gap: 8, justifyContent: "flex-end", alignItems: "center" }}>
      <input ref={input} type="file" accept="image/png" hidden onClick={(e) => e.stopPropagation()} onChange={(e) => {
        const file = e.target.files?.[0]; e.target.value = ""; if (!file) return;
        const fd = new FormData(); fd.append("intent", "upload"); fd.append("file", file);
        upload.submit(fd, { method: "post", action, encType: "multipart/form-data" });
      }} />
      <Button size="slim" variant={p.tryon.status === "none" ? "primary" : "secondary"}
        disabled={!p.mediaUrl || !canGenerate || busy || other} loading={pending}
        onClick={onGenerate}>{p.tryon.status === "none" ? "Generate" : "Regenerate"}</Button>
      <Popover active={open} onClose={() => setOpen(false)} preferredAlignment="right"
        activator={<Button size="slim" accessibilityLabel="More actions" loading={upload.state !== "idle"} onClick={() => setOpen((o) => !o)}>⋯</Button>}>
        <ActionList actionRole="menuitem" onActionAnyItem={() => setOpen(false)} items={[
          { content: "Upload image…", helpText: "Your own PNG, transparent background", disabled: other || busy, onAction: () => input.current?.click() },
          { content: "Compare photo and try-on", onAction: onCompare },
          { content: "Open product page", onAction: onOpen },
        ]} />
      </Popover>
    </div>
  );
}
