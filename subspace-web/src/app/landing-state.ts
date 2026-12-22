import type { ParsedLocation } from "@tanstack/react-router";

declare module "@tanstack/react-router" {
  interface HistoryState {
    readonly automaticProjectLanding?: boolean;
  }
}

export const automaticLandingState = { automaticProjectLanding: true } as const;

/** Recheck the root after a grant if the app chose the old project automatically. */
export function awaitingAccessSearch({ state, href }: ParsedLocation) {
  if (state.automaticProjectLanding || href === "/") return {};

  return { returnUrl: href };
}
