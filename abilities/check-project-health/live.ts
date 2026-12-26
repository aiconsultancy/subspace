import { Effect } from "effect";
import { accountFor, apiPath } from "../_subspace/client.ts";
import { CheckProjectHealth, Cycle, type Finding, Milestone, Project, Work } from "./contract.ts";
import { bounded } from "./pages.ts";

export const CheckProjectHealthLive = CheckProjectHealth.live(
  Effect.succeed(
    Effect.fn(function* ({ project: reference, staleDays = 7, asOf }, { secrets }) {
      const { get } = accountFor(secrets.SUBSPACE_TOKEN);
      const path = "/projects/" + encodeURIComponent(reference);
      const project = yield* get(path, Project);
      const now = new Date().toISOString();
      const clock = new Date(asOf ?? now).toISOString();
      const threshold = Date.parse(clock) - staleDays * 86400000;
      const active =
        !project.archived && !["completed", "canceled", "paused"].includes(project.status);
      const list = bounded(get);
      const scope = { project: project.key, type: "issue", order: "activity" };
      const key = (w: typeof Work.Type) => w.identifier;
      const { open, evidence, cycles, milestones } = yield* Effect.all(
        {
          open: list(
            "/issues",
            Work,
            { ...scope, stateType: ["started", "unstarted", "triage", "backlog"] },
            key,
          ),
          evidence: list(
            "/issues",
            Work,
            { ...scope, stateType: ["completed"], hasEvidence: false },
            key,
          ),
          cycles: list(
            "/issue-cycles",
            Cycle,
            { project: project.key, state: "current" },
            (c) => c.id,
          ),
          milestones: list(path + "/milestones", Milestone, { includeContent: false }, (m) => m.id),
        },
        { concurrency: 3 },
      );
      const rows = [open, evidence, cycles, milestones];
      const gaps = rows.flatMap((r) => r.gaps);
      const findings: (typeof Finding.Type)[] = [];
      for (const issue of open.items) {
        const affected = {
          keys: [issue.identifier],
          lastActivityAt: issue.lastActivityAt,
          source: apiPath("/issues/" + encodeURIComponent(issue.identifier)),
        };
        if (issue.blocked)
          findings.push({
            ...affected,
            kind: "blocked",
            severity: "high",
            reason: "Open dependencies block this issue.",
            followUp: "Check the blocking issues with their owners.",
          });
        if (
          active &&
          issue.state.type === "started" &&
          Date.parse(issue.lastActivityAt) <= threshold
        )
          findings.push({
            ...affected,
            kind: "stalled",
            severity: "warning",
            reason: "No activity for at least " + staleDays + " days.",
            followUp: "Ask the assignee for an update or a revised plan.",
          });
      }
      for (const issue of evidence.items)
        findings.push({
          keys: [issue.identifier],
          lastActivityAt: issue.lastActivityAt,
          source: apiPath("/issues/" + encodeURIComponent(issue.identifier) + "/evidence"),
          kind: "missingEvidence",
          severity: "warning",
          reason: "Completed without live evidence.",
          followUp: "Attach delivery evidence or confirm why none is needed.",
        });
      for (const milestone of milestones.items) {
        if (
          !active ||
          milestone.status === "done" ||
          !milestone.targetDate ||
          milestone.targetDate >= clock.slice(0, 10)
        )
          continue;
        const related = open.items.filter((i) => i.milestoneId === milestone.id);
        findings.push({
          kind: "overdueMilestone",
          severity: "high",
          keys: related.map((i) => i.identifier),
          lastActivityAt:
            related.toSorted(
              (a, b) => Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt),
            )[0]?.lastActivityAt ?? null,
          reason: milestone.name + " was due on " + milestone.targetDate + ".",
          followUp: "Review outstanding scope and agree a new date.",
          source: apiPath(path + "/milestones", { milestoneId: milestone.id }),
        });
      }
      findings.sort((a, b) => a.kind.localeCompare(b.kind));
      return {
        project,
        observedAt: now,
        asOf: clock,
        staleDays,
        active,
        coverage: gaps.length
          ? ("partial" as const)
          : active
            ? ("complete" as const)
            : ("inactive" as const),
        issues: open.items,
        cycles: cycles.items,
        milestones: milestones.items,
        findings,
        sources: [apiPath(path), ...rows.flatMap((row) => row.sources)],
        gaps,
      };
    }),
  ),
);
