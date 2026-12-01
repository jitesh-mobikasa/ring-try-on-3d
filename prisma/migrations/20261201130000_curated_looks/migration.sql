CREATE TABLE "curated_looks" (
  "id"         TEXT         NOT NULL PRIMARY KEY,
  "shop"       TEXT         NOT NULL,
  "name"       TEXT         NOT NULL,
  "items"      JSONB        NOT NULL DEFAULT '[]',
  "sort_order" INTEGER      NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX "curated_looks_shop_sort_order_idx" ON "curated_looks"("shop", "sort_order");
