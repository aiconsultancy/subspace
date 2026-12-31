/**
 * Short activity lines such as "moved this to In progress". The API names
 * the fields an edit changed, not their values, so most lines say what
 * changed; a state is named from the project's workflow, and a document
 * or a decision by its key. Comment events are left out (the page shows
 * them as threads), except resolving and reopening a thread. Lines are
 * plain text and may mention keys or end with a pull request link.
 */
import { humanise } from "@/lib/format/statuses.ts";
import { isRecord } from "@/lib/is-record.ts";

import type {
  ActivityEntry,
  IssueType,
  WorkflowState,
} from "@/integrations/issues/types.ts";

export interface ActivityLine {
  readonly id: string;
  readonly actorName: string;
  readonly agent: boolean;
  readonly text: string;
  /** The decision that the text names. */
  readonly decisionId: string | null;
  readonly pullRequest: { readonly url: string; readonly label: string } | null;
  readonly at: string;
}

export interface ActivityContext {
  /** The issue's type, for "created this tracker". */
  readonly issueType: IssueType;
  /** The project's workflow, to name states. */
  readonly states?: readonly WorkflowState[] | undefined;
  /** Decision keys by id, for "logged D-00042-PLAT". */
  readonly decisionKeys?: ReadonlyMap<string, string>;
}

const fieldWords: Readonly<Record<string, string>> = {
  assigneeId: "changed the assignee",
  ownerId: "changed the owner",
  priority: "changed the priority",
  title: "changed the title",
  summary: "changed the summary",
  description: "changed the description",
  type: "changed the type",
  parentId: "changed the tracker",
  dueDate: "changed the due date",
  estimate: "changed the estimate",
  milestoneId: "changed the milestone",
  labelIds: "changed the labels",
  readyForAgents: "changed whether it is ready for agents",
  relations: "changed the relations",
  documentReferences: "changed the linked documents",
  children: "changed its sub-issues",
  duplicateOf: "changed what it duplicates",
};

function stringOf(value: unknown) {
  return typeof value === "string" ? value : null;
}

/** "a", "a and b", "a, b and c". */
export function joinClauses(clauses: readonly string[]) {
  if (clauses.length <= 1) return clauses[0] ?? "";

  return `${clauses.slice(0, -1).join(", ")} and ${clauses.at(-1) ?? ""}`;
}

function stateName(context: ActivityContext, id: unknown) {
  const wanted = stringOf(id);

  return context.states?.find((state) => state.id === wanted)?.name ?? null;
}

function describeField(
  field: string,
  data: Readonly<Record<string, unknown>>,
  context: ActivityContext,
) {
  if (field === "stateId") {
    const name = stateName(context, data["stateId"]);

    return name === null ? "changed the state" : `moved this to ${name}`;
  }

  if (field === "cycleId")
    return data["cycleId"] === null ? "removed the cycle" : "changed the cycle";

  // A rescaled estimate names its new value; an edit does not.
  if (field === "estimate" && typeof data["estimate"] === "number")
    return `estimated this at ${String(data["estimate"])}`;

  // A deleted milestone names the one it took away.
  if (field === "milestoneId" && "previousMilestoneId" in data)
    return "removed the milestone";

  return (
    fieldWords[field] ??
    `changed the ${humanise(field).toLocaleLowerCase("en-GB")}`
  );
}

function describeChange(
  data: Readonly<Record<string, unknown>>,
  context: ActivityContext,
) {
  const fields = Array.isArray(data["fields"])
    ? data["fields"].filter(
        (field): field is string => typeof field === "string",
      )
    : [];

  return fields.length === 0
    ? "changed this issue"
    : joinClauses(fields.map((field) => describeField(field, data, context)));
}

const pullRequestActions = new Map([
  ["pull-request.linked", "GitHub: linked a"],
  ["pull-request.updated", "GitHub: updated a"],
  ["pull-request.unlinked", "GitHub: unlinked a"],
]);

const fixedWords: Readonly<Record<string, string>> = {
  "issue.archived": "archived this",
  "issue.unarchived": "restored this from the archive",
  "review.recorded": "recorded a review",
  "item.completed": "ticked a to-do",
  "item.reopened": "unticked a to-do",
  "evidence.added": "added evidence",
  "evidence.removed": "removed evidence",
};

function pullRequestLink(data: unknown) {
  if (!isRecord(data)) return null;

  const { repository, number } = data;

  if (
    typeof repository !== "string" ||
    !/^[A-Za-z\d-]+\/(?!\.{1,2}$)[A-Za-z\d_.-]+$/u.test(repository) ||
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number < 1
  )
    return null;

  return {
    url: `https://github.com/${repository}/pull/${String(number)}`,
    label: `pull request #${String(number)} in ${repository}`,
  };
}

/** What happened to an issue's document, by the API's `document.*` kinds. */
const documentWords: Readonly<Record<string, string>> = {
  "document.created": "added",
  "document.revised": "revised",
  "document.archived": "archived",
  "document.unarchived": "restored",
};

function describeDocument(
  kind: string,
  data: Readonly<Record<string, unknown>>,
) {
  const reference = stringOf(data["reference"]);
  const verb = documentWords[kind];

  if (verb === undefined) return "changed the documents";

  return `${verb} ${reference ?? "a document"}`;
}

/** A decision the entry names, by its key when known. */
function decisionName(
  data: Readonly<Record<string, unknown>>,
  context: ActivityContext,
) {
  return context.decisionKeys?.get(stringOf(data["decisionId"]) ?? "");
}

