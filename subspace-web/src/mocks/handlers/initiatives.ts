/**
 * `GET /initiatives` and `GET /initiatives/{id}/daily-updates`, by the
 * persona's access. A sub-initiative inherits its parent's role.
 */
import { HttpResponse, http } from "msw";

import { dailyUpdates } from "@/mocks/fixtures/initiatives-daily-updates.ts";
import { initiativeTree } from "@/mocks/fixtures/initiatives-tree.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { isRecord } from "@/lib/is-record.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";
import { initiativeAccess } from "@/mocks/scope.ts";

import type { InitiativeAccess } from "@/integrations/identity/types.ts";
import type { Initiative } from "@/integrations/initiatives/types.ts";
import type { FixtureTreeInitiative } from "@/mocks/fixtures/initiatives-tree.ts";

const today = "2026-12-04";

/**
 * The persona's access to an initiative of the tree: its own, else what it
 * inherits from its parent. Undefined when it cannot read it; null when the
 * API has no roles.
 */
function accessTo(
  initiative: FixtureTreeInitiative,
): InitiativeAccess | null | undefined {
  const own = initiativeAccess(initiative.id);

  if (own !== undefined || initiative.parentId === null) return own;

  const parent = initiativeAccess(initiative.parentId);

  if (!parent?.role) return parent;

  return {
    ...parent,
    source: "inherited",
    fromInitiativeId: initiative.parentId,
  };
}

function pathOf(initiative: FixtureTreeInitiative) {
  const parent = initiativeTree.find((item) => item.id === initiative.parentId);

  return parent ? [{ id: parent.id, name: parent.name, archived: false }] : [];
}

function toInitiative(
  initiative: FixtureTreeInitiative,
  access: InitiativeAccess | null,
): Initiative {
  const own = projects.filter(
    (project) => project.initiativeId === initiative.id && !project.archived,
  );

  return {
    id: initiative.id,
    name: initiative.name,
    channels: initiative.channels,
    stakeholders: [],
    access,
    fleetId: null,
    fleet: null,
    parentId: initiative.parentId,
    level: initiative.parentId === null ? 0 : 1,
    path: pathOf(initiative),
    childCount: initiativeTree.filter((item) => item.parentId === initiative.id)
      .length,
    status: initiative.status,
    ownerId: initiative.ownerId,
    ownerName: initiative.ownerName,
    ownerAvailable: initiative.ownerId === people.ada.id,
    targetDate: initiative.targetDate,
    archived: false,
    ancestorArchived: false,
    rollUp: {
      projectCount: own.length,
      completedCount: own.filter((project) => project.status === "completed")
        .length,
      openHealth: {
        offTrack: own.filter((project) => project.health === "offTrack").length,
        atRisk: own.filter((project) => project.health === "atRisk").length,
        onTrack: own.filter((project) => project.health === "onTrack").length,
        noUpdate: own.filter((project) => project.health === null).length,
      },
    },
    version: 1,
    createdAt: "2026-09-01T09:00:00Z",
    updatedAt: "2026-11-30T09:00:00Z",
  };
}

/** The initiatives the persona can read. */
export function readableInitiatives() {
  return initiativeTree.flatMap((initiative) => {
    const access = accessTo(initiative);

    return access === undefined ? [] : [toInitiative(initiative, access)];
  });
}

export const handlers = [
  http.get(
    "*/api/v1/initiatives",
    mockRoute(async ({ request }) => {
      const url = new URL(request.url);
      const items = readableInitiatives();
      const page = paginate(items, url);

      if (page.status !== 200) return page;

      const body: unknown = await page.json();

      if (!isRecord(body)) return page;

      return HttpResponse.json({
        ...body,
        totalCount: items.length,
        maxLevel: Math.max(0, ...items.map((item) => item.level)),
        today,
      });
    }),
  ),

  http.get<{ id: string }>(
    "*/api/v1/initiatives/:id/daily-updates",
    mockRoute(({ params, request }) => {
      if (!readableInitiatives().some((item) => item.id === params.id))
        return problem(404, "Initiative not found.");

      const url = new URL(request.url);
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? 20 : Number(rawLimit);

      if (!Number.isInteger(limit) || limit < 1 || limit > 100)
        return problem(400, "Use a limit from 1 to 100 (default 20).", {
          errors: { limit: ["Out of range."] },
        });

      const before = url.searchParams.get("before");

      const matching = dailyUpdates.filter(
        (update) =>
          update.initiativeId === params.id &&
          (before === null || update.reportDate < before),
      );

      const items = matching.slice(0, limit);
      const last = items.at(-1);

      return HttpResponse.json({
        items,
        nextBefore:
          matching.length > limit && last !== undefined
            ? last.reportDate
            : null,
      });
    }),
  ),
];
