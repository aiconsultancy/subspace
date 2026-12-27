import { getDecision, changeDecision, type StatusChange } from "../src/decisions";
import { editProjectWith } from "../src/stores/project-writes/policy";
import { projectWritesPostgres } from "../src/stores/project-writes/postgres";
import { editProjectSqlite } from "../src/stores/project-writes/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { approveDesign, approveDocument, requestDesignChanges } from "../src/decision-constants";
import { frontendDesignApprovalRequired } from "../src/frontend-design";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { decisionTextValues } from "../src/db/sqlite-decision-text";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import {
  clearHumanApprovalReadiness,
  readHumanApprovalStatus,
  reconcileHumanApprovalReadiness,
  requireHumanApprovals,
} from "../src/human-approvals";
import { getIssue } from "../src/issues";
import { answerDecision } from "../src/mcp-apps";
import type { AnswerArguments } from "../src/mcp-apps/contract";
import * as postgres from "../src/schema";
import {
  clearHumanApprovalReadinessWith,
  requireHumanApprovalsWith,
  type ApprovalItemValue,
} from "../src/stores/human-approvals/policy";
import {
  clearHumanApprovalReadinessSqlite,
  humanApprovalReadsSqlite,
  humanApprovalStoreSqlite,
  readHumanApprovalStatusSqlite,
  reconcileHumanApprovalReadinessSqlite,
} from "../src/stores/human-approvals/sqlite";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { getIssueSqlite } from "../src/stores/issue-detail/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type Status = {
  readonly items: readonly ApprovalItemValue[];
  readonly allMet: boolean;
  readonly frontendDesignRequired: boolean;
};
type Policy = { readonly types: string[]; readonly frontend: boolean };
type Document = {
  readonly id: string;
  readonly reference: string;
  readonly type: "spec" | "requirements" | "general" | "design";
  readonly documentTypeId?: string;
  readonly title: string;
  readonly content: string;
  readonly archived?: boolean;
};
type Upload = {
  readonly id: string;
  readonly issueId: string;
  readonly kind: "image" | "file";
  readonly state: "pending" | "ready";
};
type Decision = {
  readonly n: number;
  readonly status: "proposed" | "accepted" | "rejected" | "superseded";
  readonly kind: "document" | "design";
  readonly documentId: string;
  readonly revision: number;
  readonly option?: string;
  readonly at?: number;
  readonly by?: string;
};
type Backend = {
  readonly setup: (frontendLabelState?: "active" | "archived") => Effect.Effect<void, unknown>;
  readonly policy: (policy: Policy) => Effect.Effect<void, unknown>;
  readonly revise: (
    documentId: string,
    number: number,
    content: string,
  ) => Effect.Effect<void, unknown>;
  readonly setContent: (
    documentId: string,
    number: number,
    content: string,
  ) => Effect.Effect<void, unknown>;
  readonly upload: (row: Upload) => Effect.Effect<void, unknown>;
  readonly decide: (row: Decision) => Effect.Effect<void, unknown>;
  readonly changeRule: (
    mode: "any" | "all" | "disable",
    version: number,
    documentType?: "design" | "spec",
    approvers?: readonly string[],
    frontendOnly?: boolean,
  ) => Effect.Effect<
    {
      readonly humanApprovalRuleModes: readonly string[];
      readonly humanApprovalRules: import("../src/human-approval-rules").HumanApprovalRules;
    },
    unknown
  >;
  readonly read: (
    id: string,
    voter: string,
  ) => Effect.Effect<import("../src/stores/decision-reads/contract").DecisionDto, unknown>;
  readonly answer: (
    id: string,
    voter: string,
    answer: typeof StatusChange.Type,
  ) => Effect.Effect<import("../src/stores/decision-reads/contract").DecisionDto, unknown>;
  /** An answer through the decision card's tool, `subspace_answer_decision`. */
  readonly cardAnswer: (
    voter: string,
    answer: AnswerArguments,
  ) => Effect.Effect<Readonly<Record<string, unknown>>, unknown>;
  readonly ready: (issueId: string, ready: boolean) => Effect.Effect<void, unknown>;
  readonly require: (issueId: string) => Effect.Effect<void, unknown>;
  readonly status: (issueId: string) => Effect.Effect<Status, unknown>;
  readonly detail: (
    reference: string,
  ) => Effect.Effect<{ id: string; type: string; humanApproval?: Status }, unknown>;
  readonly makeTracker: (issueId: string) => Effect.Effect<unknown, unknown>;
  readonly clear: (issueId: string, fail?: boolean) => Effect.Effect<void, unknown>;
  readonly reconcile: () => Effect.Effect<void, unknown>;
  readonly readiness: (
    issueId: string,
  ) => Effect.Effect<{ readonly ready: boolean; readonly version: number }, unknown>;
  readonly readyChanges: (issueId: string) => Effect.Effect<number, unknown>;
};
type Harness = (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;

const id = (n: number) =>
  `00000000-0000-4000-8000-${(0xb00000 + n).toString(16).padStart(12, "0")}`;
const decisionId = (n: number) => id(100 + n);
const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 9, 0, second));

const ids = {
  org: id(1),
  owner: id(2),
  editor: id(3),
  captain: id(4),
  project: id(10),
  state: id(11),
  issue: id(20),
  plain: id(21),
  frontend: id(30),
  backend: id(31),
  runbookType: id(40),
  specDoc: id(50),
  designDoc: id(51),
  runbookDoc: id(52),
  archivedDoc: id(53),
  validImage: id(60),
  pendingImage: id(61),
  fileUpload: id(62),
  plainImage: id(63),
};

const picture = (uuid: string) => `![Login](nett-media:${uuid})`;
const issueRef = (issueId: string) => ({ id: issueId, projectId: ids.project });

const documents: readonly Document[] = [
  { id: ids.specDoc, reference: "WEB-DOC-1", type: "spec", title: "Spec", content: "Spec body" },
  {
    id: ids.designDoc,
    reference: "WEB-DOC-2",
    type: "design",
    title: "Design",
    content: "Design body",
  },
  {
    id: ids.runbookDoc,
    reference: "WEB-DOC-3",
    type: "general",
    documentTypeId: ids.runbookType,
    title: "Runbook",
    content: "Runbook body",
  },
  {
    id: ids.archivedDoc,
    reference: "WEB-DOC-4",
    type: "spec",
    title: "Archived",
    content: "Archived body",
    archived: true,
  },
];

