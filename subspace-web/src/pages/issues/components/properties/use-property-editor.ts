import { useEffect, useEffectEvent, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { useEditIssue } from "@/integrations/issues/mutations.ts";
import { draftOf, properties, sameDraft } from "@/pages/issues/properties.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { Draft, PropertyField } from "@/pages/issues/properties.ts";
import type {
  EditIssueBody,
  IssueDetail,
} from "@/integrations/issues/types.ts";

/** Each submission creates a fresh object. Draft edits retain its identity
 * so a reply can only advance the edit that sent it. */
interface Pending {
  readonly draft: Draft;
  readonly body: EditIssueBody;
}

interface Editing {
  readonly field: PropertyField;
  readonly draft: Draft;
  /** The value and version the next write is based on. */
  readonly start: Draft;
  readonly version: number;
  readonly pending: Pending | null;
  readonly error: string | null;
  /** A conflict, or a save whose answer was lost: wait for the version the API reported. */
  readonly conflict: number | null;
  /** Counts failed saves, so the control takes focus again after each. */
  readonly attempt: number;
}

interface Panel {
  readonly editing: Editing | null;
  readonly returnTo?: PropertyField;
  readonly lost?: PropertyField;
}

function close(field: PropertyField): Panel {
  return { editing: null, returnTo: field };
}

function submit(edit: Editing, issue: IssueDetail): Panel {
  const { field, draft, version } = edit;

  if (sameDraft(draft, edit.start)) return { editing: edit };

  const body = { ...properties[field].write(draft, issue), version };

  return { editing: { ...edit, pending: { draft, body }, error: null } };
}

/** Only an acknowledgement can advance a queued edit to a new version. */
function saved(panel: Panel, sent: Pending, issue: IssueDetail): Panel {
  const edit = panel.editing;

  if (edit?.pending !== sent) return panel;

  const start = draftOf(edit.field, issue);
  const next = { ...edit, start, version: issue.version, pending: null };

  if (!sameDraft(edit.draft, sent.draft) && !sameDraft(edit.draft, start))
    return submit(next, issue);

  return properties[edit.field].control === "labels"
    ? { editing: { ...next, draft: start } }
    : close(edit.field);
}

function shouldAutosave(edit: Editing, issue: IssueDetail) {
  return (
    edit.pending === null &&
    edit.error === null &&
    !properties[edit.field].confirm?.(edit.draft, issue)
  );
}

/**
 * One property at a time. While a write is pending, edits change only the
 * visible draft. A failure keeps that latest draft and stops autosaving
 * until the person chooses to try again.
 */
export function usePropertyEditor(
  issue: IssueDetail,
  pageKey: string,
  editable: ReadonlySet<PropertyField>,
) {
  const { queryClient, accessResets } = useServices();
  const { mutate } = useEditIssue(issue.identifier, pageKey);

  const [state, setState] = useState<Panel>({
    editing: null,
  });

  const { editing, returnTo, lost } = state;
  const pending = editing?.pending ?? null;

  if (editing && !editable.has(editing.field)) {
    setState({ editing: null, lost: editing.field });
  } else if (
    editing &&
    editing.conflict !== null &&
    issue.version >= editing.conflict
  ) {
    setState({
      editing: {
        ...editing,
        start: draftOf(editing.field, issue),
        version: issue.version,
        conflict: null,
      },
    });
  }

  useEffect(
    () =>
      accessResets.register(() => {
        setState({ editing: null });
      }),
    [accessResets],
  );

  const send = useEffectEvent((request: Pending) => {
    const scope = accessResets.scope();
    mutate(request.body, {
      onSuccess: (updated) => {
        if (scope.current) setState((panel) => saved(panel, request, updated));
      },
      onError: (error) => {
        if (!scope.current) return;
        const problem = toApiError(error);
        const conflict = problem.kind === "versionConflict";
        const lostAnswer = problem.kind === "savedNotRead";
        setState((panel) => {
          const edit = panel.editing;

          if (edit?.pending !== request) return panel;

          if (lostAnswer && sameDraft(edit.draft, request.draft))
            return close(edit.field);

          let message = writeProblem(problem, "issue");

          if (conflict)
            message =
              "Someone else changed this issue. Check their changes before saving again.";
          else if (lostAnswer)
            message =
              "Your earlier choice was saved, but this one was not. Check the issue before saving it.";

          return {
            editing: {
              ...edit,
              pending: null,
              error: message,
              conflict: problem.currentVersion,
              attempt: edit.attempt + 1,
            },
          };
        });

        if (
          conflict ||
          problem.kind === "forbidden" ||
          problem.kind === "notFound"
        )
          void queryClient.invalidateQueries({
            queryKey: issueKeys.detail(pageKey),
          });
      },
    });
  });

  useEffect(() => {
    if (pending) send(pending);
  }, [pending]);

  return {
    editing,
    lost: lost !== undefined && !editable.has(lost) ? lost : null,
    returnTo,
    handleReturned: () => {
      setState((panel) =>
        panel.returnTo === undefined ? panel : { editing: null },
      );
    },
    dirty:
      editing !== null &&
      (pending !== null || !sameDraft(editing.draft, editing.start)),
    start: (field: PropertyField) => {
      if (editing !== null || !editable.has(field)) return;
      const draft = draftOf(field, issue);
      setState({
        editing: {
          field,
          draft,
          start: draft,
          version: issue.version,
          pending: null,
          error: null,
          conflict: null,
          attempt: 0,
        },
      });
    },
    handleDateDraft: (draft: string) => {
      setState((panel) =>
        panel.editing && !panel.editing.pending
          ? { editing: { ...panel.editing, draft } }
          : panel,
      );
    },
    handleChange: (draft: Draft) => {
      setState((panel) => {
        const edit = panel.editing;

        if (!edit) return panel;
        const next = { ...edit, draft };

        return shouldAutosave(next, issue)
          ? submit(next, issue)
          : { editing: next };
      });
    },
    handleDiscard: () => {
      if (editing && !pending) setState(close(editing.field));
    },
    handleSave: () => {
      if (!editing || pending || editing.conflict !== null) return;
      setState(
        sameDraft(editing.draft, editing.start)
          ? close(editing.field)
          : submit(editing, issue),
      );
    },
  };
}

export type PropertyEditorState = ReturnType<typeof usePropertyEditor>;
