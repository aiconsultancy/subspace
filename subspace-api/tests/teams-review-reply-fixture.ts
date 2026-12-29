import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import type { Database } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import { decisionTextValues } from "../src/db/sqlite-decision-text";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import * as pg from "../src/schema";
import type { TeamsReply } from "../src/stores/teams-reviews/reply";

export const organisationId = randomUUID(),
  projectId = randomUUID(),
  issueId = randomUUID();
const person = (displayName: string) => ({
  id: randomUUID(),
  organisationId,
  subject: randomUUID(),
  displayName,
  role: "admin" as const,
});
export const first = person("Alex"),
  second = person("Sam"),
  author = person("Jess");
export const people = [first, second, author];
export const org = { id: organisationId, provider: "entra" as const, externalId: randomUUID() };
export const state = {
  id: randomUUID(),
  organisationId,
  projectId,
  ...workflowStateNameValues({ name: "Todo" }),
  type: "unstarted" as const,
  position: 1,
  isDefault: true,
};
export const project = {
  id: projectId,
  organisationId,
  key: "WEB",
  name: "Web",
  leadId: author.id,
  createdByUserId: author.id,
  defaultStateId: state.id,
  requiredHumanApprovalTypes: ["design"],
  humanApprovalRules: {
    design: { ruleVersion: randomUUID(), mode: "all" as const, approvers: [first.id, second.id] },
  },
};
export const issue = {
  id: issueId,
  organisationId,
  projectId,
  number: 1,
  identifier: "WEB-1",
  ...issueTextValues({ title: "Login", summary: "Login form" }),
  stateId: state.id,
  createdById: author.id,
};
export const label = { id: randomUUID(), organisationId, name: "Frontend", color: "#123456" };
export const tagged = { organisationId, issueId, labelId: label.id };
export const image = {
  id: randomUUID(),
  organisationId,
  issueId,
  uploadedById: author.id,
  kind: "image" as const,
  state: "ready" as const,
  fileName: "design.png",
  contentType: "image/png",
  sizeBytes: 12,
  sha256: "a".repeat(64),
};
export const designs = [1, 2].map((n) => ({
  id: randomUUID(),
  organisationId,
  issueId,
  originalProjectId: projectId,
  reference: `WEB-DOC-${n}`,
  type: "design" as const,
  authorId: author.id,
}));
export const revisions = designs.map((d) => ({
  organisationId,
  documentId: d.id,
  number: 1,
  title: "Login",
  content: `![Login](nett-media:${image.id})`,
  authorId: author.id,
}));
export const proposals = designs.map((doc, index) => ({
  id: randomUUID(),
  organisationId,
  projectId,
  identifier: `D-0000${index + 1}-WEB`,
  recordedById: author.id,
  madeByType: "human" as const,
  decidedOn: "2026-01-01",
  status: "proposed" as const,
  ...decisionTextValues({ title: "Login", decision: "Approve login form" }),
  choices: {
    designApproval: { issueId, documentId: doc.id, documentRevision: 1 },
    recommendedOptionId: "approve-design",
    options: [
      { id: "approve-design", label: "Approve" },
      { id: "request-changes", label: "Request changes" },
    ],
  },
}));
export const links = proposals.map((p) => ({ organisationId, issueId, decisionId: p.id }));
export const reply: TeamsReply = {
  tenantId: org.externalId,
  conversationId: "review-thread",
  approverObjectId: first.subject,
  requestMessageId: "request",
  replyMessageId: "reply",
  observedAt: Math.floor(Date.now() / 1000),
  projectId,
  decisionId: proposals[0]!.id,
  decisionVersion: 1,
  documentId: designs[0]!.id,
  designRevision: 1,
  optionId: "approve-design",
  revisionNotes: null,
};
export const changes: TeamsReply = {
  ...reply,
  decisionId: proposals[1]!.id,
  documentId: designs[1]!.id,
  optionId: "request-changes",
  revisionNotes: "Increase contrast.",
};

export function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(org);
    yield* db.insert(sqlite.users).values(people);
    yield* db.insert(sqlite.projects).values(project);
    yield* db.insert(sqlite.states).values(state);
    yield* db.insert(sqlite.issues).values(issue);
    yield* db.insert(sqlite.labels).values(label);
    yield* db.insert(sqlite.issueLabels).values(tagged);
    yield* insertIssueDocumentsSqlite(db, designs);
    yield* db.insert(sqlite.documentRevisions).values(revisions);
    yield* db.insert(sqlite.decisions).values(proposals);
    yield* db.insert(sqlite.decisionIssues).values(links);
  });
}
export function seedPostgres(db: (typeof Database)["Service"]) {
  return Effect.gen(function* () {
    yield* db.insert(pg.organisations).values(org);
    yield* db.insert(pg.users).values(people);
    yield* db.insert(pg.projects).values(project);
    yield* db.insert(pg.states).values(state);
    yield* db.insert(pg.issues).values(issue);
    yield* db.insert(pg.labels).values(label);
    yield* db.insert(pg.issueLabels).values(tagged);
    yield* insertIssueDocumentsPostgres(db, designs);
    yield* db.insert(pg.documentRevisions).values(revisions);
    yield* db.insert(pg.decisions).values(proposals);
    yield* db.insert(pg.decisionIssues).values(links);
  });
}
