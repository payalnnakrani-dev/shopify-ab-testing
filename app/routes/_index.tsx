import { redirect, type LoaderFunctionArgs } from "@remix-run/node";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);
  if (url.searchParams.get("shop")) {
    throw redirect(`/app?${url.searchParams.toString()}`);
  }
  return null;
};

export default function Index() {
  return (
    <main style={{ fontFamily: "Inter, system-ui, sans-serif", padding: 40, maxWidth: 720 }}>
      <h1>ConvertLab</h1>
      <p>A/B testing & conversion optimization for Shopify.</p>
      <p>Install this app on your Shopify store to begin.</p>
      <form method="get" action="/auth/login">
        <label>
          Shop domain
          <input
            type="text"
            name="shop"
            placeholder="your-store.myshopify.com"
            style={{ marginLeft: 8, padding: 6, width: 280 }}
          />
        </label>
        <button type="submit" style={{ marginLeft: 8, padding: "6px 16px" }}>
          Log in
        </button>
      </form>
    </main>
  );
}
