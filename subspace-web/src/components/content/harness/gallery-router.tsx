import {
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";

import { ContentGallery } from "./ContentGallery.tsx";
import { LeftGallery } from "./LeftGallery.tsx";

/**
 * The gallery's router: the gallery at `#/`, and a page for every other
 * address, so links from tiles have somewhere to go. Hash history keeps
 * the page's own path.
 */
export function createGalleryRouter() {
  const root = createRootRoute();

  const gallery = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: ContentGallery,
  });

  const away = createRoute({
    getParentRoute: () => root,
    path: "$",
    component: LeftGallery,
  });

  return createRouter({
    routeTree: root.addChildren([gallery, away]),
    history: createHashHistory(),
  });
}
