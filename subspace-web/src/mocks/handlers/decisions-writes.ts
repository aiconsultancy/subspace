/**
 * The mock's decision writes: answering, withdrawing, reassigning, setting
 * the primary issue and logging, with the API's checks and wording. Each
 * returns the saved record or a problem response. Like the API, a refusal
 * names no field: its `detail` is the message.
 */
import { decisionId } from "@/mocks/fixtures/decision-seeds.ts";
import { everyone } from "@/mocks/fixtures/people.ts";
import {
  allRecords,
  answerRefusal,
  canReadKey,
  mayReassign,
  mayWithdraw,
  member,
  projectOf,
  revise,
  saveRecord,
  toDetail,
} from "./decisions-store.ts";
import { issueById, keyOf } from "./issues-store.ts";
import { problem } from "@/mocks/http.ts";
import {
  accessMode,
  canEditProject,
  readableProjects,
  signedInPerson,
} from "@/mocks/scope.ts";

import { projects } from "./project-store.ts";

import type {
  ChangeAnswerBody,
  DecisionStatusBody,
  LogDecisionBody,
  UpdateDecisionBody,
} from "@/integrations/decisions/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type {
  FixtureDecision,
  FixtureLink,
} from "@/mocks/fixtures/decision-seeds.ts";

type Outcome = FixtureDecision | Response;

const notesLimit = 2000;

function invalid(detail: string) {
  return problem(400, detail);
}

/** The API's answer when a field fails its schema (a length, a pattern). */
const invalidFields = "The request contains invalid fields.";

function stale(record: FixtureDecision, detail: string) {
  return problem(409, detail, { currentVersion: record.version });
}

/** A changed or closed proposal answers 409 with its version, as the API does. */
function openCheck(
  record: FixtureDecision,
  version: number | null | undefined,
) {
  if (version !== null && version !== undefined && version !== record.version)
    return stale(record, "The decision version is stale.");

  const archived = projectOf(record.projectKey)?.archived ?? false;

  if (record.status !== "proposed" || archived)
    return stale(
      record,
      "Only proposed decisions on active projects can be changed.",
    );

  return null;
}

function approvalField(record: FixtureDecision) {
  if (record.choices?.designApproval) return "designApproval" as const;

  if (record.choices?.documentApproval) return "documentApproval" as const;

  return null;
}

function withdraw(record: FixtureDecision, body: DecisionStatusBody): Outcome {
  if (!mayWithdraw(record))
    return problem(
      403,
      "Only the recording officer or an administrator can withdraw this proposal.",
    );

  if (body.version !== record.version)
    return stale(record, "Read the current proposal before withdrawing it.");

  if ((body.withdrawalReason?.length ?? 0) > notesLimit)
    return invalid(invalidFields);

  const reason = body.withdrawalReason?.trim() ?? "";

  if (reason === "")
    return invalid("Withdraw with a reason and the current version.");

  return revise(
    record,
    {
      status: "withdrawn",
      withdrawalReason: reason,
      answeredAt: new Date().toISOString(),
      answeredById: signedInPerson().id,
    },
    ["status", "withdrawalReason"],
  );
}

/** Signs off an approval; under a reviewer rule it is a vote. */
function signOff(
  record: FixtureDecision,
  body: DecisionStatusBody,
  approve: string,
): Outcome {
  const notes = body.answerNotes?.trim() ?? "";
  const progress = record.approvalProgress;

  if (progress === null)
    return revise(
      record,
      {
        status: "accepted",
        selectedOptionId: approve,
        answerNotes: notes === "" ? null : notes,
        answeredAt: new Date().toISOString(),
        answeredById: signedInPerson().id,
      },
      notes === ""
        ? ["status", "selectedOptionId", "madeBy"]
        : ["status", "selectedOptionId", "answerNotes", "madeBy"],
    );

  // Like the API: a reviewer's approval takes no comment.
  if (notes !== "")
    return invalid("Send approval feedback with Request changes.");

  const approvedBy = [...progress.approvedBy, signedInPerson().id];

  if (progress.mode === "all" && approvedBy.length < progress.approvers.length)
    return revise(record, { approvalProgress: { ...progress, approvedBy } }, [
      "approvalProgress",
    ]);

  return revise(
    record,
    {
      status: "accepted",
      selectedOptionId: approve,
      approvalProgress: { ...progress, approvedBy },
      answeredAt: new Date().toISOString(),
      answeredById: signedInPerson().id,
    },
    ["status", "selectedOptionId", "madeBy", "approvalProgress"],
  );
}

