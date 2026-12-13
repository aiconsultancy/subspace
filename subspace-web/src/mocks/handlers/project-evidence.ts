import { HttpResponse, http } from "msw";

import { staleCursorType } from "@/integrations/project-evidence/api.ts";
import { sha256Hex } from "@/lib/pairing/encoding.ts";
import { milestonesByProject } from "@/mocks/fixtures/milestones.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";
import { readableProject } from "@/mocks/scope.ts";

import { entries, evidenceDto } from "./issues-evidence-store.ts";
import {
  canRead,
  issueById,
  issueStore,
  keyOf,
  stateOf,
} from "./issues-store.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type {
  ProjectEvidence,
  ProjectEvidenceConflict,
  ProjectEvidenceFilters,
  ProjectEvidenceGroup,
  ProjectEvidenceRow,
} from "@/integrations/project-evidence/types.ts";
import type { IssueRecord } from "./issues-store.ts";

function readFilters(
  params: URLSearchParams,
): ProjectEvidenceFilters | Response {
  const groupBy = params.get("groupBy") ?? "tracker";
  const state = params.get("state") ?? "all";
  const addedBy = params.get("addedBy") ?? "anyone";
  const q = (params.get("q") ?? "").trim().toLowerCase();

  if (
    (groupBy !== "tracker" && groupBy !== "milestone" && groupBy !== "none") ||
    (state !== "all" && state !== "completed" && state !== "open") ||
    (addedBy !== "anyone" && addedBy !== "people" && addedBy !== "agents") ||
    q.length > 200
  )
    return problem(400, "The request contains invalid fields.");

  return { groupBy, state, addedBy, q };
}

function parentOf(issue: IssueRecord) {
  const parent = issueById(issue.parentId);

  return parent?.archivedAt === null && canRead(parent) ? parent : undefined;
}

function referenceOf(issue: IssueRecord) {
  return { id: issue.id, identifier: keyOf(issue), title: issue.title };
}

function expectedState(
  type: ProjectEvidenceRow["state"]["type"],
  value: ProjectEvidenceFilters["state"],
) {
  if (value === "completed") return type === "completed";

  return (
    value === "all" || !["completed", "canceled", "duplicate"].includes(type)
  );
}

function countMatches(
  issue: IssueRecord,
  evidence: readonly IssueEvidence[],
  { state, addedBy, q }: ProjectEvidenceFilters,
) {
  if (!expectedState(stateOf(issue).type, state)) return 0;

  const issueMatches =
    keyOf(issue).toLowerCase().includes(q) ||
    issue.title.toLowerCase().includes(q);

  return evidence.filter((entry) => {
    const kind = entry.createdBy.kind;

    return (
      (addedBy === "anyone" ||
        (addedBy === "agents" ? kind === "agent" : kind === "human")) &&
      (issueMatches ||
        entry.title.toLowerCase().includes(q) ||
        (entry.note ?? "").toLowerCase().includes(q))
    );
  }).length;
}

