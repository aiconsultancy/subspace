import { createContext, useContext, useEffect, useMemo, useRef } from "react";

import { useServices } from "@/app/services-context.ts";

import type { Services } from "@/app/services.ts";
import type {
  EvidenceIssue,
  IssueEvidence,
} from "@/integrations/issues/types.ts";
import type { ApiError } from "@/lib/api/errors.ts";
import type { StagedFile } from "@/pages/issues/components/files/use-pending-issue-files.ts";
import type { EvidenceDraft } from "./evidence-editor-write.ts";

export interface Draft {
  readonly identifier: string;
  readonly entry: IssueEvidence | undefined;
  readonly fields: EvidenceDraft;
  readonly staged: readonly StagedFile[];
}

export type DraftState = "clean" | "saving" | "draft";

export const EvidenceDirtyContext = createContext<
  ((state: DraftState) => void) | null
>(null);

export function lostDraftAccess(failure: ApiError | null) {
  return (
    failure !== null &&
    ["forbidden", "issueNotFound", "notFound"].includes(failure.kind)
  );
}

export function forgetDraftsFor(services: Services, issueKey: string) {
  const store = draftsFor(services);

  // Accept the human-readable identifier or the UUID in either case.
  const key = issueKey.toUpperCase();

  for (const [id, draft] of store)
    if (draft.identifier.toUpperCase() === key || id.toUpperCase() === key)
      store.delete(id);
}

const drafts = new WeakMap<Services, Map<string, Draft>>();

/** One editor per issue, in this tab only. Access resets clear every draft and its files. */
export function draftsFor(services: Services) {
  const existing = drafts.get(services);

  if (existing) return existing;
  const store = new Map<string, Draft>();
  drafts.set(services, store);
  services.accessResets.register(() => {
    store.clear();
  });

  return store;
}

export function heldDraft(
  services: Services,
  issue: EvidenceIssue,
  entry: IssueEvidence | undefined,
) {
  const held = draftsFor(services).get(issue.id);

  return held?.entry?.id === entry?.id ? held : undefined;
}

/** Keep the editor guarded until the write settles. Uncertain Adds have a separate retry key. */
export function useRememberDraft({
  issue,
  entry,
  fields,
  staged,
  writing,
}: {
  readonly issue: EvidenceIssue;
  readonly entry: IssueEvidence | undefined;
  readonly fields: EvidenceDraft;
  readonly staged: readonly StagedFile[];
  readonly writing: "submit" | "retry" | "recover" | "edit";
}) {
  const services = useServices();
  const remembered = useRef<Draft | null>(null);
  const report = useContext(EvidenceDirtyContext);
  const scope = useMemo(() => services.accessResets.scope(), [services]);

  const screenshots = useMemo(
    () => staged.filter((file) => file.checked !== null),
    [staged],
  );

  const dirty =
    writing !== "retry" &&
    (Object.keys(fields).length > 0 || screenshots.length > 0);

  useEffect(() => {
    if (!scope.current) return;
    const store = draftsFor(services);

    if (dirty) {
      remembered.current = {
        identifier: issue.identifier,
        entry,
        fields,
        staged: screenshots,
      };
      store.set(issue.id, remembered.current);
    } else store.delete(issue.id);
  }, [dirty, issue, entry, fields, screenshots, services, scope]);

  useEffect(() => {
    if (writing === "submit") report?.("saving");
    else report?.(dirty ? "draft" : "clean");

    return () => report?.("clean");
  }, [dirty, report, writing]);

  // A late save can finish after unmount. Only clear this editor’s own draft.
  function forgetSaved() {
    const store = draftsFor(services);

    if (store.get(issue.id) === remembered.current) store.delete(issue.id);
  }

  return { showDraft: dirty && writing !== "submit", forgetSaved };
}
