/**
 * Rendering helpers for tests. Every helper talks to the mock API in
 * `src/mocks/handlers/` through the Vitest MSW server, so a test sees the
 * same fixtures and scope rules as `pnpm dev:mock`. Services helpers are in
 * `services.ts`.
 */
import {
  RouterContextProvider,
  RouterProvider,
  createMemoryHistory,
} from "@tanstack/react-router";
import { render } from "@testing-library/react";

import { AppProviders } from "@/app/AppProviders.tsx";
import { setApiMode, setAuthMode } from "@/mocks/state.ts";
import { createAppRouter } from "@/router.tsx";

import { createTestServices, pairAs, signInAs } from "./services.ts";

import type { ReactNode } from "react";
import type { Services } from "@/app/services.ts";
import type { ApiMode, AuthMode, Persona } from "@/mocks/state.ts";

/** Renders `ui` inside the app's providers. */
export function renderWithProviders(
  ui: ReactNode,
  services: Services = createTestServices(),
) {
  const result = render(<AppProviders services={services}>{ui}</AppProviders>);

  return { services, ...result };
}

export interface RenderAppOptions {
  /** Who is signed in; `null` leaves the session signed out. */
  readonly persona?: Persona | null;
  readonly api?: ApiMode;
  /** How the mock's `/config.json` offers sign-in. */
  readonly auth?: AuthMode;
  /** Where sign-in was started from (the auth callback goes there). */
  readonly returnUrl?: string;
  readonly services?: Services;
  /** Sign in by development sign-in (the default) or by pairing. */
  readonly via?: "dev" | "pairing";
}

/** Mount a single component that uses navigation without rendering the route. */
export function renderWithHistory(
  ui: ReactNode,
  services: Services,
  path: string,
) {
  const router = createAppRouter({
    services,
    history: createMemoryHistory({ initialEntries: [path] }),
  });

  return renderWithProviders(
    <RouterContextProvider router={router}>{ui}</RouterContextProvider>,
    services,
  );
}

/** Renders the whole app at `path`, signed in as `persona` (admin). */
export async function renderApp(
  path: string,
  {
    persona = "admin",
    api,
    auth,
    returnUrl,
    services = createTestServices(),
    via = "dev",
  }: RenderAppOptions = {},
) {
  if (api) setApiMode(api);

  if (auth) setAuthMode(auth);

  if (persona === null) await services.auth.initialise();
  else if (via === "pairing") await pairAs(services, persona, returnUrl);
  else await signInAs(services, persona, returnUrl);

  const router = createAppRouter({
    services,
    history: createMemoryHistory({ initialEntries: [path] }),
  });

  const result = render(
    <AppProviders services={services}>
      <RouterProvider router={router} />
    </AppProviders>,
  );

  return { router, services, ...result };
}
