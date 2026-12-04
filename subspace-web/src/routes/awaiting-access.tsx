import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { AwaitingAccessPage } from "@/pages/auth/AwaitingAccessPage.tsx";

export const Route = createFileRoute("/awaiting-access")({
  head: () => titleHead("Waiting for access"),
  component: AwaitingAccessPage,
});
