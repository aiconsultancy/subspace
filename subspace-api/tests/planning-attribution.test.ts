import { expect, test } from "bun:test";
import { crewFixture } from "./crew-fixture";
import { testDatabase } from "./entra-stack";
import { mcpEvidenceFixture } from "./mcp-evidence-fixture";

type RecordId = { id: string; version: number };
const relayedCrew = { name: "Editor", model: "Example 1" };

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `Planning audit keeps the authenticated officer and relayed crew on ${engine}`,
    async () => {
      const api = await mcpEvidenceFixture(engine);
      try {
        const { admin, captain, crew, request, tool } = await crewFixture(api);
        const { userId } = await request<{ userId: string }>(captain, "GET", "/api/v1/me");
        const project = "PLN";
        const { id: projectId, version } = await request<RecordId>(
          admin,
          "POST",
          "/api/v1/projects",
          { key: project, name: "Planning" },
          201,
        );
        const base = "/api/v1/projects/" + project;
        const settings = {
          version,
          enabled: true,
          startDay: "monday",
          lengthWeeks: 2,
          cyclesAhead: 2,
          carryOver: true,
        };
        await request(admin, "PUT", base + "/cycle-settings", { ...settings, relayedCrew }, 400);
        await request(
          admin,
          "PUT",
          base + "/initiative",
          { version, initiativeId: null, relayedCrew },
          400,
        );
        await request(
          admin,
          "PUT",
          base + "/repositories",
          { version, repositories: [], relayedCrew },
          400,
        );
        const { version: _version, ...cycleSettings } = settings;
        const schedule = {
          project: { id: projectId, key: project, version: version + 1, cycleSettings },
          changes: {
            cyclesCreated: expect.any(Number),
            cyclesRemoved: expect.any(Number),
            cyclesRedated: expect.any(Number),
            issuesReleased: expect.any(Number),
          },
        };
        expect(await tool(admin, "update_cycle_settings", { project, ...settings })).toEqual(
          schedule,
        );
        expect(await tool(captain, "reconcile_cycles", { project })).toEqual(schedule);
        const cycles = await request<{ items: RecordId[]; nextCursor: string; total: number }>(
          admin,
          "GET",
          "/api/v1/issue-cycles?limit=1&state=upcoming&project=" + project,
        );
        expect(cycles.total).toBe(2);
        expect(typeof cycles.nextCursor).toBe("string");
        const next = await tool(admin, "list_cycles", {
          project,
          limit: 1,
          state: "upcoming",
          cursor: cycles.nextCursor,
        });
        expect(next).toMatchObject({ total: 2, nextCursor: null, items: [{ state: "upcoming" }] });
        const { id: issue } = await request<RecordId>(
          admin,
          "POST",
          "/api/v1/issues",
          { projectId, title: "Deliver", summary: "Check the build" },
          201,
        );
        expect(
          await tool(captain, "add_issues_to_cycle", {
            cycleId: cycles.items[0]!.id,
            issues: [issue],
            relayedCrew,
          }),
        ).toEqual({
          cycle: {
            id: cycles.items[0]!.id,
            projectId,
            number: expect.any(Number),
            state: "upcoming",
          },
          added: 1,
          skipped: [],
          skippedCount: 0,
        });
        const activity = await request<{ items: { kind: string; data: unknown }[] }>(
          admin,
          "GET",
          "/api/v1/issues/" + issue + "/activity",
        );
        expect(activity.items.find((row) => row.kind === "issue.changed")?.data).toMatchObject({
          fields: ["cycleId"],
          cycleId: cycles.items[0]!.id,
          relayedCrew,
        });
        const milestone = { name: "Release", relayedCrew };
        await request(admin, "POST", base + "/milestones", milestone, 400);
        await request(crew, "POST", base + "/milestones", milestone, 400);
        const { id: milestoneId } = await request<RecordId>(
          captain,
          "POST",
          base + "/milestones",
          milestone,
          201,
        );
        await request(
          captain,
          "PATCH",
          base + "/milestones/" + milestoneId,
          { version: 1, relayedCrew },
          400,
        );
        await tool(captain, "update_milestone", {
          project,
          milestoneId,
          version: 1,
          name: "Published",
          relayedCrew,
        });
        await tool(captain, "delete_milestone", { project, milestoneId, version: 2, relayedCrew });
        const update = { body: "All done.", health: "onTrack", relayedCrew };
        expect(
          await tool(admin, "create_project_update", { project, ...update }, true),
        ).toMatchObject({ status: 400 });
        const {
          update: { id: updateId },
        } = await tool<{ update: RecordId }>(captain, "create_project_update", {
          project,
          ...update,
        });
        await request(captain, "PATCH", base + "/updates/" + updateId, {
          version: 1,
          body: "Ready.",
          relayedCrew,
        });
        await tool(captain, "delete_project_update", {
          project,
          updateId,
          version: 2,
          relayedCrew,
        });
        const initiative = { ownerId: userId, name: "Planning" };
        await request(admin, "POST", "/api/v1/initiatives", { ...initiative, relayedCrew }, 400);
        const { id: initiativeId } = await request<RecordId>(
          admin,
          "POST",
          "/api/v1/initiatives",
          initiative,
          201,
        );
        await request(captain, "PATCH", "/api/v1/initiatives/" + initiativeId, {
          version: 1,
          name: "Delivery",
          relayedCrew,
        });
        await tool(captain, "archive_initiative", { initiativeId, version: 2, relayedCrew });
        await tool(captain, "unarchive_initiative", { initiativeId, version: 3, relayedCrew });
        const { items } = await request<{ items: { action: string; source: string }[] }>(
          admin,
          "GET",
          "/api/v1/audit?actorId=" + userId,
        );
        for (const [action, source] of [
          ["cycleIssuesAdded", "mcp"],
          ["milestoneCreated", "rest"],
          ["milestoneUpdated", "mcp"],
          ["milestoneDeleted", "mcp"],
          ["projectUpdateCreated", "mcp"],
          ["projectUpdateUpdated", "rest"],
          ["projectUpdateDeleted", "mcp"],
          ["initiative.updated", "rest"],
          ["initiative.updated", "mcp"],
        ])
          expect(items.find((row) => row.action === action && row.source === source)).toMatchObject(
            {
              actorId: userId,
              actorRank: "captain",
              relayedCrewName: relayedCrew.name,
              relayedCrewModel: relayedCrew.model,
            },
          );
        expect(items.filter((row) => row.action === "initiative.updated")).toHaveLength(3);
      } finally {
        await api.close();
      }
    },
    60_000,
  );
}
