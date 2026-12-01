# Ring Try-On — Shopify App

A custom Shopify app for **House of Hamara** that lets shoppers virtually try on rings (and bracelets) directly on a hand photo. The merchant uploads a ring product photo; the app generates a transparent try-on PNG once using OpenAI, saves it to Shopify, and serves a real-time try-on viewer on every product page.

---

## How it works

```
Merchant clicks "Generate" in the app dashboard
   ▼
Job queue  (DB: TryOnAsset.status = queued → processing)
   ▼
OpenAI gpt-image-* → transparent PNG → sharp trims margins
   ▼
Shopify Files  →  product metafield  tryon.asset = { image, scale, offsetY, … }
   ▼
Theme block reads metafield → "Try it on" button on the product page
   ▼
Viewer at /apps/ring-tryon/viewer — ring on a hand, switch rings, pick metal/size, add to cart
```

**Nothing runs automatically.** A product is processed only when the merchant clicks *Generate* or *Regenerate*. Every try-on after that loads the saved PNG from Shopify's CDN — no AI, no cost.

---

## Tech stack

| Layer | Technology |
|---|---|
| App server | TypeScript · Remix + Vite · Shopify App Remix |
| Admin UI | Shopify Polaris |
| Database | PostgreSQL + Prisma |
| Image generation | OpenAI Images API (`gpt-image-1` / `gpt-image-2.5-flare`) |
| Image processing | sharp (background removal, margin trim) |
| Try-on viewer | Vanilla JS + three.js (3D ring builder + photo-texture overlay) |
| Theme extension | Shopify Theme App Extension (liquid block + JS asset) |

---

## Project structure

```
ring-try-on/
├── app/
│   ├── shopify.server.ts            Shopify auth + install hook
│   ├── db.server.ts                 Prisma client
│   ├── components/
│   │   └── CompareModal.tsx         Side-by-side photo vs try-on comparison
│   ├── lib/
│   │   ├── jobs.server.ts           Background queue + worker + retries
│   │   ├── generator.server.ts      Photo → try-on PNG (local cutout or AI)
│   │   ├── openai.server.ts         OpenAI image generation
│   │   ├── cutout.server.ts         Free background removal (local path)
│   │   ├── files.server.ts          Upload / delete Shopify Files
│   │   ├── metafields.server.ts     tryon.asset metafield read/write
│   │   ├── products.server.ts       Read products from Shopify Admin API
│   │   ├── history.server.ts        Previous-version storage (Restore previous)
│   │   ├── graphql.server.ts        Typed Admin GraphQL helper
│   │   ├── shared.ts                Shared constants + helpers
│   │   └── errors.ts                NonRetryable error class
│   └── routes/
│       ├── app._index.tsx           Dashboard: products list, Generate / Regenerate
│       ├── app.products.$id.tsx     Product detail: compare, live preview, fit sliders, upload
│       ├── app.looks.tsx            Curated Looks admin: create / edit / delete preset stacks
│       ├── app.setup.tsx            One-click "Add block to theme"
│       ├── proxy.viewer.ts          App proxy → serves the viewer iframe
│       ├── proxy.products.ts        App proxy → product data for the viewer (byKeys, pagination)
│       ├── proxy.looks.ts           App proxy → saved shopper looks (My looks)
│       ├── proxy.curated-looks.ts   App proxy → curated looks (legacy, same-origin path preferred)
│       ├── viewer.curated-looks.ts  Same-origin JSON endpoint for curated looks
│       └── webhooks.*.ts            Product sync, delete, uninstall, GDPR compliance
├── public/
│   └── viewer/
│       ├── index.html               Try-on viewer (hand photo + three.js ring renderer)
│       └── hands.js                 Hand measurement data (finger positions, PIP joints, skin tones)
├── extensions/
│   └── tryon-theme/
│       ├── assets/tryon.js          Theme JS: opens the viewer iframe, handles postMessage
│       ├── blocks/tryon-button.liquid  "Try it on" button block (add to product page template)
│       └── snippets/tryon-product.liquid  Product JSON data passed to the viewer
├── theme-src/
│   └── tryon.js                     Unminified source for extensions/tryon-theme/assets/tryon.js
├── prisma/
│   ├── schema.prisma                DB schema (Session, Shop, Product, TryOnAsset, SavedLook, CuratedLook)
│   └── migrations/                  Incremental SQL migrations
├── tests/
│   └── e2e/                         End-to-end tests (npm run test:e2e)
├── tools/                           Dev utilities (hand measurement, demo catalog, carat data)
├── docker-compose.yml               Local PostgreSQL
├── shopify.app.toml                 App config (scopes, webhooks, proxy)
└── shopify.app.ring-try-on.toml    House of Hamara distribution config
```

---

## Prerequisites

