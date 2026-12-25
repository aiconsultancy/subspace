import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readString } from "@/lib/search-params.ts";
import { AccessLinkPage } from "@/pages/admin/AccessLinkPage.tsx";

interface AccessSearch {
  readonly project?: string | undefined;
  readonly initiative?: string | undefined;
}

export const Route = createFileRoute("/_shell/admin/access")({
  head: () => titleHead("Initiatives and access"),
  validateSearch: (search: Record<string, unknown>): AccessSearch => ({
    project: readString(search["project"]),
    initiative: readString(search["initiative"]),
  }),
  component: AccessLinkPage,
});
