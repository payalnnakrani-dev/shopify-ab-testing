import { Badge } from "@shopify/polaris";

const TONE: Record<string, "success" | "info" | "warning" | "critical" | "attention" | undefined> = {
  running: "success",
  scheduled: "info",
  paused: "warning",
  completed: "attention",
  draft: undefined,
  archived: undefined,
};

export function StatusBadge({ status }: { status: string }) {
  return <Badge tone={TONE[status]}>{status}</Badge>;
}
