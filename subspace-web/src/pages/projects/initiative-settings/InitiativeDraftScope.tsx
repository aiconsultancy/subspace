import { useEffect, useState } from "react";

import { useServices } from "@/app/services-context.ts";

import { InitiativeDraftContext } from "./initiative-draft-context.ts";

import type { ReactNode } from "react";
import type { InitiativeDrafts } from "./initiative-draft-context.ts";

/** Holds form inputs while the current initiative is re-read after an access change. */
export function InitiativeDraftScope({
  denied,
  archived,
  children,
}: {
  readonly denied: boolean;
  readonly archived: boolean;
  readonly children: ReactNode;
}) {
  const { sessionResets } = useServices();
  const [drafts, setDrafts] = useState<InitiativeDrafts>({});

  useEffect(
    () =>
      sessionResets.register(() => {
        setDrafts({});
      }),
    [sessionResets],
  );

  if (denied && Object.keys(drafts).length > 0) setDrafts({});
  else if (archived && Object.keys(drafts).some((area) => area !== "panel"))
    setDrafts(drafts.panel === undefined ? {} : { panel: drafts.panel });

  return (
    <InitiativeDraftContext value={{ drafts, setDrafts }}>
      {children}
    </InitiativeDraftContext>
  );
}
