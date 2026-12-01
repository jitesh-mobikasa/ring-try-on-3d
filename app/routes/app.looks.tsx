/* Curated Looks: merchant-created preset ring stacks shown in the try-on's Looks tab. */
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node";
import { useFetcher, useLoaderData } from "@remix-run/react";
import {
  Autocomplete, BlockStack, Box, Button, Card, EmptyState,
  Icon, InlineStack, Layout, Modal, Page,
  ResourceItem, ResourceList, Select, Text, TextField, Thumbnail,
} from "@shopify/polaris";
import { SearchIcon } from "@shopify/polaris-icons";
import { DeleteIcon, EditIcon, PlusIcon } from "@shopify/polaris-icons";
import type { Prisma } from "@prisma/client";
import { useCallback, useEffect, useState } from "react";
import { authenticate } from "../shopify.server";
import db from "../db.server";

const FINGERS = ["thumb", "index", "middle", "ring", "pinky"] as const;
type Finger = (typeof FINGERS)[number];

interface LookItem { productKey: string; finger: Finger }
interface CuratedLook {
  id: string; name: string; sortOrder: number; createdAt: string;
  items: LookItem[];
}
interface ProductRow { productId: string; title: string; thumbUrl: string | null }

// ── Loader ───────────────────────────────────────────────────────────────────
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;

  // Only rings that have a ready try-on image (so they actually work in the viewer)
  const readyAssets = await db.tryOnAsset.findMany({
    where: { shop, status: "ready" },
    select: { productId: true },
  });
  const readyProductIds = new Set(readyAssets.map((a) => a.productId));

  const [looks, allRingProducts] = await Promise.all([
    db.curatedLook.findMany({
      where: { shop }, orderBy: { sortOrder: "asc" },
      select: { id: true, name: true, sortOrder: true, createdAt: true, items: true },
    }),
    db.product.findMany({
      where: { shop, status: "ACTIVE", detectedKind: "ring" },
      orderBy: { title: "asc" },
      select: { productId: true, title: true, thumbUrl: true },
    }),
  ]);
  const products = allRingProducts.filter((p: ProductRow) => readyProductIds.has(p.productId));

  return {
    looks: looks.map((l) => ({
      ...l,
      createdAt: l.createdAt.toISOString(),
      items: (l.items as unknown as LookItem[]) ?? [],
    })) as CuratedLook[],
    products: products as ProductRow[],
  };
};

// ── Action ───────────────────────────────────────────────────────────────────
export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = session.shop;
  const form = await request.formData();
  const intent = form.get("intent") as string;

  const parseAndValidateItems = (raw: string): { items?: LookItem[]; error?: string } => {
    let items: LookItem[] = [];
    try { items = JSON.parse(raw); } catch { items = []; }
    items = items.filter((it) => it.productKey && FINGERS.includes(it.finger)).slice(0, 10);
    if (!items.length) return { error: "Add at least one ring to the look" };
    const perFinger: Record<string, number> = {};
    for (const it of items) perFinger[it.finger] = (perFinger[it.finger] ?? 0) + 1;
    const overloaded = Object.entries(perFinger).find(([, n]) => n > 3);
    if (overloaded) return { error: `Max 3 rings per finger (${overloaded[0]} has ${overloaded[1]})` };
    const seen = new Set<string>();
    for (const it of items) {
      const key = `${it.productKey}:${it.finger}`;
      if (seen.has(key)) return { error: "Duplicate ring on the same finger — remove the duplicate" };
      seen.add(key);
    }
    return { items };
  };

  if (intent === "create") {
    const name = String(form.get("name") ?? "").trim().slice(0, 80);
    if (!name) return { error: "Name is required" };
    const { items, error } = parseAndValidateItems(String(form.get("items") ?? "[]"));
    if (error) return { error };
    const count = await db.curatedLook.count({ where: { shop } });
    await db.curatedLook.create({ data: { shop, name, items: items as unknown as Prisma.InputJsonValue, sortOrder: count } });
    return { ok: true };
  }

  if (intent === "update") {
    const id = String(form.get("id") ?? "");
    const name = String(form.get("name") ?? "").trim().slice(0, 80);
    if (!name) return { error: "Name is required" };
    const { items, error } = parseAndValidateItems(String(form.get("items") ?? "[]"));
    if (error) return { error };
    await db.curatedLook.updateMany({ where: { id, shop }, data: { name, items: items as unknown as Prisma.InputJsonValue } });
    return { ok: true };
  }

  if (intent === "delete") {
    const id = String(form.get("id") ?? "");
    await db.curatedLook.deleteMany({ where: { id, shop } });
    return { ok: true };
  }

  return { error: "Unknown intent" };
};

