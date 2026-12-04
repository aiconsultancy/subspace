import {
  createRootRouteWithContext,
  lazyRouteComponent,
} from "@tanstack/react-router";

import { productName } from "@/lib/page-title.ts";
import { RootLayout } from "@/pages/shell/RootLayout.tsx";

import type { QueryClient } from "@tanstack/react-query";
import type { Services } from "@/app/services.ts";

export interface RouterContext {
  readonly queryClient: QueryClient;
  readonly services: Services;
}

export const Route = createRootRouteWithContext<RouterContext>()({
  head: () => ({ meta: [{ title: productName }] }),
  component: RootLayout,
  notFoundComponent: lazyRouteComponent(
    async () => import("@/pages/not-found/NotFoundPage.tsx"),
    "NotFoundPage",
  ),
});
