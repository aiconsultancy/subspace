import { Effect, Schema } from "effect";
import { marked } from "marked";
import { approvalTarget } from "../../decision-choices";
import { approveDesign, approveDocument, requestDesignChanges } from "../../decision-constants";
import { approvalType } from "../../document-approval-policy";
import { Version } from "../../initiative-contract";
import { issueImageId } from "../../issue-media";
import { problem } from "../../problems";
import { Line, Uuid } from "../../validation";
import type {
  ApprovalIssue,
  ApprovalProject,
  ApprovalScope,
  BuiltInApprovalType,
  HumanApprovalReads,
  HumanApprovalStore,
} from "./contract";

export const frontendDesignApprovalRequired =
  "Frontend work needs screenshots embedded in a current design document and a linked human approval of that exact revision. Keep design-only work in an unstarted state.";

export const ApprovalItem = Schema.Struct({
  documentId: Uuid,
  documentReference: Line(50),
  documentType: Line(50),
  title: Line(200),
  revision: Version,
  status: Schema.Literals(["missing", "proposed", "approved", "changesRequested"]),
  decisionReference: Schema.NullOr(Line(50)),
});
export type ApprovalItemValue = typeof ApprovalItem.Type;

const builtInTypes: readonly string[] = ["design", "spec", "requirements", "general"];

const isApprovalConflict = (error: unknown) =>
  typeof error === "object" && error !== null && "status" in error && error.status === 409;

function screenshotIds(content: string) {
  const ids = new Set<string>();
  marked.walkTokens(marked.lexer(content), (token) => {
    if (token.type !== "image") return;
    const id = issueImageId(token.href);
    if (id !== null) ids.add(id);
  });
  return [...ids];
}

function approvalScope(project: ApprovalProject, frontend: boolean): ApprovalScope {
  return {
    builtIn: project.requiredHumanApprovalTypes.filter((type): type is BuiltInApprovalType =>
      builtInTypes.includes(type),
    ),
    custom: project.requiredHumanApprovalTypes.filter((type) => !builtInTypes.includes(type)),
    frontend,
  };
}

export function hasFrontendLabelWith(
  store: Pick<HumanApprovalReads, "frontendLabel">,
  labelIds: readonly string[],
) {
  return labelIds.length ? store.frontendLabel([...labelIds]) : Effect.succeed(false);
}

/** Whether labels that are already loaded make an issue frontend work. */
export const isFrontendWork = (labels: readonly { readonly name: string }[]) =>
  labels.some(({ name }) => name.toLowerCase() === "frontend");

export function approvalItemsWith(
  store: HumanApprovalReads,
  issue: ApprovalIssue,
  project: ApprovalProject,
  options: {
    readonly frontend?: boolean;
    /** Known when the caller has read the issue's labels. */
    readonly hasFrontendLabel?: boolean;
    readonly labelIds?: readonly string[];
    readonly lockEvidence?: boolean;
  } = {},
) {
  return Effect.gen(function* () {
    const docs = yield* store.documents(
      issue.id,
      approvalScope(project, options.frontend ?? false),
    );
    if (!docs.length) return [];
    const candidates = yield* store.decisions(issue);
    const designNeedsEvidence =
      project.requiredHumanApprovalTypes.includes("design") &&
      docs.some((doc) => doc.type === "design") &&
      (options.hasFrontendLabel ??
        (yield* hasFrontendLabelWith(
          store,
          options.labelIds ?? (yield* store.issueLabelIds(issue.id)),
        )));
    return yield* Effect.forEach(docs, (doc) =>
      Effect.gen(function* () {
        const hasEvidence =
          !designNeedsEvidence ||
          doc.type !== "design" ||
          (yield* hasReadyDesignScreenshotWith(
            store,
            { issueId: issue.id, documentId: doc.id, documentRevision: doc.revision },
            options.lockEvidence ?? false,
          ));
        const approve = doc.type === "design" ? approveDesign : approveDocument;
        const relevant = candidates.filter((row) => {
          const approval = approvalTarget(row.choices);
          return (
            approval?.approve === approve &&
            approval.target.documentId === doc.id &&
            approval.target.documentRevision === doc.revision
          );
        });
        const outcome = relevant.find(
          (row) => row.option === approve || row.option === requestDesignChanges,
        );
        const decision = relevant.find((row) => row.status === "proposed");
        const approved = outcome?.status === "accepted" && outcome.option === approve;
        return {
          documentId: doc.id,
          documentReference: doc.reference,
          documentType: approvalType(doc),
          title: doc.title,
          revision: doc.revision,
          status:
            !hasEvidence && (decision || outcome?.option !== requestDesignChanges)
              ? "missing"
              : approved
                ? "approved"
                : decision
                  ? "proposed"
                  : outcome
                    ? "changesRequested"
                    : "missing",
          decisionReference: (approved ? outcome : (decision ?? outcome))?.reference ?? null,
        } satisfies ApprovalItemValue;
      }),
    );
  });
}

