import type { LoaderFunctionArgs, ActionFunctionArgs } from "@remix-run/node";
import { Form, useLoaderData } from "@remix-run/react";
import { useState } from "react";
import {
  BlockStack,
  Button,
  Card,
  FormLayout,
  Page,
  Select,
  Text,
  TextField,
} from "@shopify/polaris";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const shop = await prisma.shop.findUnique({ where: { domain: session.shop } });
  return { shop: shop! };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();
  await prisma.shop.update({
    where: { domain: session.shop },
    data: {
      currency: String(form.get("currency") || "USD"),
      timezone: String(form.get("timezone") || "UTC"),
      attributionWindow: Math.max(
        1,
        parseInt(String(form.get("attributionWindow") || "7"), 10) || 7,
      ),
      dataRetentionDays: Math.max(
        30,
        parseInt(String(form.get("dataRetentionDays") || "365"), 10) || 365,
      ),
      consentRequired: form.get("consentRequired") === "on",
    },
  });
  return null;
};

export default function Settings() {
  const { shop } = useLoaderData<typeof loader>();
  const [currency, setCurrency] = useState(shop.currency);
  const [timezone, setTimezone] = useState(shop.timezone);
  const [aw, setAw] = useState(String(shop.attributionWindow));
  const [dr, setDr] = useState(String(shop.dataRetentionDays));

  return (
    <Page title="Settings">
      <Card>
        <Form method="post">
          <FormLayout>
            <Text as="h2" variant="headingMd">
              Store configuration
            </Text>
            <Select
              label="Currency"
              options={[
                { label: "USD", value: "USD" },
                { label: "EUR", value: "EUR" },
                { label: "GBP", value: "GBP" },
                { label: "INR", value: "INR" },
                { label: "AUD", value: "AUD" },
                { label: "CAD", value: "CAD" },
              ]}
              value={currency}
              onChange={setCurrency}
              name="currency"
            />
            <TextField
              label="Timezone"
              value={timezone}
              onChange={setTimezone}
              name="timezone"
              autoComplete="off"
              helpText="IANA name, e.g. America/New_York"
            />
            <TextField
              label="Attribution window (days)"
              type="number"
              value={aw}
              onChange={setAw}
              name="attributionWindow"
              min={1}
              max={60}
              autoComplete="off"
            />
            <TextField
              label="Data retention (days)"
              type="number"
              value={dr}
              onChange={setDr}
              name="dataRetentionDays"
              min={30}
              autoComplete="off"
            />
            <BlockStack gap="200">
              <label>
                <input type="checkbox" name="consentRequired" defaultChecked={shop.consentRequired} />{" "}
                Require explicit consent before tracking (GDPR mode)
              </label>
            </BlockStack>
            <Button submit variant="primary">
              Save
            </Button>
          </FormLayout>
        </Form>
      </Card>
    </Page>
  );
}
