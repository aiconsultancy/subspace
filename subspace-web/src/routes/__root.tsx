import { createRootRouteWithContext } from "@tanstack/react-router";

import { productName } from "@/lib/page-title.ts";
import { NotFoundPage } from "@/pages/not-found/NotFoundPage.tsx";
import { RootLayout } from "@/pages/shell/RootLayout.tsx";

import type { QueryClient } from "@tanstack/react-query";

export interface RouterContext {
  readonly queryClient: QueryClient;
}

export const Route = createRootRouteWithContext<RouterContext>()({
  head: () => ({ meta: [{ title: productName }] }),
  component: RootLayout,
  notFoundComponent: NotFoundPage,
});
