import { Effect, Schema } from "effect";
import { accountFor, apiPath } from "../_subspace/client.ts";
import { pageOf } from "../_subspace/schemas.ts";
import { collect, sections } from "../_subspace/sections.ts";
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

type Health = typeof CheckProjectHealth.contract.output.Type;
type Brief = typeof PrepareFeatureWork.contract.output.Type;
const gapText = (g: { path: string; reason: string; status?: number }) =>
  [g.path, g.reason, g.status].filter(Boolean).join(" ");
function capacity(h: Health) {
  const owners = new Map<string, number>();
  for (const row of h.issues) {
    if (row.state.type !== "started" || !row.assignee) continue;
    const name = row.assignee.displayName;
    owners.set(name, (owners.get(name) ?? 0) + 1);
  }
  return [...owners].map(
    ([owner, count]) =>
      h.project.key + ": " + owner + " has " + count + " started issue(s). Confirm capacity.",
  );
}

function candidate(b: Brief, h: Health, estimate: number | null): Candidate {
  const { issue } = b;
  const dependsOn = b.dependencies.filter((d) => d.kind === "blockedBy").map((d) => d.identifier);
  return {
    identifier: issue.identifier,
    title: issue.title,
    version: issue.version,
    dependsOn: [...new Set(dependsOn)].sort(),
    requirements: b.requirements,
    acceptanceCriteria: b.acceptanceCriteria,
    suggestedOwner: issue.assignee?.displayName ?? h.project.leadName ?? null,
    openDecisions: b.openDecisions,
    estimate,
    source: apiPath("/issues/" + issue.identifier),
  };
}

const membership = Effect.fn(function* (
  get: ReturnType<typeof accountFor>["get"],
  route: string,
  projects: string[],
) {
  const allowed = new Set<string>(),
    sources: string[] = [],
    gaps: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const result = yield* sections(get).section(route + "/projects", Projects, {
      scope: "all",
      limit: "100",
      cursor,
    });
    sources.push(...result.sources);
    gaps.push(...result.gaps.map(gapText));
    if (!result.value) break;
    for (const p of result.value.items) allowed.add(p.key);
    cursor = result.value.nextCursor ?? undefined;
    if (!cursor || projects.every((k) => allowed.has(k))) break;
    if (page === 4) gaps.push(apiPath(route + "/projects", { scope: "all", cursor }) + " more");
  }
  return { allowed, sources, gaps };
});
export const PlanInitiativeLive = PlanInitiative.live(
  Effect.gen(function* () {
    const feature = yield* PrepareFeatureWork;
    const health = yield* CheckProjectHealth;
    return Effect.fn(function* ({ initiative: id, issues }, { secrets }) {
      const { get } = accountFor(secrets.SUBSPACE_TOKEN);
      const route = "/initiatives/" + id;
      const initiative = yield* get(route, Initiative);
      const keys = [...new Set(issues)].sort();
      const projects = [...new Set(keys.map((k) => k.split("-")[0]))];
      const invalid =
        initiative.id !== id.toLowerCase() ||
        initiative.archived ||
        initiative.ancestorArchived ||
        ["completed", "canceled"].includes(initiative.status);
      const { allowed, sources, gaps } = invalid
        ? {
            allowed: new Set<string>(),
            sources: [] as string[],
            gaps: ["Select a current initiative."],
          }
        : yield* membership(get, route, projects);
      sources.push(apiPath(route));
      const constraints = new Set<string>();
      const candidates: Candidate[] = [];
      const snapshots = yield* Effect.forEach(
        projects,
        (project) =>
          allowed.has(project)
            ? collect(apiPath("/projects/" + project), health({ project }))
            : Effect.succeed(null),
        { concurrency: 3 },
      );
      const active = new Map<string, Health>();
      for (const [i, result] of snapshots.entries()) {
        const key = projects[i];
        if (!result) {
          if (!invalid) gaps.push(key + " not verified in the visible initiative projects.");
          continue;
        }
        gaps.push(...result.gaps.map(gapText));
        const h = result.value;
        if (!h) continue;
        sources.push(...h.sources);
        gaps.push(...h.gaps.map(gapText));
        if (!h.active || h.project.key !== key) {
          gaps.push(key + " is inactive or mismatched.");
          continue;
        }
        active.set(key, h);
        capacity(h).forEach((c) => constraints.add(c));
      }
      const briefs = yield* Effect.forEach(
        keys.filter((k) => active.has(k.split("-")[0])),
        Effect.fn(function* (key) {
          const path = "/issues/" + key;
          const brief = yield* collect(apiPath(path), feature({ issue: key }));
          const row = yield* sections(get).section(
            path,
            Schema.Struct({
              identifier: Schema.String,
              version: Schema.Int,
              archivedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
              estimate: Schema.optionalKey(Schema.NullOr(Schema.Number)),
            }),
          );
          return { key, brief, row };
        }),
        { concurrency: 3 },
      );
      for (const { key, brief, row } of briefs) {
        gaps.push(...[...brief.gaps, ...row.gaps].map(gapText));
        const h = active.get(key.split("-")[0]),
          b = brief.value;
        if (!b || !row.value || !h) continue;
        sources.push(...b.sources);
        gaps.push(...b.gaps.map(gapText));
        const item = b.issue;
        if (
          item.identifier !== key ||
          item.projectKey !== h.project.key ||
          item.type !== "issue" ||
          row.value.identifier !== key ||
          row.value.version !== item.version ||
          row.value.archivedAt ||
          ["completed", "duplicate", "canceled"].includes(item.state.type)
        ) {
          gaps.push(key + " changed or is not active work in scope.");
          continue;
        }
        if (item.blocked) constraints.add(key + " is blocked.");
        if (row.value.estimate == null) constraints.add(key + " needs an estimate.");
        if (!b.acceptanceCriteria.length) constraints.add(key + " needs acceptance criteria.");
        for (const question of b.unansweredQuestions) constraints.add(key + ": " + question);
        candidates.push(candidate(b, h, row.value.estimate ?? null));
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
        sources: [...new Set(sources)],
        gaps,
        observedAt: new Date().toISOString(),
      };
    });
  }),
);
