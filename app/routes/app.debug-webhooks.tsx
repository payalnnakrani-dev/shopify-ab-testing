import type { LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData, useFetcher } from "@remix-run/react";
import { Page, Card, BlockStack, Text, Button, Badge, InlineStack } from "@shopify/polaris";
import { authenticate } from "../shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const res = await admin.graphql(`#graphql
    query WebhookSubs {
      webhookSubscriptions(first: 100) {
        nodes {
          id
          topic
          endpoint {
            __typename
            ... on WebhookHttpEndpoint { callbackUrl }
            ... on WebhookEventBridgeEndpoint { arn }
            ... on WebhookPubSubEndpoint { pubSubProject pubSubTopic }
          }
          format
          createdAt
          updatedAt
        }
      }
    }`);
  const json = (await res.json()) as {
    data?: {
      webhookSubscriptions?: {
        nodes: Array<{
          id: string;
          topic: string;
          format: string;
          createdAt: string;
          updatedAt: string;
          endpoint: { __typename: string; callbackUrl?: string };
        }>;
      };
    };
  };
  return { subs: json.data?.webhookSubscriptions?.nodes ?? [] };
};

export const action = async ({ request }: { request: Request }) => {
  const { admin } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") || "");
  if (intent === "delete-all") {
    const list = await admin.graphql(`#graphql
      { webhookSubscriptions(first: 100) { nodes { id } } }`);
    const j = (await list.json()) as { data?: { webhookSubscriptions?: { nodes: Array<{ id: string }> } } };
    const ids = j.data?.webhookSubscriptions?.nodes.map((n) => n.id) ?? [];
    for (const id of ids) {
      await admin.graphql(
        `#graphql
        mutation Del($id: ID!) { webhookSubscriptionDelete(id: $id) { userErrors { message } } }`,
        { variables: { id } },
      );
    }
    return { deleted: ids.length };
  }
  if (intent === "register") {
    const base = "https://yelp-mutate-eatable.ngrok-free.dev";
    const topics: Array<{ topic: string; path: string }> = [
      { topic: "ORDERS_CREATE", path: "/webhooks/orders/create" },
      { topic: "ORDERS_PAID", path: "/webhooks/orders/paid" },
      { topic: "APP_UNINSTALLED", path: "/webhooks/app/uninstalled" },
      { topic: "APP_SCOPES_UPDATE", path: "/webhooks/app/scopes_update" },
    ];
    const results: Array<{ topic: string; ok: boolean; err?: string }> = [];
    for (const t of topics) {
      const res = await admin.graphql(
        `#graphql
        mutation Create($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) {
          webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
            webhookSubscription { id }
            userErrors { message }
          }
        }`,
        {
          variables: {
            topic: t.topic,
            sub: { callbackUrl: base + t.path, format: "JSON" },
          },
        },
      );
      const j = (await res.json()) as {
        data?: { webhookSubscriptionCreate?: { webhookSubscription?: { id?: string }; userErrors?: Array<{ message: string }> } };
      };
      const errs = j.data?.webhookSubscriptionCreate?.userErrors ?? [];
      results.push({
        topic: t.topic,
        ok: !!j.data?.webhookSubscriptionCreate?.webhookSubscription?.id,
        err: errs.length ? errs.map((e) => e.message).join("; ") : undefined,
      });
    }
    return { registered: results };
  }
  return { error: "unknown intent" };
};

export default function DebugWebhooks() {
  const { subs } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const busy = fetcher.state !== "idle";

  return (
    <Page title="Webhook subscriptions (debug)">
      <BlockStack gap="400">
        <Card>
          <BlockStack gap="300">
            <InlineStack gap="200">
              <Button
                variant="primary"
                loading={busy}
                onClick={() => {
                  const fd = new FormData();
                  fd.set("intent", "register");
                  fetcher.submit(fd, { method: "post" });
                }}
              >
                Re-register all webhooks → ngrok
              </Button>
              <Button
                tone="critical"
                loading={busy}
                onClick={() => {
                  const fd = new FormData();
                  fd.set("intent", "delete-all");
                  fetcher.submit(fd, { method: "post" });
                }}
              >
                Delete ALL subscriptions
              </Button>
            </InlineStack>
            {fetcher.data ? (
              <pre style={{ fontSize: 12, background: "var(--p-color-bg-surface-secondary)", padding: 10, borderRadius: 6, overflow: "auto" }}>
                {JSON.stringify(fetcher.data, null, 2)}
              </pre>
            ) : null}
          </BlockStack>
        </Card>

        <Card>
          <BlockStack gap="200">
            <Text as="h2" variant="headingMd">
              Currently registered ({subs.length})
            </Text>
            {subs.length === 0 ? (
              <Text as="p" tone="subdued">
                No webhook subscriptions registered for this shop. That's why your order webhook isn't firing.
              </Text>
            ) : (
              subs.map((s) => (
                <div
                  key={s.id}
                  style={{
                    padding: 10,
                    borderRadius: 6,
                    border: "1px solid var(--p-color-border)",
                    fontSize: 13,
                  }}
                >
                  <InlineStack gap="200" blockAlign="center">
                    <Badge>{s.topic}</Badge>
                    <Text as="span" variant="bodySm" tone="subdued">
                      {s.format}
                    </Text>
                  </InlineStack>
                  <div style={{ marginTop: 6, fontFamily: "monospace", fontSize: 12 }}>
                    {s.endpoint.callbackUrl ?? s.endpoint.__typename}
                  </div>
                  <div style={{ marginTop: 2, fontSize: 11, color: "var(--p-color-text-subdued)" }}>
                    Updated {new Date(s.updatedAt).toLocaleString()}
                  </div>
                </div>
              ))
            )}
          </BlockStack>
        </Card>
      </BlockStack>
    </Page>
  );
}
