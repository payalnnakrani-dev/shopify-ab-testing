import type { LoaderFunctionArgs, ActionFunctionArgs } from "@remix-run/node";
import { Form, useLoaderData } from "@remix-run/react";
import { BlockStack, Button, Card, InlineGrid, Page, Text } from "@shopify/polaris";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";

export const PLANS = [
  { id: "starter", name: "Starter", priceUsd: 0, maxActiveExperiments: 3 },
  { id: "growth", name: "Growth", priceUsd: 99, maxActiveExperiments: 100 },
  { id: "enterprise", name: "Enterprise", priceUsd: 399, maxActiveExperiments: 10000 },
];

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = await prisma.shop.findUnique({ where: { domain: session.shop } });
  return { current: shop?.plan ?? "starter" };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session, billing } = await authenticate.admin(request);
  const form = await request.formData();
  const planId = String(form.get("plan"));
  const plan = PLANS.find((p) => p.id === planId);
  if (!plan) return null;

  // For paid plans, request a Shopify subscription. The `plan` name must match
  // a key declared in `shopifyApp(..., { billing: { ... } })` in
  // `shopify.server.ts`. Add that config before enabling paid plans — see README.
  if (plan.priceUsd > 0) {
    await (billing.request as (opts: unknown) => Promise<unknown>)({
      plan: plan.name,
      isTest: process.env.NODE_ENV !== "production",
    });
  }
  await prisma.shop.update({
    where: { domain: session.shop },
    data: { plan: plan.id },
  });
  return null;
};

export default function Billing() {
  const { current } = useLoaderData<typeof loader>();
  return (
    <Page title="Billing">
      <InlineGrid columns={{ xs: 1, md: 3 }} gap="400">
        {PLANS.map((p) => (
          <Card key={p.id}>
            <BlockStack gap="200">
              <Text as="h3" variant="headingMd">
                {p.name}
              </Text>
              <Text as="p" variant="heading2xl">
                ${p.priceUsd}/mo
              </Text>
              <Text as="p" variant="bodySm" tone="subdued">
                Up to {p.maxActiveExperiments} active experiments
              </Text>
              <Form method="post">
                <input type="hidden" name="plan" value={p.id} />
                <Button submit disabled={current === p.id} variant={current === p.id ? "tertiary" : "primary"}>
                  {current === p.id ? "Current plan" : `Switch to ${p.name}`}
                </Button>
              </Form>
            </BlockStack>
          </Card>
        ))}
      </InlineGrid>
    </Page>
  );
}