- **Node.js** 20+
- **npm** 10+
- **Docker** (for local PostgreSQL) — or any hosted PostgreSQL instance
- **Shopify Partner account** with a development store
- **OpenAI API key** (for AI-generated try-on images; local cutout mode works without one)

---

## Local development setup

### 1. Install dependencies

```bash
npm install
```

### 2. Configure environment

```bash
cp .env.example .env
```

Edit `.env` and fill in:

| Variable | Description |
|---|---|
| `SHOPIFY_API_KEY` | From your Partner dashboard app page |
| `SHOPIFY_API_SECRET` | From your Partner dashboard app page |
| `SHOPIFY_APP_URL` | Auto-filled by `shopify app dev` (leave blank locally) |
| `SCOPES` | Leave as-is: `read_products,write_products,read_files,write_files,write_app_proxy` |
| `OPENAI_API_KEY` | Your OpenAI key — server-side only, never sent to the browser |
| `OPENAI_IMAGE_MODEL` | `gpt-image-1` (default) or `gpt-image-2.5-flare` for higher quality |
| `TRYON_GENERATOR` | `local` (free cutout, no AI) or `openai` (AI redraws ring from above) |
| `DATABASE_URL` | PostgreSQL connection string (default points to Docker Compose) |
| `AI_MONTHLY_LIMIT` | Optional cap on AI images per 30 days. Leave empty for no limit. |
| `WORKER` | `on` (default) — set to `off` to disable the background job worker |

### 3. Start PostgreSQL

```bash
npm run db:up        # starts Docker Compose postgres container
```

Or set `DATABASE_URL` to point to your own Postgres instance and skip this step.

### 4. Run database migrations

```bash
npm run db:migrate   # creates all tables (runs prisma migrate dev)
```

### 5. Link to a Shopify app

```bash
npm run config:link  # select or create an app in your Partner account
```

### 6. Start the dev server

```bash
npm run dev -- --store your-dev-store.myshopify.com
```

This starts the Remix server with a tunnel (ngrok/cloudflare) and hot-reloads both the app and the theme extension.

### 7. Add the block to your theme

1. In the app, go to **Theme setup** → click **Add block in theme editor**
2. In the theme editor, find the **Ring try-on** app block and drag it onto your product page template
3. Configure the Viewer URL in the block settings (auto-filled in dev; in production set to your app URL + `/apps/ring-tryon/viewer`)
4. Save and publish the theme

### 8. Generate your first try-on

1. In the app dashboard, pick a ring product
2. Click **Generate**
3. Wait for status → **Ready**
4. Open the product page on your store → click **Try it on**

---

## Available scripts

| Script | What it does |
|---|---|
| `npm run dev` | Start the app + tunnel (development) |
| `npm run build` | Production build (Remix + Vite) |
| `npm run build:theme` | Minify `theme-src/tryon.js` → `extensions/tryon-theme/assets/tryon.js` |
| `npm run deploy` | Build theme + publish app config, webhooks, proxy and theme extension to Shopify |
| `npm run typecheck` | TypeScript strict check |
| `npm run db:migrate` | Create a new migration after editing `prisma/schema.prisma` |
| `npm run db:deploy` | Apply pending migrations in production |
| `npm run db:studio` | Open Prisma Studio (database browser) |
| `npm run db:up` | Start local PostgreSQL via Docker Compose |
| `npm run test:e2e` | Run end-to-end tests |

---

## Production deployment

### Infrastructure

Host the app on any always-on server (Fly.io, Render, Railway, a VPS, etc.) because the **background worker runs inside the app process**. You need:

- A running Node.js server (the Remix app)
- A hosted PostgreSQL database

### Steps

1. **Provision a PostgreSQL database** and get the connection string.

2. **Set environment variables** on your host:

```
SHOPIFY_API_KEY=...
SHOPIFY_API_SECRET=...
SHOPIFY_APP_URL=https://your-app-domain.com
SCOPES=read_products,write_products,read_files,write_files,write_app_proxy
OPENAI_API_KEY=...
OPENAI_IMAGE_MODEL=gpt-image-1
TRYON_GENERATOR=openai
DATABASE_URL=postgresql://user:pass@host:5432/ring_tryon
AI_MONTHLY_LIMIT=200
WORKER=on
```

3. **Run migrations** on first deploy:

```bash
npm run db:deploy
```

4. **Build and deploy** the app and theme extension:

```bash
npm run deploy
```

5. **Install the app** on the production store via your Partner dashboard.

6. **Re-add the theme block** (or update the Viewer URL in the existing block to point to your production URL).

---

## Key features

### Try-on viewer
- Ring placed on a photo-realistic hand (multiple skin tones)
- Drag rings between fingers, stack up to 3 rings per finger
- Metal selector (Yellow Gold, White Gold, Rose Gold, Platinum)
- Ring size selector
- Left / right hand toggle
- Download look as an image, share via link

