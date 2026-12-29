import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { everyone } from "@/mocks/fixtures/people.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import {
  accessMode,
  canManageProject,
  readableProject,
} from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { activeDocumentType } from "./document-types.ts";

import type {
  Project,
  ReviewRequirements,
} from "@/integrations/projects/types.ts";

const models = new Map<string, ReviewRequirements>();

onMockReset(() => {
  models.clear();
});

function requirements(key: string): ReviewRequirements {
  const saved = models.get(key);

  if (saved) return saved;

  if (key === "PLAT")
    return {
      design: [
        { model: "Example reviewer", reasoning: "high" },
        { model: "Example reviewer", reasoning: null },
      ],
      spec: [{ model: "Example planner", reasoning: "medium" }],
      requirements: [],
      general: [{ model: "Example reviewer", reasoning: null }],
    };

  return { design: [], spec: [], requirements: [], general: [] };
}

export function candidates(project: Project) {
  const scoped = accessMode() === "scoped";

  return everyone.filter((person) => {
    if (person.kind !== "human") return false;

    if (project.initiativeId === null) return !scoped || person.isAdmin;
    const role = person.roles[project.initiativeId];

    return role !== undefined && (!scoped || role !== "viewer");
  });
}

function parseModels(raw: unknown) {
  const result: ReviewRequirements = {
    design: [],
    spec: [],
    requirements: [],
    general: [],
  };

  if (!isRecord(raw)) return null;

  for (const kind of ["design", "spec", "requirements", "general"] as const) {
    const list = raw[kind] ?? [];

    if (!Array.isArray(list) || list.length > 10) return null;

    for (const item of list) {
      if (!isRecord(item)) return null;
      const { model, reasoning } = item;

      if (
        typeof model !== "string" ||
        model.length > 100 ||
        model.trim() !== model ||
        !/[\p{L}\p{N}]/u.test(model)
      )
        return null;

      const levels = [
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ] as const;

      const level = levels.find((value) => value === reasoning) ?? null;

      if (level !== (reasoning ?? null)) return null;
      result[kind].push({ model, reasoning: level });
    }
  }

  return result;
}

function assignments(
  project: Project,
  body: Record<string, unknown>,
  enabled: Set<string>,
) {
  const singles: Project["humanApprovalApprovers"] = {};
  const rules: Project["humanApprovalRules"] = {};
  const people = new Set(candidates(project).map((person) => person.id));
  const named = body["humanApprovalApprovers"];
  const groups = body["humanApprovalRules"];
  const one = named ?? project.humanApprovalApprovers;
  const many = groups ?? project.humanApprovalRules;

  if (!isRecord(one) || !isRecord(many) || Object.keys(many).length > 200)
    return problem(400, "Check the approval rules.");

  for (const [key, id] of Object.entries(one)) {
    if (!enabled.has(key) && named === undefined) continue;

    if (
      !enabled.has(key) ||
      typeof id !== "string" ||
      (named !== undefined && !people.has(id))
    )
      return problem(400, "Choose an eligible named approver.");
    singles[key] = id;
  }

  for (const [key, rule] of Object.entries(many)) {
    if (!enabled.has(key) && groups === undefined) continue;

    if (!enabled.has(key) || singles[key] || !isRecord(rule))
      return problem(
        400,
        "Choose one rule for an enabled type and clear its single reviewer.",
      );
    const { mode, approvers } = rule;

    if (
      (mode !== "any" && mode !== "all") ||
      !Array.isArray(approvers) ||
      approvers.length === 0 ||
      approvers.length > 20 ||
      new Set(approvers).size !== approvers.length
    )
      return problem(400, "Choose one to twenty distinct approvers.");
    const ids: string[] = [];

    for (const id of approvers) {
      if (typeof id !== "string" || (groups !== undefined && !people.has(id)))
        return problem(400, "Choose an eligible approver.");
      ids.push(id);
    }

    ids.sort();
    const old = project.humanApprovalRules[key];

    const same =
      old?.mode === mode && old.approvers.join(",") === ids.join(",");

    rules[key] = {
      mode,
      approvers: ids,
      ruleVersion:
        same && old.ruleVersion ? old.ruleVersion : crypto.randomUUID(),
    };
  }

  return { humanApprovalApprovers: singles, humanApprovalRules: rules };
}

export function policyChanges(project: Project, body: Record<string, unknown>) {
  const types =
    body["requiredHumanApprovalTypes"] ?? project.requiredHumanApprovalTypes;

  const frontend =
    body["requireFrontendDesignApproval"] ??
    project.requireFrontendDesignApproval;

  if (
    !Array.isArray(types) ||
    new Set(types).size !== types.length ||
    typeof frontend !== "boolean"
  )
    return problem(400, "Choose distinct document types.");
  const enabled = new Set<string>();

  for (const key of types) {
    if (
      typeof key !== "string" ||
      (!["design", "spec", "requirements", "general"].includes(key) &&
        !project.requiredHumanApprovalTypes.includes(key) &&
        !activeDocumentType(key))
    )
      return problem(400, "Choose active document types in this organisation.");
    enabled.add(key);
  }

  const requiredHumanApprovalTypes = [...enabled];

  if (frontend) enabled.add("design");
  const result = assignments(project, body, enabled);

  if (result instanceof Response) return result;

  let reviews: ReviewRequirements | undefined;

  if ("reviewRequirements" in body) {
    const parsed = parseModels(body["reviewRequirements"]);

    if (!parsed)
      return problem(400, "Check the review models and reasoning levels.");
    reviews = parsed;
  }

  return {
    patch: {
      ...result,
      requiredHumanApprovalTypes,
      requireFrontendDesignApproval: frontend,
    },
    commitReviews: () => {
      if (reviews) models.set(project.key, reviews);
    },
  };
}

type Params = Record<"reference", string>;

export const handlers = [
  http.get<Params>(
    "*/api/v1/projects/:reference/human-approval-candidates",
    mockRoute(({ params }) => {
      const project = readableProject(params.reference);

      if (!project) return problem(404, "Project not found.");

      if (!canManageProject(project))
        return problem(
          403,
          "The human project lead or an organisation admin can list approvers.",
        );

      return HttpResponse.json({
        items: candidates(project).map((person) => ({
          userId: person.id,
          displayName: person.displayName,
        })),
      });
    }),
  ),
  http.get<Params>(
    "*/api/v1/projects/:reference/review-requirements",
    mockRoute(({ params }) => {
      const project = readableProject(params.reference);

      if (!project) return problem(404, "Project not found.");

      return HttpResponse.json({
        project: project.key,
        version: project.version,
        kinds: requirements(project.key),
      });
    }),
  ),
];