function readProjectEvidence(
  projectKey: string,
  filters: ProjectEvidenceFilters,
) {
  const issues = issueStore().issues.filter(
    (issue) => issue.projectKey === projectKey && issue.archivedAt === null,
  );

  const milestones = milestonesByProject[projectKey] ?? [];

  const evidenceByIssue = Map.groupBy(
    entries.values(),
    ({ issueId }) => issueId,
  );

  const groups = new Map<string, ProjectEvidenceGroup>();
  const groupPositions = new Map<string, number>();
  const items: ProjectEvidenceRow[] = [];
  let completedWithoutEvidence = 0;
  let entryCount = 0;

  for (const issue of issues) {
    const parent = parentOf(issue);
    const milestone = milestones.find(({ id }) => id === issue.milestoneId);

    const trackerGroup =
      filters.groupBy === "tracker" && parent?.type === "tracker"
        ? parent
        : undefined;

    const milestoneGroup =
      filters.groupBy === "milestone" ? milestone : undefined;

    const key =
      trackerGroup?.id ??
      milestoneGroup?.id ??
      (filters.groupBy === "none" ? "all" : "none");

    const state = stateOf(issue);
    const evidence = evidenceByIssue.get(issue.id) ?? [];
    const matching = countMatches(issue, evidence, filters);

    const group = groups.get(key) ?? {
      key,
      tracker: trackerGroup ? referenceOf(trackerGroup) : null,
      milestone: milestoneGroup
        ? { id: milestoneGroup.id, name: milestoneGroup.name }
        : null,
      issuesWithEvidence: 0,
      issuesTotal: 0,
    };

    group.issuesTotal += 1;
    groups.set(key, group);
    groupPositions.set(
      key,
      trackerGroup?.number ?? milestoneGroup?.sortOrder ?? Infinity,
    );

    if (
      state.type === "completed" &&
      issue.type === "issue" &&
      evidence.length === 0 &&
      filters.state !== "open"
    )
      completedWithoutEvidence += 1;

    if (matching === 0) continue;

    const sorted = evidence.toSorted(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );

    const latest = sorted[0];

    if (latest === undefined) continue;

    group.issuesWithEvidence += 1;
    entryCount += matching;
    items.push({
      ...referenceOf(issue),
      type: issue.type,
      state,
      parent: parent ? referenceOf(parent) : null,
      milestone: milestone ? { id: milestone.id, name: milestone.name } : null,
      groupKey: key,
      evidenceCount: matching,
      latestEvidenceAt: latest.createdAt,
      evidence: sorted.slice(0, 6).map((entry) => evidenceDto(issue, entry)),
    });
  }

  function groupOrder(left: string, right: string) {
    if (left === right) return 0;

    const a = groupPositions.get(left) ?? Infinity;
    const b = groupPositions.get(right) ?? Infinity;

    return a === b ? left.localeCompare(right) : a - b;
  }

  return {
    summary: {
      issuesWithEvidence: items.length,
      entries: entryCount,
      completedWithoutEvidence,
    },
    groups: [...groups.values()]
      .filter((group) => group.key === "all" || group.issuesWithEvidence > 0)
      .toSorted((a, b) => groupOrder(a.key, b.key)),
    items: items.toSorted(
      (a, b) =>
        groupOrder(a.groupKey, b.groupKey) ||
        b.latestEvidenceAt.localeCompare(a.latestEvidenceAt) ||
        a.id.localeCompare(b.id),
    ),
  };
}

const cursorPattern = /^(?<offset>[1-9]\d*)\.(?<revision>[0-9a-f]{64})$/u;

async function pageEvidence(
  url: URL,
  project: string,
  filters: ProjectEvidenceFilters,
) {
  const rawCursor = url.searchParams.get("cursor");
  const cursor = rawCursor?.match(cursorPattern)?.groups;
  const offset = cursor?.["offset"];

  if (rawCursor !== null && !Number.isSafeInteger(Number(offset)))
    return problem(400, "The cursor is invalid.");

  if (offset !== undefined) url.searchParams.set("cursor", offset);

  const evidence = readProjectEvidence(project, filters);
  const page = paginate(evidence.items, url);

  if (page instanceof Response) return page;

  let nextCursor: string | null = null;

  if (cursor !== undefined || page.nextCursor !== null) {
    const snapshot = new TextEncoder().encode(
      JSON.stringify([project, filters, evidence]),
    );

    const revision = await sha256Hex(snapshot);

    if (cursor !== undefined && cursor["revision"] !== revision)
      return problem(
        409,
        "Project evidence changed. Start again from page one.",
        {
          type: staleCursorType,
        } satisfies Pick<ProjectEvidenceConflict, "type">,
      );

    if (page.nextCursor !== null) nextCursor = `${page.nextCursor}.${revision}`;
  }

  return HttpResponse.json({
    ...evidence,
    items: [...page.items],
    nextCursor,
  } satisfies ProjectEvidence);
}

export const handlers = [
  http.get(
    "*/api/v1/projects/:reference/evidence",
    mockRoute(async ({ params, request }) => {
      const url = new URL(request.url);
      const filters = readFilters(url.searchParams);

      if (filters instanceof Response) return filters;

      const project = readableProject(String(params["reference"]));

      if (!project) return problem(404, "Project not found.");

      return pageEvidence(url, project.key, filters);
    }),
  ),
];
