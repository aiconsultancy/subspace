import { useEffect, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { DiscardDialog } from "@/components/patterns/DiscardDialog.tsx";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";

import {
  EvidenceDirtyContext,
  forgetDraftsFor,
  lostDraftAccess,
} from "./evidence-drafts.ts";

import type { ApiError } from "@/lib/api/errors.ts";
import type { ReactNode } from "react";
import type { DraftState } from "./evidence-drafts.ts";

interface IssueDraftGuardProps {
  readonly children: ReactNode;
  readonly issueKey: string;
  readonly failure: ApiError | null;
  readonly propertyDirty: boolean;
}

function leaveMessage(state: DraftState, propertyDirty: boolean) {
  if (state === "saving")
    return "Wait for the evidence save to finish before leaving.";

  if (state === "clean") return "You will lose your unsaved property changes.";

  return propertyDirty
    ? "You will lose your property changes. You can resume your evidence draft in this tab."
    : "You can resume your evidence draft in this tab. Reloading or closing the tab clears it.";
}

/** One navigation prompt covers both property edits and resumable evidence. */
export function IssueDraftGuard({
  children,
  issueKey,
  failure,
  propertyDirty,
}: IssueDraftGuardProps) {
  const services = useServices();
  const [state, setState] = useState<DraftState>("clean");

  useEffect(() => {
    if (lostDraftAccess(failure)) forgetDraftsFor(services, issueKey);
  }, [failure, issueKey, services]);

  const guard = useDiscardGuard({ dirty: propertyDirty || state !== "clean" });

  return (
    <EvidenceDirtyContext value={setState}>
      {children}
      <DiscardDialog
        guard={guard}
        question="Leave this page?"
        description={leaveMessage(state, propertyDirty)}
        confirm={propertyDirty && state === "clean" ? "Discard" : "Leave"}
        busy={state === "saving"}
      />
    </EvidenceDirtyContext>
  );
}
