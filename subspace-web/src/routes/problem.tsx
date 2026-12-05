import { createFileRoute } from "@tanstack/react-router";

import { requireSignIn, validateReturnUrl } from "@/app/guards.ts";
import { titleHead } from "@/lib/page-title.ts";
import { AccountProblemPage } from "@/pages/problem/AccountProblemPage.tsx";
import { OpeningPage } from "@/pages/shell/OpeningPage.tsx";

export const Route = createFileRoute("/problem")({
  validateSearch: validateReturnUrl,
  head: () => titleHead("Problem"),
  beforeLoad: async ({ context }) => {
    await requireSignIn(context, "/problem");
  },
  component: AccountProblemPage,
  pendingComponent: OpeningPage,
});
