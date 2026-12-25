import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { AdminSettingsPage } from "@/pages/admin/AdminSettingsPage.tsx";

export const Route = createFileRoute("/_shell/admin/$")({
  head: ({ params: { _splat: path } }) =>
    titleHead(
      path === "initiatives" || path === "document-types"
        ? "Settings"
        : "Page not found",
    ),
  component: AdminSettingsPage,
});
