/**
 * The mock's decisions: a copy of the fixtures that writes change, and how
 * each record reads for the signed-in persona (scope, `canAnswer`, the
 * lifecycle fields). `resetMockState` puts them back.
 */
import { everyone } from "@/mocks/fixtures/people.ts";
import { decisions as seed } from "@/mocks/fixtures/decisions.ts";
import {
  canEditProject,
  readableProjects,
  signedInPerson,
} from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { projects } from "./project-store.ts";

import type {
  Decision,
  DecisionDetail,
  DecisionMember,
  DecisionRevision,
} from "@/integrations/decisions/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type {
  FixtureDecision,
  FixtureLink,
} from "@/mocks/fixtures/decision-seeds.ts";

let records: FixtureDecision[] = [...seed];

/** Back to the fixtures; `resetMockState` calls it. */
export function resetDecisionStore() {
  records = [...seed];
}

onMockReset(resetDecisionStore);

export function allRecords(): readonly FixtureDecision[] {
  return records;
}

export function saveRecord(record: FixtureDecision) {
  const index = records.findIndex((item) => item.id === record.id);

  records =
    index === -1 ? [record, ...records] : records.toSpliced(index, 1, record);
}

export function projectOf(key: string): Project | undefined {
  return projects.find(
    (project) =>
      project.key === key.toUpperCase() || project.id === key.toLowerCase(),
  );
}

/** Can the persona read decisions in this project? Archived projects count. */
export function canReadKey(key: string) {
  return readableProjects().some((project) => project.key === key);
}

/** Finds a decision by its UUID or identifier, ignoring case, if the persona can read it. */
export function findReadable(reference: string) {
  const wanted = reference.toUpperCase();

  return records.find(
    (record) =>
      (record.id.toUpperCase() === wanted ||
        record.identifier.toUpperCase() === wanted) &&
      canReadKey(record.projectKey),
  );
}

export function member(id: string | null): DecisionMember | null {
  const person = everyone.find((item) => item.id === id);

  if (!person) return null;

  return {
    userId: person.id,
    displayName: person.displayName,
    available: true,
    kind: person.kind,
  };
}

function keyOf(link: FixtureLink) {
  return link.identifier.split("-")[0] ?? "";
}

function approvalOf(record: FixtureDecision) {
  return (
    record.choices?.designApproval ?? record.choices?.documentApproval ?? null
  );
}

/** Whether the persona may answer: the API's own rules, simplified. */
export function answerRefusal(record: FixtureDecision): string | null {
  const me = signedInPerson();
  const project = projectOf(record.projectKey);

  if (!project || !canEditProject(project))
    return "Contributing to this project requires Contributor access.";

  if (record.assigneeId !== null && record.assigneeId !== me.id)
    return "The assigned person must answer this decision.";

  const progress = approvalOf(record) === null ? null : record.approvalProgress;

  if (
    progress !== null &&
    (!progress.approvers.includes(me.id) || progress.approvedBy.includes(me.id))
  )
    return "Only a selected reviewer who has not voted can answer.";

  if (
    progress === null &&
    approvalOf(record) !== null &&
    record.requiredApproverId !== null &&
    record.requiredApproverId !== me.id
  )
    return "The project’s selected approver must resolve this decision.";

  return null;
}

/** May the persona reassign the proposal or set its primary issue? */
export function mayReassign(record: FixtureDecision) {
  const me = signedInPerson();
  const project = projectOf(record.projectKey);

  const primary = record.links.find(
    (link) => link.id === record.primaryIssueId,
  );

  return (
    record.status === "proposed" &&
    approvalOf(record) === null &&
    project !== undefined &&
    canEditProject(project) &&
    (me.isAdmin ||
      me.id === project.leadId ||
      me.id === record.assigneeId ||
      me.id === primary?.ownerId)
  );
}

export function mayWithdraw(record: FixtureDecision) {
  return record.status === "proposed" && signedInPerson().isAdmin;
}

function mayChangeAnswer(
  record: FixtureDecision,
  project: Project | undefined,
) {
  const me = signedInPerson();

  return (
    (record.status === "accepted" || record.status === "rejected") &&
    me.kind === "human" &&
    project !== undefined &&
    !project.archived &&
    canEditProject(project) &&
    (me.isAdmin || me.id === project.leadId || me.id === record.assigneeId)
  );
}

function lifecycleFields(record: FixtureDecision) {
  const primary = record.links.find(
    (link) => link.id === record.primaryIssueId && canReadKey(keyOf(link)),
  );

  return {
    assigneeId: record.assigneeId,
    assignee: member(record.assigneeId),
    primaryIssueId:
      primary && keyOf(primary) === record.projectKey ? primary.id : null,
    canReassign: mayReassign(record),
    canWithdraw: mayWithdraw(record),
  };
}

function related(id: string | null) {
  const record = records.find((item) => item.id === id);

  if (!record || !canReadKey(record.projectKey)) return null;

  return {
    id: record.id,
    identifier: record.identifier,
    title: record.title,
    status: record.status,
  };
}

/**
 * When a proposal got its answer; null for one logged as decided. The API
 * tells them apart by fields the fixtures lack, so this reads the history.
 */
export function answerTime({ status, revisions, answeredAt }: FixtureDecision) {
  const hasAnswer = revisions.some(
    ({ changedFields }) =>
      changedFields.includes("answerChange") ||
      (changedFields.includes("status") &&
        !changedFields.includes("supersededById")),
  );

  return hasAnswer && status !== "withdrawn" ? answeredAt : null;
}

