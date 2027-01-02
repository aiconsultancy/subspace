import type { CodeReview } from "@/integrations/projects/types.ts";

/** The reviews of the AICD skills marketplace that the review command knows by name. */
const readyMade = [
  {
    name: "defect-review",
    label: "Defects",
    about: "Does it do what was asked, and what breaks?",
  },
  {
    name: "thermo-nuclear-review",
    label: "Security and correctness",
    about: "Leaks, lost data and breaking changes.",
  },
  {
    name: "thermo-nuclear-code-quality-review",
    label: "Code quality",
    about: "Should this exist? Is any of it dead or over-engineered?",
  },
  {
    name: "thermo-nuclear-test-review",
    label: "Tests",
    about: "Tests to delete, and faults no test would catch.",
  },
];

const choices = {
  opus: { label: "Claude Opus", models: ["opus"] },
  sol: { label: "GPT Sol", models: ["sol"] },
  both: { label: "Both", models: ["opus", "sol"] },
  other: { label: "OpenCode model", models: [] },
};

export type Choice = keyof typeof choices;

export const choiceLabels = Object.entries(choices).map(([value, item]) => ({
  value,
  label: item.label,
}));

export function isChoice(value: string): value is Choice {
  return Object.hasOwn(choices, value);
}

export interface Row {
  /** Says which row this is, whatever its name. Made by `readyId` for a ready-made review. */
  readonly id: string;
  readonly name: string;
  /** Null for a ready-made review. */
  readonly instructions: string | null;
  readonly choice: Choice;
  /** What the person typed for an OpenCode model. */
  readonly other: string;
}

export const readyId = (name: string) => `ready-${name}`;

export function newRow(id: string, name: string, own: boolean): Row {
  return {
    id,
    name,
    instructions: own ? "" : null,
    choice: "opus",
    other: "",
  };
}

export function toRows(reviews: readonly CodeReview[]): Row[] {
  return reviews.map(({ name, models, instructions }, index) => {
    const saved = models.toSorted().join(" ");

    const choice =
      Object.keys(choices)
        .filter((key) => isChoice(key))
        .find((key) => choices[key].models.join(" ") === saved) ?? "other";

    return {
      id: instructions === null ? readyId(name) : `own-${String(index)}`,
      name,
      instructions,
      choice,
      other: choice === "other" ? models.join(", ") : "",
    };
  });
}

function modelsOf({ choice, other }: Row) {
  return choice === "other"
    ? [...new Set(other.split(",").map((model) => model.trim()))].filter(
        Boolean,
      )
    : choices[choice].models;
}

export function toReviews(rows: readonly Row[]): CodeReview[] {
  return rows.map((row) => ({
    name: row.name.trim(),
    models: modelsOf(row),
    instructions: row.instructions?.trim() ?? null,
  }));
}

/** The ready-made reviews to offer. One this page has no words for shows by its name. */
export function offered(rows: readonly Row[]) {
  const unknown = rows.filter(
    (row) =>
      row.instructions === null &&
      !readyMade.some((item) => item.name === row.name),
  );

  return [
    ...readyMade,
    ...unknown.map(({ name }) => ({ name, label: name, about: "" })),
  ];
}

/** What stops the rows from being saved. */
export function rowsProblem(rows: readonly Row[]) {
  const names = rows.map((row) => row.name.trim());

  if (names.includes("")) return "Give each of your reviews a name.";

  if (new Set(names).size < names.length)
    return "Give each review its own name.";

  if (rows.some((row) => row.instructions?.trim() === ""))
    return "Write what each of your reviews should check.";

  const models = rows.map((row) => modelsOf(row));

  if (models.some((list) => list.length > 5))
    return "Choose at most 5 models for a review.";

  const unclear = models.some(
    (list) =>
      list.length === 0 ||
      list.some((model) => !/^(?:opus|sol|[^\s/:]+\/\S+)$/u.test(model)),
  );

  return unclear ? "Write an OpenCode model as provider/model." : null;
}

/** The reviews in a sentence, for a person who has to choose between two lists. */
export function describe(reviews: readonly CodeReview[]) {
  const names = toRows(reviews).map((row) => {
    const ready =
      row.instructions === null
        ? readyMade.find((item) => item.name === row.name)
        : undefined;

    const who = row.choice === "other" ? row.other : choices[row.choice].label;

    return `${ready?.label ?? row.name} (${who})`;
  });

  return names.join(", ") || "none";
}
