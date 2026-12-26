import { Effect, Schema } from "effect";
import { accountFor, apiPath } from "../_subspace/client.ts";
import { pageOf } from "../_subspace/schemas.ts";
import { sections } from "../_subspace/sections.ts";
import { PrepareFeatureWork } from "../prepare-feature-work/contract.ts";
import { CheckProjectHealth } from "../check-project-health/contract.ts";
import { Initiative, PlanInitiative, PlanCycle } from "./contract.ts";

const Projects = pageOf(Schema.Struct({ key: Schema.String }));
type Plan = typeof PlanInitiative.contract.output.Type;
type Candidate = Plan["candidates"][number];

// Only order the selected subgraph. Unselected prerequisites stay visible.
export function phasesFor(nodes: readonly Pick<Candidate, "identifier" | "dependsOn">[]) {
  const pending = new Map(nodes.map((n) => [n.identifier, n.dependsOn]));
  const phases = [];
  while (pending.size) {
    const issues = [...pending]
      .filter(([, deps]) => !deps.some((d) => pending.has(d)))
      .map(([k]) => k)
      .sort();
    if (!issues.length) return PlanCycle.make({ remaining: [...pending.keys()].sort() });
    for (const key of issues) pending.delete(key);
    phases.push({
      phase: phases.length + 1,
      issues,
      milestone: "Verify acceptance criteria for " + issues.join(", "),
    });
  }
  return phases;
}
export const PlanInitiativeLive = PlanInitiative.live(
  Effect.gen(function* () {
    const feature = yield* PrepareFeatureWork;
    const health = yield* CheckProjectHealth;
    return Effect.fn(function* ({ initiative: id, issues }, { secrets }) {
      const { get } = accountFor(secrets.SUBSPACE_TOKEN);
      const route = "/initiatives/" + id;
      const initiative = yield* get(route, Initiative);
      const projects = yield* sections(get).page(route + "/projects", Projects, {
        scope: "all",
        limit: "100",
      });
      const sources = new Set([apiPath(route), ...projects.sources]);
      const gaps = projects.gaps.map((g) => g.path + " " + g.reason);
      const constraints = new Set<string>();
      const candidates: Candidate[] = [];
      const outgoing = new Map<string, string[]>();
      const selected = [...new Set(issues)].sort();
      const invalid =
        initiative.id !== id.toLowerCase() ||
        initiative.archived ||
        initiative.ancestorArchived ||
        ["completed", "canceled"].includes(initiative.status);
      if (invalid) gaps.push("Select a current initiative.");
      const allowed = new Set(invalid ? [] : projects.value?.items.map((p) => p.key));
      for (const project of new Set(selected.map((key) => key.split("-")[0]))) {
        if (!allowed.has(project)) {
          gaps.push(project + " is outside the visible initiative projects.");
          continue;
        }
        const snapshot = yield* Effect.option(health({ project }));
        if (snapshot._tag === "None") {
          gaps.push(project + " health unavailable.");
          continue;
        }
        const h = snapshot.value;
        h.sources.forEach((path) => sources.add(path));
        gaps.push(...h.gaps.map((g) => g.path + " " + g.reason));
        if (!h.active || h.project.key !== project) {
          gaps.push(project + " is inactive or mismatched.");
          continue;
        }
        const owners = new Map<string, number>();
        for (const issue of h.issues)
          if (issue.assignee && issue.state.type === "started") {
            const owner = issue.assignee.displayName;
            owners.set(owner, (owners.get(owner) ?? 0) + 1);
          }
        for (const [owner, count] of owners)
          constraints.add(
            project + ": " + owner + " has " + count + " started issue(s). Confirm capacity.",
          );
        for (const finding of h.findings.slice(0, 10))
          constraints.add(project + ": " + finding.reason);
        for (const key of selected.filter((k) => k.startsWith(project + "-"))) {
          const row = h.issues.find((i) => i.identifier === key);
          if (!row || ["completed", "duplicate", "canceled"].includes(row.state.type)) {
            gaps.push(key + " is not visible active work.");
            continue;
          }
          const result = yield* Effect.option(feature({ issue: key }));
          if (result._tag === "None") {
            gaps.push(key + " brief unavailable.");
            continue;
          }
          const b = result.value;
          if (
            b.issue.identifier !== key ||
            b.issue.projectKey !== project ||
            b.issue.type !== "issue" ||
            b.issue.version !== row.version
          ) {
            gaps.push(key + " changed or is not an issue in scope.");
            continue;
          }
          b.sources.forEach((path) => sources.add(path));
          gaps.push(...b.gaps.map((g) => g.path + " " + g.reason));
          for (const dep of b.dependencies)
            if (dep.kind === "blocks")
              outgoing.set(dep.identifier, [...(outgoing.get(dep.identifier) ?? []), key]);
          const dependsOn = [
            ...new Set(
              b.dependencies.filter((d) => d.kind === "blockedBy").map((d) => d.identifier),
            ),
          ].sort();
          if (row.blocked || b.issue.blocked) constraints.add(key + " is blocked.");
          if (row.estimate == null) constraints.add(key + " needs an estimate.");
          if (!b.acceptanceCriteria.length) constraints.add(key + " needs acceptance criteria.");
          for (const question of b.unansweredQuestions) constraints.add(key + ": " + question);
          candidates.push({
            identifier: key,
            title: b.issue.title,
            version: row.version,
            dependsOn,
            requirements: b.requirements,
            acceptanceCriteria: b.acceptanceCriteria,
            suggestedOwner: row.assignee?.displayName ?? h.project.leadName ?? null,
            openDecisions: b.openDecisions,
            estimate: row.estimate ?? null,
            source: apiPath("/issues/" + key),
          });
        }
      }
      for (const [index, item] of candidates.entries()) {
        const dependsOn = [
          ...new Set([...item.dependsOn, ...(outgoing.get(item.identifier) ?? [])]),
        ].sort();
        candidates[index] = { ...item, dependsOn };
      }
      for (const item of candidates)
        for (const dep of item.dependsOn)
          if (!candidates.some((c) => c.identifier === dep))
            constraints.add(
              "Verify external prerequisite " + dep + " for " + item.identifier + ".",
            );
      const phases = phasesFor(candidates);
      if (phases instanceof PlanCycle) return yield* phases;
      return {
        initiative,
        candidates,
        phases,
        constraints: [...constraints],
        sources: [...sources],
        gaps,
        observedAt: new Date().toISOString(),
      };
    });
  }),
);
