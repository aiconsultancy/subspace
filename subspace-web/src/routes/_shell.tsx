import { createFileRoute } from "@tanstack/react-router";

import { guardShell } from "@/app/guards.ts";
import { AccountProblemPage } from "@/pages/problem/AccountProblemPage.tsx";
import { AppShell } from "@/pages/shell/AppShell.tsx";

/**
 * Pathless layout: every signed-in page renders inside the shell. If the
 * account does not load, the problem page shows at the same address.
 */
export const Route = createFileRoute("/_shell")({
  beforeLoad: async ({ context, location }) => {
    await guardShell(context, location);
  },
  component: AppShell,
  errorComponent: AccountProblemPage,
});