// ── Component ─────────────────────────────────────────────────────────────────
export default function LooksPage() {
  const { looks, products } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";

  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null); // null = create, id = edit
  const [name, setName] = useState("");
  const [items, setItems] = useState<LookItem[]>([{ productKey: "", finger: "ring" }]);
  const [searchQueries, setSearchQueries] = useState<string[]>([""]);

  const productMap = Object.fromEntries(products.map((p) => [numericId(p.productId), p]));

  const openCreate = useCallback(() => {
    setEditingId(null);
    setName("");
    setItems([{ productKey: "", finger: "ring" }]);
    setSearchQueries([""]);
    setModalOpen(true);
  }, []);

  const openEdit = useCallback((look: CuratedLook) => {
    setEditingId(look.id);
    setName(look.name);
    setItems(look.items.length ? look.items : [{ productKey: "", finger: "ring" }]);
    setSearchQueries(
      look.items.length
        ? look.items.map((it) => productMap[it.productKey]?.title ?? it.productKey)
        : [""]
    );
    setModalOpen(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [looks, products]);

  const closeModal = useCallback(() => {
    setModalOpen(false);
    setEditingId(null);
  }, []);

  // Close modal on success
  useEffect(() => {
    if (fetcher.data && "ok" in fetcher.data && fetcher.data.ok) closeModal();
  }, [fetcher.data, closeModal]);

  const addRow = useCallback(() => {
    setItems((prev) => [...prev, { productKey: "", finger: "ring" }]);
    setSearchQueries((prev) => [...prev, ""]);
  }, []);
  const removeRow = useCallback((i: number) => {
    setItems((prev) => prev.filter((_, idx) => idx !== i));
    setSearchQueries((prev) => prev.filter((_, idx) => idx !== i));
  }, []);
  const setRow = useCallback((i: number, patch: Partial<LookItem>) =>
    setItems((prev) => prev.map((it, idx) => idx === i ? { ...it, ...patch } : it)), []);

  const productOptionsFor = (rowIdx: number) => {
    const usedElsewhere = new Set(items.map((it, i) => i !== rowIdx ? it.productKey : "").filter(Boolean));
    return products.map((p) => {
      const val = numericId(p.productId);
      return { label: p.title, value: val, disabled: usedElsewhere.has(val) };
    });
  };
  const fingerOptions = FINGERS.filter((f) => f !== "thumb").map((f) => ({ label: f.charAt(0).toUpperCase() + f.slice(1), value: f }));

  const submitSave = useCallback(() => {
    fetcher.submit(
      { intent: editingId ? "update" : "create", ...(editingId ? { id: editingId } : {}), name, items: JSON.stringify(items) },
      { method: "POST" },
    );
  }, [fetcher, editingId, name, items]);

  const deleteLook = useCallback((id: string) => {
    if (!confirm("Delete this look? This cannot be undone.")) return;
    fetcher.submit({ intent: "delete", id }, { method: "POST" });
  }, [fetcher]);

  const error = fetcher.data && "error" in fetcher.data ? fetcher.data.error : null;

  const rowWarnings = items.map((it, i) => {
    if (!it.productKey) return null;
    if (items.filter((x) => x.finger === it.finger).length > 3) return `${it.finger} finger already has 3 rings (max)`;
    if (items.some((x, j) => j !== i && x.productKey === it.productKey && x.finger === it.finger))
      return "Same ring on the same finger — remove the duplicate";
    return null;
  });
  const hasWarnings = rowWarnings.some(Boolean);
  const canSave = !!name.trim() && items.some((it) => it.productKey) && !hasWarnings;

  return (
    <Page
      title="Curated Looks"
      subtitle="Preset ring stacks shown in the try-on's Looks tab"
      primaryAction={{ content: "New look", icon: PlusIcon, onAction: openCreate }}
    >
      <Layout>
        <Layout.Section>
          {looks.length === 0 ? (
            <Card>
              <EmptyState
                heading="No curated looks yet"
                action={{ content: "Create a look", onAction: openCreate }}
                image=""
              >
                <p>Create preset ring combinations (e.g. "Bridal Stack") that shoppers can try on with one click.</p>
              </EmptyState>
            </Card>
          ) : (
            <Card padding="0">
              <ResourceList
                resourceName={{ singular: "look", plural: "looks" }}
                items={looks}
                renderItem={(look) => {
                  const thumbs = look.items.slice(0, 4).map((it) => productMap[it.productKey]).filter(Boolean);
                  return (
                    <ResourceItem
                      id={look.id}
                      onClick={() => openEdit(look)}
                      shortcutActions={[
                        { content: "Edit", icon: EditIcon, onAction: () => openEdit(look) },
                        { content: "Delete", icon: DeleteIcon, onAction: () => deleteLook(look.id) },
                      ]}
                    >
                      <InlineStack gap="400" align="start" blockAlign="center">
                        <InlineStack gap="100">
                          {thumbs.map((p, i) => (
                            <Thumbnail key={i} source={p!.thumbUrl || ""} alt={p!.title} size="small" />
                          ))}
                        </InlineStack>
                        <BlockStack gap="100">
                          <Text as="p" fontWeight="semibold">{look.name}</Text>
                          <Text as="p" tone="subdued">
                            {look.items.length} ring{look.items.length !== 1 ? "s" : ""} ·{" "}
                            {look.items.map((it) => {
                              const p = productMap[it.productKey];
                              return p ? `${p.title} (${it.finger})` : it.productKey;
                            }).join(", ")}
                          </Text>
                        </BlockStack>
                      </InlineStack>
                    </ResourceItem>
                  );
                }}
              />
            </Card>
          )}
        </Layout.Section>
      </Layout>

      <Modal
        open={modalOpen}
        onClose={closeModal}
        title={editingId ? "Edit look" : "New curated look"}
        primaryAction={{ content: "Save look", onAction: submitSave, loading: busy, disabled: !canSave }}
        secondaryActions={[{ content: "Cancel", onAction: closeModal }]}
      >
        <Modal.Section>
          <BlockStack gap="400">
            {error && <Banner tone="critical">{error}</Banner>}
            <TextField
              label="Look name"
              value={name}
              onChange={setName}
              placeholder='e.g. "Bridal Stack"'
              autoComplete="off"
            />
            <BlockStack gap="200">
              <Text as="p" fontWeight="semibold">Rings</Text>
              {items.map((it, i) => (
                <BlockStack key={i} gap="100">
                  <InlineStack gap="200" blockAlign="end">
                    <Box width="55%">
                      <Autocomplete
                        options={productOptionsFor(i).filter((o) =>
                          !searchQueries[i] || o.label.toLowerCase().includes(searchQueries[i].toLowerCase())
                        )}
                        selected={it.productKey ? [it.productKey] : []}
                        onSelect={([v]) => {
                          const title = products.find((p) => numericId(p.productId) === v)?.title ?? "";
                          setRow(i, { productKey: v ?? "" });
                          setSearchQueries((q) => q.map((s, j) => j === i ? title : s));
                        }}
                        textField={
                          <Autocomplete.TextField
                            label={`Ring ${i + 1}`}
                            value={searchQueries[i] ?? ""}
                            onChange={(v) => {
                              setSearchQueries((q) => q.map((s, j) => j === i ? v : s));
                              if (!v) setRow(i, { productKey: "" });
                            }}
                            prefix={<Icon source={SearchIcon} />}
                            placeholder="Search rings…"
                            autoComplete="off"
                          />
                        }
                      />
                    </Box>
                    <Box width="30%">
                      <Select
                        label="Finger"
                        options={fingerOptions}
                        value={it.finger}
                        onChange={(v) => setRow(i, { finger: v as Finger })}
                      />
                    </Box>
                    {items.length > 1 && (
                      <Box paddingBlockEnd="100">
                        <Button icon={DeleteIcon} variant="plain" tone="critical" onClick={() => removeRow(i)} accessibilityLabel="Remove ring" />
                      </Box>
                    )}
                  </InlineStack>
                  {rowWarnings[i] && (
                    <Text as="p" tone="caution" variant="bodySm">⚠ {rowWarnings[i]}</Text>
                  )}
                </BlockStack>
              ))}
              {items.length < 5 && (
                <Button variant="plain" icon={PlusIcon} onClick={addRow}>Add another ring</Button>
              )}
            </BlockStack>
          </BlockStack>
        </Modal.Section>
      </Modal>
    </Page>
  );
}

function Banner({ tone, children }: { tone: string; children: React.ReactNode }) {
  return <div style={{ padding: "12px 16px", background: tone === "critical" ? "#fff4f4" : "#f4f6f8", borderRadius: 8, color: "#bf0711" }}>{children}</div>;
}

function numericId(gid: string) {
  return gid.replace(/^gid:\/\/shopify\/\w+\//, "");
}
