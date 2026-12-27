/**
 * What the dataset tests ask of the mock fixtures, as plain data: every text
 * with where it is, the keys it names, and the records behind them.
 */
import { cyclesByProject } from "@/mocks/fixtures/cycles.ts";
import { decisions } from "@/mocks/fixtures/decisions.ts";
import { issueDocuments } from "@/mocks/fixtures/documents.ts";
import { issueEvidenceFixtures } from "@/mocks/fixtures/issues-evidence.ts";
import { issuePullRequests } from "@/mocks/fixtures/issues-pull-requests.ts";
import { issueIdOf, issueSeeds } from "@/mocks/fixtures/issues.ts";
import { milestonesByProject } from "@/mocks/fixtures/milestones.ts";
import { updatesByProject } from "@/mocks/fixtures/project-updates.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { pullRequestCards } from "@/mocks/fixtures/pull-requests.ts";

/** Each value once, in order. */
export function distinct(values: Iterable<string | null | undefined>) {
  return [...new Set([...values].map(String))].toSorted();
}

/** Every string in a fixture, however deep, by its path. */
export function texts(
  value: unknown,
  path = "",
  found = new Map<string, string>(),
) {
  if (typeof value === "string") found.set(path, value);
  else if (value instanceof Map)
    for (const [key, item] of value) texts(item, `${path}[${key}]`, found);
  else if (typeof value === "object" && value !== null)
    for (const [key, item] of Object.entries(value))
      texts(item, `${path}.${key}`, found);

  return found;
}

/**
 * Everything the fixture files export. The reference tiles of the content
 * gallery resolve their own made-up keys, so they are left out.
 */
const modules = import.meta.glob<Record<string, unknown>>(
  [
    "../mocks/fixtures/**/*.ts",
    "!../mocks/fixtures/**/*.test.ts",
    "!../mocks/fixtures/files-refs.ts",
  ],
  { eager: true },
);

const everyText = new Map(
  Object.entries(modules).flatMap(([file, exported]) => [
    ...texts(exported, file),
  ]),
);

export const textCount = everyText.size;

const revisionCounts = new Map(
  issueDocuments.map(({ reference, revisions }) => [
    reference,
    revisions.length,
  ]),
);

const known = new Set([
  ...issueSeeds.map(({ key }) => key),
  ...decisions.map(({ identifier }) => identifier),
  ...revisionCounts.keys(),
  ...pullRequestCards.map(
    ({ repository, number }) => `${repository}#${number}`,
  ),
]);

/** Where a pattern's keys appear without a record behind them. */
export function deadKeys(pattern: RegExp) {
  return [...everyText].flatMap(([path, text]) =>
    [...text.matchAll(pattern)]
      .filter(([key]) => !known.has(key))
      .map(([key]) => `${key} in ${path}`),
  );
}

/** Where a text names a revision that its document does not have. */
export function deadRevisions() {
  return [...everyText].flatMap(([path, text]) =>
    [...text.matchAll(/\b([A-Z]+-DOC-\d+),? revision (\d+)/gu)]
      .filter(
        ([, reference = "", number]) =>
          Number(number) > (revisionCounts.get(reference) ?? 0),
      )
      .map(([mention]) => `${mention} in ${path}`),
  );
}

/** A decision by its key. */
export function decisionOf(identifier: string) {
  const found = decisions.find((item) => item.identifier === identifier);

  if (!found) throw new Error(`No decision ${identifier}`);

  return found;
}

/** The decisions that wait for an answer and link an issue. */
export function openDecisionsOn(key: string) {
  return decisions.filter(
    ({ status, links }) =>
      status === "proposed" &&
      links.some(({ identifier }) => identifier === key),
  );
}

/** The decisions answered in a chat, with the kind of chat and of question. */
export const chatAnswers = decisions.flatMap(({ chatAnswerSource, choices }) =>
  chatAnswerSource
    ? [
        {
          chat: chatAnswerSource.kind,
          approval: Boolean(
            choices?.documentApproval ?? choices?.designApproval,
          ),
        },
      ]
    : [],
);

/** What a project page shows beside its issues. */
export function projectRecords(key: string) {
  return {
    project: projects.find((item) => item.key === key),
    updates: updatesByProject[key] ?? [],
    milestones: milestonesByProject[key] ?? [],
    cycles: cyclesByProject[key] ?? [],
  };
}

/** The document types in use: the organisation's own, or the built-in one. */
export const documentTypesInUse = distinct(
  issueDocuments.map(({ type, documentTypeId }) => documentTypeId ?? type),
);

/**
 * The approvals whose votes do not fit their rule: a vote by someone who is
 * not an approver, or an outcome that the votes do not carry.
 */
export function wrongVotes() {
  return decisions.flatMap(({ identifier, approvalProgress: rule, status }) => {
    if (!rule) return [];

    const invited = rule.approvedBy.every((id) => rule.approvers.includes(id));

    const enough =
      rule.mode === "all"
        ? rule.approvers.every((id) => rule.approvedBy.includes(id))
        : rule.approvedBy.length > 0;

    const approved = status === "accepted" || status === "superseded";

    return invited && enough === approved ? [] : [identifier];
  });
}

const withEvidence = new Set(
  issueEvidenceFixtures.map(({ issueId }) => issueId),
);

/** A project's issues of one state, with whether they have evidence. */
export function issuesIn(project: string, state: string) {
  return issueSeeds
    .filter(
      (seed) =>
        seed.key.startsWith(`${project}-`) &&
        seed.state === state &&
        seed.type !== "tracker" &&
        seed.archived === undefined,
    )
    .map(({ key }) => ({ key, evidence: withEvidence.has(issueIdOf(key)) }));
}

export const linkedPullRequests = Object.entries(issuePullRequests).flatMap(
  ([key, items = []]) => items.map((item) => ({ issue: key, ...item })),
);

/** The pull requests that evidence names but its issue does not link. */
export function unlinkedEvidence() {
  const linked = new Set(
    linkedPullRequests.map(({ issue, url }) => `${issueIdOf(issue)} ${url}`),
  );

  return issueEvidenceFixtures.flatMap(({ issueId, pullRequestUrl }) =>
    pullRequestUrl === null || linked.has(`${issueId} ${pullRequestUrl}`)
      ? []
      : [pullRequestUrl],
  );
}

const startedStates: readonly string[] = ["started", "review"];
const closedStates: readonly string[] = ["done", "cancelled", "duplicate"];
const waitingStates: readonly string[] = ["triage", "backlog", "todo"];

/**
 * The states that a tracker can be in, from the states of its sub-issues. The
 * API sets it by the same rule, `trackerState` in `subspace-api/src/trackers.ts`.
 * A tracker without sub-issues can be in any state.
 */
export function trackerStates(key: string): readonly string[] {
  const parts = issueSeeds
    .filter(({ parent, archived }) => parent === key && archived === undefined)
    .map(({ state }) => state);

  const waiting = waitingStates.filter((state) => parts.includes(state));

  if (parts.length === 0)
    return [...waitingStates, ...startedStates, ...closedStates];

  if (parts.every((state) => closedStates.includes(state)))
    return [parts.includes("done") ? "done" : "cancelled"];

  if (parts.every((state) => waitingStates.includes(state)))
    return waiting.slice(0, 1);

  return startedStates;
}
