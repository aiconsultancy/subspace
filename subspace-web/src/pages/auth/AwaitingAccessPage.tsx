import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useServices } from "@/app/services-context.ts";
import { firstNameOf } from "@/lib/format/names.ts";
import { StandalonePage } from "@/pages/shell/StandalonePage.tsx";
import { useSignOut } from "@/pages/shell/use-sign-out.ts";

import { AccessSteps } from "./AccessSteps.tsx";
import { useAccessCheck } from "./use-access-check.ts";

/**
 * Signed in, but not in any initiative yet. Checks again every minute and
 * on request; in scoped access mode a live stream brings the grant at once.
 */
export function AwaitingAccessPage() {
  const { auth } = useServices();
  const signOut = useSignOut();
  const { identity, checking, result, check } = useAccessCheck();

  const account = auth.getState().account;
  const name = identity.me.displayName.trim() || (account?.name ?? "");
  const firstName = firstNameOf(name);
  const email = identity.me.email ?? account?.username ?? null;
  const who = email === null || email === name ? name : `${name} (${email})`;

  return (
    <StandalonePage>
      <h1 className="text-2xl font-semibold text-strong">
        {firstName === ""
          ? "You’re signed in"
          : `You’re signed in, ${firstName}`}
      </h1>
      <p className="mt-2 mb-6 text-[15px] text-muted-foreground">
        An administrator needs to add you to an initiative before you can see
        its projects.
      </p>
      <section
        aria-labelledby="next-steps"
        className="rounded-lg border border-line bg-pane p-4 sm:p-6"
      >
        <h2 id="next-steps" className="sr-only">
          What happens next
        </h2>
        <AccessSteps who={who} provider={auth.getState().provider} />
        <div className="mt-5 flex gap-2">
          <Button
            disabled={checking}
            aria-busy={checking}
            onClick={() => {
              void check(true);
            }}
          >
            {checking ? "Checking…" : "Check again"}
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              void signOut(false);
            }}
          >
            Sign out
          </Button>
        </div>
        <output className="mt-4 block empty:hidden">
          {result === "failed" ? (
            <Callout tone="error" role="note">
              Subspace could not check your access just now. It will try again
              in a minute.
            </Callout>
          ) : null}
          {result === "stillWaiting" ? (
            <Callout tone="warning" role="note">
              No access yet. This page also checks by itself every minute.
            </Callout>
          ) : null}
        </output>
      </section>
    </StandalonePage>
  );
}