/** A Design revision uses screenshot evidence when its issue is in frontend scope. */
export function hasDesignApprovalEvidenceWith(
  store: HumanApprovalReads,
  target: { issueId: string; documentId: string; documentRevision: number },
  lockEvidence = false,
) {
  return Effect.gen(function* () {
    const labels = yield* store.issueLabelIds(target.issueId);
    if (!(yield* hasFrontendLabelWith(store, labels))) return true;
    return yield* hasReadyDesignScreenshotWith(store, target, lockEvidence);
  });
}

function hasReadyDesignScreenshotWith(
  store: HumanApprovalReads,
  target: { issueId: string; documentId: string; documentRevision: number },
  lockEvidence: boolean,
) {
  return Effect.gen(function* () {
    const designs = yield* store.designs(target.issueId, lockEvidence);
    const matching = designs.find(
      (design) =>
        design.documentId === target.documentId && design.revision === target.documentRevision,
    );
    const images = matching ? screenshotIds(matching.content) : [];
    return images.length > 0 && (yield* store.readyImage(target.issueId, images, lockEvidence));
  });
}

/** Whether a person approved the current revision of a design that shows a screenshot. */
function hasApprovedFrontendDesignWith(
  store: HumanApprovalReads,
  issue: ApprovalIssue,
  lockEvidence: boolean,
) {
  return Effect.gen(function* () {
    const designs = yield* store.designs(issue.id, lockEvidence);
    const outcomes = yield* store.designOutcomes(issue);
    for (const design of designs) {
      const outcome = outcomes.find(
        ({ choices }) =>
          choices?.designApproval?.issueId === issue.id &&
          choices.designApproval.documentId === design.documentId &&
          choices.designApproval.documentRevision === design.revision,
      );
      if (outcome?.status !== "accepted") continue;
      const ids = screenshotIds(design.content);
      if (!ids.length) continue;
      if (yield* store.readyImage(issue.id, ids, lockEvidence)) return true;
    }
    return false;
  });
}

export function requireFrontendDesignWith(
  store: HumanApprovalReads,
  issue: ApprovalIssue,
  nextLabels: readonly string[],
  lockEvidence = true,
) {
  return Effect.gen(function* () {
    const currentLabels = yield* store.issueLabelIds(issue.id);
    if (!(yield* hasFrontendLabelWith(store, [...nextLabels, ...currentLabels]))) return;
    if (!(yield* hasApprovedFrontendDesignWith(store, issue, lockEvidence)))
      return yield* Effect.fail(problem(409, frontendDesignApprovalRequired));
  });
}

export function requireHumanApprovalsWith(
  store: HumanApprovalReads,
  issue: ApprovalIssue,
  project: ApprovalProject,
  labels?: readonly string[],
) {
  return Effect.gen(function* () {
    if (project.requireFrontendDesignApproval)
      yield* requireFrontendDesignWith(store, issue, labels ?? []);
    if (project.requiredHumanApprovalTypes.length) {
      const items = yield* approvalItemsWith(store, issue, project, {
        labelIds: labels,
        lockEvidence: true,
      });
      const pending = items.find((item) => item.status !== "approved");
      if (pending) {
        const link = pending.decisionReference
          ? ` Open decision ${pending.decisionReference}.`
          : "";
        return yield* Effect.fail(
          problem(
            409,
            `${pending.documentReference} needs human approval of revision ${pending.revision}.${link}`,
          ),
        );
      }
    }
  });
}

/** A caller that has read the issue's labels in the same snapshot passes `knownFrontendLabel`. */
export function readHumanApprovalStatusWith(
  store: HumanApprovalReads,
  issue: ApprovalIssue,
  project: ApprovalProject,
  knownFrontendLabel?: boolean,
) {
  return Effect.gen(function* () {
    const hasFrontendLabel =
      knownFrontendLabel ??
      (project.requireFrontendDesignApproval
        ? yield* hasFrontendLabelWith(store, yield* store.issueLabelIds(issue.id))
        : undefined);
    const frontend = project.requireFrontendDesignApproval && hasFrontendLabel === true;
    const items =
      frontend || project.requiredHumanApprovalTypes.length
        ? yield* approvalItemsWith(store, issue, project, { frontend, hasFrontendLabel })
        : [];
    const frontendMet = !frontend || (yield* hasApprovedFrontendDesignWith(store, issue, false));
    return {
      items,
      frontendDesignRequired: frontend,
      allMet:
        frontendMet &&
        items.every(
          (item) =>
            item.status === "approved" ||
            (item.documentType === "design" &&
              !project.requiredHumanApprovalTypes.includes("design")),
        ),
    };
  });
}

export function clearHumanApprovalReadinessWith(store: HumanApprovalStore, issueId: string) {
  return Effect.gen(function* () {
    if (yield* store.clearReadiness(issueId))
      yield* store.recordActivity(issueId, "issue.changed", { fields: ["readyForAgents"] });
  });
}

export function reconcileHumanApprovalReadinessWith(
  store: HumanApprovalStore,
  project: ApprovalProject & { id: string },
) {
  return Effect.gen(function* () {
    for (const issue of yield* store.readyIssues(project.id))
      yield* requireHumanApprovalsWith(store, issue, project).pipe(
        Effect.catchIf(isApprovalConflict, () => clearHumanApprovalReadinessWith(store, issue.id)),
      );
  });
}
