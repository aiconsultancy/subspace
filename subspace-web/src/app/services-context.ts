import { createContext, use } from "react";

import type { Services } from "./services.ts";

/** The app's services; `main.tsx` and the test helpers provide them. */
export const ServicesContext = createContext<Services | null>(null);

export function useServices() {
  const services = use(ServicesContext);

  if (!services)
    throw new Error("useServices needs a ServicesContext provider.");

  return services;
}