const choicesFor = (decision: Decision) => {
  const approve = decision.kind === "design" ? approveDesign : approveDocument;
  const target = {
    issueId: ids.issue,
    documentId: decision.documentId,
    documentRevision: decision.revision,
  };
  return {
    recommendedOptionId: approve,
    options: [
      { id: approve, label: "Approve" },
      { id: requestDesignChanges, label: "Request changes" },
    ],
    ...(decision.kind === "design" ? { designApproval: target } : { documentApproval: target }),
  };
};

const decisionRow = (decision: Decision) => {
  const option =
    decision.option ??
    (decision.status === "accepted"
      ? decision.kind === "design"
        ? approveDesign
        : approveDocument
      : decision.status === "rejected"
        ? requestDesignChanges
        : undefined);
  const decidedAt = decision.at === undefined ? null : at(decision.at);
  const by = decision.by ?? ids.editor;
  return {
    id: decisionId(decision.n),
    identifier: `D-${String(decision.n).padStart(5, "0")}-WEB`,
    status: decision.status,
    choices: choicesFor(decision),
    selectedOptionId: option ?? null,
    acceptedAt: decision.status === "accepted" ? decidedAt : null,
    acceptedByUserId: decision.status === "accepted" ? by : null,
    rejectedAt: decision.status === "rejected" ? decidedAt : null,
    rejectedByUserId: decision.status === "rejected" ? by : null,
  };
};

const frontendMessage = frontendDesignApprovalRequired;

