import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/jetbrains-mono/index.css";
import "./styles/app.css";

import { AppProviders } from "./app/AppProviders.tsx";
import { createServices } from "./app/services.ts";
import { relayAuthResponse } from "./lib/auth/redirect-bridge.ts";
import { createAppRouter } from "./router.tsx";

// MSAL's renewal frame or sign-in popup only hands its answer back.
if (!relayAuthResponse(globalThis.window)) {
  const services = createServices();

  /*
   * Mock mode is a build mode, so production builds drop this branch and the
   * mock modules with it. The `check-dist` convention check proves it.
   */
  if (import.meta.env.MODE === "mock") {
    const { startMockApi, signInForMock } = await import("./mocks/browser.ts");
    const persona = await startMockApi();

    if (persona) await signInForMock(services.auth);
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
}
