import { useNavigate, useSearch } from "@tanstack/react-router";
import { Suspense, lazy, useId, useState, useSyncExternalStore } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { SubspaceMark } from "@/components/patterns/SubspaceMark.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useServices } from "@/app/services-context.ts";
import { takeReturnUrl } from "@/lib/auth/session.ts";

import { DotField } from "./DotField.tsx";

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
};

const providerLabels: Readonly<Record<ProviderKind, string>> = {
  workos: "Sign in with single sign-on",
  entra: "Sign in with Microsoft",
  dev: mockBuild ? "Sign in" : "Sign in for development",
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
  const broken = state.status === "error";
  const returnUrl = search.returnUrl ?? "/";

  const signIn = async (kind: ProviderKind) => {
    await auth.signIn(
      kind,
      returnUrl,
      kind === "dev" ? { name: devName, email: devEmail } : undefined,
    );

    // Redirect providers leave the page; development sign-in returns here.
    if (auth.isSignedIn())
      await navigate({ href: takeReturnUrl(), replace: true });
  };

  const onDevSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void signIn("dev");
  };

  return (
    <div className="grid min-h-svh grid-cols-1 bg-background text-foreground min-[821px]:grid-cols-[1.1fr_1fr]">
      <section
        aria-labelledby="sign-in-brand"
        className="relative flex min-h-70 flex-col justify-between overflow-hidden border-b border-line bg-sidebar px-5 py-8 min-[821px]:border-r min-[821px]:border-b-0 min-[821px]:px-[max(5vw,24px)] min-[821px]:py-12"
      >
        <SubspaceMark size={36} className="text-strong" />
        <DotField />
        <div className="relative">
          <h1
            id="sign-in-brand"
            className="text-[clamp(34px,4.5vw,52px)] leading-tight font-semibold tracking-tight text-strong"
          >
            Subspace
          </h1>
          <p className="mt-2 max-w-[40ch] text-base text-foreground">
            Issues, trackers and decisions for your teams, in your browser.
          </p>
        </div>
      </section>
      <main className="flex items-center justify-center px-4 py-8 min-[821px]:px-[max(5vw,16px)]">
        <div className="flex w-full max-w-105 flex-col gap-4">
          <h2 className="text-2xl font-semibold text-strong">Sign in</h2>
          <p className="text-muted-foreground">
            Use your organisation account.
          </p>
          {broken ? (
            <Callout tone="error" title="Subspace is not set up correctly">
              {state.configError} Tell your Subspace administrator.
            </Callout>
          ) : null}
          {!broken && state.notice !== null ? (
            <Callout tone="warning">{notices[state.notice]}</Callout>
          ) : null}
          {state.providers.map((provider) =>
            provider.kind === "dev" && !mockBuild ? (
              <form
                key={provider.kind}
                onSubmit={onDevSubmit}
                className="flex flex-col gap-3 rounded-lg border border-dashed border-line p-3"
              >
                <label
                  htmlFor={nameId}
                  className="flex flex-col gap-1 text-[13px]"
                >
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
          <p className="text-xs text-muted-foreground">
            Can’t sign in? Ask a Subspace administrator to add you.
          </p>
          {MockTools ? (
            <Suspense fallback={null}>
              <MockTools signedIn={false} />
            </Suspense>
          ) : null}
        </div>
      </main>
    </div>
  );
}
