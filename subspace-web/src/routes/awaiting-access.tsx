import { createFileRoute, redirect } from "@tanstack/react-router";

import { loadIdentity, requireSignIn } from "@/app/guards.ts";
import { isApiError } from "@/lib/api/errors.ts";
import { homePath } from "@/lib/auth/return-url.ts";
import { titleHead } from "@/lib/page-title.ts";
import { AwaitingAccessPage } from "@/pages/auth/AwaitingAccessPage.tsx";
import { OpeningPage } from "@/pages/shell/OpeningPage.tsx";

export const Route = createFileRoute("/awaiting-access")({
  head: () => titleHead("Waiting for access"),
  beforeLoad: async ({ context }) => {
    await requireSignIn(context, "/awaiting-access");

    let waiting: boolean;

    try {
      ({ waiting } = await loadIdentity(context, "/awaiting-access"));
    } catch (error) {
      if (isApiError(error)) throw redirect({ to: "/problem" });

      throw error;
    }

    if (!waiting) throw redirect({ to: homePath, replace: true });
  },
  component: AwaitingAccessPage,
  pendingComponent: OpeningPage,
});
