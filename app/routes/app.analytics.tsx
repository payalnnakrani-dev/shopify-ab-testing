import type { LoaderFunctionArgs } from "@remix-run/node";
import { useLoaderData } from "@remix-run/react";
import { BlockStack, Card, DataTable, Page, Text } from "@shopify/polaris";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const perExperiment = await prisma.experiment.findMany({
    where: { shopDomain: session.shop },
    orderBy: { updatedAt: "desc" },
    include: {
      _count: { select: { assignments: true, events: true, orderAttrs: true } },
    },
  });
  return { perExperiment };
};

export default function Analytics() {
  const { perExperiment } = useLoaderData<typeof loader>();
  const rows = perExperiment.map((e) => [
    e.name,
    e.type,
    e.status,
    String(e._count.assignments),
    String(e._count.events),
    String(e._count.orderAttrs),
  ]);
  return (
    <Page title="Analytics">
      <Card>
        <BlockStack gap="300">
          <Text as="h2" variant="headingMd">
            Per-experiment activity
          </Text>
          <DataTable
            columnContentTypes={["text", "text", "text", "numeric", "numeric", "numeric"]}
            headings={["Experiment", "Type", "Status", "Visitors", "Events", "Orders"]}
            rows={rows}
          />
        </BlockStack>
      </Card>
    </Page>
  );
}
