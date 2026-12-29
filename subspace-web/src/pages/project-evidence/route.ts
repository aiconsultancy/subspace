import { notFound } from "@tanstack/react-router";

import { cachedIdentity } from "@/integrations/identity/queries.ts";
import { titleHead } from "@/lib/page-title.ts";

import type { QueryClient } from "@tanstack/react-query";

/** Both the global list and the project tab require the same API capability. */
export function requireEvidence({
  context,
}: {
  context: { queryClient: QueryClient };
}) {
  const identity = cachedIdentity(context.queryClient);

  if (!identity?.me.features.includes("projectEvidence")) throw notFound();
}

export function evidenceHead({ match }: { match: { status: string } }) {
  return titleHead(
    match.status === "notFound" ? "Page not found" : "Project evidence",
  );
}
