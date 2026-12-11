import type { HeadersFunction, LoaderFunctionArgs } from "@remix-run/node";
import {
  Link,
  Outlet,
  type ShouldRevalidateFunction,
  useLoaderData,
  useRouteError,
} from "@remix-run/react";
import { boundary } from "@shopify/shopify-app-remix/server";
import { AppProvider } from "@shopify/shopify-app-remix/react";
import { NavMenu } from "@shopify/app-bridge-react";
import { Text } from "@shopify/polaris";
import polarisStyles from "@shopify/polaris/build/esm/styles.css?url";

import { authenticate } from "../shopify.server";
import prisma from "../db.server";

export const links = () => [{ rel: "stylesheet", href: polarisStyles }];

// Shops we've already ensured a row for in this server process. The upsert
// itself is idempotent, but it is still a round-trip to SQLite on every nav —
// since this is the parent loader for /app/*, that landed on every click.
const ensuredShops = new Set<string>();

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  // Ensure we have a Shop row for this merchant (once per process).
  if (!ensuredShops.has(session.shop)) {
    await prisma.shop.upsert({
      where: { domain: session.shop },
      update: {},
      create: { domain: session.shop },
    });
    ensuredShops.add(session.shop);
  }

  return {
    apiKey: process.env.SHOPIFY_API_KEY || "",
    shop: session.shop,
    // Partner Dashboard app version label (e.g. "convertlab-20"). Not exposed
    // by the Admin API, so it's read from an env var you set on Railway to match
    // the version you released with `shopify app deploy`. Null if unset.
    appRelease: process.env.SHOPIFY_APP_RELEASE || null,
  };
};

export default function App() {
  const { apiKey, appRelease } = useLoaderData<typeof loader>();

  return (
    <AppProvider isEmbeddedApp apiKey={apiKey}>
      <NavMenu>
        <Link to="/app" rel="home">
          Dashboard
        </Link>
        <Link to="/app/experiments">Experiments</Link>
        <Link to="/app/analytics">Analytics</Link>
        <Link to="/app/audience">Audience</Link>
        <Link to="/app/billing">Billing</Link>
        <Link to="/app/settings">Settings</Link>
      </NavMenu>
      <Outlet />
      <AppVersionFooter appRelease={appRelease} />
    </AppProvider>
  );
}

// Shown at the bottom of every /app/* page.
//  - appRelease: the Shopify Partner version label (e.g. "convertlab-20"), from
//    the SHOPIFY_APP_RELEASE env var — tracks `shopify app deploy` releases.
//  - __GIT_SHA__: the git commit Railway built — tracks code deploys.
// Both together tell you exactly what's live.
function AppVersionFooter({ appRelease }: { appRelease: string | null }) {
  return (
    <div style={{ textAlign: "center", padding: "24px 16px 32px" }}>
      <Text as="p" variant="bodyXs" tone="subdued">
        © {new Date().getFullYear()} ConvertLab · v{__APP_VERSION__}
        {appRelease ? ` · ${appRelease}` : ""} · build {__GIT_SHA__}
      </Text>
    </div>
  );
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};

// The parent /app loader only returns the API key + shop, which don't change
// between child navigations. Skipping revalidation here means the re-auth
// round-trip inside `authenticate.admin` no longer runs on every click.
export const shouldRevalidate: ShouldRevalidateFunction = ({
  currentUrl,
  nextUrl,
  defaultShouldRevalidate,
}) => {
  if (currentUrl.pathname === nextUrl.pathname) return defaultShouldRevalidate;
  return false;
};
