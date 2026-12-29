import { describe, expect, it } from "vitest";

import { people } from "@/mocks/fixtures/people.ts";
import { projects } from "@/mocks/fixtures/projects.ts";

import { policyUpdate, selection, validatePolicy } from "./policy.ts";

import type { ReviewRequirements } from "@/integrations/projects/types.ts";

const project = projects.find((item) => item.key === "PLAT");

if (!project) throw new Error("Missing project fixture.");

const reviews: ReviewRequirements = {
  design: [
    { model: "Example", reasoning: "high" },
    { model: "Example", reasoning: null },
  ],
  spec: [{ model: "Planner", reasoning: "medium" }],
  requirements: [],
  general: [{ model: "Reviewer", reasoning: null }],
};

const retired = "00000000-0000-4000-8000-000000000953";
const latest = selection(project, "design", reviews);

const unchanged = {
  latest,
  value: latest,
  changes: {},
  active: true,
  canName: false,
  people: [],
  modes: project.humanApprovalRuleModes,
};

describe("approval policy changes", () => {
  it("reads frontend-only design and group reviewers independently from the general design requirement", () => {
    expect(latest).toStrictEqual({
      required: false,
      frontend: true,
      models: reviews.design,
      reviewers: { mode: "any", people: [people.ada.id, people.rui.id] },
    });
    expect(selection(project, "spec", reviews).reviewers).toStrictEqual({
      mode: "single",
      people: [people.rui.id],
    });
    expect(selection(project, retired, reviews)).toMatchObject({
      required: true,
      models: [],
    });
  });

  it("keeps all other rules and their versions when replacing a single reviewer with a group", () => {
    const change = policyUpdate(project, "spec", reviews, {
      reviewers: { mode: "all", people: [people.rui.id] },
    });

    expect(change).toStrictEqual({
      name: project.name,
      version: project.version,
      humanApprovalApprovers: {},
      humanApprovalRules: {
        ...project.humanApprovalRules,
        spec: { mode: "all", approvers: [people.rui.id] },
      },
    });
    expect(project.humanApprovalApprovers).toStrictEqual({
      spec: people.rui.id,
    });
  });

  it("preserves retired type references and avoids rewriting unaffected maps", () => {
    const change = policyUpdate(project, "general", reviews, {
      required: true,
    });

    expect(change).toStrictEqual({
      name: project.name,
      version: project.version,
      requiredHumanApprovalTypes: ["spec", retired, "general"],
    });
  });

  it("replaces a model list without changing duplicate rows or nullable reasoning in other lists", () => {
    const change = policyUpdate(project, "spec", reviews, {
      models: [{ model: " Updated ", reasoning: "max", rowId: "local-only" }],
    });

    expect(change).toStrictEqual({
      name: project.name,
      version: project.version,
      reviewRequirements: {
        ...reviews,
        spec: [{ model: "Updated", reasoning: "max" }],
      },
    });
  });

  it("allows unrelated edits when existing reviewers are unavailable and protects assigned reviewers", () => {
    expect(
      validatePolicy({ ...unchanged, changes: { models: latest.models } }),
    ).toBeNull();
    expect(
      validatePolicy({
        ...unchanged,
        changes: { frontend: false },
        value: { ...latest, frontend: false },
      }),
    ).toMatch(/initiative/u);
    expect(
      validatePolicy({
        ...unchanged,
        changes: { reviewers: latest.reviewers },
      }),
    ).toMatch(/unavailable/u);
  });

  it("allows model-only edits when approval is already off and an old assignment remains", () => {
    const disabled = { ...latest, frontend: false };
    expect(
      validatePolicy({
        ...unchanged,
        latest: disabled,
        value: disabled,
        changes: { models: disabled.models },
      }),
    ).toBeNull();
  });

  it("rejects unavailable modes, people and inactive additions", () => {
    const changed = {
      ...unchanged,
      changes: { reviewers: latest.reviewers },
      canName: true,
    };

    expect(validatePolicy({ ...changed, modes: ["all"] })).toMatch(/method/u);
    expect(validatePolicy(changed)).toMatch(/unavailable/u);
    expect(
      validatePolicy({
        ...unchanged,
        active: false,
        value: { ...latest, required: true },
        changes: { required: true },
      }),
    ).toMatch(/active/u);
  });
});