### Curated Looks (admin)
Admin route at `/app/looks` — merchants create named ring stacks (e.g. "Bridal Stack") that appear in the viewer's **Looks** tab. Shoppers click **Try this look** to apply the entire stack at once.

- Only rings with a ready try-on asset appear in the picker
- Max 3 rings per finger (matches viewer stack limit)
- No duplicate product+finger combinations
- Create, edit and delete looks from the admin

### My Looks (shoppers)
Logged-in shoppers can save their own ring combinations. Saved looks are stored per customer and shown in the **My looks** tab.

### Bracelets
Bracelet products are detected automatically (or set manually). They appear on the wrist in the try-on viewer, separate from rings.

### Custom product options
Shopify product options (e.g. "Shape", "Stone color") that aren't already handled as metal/size/carat automatically appear as pill selectors in the viewer.

---

## Architecture notes

### Image pipeline
- **`local` mode** (`TRYON_GENERATOR=local`): removes the background from the product photo for free using a local algorithm. Fast, no cost, works for simple white-background photos.
- **`openai` mode** (`TRYON_GENERATOR=openai`): asks OpenAI to redraw the ring as a clean top-down view on a white background, then removes the background. Better for complex photos.

### Viewer → app communication
The viewer runs in an iframe embedded by the theme extension. It communicates with:
- **The host page** via `postMessage` (add to cart, load more products, navigate)
- **The app server directly** (same-origin) for curated looks (`/viewer/curated-looks`)
- **The app proxy** (`/apps/ring-tryon/*`) for product data, saved looks

### Theme extension
`extensions/tryon-theme/assets/tryon.js` is the minified bundle served by Shopify CDN. Its **source** is `theme-src/tryon.js`. Run `npm run build:theme` to rebuild after editing the source.

---

## Modifying the viewer

The viewer is a single HTML file at `public/viewer/index.html`. It is served as a static file through the app proxy and cached by the browser with a version string in `hands.js?v=YYYYMMDD_x`.

**After every change to `index.html`**, bump the version string to bust the browser cache:

```html
<!-- find this line near the top -->
<script src="hands.js?v=20261202c"></script>
<!-- change the version to today's date + next letter -->
```

---

## Database schema (key models)

| Model | Purpose |
|---|---|
| `Session` | Shopify OAuth sessions (managed by the SDK) |
| `Shop` | One row per store: plan, usage, sync state |
| `Product` | Product catalogue mirror (synced from Shopify) |
| `TryOnAsset` | One row per ring/bracelet: generation status, result URL, fit settings |
| `SavedLook` | Shopper-saved looks (per customer) |
| `CuratedLook` | Merchant-created preset looks shown in the viewer's Looks tab |

---

## Environment variables reference

| Variable | Required | Default | Description |
|---|---|---|---|
| `SHOPIFY_API_KEY` | Yes | — | Shopify app client ID |
| `SHOPIFY_API_SECRET` | Yes | — | Shopify app client secret |
| `SHOPIFY_APP_URL` | Yes (prod) | Auto (dev) | Public URL of the app server |
| `SCOPES` | Yes | see `.env.example` | Shopify OAuth scopes |
| `DATABASE_URL` | Yes | Docker default | PostgreSQL connection string |
| `OPENAI_API_KEY` | Yes* | — | *Required only when `TRYON_GENERATOR=openai` |
| `OPENAI_IMAGE_MODEL` | No | `gpt-image-1` | OpenAI model for image generation |
| `OPENAI_IMAGE_QUALITY` | No | model default | `low` / `medium` / `high` |
| `TRYON_GENERATOR` | No | `local` | `local` (free cutout) or `openai` (AI redraws) |
| `AI_MONTHLY_LIMIT` | No | unlimited | Max AI-generated images per 30 days |
| `WORKER` | No | `on` | Set to `off` to disable the in-process background worker |

---

## Troubleshooting

**"Try it on" button doesn't appear**
→ Check that the Ring Try-On block is added to the product page template in the theme editor and the Viewer URL is set.

**Product shows "none" status forever**
→ Check that `WORKER=on` and the app server is running. Check server logs for errors.

**AI generation fails**
→ Verify `OPENAI_API_KEY` is set. Check `AI_MONTHLY_LIMIT` hasn't been reached (visible in the dashboard). Try switching to `TRYON_GENERATOR=local`.

**Database migration errors**
→ Run `npm run db:deploy` to apply any pending migrations. Run `npm run db:studio` to inspect the database directly.

**Theme extension not updating**
→ Run `npm run build:theme` to rebuild `tryon.js`, then `npm run deploy` to publish to Shopify.
