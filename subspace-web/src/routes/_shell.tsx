import { createFileRoute } from "@tanstack/react-router";

import { guardShell } from "@/app/guards.ts";
import { titleHead } from "@/lib/page-title.ts";
import { AccountProblemPage } from "@/pages/problem/AccountProblemPage.tsx";
import { OpeningPage } from "@/pages/shell/OpeningPage.tsx";
import { SignedInShell } from "@/pages/shell/SignedInShell.tsx";

/**
 * Pathless layout: every signed-in page renders inside the shell. If the
 * account does not load, the problem page shows at the same address (and
 * the tab reads "Problem"); while it loads slowly, the opening page shows.
 */
export const Route = createFileRoute("/_shell")({
  beforeLoad: async ({ context, location }) => {
    await guardShell(context, location);
  },
  head: ({ match }) => (match.status === "error" ? titleHead("Problem") : {}),
  component: SignedInShell,
  pendingComponent: OpeningPage,
  errorComponent: AccountProblemPage,
});
