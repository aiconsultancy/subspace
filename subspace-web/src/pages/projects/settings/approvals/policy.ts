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

export type ModelRow = ReviewRequirements["general"][number] & {
  readonly rowId?: string;
};

type Level = NonNullable<ModelRow["reasoning"]>;

const reasoningLevels = {
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
} satisfies { [Key in Level]: Key };

export const levels = Object.values(reasoningLevels);

export const maxModels = 10;
export const maxModelLength = 100;
export const maxApprovers = 20;

export function validModelName(name: string) {
  return name.length <= maxModelLength && /[\p{L}\p{N}]/u.test(name);
}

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

interface PolicyValidation {
  readonly changes: Partial<Selection>;
  readonly value: Selection;
  readonly latest: Selection;
  readonly active: boolean;
  readonly canName: boolean;
  readonly people: readonly ApprovalCandidate[];
  readonly modes: Project["humanApprovalRuleModes"];
}

/** Unchanged assignments survive model edits even if the candidates are no longer available. */
export function validatePolicy({
  changes,
  value,
  latest,
  active,
  canName,
  people,
  modes,
}: PolicyValidation) {
  if (!active && value.required && !latest.required)
    return "Only active document types can be required.";

  if (value.models.length > maxModels)
    return `Choose at most ${maxModels} models.`;

  if (value.models.some((row) => !validModelName(row.model)))
    return "Enter a name for every model.";

  if (!value.required && !value.frontend) {
    if (
      changes.reviewers &&
      changes.required === undefined &&
      changes.frontend === undefined
    )
      return "Approval is no longer required. Enable approval or discard the reviewer changes.";

    const disabling = changes.required === false || changes.frontend === false;

    if (disabling && !canName && latest.reviewers.people.length > 0)
      return "Removing named approvers requires access to the project initiative.";

    return null;
  }

  if (!changes.reviewers) return null;

  if (!canName) return "Approver choices are unavailable.";
  const { mode, people: ids } = value.reviewers;

  if ((mode === "all" || mode === "any") && !modes?.includes(mode))
    return "Choose an available approval method.";

  if (mode !== "open" && ids.length === 0)
    return "Choose at least one approver.";

  if (ids.length > maxApprovers || new Set(ids).size !== ids.length)
    return `Choose up to ${maxApprovers} distinct approvers.`;

  if (ids.some((person) => !people.some((item) => item.userId === person)))
    return "Replace unavailable reviewers before changing this rule.";

  return null;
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
      [id]: changes.models.map(({ model, reasoning }) => ({
        model: model.trim(),
        reasoning,
      })),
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