function cases(run: Harness) {
  test("issue detail resolves aliases and includes only applicable approvals", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        yield* b.policy({ types: ["spec"], frontend: false });
        expect(yield* b.detail("WEB-99")).toMatchObject({
          id: ids.issue,
          humanApproval: { allMet: false, items: [{ documentId: ids.specDoc, status: "missing" }] },
        });
        yield* b.decide({
          n: 90,
          status: "accepted",
          kind: "document",
          documentId: ids.specDoc,
          revision: 1,
          at: 2,
        });
        expect((yield* b.detail(ids.issue)).humanApproval).toMatchObject({
          allMet: true,
          items: [{ status: "approved" }],
        });
        expect((yield* b.detail(ids.plain)).humanApproval).toBeUndefined();
        yield* b.makeTracker(ids.issue);
        const tracker = yield* b.detail(ids.issue);
        expect(tracker.type).toBe("tracker");
        expect(tracker.humanApproval).toBeUndefined();
        expect(yield* Effect.flip(b.detail("WEB-999"))).toMatchObject({ status: 404 });
      }),
    ));

  test("refuses until a human approves the current document revision", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        yield* b.policy({ types: ["spec"], frontend: false });
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({
          status: 409,
          detail: "WEB-DOC-1 needs human approval of revision 1.",
        });
        expect(yield* b.status(ids.issue)).toMatchObject({
          allMet: false,
          frontendDesignRequired: false,
          items: [
            {
              documentReference: "WEB-DOC-1",
              documentType: "spec",
              title: "Spec",
              revision: 1,
              status: "missing",
              decisionReference: null,
            },
          ],
        });

        yield* b.decide({
          n: 1,
          status: "proposed",
          kind: "document",
          documentId: ids.specDoc,
          revision: 1,
        });
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({
          status: 409,
          detail: "WEB-DOC-1 needs human approval of revision 1. Open decision D-00001-WEB.",
        });
        expect(yield* b.status(ids.issue)).toMatchObject({
          items: [{ status: "proposed", decisionReference: "D-00001-WEB" }],
        });

        yield* b.decide({
          n: 2,
          status: "accepted",
          kind: "document",
          documentId: ids.specDoc,
          revision: 1,
          at: 2,
        });
        yield* b.require(ids.issue);
        expect(yield* b.status(ids.issue)).toMatchObject({
          allMet: true,
          items: [{ status: "approved", decisionReference: "D-00002-WEB" }],
        });

        yield* b.revise(ids.specDoc, 2, "Spec body v2");
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({
          status: 409,
          detail: "WEB-DOC-1 needs human approval of revision 2.",
        });
        expect(yield* b.status(ids.issue)).toMatchObject({
          allMet: false,
          items: [{ revision: 2, status: "missing", decisionReference: null }],
        });
      }),
    ));

  test("the most recent decision decides, whatever its order of insertion", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        yield* b.policy({ types: ["spec"], frontend: false });
        yield* b.decide({
          n: 3,
          status: "rejected",
          kind: "document",
          documentId: ids.specDoc,
          revision: 1,
          at: 1,
        });
        yield* b.decide({
          n: 4,
          status: "accepted",
          kind: "document",
          documentId: ids.specDoc,
          revision: 1,
          at: 2,
        });
        yield* b.require(ids.issue);
        expect(yield* b.status(ids.issue)).toMatchObject({
          items: [{ status: "approved", decisionReference: "D-00004-WEB" }],
        });

        yield* b.decide({
          n: 5,
          status: "rejected",
          kind: "document",
          documentId: ids.specDoc,
          revision: 1,
          at: 3,
        });
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({
          status: 409,
          detail: "WEB-DOC-1 needs human approval of revision 1. Open decision D-00005-WEB.",
        });
        expect(yield* b.status(ids.issue)).toMatchObject({
          items: [{ status: "changesRequested", decisionReference: "D-00005-WEB" }],
        });

        yield* b.decide({
          n: 6,
          status: "proposed",
          kind: "document",
          documentId: ids.specDoc,
          revision: 1,
        });
        expect(yield* b.status(ids.issue)).toMatchObject({
          items: [{ status: "proposed", decisionReference: "D-00006-WEB" }],
        });
      }),
    ));

  test("superseded decisions and archived documents do not count", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        yield* b.policy({ types: ["spec"], frontend: false });
        yield* b.decide({
          n: 7,
          status: "superseded",
          kind: "document",
          documentId: ids.specDoc,
          revision: 1,
          option: approveDocument,
          at: 1,
        });
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({
          status: 409,
          detail: "WEB-DOC-1 needs human approval of revision 1.",
        });
        expect(yield* b.status(ids.issue)).toMatchObject({
          items: [{ documentReference: "WEB-DOC-1", status: "missing" }],
        });
      }),
    ));

  test("custom document types are required only for their own type", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        yield* b.policy({ types: [ids.runbookType], frontend: false });
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({
          status: 409,
          detail: "WEB-DOC-3 needs human approval of revision 1.",
        });
        expect(yield* b.status(ids.issue)).toMatchObject({
          items: [
            { documentReference: "WEB-DOC-3", documentType: ids.runbookType, status: "missing" },
          ],
        });
        yield* b.decide({
          n: 8,
          status: "accepted",
          kind: "document",
          documentId: ids.runbookDoc,
          revision: 1,
          at: 1,
        });
        yield* b.require(ids.issue);
        expect(yield* b.status(ids.issue)).toMatchObject({
          allMet: true,
          items: [{ documentReference: "WEB-DOC-3", status: "approved" }],
        });
      }),
    ));

  test("evidence scopes keep custom types distinct and return current documents in reference order", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        yield* b.policy({ types: ["general"], frontend: false });
        expect((yield* b.status(ids.issue)).items).toEqual([]);

        yield* b.revise(ids.specDoc, 2, "Revised spec");
        yield* b.policy({ types: [ids.runbookType, "spec"], frontend: true });
        const status = yield* b.status(ids.issue);
        expect(status.items.map((item) => [item.documentReference, item.revision])).toEqual([
          ["WEB-DOC-1", 2],
          ["WEB-DOC-2", 1],
          ["WEB-DOC-3", 1],
        ]);
        expect((yield* b.status(ids.plain)).items).toEqual([]);
      }),
    ));

  test("frontend design approval needs a human approval and a ready screenshot", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup("archived");
        yield* b.policy({ types: [], frontend: true });
        yield* b.setContent(ids.designDoc, 1, picture(ids.validImage));
        yield* b.upload({ id: ids.validImage, issueId: ids.issue, kind: "image", state: "ready" });
        yield* b.upload({
          id: ids.pendingImage,
          issueId: ids.issue,
          kind: "image",
          state: "pending",
        });
        yield* b.upload({ id: ids.fileUpload, issueId: ids.issue, kind: "file", state: "ready" });
        yield* b.upload({ id: ids.plainImage, issueId: ids.plain, kind: "image", state: "ready" });

        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({
          status: 409,
          detail: frontendMessage,
        });
        expect(yield* b.status(ids.issue)).toMatchObject({
          allMet: false,
          frontendDesignRequired: true,
          items: [{ documentReference: "WEB-DOC-2", documentType: "design", status: "missing" }],
        });

        yield* b.decide({
          n: 9,
          status: "accepted",
          kind: "design",
          documentId: ids.designDoc,
          revision: 1,
          at: 1,
        });

        yield* b.setContent(ids.designDoc, 1, picture(ids.pendingImage));
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({ detail: frontendMessage });
        yield* b.setContent(ids.designDoc, 1, picture(ids.fileUpload));
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({ detail: frontendMessage });
        yield* b.setContent(ids.designDoc, 1, picture(ids.plainImage));
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({ detail: frontendMessage });
        yield* b.setContent(ids.designDoc, 1, picture(ids.validImage.toUpperCase()));
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({ detail: frontendMessage });
        expect(yield* b.status(ids.issue)).toMatchObject({ allMet: false });

        yield* b.setContent(ids.designDoc, 1, "No screenshot candidates.");
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({ detail: frontendMessage });
        const invalidCandidates = [ids.pendingImage, ids.fileUpload, ids.plainImage, id(999)];
        yield* b.setContent(ids.designDoc, 1, invalidCandidates.map(picture).join("\n"));
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({ detail: frontendMessage });
        yield* b.setContent(
          ids.designDoc,
          1,
          [...invalidCandidates, ids.validImage].map(picture).join("\n"),
        );
        yield* b.require(ids.issue);
        expect(yield* b.status(ids.issue)).toMatchObject({
          allMet: true,
          frontendDesignRequired: true,
          items: [{ documentType: "design", status: "approved", decisionReference: "D-00009-WEB" }],
        });
        yield* b.setContent(ids.designDoc, 1, `![Login](subspace-media:${ids.validImage})`);
        yield* b.require(ids.issue);
        expect(yield* b.status(ids.issue)).toMatchObject({
          allMet: true,
          items: [{ status: "approved", decisionReference: "D-00009-WEB" }],
        });
      }),
    ));

  test("the newest frontend design outcome decides, and an agent's acceptance does not count", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        yield* b.policy({ types: [], frontend: true });
        yield* b.setContent(ids.designDoc, 1, picture(ids.validImage));
        yield* b.upload({ id: ids.validImage, issueId: ids.issue, kind: "image", state: "ready" });

        yield* b.decide({
          n: 10,
          status: "accepted",
          kind: "design",
          documentId: ids.designDoc,
          revision: 1,
          by: ids.captain,
          at: 3,
        });
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({ detail: frontendMessage });

        yield* b.decide({
          n: 11,
          status: "accepted",
          kind: "design",
          documentId: ids.designDoc,
          revision: 1,
          at: 1,
        });
        yield* b.require(ids.issue);

        yield* b.decide({
          n: 12,
          status: "rejected",
          kind: "design",
          documentId: ids.designDoc,
          revision: 1,
          at: 2,
        });
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({ detail: frontendMessage });
        expect(yield* b.status(ids.issue)).toMatchObject({ allMet: false });

        yield* b.decide({
          n: 13,
          status: "accepted",
          kind: "design",
          documentId: ids.designDoc,
          revision: 1,
          at: 4,
        });
        yield* b.require(ids.issue);
      }),
    ));

  test("a design approval of an earlier revision is stale once the design is revised", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        yield* b.policy({ types: [], frontend: true });
        yield* b.setContent(ids.designDoc, 1, picture(ids.validImage));
        yield* b.upload({ id: ids.validImage, issueId: ids.issue, kind: "image", state: "ready" });
        yield* b.decide({
          n: 14,
          status: "accepted",
          kind: "design",
          documentId: ids.designDoc,
          revision: 1,
          at: 1,
        });
        yield* b.require(ids.issue);

        yield* b.revise(ids.designDoc, 2, picture(ids.validImage));
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({ detail: frontendMessage });
      }),
    ));

  test("clears readiness with its activity, and a failed write leaves both unchanged", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        yield* b.policy({ types: [], frontend: false });
        yield* b.ready(ids.issue, true);

        yield* b.clear(ids.issue);
        expect(yield* b.readiness(ids.issue)).toEqual({ ready: false, version: 2 });
        expect(yield* b.readyChanges(ids.issue)).toBe(1);

        yield* b.clear(ids.issue);
        expect(yield* b.readiness(ids.issue)).toEqual({ ready: false, version: 2 });
        expect(yield* b.readyChanges(ids.issue)).toBe(1);

        yield* b.ready(ids.issue, true);
        expect(yield* Effect.flip(b.clear(ids.issue, true))).toBeInstanceOf(Error);
        expect(yield* b.readiness(ids.issue)).toEqual({ ready: true, version: 2 });
        expect(yield* b.readyChanges(ids.issue)).toBe(1);
      }),
    ));

  test("reconciliation clears only the ready issues whose approvals are no longer met", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        yield* b.policy({ types: ["spec"], frontend: false });
        yield* b.decide({
          n: 15,
          status: "accepted",
          kind: "document",
          documentId: ids.specDoc,
          revision: 1,
          at: 1,
        });
        yield* b.ready(ids.issue, true);
        yield* b.ready(ids.plain, true);

        yield* b.reconcile();
        expect(yield* b.readiness(ids.issue)).toEqual({ ready: true, version: 1 });
        expect(yield* b.readiness(ids.plain)).toEqual({ ready: true, version: 1 });

        yield* b.revise(ids.specDoc, 2, "Spec body v2");
        yield* b.reconcile();
        expect(yield* b.readiness(ids.issue)).toEqual({ ready: false, version: 2 });
        expect(yield* b.readyChanges(ids.issue)).toBe(1);
        expect(yield* b.readiness(ids.plain)).toEqual({ ready: true, version: 1 });
      }),
    ));

  test("all named reviewers vote on the current rule, and an any rule discards earlier votes", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        const rule = yield* b.changeRule("all", 1);
        const token = rule.humanApprovalRules.spec!.ruleVersion!;
        yield* b.decide({
          n: 17,
          status: "proposed",
          kind: "document",
          documentId: ids.specDoc,
          revision: 1,
        });
        const approval = { status: "accepted", selectedOptionId: approveDocument } as const;
        expect(
          yield* Effect.flip(
            b.answer(decisionId(17), ids.owner, {
              ...approval,
              version: 1,
              approvalRuleVersion: token,
              answerNotes: "Review comment",
            }),
          ),
        ).toMatchObject({ status: 400, detail: "Send approval feedback with Request changes." });
        const first = yield* b.answer(decisionId(17), ids.owner, { ...approval, version: 1 });
        expect(first.status).toBe("proposed");
        expect(first.approvalProgress?.approvedBy).toEqual([ids.owner]);
        expect(yield* Effect.flip(b.require(ids.issue))).toMatchObject({ status: 409 });

        const next = yield* b.changeRule("any", 2, "spec", [ids.editor]);
        const current = next.humanApprovalRules.spec!.ruleVersion!;
        expect(current).not.toBe(token);
        expect(
          yield* Effect.flip(
            b.answer(first.id, ids.owner, {
              ...approval,
              version: first.version,
              approvalRuleVersion: token,
            }),
          ),
        ).toMatchObject({
          status: 409,
          detail: "The approval rule changed. Read the current decision before voting.",
        });
        const result = yield* b.answer(first.id, ids.editor, {
          ...approval,
          version: first.version,
          approvalRuleVersion: current,
        });
        expect(result.status).toBe("accepted");
        expect(result.approvalProgress?.approvedBy).toEqual([ids.editor]);
        yield* b.require(ids.issue);
      }),
    ));

  test("the decision card's vote counts only under the reviewer rule the card showed", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        const shown = (yield* b.changeRule("all", 1)).humanApprovalRules.spec!.ruleVersion!;
        yield* b.decide({
          n: 19,
          status: "proposed",
          kind: "document",
          documentId: ids.specDoc,
          revision: 1,
        });
        // The rule changes from all reviewers to any one of them and the decision's version stays
        // the same, so a vote the card showed as one of two would otherwise approve on its own.
        const current = (yield* b.changeRule("any", 2)).humanApprovalRules.spec!.ruleVersion!;
        expect(current).not.toBe(shown);
        const vote = {
          decisionId: decisionId(19),
          version: 1,
          status: "accepted",
          selectedOptionId: approveDocument,
        } as const;
        expect(
          yield* Effect.flip(b.cardAnswer(ids.owner, { ...vote, approvalRuleVersion: shown })),
        ).toMatchObject({
          status: 409,
          detail: "The approval rule changed. Read the current decision before voting.",
          currentVersion: 1,
        });
        expect(
          yield* b.cardAnswer(ids.owner, { ...vote, approvalRuleVersion: current }),
        ).toMatchObject({
          view: "decision",
          result: {
            status: "accepted",
            approvalProgress: { mode: "any", ruleVersion: current, approvedBy: [ids.owner] },
            answerProvenance: { channel: "mcpApp" },
          },
        });
      }),
    ));

  test("turning off the frontend rule clears the group when the update omits reviewer maps", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        yield* b.changeRule("any", 1, "design", [ids.owner, ids.editor], true);
        const disabled = yield* b.changeRule("disable", 2);
        expect(disabled.humanApprovalRules).toEqual({});
        expect(disabled.humanApprovalRuleModes).toEqual(["any", "all"]);
      }),
    ));

  for (const voter of [ids.owner, ids.editor]) {
    test(`either selected reviewer can approve an open frontend design as ${voter}`, () =>
      run((b) =>
        Effect.gen(function* () {
          yield* b.setup();
          yield* b.setContent(ids.designDoc, 1, picture(ids.validImage));
          yield* b.upload({
            id: ids.validImage,
            issueId: ids.issue,
            kind: "image",
            state: "ready",
          });
          yield* b.decide({
            n: 17,
            status: "proposed",
            kind: "design",
            documentId: ids.designDoc,
            revision: 1,
          });
          const project = yield* b.changeRule("any", 1, "design", [ids.owner, ids.editor], true);
          const decision = yield* b.read(decisionId(17), voter);
          expect(decision.canAnswer).toBe(true);
          expect(decision.requiredApprovers.map((member) => member.userId)).toEqual([
            ids.owner,
            ids.editor,
          ]);
          expect(decision.requiredApprover).toBeNull();
          expect((yield* b.status(ids.plain)).items).toEqual([]);
          const vote = {
            version: decision.version,
            status: "accepted",
            selectedOptionId: approveDesign,
            approvalRuleVersion: project.humanApprovalRules.design!.ruleVersion!,
          } as const;
          const result = yield* b.answer(decision.id, voter, vote);
          expect(result).toMatchObject({
            status: "accepted",
            approvalProgress: { approvedBy: [voter] },
          });
          expect(yield* b.status(ids.issue)).toMatchObject({
            allMet: true,
            frontendDesignRequired: true,
          });
          expect(
            yield* Effect.flip(
              b.answer(decision.id, voter === ids.owner ? ids.editor : ids.owner, vote),
            ),
          ).toMatchObject({ status: 409 });
        }),
      ));
  }

  test("a named Design reviewer can request changes before a screenshot is ready", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        const project = yield* b.changeRule("all", 1, "design");
        const approvalRuleVersion = project.humanApprovalRules.design!.ruleVersion!;
        expect(yield* b.status(ids.issue)).toMatchObject({
          allMet: false,
          frontendDesignRequired: false,
          items: [{ documentType: "design", status: "missing" }],
        });
        yield* b.decide({
          n: 17,
          status: "proposed",
          kind: "design",
          documentId: ids.designDoc,
          revision: 1,
        });
        const approval = { version: 1, approvalRuleVersion };
        expect(
          yield* Effect.flip(
            b.answer(decisionId(17), ids.editor, {
              ...approval,
              status: "accepted",
              selectedOptionId: approveDesign,
            }),
          ),
        ).toMatchObject({
          status: 409,
          detail: "Embed a ready screenshot in the current frontend Design revision.",
        });
        const result = yield* b.answer(decisionId(17), ids.editor, {
          ...approval,
          status: "rejected",
          selectedOptionId: requestDesignChanges,
          revisionNotes: "Add the missing screenshot.",
        });
        expect(result).toMatchObject({
          status: "rejected",
          selectedOptionId: requestDesignChanges,
          approvalProgress: { approvedBy: [] },
          choices: { designApproval: { revisionNotes: "Add the missing screenshot." } },
        });
        expect((yield* b.status(ids.issue)).items).toMatchObject([
          { status: "changesRequested", decisionReference: result.identifier },
        ]);
        yield* b.revise(ids.designDoc, 2, "Design without a screenshot");
        yield* b.decide({
          n: 18,
          status: "proposed",
          kind: "design",
          documentId: ids.designDoc,
          revision: 2,
        });
        expect((yield* b.status(ids.issue)).items).toMatchObject([
          { revision: 2, status: "missing", decisionReference: "D-00018-WEB" },
        ]);
      }),
    ));

  test("a project with no approval policy reports nothing pending", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.setup();
        yield* b.policy({ types: [], frontend: false });
        yield* b.require(ids.issue);
        expect(yield* b.status(ids.issue)).toEqual({
          items: [],
          allMet: true,
          frontendDesignRequired: false,
        });
      }),
    ));
}

