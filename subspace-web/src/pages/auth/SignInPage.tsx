import { useNavigate, useSearch } from "@tanstack/react-router";
import { Suspense, lazy, useEffect, useSyncExternalStore } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useServices } from "@/app/services-context.ts";
import { safeReturnUrl } from "@/lib/auth/return-url.ts";
import { takeReturnUrl } from "@/lib/auth/session.ts";

import { ProviderButtons } from "./ProviderButtons.tsx";
import { SignInLayout } from "./SignInLayout.tsx";
import { signInNotices } from "./sign-in-notices.ts";

import type { ProviderButtonsProps } from "./ProviderButtons.tsx";

const mockBuild = import.meta.env.MODE === "mock";

/* The mock tools exist only in the mock build; production drops them. */
const MockTools = mockBuild
  ? lazy(async () => {
      const module = await import("@/mocks/MockTools.tsx");

      return { default: module.MockTools };
    })
  : null;

/**
 * The sign-in page: one button per provider in `/config.json`, the notice
 * that brought the person back, or why sign-in cannot work. Development
 * sign-in takes an optional name and address.
 */
export function SignInPage() {
  const { auth } = useServices();
  const state = useSyncExternalStore(auth.subscribe, auth.getState);
  const search = useSearch({ from: "/sign-in" });
  const navigate = useNavigate();
  const busy = state.status === "signingIn" || state.status === "initialising";
  const unreachable = state.status === "unreachable";
  const broken = state.status === "error" || unreachable;
  const returnUrl = search.returnUrl ?? "/";
  const signedIn = state.status === "signedIn";

  // Signed in here (development sign-in), or a session restored once the
  // configuration loaded again: go on to where the person was going.
  useEffect(() => {
    if (!signedIn) return;

    // The address the sign-in stored is this same one; forget it.
    takeReturnUrl();
    void navigate({ href: safeReturnUrl(returnUrl), replace: true });
  }, [signedIn, navigate, returnUrl]);

  const onlyPairing =
    state.providers.length > 0 &&
    state.providers.every((provider) => provider.kind === "pairing");

  const signIn: ProviderButtonsProps["onSignIn"] = (kind, dev) => {
    // Redirect providers leave the page; development sign-in returns here.
    void auth.signIn(kind, returnUrl, dev);
  };

  return (
    <SignInLayout>
      <h2 className="text-2xl font-semibold text-strong">Sign in</h2>
      <p className="text-muted-foreground">
        {onlyPairing
          ? "Pair this browser with an invite to sign in."
          : "Use your organisation account."}
      </p>
      {unreachable ? (
        <Callout tone="warning" title="Cannot reach Subspace">
          <p>
            Subspace did not answer; it may be restarting. This page tries again
            by itself.
          </p>
          <Button
            variant="outline"
            size="sm"
            className="mt-2"
            onClick={() => {
              void auth.retry();
            }}
          >
            Try again
          </Button>
        </Callout>
      ) : null}
      {state.status === "error" ? (
        <Callout tone="error" title="Subspace is not set up correctly">
          {state.configError} Tell your Subspace administrator.
        </Callout>
      ) : null}
      {!broken && state.notice !== null ? (
        <Callout tone="warning">{signInNotices[state.notice]}</Callout>
      ) : null}
      <ProviderButtons
        providers={state.providers}
        busy={busy}
        broken={broken}
        onSignIn={signIn}
        returnUrl={search.returnUrl}
      />
      <p className="text-xs text-muted-foreground">
        Can’t sign in? Ask a Subspace administrator to add you.
      </p>
      {MockTools ? (
        <Suspense fallback={null}>
          <MockTools signedIn={false} />
        </Suspense>
      ) : null}
    </SignInLayout>
  );
}
