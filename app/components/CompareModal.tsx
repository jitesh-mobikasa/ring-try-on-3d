/* Large side-by-side view: the product photo vs the try-on image made from it. */
import type { ReactNode } from "react";
import { Badge, BlockStack, Box, InlineGrid, InlineStack, Modal, Text } from "@shopify/polaris";
import type { AssetView } from "@prisma/client";
import { withWidth } from "../lib/shared";

const CHECKER = "repeating-conic-gradient(#e9e9e9 0 25%, #ffffff 0 50%) 0 0 / 20px 20px";

interface CompareModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  photo: string | null;
  tryon: string | null;
  view: AssetView;
  kind?: "ring" | "bracelet" | "other";   // bracelets: front view on the wrist (not wrapped round a finger)
  previous?: string | null;   // the backup try-on image (shown as a third pane)
}

export function CompareModal({ open, onClose, title, photo, tryon, view, kind = "ring", previous = null }: CompareModalProps) {
  return (
    <Modal open={open} onClose={onClose} title={title} size="large">
      <Modal.Section>
        <InlineGrid columns={{ xs: 1, md: previous ? 3 : 2 }} gap="400">
          <Pane label="Product photo" note="Original image from Shopify" src={photo ? withWidth(photo, 1200) : null} />
          <Pane
            label="Try-on image"
            note={tryon ? "Checkerboard = transparent" : "Not generated yet"}
            src={tryon}
            checker
            badge={tryon && (
              <Badge tone={view === "top" || view === "worn" ? "success" : "info"}>
                {view === "worn" ? "Worn on the hand · bracelet layer"
                  : kind === "bracelet"
                  ? (view === "top" ? "Front view · on the wrist" : "Photo angle · on the wrist")
                  : (view === "top" ? "Top view · wraps the finger" : "Photo angle · flat")}
              </Badge>
            )}
          />
          {previous && <Pane label="Previous try-on image" note="Restore previous brings it back" src={previous} checker />}
        </InlineGrid>
      </Modal.Section>
    </Modal>
  );
}

interface PaneProps { label: string; note: string; src: string | null; checker?: boolean; badge?: ReactNode }

function Pane({ label, note, src, checker = false, badge }: PaneProps) {
  return (
    <BlockStack gap="200">
      <InlineStack align="space-between" blockAlign="center">
        <Text as="h3" variant="headingSm">{label}</Text>
        {badge}
      </InlineStack>
      <Box borderRadius="200" borderWidth="025" borderColor="border" overflowX="hidden" overflowY="hidden">
        <div style={{ background: checker ? CHECKER : "#fff", minHeight: 360, display: "flex", alignItems: "center", justifyContent: "center" }}>
          {src ? (
            <a href={src} target="_blank" rel="noreferrer" title="Open full size in a new tab">
              <img src={src} alt={label} style={{ maxWidth: "100%", maxHeight: "60vh", display: "block" }} />
            </a>
          ) : (
            <Text as="p" tone="subdued">—</Text>
          )}
        </div>
      </Box>
      <Text as="p" variant="bodySm" tone="subdued">{note}{src ? " · click to open full size" : ""}</Text>
    </BlockStack>
  );
}


interface ClickableThumbProps { src: string | null; alt: string; onClick: () => void; size?: number }

/** A thumbnail that opens the comparison when clicked. */
/** Shopify's CDN now and then answers 502 for a file that is fine: try again twice, a moment later. */
export function retryImage(e: React.SyntheticEvent<HTMLImageElement>) {
  const img = e.currentTarget, n = Number(img.dataset.retry || 0);
  if (n >= 2) return;
  img.dataset.retry = String(n + 1);
  const u = new URL(img.src); u.searchParams.set("retry", String(n + 1));
  setTimeout(() => { img.src = u.toString(); }, 800 * (n + 1));
}

export function ClickableThumb({ src, alt, onClick, size = 48 }: ClickableThumbProps) {
  if (!src) return <Text as="span" tone="subdued">—</Text>;
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onClick(); }}
      title="Click to compare"
      style={{ padding: 0, border: "1px solid #e3e3e3", borderRadius: 8, background: CHECKER, cursor: "zoom-in", width: size, height: size, minWidth: size, flex: "none", overflow: "hidden" }}
    >
      <img src={src} alt={alt} onError={retryImage} style={{ width: "100%", height: "100%", objectFit: "contain", display: "block" }} />
    </button>
  );
}
