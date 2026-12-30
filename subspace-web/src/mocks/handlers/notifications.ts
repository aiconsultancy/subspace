import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { notificationSeeds } from "@/mocks/fixtures/notifications.ts";
import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import {
  readableProject,
  signedInPerson,
  waitsForAccess,
} from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { findReadable } from "./decisions-store.ts";
import { readableSavedDocument } from "./documents-store.ts";
import { issueById, keyOf } from "./issues-store.ts";

import type { NotificationItem } from "@/integrations/notifications/types.ts";

const path = "*/api/v1/notifications";
const reads = new Map<string, Map<string, boolean>>();

onMockReset(() => {
  reads.clear();
});

function view() {
  const user = signedInPerson().id;
  const states = reads.get(user) ?? new Map<string, boolean>();

  reads.set(user, states);

  const items = notificationSeeds
    .filter((item) => {
      if (item.documentId)
        return readableSavedDocument(item.documentId) !== undefined;

      if (item.decisionId) return findReadable(item.decisionId) !== undefined;

      const issue = issueById(item.issueId);

      return (
        issue !== undefined && readableProject(issue.projectKey) !== undefined
      );
    })
    .map((item) => {
      const issue = issueById(item.issueId);
      let recordIdentifier = issue ? keyOf(issue) : null;

      if (item.decisionId)
        recordIdentifier = findReadable(item.decisionId)?.identifier ?? null;

      if (item.documentId) recordIdentifier = null;

      return {
        ...item,
        recordIdentifier,
        isRead: states.get(item.id) ?? item.isRead,
      };
    })
    .toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));

  return { items, states };
}

function from(item: NotificationItem) {
  return item.actorKind === "human" ? "people" : "agents";
}

function matches(
  item: NotificationItem,
  source: unknown,
  types: readonly unknown[],
  important: boolean,
) {
  return (
    (source === null || source === undefined || from(item) === source) &&
    (types.length === 0 || types.includes(item.type)) &&
    (!important ||
      item.actorKind === "human" ||
      item.type === "mentioned" ||
      item.type === "issueAssigned")
  );
}

function filtered(request: Request) {
  const query = new URL(request.url).searchParams;
  const types = query.getAll("types").flatMap((value) => value.split(","));

  return view().items.filter((item) =>
    matches(item, query.get("from"), types, query.get("important") === "true"),
  );
}

function notAdmitted() {
  return problem(403, "Join an initiative to continue.", {
    type: "urn:subspace:problem:initiative-access-required",
  });
}

function mark(read: boolean) {
  return mockRoute<{ id: string }>(({ params }) => {
    const { items, states } = view();
    const item = items.find(({ id }) => id === params.id);

    if (item === undefined) return problem(404, "Notification not found.");

    states.set(item.id, read);

    return HttpResponse.json({ ...item, isRead: read });
  });
}

export const handlers = [
  http.get(
    path,
    mockRoute(({ request }) => {
      if (waitsForAccess()) return notAdmitted();

      const url = new URL(request.url);
      const unread = url.searchParams.get("unreadOnly") === "true";

      return pageResponse(
        filtered(request).filter((item) => !unread || !item.isRead),
        url,
      );
    }),
  ),
  http.get(
    `${path}/unread-counts`,
    mockRoute(({ request }) => {
      if (waitsForAccess()) return notAdmitted();

      const unread = filtered(request).filter((item) => !item.isRead);

      const groups = Map.groupBy(
        unread,
        (item) => `${item.type}:${from(item)}`,
      );

      return HttpResponse.json({
        total: unread.length,
        groups: [...groups.values()].flatMap(([first, ...rest]) =>
          first
            ? [
                {
                  type: first.type,
                  from: from(first),
                  count: rest.length + 1,
                },
              ]
            : [],
        ),
      });
    }),
  ),
  http.post(
    `${path}/read-all`,
    mockRoute(async ({ request }) => {
      if (waitsForAccess()) return notAdmitted();

      const input: unknown = await request.json().catch(() => null);
      const body = isRecord(input) ? input : {};
      const types = Array.isArray(body["types"]) ? body["types"] : [];
      const { items, states } = view();

      const unread = items.filter(
        (item) =>
          !item.isRead &&
          matches(item, body["from"], types, body["important"] === true),
      );

      for (const item of unread) states.set(item.id, true);

      return HttpResponse.json({ count: unread.length });
    }),
  ),
  http.post(`${path}/:id/read`, mark(true)),
  http.post(`${path}/:id/unread`, mark(false)),
];
