import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { maxImageBytes, maxIssueBytes } from "../src/file-validation";
import type { Attachment, ChatUpload, Image } from "../src/media-contract";
import type { ReferenceCards } from "../src/references";
import { testDatabase } from "./entra-stack";
import { mcpEvidenceFixture } from "./mcp-evidence-fixture";

type File = typeof Attachment.Type;
type Picture = typeof Image.Type;
type Page<T> = { items: T[]; nextCursor: string | null };
type Chunk = File & { offset: number; nextOffset: number | null; base64: string };
type Issue = { id: string; identifier: string };
type Result<T> = {
  isError: boolean;
  structuredContent: T;
  content: { text?: string; data?: string }[];
};

const picture = {
  fileName: "screen.png",
  contentType: "image/png",
  base64:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
};
const notes = {
  fileName: "example.md",
  contentType: "text/markdown",
  base64: Buffer.from("\uFEFF# Status\n").toString("base64"),
};

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`MCP issue media on ${engine}`, () => {
    let api: Awaited<ReturnType<typeof mcpEvidenceFixture>>;
    let admin: string;
    let viewer: string;
    let hidden: string;
    let foreign: string;
    let projectId: string;

    async function json<T>(response: Response, status: number) {
      const body = await response.text();
      expect(response.status, body).toBe(status);
      return JSON.parse(body) as T;
    }

    const request = async <T>(
      path: string,
      status = 200,
      method = "GET",
      body?: unknown,
      token = admin,
    ) => json<T>(await api.call("/api/v1" + path, token, method, body), status);
    const signIn = async (name: string, organisation = "example-issue-media") =>
      (
        await request<{ accessToken: string }>("/auth/dev/token", 200, "POST", {
          email: name + "@example.test",
          organisation,
        })
      ).accessToken;
    const createIssue = (id = projectId, token = admin) =>
      request<Issue>(
        "/issues",
        201,
        "POST",
        {
          projectId: id,
          title: "Inspect a file",
          summary: "Example work",
        },
        token,
      );
    const rpc = (method: string, params: object, token = admin) =>
      api.call("/mcp", token, "POST", { jsonrpc: "2.0", id: 1, method, params });
    const call = (name: string, args: object, token = admin) =>
      rpc("tools/call", { name: "subspace_" + name, arguments: args }, token);
    async function tool<T>(name: string, args: object, token = admin) {
      return (await json<{ result: Result<T> }>(await call(name, args, token), 200)).result;
    }
    async function value<T>(name: string, args: object, token = admin) {
      const result = await tool<T>(name, args, token);
      expect(result.isError, result.content[0]?.text).toBe(false);
      return result.structuredContent;
    }
    async function changed(name: string, args: object, expected = true) {
      expect(await tool(name, args)).toMatchObject({
        isError: false,
        content: [{ text: String(expected) }],
      });
    }
    async function refusal(name: string, args: object, status: number, token = admin) {
      expect(await tool(name, args, token)).toMatchObject({
        isError: true,
        structuredContent: { status },
      });
    }
    const file = (issue: string) => value<File>("create_attachment", { issue, ...notes });
    const image = (issue: string) => value<Picture>("upload_issue_image", { issue, ...picture });
    const project = (key: string, initiativeId: string, token = admin) =>
      request<{ id: string }>(
        "/projects",
        201,
        "POST",
        {
          key,
          name: "Example " + key,
          initiativeId,
        },
        token,
      );

    beforeAll(async () => {
      api = await mcpEvidenceFixture(engine);
      admin = await signIn("owner");
      viewer = await signIn("viewer");
      hidden = await signIn("hidden");
      foreign = await signIn("other", "outside-issue-media");
      const { userId } = await request<{ userId: string }>("/me", 200, "GET", undefined, viewer);
      const initiative = (await request<Page<{ id: string }>>("/me/initiatives")).items[0]!;
      projectId = (await project("MED", initiative.id)).id;
      await api.execute(
        "update organisations set initiative_access_mode = 'scoped' where id = (select organisation_id from users where id = $1)",
        userId,
      );
      await request(`/projects/${projectId}/members/${userId}`, 200, "PUT", {
        role: "viewer",
        version: 1,
      });
    }, 60_000);

    afterAll(async () => api?.close());

    test("advertises file and image actions alongside the existing inspection tools", async () => {
      const { result } = await json<{ result: { tools: { name: string; annotations: object }[] } }>(
        await rpc("tools/list", {}),
        200,
      );
      for (const [name, maxLength] of [
        ["subspace_create_project_attachment", 13_333_336],
        ["subspace_create_attachment", 13_333_336],
        ["subspace_import_teams_attachment", 13_333_336],
        ["subspace_upload_issue_image", 13_981_016],
      ] as const) {
        expect(result.tools.find((tool) => tool.name === name)).toMatchObject({
          inputSchema: { properties: { base64: { maxLength } } },
        });
      }
      const hints = new Map(result.tools.map(({ name, annotations }) => [name, annotations]));
      for (const name of [
        "list_attachments",
        "read_attachment",
        "view_image",
        "read_text_page",
        "resolve",
      ])
        expect(hints.get("subspace_" + name)).toMatchObject({ readOnlyHint: true });
      for (const name of [
        "create_attachment",
        "import_teams_attachment",
        "upload_issue_image",
        "remove_attachment",
        "restore_attachment",
        "delete_attachment",
        "delete_issue_image",
      ])
        expect(hints.get("subspace_" + name)).toMatchObject({ readOnlyHint: false });
    });

    test("resolves chat cards in order without revealing inaccessible uploads", async () => {
      const { id } = await createIssue();
      const { mediaId } = await file(id);
      const upload = await value<typeof ChatUpload.Type>("share_attachment", {
        mediaId,
        uploadId: crypto.randomUUID(),
      });
      const { reference } = upload;
      const args = { references: [reference, "unknown", reference] };
      const cards = await value<typeof ReferenceCards.Type>("resolve", args, viewer);
      expect(cards).toEqual(await request("/resolve", 200, "POST", args, viewer));
      const available = { kind: "chatUpload", reference, status: "available", upload } as const;
      const missing = { kind: "chatUpload", reference, status: "missing", upload: null } as const;
      expect(cards.items).toEqual([available, { ...missing, reference: "unknown" }, available]);
      for (const token of [hidden, foreign]) {
        expect(await value("resolve", { references: [reference] }, token)).toEqual({
          items: [missing],
        });
      }
      expect(await value("get_chat_upload", { reference }, viewer)).toEqual(upload);
    });

    test("resolves visible pull requests and uploads in one ordered response", async () => {
      const initiative = (await request<Page<{ id: string }>>("/me/initiatives")).items[0]!;
      const outside = (
        await request<Page<{ id: string }>>("/me/initiatives", 200, "GET", undefined, foreign)
      ).items[0]!;
      const visibleIssue = await createIssue();
      const hiddenIssue = await createIssue((await project("HIDDEN", initiative.id)).id);
      const outsideIssue = await createIssue(
        (await project("OUTSIDE", outside.id, foreign)).id,
        foreign,
      );
      const { mediaId } = await file(visibleIssue.id);
      const upload = await value<typeof ChatUpload.Type>("share_attachment", {
        mediaId,
        uploadId: crypto.randomUUID(),
      });

      const repository = "example/widget";
      const head = "b".repeat(40);
      const old = "a".repeat(40);
      const updatedAt = "2026-01-02T03:04:05.000Z";
      const observedAt = "2026-01-02T04:05:06.000Z";
      const timestamp = (date: string) => (engine === "sqlite" ? Date.parse(date) : date);
      async function pull(issueId: string, number: number, active = true, repo = repository) {
        const id = crypto.randomUUID();
        await api.execute(
          `insert into github_pull_requests
            (id, organisation_id, repository, number, title, author_login, state, is_draft,
            head_branch, head_sha, base_branch, github_updated_at, last_observed_at)
          select $1, organisation_id, $2, $3, 'Example change', 'contributor', 'open', true,
            'feature', $4, 'main', $5, $6 from issues where id = $7`,
          id,
          repo,
          number,
          head,
          timestamp(updatedAt),
          timestamp(observedAt),
          issueId,
        );
        await api.execute(
          `insert into issue_pull_request_links
            (organisation_id, issue_id, pull_request_id, kind, sources, active)
          select organisation_id, id, $1, 'mentions', '["body"]', ${active ? "true" : "false"}
          from issues where id = $2`,
          id,
          issueId,
        );
      }
      for (const id of [visibleIssue.id, hiddenIssue.id, outsideIssue.id]) {
        await api.execute(
          `insert into project_repositories (organisation_id, project_id, repository)
          select organisation_id, project_id, $1 from issues where id = $2`,
          repository,
          id,
        );
      }
      for (const number of [1, 2, 3, 4, 5]) await pull(visibleIssue.id, number);
      await pull(hiddenIssue.id, 6);
      await pull(visibleIssue.id, 7, false);
      await pull(outsideIssue.id, 8);
      await pull(visibleIssue.id, 9, true, "example/unmapped");
      await api.execute(
        `insert into issue_pull_request_links
          (organisation_id, issue_id, pull_request_id, kind, sources)
        select p.organisation_id, $1, p.id, 'mentions', '["body"]'
        from github_pull_requests p where p.repository = $2 and p.number = 1`,
        (await createIssue()).id,
        repository,
      );
      async function review(
        number: number,
        login: string,
        sha: string,
        verdict: string,
        order: number,
      ) {
        await api.execute(
          `insert into github_pull_reviews
            (organisation_id, repository, number, login, head_sha, verdict, submitted_at, review_id, observed_at)
          select organisation_id, $1, $2, $3, $4, $5, $6, $7, 0 from issues where id = $8`,
          repository,
          number,
          login,
          sha,
          verdict,
          `2026-01-02T05:00:0${order}.000Z`,
          String(order).padStart(20, "0"),
          visibleIssue.id,
        );
      }
      await review(1, "reviewer", old, "changes_requested", 1);
      await review(1, "reviewer", head, "approved", 2);
      await review(2, "first", head, "approved", 1);
      await review(2, "second", old, "changes_requested", 2);
      await review(3, "reviewer", old, "approved", 1);
      await review(4, "reviewer", head, "approved", 1);
      await review(4, "reviewer", old, "dismissed", 2);

      const refs = [
        "example/widget#1",
        upload.reference,
        "EXAMPLE/WIDGET#2",
        "Example/Widget#3",
        "Example/Widget#4",
        "Example/Widget#5",
        "Example/Widget#6",
        "Example/Widget#7",
        "Example/Widget#8",
        "example/unmapped#9",
        "Example/Widget#10",
        "Example/Widget#2147483648",
        "owner/name#0",
        "example/widget#1",
        upload.reference,
      ];
      const args = { references: refs };
      const card = (reference: string, number: number, review: string | null) => ({
        reference,
        kind: "pullRequest",
        status: "available",
        pullRequest: {
          repository,
          number,
          url: `https://github.com/${repository}/pull/${number}`,
          title: "Example change",
          authorLogin: "contributor",
          state: "open",
          isDraft: true,
          headBranch: "feature",
          baseBranch: "main",
          review,
          githubUpdatedAt: updatedAt,
          lastObservedAt: observedAt,
        },
      });
      const uploadCard = {
        reference: upload.reference,
        kind: "chatUpload",
        status: "available",
        upload,
      };
      const cards = await request("/resolve", 200, "POST", args, viewer);
      expect(cards).toEqual({
        items: [
          card(refs[0]!, 1, "approved"),
          uploadCard,
          card(refs[2]!, 2, "changesRequested"),
          card(refs[3]!, 3, null),
          card(refs[4]!, 4, null),
          card(refs[5]!, 5, null),
          ...refs.slice(6, 12).map((reference) => ({
            reference,
            kind: "pullRequest",
            status: "missing",
            pullRequest: null,
          })),
          { reference: "owner/name#0", kind: "chatUpload", status: "missing", upload: null },
          card(refs[0]!, 1, "approved"),
          uploadCard,
        ],
      });
      expect(await value("resolve", args, viewer)).toEqual(cards);
    });

    test("enforces the same reference bounds as REST", async () => {
      const references = Array.from({ length: 50 }, () => "x".repeat(160));
      const cards = await value<typeof ReferenceCards.Type>("resolve", { references });
      expect(cards.items).toHaveLength(50);
      for (const invalid of [[], [...references, "extra"], ["x".repeat(161)], [1]]) {
        await refusal("resolve", { references: invalid }, 400);
        expect(
          (await api.call("/api/v1/resolve", admin, "POST", { references: invalid })).status,
        ).toBe(400);
      }
    });

    test("reuses retries through issue aliases and matches REST lists and original bytes", async () => {
      const { identifier: issue, id } = await createIssue();
      await api.execute(
        "insert into issue_identifier_aliases (organisation_id,identifier,issue_id) select organisation_id,'OLD-46',id from issues where id=$1",
        id,
      );
      const attachment = await file("old-46");
      const uploaded = await image(id);
      expect(await file(issue)).toEqual(attachment);
      expect(await image(issue)).toEqual(uploaded);
      expect(attachment.markdownReference).toBe("subspace-media:" + attachment.mediaId);
      expect(uploaded.markdownReference).toBe("subspace-media:" + uploaded.id);
      const all = await value<Page<File>>("list_attachments", { issue }, viewer);
      expect(all.items.map((row) => row.mediaId).sort()).toEqual(
        [attachment.mediaId, uploaded.id].sort(),
      );
      for (const [kind, path] of [
        ["file", "attachments"],
        ["image", "images"],
      ]) {
        expect(await value("list_attachments", { issue, kind })).toEqual(
          await request(`/issues/${id}/${path}`),
        );
      }
      const first = await value<Page<File>>("list_attachments", { issue, limit: 1 });
      expect(first.nextCursor).toBeString();
      const next = await value<Page<File>>("list_attachments", {
        issue: id,
        cursor: first.nextCursor,
      });
      expect([...first.items, ...next.items]).toEqual(all.items);
      await refusal("list_attachments", { issue, kind: "file", cursor: first.nextCursor }, 400);
      for (const [mediaId, source] of [
        [attachment.mediaId, notes],
        [uploaded.id, picture],
      ] as const) {
        const chunk = await value<Chunk>("read_attachment", { mediaId }, viewer);
        expect(chunk).toMatchObject({ base64: source.base64, offset: 0, nextOffset: null });
        const response = await api.call(chunk.url, viewer);
        expect(Buffer.from(await response.arrayBuffer()).toString("base64")).toBe(chunk.base64);
      }
      expect(
        (await tool("view_image", { kind: "attachment", reference: uploaded.id })).content[0]?.data,
      ).toBe(picture.base64);
      expect(
        await value("read_text_page", { kind: "attachment", reference: attachment.mediaId }),
      ).toMatchObject({ text: "\uFEFF# Status\n" });
    });

    test("pages exact bytes across a UTF-8 character and refuses invalid offsets", async () => {
      const { id: issue } = await createIssue();
      const bytes = Buffer.from("x".repeat(32_767) + "🐚");
      const { mediaId } = await value<File>("create_attachment", {
        issue,
        ...notes,
        base64: bytes.toString("base64"),
      });
      const first = await value<Chunk>("read_attachment", { mediaId });
      expect(first.nextOffset).toBe(32_768);
      const last = await value<Chunk>("read_attachment", { mediaId, offset: first.nextOffset });
      expect(last.nextOffset).toBeNull();
      expect(
        Buffer.concat([Buffer.from(first.base64, "base64"), Buffer.from(last.base64, "base64")]),
      ).toEqual(bytes);
      for (const offset of [-1, 0.5, bytes.length + 1])
        await refusal("read_attachment", { mediaId, offset }, 400);
    });

    test("removes, restores and deletes only the intended kind and audits each change once", async () => {
      const { id: issue } = await createIssue();
      const { mediaId } = await file(issue);
      const photo = { mediaId: (await image(issue)).id };
      await file(issue);
      await refusal("delete_issue_image", { mediaId }, 404);
      await refusal("remove_attachment", photo, 404);
      await refusal("delete_attachment", photo, 404);
      await changed("remove_attachment", { mediaId });
      await changed("remove_attachment", { mediaId }, false);
      await refusal("read_attachment", { mediaId }, 404);
      expect((await api.call("/api/v1/issues/attachments/" + mediaId, admin)).status).toBe(404);
      const removed = await value<Page<File>>("list_attachments", { issue, kind: "removed" });
      expect(removed).toEqual(await request(`/issues/${issue}/attachments/removed`));
      expect(removed.items.map((row) => row.mediaId)).toEqual([mediaId]);
      await refusal("restore_attachment", { issue: (await createIssue()).id, mediaId }, 404);
      await changed("restore_attachment", { issue, mediaId });
      await changed("restore_attachment", { issue, mediaId }, false);
      expect(await value("read_attachment", { mediaId })).toMatchObject({ base64: notes.base64 });
      await changed("delete_attachment", { mediaId });
      await changed("delete_attachment", { mediaId }, false);
      await refusal("restore_attachment", { issue, mediaId }, 404);
      await changed("delete_issue_image", photo);
      await changed("delete_issue_image", photo, false);
      await refusal("read_attachment", photo, 404);
      const audit = await request<Page<{ action: string; source: string; projectId: string }>>(
        "/audit?entityType=IssueAttachment&entityId=" + mediaId,
      );
      expect(audit.items.map((item) => item.action).sort()).toEqual([
        "issue.attachmentAdded",
        "issue.attachmentDeleted",
        "issue.attachmentRemoved",
        "issue.attachmentRestored",
      ]);
      expect(
        audit.items.every((item) => item.source === "mcp" && item.projectId === projectId),
      ).toBe(true);
    });

    test("refuses hidden, missing, wrong-scope and read-only writes", async () => {
      const { id: issue } = await createIssue();
      const { mediaId } = await file(issue);
      await refusal("read_attachment", { mediaId: crypto.randomUUID() }, 404);
      await refusal("create_attachment", { issue: "MED-99999", ...notes }, 404);
      for (const token of [hidden, foreign]) {
        await refusal("read_attachment", { mediaId }, 404, token);
        await refusal("list_attachments", { issue }, 404, token);
        await refusal("list_attachments", { issue, kind: "removed" }, 404, token);
      }
      for (const token of [viewer, hidden, foreign]) {
        const status = token === viewer ? 403 : 404;
        await refusal("create_attachment", { issue, ...notes }, status, token);
        await refusal("upload_issue_image", { issue, ...picture }, status, token);
        await refusal("remove_attachment", { mediaId }, status, token);
        await refusal("delete_attachment", { mediaId }, status, token);
        await refusal("restore_attachment", { issue, mediaId }, status, token);
      }
      const projectFile = await value<{ id: string }>("create_project_attachment", {
        project: projectId,
        ...notes,
      });
      await refusal("read_attachment", { mediaId: projectFile.id }, 404);
      await refusal("delete_attachment", { mediaId: projectFile.id }, 404);
    });

    test("attributes REST and MCP changes to the same attachment without duplicate audit entries", async () => {
      const { id: issue } = await createIssue();
      const { mediaId } = await file(issue);
      await request(`/issues/attachments/${mediaId}/remove`, 200, "POST", {});
      await changed("remove_attachment", { mediaId }, false);
      await changed("delete_attachment", { mediaId });
      const audit = await request<Page<{ action: string; source: string }>>(
        "/audit?entityType=IssueAttachment&entityId=" + mediaId,
      );
      expect(audit.items.map((row) => row.action + " " + row.source).sort()).toEqual([
        "issue.attachmentAdded mcp",
        "issue.attachmentDeleted mcp",
        "issue.attachmentRemoved rest",
      ]);
    });

    test("protects linked files and images, including historical reference forms", async () => {
      const { id: issue } = await createIssue();
      const { mediaId, markdownReference } = await file(issue);
      const uploaded = await image(issue);
      await request(`/issues/${issue}/comments`, 201, "POST", {
        body: `[Report](${markdownReference}) ![Screen](nett-media:${uploaded.id})`,
      });
      const files = await value<Page<File>>("list_attachments", { issue, kind: "file" });
      expect(files.items[0]?.removal).toBe("linked");
      await refusal("remove_attachment", { mediaId }, 409);
      await refusal("delete_attachment", { mediaId }, 409);
      await refusal("delete_issue_image", { mediaId: uploaded.id }, 409);
    });

    test("prevents changes after issue or project archive", async () => {
      const initiative = (await request<Page<{ id: string }>>("/me/initiatives")).items[0]!;
      for (const kind of ["issue", "project"]) {
        const target = kind === "issue" ? projectId : (await project("ARC", initiative.id)).id;
        const { id: issue } = await createIssue(target);
        const { mediaId } = await file(issue);
        const photo = await image(issue);
        const other = await value<File>("create_attachment", {
          issue,
          ...notes,
          fileName: "draft.md",
        });
        await changed("remove_attachment", { mediaId });
        await request(
          kind === "issue" ? `/issues/${issue}/archive` : `/projects/${target}/archive`,
          200,
          "POST",
          {},
        );
        const files = await value<Page<File>>("list_attachments", { issue, kind: "file" });
        expect(files.items[0]?.removal).toBe("archived");
        expect(await tool("remove_attachment", { mediaId: other.mediaId })).toMatchObject({
          isError: true,
          structuredContent: {
            status: 409,
            detail:
              kind === "project"
                ? "Unarchive the project before deleting issue files."
                : "Unarchive the issue before deleting its files.",
          },
        });
        await refusal("create_attachment", { issue, ...notes }, 409);
        await refusal("upload_issue_image", { issue, ...picture }, 409);
        await refusal("delete_attachment", { mediaId }, 409);
        await refusal("restore_attachment", { issue, mediaId }, 409);
        await refusal("delete_issue_image", { mediaId: photo.id }, 409);
      }
    });

    test("checks content, encoding and file type before reserving bytes", async () => {
      const { id: issue } = await createIssue();
      const before = await api.blobNames();
      for (const input of [
        { ...notes, base64: "YR==" },
        { ...notes, fileName: "../file.md" },
        { ...notes, fileName: "index.html" },
        { ...picture, base64: notes.base64 },
      ])
        await refusal("create_attachment", { issue, ...input }, 400);
      await refusal("upload_issue_image", { issue, ...notes }, 400);
      await refusal("upload_issue_image", { issue, ...picture, base64: notes.base64 }, 400);
      expect(await api.blobNames()).toEqual(before);
    });

    test("chat uploads accept 25,000,000 bytes and bound the rest of the request", async () => {
      const bytes = Buffer.alloc(25_000_001, 65);
      const input = {
        ...notes,
        uploadId: crypto.randomUUID(),
        base64: bytes.subarray(0, 25_000_000).toString("base64"),
      };
      const upload = await value<typeof ChatUpload.Type>("create_chat_upload", input);
      expect(upload.sizeBytes).toBe(25_000_000);
      expect(await value("create_chat_upload", input)).toEqual(upload);
      // One extra byte still fits in the same padded base64 length.
      await refusal(
        "create_chat_upload",
        { ...input, uploadId: crypto.randomUUID(), base64: bytes.toString("base64") },
        400,
      );
      expect(
        (await call("create_chat_upload", { ...input, base64: "AAAA" + input.base64 })).status,
      ).toBe(413);
      expect(
        (
          await call("create_chat_upload", {
            ...input,
            base64: input.base64.slice(0, 360_000),
            extra: "x".repeat(256_000),
          })
        ).status,
      ).toBe(413);
    }, 45_000);

    test("bounds large issue uploads, including the decoded size and metadata", async () => {
      const { id: issue } = await createIssue();
      const bytes = Buffer.alloc(maxImageBytes + 1, 65);
      const file = bytes.subarray(0, maxIssueBytes).toString("base64");
      expect(await value("create_attachment", { issue, ...notes, base64: file })).toMatchObject({
        sizeBytes: maxIssueBytes,
      });
      await refusal(
        "create_attachment",
        { issue, ...notes, base64: bytes.subarray(0, maxIssueBytes + 1).toString("base64") },
        400,
      );
      bytes.write("GIF89a");
      bytes[maxImageBytes - 1] = 0x3b;
      bytes[maxImageBytes] = 0x3b;
      const large = {
        issue,
        fileName: "preview.gif",
        contentType: "image/gif",
        base64: bytes.subarray(0, maxImageBytes).toString("base64"),
      };
      const image = await value<Picture>("upload_issue_image", large);
      expect(image.sizeBytes).toBe(maxImageBytes);
      await refusal("view_image", { kind: "attachment", reference: image.id }, 400);
      await refusal("upload_issue_image", { ...large, base64: bytes.toString("base64") }, 400);
      expect((await call("create_attachment", large)).status).toBe(413);
      expect(
        (await call("create_project_attachment", { project: projectId, ...large })).status,
      ).toBe(413);
      const extra = Buffer.alloc(270_000, 65).toString("base64");
      expect(
        (await call("upload_issue_image", { ...large, extra: "x".repeat(30_000) })).status,
      ).toBe(413);
      expect((await call("create_attachment", { issue, ...notes, extra })).status).toBe(413);
      expect(
        (await call("upload_issue_image", { issue, ...picture, base64: extra, extra })).status,
      ).toBe(413);
    }, 30_000);
  });
}
