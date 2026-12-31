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
        const next = await tool<{ items: { id: string }[] }>(admin, "list_cycles", {
          project,
          limit: 1,
          state: "upcoming",
          cursor: cycles.nextCursor,
        });
        expect(next).toMatchObject({ total: 2, nextCursor: null, items: [{ state: "upcoming" }] });
        const { id: issue, identifier } = await request<{ id: string; identifier: string }>(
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
        const secondCycle = next.items[0]!.id;
        expect(
          await tool(captain, "add_issues_to_cycle", {
            cycleId: secondCycle,
            issues: [issue],
            relayedCrew,
          }),
        ).toEqual({
          cycle: {
            id: secondCycle,
            projectId,
            number: expect.any(Number),
            state: "upcoming",
          },
          added: 0,
          skipped: [{ id: issue, identifier, reason: "otherCycle", fromTrackerId: null }],
          skippedCount: 1,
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
        const milestone = { name: "Release", description: "Publish the build.", relayedCrew };
        await request(admin, "POST", base + "/milestones", milestone, 400);
        await request(crew, "POST", base + "/milestones", milestone, 400);
        const createdMilestone = await tool<RecordId>(captain, "create_milestone", {
          project,
          ...milestone,
        });
        expect(createdMilestone).not.toHaveProperty("description");
        const { id: milestoneId } = createdMilestone;
        await request(
          captain,
          "PATCH",
          base + "/milestones/" + milestoneId,
          { version: 1, relayedCrew },
          400,
        );
        const editedMilestone = await tool<RecordId>(captain, "update_milestone", {
          project,
          milestoneId,
          version: createdMilestone.version,
          name: "Published",
          relayedCrew,
        });
        expect(editedMilestone).not.toHaveProperty("description");
        expect(await tool(admin, "list_milestones", { project })).toMatchObject({
          items: [{ id: milestoneId, name: "Published", description: milestone.description }],
        });
        expect(
          await tool(captain, "delete_milestone", {
            project,
            milestoneId,
            version: editedMilestone.version,
            relayedCrew,
          }),
        ).not.toHaveProperty("description");
        await request(
          captain,
          "POST",
          base + "/milestones",
          { ...milestone, name: "Rollout" },
          201,
        );
        const update = { body: "All done.", health: "onTrack", relayedCrew };
        expect(
          await tool(admin, "create_project_update", { project, ...update }, true),
        ).toMatchObject({ status: 400 });
        const created = await tool<{ update: RecordId }>(captain, "create_project_update", {
          project,
          ...update,
        });
        expect(created.update).not.toHaveProperty("body");
        const { id: updateId, version: updateVersion } = created.update;
        const listUpdates = () => tool(admin, "list_project_updates", { project });
        expect(await listUpdates()).toMatchObject({ items: [{ id: updateId, body: update.body }] });
        const edited = await tool<{ update: RecordId }>(captain, "update_project_update", {
          project,
          updateId,
          version: updateVersion,
          body: "Ready.",
          relayedCrew,
        });
        expect(edited.update).not.toHaveProperty("body");
        expect(await listUpdates()).toMatchObject({ items: [{ id: updateId, body: "Ready." }] });
        const restEdited = await request<{ update: RecordId }>(
          captain,
          "PATCH",
          base + "/updates/" + updateId,
          {
            version: edited.update.version,
            body: "Ready to publish.",
            relayedCrew,
          },
        );
        const deleted = await tool<{ update: RecordId }>(captain, "delete_project_update", {
          project,
          updateId,
          version: restEdited.update.version,
          relayedCrew,
        });
        expect(deleted.update).not.toHaveProperty("body");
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
          ["milestoneCreated", "mcp"],
          ["milestoneCreated", "rest"],
          ["milestoneUpdated", "mcp"],
          ["milestoneDeleted", "mcp"],
          ["projectUpdateCreated", "mcp"],
          ["projectUpdateUpdated", "mcp"],
          ["projectUpdateUpdated", "rest"],
          ["projectUpdateDeleted", "mcp"],
          ["initiative.updated", "rest"],
          ["initiative.updated", "mcp"],
        ])
          expect(
            items.find((row) => row.action === action && row.source === source),
            `${action} via ${source}`,
          ).toMatchObject({
            actorId: userId,
            actorRank: "captain",
            relayedCrewName: relayedCrew.name,
            relayedCrewModel: relayedCrew.model,
          });
        expect(items.filter((row) => row.action === "initiative.updated")).toHaveLength(3);
      } finally {
        await api.close();
      }
    },
    60_000,
  );
}
