import { json, type ActionFunctionArgs } from "@remix-run/node";
import { authenticate } from "../shopify.server";

/**
 * POST a JSON body { themeIds: string[] } and get back an array of
 * { themeId, themeName, status: "enabled" | "disabled" | "unknown" }.
 *
 * A theme is "enabled" when its config/settings_data.json has at least one
 * active app-embed block whose type includes "/blocks/convertlab/". If that
 * file can't be read, it's "unknown" (surface as a warning but don't block).
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);

  let body: { themeIds?: string[] } = {};
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid json" }, { status: 400 });
  }
  const themeIds = (body.themeIds ?? []).filter(Boolean);
  if (themeIds.length === 0) return json({ results: [] });

  const results = await Promise.all(
    themeIds.map(async (id) => {
      try {
        const res = await admin.graphql(
          `#graphql
          query ThemeSettings($id: ID!) {
            theme(id: $id) {
              id
              name
              files(filenames: ["config/settings_data.json"], first: 1) {
                nodes {
                  body {
                    ... on OnlineStoreThemeFileBodyText { content }
                  }
                }
              }
            }
          }`,
          { variables: { id } },
        );
        const j = (await res.json()) as any;
        const theme = j?.data?.theme;
        if (!theme) {
          return { themeId: id, themeName: "", status: "unknown" as const };
        }
        const content: string | undefined =
          theme.files?.nodes?.[0]?.body?.content;
        if (!content) {
          return {
            themeId: id,
            themeName: theme.name,
            status: "unknown" as const,
          };
        }
        let settings: any = {};
        try {
          settings = JSON.parse(content);
        } catch {
          return {
            themeId: id,
            themeName: theme.name,
            status: "unknown" as const,
          };
        }
        const blocks = settings?.current?.blocks ?? {};
        const enabled = Object.values(blocks).some((b: any) => {
          if (!b || typeof b !== "object") return false;
          const t: string = b.type ?? "";
          return (
            t.includes("/blocks/convertlab/") &&
            b.disabled !== true
          );
        });
        return {
          themeId: id,
          themeName: theme.name,
          status: enabled ? ("enabled" as const) : ("disabled" as const),
        };
      } catch {
        return { themeId: id, themeName: "", status: "unknown" as const };
      }
    }),
  );

  return json({ results });
};

// Resource route — no loader, no component.
