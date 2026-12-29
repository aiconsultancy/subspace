import { expect, test } from "bun:test";
import { crewFixture } from "./crew-fixture";
import { testDatabase } from "./entra-stack";
import { mcpEvidenceFixture } from "./mcp-evidence-fixture";

const relayedCrew = { name: "Planner", model: "Example 1" };
type Audit = {
  action: string;
  source: string;
  actorId: string;
  actorRank: string;
  relayedCrewName: string | null;
  relayedCrewModel: string | null;
};

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `Inbox and manual cycle reconciliation retain the caller and crew attribution on ${engine}`,
    async () => {
      const api = await mcpEvidenceFixture(engine);
      try {
        const { admin, captain, crew, request, tool } = await crewFixture(api);
        const { userId } = await request<{ userId: string }>(captain, "GET", "/api/v1/me");
        const project = "OPS";
        const { id: projectId, version } = await request<{ id: string; version: number }>(
          admin,
          "POST",
          "/api/v1/projects",
          { key: project, name: "Operations" },
          201,
        );
        const base = "/api/v1/projects/" + project;
        const reconcile = base + "/cycles/reconcile";
        await request(
          admin,
          "POST",
          "/api/v1/issues",
          { projectId, title: "Release", summary: "Check the build", assigneeId: userId },
          201,
        );
        const { items } = await request<{ items: { id: string }[] }>(
          captain,
          "GET",
          "/api/v1/notifications",
        );
        const notificationId = items[0]!.id;
        const notice = "/api/v1/notifications/" + notificationId;
        await request(admin, "POST", notice + "/read", { relayedCrew }, 400);
        await request(crew, "POST", reconcile, { relayedCrew }, 400);
        expect(
          await tool(crew, "mark_notification_unread", { notificationId, relayedCrew }, true),
        ).toMatchObject({ status: 400 });
        expect(await tool(admin, "reconcile_cycles", { project, relayedCrew }, true)).toMatchObject(
          { status: 400 },
        );
        await request(admin, "POST", notice + "/read", undefined, 404);

        // One direct and two attributed changes per action. Repeating the state adds no audit row.
        await request(captain, "POST", notice + "/read");
        await request(captain, "POST", notice + "/read", { relayedCrew });
        await tool(captain, "mark_notification_unread", { notificationId });
        await tool(captain, "mark_notification_read", { notificationId, relayedCrew });
        await request(captain, "POST", notice + "/unread", { relayedCrew });
        await request(captain, "POST", notice + "/read", { relayedCrew });
        await tool(captain, "mark_notification_unread", { notificationId, relayedCrew });
        await tool(captain, "mark_notification_unread", { notificationId, relayedCrew });

        await request(admin, "PUT", base + "/cycle-settings", {
          version,
          enabled: true,
          startDay: "monday",
          lengthWeeks: 2,
          cyclesAhead: 1,
          carryOver: true,
        });
        // Simulate a missing upcoming cycle without changing the project's schedule.
        const removeUpcoming = () =>
          api.execute(
            "delete from issue_cycles where project_id=$1 and state='upcoming'",
            projectId,
          );
        await removeUpcoming();
        await request(captain, "POST", reconcile);
        await removeUpcoming();
        await request(captain, "POST", reconcile, { relayedCrew });
        await request(captain, "POST", reconcile);
        await removeUpcoming();
        await tool(captain, "reconcile_cycles", { project, relayedCrew });
        await tool(captain, "reconcile_cycles", { project, relayedCrew });
        const { items: audit } = await request<{ items: Audit[] }>(
          admin,
          "GET",
          "/api/v1/audit?actorId=" + userId,
        );
        for (const action of ["notificationRead", "notificationUnread", "cycleCreated"]) {
          const rows = audit.filter((row) => row.action === action);
          expect(rows).toHaveLength(3);
          for (const source of ["rest", "mcp"])
            expect(rows).toContainEqual(
              expect.objectContaining({
                actorId: userId,
                actorRank: "captain",
                source,
                relayedCrewName: relayedCrew.name,
                relayedCrewModel: relayedCrew.model,
              }),
            );
          expect(rows).toContainEqual(
            expect.objectContaining({ relayedCrewName: null, relayedCrewModel: null }),
          );
        }
      } finally {
        await api.close();
      }
    },
    60_000,
  );
}