function answerApproval(
  record: FixtureDecision,
  body: DecisionStatusBody,
  field: "designApproval" | "documentApproval",
): Outcome {
  const approve =
    field === "designApproval" ? "approve-design" : "approve-document";

  const choices = record.choices;
  const target = choices?.[field];

  if (!choices || !target) return invalid("This proposal has no approval.");

  if (body.status === "accepted" && body.selectedOptionId === approve)
    return signOff(record, body, approve);

  const notes = body.revisionNotes?.trim() ?? "";

  if (body.status !== "rejected" || body.selectedOptionId !== "request-changes")
    return invalid("Approve the document or request changes.");

  if (notes === "") return invalid("Describe the requested changes.");

  return revise(
    record,
    {
      status: "rejected",
      selectedOptionId: "request-changes",
      choices: { ...choices, [field]: { ...target, revisionNotes: notes } },
      answeredAt: new Date().toISOString(),
      answeredById: signedInPerson().id,
    },
    ["status", "selectedOptionId", "revisionNotes", "madeBy"],
  );
}

/** The API's checks on an answer's option and notes, in its order. */
function optionProblem(record: FixtureDecision, body: DecisionStatusBody) {
  const options = record.choices?.options ?? [];
  const option = options.find((item) => item.id === body.selectedOptionId);

  if (body.customAnswer !== undefined) {
    if (
      options.length === 0 ||
      approvalField(record) ||
      body.status !== "accepted" ||
      body.selectedOptionId !== undefined ||
      body.revisionNotes !== undefined ||
      body.chatAnswerSource ||
      !body.customAnswer.trim() ||
      body.customAnswer.length > notesLimit
    )
      return invalid("Give one alternative answer on a choice-based decision.");

    return null;
  }

  if (options.length === 0)
    return body.selectedOptionId || body.revisionNotes !== undefined
      ? invalid("This decision does not have selectable options.")
      : null;

  if (body.revisionNotes !== undefined)
    return invalid("Revision notes belong to an approval changes request.");

  if (body.status === "rejected")
    return body.selectedOptionId
      ? invalid("Reject the proposal without selecting an option.")
      : null;

  if (!body.selectedOptionId)
    return invalid("Choose an option to accept this proposal.");

  if (!option) return invalid("The selected option is not on this proposal.");

  if (option.notes === "required" && (body.answerNotes?.trim() ?? "") === "")
    return invalid("Add notes for this option.");

  return null;
}

/** `PUT /decisions/{id}/status`. */
export function changeStatus(
  record: FixtureDecision,
  body: DecisionStatusBody,
): Outcome {
  const closed = openCheck(record, body.version);

  if (closed) return closed;

  if (body.status === "withdrawn") return withdraw(record, body);

  // Like the API: a vote sent under an older reviewer rule is refused.
  if (
    body.approvalRuleVersion !== undefined &&
    body.approvalRuleVersion !==
      (approvalField(record) === null
        ? undefined
        : record.approvalProgress?.ruleVersion)
  )
    return stale(
      record,
      "The approval rule changed. Read the current decision before voting.",
    );

  const refusal = answerRefusal(record);

  if (refusal !== null) return problem(403, refusal);

  const field = approvalField(record);

  if (field !== null && body.customAnswer === undefined)
    return answerApproval(record, body, field);

  if ((body.answerNotes?.length ?? 0) > notesLimit)
    return invalid(invalidFields);

  const notes = body.answerNotes?.trim() ?? "";
  const wrong = optionProblem(record, body);

  if (wrong) return wrong;

  const changed = ["status"];

  if (body.customAnswer) changed.push("customAnswer");

  if (body.selectedOptionId) changed.push("selectedOptionId");

  if (notes !== "") changed.push("answerNotes");

  // The API records who answered when an option is chosen.
  if (body.selectedOptionId || body.customAnswer) changed.push("madeBy");

  return revise(
    record,
    {
      status: body.status,
      selectedOptionId: body.selectedOptionId ?? null,
      customAnswer: body.customAnswer?.trim() ?? null,
      answerNotes: notes === "" ? null : notes,
      answeredAt: new Date().toISOString(),
      answeredById: signedInPerson().id,
    },
    changed,
  );
}

