import { useRouter, useSearch } from "@tanstack/react-router";
import { useState } from "react";

import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useServices } from "@/app/services-context.ts";
import { reloadIdentity } from "@/integrations/identity/queries.ts";
import { ApiError, toApiError } from "@/lib/api/errors.ts";
import { safeReturnUrl } from "@/lib/auth/return-url.ts";
import { StandalonePage } from "@/pages/shell/StandalonePage.tsx";
import { useSignOut } from "@/pages/shell/use-sign-out.ts";

export interface AccountProblemPageProps {
  /** The identity load's failure; absent when `/problem` is opened directly. */
  readonly error?: unknown;
}

const unknownFailure = new ApiError({
  kind: "unknown",
  status: 0,
  problem: null,
  correlationId: null,
});

/**
 * "Subspace did not open": signed in, but `/me` or `/me/initiatives` did
 * not load. Shown at the address the person asked for (the shell's error
 * page) or at `/problem?returnUrl=…`.
 */
export function AccountProblemPage({ error }: AccountProblemPageProps) {
  const { api, queryClient } = useServices();
  const router = useRouter();
  const search = useSearch({ strict: false });
  const signOut = useSignOut();

  const [failure, setFailure] = useState(() =>
    error === undefined ? unknownFailure : toApiError(error),
  );

  const [retrying, setRetrying] = useState(false);
  const atProblemPage = router.state.location.pathname === "/problem";

  const retry = async () => {
    setRetrying(true);

    let failed: unknown = null;

    try {
      await reloadIdentity(queryClient, api);
    } catch (error_) {
      failed = error_;
    }

    setRetrying(false);

    if (failed !== null) {
      setFailure(toApiError(failed));

      return;
    }

    await (atProblemPage
      ? router.navigate({ href: safeReturnUrl(search.returnUrl ?? "/") })
      : router.invalidate());
  };

  const here = atProblemPage
    ? safeReturnUrl(search.returnUrl ?? "/")
    : router.state.location.href;

  return (
    <StandalonePage>
      <h1 className="text-2xl font-semibold text-strong">
        Subspace did not open
      </h1>
      <p className="mt-2 mb-6 text-[15px] text-muted-foreground">
        It signed you in but could not load your account.
      </p>
      <ProblemState
        error={failure}
        what="account"
        onRetry={() => {
          void retry();
        }}
        onSignIn={() => {
          void router.navigate({ to: "/sign-in", search: { returnUrl: here } });
        }}
        actions={
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              void signOut(false);
            }}
          >
            Sign out
          </Button>
        }
      />
      <output className="mt-3 block text-muted-foreground">
        {retrying ? "Trying again…" : null}
      </output>
    </StandalonePage>
  );
}