const sqliteMember = (db: SqliteDatabase) =>
  db
    .select()
    .from(sqlite.users)
    .where(eq(sqlite.users.id, ids.editor))
    .pipe(Effect.map(([row]) => row!));

function sqliteBackend(db: SqliteDatabase, published: string[] = []): Backend {
  const publish = (payload: string) =>
    Effect.sync(() => {
      published.push(payload);
    });
  const activity = sqliteIssueActivity(db, publish);
  const project = db
    .select()
    .from(sqlite.projects)
    .where(eq(sqlite.projects.id, ids.project))
    .pipe(Effect.map(([row]) => row!));
  return {
    setup: (frontendLabelState = "active") =>
      Effect.gen(function* () {
        yield* db
          .insert(sqlite.organisations)
          .values({ id: ids.org, provider: "dev", externalId: "human-approvals" });
        yield* db.insert(sqlite.users).values([
          {
            id: ids.owner,
            organisationId: ids.org,
            subject: "owner",
            displayName: "Owner",
            role: "admin",
          },
          { id: ids.editor, organisationId: ids.org, subject: "editor", displayName: "Editor" },
          {
            id: ids.captain,
            organisationId: ids.org,
            subject: "captain",
            ...agentNameValues({ name: "Pioneer" }),
            agentRank: "captain",
            agentFleet: "alpha",
            agentModel: "example-model",
            agentIrcNick: "Pioneer",
            username: "Pioneer",
            registeredById: ids.owner,
          },
        ]);
        yield* db.insert(sqlite.projects).values({
          id: ids.project,
          organisationId: ids.org,
          key: "WEB",
          name: "Web",
          leadId: ids.owner,
          createdByUserId: ids.owner,
          defaultStateId: ids.state,
        });
        yield* db.insert(sqlite.states).values({
          id: ids.state,
          organisationId: ids.org,
          projectId: ids.project,
          ...workflowStateNameValues({ name: "Todo" }),
          type: "unstarted",
          position: 1,
          isDefault: true,
        });
        yield* db.insert(sqlite.issues).values([
          {
            id: ids.issue,
            organisationId: ids.org,
            projectId: ids.project,
            number: 1,
            identifier: "WEB-1",
            ...issueTextValues({ title: "Login", summary: "Frontend login" }),
            stateId: ids.state,
            createdById: ids.owner,
          },
          {
            id: ids.plain,
            organisationId: ids.org,
            projectId: ids.project,
            number: 2,
            identifier: "WEB-2",
            ...issueTextValues({ title: "Backend", summary: "Plain work" }),
            stateId: ids.state,
            createdById: ids.owner,
          },
        ]);
        yield* db.insert(sqlite.issueAliases).values({
          organisationId: ids.org,
          issueId: ids.issue,
          identifier: "WEB-99",
        });
        yield* db.insert(sqlite.labels).values([
          {
            id: ids.frontend,
            organisationId: ids.org,
            name: "Frontend",
            color: "#123456",
            state: frontendLabelState,
          },
          { id: ids.backend, organisationId: ids.org, name: "Backend", color: "#654321" },
        ]);
        yield* db.insert(sqlite.issueLabels).values([
          { organisationId: ids.org, issueId: ids.issue, labelId: ids.frontend },
          { organisationId: ids.org, issueId: ids.plain, labelId: ids.backend },
        ]);
        yield* db.insert(sqlite.projectDocumentTypes).values({
          id: ids.runbookType,
          organisationId: ids.org,
          ...workflowStateNameValues({ name: "Runbook" }),
        });
        for (const document of documents) {
          yield* db.insert(sqlite.issueDocuments).values({
            id: document.id,
            organisationId: ids.org,
            issueId: ids.issue,
            originalProjectId: ids.project,
            reference: document.reference,
            type: document.type,
            documentTypeId: document.documentTypeId ?? null,
            authorId: ids.owner,
            archivedAt: document.archived ? new Date() : null,
          });
          yield* db.insert(sqlite.issueDocumentRevisions).values({
            organisationId: ids.org,
            documentId: document.id,
            number: 1,
            title: document.title,
            content: document.content,
            authorId: ids.owner,
          });
        }
      }),
    policy: (policy) =>
      db
        .update(sqlite.projects)
        .set({
          requiredHumanApprovalTypes: policy.types,
          requireFrontendDesignApproval: policy.frontend,
        })
        .where(eq(sqlite.projects.id, ids.project))
        .pipe(Effect.asVoid),
    revise: (documentId, number, content) =>
      Effect.gen(function* () {
        yield* db.insert(sqlite.issueDocumentRevisions).values({
          organisationId: ids.org,
          documentId,
          number,
          title: documents.find((document) => document.id === documentId)!.title,
          content,
          authorId: ids.owner,
        });
        yield* db
          .update(sqlite.issueDocuments)
          .set({ currentRevision: number })
          .where(
            and(
              eq(sqlite.issueDocuments.organisationId, ids.org),
              eq(sqlite.issueDocuments.id, documentId),
            ),
          );
      }),
    setContent: (documentId, number, content) =>
      db
        .update(sqlite.issueDocumentRevisions)
        .set({ content })
        .where(
          and(
            eq(sqlite.issueDocumentRevisions.organisationId, ids.org),
            eq(sqlite.issueDocumentRevisions.documentId, documentId),
            eq(sqlite.issueDocumentRevisions.number, number),
          ),
        )
        .pipe(Effect.asVoid),
    upload: (row) =>
      db
        .insert(sqlite.uploads)
        .values({
          id: row.id,
          organisationId: ids.org,
          issueId: row.issueId,
          uploadedById: ids.owner,
          kind: row.kind,
          state: row.state,
          fileName: "shot.png",
          contentType: "image/png",
          sizeBytes: 1024,
          sha256: "0".repeat(64),
        })
        .pipe(Effect.asVoid),
    decide: (row) =>
      Effect.gen(function* () {
        const values = decisionRow(row);
        yield* db.insert(sqlite.decisions).values({
          ...values,
          ...decisionTextValues({
            title: `Decision ${values.identifier}`,
            decision: "Approve the revision.",
          }),
          organisationId: ids.org,
          projectId: ids.project,
          recordedById: ids.owner,
          decidedOn: "2026-12-01",
          madeByType: "human",
        });
        yield* db.insert(sqlite.decisionIssues).values({
          organisationId: ids.org,
          decisionId: values.id,
          issueId: ids.issue,
        });
      }),
    changeRule: (
      mode,
      version,
      documentType = "spec",
      approvers = [ids.owner, ids.editor],
      frontendOnly = false,
    ) =>
      Effect.gen(function* () {
        const [owner] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, ids.owner));
        const edit = {
          fields: {
            name: "Web",
            version,
            requiredHumanApprovalTypes: frontendOnly || mode === "disable" ? [] : [documentType],
            requireFrontendDesignApproval: frontendOnly,
            ...(mode === "disable"
              ? {}
              : { humanApprovalRules: { [documentType]: { mode, approvers } } }),
          },
        } as const;
        const actor = { ...owner!, source: "rest" as const };
        return yield* editProjectSqlite(
          sqliteIssueActivity(db, () => Effect.void),
          actor,
          ids.project,
          edit,
        );
      }),
    read: (id, voter) =>
      Effect.gen(function* () {
        const [person] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, voter));
        return yield* getDecision({ ...person!, source: "rest" }, id).pipe(
          Effect.provideService(SelectedDatabase, {
            backend: "sqlite",
            ...sqliteIssueActivity(db, () => Effect.void),
          }),
        );
      }),
    answer: (id, voter, answer) =>
      Effect.gen(function* () {
        const [person] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, voter));
        return yield* changeDecision({ ...person!, source: "rest" }, id, answer, {
          channel: "decisions",
        }).pipe(
          Effect.provideService(SelectedDatabase, {
            backend: "sqlite",
            ...sqliteIssueActivity(db, () => Effect.void),
          }),
        );
      }),
    cardAnswer: (voter, answer) =>
      Effect.gen(function* () {
        const [person] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, voter));
        const shown = yield* answerDecision({ ...person!, source: "rest" }, answer).pipe(
          Effect.provideService(SelectedDatabase, {
            backend: "sqlite",
            ...sqliteIssueActivity(db, () => Effect.void),
          }),
        );
        return shown.structuredContent;
      }),
    ready: (issueId, ready) =>
      db
        .update(sqlite.issues)
        .set({ readyForAgents: ready })
        .where(and(eq(sqlite.issues.organisationId, ids.org), eq(sqlite.issues.id, issueId)))
        .pipe(Effect.asVoid),
    require: (issueId) =>
      Effect.gen(function* () {
        const member = yield* sqliteMember(db);
        const row = yield* project;
        return yield* db.transaction((tx) =>
          requireHumanApprovalsWith(humanApprovalReadsSqlite(tx, member), issueRef(issueId), row),
        );
      }),
    detail: (reference) =>
      Effect.flatMap(sqliteMember(db), (m) => getIssueSqlite(db, m, reference)),
    makeTracker: (issueId) =>
      db.update(sqlite.issues).set({ type: "tracker" }).where(eq(sqlite.issues.id, issueId)),
    status: (issueId) =>
      Effect.gen(function* () {
        const member = yield* sqliteMember(db);
        return yield* readHumanApprovalStatusSqlite(db, member, issueRef(issueId), yield* project);
      }),
    clear: (issueId, fail = false) =>
      Effect.gen(function* () {
        const member = yield* sqliteMember(db);
        if (!fail) return yield* clearHumanApprovalReadinessSqlite(activity, member, issueId);
        return yield* activity.withIssueActivity((tx, append) =>
          Effect.andThen(
            clearHumanApprovalReadinessWith(humanApprovalStoreSqlite(tx, member, append), issueId),
            Effect.fail(new Error("rolled back")),
          ),
        );
      }),
    reconcile: () =>
      Effect.gen(function* () {
        const member = yield* sqliteMember(db);
        return yield* reconcileHumanApprovalReadinessSqlite(activity, member, yield* project);
      }),
    readiness: (issueId) =>
      db
        .select({ ready: sqlite.issues.readyForAgents, version: sqlite.issues.version })
        .from(sqlite.issues)
        .where(eq(sqlite.issues.id, issueId))
        .pipe(Effect.map(([row]) => row!)),
    readyChanges: (issueId) =>
      db
        .select({ kind: sqlite.issueActivity.kind, data: sqlite.issueActivity.data })
        .from(sqlite.issueActivity)
        .where(eq(sqlite.issueActivity.issueId, issueId))
        .pipe(
          Effect.map(
            (rows) =>
              rows.filter(
                (row) =>
                  row.kind === "issue.changed" &&
                  Array.isArray(row.data.fields) &&
                  row.data.fields.includes("readyForAgents"),
              ).length,
          ),
        ),
  };
}

