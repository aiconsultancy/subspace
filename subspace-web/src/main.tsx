import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "./styles/fonts.css";
import "./styles/app.css";

import { loadAllFonts } from "./app/all-fonts.ts";
import { AppProviders } from "./app/AppProviders.tsx";
import { createServices } from "./app/services.ts";
import { relayAuthResponse } from "./lib/auth/redirect-bridge.ts";
import { createAppRouter } from "./router.tsx";

// MSAL's renewal frame or sign-in popup only hands its answer back.
if (!relayAuthResponse(globalThis.window)) {
  const services = createServices();

  /*
   * The demo and mock mode are build modes, so production builds drop these
   * branches and the mock modules with them. The `check-dist` convention
   * check proves it.
   */
  if (import.meta.env.DEMO) {
    const { startDemo } = await import("./mocks/demo.ts");

    await startDemo(services.auth);
  } else if (import.meta.env.MOCK_API) {
    const { startMockApi } = await import("./mocks/browser.ts");

    await startMockApi(services.auth);
  }

  const router = createAppRouter({ services });
  const container = document.querySelector("#root");

  if (!container) throw new Error("The page has no #root element.");

  createRoot(container).render(
    <StrictMode>
      <AppProviders services={services}>
        <RouterProvider router={router} />
      </AppProviders>
    </StrictMode>,
  );

  void loadAllFonts();
  void router.options.defaultErrorComponent?.preload?.();
}
