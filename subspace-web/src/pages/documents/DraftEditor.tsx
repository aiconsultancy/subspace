import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";
import { Button } from "@/components/ui/button.tsx";

import { documentContentLimit } from "@/integrations/documents/types.ts";
import { DraftFields } from "./DraftFields.tsx";
import { DraftNotices } from "./DraftNotices.tsx";
import { DraftQuestions } from "./DraftQuestions.tsx";
import { PublishDraft } from "./reviews/PublishDraft.tsx";

import type { PublishProps } from "./reviews/PublishDraft.tsx";
import type {
  DraftState,
  ProjectDocument,
  SaveDraft,
} from "@/integrations/documents/types.ts";

import type { ReactNode } from "react";

type Text = Pick<SaveDraft, "title" | "content">;

interface DraftEditorProps {
  /** Keeps the text without showing any of it. */
  readonly hidden: boolean;
  readonly sidebarAction?: ReactNode;
  readonly state: DraftState;
  /** Why the document can't be edited any more. The text stays, to be copied. */
  readonly ended: string | undefined;
  readonly write: PublishProps["write"];
  readonly latest: Text;
  readonly reviewDocument?: ProjectDocument | undefined;
  readonly revision: number;
  readonly restore: Text | undefined;
  readonly refreshing: boolean;
  readonly failed: boolean;
  readonly onRetry: () => void;
  readonly onClose: () => void;
  readonly onPublished: () => void;
}

function writeStatus(
  write: DraftEditorProps["write"],
  conflict: boolean,
  dirty: boolean,
  saved: boolean,
) {
  if (write.isPending) {
    if (write.variables.action === "save") return "Saving…";

    return write.variables.action === "publish" ? "Publishing…" : "Discarding…";
  }

  if (conflict) return "Review changes";

  if (write.isError) return "Autosave paused";

  if (dirty) return "Unsaved changes";

  return saved ? "Saved privately" : "No changes";
}

/** Pin the token to the text we opened or saved. A refetch must never give
 * this tab permission to overwrite another tab's newer draft. */
export function DraftEditor({
  hidden,
  sidebarAction,
  state,
  ended,
  write,
  latest,
  reviewDocument,
  revision,
  restore,
  refreshing,
  failed,
  onRetry,
  onClose,
  onPublished,
}: DraftEditorProps) {
  const { draft, latestRevision } = state;

  const [base, setBase] = useState<SaveDraft>(
    () =>
      draft ?? {
        title: latest.title,
        content: latest.content,
        baseRevision: revision,
      },
  );

  // The header can unmount during an access recheck. Keep the acknowledged
  // destination for as long as the text in the private editor.
  const [confirmedHome, setConfirmedHome] = useState(reviewDocument?.home);
  const [title, setTitle] = useState(restore?.title ?? base.title);
  const [content, setContent] = useState(restore?.content ?? base.content);

  const [confirm, setConfirm] = useState<{
    action: "discard" | "rebase";
    state: DraftState;
  } | null>(null);

  const busy = write.isPending;
  const saving = busy && write.variables.action === "save";
  const dirty = title.trim() !== base.title || content !== base.content;

  const guard = useDiscardGuard({
    dirty: dirty || (busy && write.variables.action !== "publish"),
    onClose,
  });

  const changed = draft?.token !== base.token;
  const stale = base.baseRevision !== revision || latestRevision !== revision;
  const conflict = changed || stale;

  const invalid =
    !title.trim() ||
    title.trim().length > 200 ||
    content.length > documentContentLimit;

  const over = ended !== undefined;
  const blocked = over || busy || conflict || failed || refreshing;
  const canSave = dirty && !invalid && !blocked;
  const locked = busy && !saving;

  const save = () => {
    write.mutate(
      { action: "save", body: { ...base, title: title.trim(), content } },
      {
        onSuccess: (saved) => {
          if (saved.draft) setBase(saved.draft);
        },
      },
    );
  };

  const automatic =
    canSave && !write.isError && !guard.asking && confirm === null;

  const autosave = useEffectEvent((nextTitle: string, nextContent: string) => {
    if (automatic && nextTitle === title && nextContent === content) save();
  });

  useEffect(() => {
    if (!automatic) return;

    const timer = globalThis.setTimeout(() => {
      autosave(title, content);
    }, 1000);

    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [title, content, automatic]);

  // A field that is hidden loses the focus. It gets it back when it shows.
  const panel = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const field = document.activeElement;

    if (!hidden || !(field instanceof HTMLElement)) return;

    if (!panel.current?.contains(field)) return;

    return () => {
      field.focus();
    };
  }, [hidden]);

  const rebase = () => {
    write.reset();
    setBase({
      title: latest.title,
      content: latest.content,
      baseRevision: revision,
    });
  };

  const discard = (done: () => void) => {
    if (!draft) {
      done();

      return;
    }

    write.mutate(
      { action: "discard", body: { token: draft.token } },
      { onSuccess: done },
    );
  };

  return (
    <>
      {hidden ? null : (
        <PageHeader
          title="Private draft"
          description={latest.title}
          actions={
            <>
              {sidebarAction}
              <PublishDraft
                document={reviewDocument}
                confirmedHome={confirmedHome}
                onConfirmHome={setConfirmedHome}
                draft={draft}
                disabled={blocked || dirty}
                write={write}
                onPublished={onPublished}
              />
            </>
          }
        />
      )}
      <div ref={panel} hidden={hidden}>
        <Panel label="Document editor">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
            <p>
              Only you can see this draft · Based on revision{" "}
              {base.baseRevision}
            </p>
            <output>
              {over && dirty && !busy
                ? "Not saved"
                : writeStatus(write, conflict, dirty, base.token !== undefined)}
            </output>
          </div>
          <DraftNotices
            state={state}
            ended={ended}
            latest={latest}
            revision={revision}
            failed={failed}
            refreshing={refreshing}
            busy={busy}
            conflict={conflict}
            changed={changed}
            error={write.error}
            onRetry={onRetry}
            onRebase={() => {
              setConfirm({ action: "rebase", state });
            }}
          />
          <DraftFields
            title={title}
            content={content}
            locked={locked}
            readOnly={over}
            onTitle={setTitle}
            onContent={setContent}
          />
          {/* These two wait for a save but keep focus. A draft closed or
            discarded meanwhile would come back as another tab's change. */}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              className="aria-disabled:opacity-50"
              disabled={
                over || locked || (!saving && (changed || (!draft && !dirty)))
              }
              aria-disabled={saving}
              onClick={() => {
                if (!saving) setConfirm({ action: "discard", state });
              }}
            >
              Discard draft
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="aria-disabled:opacity-50"
              disabled={locked}
              aria-disabled={saving}
              onClick={() => {
                if (!saving) guard.handleClose();
              }}
            >
              Close editor
            </Button>
            <Button size="sm" disabled={!canSave} onClick={save}>
              Save draft
            </Button>
          </div>
        </Panel>
      </div>
      <DraftQuestions
        guard={guard}
        action={confirm?.action}
        withheld={over || hidden}
        // Require fresh confirmation if another tab changed the saved draft.
        busy={busy || refreshing || confirm?.state !== state}
        onCancel={() => {
          setConfirm(null);
        }}
        onConfirm={() => {
          discard(confirm?.action === "rebase" ? rebase : onClose);
        }}
      />
    </>
  );
}
