import type { ActionFunctionArgs } from "@remix-run/node";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { dropFiles, filesOf, previousOf } from "../lib/history.server";
import { removeProduct } from "../lib/catalog.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, payload, admin } = await authenticate.webhook(request);
  const productId = `gid://shopify/Product/${payload.id}`;
  const asset = await db.tryOnAsset.findUnique({ where: { shop_productId: { shop, productId } } });
  await removeProduct(shop, productId);   // our copy of the product
  if (asset) {
    if (admin) await dropFiles(admin, [...filesOf(asset), ...filesOf(previousOf(asset))], []);   // current + backup
    await db.tryOnAsset.delete({ where: { id: asset.id } });
  }
  return new Response();
};
