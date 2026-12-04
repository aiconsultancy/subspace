/**
 * Logging a decision a person made (`POST /decisions` with a human maker):
 * a one-line title, a date, the decision, its maker and a link or
 * reference for the evidence are required; other text is optional and left
 * out when blank. A decision can replace only an accepted decision in its
 * own project.
 */
import { toApiError } from "@/lib/api/errors.ts";
import { problemMessage } from "@/lib/api/messages.ts";

import type {
  DecisionDetail,
  EvidenceKind,
  LinkedIssue,
  LogDecisionBody,
} from "@/integrations/decisions/types.ts";

export type LogField =
  | "project"
  | "title"
  | "decidedOn"
  | "decision"
  | "maker"
  | "issues"
  | "supersedes"
  | "evidenceKind"
  | "evidenceReference";

export type LogErrors = Partial<Record<LogField, string>>;

export const titleLimit = 200;
export const checkFields = "Check the highlighted fields.";

export const evidenceKinds: readonly {
  readonly id: EvidenceKind;
  readonly label: string;
}[] = [
  { id: "teamsMessage", label: "Teams message" },
  { id: "meeting", label: "Meeting" },
  { id: "subspaceComment", label: "Subspace comment" },
  { id: "documentOrUrl", label: "Document or link" },
  { id: "ircMessage", label: "IRC message" },
  { id: "other", label: "Other" },
];

export function evidenceLabel(kind: EvidenceKind | null | undefined) {
  return evidenceKinds.find((entry) => entry.id === kind)?.label ?? null;
}

/** API field names mapped to the form's fields. */
const serverFields: Readonly<Record<string, LogField>> = {
  projectId: "project",
  title: "title",
  decidedOn: "decidedOn",
  decision: "decision",
  madeByUserId: "maker",
  madeByType: "maker",
  issueIds: "issues",
  supersedesId: "supersedes",
  evidenceKind: "evidenceKind",
  evidenceReference: "evidenceReference",
};

/** The form's values as typed. */
export interface LogDraft {
  readonly projectId: string;
  readonly title: string;
  readonly status: "accepted" | "proposed";
  readonly decidedOn: string;
  readonly makerId: string;
  readonly decision: string;
  readonly why: string;
  readonly context: string;
  readonly alternatives: string;
  readonly implications: string;
  readonly issues: readonly LinkedIssue[];
  readonly supersedes: string;
  readonly evidenceKind: EvidenceKind;
  readonly evidenceReference: string;
  readonly evidenceExcerpt: string;
}

function pad(value: number) {
  return String(value).padStart(2, "0");
}

/** Today in the person's time zone, as `yyyy-MM-dd`. */
export function localToday(now = new Date()) {
  return `${String(now.getFullYear())}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The form's own checks; empty when the draft can be sent. */
export function validateLog(
  draft: LogDraft,
  projectIds: readonly string[],
): LogErrors {
  const errors: LogErrors = {};
  const title = draft.title.trim();

  if (!projectIds.includes(draft.projectId))
    errors.project = "Choose a project.";

  if (title === "") errors.title = "Give the decision a title.";
  else if (/[\r\n]/u.test(title)) errors.title = "Keep the title to one line.";

  if (!/^\d{4}-\d{2}-\d{2}$/u.test(draft.decidedOn))
    errors.decidedOn = "Choose a date.";

  if (draft.decision.trim() === "")
    errors.decision = "Write down what was decided.";

  if (draft.makerId === "") errors.maker = "Choose who made the decision.";

  if (draft.evidenceReference.trim() === "")
    errors.evidenceReference =
      "Add a link or reference so others can check it.";

  return errors;
}

/** Why `predecessor` cannot be replaced from `projectId`, or null. */
export function predecessorProblem(
  predecessor: Pick<DecisionDetail, "identifier" | "projectId" | "status">,
  projectId: string,
) {
  if (predecessor.projectId !== projectId)
    return `${predecessor.identifier} is in a different project. A decision can only replace one in the same project.`;

  if (predecessor.status !== "accepted")
    return `${predecessor.identifier} is ${predecessor.status}. Only an accepted decision can be replaced.`;

  return null;
}

function optional(text: string) {
  const trimmed = text.trim();

  return trimmed === "" ? undefined : trimmed;
}

/** The request for a valid draft; blank optional text is left out. */
export function logBody(
  draft: LogDraft,
  supersedesId: string | null,
): LogDecisionBody {
  const body: LogDecisionBody = {
    projectId: draft.projectId,
    title: draft.title.trim(),
    decidedOn: draft.decidedOn,
    decision: draft.decision.trim(),
    status: draft.status,
    issueIds: draft.issues.map((issue) => issue.id),
    supersedesId,
    madeByType: "human",
    madeByUserId: draft.makerId,
    evidenceKind: draft.evidenceKind,
    evidenceReference: draft.evidenceReference.trim(),
    evidenceExcerpt: optional(draft.evidenceExcerpt) ?? null,
  };

  const why = optional(draft.why);
  const context = optional(draft.context);
  const alternatives = optional(draft.alternatives);
  const implications = optional(draft.implications);

  if (why !== undefined) body.why = why;

  if (context !== undefined) body.context = context;

  if (alternatives !== undefined) body.alternatives = alternatives;

  if (implications !== undefined) body.implications = implications;

  return body;
}

export type LogFailure =
  | {
      readonly kind: "fields";
      readonly errors: LogErrors;
      readonly formError: string;
    }
  | { readonly kind: "form"; readonly formError: string };

/** Where the API's answer to a failed log belongs. */
export function logFailure(error: unknown, supersedes: string): LogFailure {
  const apiError = toApiError(error);

  if (apiError.kind === "invalid") {
    const errors: LogErrors = {};
    const unplaced: string[] = [];

    for (const [name, messages] of Object.entries(apiError.fieldErrors)) {
      const field = serverFields[name];

      if (field === undefined) unplaced.push(...messages);
      else errors[field] = messages.join(" ");
    }

    const placed = Object.keys(errors).length > 0;
    let formError = placed ? checkFields : apiError.message;

    if (unplaced.length > 0) formError = unplaced.join(" ");

    return { kind: "fields", errors, formError };
  }

  // A 409 with a predecessor: it was replaced or changed meanwhile.
  if (
    (apiError.kind === "refused" || apiError.kind === "versionConflict") &&
    supersedes.trim() !== ""
  )
    return {
      kind: "fields",
      errors: { supersedes: apiError.message },
      formError: checkFields,
    };

  return {
    kind: "form",
    formError:
      apiError.kind === "forbidden"
        ? `${apiError.message} You may only have view access to this project.`
        : problemMessage(apiError, "project"),
  };
}

/** Text fields of the Log a decision draft. */
export type LogTextKey = Exclude<
  keyof LogDraft,
  "status" | "issues" | "evidenceKind"
>;

/** Changes to the draft; `clears` names the error a change clears. */
export interface LogEdit {
  readonly text: (key: LogTextKey, value: string, clears?: LogField) => void;
  readonly status: (status: LogDraft["status"]) => void;
  readonly kind: (kind: LogDraft["evidenceKind"]) => void;
  readonly issues: (issues: LogDraft["issues"]) => void;
}

/** What the drawer's fields show and change. */
export interface LogFieldsProps {
  readonly values: LogDraft;
  readonly edit: LogEdit;
  readonly errors: Partial<Record<LogField, string>>;
  readonly disabled: boolean;
}