function postgresBackend(db: PgDb): Backend {
  const member = () =>
    db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.id, ids.editor))
      .pipe(Effect.map(([row]) => row!));
  const project = () =>
    db
      .select()
      .from(postgres.projects)
      .where(eq(postgres.projects.id, ids.project))
      .pipe(Effect.map(([row]) => row!));
  return {
    setup: (frontendLabelState = "active") =>
      Effect.gen(function* () {
        yield* db
          .insert(postgres.organisations)
          .values({ id: ids.org, provider: "dev", externalId: "human-approvals" });
        yield* db.insert(postgres.users).values([
          {
            id: ids.owner,
            organisationId: ids.org,
            subject: "owner",
            displayName: "Owner",
            role: "admin",
          },
          { id: ids.editor, organisationId: ids.org, subject: "editor", displayName: "Editor" },
          {
            id: ids.captain,
            organisationId: ids.org,
            subject: "captain",
            ...agentNameValues({ name: "Pioneer" }),
            agentRank: "captain",
            agentFleet: "alpha",
            agentModel: "example-model",
            agentIrcNick: "Pioneer",
            username: "Pioneer",
            registeredById: ids.owner,
          },
        ]);
        yield* db.insert(postgres.projects).values({
          id: ids.project,
          organisationId: ids.org,
          key: "WEB",
          name: "Web",
          leadId: ids.owner,
          createdByUserId: ids.owner,
          defaultStateId: ids.state,
        });
        yield* db.insert(postgres.states).values({
          id: ids.state,
          organisationId: ids.org,
          projectId: ids.project,
          name: "Todo",
          type: "unstarted",
          position: 1,
          isDefault: true,
        });
        yield* db.insert(postgres.issues).values([
          {
            id: ids.issue,
            organisationId: ids.org,
            projectId: ids.project,
            number: 1,
            identifier: "WEB-1",
            title: "Login",
            summary: "Frontend login",
            stateId: ids.state,
            createdById: ids.owner,
          },
          {
            id: ids.plain,
            organisationId: ids.org,
            projectId: ids.project,
            number: 2,
            identifier: "WEB-2",
            title: "Backend",
            summary: "Plain work",
            stateId: ids.state,
            createdById: ids.owner,
          },
        ]);
        yield* db.insert(postgres.issueAliases).values({
          organisationId: ids.org,
          issueId: ids.issue,
          identifier: "WEB-99",
        });
        yield* db.insert(postgres.labels).values([
          {
            id: ids.frontend,
            organisationId: ids.org,
            name: "Frontend",
            color: "#123456",
            state: frontendLabelState,
          },
          { id: ids.backend, organisationId: ids.org, name: "Backend", color: "#654321" },
        ]);
        yield* db.insert(postgres.issueLabels).values([
          { organisationId: ids.org, issueId: ids.issue, labelId: ids.frontend },
          { organisationId: ids.org, issueId: ids.plain, labelId: ids.backend },
        ]);
        yield* db.insert(postgres.projectDocumentTypes).values({
          id: ids.runbookType,
          organisationId: ids.org,
          name: "Runbook",
        });
        for (const document of documents) {
          yield* db.insert(postgres.issueDocuments).values({
            id: document.id,
            organisationId: ids.org,
            issueId: ids.issue,
            originalProjectId: ids.project,
            reference: document.reference,
            type: document.type,
            documentTypeId: document.documentTypeId ?? null,
            authorId: ids.owner,
            archivedAt: document.archived ? new Date() : null,
          });
          yield* db.insert(postgres.issueDocumentRevisions).values({
            organisationId: ids.org,
            documentId: document.id,
            number: 1,
            title: document.title,
            content: document.content,
            authorId: ids.owner,
          });
        }
      }),
    policy: (policy) =>
      db
        .update(postgres.projects)
        .set({
          requiredHumanApprovalTypes: policy.types,
          requireFrontendDesignApproval: policy.frontend,
        })
        .where(eq(postgres.projects.id, ids.project))
        .pipe(Effect.asVoid),
    revise: (documentId, number, content) =>
      Effect.gen(function* () {
        yield* db.insert(postgres.issueDocumentRevisions).values({
          organisationId: ids.org,
          documentId,
          number,
          title: documents.find((document) => document.id === documentId)!.title,
          content,
          authorId: ids.owner,
        });
        yield* db
          .update(postgres.issueDocuments)
          .set({ currentRevision: number })
          .where(
            and(
              eq(postgres.issueDocuments.organisationId, ids.org),
              eq(postgres.issueDocuments.id, documentId),
            ),
          );
      }),
    setContent: (documentId, number, content) =>
      db
        .update(postgres.issueDocumentRevisions)
        .set({ content })
        .where(
          and(
            eq(postgres.issueDocumentRevisions.organisationId, ids.org),
            eq(postgres.issueDocumentRevisions.documentId, documentId),
            eq(postgres.issueDocumentRevisions.number, number),
          ),
        )
        .pipe(Effect.asVoid),
    upload: (row) =>
      db
        .insert(postgres.uploads)
        .values({
          id: row.id,
          organisationId: ids.org,
          issueId: row.issueId,
          uploadedById: ids.owner,
          kind: row.kind,
          state: row.state,
          fileName: "shot.png",
          contentType: "image/png",
          sizeBytes: 1024,
          sha256: "0".repeat(64),
        })
        .pipe(Effect.asVoid),
    decide: (row) =>
      Effect.gen(function* () {
        const values = decisionRow(row);
        yield* db.insert(postgres.decisions).values({
          ...values,
          organisationId: ids.org,
          projectId: ids.project,
          recordedById: ids.owner,
          title: `Decision ${values.identifier}`,
          decidedOn: "2026-12-01",
          decision: "Approve the revision.",
          madeByType: "human",
        });
        yield* db.insert(postgres.decisionIssues).values({
          organisationId: ids.org,
          decisionId: values.id,
          issueId: ids.issue,
        });
      }),
    changeRule: (
      mode,
      version,
      documentType = "spec",
      approvers = [ids.owner, ids.editor],
      frontendOnly = false,
    ) =>
      Effect.gen(function* () {
        const [owner] = yield* db
          .select()
          .from(postgres.users)
          .where(eq(postgres.users.id, ids.owner));
        const edit = {
          fields: {
            name: "Web",
            version,
            requiredHumanApprovalTypes: frontendOnly || mode === "disable" ? [] : [documentType],
            requireFrontendDesignApproval: frontendOnly,
            ...(mode === "disable"
              ? {}
              : { humanApprovalRules: { [documentType]: { mode, approvers } } }),
          },
        } as const;
        const actor = { ...owner!, source: "rest" as const };
        return yield* db.transaction((tx) =>
          editProjectWith(projectWritesPostgres(tx), actor, ids.project, edit),
        );
      }),
    read: (id, voter) =>
      Effect.gen(function* () {
        const [person] = yield* db
          .select()
          .from(postgres.users)
          .where(eq(postgres.users.id, voter));
        return yield* getDecision({ ...person!, source: "rest" }, id).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        );
      }),
    answer: (id, voter, answer) =>
      Effect.gen(function* () {
        const [person] = yield* db
          .select()
          .from(postgres.users)
          .where(eq(postgres.users.id, voter));
        return yield* changeDecision({ ...person!, source: "rest" }, id, answer, {
          channel: "decisions",
        }).pipe(Effect.provideService(SelectedDatabase, { backend: "postgres", db }));
      }),
    cardAnswer: (voter, answer) =>
      Effect.gen(function* () {
        const [person] = yield* db
          .select()
          .from(postgres.users)
          .where(eq(postgres.users.id, voter));
        const shown = yield* answerDecision({ ...person!, source: "rest" }, answer).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        );
        return shown.structuredContent;
      }),
    ready: (issueId, ready) =>
      db
        .update(postgres.issues)
        .set({ readyForAgents: ready })
        .where(and(eq(postgres.issues.organisationId, ids.org), eq(postgres.issues.id, issueId)))
        .pipe(Effect.asVoid),
    require: (issueId) =>
      Effect.gen(function* () {
        const row = yield* member();
        const projectRow = yield* project();
        return yield* db.transaction((tx) =>
          requireHumanApprovals(tx, row, issueRef(issueId), projectRow),
        );
      }),
    detail: (reference) =>
      Effect.flatMap(member(), (m) =>
        getIssue(m, reference).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      ),
    makeTracker: (issueId) =>
      db.update(postgres.issues).set({ type: "tracker" }).where(eq(postgres.issues.id, issueId)),
    status: (issueId) =>
      Effect.gen(function* () {
        const row = yield* member();
        return yield* readHumanApprovalStatus(db, row, issueRef(issueId));
      }),
    clear: (issueId, fail = false) =>
      Effect.gen(function* () {
        const row = yield* member();
        return yield* db.transaction((tx) => {
          const work = clearHumanApprovalReadiness(tx, row, issueId);
          return fail ? Effect.andThen(work, Effect.fail(new Error("rolled back"))) : work;
        });
      }),
    reconcile: () =>
      Effect.gen(function* () {
        const row = yield* member();
        const projectRow = yield* project();
        return yield* db.transaction((tx) => reconcileHumanApprovalReadiness(tx, row, projectRow));
      }),
    readiness: (issueId) =>
      db
        .select({ ready: postgres.issues.readyForAgents, version: postgres.issues.version })
        .from(postgres.issues)
        .where(eq(postgres.issues.id, issueId))
        .pipe(Effect.map(([row]) => row!)),
    readyChanges: (issueId) =>
      db
        .select({ kind: postgres.issueActivity.kind, data: postgres.issueActivity.data })
        .from(postgres.issueActivity)
        .where(eq(postgres.issueActivity.issueId, issueId))
        .pipe(
          Effect.map(
            (rows) =>
              rows.filter(
                (row) =>
                  row.kind === "issue.changed" &&
                  Array.isArray(row.data.fields) &&
                  row.data.fields.includes("readyForAgents"),
              ).length,
          ),
        ),
  };
}

