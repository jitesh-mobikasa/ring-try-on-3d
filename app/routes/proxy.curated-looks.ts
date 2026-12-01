/* App proxy: https://<store>/apps/ring-tryon/curated-looks → this route.
   Returns the merchant's curated looks for the try-on viewer.
   Public (no customer auth needed) — the viewer fetches these when it opens.

   GET → { looks: [{ name, items: [{ key, finger }] }] } */
import type { LoaderFunctionArgs } from "@remix-run/node";
import { authenticate } from "../shopify.server";
import db from "../db.server";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
});

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.public.appProxy(request);
  const shop = new URL(request.url).searchParams.get("shop") ?? "";
  if (!shop) return json({ looks: [] });

  const rows = await db.curatedLook.findMany({
    where: { shop }, orderBy: { sortOrder: "asc" },
    select: { name: true, items: true },
  });

  const looks = rows.map((r) => ({
    name: r.name,
    items: ((r.items as { productKey: string; finger: string }[]) ?? []).map((it) => ({
      key: it.productKey,
      finger: it.finger,
    })),
  }));

  return json({ looks });
};
