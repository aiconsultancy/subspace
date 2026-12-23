import { Effect } from "effect";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import { isUuid } from "../../validation";
import type { DecisionWriteStore } from "../decision-writes/contract";
import { queueDocumentApprovalWith } from "../decision-writes/creation";
import type { IssueCreateStore } from "../issue-create/contract";
import { createIssueWith } from "../issue-create/policy";
import type { DocumentWriteStore, NewDocumentInput } from "../issue-document-writes/contract";
import { createDocumentWith } from "../issue-document-writes/policy";
import type { ProjectRosterEdits } from "../project-members/contract";
import type { ChatAction, ChatReceipt, ChatResult } from "./contract";

type Stores = {
  issues: (actor: Member) => IssueCreateStore;
  documents: (actor: Member) => DocumentWriteStore;
  decisions: (actor: Member) => DecisionWriteStore;
  roster: ProjectRosterEdits;
};

const unavailable = () =>
  Effect.fail(problem(409, "No unambiguous eligible approver is configured for this draft."));

function approvalType(store: DecisionWriteStore, projectId: string) {
  return Effect.gen(function* () {
    const project = yield* store.project(projectId);
    if (!project || project.archivedAt) return yield* unavailable();
    const { humanApprovalRules: rules, humanApprovalApprovers: legacy } = project;
    const types = Object.keys({ ...legacy, ...rules });
    const kind = types.includes("general") ? "general" : types.length === 1 ? types[0] : undefined;
    if (!kind || !project.requiredHumanApprovalTypes.includes(kind)) return yield* unavailable();
    const rule = rules[kind];
    const selected = rule?.ruleVersion ? rule.approvers : [legacy[kind]];
    let eligible = false;
    for (const id of selected) {
      if (id && (yield* store.approvals.isCandidate(project.initiativeId, id, project.id))) {
        eligible = true;
        if (rule?.mode !== "all") break;
      } else if (rule?.mode === "all") return yield* unavailable();
    }
    if (!eligible) return yield* unavailable();
    if (isUuid(kind)) return { type: "general", documentTypeId: kind } as const;
    if (kind === "general" || kind === "design" || kind === "spec" || kind === "requirements")
      return { type: kind } as const;
    return yield* unavailable();
  });
}

/** Admission, writes and the private receipt share the caller's transaction. */
export function chatActions(stores: Stores) {
  function apply(member: Member, projectId: string, command: ChatAction, officer: Member) {
    return Effect.gen(function* () {
      if (command.action === "status") return { outcome: "status" } as const;
      const reads = stores.decisions(member);
      yield* reads.lockIssues();
      const requestApproval = command.action === "draft-document" && command.input.requestApproval;
      const kind: Pick<NewDocumentInput, "type" | "documentTypeId"> = requestApproval
        ? yield* approvalType(reads, projectId)
        : { type: "general" };
      const { title, summary } = command.input;
      const issueId = yield* createIssueWith(stores.issues(member), member, {
        projectId,
        title,
        summary,
        description: command.action === "issue-request" ? command.input.description : undefined,
      });
      if (command.action === "issue-request")
        return { outcome: "issue-created", reference: issueId } as const;
      const doc = yield* createDocumentWith(stores.documents(member), member, issueId, {
        ...kind,
        title,
        content: command.input.content,
      });
      // Only an agent can propose a document approval. Keep the human as issue and revision author.
      if (requestApproval) {
        yield* queueDocumentApprovalWith(stores.decisions(officer), officer, projectId, {
          id: doc.id,
          issueId,
          type: doc.type,
          reference: doc.reference,
          currentRevision: doc.revision,
        });
      }
      return {
        outcome: requestApproval ? "draft-submitted" : "draft-recorded",
        reference: doc.id,
      } as const;
    });
  }

  function deliver(member: Member, projectId: string, command: ChatAction, receipt: ChatReceipt) {
    return Effect.gen(function* () {
      const reads = stores.decisions(member);
      const project = yield* reads.project(projectId);
      const denied = () => Effect.fail(problem(403, "Project chat result unavailable."));
      if (!project || project.archivedAt) return yield* denied();
      const { outcome, reference } = receipt;
      if (command.action === "status" && outcome === "status") {
        const issues = yield* stores.roster.chatCounts(member.organisationId, projectId);
        const update = yield* stores.roster.chatUpdate(member.organisationId, projectId);
        return { outcome, status: { project: project.name, issues, update } } satisfies ChatResult;
      }
      if (!reference || !isUuid(reference)) return yield* denied();
      if (command.action === "issue-request" && outcome === "issue-created") {
        const issue = yield* reads.issue(reference);
        if (!issue || issue.archivedAt || issue.projectId !== projectId) return yield* denied();
        return { outcome, reference: issue.identifier };
      }
      if (
        command.action !== "draft-document" ||
        outcome !== (command.input.requestApproval ? "draft-submitted" : "draft-recorded")
      )
        return yield* denied();
      const row = yield* stores.documents(member).documents.document(reference);
      if (!row || row.doc.archivedAt) return yield* denied();
      const issue = yield* reads.issue(row.doc.issueId);
      if (!issue || issue.archivedAt || issue.projectId !== projectId) return yield* denied();
      return { outcome, reference: row.doc.reference };
    });
  }

  return { apply, deliver };
}
