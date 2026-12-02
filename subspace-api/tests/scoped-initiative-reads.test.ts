import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";

describe.skipIf(!testDatabase)("scoped initiative and project reads", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let api: Awaited<ReturnType<typeof startApi>>;
  let tenant: Awaited<ReturnType<typeof entraTenant>>;
  const appRole = "Example.Admin";
  let admin: { id: string; token: string };
  let viewer: typeof admin;
  let contributor: typeof admin;
  let waiting: typeof admin;
  let branch: string;
  let child: string;
  let hidden: string;

  async function signIn(name: string, roles: string[] = []) {
    const token = await tenant.sign(crypto.randomUUID(), { name, roles });
    const reply = await api.call("/api/v1/me", token);
    expect(reply.status).toBe(200);
    return { id: (await reply.json()).userId as string, token };
  }

  async function createInitiative(name: string, parentId?: string) {
    const reply = await api.call("/api/v1/initiatives", admin.token, "POST", {
      ownerId: admin.id,
      name,
      parentId,
    });
    expect(reply.status).toBe(201);
    return (await reply.json()).id as string;
  }

  async function createProject(key: string, initiativeId?: string) {
    const reply = await api.call("/api/v1/projects", admin.token, "POST", {
      key,
      name: `Example ${key}`,
      initiativeId,
    });
    expect(reply.status).toBe(201);
    return (await reply.json()).id as string;
  }

  async function createIssue(projectId: string, title: string) {
    const reply = await api.call("/api/v1/issues", admin.token, "POST", {
      projectId,
      title,
      summary: title,
    });
    expect(reply.status).toBe(201);
    return (await reply.json()).identifier as string;
  }

  let visibleIssue: string;
  let hiddenIssue: string;
  let visibleProject: string;
  let visibleDecision: string;
  let hiddenDecision: string;

  function createDecision(projectId: string, token: string) {
    return api.call("/api/v1/decisions", token, "POST", {
      projectId,
      title: "Select an option",
      decision: "Which option should we select?",
      decidedOn: "2026-12-01",
      choices: {
        recommendedOptionId: "first",
        options: [
          { id: "first", label: "First" },
          { id: "second", label: "Second" },
        ],
      },
    });
  }

  beforeAll(async () => {
    database = await isolatedDatabase("scoped_initiative_reads");
    tenant = await entraTenant();
    api = await startApi(
      database.url,
      { ...tenant.env, ENTRA_ADMIN_ROLE: appRole },
      tenant.fetchRemote,
    );
    admin = await signIn("Example Admin", [appRole]);
    viewer = await signIn("Example Viewer");
    contributor = await signIn("Example Contributor");
    waiting = await signIn("Example Waiting");
    branch = await createInitiative("Planning");
    child = await createInitiative("Delivery", branch);
    hidden = await createInitiative("Internal");
    const grant = await api.call(
      `/api/v1/initiatives/${child}/members/${viewer.id}`,
      admin.token,
      "PUT",
      { version: 1, role: "viewer" },
    );
    expect(grant.status).toBe(200);
    const grantParent = await api.call(
      `/api/v1/initiatives/${branch}/members/${contributor.id}`,
      admin.token,
      "PUT",
      { version: 1, role: "contributor" },
    );
    expect(grantParent.status).toBe(200);
    visibleProject = await createProject("EXA", child);
    const hiddenProject = await createProject("HID", hidden);
    visibleIssue = await createIssue(visibleProject, "Visible issue");
    hiddenIssue = await createIssue(hiddenProject, "Hidden issue");
    const proposal = await createDecision(visibleProject, admin.token);
    expect(proposal.status).toBe(201);
    visibleDecision = (await proposal.json()).id;
    const hiddenProposal = await createDecision(hiddenProject, admin.token);
    expect(hiddenProposal.status).toBe(201);
    hiddenDecision = (await hiddenProposal.json()).id;
    await createProject("UNP");
    await database.client.query(
      "UPDATE organisations SET initiative_access_mode = 'scoped' WHERE id = (SELECT organisation_id FROM users WHERE id = $1)",
      [admin.id],
    );
  });

  afterAll(async () => {
    await api?.close();
    await database?.drop();
  });

  test("a waiting person can sign in without seeing work collections or guessed records", async () => {
    const identity = await api.call("/api/v1/me", waiting.token);
    expect(identity.status).toBe(200);
    expect(await identity.json()).toMatchObject({
      initiativeAccessMode: "scoped",
      accessStatus: "waitingForInitiative",
    });
    const discovery = await api.call("/api/v1/me/initiatives", waiting.token);
    expect(await discovery.json()).toEqual({ items: [] });
    for (const resource of ["initiatives", "projects", "issues", "decisions", "decisions/counts"]) {
      const response = await api.call(`/api/v1/${resource}`, waiting.token);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        type: "urn:subspace:problem:initiative-access-required",
      });
    }
    const hiddenRecord = await api.call(`/api/v1/initiatives/${child}`, waiting.token);
    expect(hiddenRecord.status).toBe(404);
  });

  test("initiative reads mask hidden ancestors, siblings, projects and issues", async () => {
    const initiatives = await api.call("/api/v1/initiatives", viewer.token);
    expect(initiatives.status).toBe(200);
    expect(await initiatives.json()).toMatchObject({
      items: [
        {
          id: child,
          parentId: null,
          path: [],
          childCount: 0,
          access: { role: "viewer", canEditWork: false, canManageMembers: false },
        },
      ],
      totalCount: 1,
    });
    for (const resource of [
      `initiatives/${branch}`,
      `initiatives/${hidden}`,
      "projects/HID",
      "projects/UNP",
      `issues/${hiddenIssue}`,
    ]) {
      const response = await api.call(`/api/v1/${resource}`, viewer.token);
      expect(response.status).toBe(404);
    }
    const projects = await api.call("/api/v1/projects", viewer.token);
    expect(await projects.json()).toMatchObject({ items: [{ key: "EXA" }] });
    const issues = await api.call("/api/v1/issues", viewer.token);
    expect(await issues.json()).toMatchObject({ items: [{ identifier: visibleIssue }] });
    const issue = await api.call(`/api/v1/issues/${visibleIssue}`, viewer.token);
    expect(issue.status).toBe(200);
  });

  test("decision reads and writes agree on the caller's authority", async () => {
    const list = await api.call("/api/v1/decisions", viewer.token);
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ items: [{ id: visibleDecision, canAnswer: false }] });
    const hidden = await api.call(`/api/v1/decisions/${hiddenDecision}`, viewer.token);
    expect(hidden.status).toBe(404);
    const viewerCreate = await createDecision(visibleProject, viewer.token);
    expect(viewerCreate.status).toBe(403);
    const statusPath = `/api/v1/decisions/${visibleDecision}/status`;
    const answer = { version: 1, status: "accepted", selectedOptionId: "first" };
    expect((await api.call(statusPath, viewer.token, "PUT", answer)).status).toBe(403);
    const detail = await api.call(`/api/v1/decisions/${visibleDecision}`, contributor.token);
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ canAnswer: true });
    const accepted = await api.call(statusPath, contributor.token, "PUT", answer);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ canAnswer: false, status: "accepted" });
  });
});
