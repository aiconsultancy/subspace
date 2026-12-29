import { Suspense, lazy, useState } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { OutsideInitiative } from "@/pages/projects/OutsideInitiative.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { Button } from "@/components/ui/button.tsx";

import { DocumentSidebarButton } from "./DocumentSidebarButton.tsx";
import { useDocumentDraft } from "./use-document-draft.ts";

import type { ReactElement, ReactNode } from "react";
import type {
  DraftState,
  DraftTarget,
  ProjectDocument,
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
  /** Shows nothing while the document is read again, but keeps an open editor. */
  readonly hidden: boolean;
  readonly title: string;
  readonly description: string;
  readonly project: Project | undefined;
  readonly kind: DraftTarget["kind"];
  readonly documentId: string;
  readonly latest: Text;
  readonly reviewDocument?: ProjectDocument;
  readonly revision: number;
  readonly older: Text | undefined;
  readonly archived: boolean;
  /** Its source takes changes and the revision on screen exists; undefined while that is read. */
  readonly available: boolean | undefined;
  /** The page can't tell, because a read failed. `onRefresh` reads again. */
  readonly failed?: boolean;
  readonly ready: boolean;
  /** Opens in the editor: the document was only just created. */
  readonly startEditing?: boolean;
  /** What the header offers besides editing. */
  readonly action?: ReactNode;
  readonly sidebar?: boolean;
  /** Puts something beside the open editor, such as comments. */
  readonly renderEditor?: (editor: ReactElement) => ReactElement;
  readonly onRefresh: () => void;
  readonly onPublished: () => void;
  readonly children: ReactNode;
}

function draftActionLabel(state: DraftState, restoring: boolean) {
  if (restoring) return "Restore as draft";

  return state.draft ? "Resume draft" : "Edit document";
}

/** The draft endpoint also checks access to every source of a shared document. */
export function EditableDocument({
  hidden,
  title,
  description,
  project,
  kind,
  documentId,
  latest,
  reviewDocument,
  revision,
  older,
  archived,
  available,
  failed = false,
  ready,
  startEditing = false,
  action,
  sidebar = false,
  renderEditor,
  onRefresh,
  onPublished,
  children,
}: EditableDocumentProps) {
  const { query, write, enabled, denied } = useDocumentDraft(
    project,
    kind,
    documentId,
    available === true && !archived,
  );

  const [editing, setEditing] = useState(startEditing);
  const [opened, setOpened] = useState<DraftState>();
  const [restoreToken, setRestoreToken] = useState<string>();
  const state = enabled && !denied ? query.data : undefined;
  const restoring = older !== undefined;

  const sidebarAction =
    sidebar && available && ready ? (
      <DocumentSidebarButton documentId={documentId} />
    ) : null;

  // An open editor outlives its draft, so that nobody loses what they wrote.
  if (editing && state && state !== opened) setOpened(state);

  const shown = state ?? opened;
  const editable = (enabled || available === undefined) && !denied;

  const ended = archived
    ? "This document was archived."
    : "You can no longer edit this document.";

  if (editing && shown) {
    const editor = (
      <Suspense fallback={<p>Loading draft…</p>}>
        <DraftEditor
          hidden={hidden}
          sidebarAction={sidebarAction}
          state={shown}
          ended={editable ? undefined : ended}
          latest={latest}
          reviewDocument={reviewDocument}
          revision={revision}
          restore={older}
          refreshing={
            hidden ||
            query.isFetching ||
            (state === undefined && !failed && !query.isError)
          }
          failed={failed || query.isError}
          onRetry={() => {
            onRefresh();

            // Before the page can tell, there is no draft to ask for.
            if (enabled) void query.refetch();
          }}
          write={write}
          onClose={() => {
            setEditing(false);
            write.reset();
          }}
          onPublished={() => {
            setEditing(false);
            onPublished();
          }}
        />
      </Suspense>
    );

    return renderEditor ? renderEditor(editor) : editor;
  }

  if (hidden) return null;

  return (
    <>
      <PageHeader
        title={title}
        description={description}
        actions={
          <>
            {action}
            {sidebarAction}
            {state && ready ? (
              <Button
                size="sm"
                onClick={() => {
                  if (restoring && state.draft)
                    setRestoreToken(state.draft.token);
                  else setEditing(true);
                }}
              >
                {draftActionLabel(state, restoring)}
              </Button>
            ) : null}
          </>
        }
      />
      <OutsideInitiative initiativeId={project?.initiativeId} />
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
