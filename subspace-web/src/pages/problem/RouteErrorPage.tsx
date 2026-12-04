import { useRouter } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import type { ErrorComponentProps } from "@tanstack/react-router";

/**
 * The router's default error page: a page's loader or component failed.
 * Inside the shell it keeps the rail and top bar.
 */
export function RouteErrorPage({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const failure = toApiError(error);

  return (
    <>
      <PageHeader title="Something went wrong" width="narrow" />
      <ProblemState
        error={failure}
        what="page"
        onRetry={() => {
          reset();
          void router.invalidate();
        }}
        onSignIn={() => {
          void router.navigate({
            to: "/sign-in",
            search: { returnUrl: router.state.location.href },
          });
        }}
      />
    </>
  );
}
