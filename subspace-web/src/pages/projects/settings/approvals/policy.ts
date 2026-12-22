import type {
  ApprovalCandidate,
  Project,
  ProjectUpdate,
  ReviewRequirements,
} from "@/integrations/projects/types.ts";

export const kinds = {
  design: "Design",
  spec: "Specification",
  requirements: "Requirements",
  general: "General",
} satisfies Record<keyof ReviewRequirements, string>;

export function builtIn(id: string): id is keyof ReviewRequirements {
  return Object.hasOwn(kinds, id);
}

export type ModelRow = ReviewRequirements["general"][number];

type Mode = Project["humanApprovalRules"][string]["mode"] | "single" | "open";

export interface Reviewers {
  readonly mode: Mode;
  readonly people: string[];
}

export interface Selection {
  readonly required: boolean;
  readonly frontend: boolean;
  readonly reviewers: Reviewers;
  readonly models: ModelRow[];
}

export function selection(
  project: Project,
  id: string,
  reviews: ReviewRequirements,
): Selection {
  const rule = project.humanApprovalRules[id];
  const person = project.humanApprovalApprovers[id];

  return {
    required: project.requiredHumanApprovalTypes.includes(id),
    frontend: id === "design" && project.requireFrontendDesignApproval,
    reviewers: rule
      ? { mode: rule.mode, people: rule.approvers }
      : { mode: person ? "single" : "open", people: person ? [person] : [] },
    models: builtIn(id) ? reviews[id] : [],
  };
}

/** Only replace changed maps. Entries for other types, including retired ones, must survive. */
export function policyUpdate(
  project: Project,
  id: string,
  reviews: ReviewRequirements,
  changes: Partial<Selection>,
) {
  const body: ProjectUpdate & { version: number } = {
    name: project.name,
    version: project.version,
  };

  if (changes.required !== undefined) {
    const types = new Set(project.requiredHumanApprovalTypes);

    if (changes.required) types.add(id);
    else types.delete(id);
    body.requiredHumanApprovalTypes = [...types];
  }

  if (changes.frontend !== undefined)
    body.requireFrontendDesignApproval = changes.frontend;
  const current = { ...selection(project, id, reviews), ...changes };

  if (changes.reviewers && (current.required || current.frontend)) {
    const { mode, people } = changes.reviewers;
    const singles = new Map(Object.entries(project.humanApprovalApprovers));
    const rules = new Map(Object.entries(project.humanApprovalRules));

    if (singles.has(id) || mode === "single") {
      singles.delete(id);

      if (mode === "single" && people[0]) singles.set(id, people[0]);
      body.humanApprovalApprovers = Object.fromEntries(singles);
    }

    if (rules.has(id) || mode === "any" || mode === "all") {
      rules.delete(id);

      if (mode === "any" || mode === "all")
        rules.set(id, { mode, approvers: people });
      body.humanApprovalRules = Object.fromEntries(rules);
    }
  }

  // The API drops the named reviewer automatically when the type is disabled.
  // Model lists are a single replacement, including unchanged and duplicate rows.
  if (changes.models && builtIn(id)) {
    body.reviewRequirements = {
      ...reviews,
      [id]: changes.models.map((row) => ({ ...row, model: row.model.trim() })),
    };
  }

  return body;
}

export function reviewerName(
  candidates: readonly ApprovalCandidate[],
  id: string,
) {
  return (
    candidates.find((person) => person.userId === id)?.displayName ??
    `Unavailable reviewer (…${id.slice(-6)})`
  );
}

export function describeSelection(
  current: Selection,
  candidates: readonly ApprovalCandidate[],
) {
  const { mode, people } = current.reviewers;
  const labels = [];

  if (current.required) labels.push("Human approval");

  if (current.frontend) labels.push("Frontend design approval");

  if (people.length > 0)
    labels.push(
      `${mode} · ${people.map((id) => reviewerName(candidates, id)).join(", ")}`,
    );

  for (const row of current.models)
    labels.push(`${row.model} (${row.reasoning ?? "any reasoning"})`);

  return labels.join(" · ") || "No requirements";
}
