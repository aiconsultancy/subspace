import { useRouter } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Button } from "@/components/ui/button.tsx";
import { isFailedImport, stayWhenOffline } from "@/lib/failed-import.ts";
import { toApiError } from "@/lib/api/errors.ts";

import type { ErrorComponentProps } from "@tanstack/react-router";

globalThis.addEventListener("vite:preloadError", stayWhenOffline);

/**
 * The router's default error page: a page's loader or component failed.
 * Inside the shell it keeps the rail and top bar. `main.tsx` loads this
 * file early, as it is needed when a file cannot be loaded.
 */
export function RouteErrorPage({ error, reset }: ErrorComponentProps) {
  const router = useRouter();

  const retry = () => {
    reset();
    void router.invalidate();
  };

  if (isFailedImport(error))
    return (
      <>
        <PageHeader title="This page did not load" width="narrow" />
        <EmptyState
          framed
          heading="A part of the app did not arrive"
          actions={<Button onClick={retry}>Try again</Button>}
        >
          Check your connection, then try again.
        </EmptyState>
      </>
    );

  return (
    <>
      <PageHeader title="Something went wrong" width="narrow" />
      <ProblemState error={toApiError(error)} what="page" onRetry={retry} />
    </>
  );
}