/** A decision as `GET /decisions` lists it, for the persona. */
export function toItem(record: FixtureDecision): Decision {
  const project = projectOf(record.projectKey);
  const visible = record.links.filter((link) => canReadKey(keyOf(link)));
  const agent = record.madeByType === "agent";
  const maker = member(record.madeById);
  const proposed = record.status === "proposed";

  return {
    id: record.id,
    identifier: record.identifier,
    title: record.title,
    status: record.status,
    approvalProgress: record.approvalProgress,
    requiredApprovers: proposed
      ? (record.approvalProgress?.approvers.flatMap((id) => member(id) ?? []) ??
        [])
      : [],
    requiredApprover:
      proposed && approvalOf(record) !== null
        ? member(record.requiredApproverId)
        : null,
    hasChoices: record.choices !== null,
    canAnswer: proposed && answerRefusal(record) === null,
    canChangeAnswer: mayChangeAnswer(record, project),
    ...lifecycleFields(record),
    customAnswer: record.customAnswer ?? null,
    answerNotes: record.answerNotes,
    decidedOn: record.decidedOn,
    answeredAt: answerTime(record),
    projectId: project?.id ?? "",
    projectKey: record.projectKey,
    project: {
      id: project?.id ?? "",
      name: project?.name ?? record.projectKey,
      archived: project?.archived ?? false,
    },
    supersedesId: record.supersedesId,
    supersededById: record.supersededById,
    supersedes: related(record.supersedesId),
    supersededBy: related(record.supersededById),
    // Like the API: the first 50 readable links, and how many there are.
    issues: {
      items: visible.slice(0, 50).map(({ id, identifier, title }) => ({
        id,
        identifier,
        title,
      })),
      count: visible.length,
    },
    tags: [...record.tags],
    madeByType: record.madeByType,
    madeByUserId: record.madeById,
    madeByAgentName: agent ? (maker?.displayName ?? null) : null,
    madeByAgentRank: agent ? record.agentRank : null,
    madeByAgentModel: agent ? record.agentModel : null,
    evidenceKind: record.evidenceKind,
    evidenceReference: record.evidenceReference,
    evidenceExcerpt: record.evidenceExcerpt,
    madeBy: maker,
    recordedByUserId: record.recordedById,
    recordedBy: member(record.recordedById) ?? {
      userId: record.recordedById,
      displayName: "Former member",
      available: false,
      kind: "human",
    },
    version: record.version,
    revisionNumber: record.revisions.length,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/* A superseded decision was accepted first, and keeps that answer. */
function answered(record: FixtureDecision, status: Decision["status"]) {
  const reached =
    record.status === status ||
    (status === "accepted" && record.status === "superseded");

  return reached
    ? { at: record.answeredAt, by: record.answeredById }
    : { at: null, by: null };
}

/** A decision as `GET /decisions/{id}` returns it, for the persona. */
export function toDetail(record: FixtureDecision): DecisionDetail {
  const item = toItem(record);
  const accepted = answered(record, "accepted");
  const rejected = answered(record, "rejected");
  const withdrawn = answered(record, "withdrawn");

  return {
    ...item,
    answerChanges: record.answerChanges ?? [],
    decision: record.decision,
    context: record.context,
    why: record.why,
    implications: record.implications,
    alternatives: record.alternatives,
    choices: record.choices,
    selectedOptionId: record.selectedOptionId,
    chatAnswerSource: record.chatAnswerSource,
    acceptedAt: accepted.at,
    acceptedByUserId: accepted.by,
    rejectedAt: rejected.at,
    rejectedByUserId: rejected.by,
    withdrawnAt: withdrawn.at,
    withdrawnByUserId: withdrawn.by,
    withdrawalReason: record.withdrawalReason,
    provenance: {
      madeByType: item.madeByType,
      madeByUserId: item.madeByUserId,
      madeByAgentName: item.madeByAgentName,
      madeByAgentRank: item.madeByAgentRank,
      madeByAgentModel: item.madeByAgentModel,
      evidenceKind: item.evidenceKind,
      evidenceReference: item.evidenceReference,
      evidenceExcerpt: item.evidenceExcerpt,
    },
  };
}

export function toRevisions(record: FixtureDecision): DecisionRevision[] {
  return record.revisions.map((revision) => ({
    // The decision's ID with the revision number in its fourth group.
    id: record.id.replace(
      "-8000-",
      `-8${String(revision.number).padStart(3, "0")}-`,
    ),
    number: revision.number,
    savedAt: revision.savedAt,
    savedBy: member(revision.savedById) ?? {
      userId: revision.savedById,
      displayName: "Former member",
      available: false,
      kind: "human",
    },
    changedFields: [...revision.changedFields],
  }));
}

/** Records a change: the next revision, a new version and `updatedAt`. */
export function revise(
  record: FixtureDecision,
  changes: Partial<FixtureDecision>,
  changedFields: readonly string[],
): FixtureDecision {
  const savedAt = new Date().toISOString();

  const next: FixtureDecision = {
    ...record,
    ...changes,
    version: record.version + 1,
    updatedAt: savedAt,
    revisions: [
      ...record.revisions,
      {
        number: record.revisions.length + 1,
        savedAt,
        savedById: signedInPerson().id,
        changedFields,
      },
    ],
  };

  saveRecord(next);

  return next;
}
