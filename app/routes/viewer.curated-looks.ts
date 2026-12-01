/* Simple public endpoint called by the viewer iframe (same-origin).
   Custom single-shop app — returns all curated looks, no shop filter needed. */
import db from "../db.server";

export const loader = async () => {
  const rows = await db.curatedLook.findMany({
    orderBy: { sortOrder: "asc" },
    select: { name: true, items: true },
  });

  const looks = rows.map((r) => ({
    name: r.name,
    items: ((r.items as { productKey: string; finger: string }[]) ?? []).map((it) => ({
      key: it.productKey,
      finger: it.finger,
    })),
  }));

  return new Response(JSON.stringify({ looks }), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
};
