import { beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { testIssueHierarchy } from "./issue-hierarchy";

const baseUrl = process.env.TEST_API_URL?.replace(/\/$/u, "");
const version = "/api/v1";
const webhookSecret = process.env.TEST_GITHUB_WEBHOOK_SECRET;
const fixtureOrg = process.env.TEST_GITHUB_ORGANISATION;
const runId = crypto.randomUUID().slice(0, 8);
let admin: string;
let ordinary: string;
let other: string;
let adminId: string;
let ordinaryId: string;
let initiativeId: string;
let projectId: string;
let defaultStateId: string;
let key: string;

async function request(path: string, options: RequestInit = {}, token?: string) {
  const headers = new Headers(options.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (typeof options.body === "string") headers.set("Content-Type", "application/json");
  return fetch(`${baseUrl}${version}${path}`, {
    ...options,
    headers,
    signal: options.signal ?? AbortSignal.timeout(5000),
  });
}

async function json<T>(
  status: number,
  path: string,
  token?: string,
  method = "GET",
  data?: unknown,
): Promise<T> {
  const response = await request(
    path,
    { method, body: data === undefined ? undefined : JSON.stringify(data) },
    token,
  );
  expect(response.status).toBe(status);
  return response.json() as Promise<T>;
}

async function signIn(email: string, organisation: string) {
  const result = await json<{ accessToken: string; tokenType: string; expiresIn: number }>(
    200,
    "/auth/dev/token",
    undefined,
    "POST",
    { email, organisation },
  );
  expect(result.tokenType).toBe("Bearer");
  expect(result.expiresIn).toBe(28_800);
  return result.accessToken;
}

type Item = { id: string; name: string; version: number };
type Page<T> = { items: T[]; nextCursor: string | null };
type Attachment = {
  mediaId: string;
  kind: string;
  url: string;
  markdownReference?: string;
  removal?: string;
};
const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

function multipart(path: string, name: string, body: Blob) {
  const form = new FormData();
  form.append("file", body, name);
  return request(path, { method: "POST", body: form }, admin);
}

async function attachment(path: string, name: string, body: Blob) {
  const response = await multipart(path, name, body);
  expect(response.status).toBe(201);
  return response.json() as Promise<Attachment>;
}

async function removalStates(list: string) {
  const { items } = await json<Page<Attachment>>(200, list, admin);
  return Object.fromEntries(items.map(({ mediaId, removal }) => [mediaId, removal]));
}
type Fleet = Item & {
  slug: string;
  fleetApiUrl: string | null;
  irc: { host: string; port: number; tls: boolean; websocketUrl: string | null };
};
type Issue = Item & { identifier: string; title: string; state: { id: string; type: string } };
type Comment = Item & {
  body: string;
  actualAuthor: { userId: string };
  parentCommentId: string | null;
};

describe.skipIf(!baseUrl)("desktop API over HTTP", () => {
  beforeAll(async () => {
    const organisation = `verify-${runId}`;
    admin = await signIn("admin@example.com", organisation);
    ordinary = await signIn("member@example.com", organisation);
    other = await signIn("operator@example.com", `separate-${runId}`);
    const me = await json<{ userId: string; kind: string }>(200, "/me", admin);
    adminId = me.userId;
    ordinaryId = (await json<{ userId: string }>(200, "/me", ordinary)).userId;
    expect(me.kind).toBe("human");
    const mine = await json<Page<Item>>(200, "/me/initiatives", admin);
    initiativeId = mine.items[0]!.id;
    key = "DEMO";
    const project = await json<{ id: string; defaultStateId: string }>(
      201,
      "/projects",
      admin,
      "POST",
      { key, name: "Example project" },
    );
    projectId = project.id;
    defaultStateId = project.defaultStateId;
  });

  test("project documents preserve shared content, type assignments and project versions", async () => {
    const organisation = `documents-${runId}`;
    const admin = await signIn("admin@example.com", organisation);
    const ordinary = await signIn("member@example.com", organisation);
    const types = "/project-document-types";
    const source = await json<Item>(201, "/projects", admin, "POST", {
      key: "DOCS",
      name: "Document source",
    });
    const target = await json<Item>(201, "/projects", admin, "POST", {
      key: "DEST",
      name: "Document destination",
    });
    const sourcePath = "/projects/DOCS/documents";
    const targetPath = `/projects/${target.id}/documents`;
    type Type = Item & { isActive: boolean };
    type Document = {
      id: string;
      title: string;
      content: string;
      revisionNumber: number;
      version: number;
      documentType: Pick<Type, "id" | "name" | "isActive"> | null;
    };
    await json(403, types, ordinary, "POST", { name: "Runbook" });
    const type = await json<Type>(201, types, admin, "POST", { name: "  Runbook  " });
    expect(type).toMatchObject({ name: "Runbook", isActive: true, version: 1 });
    await json(409, types, admin, "POST", { name: "runbook" });
    expect((await json<Page<Type> & { canManage: boolean }>(200, types, ordinary)).canManage).toBe(
      false,
    );

    const payload = {
      title: "Example runbook",
      content: "# Operation\n\nFollow the checklist.",
      version: source.version,
      documentTypeId: type.id,
    };
    await json(403, sourcePath, ordinary, "POST", payload);
    const doc = await json<Document>(201, sourcePath, admin, "POST", payload);
    expect(doc).toMatchObject({
      title: payload.title,
      content: payload.content,
      revisionNumber: 1,
      version: 1,
      documentType: { id: type.id, name: type.name, isActive: true },
    });
    await json(409, sourcePath, admin, "POST", payload);
    await json(404, `${sourcePath}/${doc.id}`, other);
    const listing = await json<Page<Document> & { version: number; canCreate: boolean }>(
      200,
      sourcePath,
      ordinary,
    );
    expect(listing.version).toBe(source.version + 1);
    expect(listing.canCreate).toBe(false);
    expect(listing.items.map(({ id }) => id)).toEqual([doc.id]);

    const candidates = await json<Page<Document & { alreadyReferenced: boolean }>>(
      200,
      `${targetPath}/candidates?limit=1`,
      admin,
    );
    expect(candidates.items).toMatchObject([{ id: doc.id, alreadyReferenced: false }]);
    await json(404, `${targetPath}/${doc.id}`, admin);
    const attach = { version: target.version, documentIds: [doc.id] };
    const attached = await json<{ version: number }>(
      200,
      `${targetPath}/attach`,
      admin,
      "POST",
      attach,
    );
    expect(attached.version).toBe(target.version + 1);
    await json(409, `${targetPath}/attach`, admin, "POST", attach);
    const noop = await json<{ version: number }>(200, `${targetPath}/attach`, admin, "POST", {
      ...attach,
      version: attached.version,
    });
    expect(noop).toEqual(attached);
    expect(await json<Document>(200, `${targetPath}/${doc.id}`, ordinary)).toEqual(doc);
    const history = `${targetPath}/${doc.id}/revisions`;
    const revisions = await json<Page<{ number: number }>>(200, history, ordinary);
    expect(revisions).toMatchObject({
      items: [
        { number: 1, title: doc.title, latestRevisionNumber: 1, createdAt: expect.any(String) },
      ],
      nextCursor: null,
    });
    expect(revisions.items[0]).not.toHaveProperty("content");
    expect(await json<Document>(200, `${history}/1`, ordinary)).toMatchObject({
      ...doc,
      latestRevisionNumber: 1,
      createdAt: expect.any(String),
    });
    await json(400, `${history}/0`, ordinary);
    await json(404, `${history}/2`, ordinary);
    await json(404, history, other);
    await json(404, `${history}/1`, other);

    const retired = await json<Type>(200, `${types}/${type.id}`, admin, "PUT", {
      version: type.version,
      isActive: false,
    });
    await json(409, `${types}/${type.id}`, admin, "PUT", {
      version: type.version,
      name: "Renamed",
    });
    await json(404, `${types}/${type.id}`, other, "PUT", {
      version: retired.version,
      name: "Renamed",
    });
    expect((await json<Page<Type>>(200, types, ordinary)).items.map(({ id }) => id)).not.toContain(
      type.id,
    );
    expect(
      (await json<Page<Type>>(200, `${types}?includeRetired=true`, admin)).items,
    ).toContainEqual(retired);
    const existing = await json<Document>(200, `${sourcePath}/${doc.id}`, ordinary);
    expect(existing.documentType?.isActive).toBe(false);
    await json(404, sourcePath, admin, "POST", { ...payload, version: listing.version });
    const detached = await json<{ version: number }>(200, `${targetPath}/detach`, admin, "POST", {
      version: attached.version,
      documentIds: [doc.id],
    });
    expect(detached.version).toBe(attached.version + 1);
    await json(404, `${targetPath}/${doc.id}`, ordinary);
    expect((await json<Document>(200, `${sourcePath}/${doc.id}`, ordinary)).content).toBe(
      doc.content,
    );
  });

  test("recent project documents are capped and ordered by their revision dates", async () => {
    const organisation = `recent-documents-${runId}`;
    const admin = await signIn("admin@example.com", organisation);
    const ordinary = await signIn("member@example.com", organisation);
    const source = await json<Item>(201, "/projects", admin, "POST", {
      key: "REC",
      name: "Recent document fixtures",
    });
    const target = await json<Item>(201, "/projects", admin, "POST", {
      key: "REF",
      name: "Shared document fixtures",
    });
    const sourcePath = `/projects/${source.id}/documents`;
    const targetPath = `/projects/${target.id}/documents`;
    const add = (path: string, version: number, title: string) =>
      json<{ id: string }>(201, path, admin, "POST", {
        title,
        content: "Example document.",
        version,
      });
    const documents: string[] = [];
    for (let i = 0; i < 12; i++) {
      // This fixture tests distinct revision times. The store tests cover UUID ties separately.
      await Bun.sleep(2);
      const document = await add(sourcePath, source.version + i, `Runbook ${20 - i}`);
      documents.unshift(document.id);
    }
    const unrelated = await add(targetPath, target.version, "Other project document");
    const sharedId = documents[documents.length - 1]!;
    await json(200, `${targetPath}/attach`, admin, "POST", {
      version: target.version + 1,
      documentIds: [sharedId],
    });

    type Recent = { items: { id: string; lastEditedAt: string }[] };
    const recent = await json<Recent>(200, `${sourcePath}/recent`, ordinary);
    expect(recent.items.map(({ id }) => id)).toEqual(documents.slice(0, 10));
    const shared = await json<Recent>(200, `${targetPath}/recent`, ordinary);
    expect(shared.items.map(({ id }) => id)).toEqual([unrelated.id, sharedId]);
    expect(Date.parse(shared.items[0]!.lastEditedAt)).toBeGreaterThan(
      Date.parse(shared.items[1]!.lastEditedAt),
    );
    await json(404, `${sourcePath}/recent`, other);
  });

  test("new projects get one General updates tracker and reserve its issue number", async () => {
    const trackerAdmin = await signIn("tracker-admin@example.com", `default-tracker-${runId}`);
    const input = { key: "GEN", name: "General project" };
    const project = await json<Item & { defaultStateId: string }>(
      201,
      "/projects",
      trackerAdmin,
      "POST",
      input,
    );
    await json(409, "/projects", trackerAdmin, "POST", input);

    type Tracker = Issue & {
      type: string;
      parentId: string | null;
      readyForAgents: boolean;
    };
    const { items } = await json<Page<Tracker>>(
      200,
      "/issues?project=GEN&type=tracker&q=General%20updates",
      trackerAdmin,
    );
    expect(items).toHaveLength(1);
    const tracker = items[0]!;
    expect(tracker).toMatchObject({
      identifier: "GEN-1",
      title: "General updates",
      type: "tracker",
      parentId: null,
      readyForAgents: false,
      state: { id: project.defaultStateId, type: "backlog" },
    });

    const child = await json<Issue & { parentId: string }>(201, "/issues", trackerAdmin, "POST", {
      projectId: project.id,
      parentId: tracker.id,
      title: "One-off update",
      summary: "Record a project update.",
    });
    const activity = await json<Page<{ kind: string; data: { mentionUserIds: string[] } }>>(
      200,
      `/issues/${tracker.id}/activity`,
      trackerAdmin,
    );
    expect(activity.items).toMatchObject([{ kind: "issue.created", data: { mentionUserIds: [] } }]);
    expect(child.identifier).toBe("GEN-2");
    expect(child.parentId).toBe(tracker.id);
  });

  test("idempotent filing survives a lost response, concurrent retries, and a mode change", async () => {
    const pilotOrg = `monitor-${runId}`;
    const pilotAdmin = await signIn("admin@example.com", pilotOrg);
    const pilotOperator = await signIn("operator@example.com", pilotOrg);
    const project = await json<Item>(201, "/projects", pilotAdmin, "POST", {
      key: "MON",
      name: "Monitoring pilot",
    });
    const tracker = await json<Issue>(201, "/issues", pilotAdmin, "POST", {
      projectId: project.id,
      type: "tracker",
      title: "Website production failures",
      summary: "Group production findings for the website.",
    });
    const data = {
      projectId: project.id,
      parentId: tracker.id,
      idempotencyKey: `monitoring:${crypto.randomUUID()}`,
      title: "Example HTTP-5xx",
      summary: "Investigate five failed requests.",
    };
    // Commit the write, then discard its response body as if the client lost the receipt.
    const lost = await request(
      "/issues/idempotent",
      { method: "POST", body: JSON.stringify(data) },
      pilotAdmin,
    );
    expect(lost.status).toBe(201);
    await lost.body?.cancel();

    type Finding = Issue & { parentId: string; readyForAgents: boolean };
    const retries = await Promise.all(
      Array.from({ length: 6 }, () =>
        json<Finding>(201, "/issues/idempotent", pilotAdmin, "POST", {
          ...data,
          readyForAgents: true,
        }),
      ),
    );
    expect(new Set(retries.map(({ id }) => id)).size).toBe(1);
    expect(retries[0]).toMatchObject({ parentId: tracker.id, readyForAgents: false, version: 1 });
    const children = await json<Page<Finding>>(
      200,
      `/issues?parent=${tracker.identifier}`,
      pilotAdmin,
    );
    expect(children.items).toHaveLength(1);
    expect(children.items[0]?.id).toBe(retries[0]?.id);

    const next = { ...data, idempotencyKey: "monitoring:next", readyForAgents: true };
    const parallelFirstWrites = await Promise.all(
      Array.from({ length: 6 }, () =>
        json<Finding>(201, "/issues/idempotent", pilotAdmin, "POST", next),
      ),
    );
    expect(new Set(parallelFirstWrites.map(({ id }) => id)).size).toBe(1);
    expect(parallelFirstWrites[0]).toMatchObject({ readyForAgents: true });
    const independent = await json<Finding>(201, "/issues/idempotent", pilotOperator, "POST", data);
    expect(independent.id).not.toBe(retries[0]?.id);
  });

  test("health, authentication and membership", async () => {
    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });
    const refusal = await request("/me");
    expect(refusal.status).toBe(401);
    expect(refusal.headers.get("content-type")).toContain("application/problem+json");
    expect((await request("/me", {}, "invalid")).status).toBe(401);
    const crossSite = await request("/auth/dev/token", {
      method: "POST",
      body: "{}",
      headers: { Origin: "https://example.com" },
    });
    expect(crossSite.status).toBe(403);
    const local = await request("/auth/dev/token", {
      method: "POST",
      body: JSON.stringify({ organisation: `host-fixture-${runId}` }),
      headers: { Host: "example.com" },
    });
    expect(local.status).toBe(200);
    await local.body?.cancel();
    expect((await json<Page<Item>>(200, "/me/initiatives", ordinary)).items).toEqual([]);
    const current = await request("/me", {}, admin);
    expect(current.headers.get("cache-control")).toBe("private, no-store");
  });

  test("fleet registration, amendment, assignment and organisation isolation", async () => {
    const data = {
      slug: "example",
      name: "Example Fleet",
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
    };
    expect(
      (await request("/fleets", { method: "POST", body: JSON.stringify(data) }, ordinary)).status,
    ).toBe(403);
    const fleet = await json<Fleet>(201, "/fleets", admin, "POST", data);
    expect(fleet.irc).toEqual({
      host: "irc.example.com",
      port: 6697,
      tls: true,
      websocketUrl: null,
    });
    expect(
      (await json<Page<Fleet>>(200, "/fleets", ordinary)).items.some(({ id }) => id === fleet.id),
    ).toBe(true);
    expect((await json<Fleet>(200, "/fleets/example", admin)).id).toBe(fleet.id);
    expect(fleet.fleetApiUrl).toBeNull();
    expect(
      (await json<Fleet>(200, `/fleets/${fleet.id}`, admin, "PATCH", { vmHost: "vm.example.com" }))
        .id,
    ).toBe(fleet.id);
    for (const fleetApiUrl of [
      "http://fleet.example.com:7400",
      "https://operator@fleet.example.com",
      "https://fleet.example.com/?token=x",
    ])
      await json(400, `/fleets/${fleet.id}`, admin, "PATCH", { fleetApiUrl });
    await json(403, `/fleets/${fleet.id}`, ordinary, "PATCH", {
      fleetApiUrl: "https://elsewhere.example.com",
    });
    const pointed = await json<Fleet>(200, `/fleets/${fleet.id}`, admin, "PATCH", {
      fleetApiUrl: "HTTPS://Fleet.Example.com/",
    });
    expect(pointed.fleetApiUrl).toBe("https://fleet.example.com");
    const unchanged = await json<Fleet>(200, `/fleets/${fleet.id}`, admin, "PATCH", {
      fleetApiUrl: "https://fleet.example.com",
    });
    expect(unchanged.version).toBe(pointed.version);
    expect(
      (await json<Fleet>(200, `/fleets/${fleet.id}`, admin, "PATCH", { name: "Example Fleet" }))
        .fleetApiUrl,
    ).toBe("https://fleet.example.com");
    await json(409, "/fleets", admin, "POST", data);
    await json(404, `/fleets/${fleet.id}`, other);
    await json(404, `/initiatives/${initiativeId}/fleet`, other, "PUT", { fleetId: fleet.id });
    const foreign = await json<Page<Fleet>>(200, "/fleets", other);
    await json(404, `/initiatives/${initiativeId}/fleet`, admin, "PUT", {
      fleetId: foreign.items[0]!.id,
    });
    const result = await json<{ fleetId: string }>(
      200,
      `/initiatives/${initiativeId}/fleet`,
      admin,
      "PUT",
      { fleetId: fleet.id },
    );
    expect(result.fleetId).toBe(fleet.id);
    const mine = await json<Page<{ fleet: Fleet }>>(200, "/me/initiatives", admin);
    expect(mine.items[0]?.fleet.id).toBe(fleet.id);
    expect(mine.items[0]?.fleet.fleetApiUrl).toBe("https://fleet.example.com");
    const cleared = await json<Fleet>(200, `/fleets/${fleet.id}`, admin, "PATCH", {
      fleetApiUrl: null,
    });
    expect(cleared.fleetApiUrl).toBeNull();
    expect(
      (
        await json<Fleet>(201, "/fleets", admin, "POST", {
          ...data,
          slug: "example-loopback",
          fleetApiUrl: "http://127.0.0.1:7400/",
        })
      ).fleetApiUrl,
    ).toBe("http://127.0.0.1:7400");
    const unassigned = await json<{ fleetId: null }>(
      200,
      `/initiatives/${initiativeId}/fleet`,
      admin,
      "PUT",
      { fleetId: null },
    );
    expect(unassigned.fleetId).toBeNull();
  });

  test("initiative channel membership, optimistic conflicts and archived branches", async () => {
    const parent = await json<Item>(201, "/initiatives", admin, "POST", {
      name: "Parent initiative",
      ownerId: adminId,
    });
    const child = await json<Item>(201, "/initiatives", admin, "POST", {
      name: "Child initiative",
      ownerId: adminId,
      parentId: parent.id,
    });
    await json(403, `/initiatives/${child.id}/channel-configuration`, ordinary, "PATCH", {
      version: child.version,
      channels: "#example",
    });
    const saved = await json<{ channels: string; version: number; memberUserIds: string[] }>(
      200,
      `/initiatives/${child.id}/channel-configuration`,
      admin,
      "PATCH",
      { version: child.version, channels: "#example, #review", addMemberUserIds: [ordinaryId] },
    );
    expect(saved.channels).toBe("#example, #review");
    expect(saved.memberUserIds).toEqual([ordinaryId]);
    const conflict = await json<{ currentVersion: number }>(
      409,
      `/initiatives/${child.id}/channel-configuration`,
      admin,
      "PATCH",
      { version: child.version, channels: "#example" },
    );
    expect(conflict.currentVersion).toBe(saved.version);
    const selector = await json<Page<Item>>(200, "/me/initiatives", ordinary);
    expect(selector.items[0]?.id).toBe(child.id);
    await json(200, `/initiatives/${parent.id}/archive`, admin, "POST", {
      version: parent.version,
    });
    expect((await json<Page<Item>>(200, "/me/initiatives", ordinary)).items).toEqual([]);
    const archivedBranch = await json<Page<Item>>(
      200,
      `/initiatives?rootId=${parent.id}&includeArchived=true`,
      admin,
    );
    expect(archivedBranch.items.map(({ id }) => id)).toEqual([child.id]);
  });

  test("project, member, labels, milestone and cycle catalogues", async () => {
    const projects = await json<Page<Item>>(200, "/projects?includeArchived=true&limit=200", admin);
    expect(projects.items.map(({ id }) => id)).toEqual([projectId]);
    const project = await json<{
      id: string;
      initiativeId: string | null;
      version: number;
      estimateScale: string;
    }>(200, `/projects/${key}`, admin);
    expect(project.estimateScale).toBe("notUsed");
    await json(200, `/projects/${key}/initiative`, admin, "PUT", {
      version: project.version,
      initiativeId,
    });
    const initiativeProjects = await json<Page<Item>>(
      200,
      `/initiatives/${initiativeId}/projects?scope=direct`,
      admin,
    );
    expect(initiativeProjects.items.map(({ id }) => id)).toEqual([projectId]);
    const states = await json<Page<{ id: string; type: string }>>(
      200,
      `/projects/${key}/workflow-states`,
      admin,
    );
    expect(states.items.map(({ type }) => type)).toEqual([
      "triage",
      "backlog",
      "unstarted",
      "started",
      "completed",
      "canceled",
      "duplicate",
    ]);
    expect(states.items.some(({ id }) => id === defaultStateId)).toBeTrue();
    const users = await json<Page<Item>>(200, "/users", admin);
    expect(users.items.map(({ id }) => id).sort()).toEqual([adminId, ordinaryId].sort());
    const label = await json<Item>(201, "/labels", admin, "POST", {
      name: "Example label",
      color: "#374151",
    });
    expect((await json<Page<Item>>(200, "/labels?includeArchived=false", admin)).items[0]?.id).toBe(
      label.id,
    );
    const milestone = await json<Item>(201, `/projects/${key}/milestones`, admin, "POST", {
      name: "First milestone",
    });
    expect(
      (
        await json<Page<Item>>(
          200,
          `/projects/${key}/milestones?milestoneId=${milestone.id}&includeContent=false`,
          admin,
        )
      ).items[0]?.id,
    ).toBe(milestone.id);
    expect(
      await json<Page<Item> & { total: number }>(200, `/issue-cycles?project=${key}`, admin),
    ).toEqual({
      items: [],
      total: 0,
      nextCursor: null,
    });
  });

  function createIssue(title: string) {
    return json<Issue>(201, "/issues", admin, "POST", {
      projectId,
      title,
      summary: "Integration test issue",
    });
  }

  test("grouped list, continuation, issue detail and versioned sparse writes", async () => {
    const first = await createIssue("Grouped issue A");
    await createIssue("Grouped issue B");
    const qs = `project=${key}&q=Grouped&order=priority`;
    const listing = await json<{
      groups: { stateId: string; count: number; nextCursor: string; items: Issue[] }[];
    }>(200, `/issues/groups?groupBy=state&limitPerGroup=1&${qs}`, admin);
    const backlog = listing.groups.find(({ stateId }) => stateId === defaultStateId)!;
    expect(backlog.count).toBe(2);
    expect(backlog.items).toHaveLength(1);
    const next = await json<Page<Issue>>(
      200,
      `/issues?${qs}&stateId=${defaultStateId}&cursor=${backlog.nextCursor}`,
      admin,
    );
    expect(next.items).toHaveLength(1);
    expect(next.items[0]?.id).not.toBe(backlog.items[0]?.id);
    await json(400, `/issues?project=${key}&q=other&cursor=${backlog.nextCursor}`, admin);

    const read = await json<Issue>(200, `/issues/${first.identifier}`, ordinary);
    expect(read.state.type).toBe("backlog");
    const updated = await json<Issue>(200, `/issues/${first.id}`, admin, "PATCH", {
      version: first.version,
      title: "Edited title",
    });
    expect(updated.title).toBe("Edited title");
    expect(updated.version).toBe(first.version + 1);
    const stale = await json<{ currentVersion: number }>(
      409,
      `/issues/${first.id}`,
      admin,
      "PATCH",
      { version: first.version, title: "Unapplied edit" },
    );
    expect(stale.currentVersion).toBe(updated.version);
    await json(404, `/issues/${first.id}`, other);
  });

  test("issue SQL continuations preserve cursor order across all four sort modes", async () => {
    type Row = Issue & {
      projectRank: number;
      priority: number;
      createdAt: string;
      lastActivityAt: string;
    };
    const search = "Cursor fixture %_";
    const fixtures: Row[] = [];
    for (const priority of [2, 1, 0, 1]) {
      fixtures.push(
        await json<Row>(201, "/issues", admin, "POST", {
          projectId,
          title: `${search} ${fixtures.length}`,
          summary: "Pagination fixture",
          priority,
        }),
      );
    }
    await json(400, `/issues/${fixtures[0]!.id}`, admin, "PATCH", {
      version: fixtures[0]!.version,
      projectPosition: { at: "first", before: fixtures[1]!.id },
    });
    await createIssue("Cursor fixture should not match the literal punctuation");
    await json(201, `/issues/${fixtures[0]!.id}/comments`, admin, "POST", {
      body: "Refresh activity order",
    });
    fixtures[0] = await json<Row>(200, `/issues/${fixtures[0]!.id}`, admin);

    const created = (a: Row, b: Row) =>
      Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id);
    const millisecondsKey = (time: string) =>
      String(Number.MAX_SAFE_INTEGER - Date.parse(time)).padStart(16, "0");
    const orders = {
      created,
      priority: (a: Row, b: Row) =>
        (a.priority || 5) - (b.priority || 5) ||
        Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
        a.id.localeCompare(b.id),
      activity: (a: Row, b: Row) =>
        Date.parse(b.lastActivityAt) - Date.parse(a.lastActivityAt) || created(a, b),
      manual: (a: Row, b: Row) => a.projectRank - b.projectRank,
    };
    for (const order of Object.keys(orders) as (keyof typeof orders)[]) {
      const query = `/issues?project=${key}&q=${encodeURIComponent(search)}&order=${order}&limit=1`;
      const expected = fixtures.toSorted(orders[order]);
      let cursor: string | null = null;
      for (const [index, row] of expected.entries()) {
        const page: Page<Row> = await json(200, query + (cursor ? `&cursor=${cursor}` : ""), admin);
        expect(page.items.map(({ id }) => id)).toEqual([row.id]);
        cursor = page.nextCursor;
        if (index === expected.length - 1) {
          expect(cursor).toBeNull();
          continue;
        }
        const tie = `${millisecondsKey(row.createdAt)}:${row.id}`;
        const expectedAnchor =
          order === "activity"
            ? `${millisecondsKey(row.lastActivityAt)}:${tie}`
            : order === "priority"
              ? `${row.priority || 5}:4000000:${Date.parse(row.createdAt)}:${row.id}`
              : order === "manual"
                ? `${row.projectRank}:${row.id}`
                : tie;
        const [, anchor] = JSON.parse(Buffer.from(cursor!, "base64url").toString("utf8"));
        expect(anchor).toBe(expectedAnchor);
      }
    }
  });

  test("personal issues include owned and assigned issues once in lists and counts", async () => {
    function personalIssue(title: string, roles: { ownerId?: string; assigneeId?: string }) {
      return json<Issue>(201, "/issues", admin, "POST", {
        projectId,
        title: `Personal fixture ${title}`,
        summary: "Filter fixture",
        ...roles,
      });
    }
    const owned = await personalIssue("owned", { ownerId: adminId, assigneeId: ordinaryId });
    const assigned = await personalIssue("assigned", { ownerId: ordinaryId, assigneeId: adminId });
    const both = await personalIssue("both", { ownerId: adminId, assigneeId: adminId });
    await personalIssue("unrelated", { ownerId: ordinaryId, assigneeId: ordinaryId });

    const assignedQuery = `project=${key}&q=Personal%20fixture&assignee=me`;
    const personalQuery = `${assignedQuery}&includeOwned=true`;
    const expected = [owned.id, assigned.id, both.id].sort();
    const groups = (limit: number) =>
      json<{ groups: { stateId: string; count: number; nextCursor: string; items: Issue[] }[] }>(
        200,
        `/issues/groups?groupBy=state&limitPerGroup=${limit}&${personalQuery}`,
        admin,
      );
    const first = (await groups(1)).groups.find(({ stateId }) => stateId === defaultStateId)!;
    expect(first.count).toBe(3);
    expect(first.items).toHaveLength(1);
    const next = await json<Page<Issue>>(
      200,
      `/issues?${personalQuery}&stateId=${defaultStateId}&cursor=${first.nextCursor}`,
      admin,
    );
    expect([...first.items, ...next.items].map(({ id }) => id).sort()).toEqual(expected);
    expect((await groups(0)).groups.reduce((total, group) => total + group.count, 0)).toBe(3);

    const assignedOnly = await json<Page<Issue>>(200, `/issues?${assignedQuery}`, admin);
    expect(assignedOnly.items.map(({ id }) => id).sort()).toEqual([assigned.id, both.id].sort());
  });

  test("comment threads, issue activity and live commit notification", async () => {
    const issue = await createIssue("Comment activity");
    const streaming = await request(`/updates?project=${key}`, {}, ordinary);
    expect(streaming.status).toBe(200);
    expect(streaming.headers.get("content-type")).toBe("text/event-stream");
    const reader = streaming.body!.getReader();
    const decoder = new TextDecoder();
    try {
      const ready = await reader.read();
      expect(decoder.decode(ready.value)).toContain("event: ready");
      const endpoint = `/issues/${issue.identifier}/comments`;
      const root = await json<Comment>(201, endpoint, admin, "POST", { body: "Root comment" });
      const firstChunk = await reader.read();
      expect(decoder.decode(firstChunk.value)).toContain("event: issueChanged");
      const second = await json<Comment>(201, endpoint, ordinary, "POST", {
        body: "Reply",
        parentCommentId: root.id,
      });
      const roots = await json<Page<Comment>>(200, endpoint, admin);
      expect(roots.items[0]?.actualAuthor.userId).toBe(adminId);
      expect(roots.items).toHaveLength(1);
      const replies = await json<Page<Comment>>(200, `${endpoint}/${root.id}/replies`, admin);
      expect(replies.items.map(({ id }) => id)).toEqual([second.id]);
      const activity = await json<Page<{ kind: string }>>(
        200,
        `/issues/${issue.id}/activity`,
        admin,
      );
      expect(activity.items.map(({ kind }) => kind).sort()).toEqual([
        "comment.created",
        "comment.created",
        "issue.created",
      ]);
      await json(404, `/updates?project=${key}`, other);
    } finally {
      await reader.cancel();
    }
  });

  test("streams outnumber the SQL pool and remain scoped to the member and project", async () => {
    const poolSize = Number(process.env.TEST_DATABASE_POOL_SIZE ?? 10);
    const perUser = Number(process.env.TEST_SSE_MAX_STREAMS_PER_USER ?? 16);
    const maxStreams = Number(process.env.TEST_SSE_MAX_STREAMS ?? 256);
    const decode = new TextDecoder();
    const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
    async function connect(token: string) {
      const response = await request(`/updates?project=${key}`, {}, token);
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      readers.push(reader);
      expect(decode.decode((await reader.read()).value)).toContain("event: ready");
      return reader;
    }
    const foreign = await json<Item>(201, "/projects", other, "POST", {
      key,
      name: "Foreign project",
    });
    const unobservedKey = "ELSE";
    const differentProject = await json<Item>(201, "/projects", admin, "POST", {
      key: unobservedKey,
      name: "Unobserved project",
    });
    const streamCount = Math.max(poolSize + 1, perUser);
    try {
      for (let index = 0; index < streamCount; index++) await connect(admin);
      const foreignStream = await connect(other);
      const elapsedFrom = performance.now();
      const health = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({ status: "ok" });
      expect(performance.now() - elapsedFrom).toBeLessThan(1000);
      await json(200, `/issues?project=${key}&limit=1`, admin);
      expect((await request(`/updates?project=${key}`, {}, admin)).status).toBe(429);
      if (maxStreams === streamCount + 2) {
        const secondUser = await connect(ordinary);
        expect((await request(`/updates?project=${key}`, {}, ordinary)).status).toBe(429);
        await secondUser.cancel();
      }

      async function makeIssue(token: string, id: string, title: string) {
        return json<Issue>(201, "/issues", token, "POST", { projectId: id, title, summary: title });
      }
      await makeIssue(admin, differentProject.id, "Unobserved event");
      const scoped = await makeIssue(admin, projectId, "Local fan-out");
      const isolated = await makeIssue(other, foreign.id, "Foreign fan-out");
      for (const reader of readers.slice(0, streamCount)) {
        const event = decode.decode((await reader.read()).value);
        expect(event).toContain("event: issueChanged");
        expect(event).toContain(scoped.id);
      }
      expect(decode.decode((await foreignStream.read()).value)).toContain(isolated.id);
    } finally {
      await Promise.all(readers.map((reader) => reader.cancel()));
    }
    try {
      await connect(admin);
    } finally {
      await readers.at(-1)?.cancel();
    }
  });

  test("chat upload idempotency, content, resolution and access rules", async () => {
    const contents = "Example chat file";
    const data = {
      uploadId: crypto.randomUUID(),
      fileName: "example.txt",
      contentType: "text/plain",
      base64: Buffer.from(contents).toString("base64"),
    };
    const entry = await json<{ id: string; reference: string; expiresAt: string }>(
      201,
      "/chat/uploads",
      admin,
      "POST",
      data,
    );
    expect(entry.id).toBe(data.uploadId);
    const retry = await json<typeof entry>(201, "/chat/uploads", admin, "POST", data);
    expect(retry).toEqual(entry);
    const route = `/chat/uploads/${entry.reference}`;
    expect(await json<typeof entry>(200, route, ordinary)).toEqual(entry);
    await json(404, route, other);
    await json(403, route, ordinary, "DELETE");
    const resolved = await json<Page<{ status: string }>>(200, "/resolve", ordinary, "POST", {
      references: [entry.reference, "missing"],
    });
    expect(resolved.items.map(({ status }) => status)).toEqual(["available", "missing"]);
    const content = await request(`${route}/content`, {}, ordinary);
    expect(content.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await content.text()).toBe(contents);
    expect(await json<boolean>(200, route, admin, "DELETE")).toBe(true);
    await json(404, route, admin);
  });

  test("multipart attachments and image reads and deletes", async () => {
    const issue = await createIssue("File issue");
    const prefix = `/issues/${issue.id}`;
    const txt = await attachment(
      `${prefix}/attachments`,
      "example.txt",
      new Blob(["example"], { type: "text/plain" }),
    );
    expect(txt.markdownReference).toBe(`subspace-media:${txt.mediaId}`);
    expect((await json<Page<Item>>(200, `${prefix}/attachments`, admin)).items).toHaveLength(1);
    const content = await request(`/issues/attachments/${txt.mediaId}`, {}, ordinary);
    expect(await content.text()).toBe("example");
    await json(404, `/issues/attachments/${txt.mediaId}`, other);
    expect(
      await json<boolean>(200, `/issues/attachments/${txt.mediaId}`, admin, "DELETE", {}),
    ).toBe(true);
    const uploaded = await multipart(
      `${prefix}/images`,
      "example.gif",
      new Blob([gif], { type: "image/gif" }),
    );
    expect(uploaded.status).toBe(201);
    const image = (await uploaded.json()) as { id: string; markdownReference: string };
    expect(image.markdownReference).toBe(`subspace-media:${image.id}`);
    expect((await json<Page<Item>>(200, `${prefix}/images`, admin)).items[0]?.id).toBe(image.id);
    const bytes = await request(`/issues/media/${image.id}`, {}, admin);
    expect(Buffer.from(await bytes.arrayBuffer())).toEqual(gif);
    const imageLink = await request(`/issues/attachments/${image.id}`, {}, ordinary);
    expect(Buffer.from(await imageLink.arrayBuffer())).toEqual(gif);
    await json(404, `/issues/attachments/${image.id}`, other);
    expect(await json<boolean>(200, `/issues/media/${image.id}/delete`, admin, "POST", {})).toBe(
      true,
    );
  });

  test("the attachment list and DELETE guard agree about description, comment and document links", async () => {
    const issue = await createIssue("Linked files");
    const prefix = `/issues/${issue.id}`;
    const list = `${prefix}/attachments`;
    const bytes = new Blob(["example"], { type: "text/plain" });
    const description = await attachment(list, "description.txt", bytes);
    const comment = await attachment(list, "comment.txt", bytes);
    const revision = await attachment(list, "revision.txt", bytes);
    const free = await attachment(list, "free.txt", bytes);
    expect(await removalStates(list)).toEqual(
      Object.fromEntries(
        [description, comment, revision, free].map(({ mediaId }) => [mediaId, "available"]),
      ),
    );
    await json(200, prefix, admin, "PATCH", {
      version: issue.version,
      description: `[Example](${description.url})`,
    });
    const posted = await json<Comment>(201, `${prefix}/comments`, admin, "POST", {
      body: `[Example](nett-media:${comment.mediaId})`,
    });
    const doc = await json<{ reference: string }>(201, `${prefix}/documents`, admin, "POST", {
      type: "spec",
      title: "Example specification",
      content: `[Example](${revision.url})`,
    });
    await json(200, `/documents/${doc.reference}`, admin, "PUT", {
      baseRevision: 1,
      content: "The current revision does not link to a file.",
    });
    const listOfDocuments = await json<Page<{ reference: string; revision: number }>>(
      200,
      `${prefix}/documents`,
      admin,
    );
    expect(listOfDocuments.items).toMatchObject([{ reference: doc.reference, revision: 2 }]);
    const pinned = await json<{ number: number; content: string }>(
      200,
      `/documents/${doc.reference.toLowerCase()}/revisions/1`,
      admin,
    );
    expect(pinned).toMatchObject({ number: 1, content: `[Example](${revision.url})` });
    expect(await removalStates(list)).toEqual({
      [description.mediaId]: "linked",
      [comment.mediaId]: "linked",
      [revision.mediaId]: "linked",
      [free.mediaId]: "available",
    });
    for (const { mediaId } of [description, comment, revision]) {
      const path = `/issues/attachments/${mediaId}`;
      await json(409, path, admin, "DELETE", {});
      expect(await (await request(path, {}, ordinary)).text()).toBe("example");
    }
    await json(200, `${prefix}/comments/${posted.id}/delete`, admin, "POST", {});
    expect((await removalStates(list))[comment.mediaId]).toBe("available");
    for (const { mediaId } of [comment, free]) {
      expect(await json(200, `/issues/attachments/${mediaId}`, admin, "DELETE", {})).toBe(true);
    }
    expect(await removalStates(list)).toEqual({
      [description.mediaId]: "linked",
      [revision.mediaId]: "linked",
    });
  });

  test("removed attachments leave the active list and restore the same bytes and reference", async () => {
    const issue = await createIssue("Recoverable attachments");
    const unrelated = await createIssue("Unrelated issue");
    const prefix = `/issues/${issue.id}/attachments`;
    const removedPath = `${prefix}/removed`;
    const file = await attachment(prefix, "sketch.gif", new Blob([gif], { type: "image/gif" }));
    const discarded = await attachment(
      prefix,
      "draft.txt",
      new Blob(["Unposted"], { type: "text/plain" }),
    );
    const filePath = `/issues/attachments/${file.mediaId}`;
    const restorePath = `${prefix}/${file.mediaId}/restore`;
    expect(
      await json(200, `/issues/attachments/${discarded.mediaId}/remove`, ordinary, "POST", {}),
    ).toBe(true);
    expect(await json(200, `/issues/attachments/${discarded.mediaId}`, admin, "DELETE", {})).toBe(
      true,
    );
    await json(404, `${prefix}/${discarded.mediaId}/restore`, admin, "POST", {});
    expect(await json(200, `${filePath}/remove`, admin, "POST", {})).toBe(true);
    expect(await json(200, `${filePath}/remove`, admin, "POST", {})).toBe(false);
    expect(await json(200, prefix, admin)).toMatchObject({ items: [] });
    expect((await request(filePath, {}, ordinary)).status).toBe(404);
    expect(await json(200, removedPath, ordinary)).toMatchObject({
      items: [{ mediaId: file.mediaId, kind: "file", url: file.url }],
    });
    await json(404, removedPath, other);
    await json(
      404,
      `/issues/${unrelated.id}/attachments/${file.mediaId}/restore`,
      admin,
      "POST",
      {},
    );
    expect(await json(200, restorePath, admin, "POST", {})).toBe(true);
    expect(await json(200, restorePath, admin, "POST", {})).toBe(false);
    expect(await json(200, removedPath, admin)).toMatchObject({ items: [] });
    expect(await removalStates(prefix)).toEqual({ [file.mediaId]: "available" });
    const restored = await request(filePath, {}, ordinary);
    expect(restored.status).toBe(200);
    expect(Buffer.from(await restored.arrayBuffer())).toEqual(gif);
  });

  test("raster attachments are validated, downloaded as files, and protected in both Markdown forms", async () => {
    const issue = await createIssue("Raster file fixture");
    const prefix = `/issues/${issue.id}`;
    const list = `${prefix}/attachments`;
    const body = new Blob([gif], { type: "image/gif" });
    const file = await attachment(list, "file.gif", body);
    expect(file.kind).toBe("file");
    expect(await json(200, list, ordinary)).toMatchObject({
      items: [{ mediaId: file.mediaId, kind: "file", removal: "available" }],
    });
    expect(await json(200, `${prefix}/images`, ordinary)).toMatchObject({ items: [] });
    const path = `/issues/attachments/${file.mediaId}`;
    const response = await request(path, {}, ordinary);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/gif");
    expect(response.headers.get("Content-Disposition")).toBe(
      "attachment; filename*=UTF-8''file.gif",
    );
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(gif);

    const mismatched = new Blob(["not an image"], { type: "image/gif" });
    expect((await multipart(list, "mismatch.gif", mismatched)).status).toBe(400);
    const svg = new Blob(["<svg/>"], { type: "image/svg+xml" });
    expect((await multipart(list, "vector.svg", svg)).status).toBe(400);
    const large = new Uint8Array(10_000_001);
    large.set(gif);
    large[large.length - 1] = 0x3b;
    const oversized = await multipart(list, "large.gif", new Blob([large], { type: "image/gif" }));
    expect(oversized.status).toBe(413);

    for (const markdown of [`[Download](${file.url})`, `![Preview](${file.url})`]) {
      const comment = await json<Comment>(201, `${prefix}/comments`, admin, "POST", {
        body: markdown,
      });
      expect((await removalStates(list))[file.mediaId]).toBe("linked");
      await json(409, path, admin, "DELETE", {});
      await json(200, `${prefix}/comments/${comment.id}/delete`, admin, "POST", {});
    }
    expect((await removalStates(list))[file.mediaId]).toBe("available");
  });
  test("issue relations and move previews preserve UUID and old identifier", async () => {
    const root = await createIssue("Moving root");
    const child = await json<Issue>(201, "/issues", admin, "POST", {
      projectId,
      title: "Moving child",
      summary: "Child fixture",
      parentId: root.id,
    });
    const related = await createIssue("Related issue");
    const updated = await json<Issue>(200, `/issues/${root.id}`, admin, "PATCH", {
      version: root.version,
      relations: { add: { blocks: [related.id] } },
    });
    const links = await json<Page<{ id: string; kind: string }>>(
      200,
      `/issues/${related.id}/relations`,
      admin,
    );
    expect(links.items.map(({ id, kind }) => ({ id, kind }))).toEqual([
      { id: root.id, kind: "blockedBy" },
    ]);
    const relatedPath = `/issues/${related.identifier}`;
    expect(await json(200, relatedPath, ordinary)).toMatchObject({
      relations: links,
      subscription: { subscribed: false, explicitChoice: false },
    });
    await json(200, `${relatedPath}/subscription`, ordinary, "PUT", { subscribed: false });
    expect(await json(200, relatedPath, ordinary)).toMatchObject({
      subscription: { subscribed: false, explicitChoice: true },
    });
    expect(await json(200, relatedPath, admin)).toMatchObject({
      subscription: { subscribed: true, explicitChoice: false },
    });
    const destination = await json<Item>(201, "/projects", admin, "POST", {
      key: "NEXT",
      name: "Destination project",
    });
    const args = { destinationProjectId: destination.id, version: updated.version };
    const previewPath = `/issues/${root.id}/move-preview`;
    const movePath = `/issues/${root.id}/move`;
    const preview = await json<{
      token: string;
      issues: Array<{ id: string; newIdentifier: string }>;
    }>(200, previewPath, admin, "POST", args);
    expect(preview.token).toMatch(/^[0-9a-f]{64}$/);
    expect(preview.issues.map(({ id }) => id)).toEqual([root.id, child.id]);
    await json<Issue>(201, "/issues", admin, "POST", {
      projectId: destination.id,
      title: "Another issue",
      summary: "Consumes the preview identifier",
    });
    await json(409, movePath, admin, "POST", { ...args, token: preview.token });
    const fresh = await json<typeof preview>(200, previewPath, admin, "POST", args);
    const result = await json<{ issue: Issue; moved: typeof preview.issues }>(
      200,
      movePath,
      admin,
      "POST",
      { ...args, token: fresh.token },
    );
    expect(result.issue.id).toBe(root.id);
    expect(result.issue.identifier).toBe("NEXT-3");
    expect(result.moved[1]?.newIdentifier).toBe("NEXT-4");
    expect((await json<Issue>(200, `/issues/${root.identifier}`, admin)).identifier).toBe("NEXT-3");
  });

  test("decision detail and filtered list include linked issue and timeline references", async () => {
    const issue = await createIssue("Decision issue");
    const endpoint = "/decisions";
    const data = {
      projectId,
      issueIds: [issue.id],
      title: "Example decision",
      decidedOn: "2026-01-10",
      decision: "Record the example",
      status: "accepted",
      tags: ["design"],
    };
    const decision = await json<{
      id: string;
      status: string;
      madeByType: string;
      recordedBy: { userId: string };
    }>(201, endpoint, admin, "POST", data);
    expect(decision.status).toBe("accepted");
    expect(decision.madeByType).toBe("human");
    expect(decision.recordedBy.userId).toBe(adminId);
    const list = await json<Page<{ id: string }>>(
      200,
      `${endpoint}?issue=${issue.identifier}&tag=design&status=proposed&status=accepted`,
      admin,
    );
    expect(list.items.map(({ id }) => id)).toEqual([decision.id]);
    expect(decision).toMatchObject({ canChangeAnswer: true, answerChanges: [] });
    expect(await json(200, `${endpoint}/${decision.id}`, ordinary)).toEqual({
      ...decision,
      canChangeAnswer: false,
    });
    await json(404, `${endpoint}/${decision.id}`, other);
    const activity = await json<
      Page<{ kind: string; displayAt: string }> & {
        references: { decisions: Array<{ id: string }> };
      }
    >(200, `/issues/${issue.id}/activity`, admin);
    expect(
      activity.items.some(
        ({ kind, displayAt }) => kind === "decision.logged" && displayAt.length > 0,
      ),
    ).toBe(true);
    expect(activity.references.decisions[0]?.id).toBe(decision.id);
  });

  test.skipIf(!webhookSecret || !fixtureOrg)(
    "signed GitHub pull-request events link only mapped project issues",
    async () => {
      const githubAdmin = await signIn("admin@example.com", fixtureOrg!);
      const githubMember = await signIn("member@example.com", fixtureOrg!);
      const project = await json<Item>(201, "/projects", githubAdmin, "POST", {
        key: "GIT",
        name: "Webhook fixture",
      });
      const issue = await json<Issue>(201, "/issues", githubAdmin, "POST", {
        projectId: project.id,
        title: "Pull request issue",
        summary: "Webhook fixture",
      });
      const repository = `example/workspace-${runId}`;
      const repos = await json<Page<{ repository: string }>>(
        200,
        `/projects/${project.id}/repositories`,
        githubAdmin,
        "PUT",
        {
          version: project.version,
          repositories: [repository],
        },
      );
      expect(repos.items[0]?.repository).toBe(repository);
      const foreign = await json<Item>(201, "/projects", other, "POST", {
        key: "DUP",
        name: "Foreign webhook fixture",
      });
      await json(403, `/projects/${foreign.id}/repositories`, other, "PUT", {
        version: foreign.version,
        repositories: [repository],
      });
      expect(await json(200, `/projects/${project.id}/repositories`, githubAdmin)).toEqual(repos);
      const body = JSON.stringify({
        repository: { full_name: repository },
        pull_request: {
          number: 10,
          title: "Example change",
          body: `Fixes ${issue.identifier}`,
          user: { login: "example" },
          head: { ref: "change" },
          base: { ref: "main" },
          state: "open",
          draft: false,
          merged_at: null,
          closed_at: null,
          updated_at: new Date().toISOString(),
        },
      });
      const hooks = { method: "POST", body, headers: { "x-github-event": "pull_request" } };
      expect((await request("/integrations/github/webhook", hooks)).status).toBe(401);
      const signature = createHmac("sha256", webhookSecret!).update(body).digest("hex");
      const delivered = await request("/integrations/github/webhook", {
        ...hooks,
        headers: { ...hooks.headers, "x-hub-signature-256": `sha256=${signature}` },
      });
      expect(delivered.status).toBe(204);
      const pulls = await json<Page<{ number: number; referenceKind: string }>>(
        200,
        `/issues/${issue.id}/pull-requests`,
        githubMember,
      );
      expect(pulls.items[0]).toMatchObject({ number: 10, referenceKind: "closes" });
      await json(404, `/issues/${issue.id}/pull-requests`, other);
      const detail = await json<{ pullRequestSummary: { total: number } }>(
        200,
        `/issues/${issue.id}`,
        githubMember,
      );
      expect(detail.pullRequestSummary.total).toBe(1);
    },
  );
  testIssueHierarchy(json, () => ({ admin, adminId, key, ordinaryId, projectId, runId }));

  test("todo batch, versioned changes, reorder, deletion and Issue detail", async () => {
    const issue = await createIssue("Issue with todos");
    type Todo = {
      id: string;
      text: string;
      version: number;
      done: boolean;
      doneBy: { userId: string } | null;
    };
    const path = `/issues/${issue.id}/todos`;
    const longText = "a".repeat(2000);
    await json(400, path, admin, "POST", { text: longText + "a" });
    const created = await json<Page<Todo>>(201, path, admin, "POST", {
      items: [{ text: longText }, { text: "Second item" }],
    });
    const [first, second] = created.items;
    expect(first?.text).toBe(longText);
    await json(400, `${path}/${second!.id}`, ordinary, "PATCH", {
      version: second!.version,
      text: longText + "a",
    });
    const edited = await json<Todo>(200, `${path}/${second!.id}`, ordinary, "PATCH", {
      version: second!.version,
      text: longText,
    });
    expect(edited.text).toBe(longText);
    const saved = await json<Todo>(200, `${path}/${first!.id}`, ordinary, "PATCH", {
      version: first!.version,
      done: true,
    });
    expect(saved.done).toBe(true);
    expect(saved.doneBy?.userId).toBe(ordinaryId);
    await json(409, `${path}/${first!.id}`, ordinary, "PATCH", {
      version: first!.version,
      text: "Stale change",
    });
    const ordered = await json<Page<Todo>>(200, `${path}/order`, admin, "PUT", {
      todoIds: [second!.id, first!.id],
    });
    expect(ordered.items.map(({ id }) => id)).toEqual([second!.id, first!.id]);
    const detail = await json<{ todos: Todo[]; todoCounts: { total: number; done: number } }>(
      200,
      `/issues/${issue.id}`,
      admin,
    );
    expect(detail.todos).toEqual(ordered.items);
    expect(detail.todoCounts).toEqual({ total: 2, done: 1 });
    await json(200, `${path}/${second!.id}/delete`, admin, "POST", {
      version: ordered.items[0]!.version,
    });
    expect((await json<Page<Todo>>(200, path, admin)).items.map(({ id }) => id)).toEqual([
      first!.id,
    ]);
  });

  test("issue evidence entries and their screenshots, apart from attachments", async () => {
    const issue = await createIssue("Issue with evidence");
    type Screenshot = { id: string; fileName: string; url: string };
    type Evidence = {
      id: string;
      title: string;
      note: string | null;
      commitSha: string | null;
      media: Screenshot[];
      version: number;
      mediaRevision: number;
      canEdit: boolean;
    };
    const path = `/issues/${issue.identifier}/evidence`;
    for (const invalid of [
      {},
      { title: " " },
      { title: "Shown", pullRequestUrl: "http://example.com/pull/1" },
      { title: "Shown", pullRequestUrl: "https://user:secret@example.com/pull/1" },
      { title: "Shown", pullRequestUrl: "https:example.com/acme/shop/pull/12" },
      { title: "Shown", commitSha: "abc" },
      { title: "Shown", commitSha: "not-hexadecimal" },
      { title: "x".repeat(201) },
      { title: "Shown", note: "x".repeat(10_001) },
      { title: "Shown", idempotencyKey: "invalid key" },
    ])
      await json(400, path, admin, "POST", invalid);

    const entry = await json<Evidence>(201, path, admin, "POST", {
      title: "  Checkout works on mobile  ",
      note: "Tested on two phones.",
      pullRequestUrl: "https://example.com/acme/shop/pull/12",
      commitSha: "ABCDEF1",
      idempotencyKey: "add:checkout",
    });
    expect(entry).toMatchObject({
      title: "Checkout works on mobile",
      commitSha: "abcdef1",
      media: [],
      mediaRevision: 0,
      version: 1,
      canEdit: true,
    });

    expect(
      await json(201, path, admin, "POST", {
        title: "Changed title",
        idempotencyKey: "add:checkout",
      }),
    ).toEqual(entry);
    const imagePath = `${path}/${entry.id}/images`;
    const keyedImage = (key: string) => {
      const body = new FormData();
      body.set("file", new File([gif], "mobile.gif", { type: "image/gif" }));
      body.set("idempotencyKey", key);
      return request(imagePath, { method: "POST", body }, admin);
    };
    expect((await keyedImage("invalid key")).status).toBe(400);
    const upload = await keyedImage("upload:mobile");
    expect(upload.status).toBe(201);
    const screenshot = (await upload.json()) as Screenshot & { mediaRevision: number };
    expect(screenshot.mediaRevision).toBe(1);
    expect(screenshot.url).toBe(
      `${version}/issues/${issue.id}/evidence/${entry.id}/images/${screenshot.id}`,
    );
    const replay = await keyedImage("upload:mobile");
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(screenshot);
    const notImage = await multipart(
      `${path}/${entry.id}/images`,
      "notes.txt",
      new Blob(["Plain notes"], { type: "text/plain" }),
    );
    expect(notImage.status).toBe(400);

    const served = await request(screenshot.url.slice(version.length), {}, ordinary);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/gif");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await served.arrayBuffer())).toEqual(gif);
    expect(await json(404, screenshot.url.slice(version.length), other)).toMatchObject({
      type: "urn:subspace:problem:issue-not-found",
    });
    expect(await json<Evidence>(200, `${path}/${entry.id}`, ordinary)).toMatchObject({
      id: entry.id,
      mediaRevision: 1,
      media: [{ id: screenshot.id }],
    });

    // The screenshot is not an attachment: neither listed nor served by the attachment routes.
    const attachments = `/issues/${issue.id}`;
    expect(await json<Page<Item>>(200, `${attachments}/images`, admin)).toMatchObject({
      items: [],
    });
    expect(await json<Page<Item>>(200, `${attachments}/attachments`, admin)).toMatchObject({
      items: [],
    });
    expect((await request(`/issues/media/${screenshot.id}`, {}, admin)).status).toBe(404);
    expect((await request(`/issues/attachments/${screenshot.id}`, {}, admin)).status).toBe(404);

    await json(400, `${path}/${entry.id}`, ordinary, "PATCH", {
      version: 1,
      pullRequestUrl: "https:example.com/acme/shop/pull/12",
    });
    const edited = await json<Evidence>(200, `${path}/${entry.id}`, ordinary, "PATCH", {
      version: 1,
      note: null,
    });
    expect(edited).toMatchObject({
      note: null,
      version: 2,
      mediaRevision: 1,
      media: [{ id: screenshot.id }],
    });
    expect(
      await json(409, `${path}/${entry.id}`, admin, "PATCH", { version: 1, title: "Stale" }),
    ).toMatchObject({ currentVersion: 2 });
    expect(await json<Page<Evidence>>(200, path, ordinary)).toMatchObject({
      items: [{ id: entry.id, media: [{ id: screenshot.id }] }],
      nextCursor: null,
    });

    expect(
      await json<Evidence>(
        200,
        `${path}/${entry.id}/images/${screenshot.id}/remove`,
        admin,
        "POST",
      ),
    ).toMatchObject({ media: [], mediaRevision: 2 });
    expect(await json(404, screenshot.url.slice(version.length), admin)).toMatchObject({
      type: "urn:subspace:problem:evidence-image-not-found",
    });
    const removedUpload = await keyedImage("upload:mobile");
    expect(removedUpload.status).toBe(410);
    expect(await removedUpload.json()).toMatchObject({
      type: "urn:subspace:problem:evidence-removed",
    });
    await json(200, `${path}/${entry.id}/remove`, admin, "POST", { version: 2 });
    expect(await json<Page<Evidence>>(200, path, admin)).toMatchObject({ items: [] });
    expect(await json(404, `${path}/${entry.id}`, admin)).toMatchObject({
      type: "urn:subspace:problem:evidence-not-found",
    });
    expect(
      await json(410, path, admin, "POST", {
        title: entry.title,
        idempotencyKey: "add:checkout",
      }),
    ).toMatchObject({
      type: "urn:subspace:problem:evidence-removed",
      detail: "The evidence this request added has since been removed.",
    });
  });
});