/**
 * The sentence for an entry, or null for comment events. A thread's
 * resolution shows when `resolved` says which way it went.
 */
export function describeEntry(
  entry: Pick<ActivityEntry, "kind" | "data">,
  context: ActivityContext,
  resolved?: boolean,
): string | null {
  const { kind } = entry;

  const data: Readonly<Record<string, unknown>> = isRecord(entry.data)
    ? entry.data
    : {};

  if (kind === "comment.resolved") {
    if (resolved === undefined) return null;

    return resolved ? "resolved a thread" : "reopened a thread";
  }

  if (kind.startsWith("comment.")) return null;

  const action = pullRequestActions.get(kind);

  if (action !== undefined) return `${action} pull request`;

  const fixed = fixedWords[kind];

  if (fixed !== undefined) return fixed;

  switch (kind) {
    case "evidence.edited": {
      if ("addedMediaId" in data) return "added an evidence screenshot";

      if ("removedMediaId" in data) return "removed an evidence screenshot";

      return "edited evidence";
    }

    case "issue.created": {
      return context.issueType === "tracker"
        ? "created this tracker"
        : "created this issue";
    }

    case "issue.changed": {
      return describeChange(data, context);
    }

    case "issue.state-derived": {
      const name = stateName(context, data["stateId"]);

      return name === null
        ? "updated the state as its sub-issues changed"
        : `moved this to ${name} as its sub-issues changed`;
    }

    case "issue.moved": {
      const old = stringOf(data["oldIdentifier"]);

      return old === null
        ? "moved this from another project"
        : `moved this here from ${old}`;
    }

    case "decision.logged": {
      const key = decisionName(data, context);

      return key === undefined ? "logged a decision" : `logged ${key}`;
    }

    case "decision.status-changed": {
      const key = decisionName(data, context);

      return key === undefined
        ? "changed the status of a decision"
        : `changed the status of ${key}`;
    }

    case "decision.updated": {
      const key = decisionName(data, context);

      return key === undefined ? "updated a decision" : `updated ${key}`;
    }

    default: {
      if (kind.startsWith("item.") || kind.startsWith("list."))
        return "updated the to-dos";

      if (kind.startsWith("document.")) return describeDocument(kind, data);

      return humanise(
        kind.replace(/^issue\./u, "").replaceAll(".", " "),
      ).toLocaleLowerCase("en-GB");
    }
  }
}

function decisionIdOf({ kind, data }: ActivityEntry) {
  return kind.startsWith("decision.") && isRecord(data)
    ? stringOf(data["decisionId"])
    : null;
}

/** The decision ids that entries mention, to look their keys up. */
export function loggedDecisionIds(entries: readonly ActivityEntry[]) {
  return [...new Set(entries.flatMap((entry) => decisionIdOf(entry) ?? []))];
}

/** Who did it: the person, the integration's label, else "Subspace" or "Someone". */
function actorNameOf(actor: ActivityEntry["actor"]) {
  if (actor.type === "integration")
    return actor.label.trim() === "" ? "Subspace" : actor.label;

  const name = actor.person.displayName.trim();

  return name === "" ? "Someone" : name;
}

function commentIdOf(entry: ActivityEntry) {
  const data: Readonly<Record<string, unknown>> = isRecord(entry.data)
    ? entry.data
    : {};

  return stringOf(data["commentId"]) ?? entry.comment?.id ?? null;
}

/**
 * Which way each thread resolution went. The API names the comment, not
 * the change, and sends the comment as it is now: so a thread's latest
 * resolution matches it, and each one before was the opposite of the next.
 */
export function threadResolutions(entries: readonly ActivityEntry[]) {
  const byThread = Map.groupBy(
    entries.filter((entry) => entry.kind === "comment.resolved"),
    (entry) => commentIdOf(entry) ?? "",
  );

  const resolutions = new Map<string, boolean>();

  for (const [id, events] of byThread) {
    const ordered = events.toSorted((a, b) =>
      a.occurredAt.localeCompare(b.occurredAt),
    );

    const now = ordered.findLast((entry) => entry.comment !== null)?.comment
      ?.resolved;

    if (id === "" || now === undefined) continue;

    for (const [index, entry] of ordered.entries())
      resolutions.set(
        entry.id,
        (ordered.length - 1 - index) % 2 === 0 ? now : !now,
      );
  }

  return resolutions;
}

/** Activity lines, oldest first, without comment events. */
export function describeActivity(
  entries: readonly ActivityEntry[],
  context: ActivityContext,
): ActivityLine[] {
  const resolutions = threadResolutions(entries);

  return entries
    .flatMap((entry) => {
      const text = describeEntry(entry, context, resolutions.get(entry.id));

      if (text === null) return [];

      const { actor } = entry;

      const action = pullRequestActions.get(entry.kind);

      const pullRequest =
        action === undefined ? null : pullRequestLink(entry.data);

      return [
        {
          id: entry.id,
          actorName: actorNameOf(actor),
          agent: actor.type === "agent",
          text: pullRequest && action !== undefined ? action : text,
          decisionId: decisionIdOf(entry),
          pullRequest,
          at: entry.displayAt === "" ? entry.occurredAt : entry.displayAt,
        },
      ];
    })
    .toSorted((a, b) => a.at.localeCompare(b.at));
}
