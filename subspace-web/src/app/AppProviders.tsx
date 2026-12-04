import { QueryClientProvider } from "@tanstack/react-query";

import { ServicesContext } from "./services-context.ts";

import type { ReactNode } from "react";
import type { Services } from "./services.ts";

export interface AppProvidersProps {
  readonly services: Services;
  readonly children: ReactNode;
}

/** The app's services and query cache, for everything below. */
export function AppProviders({ services, children }: AppProvidersProps) {
  return (
    <ServicesContext value={services}>
      <QueryClientProvider client={services.queryClient}>
        {children}
      </QueryClientProvider>
    </ServicesContext>
  );
}
