import { createFileRoute, redirect } from "@tanstack/react-router";

import { loadIdentity, requireSignIn } from "@/app/guards.ts";
import { isApiError } from "@/lib/api/errors.ts";
import { titleHead } from "@/lib/page-title.ts";
import { AwaitingAccessPage } from "@/pages/auth/AwaitingAccessPage.tsx";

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

    if (!waiting) throw redirect({ to: "/issues/mine", replace: true });
  },
  component: AwaitingAccessPage,
});
