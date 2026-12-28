import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { render } from "@testing-library/react";

import type { ReactNode } from "react";

/**
 * Renders `ui` as the only page of a bare router, for components that
 * link but need nothing else from the app.
 */
export async function renderWithRouter(ui: ReactNode, path = "/") {
  const router = createRouter({
    routeTree: createRootRoute({ component: () => ui }),
    history: createMemoryHistory({ initialEntries: [path] }),
  });

  await router.load();

  return { ...render(<RouterProvider router={router} />), router };
}
