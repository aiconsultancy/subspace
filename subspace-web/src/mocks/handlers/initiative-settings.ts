import { HttpResponse, http } from "msw";

import {
  initiativeStatuses,
  possibleParents,
} from "@/lib/initiative-hierarchy.ts";
import { isRecord } from "@/lib/is-record.ts";
import { everyone } from "@/mocks/fixtures/people.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { accessMode, signedInPerson } from "@/mocks/scope.ts";
import { emitLive } from "@/mocks/state.ts";

import {
  applyMockInitiativeEdit,
  mockInitiativeDetail,
  mockInitiativeMemberIds,
  readableInitiatives,
} from "./admin.ts";

import type { MockInitiativeEdit } from "./admin.ts";
import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";

const endpoint = "*/api/v1/initiatives/:id";

export function checkMockInitiativeWrite(
  id: string,
  version: unknown,
  adminOnly: boolean,
) {
  const detail = mockInitiativeDetail(id);
  const person = signedInPerson();

  const owner =
    !adminOnly &&
    accessMode() === "organisation" &&
    person.id === detail?.ownerId;

  if (!detail) return problem(404, "Initiative not found.");

  if (person.kind !== "human" || (!person.isAdmin && !owner))
    return problem(403, "Initiative settings require administrator access.");

  if (typeof version !== "number" || !Number.isInteger(version) || version < 1)
    return problem(400, "Supply the initiative version.");

  if (detail.version !== version)
    return problem(409, "The initiative version is stale.", {
      currentVersion: detail.version,
    });

  return detail;
}

export function archivedBranch(detail: InitiativeDetail, restoring = false) {
  return detail.ancestorArchived || (detail.archived && !restoring);
}

function editFields(
  body: Readonly<Record<string, unknown>>,
): MockInitiativeEdit | null {
  const edit: MockInitiativeEdit = {};
  const { name, description, targetDate, parentId, status } = body;

  if (name !== undefined) {
    if (
      typeof name !== "string" ||
      name === "" ||
      name.length > 120 ||
      name !== name.trim()
    )
      return null;
    edit.name = name;
  }

  if (description !== undefined) {
    if (
      description !== null &&
      (typeof description !== "string" || description.length > 65_536)
    )
      return null;
    edit.description = description;
  }

  if (targetDate !== undefined) {
    if (
      targetDate !== null &&
      (typeof targetDate !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/u.test(targetDate))
    )
      return null;
    edit.targetDate = targetDate;
  }

  if (parentId !== undefined) {
    if (parentId !== null && typeof parentId !== "string") return null;
    edit.parentId = parentId;
  }

  if (status !== undefined) {
    const valid = initiativeStatuses.find((value) => value === status);

    if (!valid) return null;
    edit.status = valid;
  }

  return Object.keys(edit).length > 0 ? edit : null;
}

function saveArchive(archived: boolean) {
  return mockRoute<{ id: string }>(async ({ params, request }) => {
    const body: unknown = await request.json();

    const current = checkMockInitiativeWrite(
      params.id,
      isRecord(body) ? body["version"] : undefined,
      false,
    );

    if (current instanceof Response) return current;

    if (archivedBranch(current, true))
      return problem(409, "Unarchive the initiative branch before editing.");
    applyMockInitiativeEdit(params.id, { archived });

    return HttpResponse.json(mockInitiativeDetail(params.id));
  });
}

export const handlers = [
  http.get<{ id: string }>(
    endpoint,
    mockRoute(({ params }) => {
      const detail = mockInitiativeDetail(params.id);

      return detail
        ? HttpResponse.json(detail)
        : problem(404, "Initiative not found.");
    }),
  ),
  http.patch<{ id: string }>(
    endpoint,
    mockRoute(async ({ params, request }) => {
      const body: unknown = await request.json();

      if (!isRecord(body)) return problem(400, "Supply initiative fields.");

      const current = checkMockInitiativeWrite(
        params.id,
        body["version"],
        false,
      );

      if (current instanceof Response) return current;

      if (archivedBranch(current))
        return problem(409, "Unarchive the initiative branch before editing.");

      const edit = editFields(body) ?? {};
      const ownerId = body["ownerId"];

      const owner =
        ownerId === undefined
          ? undefined
          : everyone.find(
              (person) =>
                person.id === ownerId &&
                (accessMode() !== "scoped" || person.kind === "human"),
            );

      if (ownerId !== undefined && !owner)
        return problem(400, "The owner must be an active organisation member.");

      if (Object.keys(edit).length === 0 && !owner)
        return problem(400, "Supply a valid initiative field to update.");

      if (
        edit.parentId &&
        edit.parentId !== current.parentId &&
        !possibleParents(current, readableInitiatives()).some(
          ({ id }) => id === edit.parentId,
        )
      )
        return problem(
          400,
          "Select an available parent within the five-level hierarchy.",
        );

      if (owner) edit.ownerId = owner.id;
      applyMockInitiativeEdit(params.id, edit);

      if (owner && owner.id !== current.ownerId)
        emitLive({ event: "accessChanged", data: {} });

      return HttpResponse.json(mockInitiativeDetail(params.id));
    }),
  ),
  http.patch<{ id: string }>(
    `${endpoint}/channel-configuration`,
    mockRoute(async ({ params, request }) => {
      const body: unknown = await request.json();

      if (!isRecord(body)) return problem(400, "Supply channel text.");

      const current = checkMockInitiativeWrite(
        params.id,
        body["version"],
        true,
      );

      if (current instanceof Response) return current;

      if (archivedBranch(current))
        return problem(409, "Unarchive the initiative branch before editing.");
      const channels = body["channels"];

      if (typeof channels !== "string" || channels.length > 8192)
        return problem(400, "Supply valid channel text.");
      const changed = channels !== current.channels;

      if (changed) applyMockInitiativeEdit(params.id, { channels });

      return HttpResponse.json({
        id: params.id,
        version: current.version + Number(changed),
        channels,
        memberUserIds: mockInitiativeMemberIds(params.id),
      });
    }),
  ),
  http.post<{ id: string }>(`${endpoint}/archive`, saveArchive(true)),
  http.post<{ id: string }>(`${endpoint}/unarchive`, saveArchive(false)),
];
