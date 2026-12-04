import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  Suspense,
  lazy,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
} from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useServices } from "@/app/services-context.ts";
import { safeReturnUrl } from "@/lib/auth/return-url.ts";
import { takeReturnUrl } from "@/lib/auth/session.ts";

import { SignInLayout } from "./SignInLayout.tsx";

import type { SubmitEvent } from "react";
import type { AuthNotice } from "@/lib/auth/session.ts";
import type { ProviderKind } from "@/lib/runtime-config.ts";

const mockBuild = import.meta.env.MODE === "mock";

/* The mock tools exist only in the mock build; production drops them. */
const MockTools = mockBuild
  ? lazy(async () => {
      const module = await import("@/mocks/MockTools.tsx");

      return { default: module.MockTools };
    })
  : null;

const notices: Readonly<Record<AuthNotice, string>> = {
  expired:
    "Your sign-in has expired, or Subspace did not accept it. Sign in again to continue.",
  cancelled: "Sign-in was cancelled.",
  failed:
    "Sign-in did not complete. Try again, and ask a Subspace administrator if it keeps failing.",
  pairingChanged:
    "Subspace did not accept this browser’s key because its pairing settings have changed: pairing was turned off, or Subspace moved to a new address. This browser keeps its key; reload the page to try it again later, or sign in another way.",
  unpaired:
    "This browser is no longer paired: Subspace did not accept its key. The device may have been removed, or your account can no longer sign in this way. Pair it again with a new invite.",
};

const providerLabels: Readonly<Record<ProviderKind, string>> = {
  workos: "Sign in with single sign-on",
  entra: "Sign in with Microsoft",
  dev: mockBuild ? "Sign in" : "Sign in for development",
  pairing: "Pair this browser",
};

const inputClass =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring";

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
  const [devName, setDevName] = useState("");
  const [devEmail, setDevEmail] = useState("");
  const nameId = useId();
  const emailId = useId();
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

  const otherProviders = state.providers.filter(
    (provider) => provider.kind !== "pairing",
  );

  const offersPairing = otherProviders.length < state.providers.length;
  const onlyPairing = offersPairing && otherProviders.length === 0;

  const signIn = async (kind: ProviderKind) => {
    // Redirect providers leave the page; development sign-in returns here.
    await auth.signIn(
      kind,
      returnUrl,
      kind === "dev" ? { kind, name: devName, email: devEmail } : undefined,
    );
  };

  const onDevSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void signIn("dev");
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
        <Callout tone="warning">{notices[state.notice]}</Callout>
      ) : null}
      {otherProviders.map((provider) =>
        provider.kind === "dev" && !mockBuild ? (
          <form
            key={provider.kind}
            onSubmit={onDevSubmit}
            className="flex flex-col gap-3 rounded-lg border border-dashed border-line p-3"
          >
            <label htmlFor={nameId} className="flex flex-col gap-1 text-[13px]">
              Name (optional)
              <input
                id={nameId}
                autoComplete="name"
                value={devName}
                onChange={(event) => {
                  setDevName(event.target.value);
                }}
                className={inputClass}
              />
            </label>
            <label
              htmlFor={emailId}
              className="flex flex-col gap-1 text-[13px]"
            >
              Email (optional)
              <input
                id={emailId}
                type="email"
                autoComplete="email"
                value={devEmail}
                onChange={(event) => {
                  setDevEmail(event.target.value);
                }}
                className={inputClass}
              />
            </label>
            <Button
              type="submit"
              variant="outline"
              size="lg"
              className="w-full"
              disabled={busy || broken}
              aria-busy={busy}
            >
              {busy ? "Signing in…" : providerLabels.dev}
            </Button>
          </form>
        ) : (
          <Button
            key={provider.kind}
            size="lg"
            className="w-full"
            disabled={busy || broken}
            aria-busy={busy}
            onClick={() => {
              void signIn(provider.kind);
            }}
          >
            {busy ? "Signing in…" : providerLabels[provider.kind]}
          </Button>
        ),
      )}
      {offersPairing ? (
        <Button
          asChild
          size="lg"
          variant={otherProviders.length === 0 ? "default" : "outline"}
          className="w-full"
        >
          <Link to="/pair" search={search}>
            {providerLabels.pairing}
          </Link>
        </Button>
      ) : null}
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