/** Changes store the values at the time, newest decision version first. */
export function changeAnswer(
  record: FixtureDecision,
  body: ChangeAnswerBody,
): Outcome {
  const changedBy = member(signedInPerson().id);

  if (!changedBy || !toDetail(record).canChangeAnswer)
    return problem(403, "You cannot change this answer.");

  if (body.version !== record.version)
    return stale(record, "The decision version is stale.");

  if (record.status !== "accepted" && record.status !== "rejected")
    return stale(record, "Only answered decisions can be changed.");
  const { status } = body;
  const reason = body.reason.trim();

  if (
    !reason ||
    reason.length > 1000 ||
    (body.answerNotes?.length ?? 0) > notesLimit
  )
    return invalid(invalidFields);
  const opening = status === "proposed";

  if (opening) {
    if (
      body.selectedOptionId !== undefined ||
      body.answerNotes !== undefined ||
      body.customAnswer !== undefined ||
      body.revisionNotes !== undefined ||
      body.chatAnswerSource !== undefined
    )
      return invalid(
        "Reopen the decision with a reason and the current version.",
      );
  } else {
    const wrong = optionProblem(record, { ...body, status });

    if (wrong) return wrong;
  }

  const snapshot = (
    selectedOptionId: string | null,
    customAnswer: string | null,
    answerNotes: string | null,
  ) => ({
    selectedOptionId,
    customAnswer,
    answerNotes,
    optionLabel:
      record.choices?.options.find(({ id }) => id === selectedOptionId)
        ?.label ?? null,
  });

  const selectedOptionId = body.selectedOptionId ?? null;
  const customAnswer = body.customAnswer?.trim() ?? null;
  const answerNotes = body.answerNotes?.trim() ?? null;
  const changedAt = new Date().toISOString();

  const change = {
    id: crypto.randomUUID(),
    changedBy,
    changedAt,
    reason,
    from: {
      status: record.status,
      ...snapshot(
        record.selectedOptionId,
        record.customAnswer ?? null,
        record.answerNotes,
      ),
    },
    to: { status, ...snapshot(selectedOptionId, customAnswer, answerNotes) },
  };

  const field = approvalField(record);
  const target = field && record.choices?.[field];

  const choices =
    field && target
      ? { ...record.choices, [field]: { ...target, revisionNotes: null } }
      : record.choices;

  const fields = ["answerChange"];

  if (record.status !== status) fields.push("status");

  if (record.answerNotes !== answerNotes) fields.push("answerNotes");

  return revise(
    record,
    {
      status,
      choices,
      selectedOptionId,
      customAnswer,
      answerNotes,
      chatAnswerSource: null,
      approvalProgress: record.approvalProgress
        ? { ...record.approvalProgress, approvedBy: [] }
        : null,
      answeredAt: opening ? null : changedAt,
      answeredById: opening ? null : changedBy.userId,
      answerChanges: [change, ...(record.answerChanges ?? [])],
    },
    fields,
  );
}

/** Can this person answer proposals in the project? */
export function mayAnswerIn(personId: string, project: Project) {
  const person = everyone.find((item) => item.id === personId);

  if (person?.kind !== "human") return false;

  if (person.isAdmin) return true;

  // Outside scoped access every member of any initiative may answer.
  if (accessMode() !== "scoped") return Object.keys(person.roles).length > 0;

  const role = person.roles[project.initiativeId ?? ""];

  return role === "owner" || role === "contributor";
}

/** An issue the persona can read, as a decision links it. */
function knownIssue(id: string): FixtureLink | undefined {
  const issue = issueById(id);

  if (
    !issue ||
    !readableProjects().some((project) => project.key === issue.projectKey)
  )
    return undefined;

  return {
    id: issue.id,
    identifier: keyOf(issue),
    title: issue.title,
    ownerId: issue.ownerId,
  };
}

function primaryChange(
  record: FixtureDecision,
  body: UpdateDecisionBody,
): Outcome {
  const requested = body.issueIds?.flatMap(
    (id) => record.links.find((link) => link.id === id) ?? knownIssue(id) ?? [],
  );

  if (body.issueIds && requested?.length !== body.issueIds.length)
    return problem(404, "Issue not found.");

  // Like the API, `issueIds` replaces the links the person can read; every
  // readable link it leaves out is removed, and unreadable ones stay.
  const links = requested
    ? [
        ...record.links.filter(
          (link) => !canReadKey(link.identifier.split("-")[0] ?? ""),
        ),
        ...requested,
      ]
    : record.links;

  const primary = links.find((link) => link.id === body.primaryIssueId);

  if (!primary) return invalid("Choose a linked primary issue.");

  if (!primary.identifier.startsWith(`${record.projectKey}-`))
    return invalid("Decision issues must belong to its project.");

  return revise(
    record,
    { primaryIssueId: primary.id, links },
    body.issueIds ? ["primaryIssueId", "issues"] : ["primaryIssueId"],
  );
}

