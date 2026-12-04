import type { ProviderKind } from "@/lib/runtime-config.ts";

const mockBuild = import.meta.env.MODE === "mock";

/** The sign-in page's button for each provider. */
export const providerLabels: Readonly<Record<ProviderKind, string>> = {
  workos: "Sign in with single sign-on",
  entra: "Sign in with Microsoft",
  dev: mockBuild ? "Sign in" : "Sign in for development",
  pairing: "Pair this browser",
};

/** The waiting page's first step: "Signed in with Microsoft" and so on. */
export function signedInTitle(provider: ProviderKind | null | undefined) {
  switch (provider) {
    case "entra": {
      return "Signed in with Microsoft";
    }

    case "workos": {
      return "Signed in with single sign-on";
    }

    case "pairing": {
      return "Signed in on this paired browser";
    }

    default: {
      return "Signed in";
    }
  }
}
