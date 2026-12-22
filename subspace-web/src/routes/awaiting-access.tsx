import { createFileRoute } from "@tanstack/react-router";

import { validateReturnUrl } from "@/app/guards.ts";
import { titleHead } from "@/lib/page-title.ts";
import { AwaitingAccessPage } from "@/pages/auth/AwaitingAccessPage.tsx";
import { OpeningPage } from "@/pages/shell/OpeningPage.tsx";

export const Route = createFileRoute("/awaiting-access")({
  head: () => titleHead("Waiting for access"),
  validateSearch: validateReturnUrl,
  beforeLoad: async ({ context, search }) => {
    const { guardAwaitingAccess } = await import("@/app/awaiting-access.ts");

    await guardAwaitingAccess(context, search);
  },
  component: AwaitingAccessPage,
  pendingComponent: OpeningPage,
});
