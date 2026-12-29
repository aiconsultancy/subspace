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

  async function createProject(key: string, initiativeId?: string, leadId?: string) {
    const reply = await api.call("/api/v1/projects", admin.token, "POST", {
      key,
      name: `Example ${key}`,
      initiativeId,
      leadId,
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
  let hiddenProject: string;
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
    hiddenProject = await createProject("HID", hidden);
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
      features: expect.arrayContaining([
        "initiativeMembershipRoles",
        "projectMembershipRoles",
        "decisionLifecycle",
        "projectEvidence",
      ]),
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
    const visibleIssues = (await issues.json()) as { items: { identifier: string }[] };
    expect(visibleIssues.items.map(({ identifier }) => identifier).sort()).toEqual(
      ["EXA-1", visibleIssue].sort(),
    );
    const issue = await api.call(`/api/v1/issues/${visibleIssue}`, viewer.token);
    expect(issue.status).toBe(200);
  });

  test("assignee lookup keeps archived projects in the caller's read scope", async () => {
    const project = await createProject("ARC", hidden);
    await database.client.query(
      "UPDATE projects SET archived_at = now(), archived_by_user_id = $1 WHERE id = $2",
      [admin.id, project],
    );
    const path = "/api/v1/users?kind=human&decisionAssignees=true&project=ARC";
    expect((await api.call(path, viewer.token)).status).toBe(404);
    const adminLookup = await api.call(path, admin.token);
    expect(adminLookup.status).toBe(200);
    expect(await adminLookup.json()).toMatchObject({ items: [] });
  });

  test("only managers can list eligible human reviewers in the selected initiative", async () => {
    const path = `/api/v1/users?reviewInitiative=${child}`;
    const reply = await api.call(path, admin.token);
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({
      items: [{ id: admin.id }, { id: contributor.id }],
      nextCursor: null,
    });
    expect((await api.call(path, contributor.token)).status).toBe(404);
    expect((await api.call(path, viewer.token)).status).toBe(404);
    expect((await api.call(`${path}&view=initiativeAccess`, admin.token)).status).toBe(400);
  });

  test("directory cursors cannot resume a decision assignee lookup", async () => {
    const path = "/api/v1/users?kind=human&project=EXA&limit=1";
    const first = await api.call(path, admin.token);
    expect(first.status).toBe(200);
    const { nextCursor } = (await first.json()) as { nextCursor: string | null };
    expect(nextCursor).toBeString();
    const cursor = encodeURIComponent(nextCursor!);
    expect((await api.call(`${path}&cursor=${cursor}`, admin.token)).status).toBe(200);
    expect(
      (await api.call(`${path}&decisionAssignees=true&cursor=${cursor}`, admin.token)).status,
    ).toBe(400);
  });

  test("scoped directory and access roster apply the requested person kind", async () => {
    const roster = "/api/v1/users?view=initiativeAccess&limit=1";
    const human = await api.call(`${roster}&kind=human`, admin.token);
    expect(human.status).toBe(200);
    const { nextCursor } = (await human.json()) as { nextCursor: string | null };
    expect(nextCursor).toBeString();
    const empty = await api.call(`${roster}&kind=agent`, admin.token);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toMatchObject({ items: [], nextCursor: null });
    const wrongKind = await api.call(
      `${roster}&kind=agent&cursor=${encodeURIComponent(nextCursor!)}`,
      admin.token,
    );
    expect(wrongKind.status).toBe(400);
    const visibleAgents = await api.call("/api/v1/users?kind=agent&project=EXA", viewer.token);
    expect(visibleAgents.status).toBe(200);
    expect(await visibleAgents.json()).toMatchObject({ items: [], nextCursor: null });
  });

  test("issue edits expose label and linked issue references within the reader's scope", async () => {
    const labelReply = await api.call("/api/v1/labels", admin.token, "POST", {
      name: "Activity reference",
      color: "#b40032",
    });
    expect(labelReply.status).toBe(201);
    const { id: labelId } = (await labelReply.json()) as { id: string };
    const editedIssue = await createIssue(visibleProject, "Activity issue");
    const path = `/api/v1/issues/${editedIssue}`;
    const edit = await api.call(path, admin.token, "PATCH", {
      version: 1,
      labelIds: [labelId.toUpperCase()],
      relations: { add: { relatedTo: [visibleIssue, hiddenIssue] } },
    });
    expect(edit.status).toBe(200);
    const activityPath = `${path}/activity`;
    const adminActivity = await api.call(activityPath, admin.token);
    expect(adminActivity.status).toBe(200);
    expect(await adminActivity.json()).toMatchObject({
      references: {
        issues: expect.arrayContaining([expect.objectContaining({ identifier: hiddenIssue })]),
      },
    });
    const viewerActivity = await api.call(activityPath, viewer.token);
    expect(viewerActivity.status).toBe(200);
    const activity = await viewerActivity.json();
    expect(activity).toMatchObject({
      references: {
        issues: [{ identifier: visibleIssue, title: "Visible issue" }],
        labels: [{ id: labelId, name: "Activity reference" }],
        projects: [{ id: visibleProject, name: "Example EXA" }],
      },
    });
    const change = activity.items.find(({ kind }: { kind: string }) => kind === "issue.changed");
    expect(change.data.labelIds).toEqual([labelId]);
    const visibleId = activity.references.issues[0].id;
    expect(change.data.relatedIssueIds).toEqual([visibleId]);
    const removal = await api.call(path, admin.token, "PATCH", {
      version: 2,
      relations: { remove: { relatedTo: [visibleIssue, hiddenIssue] } },
    });
    expect(removal.status).toBe(200);
    const after = await api.call(activityPath, viewer.token);
    expect(after.status).toBe(200);
    const events = await after.json();
    const removed = events.items.find(
      ({ data }: { data: Record<string, unknown> }) => data.removedIssueIds,
    );
    expect(removed.data.removedIssueIds).toEqual([visibleId]);
    expect(removed.data).not.toHaveProperty("relatedIssueIds");
    expect(events.references.issues).toMatchObject([{ identifier: visibleIssue }]);
  });

  test("HTTP document conflicts carry a revision for stale edits only", async () => {
    const issue = await createIssue(visibleProject, "Document revision history");
    const created = await api.call(`/api/v1/issues/${issue}/documents`, admin.token, "POST", {
      type: "spec",
      title: "Revision example",
      content: "First revision",
    });
    expect(created.status).toBe(201);
    const { reference } = (await created.json()) as { reference: string };
    const path = `/api/v1/documents/${reference}`;
    const edit = await api.call(path, admin.token, "PUT", {
      baseRevision: 1,
      content: "Second revision",
    });
    expect(edit.status).toBe(200);
    const stale = await api.call(path, admin.token, "PUT", {
      baseRevision: 1,
      content: "Stale revision",
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ currentVersion: 2, currentRevision: 2 });
    expect((await api.call(`${path}/archive`, admin.token, "POST")).status).toBe(200);
    const archived = await api.call(path, admin.token, "PUT", {
      baseRevision: 2,
      content: "Archived revision",
    });
    expect(archived.status).toBe(409);
    const error = await archived.json();
    expect(error).not.toHaveProperty("currentVersion");
    expect(error).not.toHaveProperty("currentRevision");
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
  test("named approvers need effective write access to the initiative", async () => {
    const stakeholder = await api.call(
      `/api/v1/initiatives/${child}/stakeholders`,
      admin.token,
      "POST",
      {
        name: "Example Waiting",
        role: "Subject expert",
        teamsHandle: "waiting@example.test",
        userId: waiting.id,
      },
    );
    expect(stakeholder.status).toBe(201);
    const path = `/api/v1/projects/${visibleProject}`;
    const candidates = await api.call(`${path}/human-approval-candidates`, admin.token);
    expect(candidates.status).toBe(200);
    expect((await candidates.json()).items.map(({ userId }: { userId: string }) => userId)).toEqual(
      [admin.id, contributor.id],
    );
    const project = await api.call(path, admin.token);
    const { version, name } = await project.json();
    const selectApprover = (userId: string) =>
      api.call(path, admin.token, "PUT", {
        version,
        name,
        requireFrontendDesignApproval: true,
        humanApprovalApprovers: { design: userId },
      });
    expect((await selectApprover(waiting.id)).status).toBe(400);
    expect((await selectApprover(viewer.id)).status).toBe(400);
    expect((await selectApprover(contributor.id)).status).toBe(200);
  });

  test("scoped work writes require Contributor and setup remains admin-only", async () => {
    const issuePath = "/api/v1/issues/" + visibleIssue;
    const cases = [
      ["PATCH", issuePath, { version: 1, title: "Viewer edit" }],
      ["POST", issuePath + "/comments", { body: "Viewer comment" }],
      ["POST", issuePath + "/todos", { text: "Viewer todo" }],
      ["POST", "/api/v1/projects/EXA/milestones", { name: "Viewer milestone" }],
    ] as const;
    for (const [method, path, body] of cases) {
      const response = await api.call(path, viewer.token, method, body);
      expect([path, response.status]).toEqual([path, 403]);
    }
    const created = await api.call(issuePath + "/comments", contributor.token, "POST", {
      body: "Contributor comment",
    });
    expect(created.status).toBe(201);
    const setup = await api.call("/api/v1/projects", contributor.token, "POST", {
      key: "SCP",
      name: "Setup is restricted",
      initiativeId: child,
    });
    expect(setup.status).toBe(403);
    const picker = await api.call("/api/v1/users?project=EXA", viewer.token);
    expect(picker.status).toBe(200);
    expect((await picker.json()).items.map(({ id }: { id: string }) => id).sort()).toEqual(
      [admin.id, viewer.id, contributor.id].sort(),
    );
    const invalidAssignment = await api.call("/api/v1/issues", contributor.token, "POST", {
      projectId: visibleProject,
      title: "Cannot assign outside scope",
      summary: "Scope test.",
      assigneeId: waiting.id,
    });
    expect(invalidAssignment.status).toBe(400);

    const mcp = await api.call(
      "/mcp",
      viewer.token,
      "POST",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "subspace_update_issue",
          arguments: { issue: visibleIssue, changes: { version: 1, title: "Viewer MCP edit" } },
        },
      },
      { Accept: "application/json, text/event-stream" },
    );
    expect(mcp.status).toBe(200);
    expect((await mcp.json()).result).toMatchObject({
      isError: true,
      structuredContent: { status: 403 },
    });
  });

  test("reference and download paths respect the referenced work's scope", async () => {
    const tracker = await api.call("/api/v1/issues", admin.token, "POST", {
      projectId: hiddenProject,
      title: "Hidden parent",
      summary: "Scope test.",
      type: "tracker",
    });
    expect(tracker.status).toBe(201);
    const parent = await tracker.json();
    const childIssue = await api.call("/api/v1/issues", admin.token, "POST", {
      projectId: visibleProject,
      title: "Visible child",
      summary: "Scope test.",
      parentId: parent.id,
    });
    expect(childIssue.status).toBe(201);
    const childRow = await childIssue.json();
    const read = await api.call("/api/v1/issues/" + childRow.id, viewer.token);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ parentId: null, parent: null });
    const reverse = await api.call("/api/v1/issues/" + parent.id, viewer.token);
    expect(reverse.status).toBe(404);

    const draft = await api.call("/api/v1/projects/HID/documents", admin.token, "POST", {
      version: 1,
      title: "Hidden source",
      content: "Scoped example content.",
    });
    expect(draft.status).toBe(201);
    const { id } = await draft.json();
    const project = await api.call("/api/v1/projects/EXA", admin.token);
    const attach = await api.call("/api/v1/projects/EXA/documents/attach", admin.token, "POST", {
      version: (await project.json()).version,
      documentIds: [id],
    });
    expect(attach.status).toBe(200);
    expect((await api.call("/api/v1/projects/EXA/documents/" + id, viewer.token)).status).toBe(404);
    const list = await api.call("/api/v1/projects/EXA/documents", viewer.token);
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ items: [], canCreate: false });

    const issue = await api.call("/api/v1/issues/" + hiddenIssue, admin.token);
    const hiddenId = (await issue.json()).id;
    const uploadId = crypto.randomUUID();
    await database.client.query(
      "INSERT INTO uploads (id, organisation_id, issue_id, uploaded_by_id, kind, state, file_name, content_type, size_bytes, sha256) SELECT $1, organisation_id, id, $2, 'file', 'ready', 'example.txt', 'text/plain', 1, 'example' FROM issues WHERE id = $3",
      [uploadId, admin.id, hiddenId],
    );
    expect((await api.call("/api/v1/issues/attachments/" + uploadId, viewer.token)).status).toBe(
      404,
    );
  });

  test("scoped mode limits historical content without proven provenance to administrators", async () => {
    const project = await api.call("/api/v1/projects/EXA", admin.token);
    const created = await api.call("/api/v1/projects/EXA/documents", admin.token, "POST", {
      version: (await project.json()).version,
      title: "Existing document",
      content: "Fictional content.",
    });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    const documentPath = "/api/v1/projects/EXA/documents/" + id;
    expect((await api.call(documentPath, viewer.token)).status).toBe(200);
    await database.client.query(
      "UPDATE project_documents SET home_project_id = NULL, source_project_ids = '{}' WHERE id = $1",
      [id],
    );
    expect((await api.call(documentPath, viewer.token)).status).toBe(404);
    expect((await api.call(documentPath, admin.token)).status).toBe(200);

    const chatId = crypto.randomUUID();
    await database.client.query(
      "INSERT INTO uploads (organisation_id, uploaded_by_id, client_id, kind, state, file_name, content_type, size_bytes, sha256, expires_at) SELECT organisation_id, id, $2, 'chat', 'ready', 'example.txt', 'text/plain', 1, 'example', now() + interval '1 day' FROM users WHERE id = $1",
      [admin.id, chatId],
    );
    const chatRef = Buffer.from(chatId.replaceAll("-", ""), "hex").toString("base64url");
    const chatPath = "/api/v1/chat/uploads/UPL-" + chatRef;
    expect((await api.call(chatPath, viewer.token)).status).toBe(404);
    expect((await api.call(chatPath, admin.token)).status).toBe(200);
  });

  test("work edits also require write access on a parent or relation target", async () => {
    const roster = await api.call("/api/v1/initiatives/" + hidden + "/members", admin.token);
    const { version } = await roster.json();
    const grant = await api.call(
      "/api/v1/initiatives/" + hidden + "/members/" + contributor.id,
      admin.token,
      "PUT",
      {
        version,
        role: "viewer",
      },
    );
    expect(grant.status).toBe(200);
    const target = await api.call("/api/v1/issues", admin.token, "POST", {
      projectId: hiddenProject,
      title: "Viewer-only tracker",
      summary: "Scope test.",
      type: "tracker",
    });
    expect(target.status).toBe(201);
    const trackerId = (await target.json()).id;
    const base = {
      projectId: visibleProject,
      title: "Example scoped issue",
      summary: "Scope test.",
    };
    for (const change of [{ parentId: trackerId }, { relations: { blocks: [trackerId] } }]) {
      const result = await api.call("/api/v1/issues", contributor.token, "POST", {
        ...base,
        ...change,
      });
      expect(result.status).toBe(403);
    }
  });

  async function stream(token: string, query = "") {
    const response = await api.call("/api/v1/updates" + query, token);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    async function through(expected: string) {
      for (;;) {
        const match = buffer.indexOf(expected);
        if (match >= 0) {
          const seen = buffer.slice(0, match + expected.length);
          buffer = buffer.slice(match + expected.length);
          return seen;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("The stream closed before " + expected);
        buffer += decoder.decode(value, { stream: true });
      }
    }
    await through("event: ready\ndata: null\n\n");
    return { close: () => reader.cancel(), through };
  }

  test("scoped streams stop revoked project events and notify an access-only client", async () => {
    const other = await createInitiative("Another visible branch");
    const otherProject = await createProject("KEP", other);
    const add = await api.call(
      "/api/v1/initiatives/" + other + "/members/" + viewer.id,
      admin.token,
      "PUT",
      {
        version: 1,
        role: "viewer",
      },
    );
    expect(add.status).toBe(200);
    const workStream = await stream(viewer.token, "?project=EXA&project=KEP");
    const accessStream = await stream(waiting.token);
    try {
      const roster = await api.call("/api/v1/initiatives/" + child + "/members", admin.token);
      const { version } = await roster.json();
      const revoked = await api.call(
        "/api/v1/initiatives/" + child + "/members/" + viewer.id + "?version=" + version,
        admin.token,
        "DELETE",
      );
      expect(revoked.status).toBe(200);
      const gained = await api.call(
        "/api/v1/initiatives/" + child + "/members/" + waiting.id,
        admin.token,
        "PUT",
        {
          version: version + 1,
          role: "viewer",
        },
      );
      expect(gained.status).toBe(200);
      const revokedIssue = await createIssue(visibleProject, "After issue access was revoked");
      const keptIssue = await createIssue(otherProject, "After issue access was kept");
      const control = "event: accessChanged\ndata: null\n\n";
      await accessStream.through(control);
      const frames = await workStream.through(control);
      expect(frames).not.toContain(revokedIssue);
      const later = await workStream.through(keptIssue);
      expect(later).not.toContain(revokedIssue);
      expect((await api.call("/api/v1/issues/" + revokedIssue, viewer.token)).status).toBe(404);
      expect((await api.call("/api/v1/issues/" + revokedIssue, waiting.token)).status).toBe(200);
    } finally {
      await accessStream.close();
      await workStream.close();
    }
  });
  test("a direct project role hides initiative details and can override inherited access", async () => {
    const person = await signIn("Project member");
    const added = await createProject("ACL", child);
    const item = await createIssue(added, "Project work");
    const path = `/api/v1/projects/${added}/members`;
    const roster = await api.call(path, admin.token);
    const { version } = await roster.json();
    const grant = await api.call(`${path}/${person.id}`, admin.token, "PUT", {
      version,
      role: "viewer",
    });
    expect(grant.status).toBe(200);
    expect(await grant.json()).toMatchObject({ version: version + 1, member: { role: "viewer" } });
    expect(await (await api.call("/api/v1/me", person.token)).json()).toMatchObject({
      accessStatus: "available",
    });
    expect(await (await api.call("/api/v1/me/initiatives", person.token)).json()).toMatchObject({
      items: [],
    });
    const visible = await api.call("/api/v1/projects", person.token);
    expect((await visible.json()).items).toMatchObject([
      {
        id: added,
        initiativeId: null,
        access: { role: "viewer", source: "direct", canEditWork: false },
      },
    ]);
    expect((await api.call(`/api/v1/projects/${visibleProject}`, person.token)).status).toBe(404);
    expect((await api.call(`/api/v1/initiatives/${child}`, person.token)).status).toBe(404);
    expect((await api.call(`/api/v1/issues/${item}`, person.token)).status).toBe(200);
    expect((await api.call(path, person.token)).status).toBe(403);

    const saved = await api.call("/api/v1/issue-views", person.token, "POST", {
      name: "Project work",
      visibility: "personal",
      definition: {
        version: 2,
        tab: "all",
        q: "Project work",
        projectId: added,
        filters: { creators: [admin.id] },
      },
    });
    expect(saved.status).toBe(201);
    const views = await api.call("/api/v1/issue-views", person.token);
    expect((await views.json()).items).toContainEqual(
      expect.objectContaining({ name: "Project work", issueCount: { value: 1, atLeast: false } }),
    );

    const override = await api.call(`${path}/${contributor.id}`, admin.token, "PUT", {
      version: version + 1,
      role: "viewer",
    });
    expect(override.status).toBe(200);
    const initiatives = await api.call(`/api/v1/initiatives/${child}/projects`, contributor.token);
    expect((await initiatives.json()).items).toContainEqual(
      expect.objectContaining({
        id: added,
        access: expect.objectContaining({ role: "viewer", source: "direct" }),
      }),
    );

    expect(
      (
        await api.call(`/api/v1/issues/${item}`, contributor.token, "PATCH", {
          version: 1,
          title: "Viewer change",
        })
      ).status,
    ).toBe(403);
    const revocation = await api.call(
      `${path}/${contributor.id}?version=${version + 2}`,
      admin.token,
      "DELETE",
    );
    expect(revocation.status).toBe(200);
    expect(
      (
        await api.call(`/api/v1/issues/${item}`, contributor.token, "PATCH", {
          version: 1,
          title: "Contributor change",
        })
      ).status,
    ).toBe(200);
    const watching = await stream(person.token, "?project=ACL");
    try {
      const removed = await api.call(
        `${path}/${person.id}?version=${version + 3}`,
        admin.token,
        "DELETE",
      );
      expect(removed.status).toBe(200);
      await watching.through("event: accessChanged\ndata: null\n\n");
      expect((await api.call(`/api/v1/projects/${added}`, person.token)).status).toBe(404);
    } finally {
      await watching.close();
    }
  });

  test("a project-only lead can edit settings but cannot query or change named approvers", async () => {
    const lead = await signIn("Project-only lead");
    const id = await createProject("PLO", child, lead.id);
    const path = `/api/v1/projects/${id}`;
    const initial = await api.call(`${path}/members`, admin.token);
    const { version } = await initial.json();
    const grant = await api.call(`${path}/members/${lead.id}`, admin.token, "PUT", {
      version,
      role: "contributor",
    });
    expect(grant.status).toBe(200);
    expect((await api.call(`${path}/human-approval-candidates`, lead.token)).status).toBe(403);
    const deny = await api.call(path, lead.token, "PUT", {
      version: version + 1,
      name: "Example PLO",
      requireFrontendDesignApproval: true,
      humanApprovalApprovers: { design: contributor.id },
    });
    expect(deny.status).toBe(403);
    const approvers = { design: contributor.id };
    const configured = await api.call(path, admin.token, "PUT", {
      version: version + 1,
      name: "Example PLO",
      requireFrontendDesignApproval: true,
      humanApprovalApprovers: approvers,
    });
    expect(configured.status).toBe(200);
    const current = await configured.json();
    const removeRule = await api.call(path, lead.token, "PUT", {
      version: current.version,
      name: current.name,
      requireFrontendDesignApproval: false,
    });
    expect(removeRule.status).toBe(403);
    const ordinaryEdit = await api.call(path, lead.token, "PUT", {
      version: current.version,
      name: "Renamed by the project lead",
      humanApprovalApprovers: approvers,
    });
    expect(ordinaryEdit.status).toBe(200);
  });
});