describe("SQLite human approvals", () => {
  cases((use) => withSqlite((db) => use(sqliteBackend(db))));
});

describe.skipIf(!testDatabase)("PostgreSQL human approvals", () => {
  cases(async (use) => {
    const database = await isolatedDatabase("human_approvals_store");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) => use(postgresBackend(db))).pipe(
          Effect.provide(databaseLayer(database.url)),
        ),
      );
    } finally {
      await database.drop();
    }
  });
});

describe("SQLite human approval readiness publication", () => {
  test("publishes a cleared readiness change once, after its transaction commits", async () => {
    const published: string[] = [];
    await withSqlite((db) =>
      Effect.gen(function* () {
        const backend = sqliteBackend(db, published);
        yield* backend.setup();
        yield* backend.ready(ids.issue, true);
        yield* backend.clear(ids.issue);
      }),
    );
    expect(published.map((payload) => JSON.parse(payload))).toMatchObject([
      { issueId: ids.issue, identifier: "WEB-1", action: "issueUpdated", version: 2 },
    ]);
  });

  test("publishes nothing and keeps the flag when the readiness write rolls back", async () => {
    const published: string[] = [];
    await withSqlite((db) =>
      Effect.gen(function* () {
        const backend = sqliteBackend(db, published);
        yield* backend.setup();
        yield* backend.ready(ids.issue, true);
        expect(yield* Effect.flip(backend.clear(ids.issue, true))).toBeInstanceOf(Error);
        expect(yield* backend.readiness(ids.issue)).toEqual({ ready: true, version: 1 });
        expect(yield* backend.readyChanges(ids.issue)).toBe(0);
      }),
    );
    expect(published).toEqual([]);
  });
});