/** `PUT /decisions/{id}` for the lifecycle: assignment and primary issue. */
export function updateDecision(
  record: FixtureDecision,
  body: UpdateDecisionBody,
): Outcome {
  const closed = openCheck(record, body.version);

  if (closed) return closed;

  if (body.version === null || body.version === undefined)
    return stale(
      record,
      body.primaryIssueId === undefined
        ? "Read the current proposal before reassigning it."
        : "Read the current proposal before linking its primary issue.",
    );

  if (!mayReassign(record))
    return problem(
      403,
      body.primaryIssueId === undefined
        ? "You cannot reassign this proposal."
        : "You cannot set the primary issue of this proposal.",
    );

  if (body.primaryIssueId !== undefined && body.primaryIssueId !== null)
    return primaryChange(record, body);

  if (body.assigneeId === undefined)
    return invalid("Supply a decision field to change.");

  const project = projectOf(record.projectKey);

  if (
    body.assigneeId !== null &&
    (!project || !mayAnswerIn(body.assigneeId, project))
  )
    return invalid("Choose an active human who can answer in this project.");

  return revise(record, { assigneeId: body.assigneeId }, ["assigneeId"]);
}

function nextIdentifier(project: Project) {
  const used = allRecords()
    .filter((record) => record.projectKey === project.key)
    .map((record) => Number(record.identifier.slice(2, 7)));

  const next = Math.max(0, ...used) + 1;

  return `D-${String(next).padStart(5, "0")}-${project.key}`;
}

function logProblem(body: LogDecisionBody, project: Project | undefined) {
  if (!project || !canReadKey(project.key))
    return problem(404, "Project not found.");

  if (project.archived)
    return problem(409, "Unarchive the project before logging decisions.");

  if (!canEditProject(project))
    return problem(
      403,
      "Contributing to this project requires Contributor access.",
    );

  if (body.title.trim() === "" || /[\r\n]/u.test(body.title))
    return invalid(invalidFields);

  if (
    !body.madeByUserId ||
    !body.evidenceKind ||
    !body.evidenceReference?.trim()
  )
    return invalid(
      "A human decision needs a human maker, an evidence kind and reference.",
    );

  if (!everyone.some((person) => person.id === body.madeByUserId))
    return invalid("Choose an existing human user as the maker.");

  return null;
}

function predecessorFor(body: LogDecisionBody, project: Project) {
  if (!body.supersedesId) return null;

  const predecessor = allRecords().find(
    (record) => record.id === body.supersedesId,
  );

  if (!predecessor || predecessor.projectKey !== project.key)
    return problem(
      404,
      "The decision to supersede was not found in this project.",
    );

  if (predecessor.status !== "accepted")
    return problem(409, "Choose a current accepted decision to supersede.");

  return predecessor;
}

/** `POST /decisions` for a decision a person made. */
export function logDecision(body: LogDecisionBody): Outcome {
  const project = projects.find((item) => item.id === body.projectId);
  const wrong = logProblem(body, project);

  if (wrong || !project) return wrong ?? problem(404, "Project not found.");

  const predecessor = predecessorFor(body, project);

  if (predecessor instanceof Response) return predecessor;

  const links = (body.issueIds ?? []).flatMap((id) => knownIssue(id) ?? []);

  const identifier = nextIdentifier(project);
  const now = new Date().toISOString();
  const me = signedInPerson().id;
  const status = body.status ?? "accepted";

  const record: FixtureDecision = {
    id: decisionId(700 + allRecords().length),
    identifier,
    projectKey: project.key,
    title: body.title.trim(),
    status,
    decidedOn: body.decidedOn,
    createdAt: now,
    updatedAt: now,
    decision: body.decision,
    why: body.why ?? "",
    context: body.context ?? "",
    alternatives: body.alternatives ?? "",
    implications: body.implications ?? "",
    choices: null,
    approvalProgress: null,
    selectedOptionId: null,
    answerNotes: null,
    chatAnswerSource: null,
    answeredAt: status === "proposed" ? null : now,
    answeredById: status === "proposed" ? null : me,
    withdrawalReason: null,
    madeByType: "human",
    madeById: body.madeByUserId ?? me,
    agentRank: null,
    agentModel: null,
    evidenceKind: body.evidenceKind ?? null,
    evidenceReference: body.evidenceReference ?? null,
    evidenceExcerpt: body.evidenceExcerpt ?? null,
    recordedById: me,
    assigneeId: null,
    primaryIssueId: null,
    requiredApproverId: null,
    supersedesId: predecessor?.id ?? null,
    supersededById: null,
    links,
    tags: [],
    version: 1,
    revisions: [
      { number: 1, savedAt: now, savedById: me, changedFields: ["created"] },
    ],
  };

  saveRecord(record);

  if (predecessor)
    revise(predecessor, { status: "superseded", supersededById: record.id }, [
      "supersededById",
    ]);

  return record;
}
