# ConvertLab

A/B testing & conversion-rate-optimization platform for Shopify.

- Framework: Remix + TypeScript
- UI: Shopify Polaris + App Bridge
- Auth: Shopify OAuth (via `@shopify/shopify-app-remix`)
- DB: PostgreSQL via Prisma
- Storefront runtime: theme app extension
- Attribution: order webhook via cart `note_attributes`
- Statistics: Beta-Binomial Bayesian + frequentist z-test (binary) and Welch (continuous), in [app/lib/stats.ts](app/lib/stats.ts)

## What's in this repo

```
convertlab-app/
  app/
    shopify.server.ts          OAuth & session storage
    db.server.ts
    root.tsx, entry.server.tsx
    routes/
      _index.tsx               landing
      auth.$.tsx               OAuth callback
      auth.login/route.tsx     login form
      app.tsx                  embedded-app layout with NavMenu
      app._index.tsx           dashboard
      app.experiments._index.tsx
      app.experiments.new.tsx
      app.experiments.$id.tsx  results, lifecycle actions
      app.analytics.tsx
      app.audience.tsx
      app.billing.tsx
      app.settings.tsx
      api.assign.tsx           storefront assignment endpoint
      api.event.tsx            storefront event ingestion
      webhooks.app.uninstalled.tsx
      webhooks.app.scopes_update.tsx
      webhooks.orders.create.tsx  revenue attribution
      webhooks.orders.paid.tsx
    lib/
      stats.ts                 Bayesian + frequentist stats
      assignment.ts            FNV-1a deterministic variant allocation
      experiment.server.ts     result aggregation
    components/
      MetricTile.tsx, StatusBadge.tsx
  extensions/
    convertlab-theme/
      shopify.extension.toml
      blocks/convertlab.liquid
      assets/convertlab.js     storefront runtime
  prisma/schema.prisma         multi-tenant schema
  shopify.app.toml             app manifest
  vite.config.ts
  package.json
```

## Prerequisites

1. A Shopify Partner account.
2. A development store, or your `payal-demo-store.myshopify.com`.
3. A PostgreSQL database. For local dev, Docker:
   ```sh
   docker run -d --name convertlab-pg -p 5432:5432 \
     -e POSTGRES_PASSWORD=convertlab -e POSTGRES_DB=convertlab postgres:16
   ```
4. Node 18.20+ (20+ recommended).
5. Shopify CLI (already installed).

## Local development

```sh
cd convertlab-app
npm install
cp .env.example .env
# edit .env: DATABASE_URL + SESSION_SECRET (`openssl rand -hex 32`)

npx prisma generate
npx prisma migrate dev --name init

# Create & link the Shopify app (opens a browser; pick your Partner org)
shopify app config link

# Run — this starts Remix + a Cloudflare tunnel and installs on your dev store.
shopify app dev --store=payal-demo-store.myshopify.com
```

Shopify CLI will:
- Create the app in your Partner dashboard,
- Write the real `client_id` into `shopify.app.toml`,
- Open an install URL you can approve.

After install: open the app in your Shopify admin, then open the theme editor
→ **App embeds** → turn on **ConvertLab**. The theme extension injects the
runtime script into the storefront.

## Deploying to production

ConvertLab is a standard Remix app. Any Node host works. Minimum:

- Build: `npm run build`
- Start: `npm start` (serves `build/server/index.js`)
- Env: `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SCOPES`, `SHOPIFY_APP_URL`,
  `DATABASE_URL`, `SESSION_SECRET`.

Suggested hosts: Fly.io, Railway, Render, DigitalOcean App Platform, Vercel
(Remix adapter). Add managed Postgres from the same provider.

Then run `shopify app deploy` from this directory to publish the version
(including the theme extension) to Shopify.

## Architecture notes & honest limits

- **Pricing tests.** You cannot safely change the charged price from client JS
  alone. The current `pricing` type stamps the cart attributes only. To make it
  truly transactional you need either (a) managed per-variant discount codes
  applied at add-to-cart, or (b) draft orders at checkout. Pick an approach
  before launching a pricing test; shipping an unreliable price test is worse
  than shipping none.
- **Checkout extensions.** Full checkout customisation is Shopify Plus only.
  Thank-you page experiments and checkout-UI extensions require you to add a
  separate `ui_extension` block — not yet included in this scaffold.
- **Visual editor.** The data model supports arbitrary CSS/selector/text
  payloads, and the storefront runtime applies them. A drag-and-drop visual
  editor UI is **not** included in this scaffold — adding it means building
  an iframe-proxied storefront viewer with element inspection, which is a
  substantial subproject.
- **Billing.** `app/routes/app.billing.tsx` calls `billing.request` but you
  must declare the plans in `shopifyApp(..., { billing: { ... } })` in
  `app/shopify.server.ts` before Shopify will accept the subscription. Add
  the `billing` config before enabling paid plans.
- **Fabricated analytics are not shown.** Every metric on the dashboard is
  computed from the Prisma data you collect. A fresh store will show zeros
  until the storefront runtime starts assigning visitors and the order
  webhook fires.

## Tests

A minimal correctness test for the stats engine lives in `app/lib/stats.test.ts`.
Run with your preferred Node test runner (e.g. `node --test`).

## License

Proprietary — you own this code.
