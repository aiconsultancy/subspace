import { Suspense, lazy, useState } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { Button } from "@/components/ui/button.tsx";

import { useDocumentDraft } from "./use-document-draft.ts";

import type { ReactNode } from "react";
import type {
  DraftState,
  DraftTarget,
  SaveDraft,
} from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

// Keep the Markdown scanner out of read-only document views.
const DraftEditor = lazy(async () => {
  const module = await import("./DraftEditor.tsx");

  return { default: module.DraftEditor };
});

type Text = Pick<SaveDraft, "title" | "content">;

interface EditableDocumentProps {
  readonly title: string;
  readonly description: string;
  readonly project: Project | undefined;
  readonly kind: DraftTarget["kind"];
  readonly documentId: string;
  readonly latest: Text;
  readonly revision: number;
  readonly older: Text | undefined;
  readonly archived: boolean;
  /** Its source takes changes and the revision on screen exists. */
  readonly available: boolean;
  readonly ready: boolean;
  /** Opens in the editor: the document was only just created. */
  readonly startEditing?: boolean;
  /** The header's button when the document can't be edited. */
  readonly action?: ReactNode;
  readonly onRefresh: () => void;
  readonly onPublished: () => void;
  readonly children: ReactNode;
}

/** The draft endpoint also checks access to every source of a shared document. */
export function EditableDocument({
  title,
  description,
  project,
  kind,
  documentId,
  latest,
  revision,
  older,
  archived,
  available,
  ready,
  startEditing = false,
  action,
  onRefresh,
  onPublished,
  children,
}: EditableDocumentProps) {
  const { query, write, enabled, denied } = useDocumentDraft(
    project,
    kind,
    documentId,
    available && !archived,
  );

  const [editing, setEditing] = useState(startEditing);
  const [opened, setOpened] = useState<DraftState>();
  const [restoreToken, setRestoreToken] = useState<string>();
  const state = enabled && !denied ? query.data : undefined;
  const restoring = older !== undefined;

  // An open editor outlives its draft, so that nobody loses what they wrote.
  if (editing && state && state !== opened) setOpened(state);

  const shown = state ?? opened;

  const ended = archived
    ? "This document was archived."
    : "You can no longer edit this document.";

  if (editing && shown)
    return (
      <Suspense fallback={<p>Loading draft…</p>}>
        <DraftEditor
          state={shown}
          ended={state ? undefined : ended}
          latest={latest}
          revision={revision}
          restore={older}
          refreshing={query.isFetching}
          failed={query.isError}
          onRetry={() => {
            onRefresh();
            void query.refetch();
          }}
          write={write}
          onClose={() => {
            setEditing(false);
            write.reset();

            // Ask again whether the person may edit.
            if (enabled && !state) void query.refetch();
          }}
          onPublished={() => {
            setEditing(false);
            onPublished();
          }}
        />
      </Suspense>
    );

  const editLabel = state?.draft ? "Resume draft" : "Edit document";
  const label = restoring ? "Restore as draft" : editLabel;

  return (
    <>
      <PageHeader
        title={title}
        description={description}
        actions={
          state && ready ? (
            <Button
              size="sm"
              onClick={() => {
                if (restoring && state.draft)
                  setRestoreToken(state.draft.token);
                else setEditing(true);
              }}
            >
              {label}
            </Button>
          ) : (
            action
          )
        }
      />
      {enabled && denied ? (
        <Callout tone="info" className="mb-4">
          Editing is unavailable. Check access and whether the source is
          archived.
        </Callout>
      ) : null}
      {enabled && !denied && query.isError ? (
        <Callout tone="warning" className="mb-4">
          Couldn’t load your private draft.{" "}
          <Button
            variant="link"
            onClick={() => {
              void query.refetch();
            }}
          >
            Try again
          </Button>
        </Callout>
      ) : null}
      {children}
      <ConfirmDialog
        open={
          restoreToken !== undefined && restoreToken === state?.draft?.token
        }
        question="Replace your private draft?"
        description="Restoring this revision replaces your saved draft. The published document stays unchanged."
        cancel="Cancel"
        confirm="Replace draft"
        onCancel={() => {
          setRestoreToken(undefined);
        }}
        onConfirm={() => {
          setRestoreToken(undefined);
          setEditing(true);
        }}
      />
    </>
  );
}
