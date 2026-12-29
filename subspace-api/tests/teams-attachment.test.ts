import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID, sign } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storage } from "../src/storage";
import { agentKey, agentToken } from "./certificates";
import { chatLinksFixture } from "./chat-links-fixture";
import { testDatabase } from "./entra-stack";

const audience = "https://api.example.com";
const picture = {
  fileName: "screen.png",
  contentType: "image/png",
  base64:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
};
const notes = {
  fileName: "notes.md",
  contentType: "text/markdown",
  base64: Buffer.from("# Notes").toString("base64"),
};
const digest = (file: typeof notes) =>
  createHash("sha256").update(Buffer.from(file.base64, "base64")).digest("hex");

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(
    `Teams issue imports on ${engine}`,
    () => {
      const key = agentKey("p256");
      let f: Awaited<ReturnType<typeof chatLinksFixture>>;
      let directory: string;
      const binding = (enabled: boolean) =>
        f.call(200, f.admin, "/project-chat/teams/bindings/" + f.userId, "PUT", { enabled });

      beforeAll(async () => {
        directory = await mkdtemp(join(tmpdir(), "teams-attachments-"));
        f = await chatLinksFixture(engine, {
          audience,
          store: storage({ STORAGE_PATH: directory }),
        });
        await f.call(201, f.admin, `/agents/${f.officerId}/credentials`, "POST", {
          certificate: key.certificate,
          scopes: ["api"],
        });
        await binding(true);
      }, 60_000);

      afterAll(async () => {
        await f?.close();
        if (directory) await rm(directory, { force: true, recursive: true });
      });

      async function createIssue(projectId = f.projectId): Promise<string> {
        return (
          await f.call(201, f.admin, "/issues", "POST", {
            projectId,
            title: "Inspect a file",
            summary: "Check Teams imports.",
          })
        ).id;
      }

      function signed(
        issue: string,
        file = notes,
        overrides: object = {},
        route: (typeof f.routes)[0] = f.routes[1],
      ) {
        const {
          id: routeId,
          generation,
          appId,
          tenantId,
          conversationId,
          conversationKind,
        } = route;
        const { fileName, contentType } = file;
        const bytes = Buffer.from(
          JSON.stringify({
            audience: "subspace:project-chat:v1",
            routeId,
            generation,
            appId,
            tenantId,
            conversationId,
            conversationKind,
            actorId: f.teams.actorId,
            requestId: randomUUID(),
            observedAt: Math.floor(Date.now() / 1000),
            sourceAt: Date.now(),
            purpose: "importTeamsAttachment",
            action: "importTeamsAttachment",
            input: { issue, fileName, contentType, sha256: digest(file) },
            ...overrides,
          }),
        );
        return {
          issue,
          ...file,
          routeId,
          payload: bytes.toString("base64"),
          signature: sign("sha256", bytes, {
            key: f.privateKey,
            dsaEncoding: "ieee-p1363",
          }).toString("base64"),
        };
      }

      async function tool(args: object, token?: string, name = "import_teams_attachment") {
        const response = await f.api.call(
          "/mcp",
          token ?? (await agentToken(key, audience)),
          "POST",
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "subspace_" + name, arguments: args },
          },
        );
        expect(response.status).toBe(200);
        return (
          (await response.json()) as {
            result: {
              isError: boolean;
              structuredContent: { mediaId: string };
              content: { text?: string }[];
            };
          }
        ).result;
      }

      async function refused(args: object, status = 403, token?: string) {
        expect(await tool(args, token)).toMatchObject({
          isError: true,
          structuredContent: { status },
        });
      }

      async function audit(mediaId: string) {
        return (
          await f.call(200, f.admin, "/audit?entityType=IssueAttachment&entityId=" + mediaId, "GET")
        ).items;
      }

      for (const [kind, file] of [
        ["file", notes],
        ["image", picture],
      ] as const) {
        test(`imports a verified ${kind} and records the Teams source`, async () => {
          const issue = await createIssue();
          const proof = signed(issue, file, {}, kind === "image" ? f.group : f.routes[1]);
          const result = await tool(proof);
          expect(result.isError, result.content[0]?.text).toBe(false);
          const { mediaId } = result.structuredContent;
          expect(result.structuredContent).toMatchObject({
            fileName: file.fileName,
            sizeBytes: Buffer.from(file.base64, "base64").length,
            sha256: digest(file),
          });
          expect(await tool({ mediaId }, f.admin, "read_attachment")).toMatchObject({
            isError: false,
            structuredContent: { base64: file.base64 },
          });
          expect(await tool(proof)).toMatchObject({
            isError: false,
            structuredContent: { mediaId },
          });
          expect(await audit(mediaId)).toMatchObject([
            {
              action: "issue.attachmentAdded",
              actorId: f.officerId,
              actorRank: "rearAdmiral",
              source: "mcp",
              changes: {
                issueId: issue,
                kind,
                source: "teams",
                sourceUserId: f.userId,
                sourceRequestHash: expect.stringMatching(/^[0-9a-f]{64}$/),
              },
            },
          ]);
        });
      }

      test("keeps ordinary issue uploads independent of the Teams source", async () => {
        const issue = await createIssue();
        const result = await tool({ issue, ...notes }, f.admin, "create_attachment");
        expect(result.isError).toBe(false);
        const [entry] = await audit(result.structuredContent.mediaId);
        expect(entry.actorId).toBe(f.adminId);
        expect(entry.changes.source).not.toBe("teams");
      });

      test("refuses a signed captain from the same fleet", async () => {
        const captain = agentKey("ed25519");
        const ship = "Example ship";
        await f.call(201, f.admin, `/fleets/${f.fleetId}/ships`, "POST", {
          name: ship,
          channel: "#example",
        });
        const { userId } = await f.call(201, f.admin, "/agents", "POST", {
          name: "Example-captain",
          rank: "captain",
          fleet: "test",
          ship,
          defaultModel: "example-model",
          serviceTokenClientId: randomUUID(),
        });
        await f.call(201, f.admin, `/agents/${userId}/credentials`, "POST", {
          certificate: captain.certificate,
          scopes: ["api"],
        });
        await refused(signed(await createIssue()), 403, await agentToken(captain, audience));
      });

      test("concurrent deliveries publish a single attachment", async () => {
        const proof = signed(await createIssue());
        const results = await Promise.all([tool(proof), tool(proof)]);
        const retry = await tool(proof);
        expect(retry.isError).toBe(false);
        const { mediaId } = retry.structuredContent;
        expect(results.some((result) => !result.isError)).toBe(true);
        for (const result of results) {
          expect(result.structuredContent).toMatchObject(
            result.isError ? { status: 409 } : { mediaId },
          );
        }
        expect(await audit(mediaId)).toHaveLength(1);
      });

      test("rejects a second destination for the same Teams request", async () => {
        const event = { requestId: randomUUID(), sourceAt: Date.now() };
        const issue = await createIssue();
        const other = await createIssue();
        expect((await tool(signed(issue, notes, event))).isError).toBe(false);
        await refused(signed(other, notes, event), 409);
      });

      test("requires a signed rear admiral, fresh Teams proof and exact content", async () => {
        const issue = await createIssue();
        const before = await readdir(directory);
        await refused(signed(issue), 403, f.admin);
        await refused(signed(issue), 403, await f.officerSignIn());
        await refused(signed(issue, notes, { generation: randomUUID() }));
        await refused({ ...signed(issue), signature: signed(issue).signature });
        await refused(signed(issue, notes, { sourceAt: 0 }));
        const { fileName, contentType } = notes;
        await refused(
          signed(issue, notes, { input: { issue, fileName, contentType, sha256: "bad" } }),
        );
        await refused(signed(issue, notes, { actorId: "U1" }, f.routes[0]));
        await refused({ ...signed(issue), fileName: "changed.md" });
        await refused({ ...signed(issue), base64: Buffer.from("changed").toString("base64") });
        await refused({ ...signed(issue), issue: await createIssue() });
        expect(await readdir(directory)).toEqual(before);
      });

      test("checks the issue project and current sender link", async () => {
        const { id } = await f.call(201, f.admin, "/projects", "POST", {
          key: "ALT",
          name: "Elsewhere",
          initiativeId: f.initiativeId,
        });
        await refused(signed(await createIssue(id)));
        const proof = signed(await createIssue());
        await binding(false);
        try {
          await refused(proof);
        } finally {
          await binding(true);
        }
      });

      test("requires current sender write access even with a valid link", async () => {
        const proof = signed(await createIssue());
        await f.execute("update organisations set initiative_access_mode='scoped'");
        await f.execute(
          "update initiative_memberships set role='viewer' where user_id=$1",
          f.userId,
        );
        try {
          await refused(proof);
        } finally {
          await f.execute(
            "update initiative_memberships set role='contributor' where user_id=$1",
            f.userId,
          );
          await f.execute("update organisations set initiative_access_mode='organisation'");
        }
      });

      test("uses the current route generation for attachment proofs", async () => {
        const route = {
          ...f.routes[1],
          id: undefined,
          generation: undefined,
          conversationId: randomUUID(),
        };
        const added = await f.call(200, f.admin, "/project-chat/routes", "POST", route);
        const issue = await createIssue();
        const old = signed(issue, notes, {}, added);
        const updated = await f.call(200, f.admin, "/project-chat/routes/" + added.id, "PUT", {
          previousGeneration: added.generation,
          route,
        });
        await refused(old);
        expect((await tool(signed(issue, notes, {}, updated))).isError).toBe(false);
      });

      test("checks signed files and image bytes before storage", async () => {
        const issue = await createIssue();
        const before = await readdir(directory);
        await refused(signed(issue, { ...picture, base64: notes.base64 }), 400);
        await refused(signed(issue, { ...notes, fileName: "../notes.md" }), 400);
        await f.call(200, f.admin, `/issues/${issue}/archive`, "POST", {});
        await refused(signed(issue), 409);
        expect(await readdir(directory)).toEqual(before);
      });
    },
  );
}
