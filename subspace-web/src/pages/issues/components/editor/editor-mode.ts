import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";

import { apiFields, fieldLabels, newValues, valuesOf } from "./editor-model.ts";

import type { EditorField, EditorValues } from "./editor-model.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { ApiError } from "@/lib/api/errors.ts";
import type { CheckedFile } from "@/lib/files/attachment-rules.ts";

/** What the drawer reports after a failed save, or after loading their changes. */
export interface EditorProblem {
  readonly message: string;
  /** Other fields' messages from a 422, as a list. */
  readonly others?: readonly string[];
  /** Offer "Load their changes" (a version conflict on edit). */
  readonly conflict?: boolean;
  /** A note, not a failure: their changes are loaded under the person's. */
  readonly note?: boolean;
  /** The new issue exists, though its answer was lost: creating again would make a second one. */
  readonly created?: boolean;
}

export type EditorMode =
  | {
      readonly kind: "create";
      /** The projects the person can create issues in. */
      readonly projects: readonly Project[];
      readonly projectKey: string | null;
      /** The state to start in (a board column's), else the default. */
      readonly stateId?: string | undefined;
      /** The dedicated tracker action fixes the new issue type. */
      readonly tracker?: boolean | undefined;
    }
  | {
      readonly kind: "edit";
      readonly issue: IssueDetail;
      /** The field to focus. */
      readonly first: EditorField;
    };

/** Where an edit started: the values and the version they came from. */
export interface EditorStart {
  readonly values: EditorValues;
  /** The issue's version on edit; null on create. */
  readonly version: number | null;
}

/** The state and assignee the selects show, with defaults filled in. */
export interface Effective {
  readonly stateId: string;
  readonly assigneeId: string;
}

/** Sends the drawer's values; resolves when saved. */
export type SaveValues = (
  values: EditorValues,
  effective: Effective,
  start: EditorStart,
) => Promise<void>;

export interface IssueEditorDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly mode: EditorMode;
  /**
   * Sends the values; resolves when saved, or rejects with the API's error.
   * A new issue also gets the files chosen for it (none on edit).
   */
  readonly onSubmit: (
    values: EditorValues,
    effective: Effective,
    start: EditorStart,
    files: readonly CheckedFile[],
  ) => Promise<void>;
  /** Edit: reads the issue again after a conflict; resolves with it. */
  readonly onReload?: (() => Promise<IssueDetail>) | undefined;
  /** Sends focus somewhere other than the opener on closing (see `Drawer`). */
  readonly onCloseAutoFocus?: ((event: Event) => void) | undefined;
}

export function initialStart(mode: EditorMode): EditorStart {
  if (mode.kind === "edit")
    return { values: valuesOf(mode.issue), version: mode.issue.version };

  const project =
    mode.projects.find((item) => item.key === mode.projectKey) ??
    mode.projects[0];

  return {
    values: {
      ...newValues(project?.id ?? "", mode.stateId),
      type: mode.tracker ? "tracker" : "issue",
    },
    version: null,
  };
}

export function problemFor(error: ApiError, edit: boolean): EditorProblem {
  // A refusal without field errors is the API's own sentence.
  if (error.kind === "invalid" && Object.keys(error.fieldErrors).length > 0)
    return {
      message: "Check the highlighted fields.",
      others: splitFieldErrors(error, apiFields).others,
    };

  if (error.kind === "versionConflict" && edit)
    return {
      message:
        "Someone else changed this issue while you were editing. Load their changes: what you changed stays.",
      conflict: true,
    };

  return {
    message: writeProblem(error, "issue"),
    created: error.kind === "savedNotRead" && !edit,
  };
}

/** The note after loading their changes; `both` names fields both people changed. */
export function rebasedNote(both: readonly EditorField[]): EditorProblem {
  const kept = "Their changes are loaded, and what you changed is kept.";

  if (both.length === 0)
    return { message: `${kept} Save to apply your changes.`, note: true };

  const names = both.map((field) => fieldLabels[field]).join(", ");

  return {
    message: `${kept} You both changed: ${names}. Check yours, then save.`,
    note: true,
  };
}

export function submitLabel(submitting: boolean, mode: EditorMode) {
  if (submitting) return "Saving…";

  if (mode.kind === "edit") return "Save changes";

  return mode.tracker ? "Create tracker" : "Create issue";
}

export function drawerTitle(mode: EditorMode) {
  if (mode.kind === "create") return mode.tracker ? "New tracker" : "New issue";

  return mode.issue.type === "tracker" ? "Edit tracker" : "Edit issue";
}
