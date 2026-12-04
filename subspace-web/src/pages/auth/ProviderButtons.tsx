import { Link } from "@tanstack/react-router";
import { useId, useState } from "react";

import { Button } from "@/components/ui/button.tsx";

import { MicrosoftLogo } from "./MicrosoftLogo.tsx";
import { providerLabels } from "./sign-in-methods.ts";

import type { SubmitEvent } from "react";
import type { DevSignInDetails } from "@/lib/auth/adapter.ts";
import type { ProviderKind, SignInProvider } from "@/lib/runtime-config.ts";

const mockBuild = import.meta.env.MODE === "mock";

const inputClass =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring";

export interface ProviderButtonsProps {
  /** The configured providers, in the configuration's order. */
  readonly providers: readonly SignInProvider[];
  /** Signing in or starting: buttons say "Signing in…". */
  readonly busy: boolean;
  /** The configuration cannot be used: buttons are disabled. */
  readonly broken: boolean;
  readonly onSignIn: (kind: ProviderKind, dev?: DevSignInDetails) => void;
  /** Where to go after signing in, passed on to pairing. */
  readonly returnUrl: string | undefined;
}

/**
 * One button per provider (Microsoft's with its logo), the development
 * form with an optional name and address, and Pair this browser.
 */
export function ProviderButtons({
  providers,
  busy,
  broken,
  onSignIn,
  returnUrl,
}: ProviderButtonsProps) {
  const [devName, setDevName] = useState("");
  const [devEmail, setDevEmail] = useState("");
  const nameId = useId();
  const emailId = useId();

  const others = providers.filter((provider) => provider.kind !== "pairing");
  const offersPairing = others.length < providers.length;

  const onDevSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSignIn("dev", { kind: "dev", name: devName, email: devEmail });
  };

  return (
    <>
      {others.map((provider) =>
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
              onSignIn(provider.kind);
            }}
          >
            {provider.kind === "entra" ? <MicrosoftLogo /> : null}
            {busy ? "Signing in…" : providerLabels[provider.kind]}
          </Button>
        ),
      )}
      {offersPairing ? (
        <Button
          asChild
          size="lg"
          variant={others.length === 0 ? "default" : "outline"}
          className="w-full"
        >
          <Link
            to="/pair"
            search={returnUrl === undefined ? {} : { returnUrl }}
          >
            {providerLabels.pairing}
          </Link>
        </Button>
      ) : null}
    </>
  );
}
