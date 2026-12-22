import { createFileRoute } from "@tanstack/react-router";

import { validateReturnUrl } from "@/app/guards.ts";
import { titleHead } from "@/lib/page-title.ts";
import { PairBrowserPage } from "@/pages/auth/PairBrowserPage.tsx";

/**
 * Pairing this browser with an invite. Signed-in people go on to where they
 * were going; without pairing in the configuration, back to sign in.
 */
export const Route = createFileRoute("/pair")({
  validateSearch: validateReturnUrl,
  head: () => titleHead("Pair this browser"),
  beforeLoad: async ({ context, preload, search }) => {
    const { guardPairBrowser } = await import("@/app/pair-browser.ts");

    return guardPairBrowser(context.services, preload, search);
  },
  component: PairBrowserPage,
});
