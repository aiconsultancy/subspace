import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/jetbrains-mono/index.css";
import "./styles/app.css";

import { createQueryClient } from "./lib/query-client.ts";
import { createAppRouter } from "./router.tsx";

/*
 * Mock mode is a build mode, so production builds drop this branch and the
 * mock modules with it. The `check-dist` convention check proves it.
 */
if (import.meta.env.MODE === "mock") {
  const { startMockApi } = await import("./mocks/browser.ts");
  await startMockApi();
}

const queryClient = createQueryClient();
const router = createAppRouter({ queryClient });
const container = document.querySelector("#root");

if (!container) throw new Error("The page has no #root element.");

createRoot(container).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
