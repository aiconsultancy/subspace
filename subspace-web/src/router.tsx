import { createRouter } from "@tanstack/react-router";

import { routeTree } from "./routeTree.gen.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { RouterHistory } from "@tanstack/react-router";

interface AppRouterOptions {
  readonly queryClient: QueryClient;
  readonly history?: RouterHistory;
}

/** Builds the app router. Tests pass a memory history. */
export function createAppRouter({ queryClient, history }: AppRouterOptions) {
  const options = {
    routeTree,
    context: { queryClient },
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    scrollRestoration: true,
  } as const;

  if (history) return createRouter({ ...options, history });

  return createRouter(options);
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof createAppRouter>;
  }
}
