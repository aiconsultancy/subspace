import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/jetbrains-mono/index.css";
import "@/styles/app.css";

import { AppProviders } from "@/app/AppProviders.tsx";
import { createServices } from "@/app/services.ts";
import { startMockApi } from "@/mocks/browser.ts";

import { createGalleryRouter } from "./gallery-router.tsx";

/*
 * The content gallery, served by `pnpm dev:mock` at
 * /src/components/content/harness/index.html for the content end-to-end
 * tests: every content component, on the app's mock API.
 */

const services = createServices();

await startMockApi(services.auth);

const container = document.querySelector("#root");

if (!container) throw new Error("The page has no #root element.");

createRoot(container).render(
  <StrictMode>
    <AppProviders services={services}>
      <RouterProvider router={createGalleryRouter()} />
    </AppProviders>
  </StrictMode>,
);
