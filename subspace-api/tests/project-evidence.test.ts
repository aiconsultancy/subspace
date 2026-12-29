import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import type { IssueFields } from "../src/issue-contract";
import type { IssueEvidence, IssueEvidenceImageUpload } from "../src/issue-evidence-model";
import type { Attachment, Image } from "../src/media-contract";
import { cursorAfter, cursorTime, cursorTimeFromDate, encodeCursor } from "../src/paging";
import type { ProjectEvidence } from "../src/project-evidence-model";
import type { Milestone, ProjectState } from "../src/projects";
import { testDatabase } from "./entra-stack";
import { openProjectEvidenceFixture } from "./project-evidence-fixture";

type Issue = typeof IssueFields.Type;
type Evidence = typeof IssueEvidence.Type;
type Page<T> = { items: T[] };
type Person = { token: string; userId: string; features: string[] };
const organisation = "example-evidence";
const projectPath = "/projects/EVC/evidence";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const at = (second: number) => new Date(Date.UTC(2026, 2, 1) + second * 1000);
const identifiers = (items: readonly { identifier: string }[]) => items.map((i) => i.identifier);

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`project evidence on ${engine}`, () => {
    let api: Awaited<ReturnType<typeof openProjectEvidenceFixture>>;
    let admin: Person;
    let viewer: Person;
    let nonMember: Person;
    let foreign: Person;
    let initiativeId: string;
    let projectId: string;
    let emptyProjectId: string;
    let early: typeof Milestone.Type;
    let late: typeof Milestone.Type;
    let trackerA: Issue;
    let trackerB: Issue;
    let first: Issue;
    let second: Issue;
    let third: Issue;
    let loose: Issue;
    let cancelled: Issue;
    let removedOnly: Issue;
    let archived: Issue;
    const entries: Evidence[] = [];

    async function json<T>(response: Response, status: number): Promise<T> {
      const body = await response.text();
      expect(response.status, body).toBe(status);
      return JSON.parse(body) as T;
    }

    const request = async <T>(
      path: string,
      status = 200,
      method = "GET",
      data?: unknown,
      who = admin,
    ) => json<T>(await api.call(`/api/v1${path}`, who?.token, method, data), status);

    async function signIn(email: string, org = organisation): Promise<Person> {
      const { accessToken: token } = await request<{ accessToken: string }>(
        "/auth/dev/token",
        200,
        "POST",
        { email, organisation: org },
      );
      return {
        ...(await json<Omit<Person, "token">>(await api.call("/api/v1/me", token), 200)),
        token,
      };
    }

    const read = (query = "", who = admin, path = projectPath) =>
      request<typeof ProjectEvidence.Type>(
        `${path}${query ? `?${query}` : ""}`,
        200,
        "GET",
        undefined,
        who,
      );
    const createIssue = (title: string, fields: object = {}) =>
      request<Issue>("/issues", 201, "POST", {
        projectId,
        title,
        summary: "Example work",
        ...fields,
      });
    const issuePath = (issue: Issue) => `/issues/${issue.id}`;
    const evidence = (issue: Issue, title: string, who = admin, note?: string) =>
      request<Evidence>(`${issuePath(issue)}/evidence`, 201, "POST", { title, note }, who);
    const remove = (entry: Evidence) =>
      request<Evidence>(`/issues/${entry.issueId}/evidence/${entry.id}/remove`, 200, "POST", {
        version: entry.version,
      });

    beforeAll(async () => {
      api = await openProjectEvidenceFixture(engine);
      admin = await signIn("administrator@example.test");
      viewer = await signIn("viewer@example.test");
      nonMember = await signIn("member@example.test");
      foreign = await signIn("administrator@example.test", "outside-evidence");
      await request("/agents", 201, "POST", {
        name: "Example-captain",
        rank: "captain",
        fleet: "example-fleet",
        ship: "Example ship",
        defaultModel: "example-model",
        serviceTokenClientId: "captain@example.test",
      });
      const captain = await signIn("captain@example.test");
      initiativeId = (await request<Page<{ id: string }>>("/me/initiatives")).items[0]!.id;
      projectId = (
        await request<{ id: string }>("/projects", 201, "POST", {
          key: "EVC",
          name: "Example evidence",
          initiativeId,
        })
      ).id;
      emptyProjectId = (
        await request<{ id: string }>("/projects", 201, "POST", {
          key: "EMP",
          name: "Empty example",
        })
      ).id;
      await request("/issues/EMP-1/archive", 200, "POST", {});
      const states = (
        await request<Page<typeof ProjectState.Type>>("/projects/EVC/workflow-states")
      ).items;
      const completedId = states.find((state) => state.type === "completed")!.id;
      const cancelledId = states.find((state) => state.type === "canceled")!.id;
      early = await request("/projects/EVC/milestones", 201, "POST", { name: "First checkpoint" });
      late = await request("/projects/EVC/milestones", 201, "POST", { name: "Second checkpoint" });
      trackerA = await createIssue("Tracker A", { type: "tracker" });
      trackerB = await createIssue("Tracker B", { type: "tracker" });
      first = await createIssue("Finished Café review", {
        parentId: trackerA.id,
        milestoneId: late.id,
        stateId: completedId,
      });
      second = await createIssue("Open calibration", {
        parentId: trackerA.id,
        milestoneId: early.id,
      });
      third = await createIssue("Agent-only check", {
        parentId: trackerB.id,
        milestoneId: early.id,
      });
      const nested = await createIssue("Nested tracker", {
        type: "tracker",
        parentId: trackerA.id,
      });
      await createIssue("Nested completed work", { parentId: nested.id, stateId: completedId });
      removedOnly = await createIssue("Completed without live entries", {
        parentId: trackerB.id,
        milestoneId: early.id,
        stateId: completedId,
      });
      archived = await createIssue("Archived calibration", {
        parentId: trackerA.id,
        milestoneId: late.id,
        stateId: completedId,
      });
      cancelled = await createIssue("Cancelled example", { stateId: cancelledId });
      loose = await createIssue("Issue without a tracker", { parentId: cancelled.id });
      for (let index = 0; index < 7; index++) {
        const entry = await evidence(
          first,
          index === 0 ? "Étalon [*?]" : `Verification ${index}`,
          index === 1 ? captain : admin,
          index === 1 ? "Observe the Ñandú result." : undefined,
        );
        entries.push(entry);
        await api.evidenceAt(entry.id, at(index));
      }
      for (const [issue, actor, secondOfMinute] of [
        [second, admin, 6],
        [third, captain, 9],
        [loose, admin, 8],
        [cancelled, admin, 7],
      ] as const) {
        const entry = await evidence(issue, "Release check", actor);
        await api.evidenceAt(entry.id, at(secondOfMinute));
      }
      const discarded = await evidence(first, "Discarded calibration");
      await api.evidenceAt(discarded.id, at(10));
      await remove(discarded);
      await remove(await evidence(removedOnly, "Discarded calibration"));
      await evidence(archived, "Archived evidence");
      await request(`${issuePath(archived)}/archive`, 200, "POST", {});
      await api.scopeOrganisation(admin.userId);
      await request(`/projects/${projectId}/members/${viewer.userId}`, 200, "PUT", {
        role: "viewer",
        version: 1,
      });
    }, 60_000);

    afterAll(async () => api?.close());

    test("advertises project evidence to signed-in readers in /me", () => {
      expect(admin.features).toContain("projectEvidence");
      expect(viewer.features).toContain("projectEvidence");
    });

    test("counts live entries and groups by tracker, milestone, or all issues", async () => {
      const outcome = await read();
      expect(outcome.summary).toEqual({
        issuesWithEvidence: 5,
        entries: 11,
        completedWithoutEvidence: 2,
      });
      expect(outcome.groups).toEqual([
        {
          key: trackerA.id,
          tracker: { id: trackerA.id, identifier: trackerA.identifier, title: trackerA.title },
          milestone: null,
          issuesWithEvidence: 2,
          issuesTotal: 3,
        },
        {
          key: trackerB.id,
          tracker: { id: trackerB.id, identifier: trackerB.identifier, title: trackerB.title },
          milestone: null,
          issuesWithEvidence: 1,
          issuesTotal: 2,
        },
        { key: "none", tracker: null, milestone: null, issuesWithEvidence: 2, issuesTotal: 5 },
      ]);
      const milestone = await read("groupBy=milestone");
      expect(milestone.summary).toEqual(outcome.summary);
      expect(milestone.groups).toEqual([
        {
          key: early.id,
          milestone: { id: early.id, name: early.name },
          tracker: null,
          issuesWithEvidence: 2,
          issuesTotal: 3,
        },
        {
          key: late.id,
          milestone: { id: late.id, name: late.name },
          tracker: null,
          issuesWithEvidence: 1,
          issuesTotal: 1,
        },
        { key: "none", milestone: null, tracker: null, issuesWithEvidence: 2, issuesTotal: 7 },
      ]);
      expect(milestone.items.map(({ groupKey }) => groupKey)).toEqual([
        early.id,
        early.id,
        late.id,
        "none",
        "none",
      ]);
      expect(outcome.items.find(({ id }) => id === first.id)).toMatchObject({
        identifier: first.identifier,
        title: first.title,
        type: first.type,
        state: first.state,
        groupKey: trackerA.id,
        parent: { id: trackerA.id, identifier: trackerA.identifier, title: trackerA.title },
        milestone: { id: late.id, name: late.name },
        evidenceCount: 7,
        latestEvidenceAt: at(6).toISOString(),
      });
      expect(outcome.items.find(({ id }) => id === loose.id)).toMatchObject({
        groupKey: "none",
        parent: { id: cancelled.id, identifier: cancelled.identifier, title: cancelled.title },
      });
      const ungrouped = await read("groupBy=none");
      expect(ungrouped.groups).toEqual([
        { key: "all", tracker: null, milestone: null, issuesWithEvidence: 5, issuesTotal: 11 },
      ]);
      expect(ungrouped.items.map(({ groupKey }) => groupKey)).toEqual(Array(5).fill("all"));
      expect(
        (await read("groupBy=none", admin, `/projects/${emptyProjectId}/evidence`)).groups,
      ).toEqual([
        { key: "all", tracker: null, milestone: null, issuesWithEvidence: 0, issuesTotal: 0 },
      ]);
    });

    test("filters workflow states and evidence authors while keeping the full group totals", async () => {
      expect(await read("state=all&addedBy=anyone")).toEqual(await read());
      const completed = await read("state=completed");
      expect(identifiers(completed.items)).toEqual([first.identifier]);
      expect(completed.summary).toEqual({
        issuesWithEvidence: 1,
        entries: 7,
        completedWithoutEvidence: 2,
      });
      expect(completed.groups).toMatchObject([{ issuesWithEvidence: 1, issuesTotal: 3 }]);
      const open = await read("state=open");
      expect(identifiers(open.items)).toEqual(identifiers([second, third, loose]));
      expect(open.summary).toEqual({
        issuesWithEvidence: 3,
        entries: 3,
        completedWithoutEvidence: 0,
      });
      const agents = await read("addedBy=agents");
      expect(identifiers(agents.items)).toEqual(identifiers([first, third]));
      expect(agents.summary).toEqual({
        issuesWithEvidence: 2,
        entries: 2,
        completedWithoutEvidence: 2,
      });
      expect(agents.items[0]?.evidenceCount).toBe(1);
      expect(agents.items[0]?.evidence.map(({ id }) => id)).toEqual([entries[1]!.id]);
      const people = await read("addedBy=people");
      expect(people.items.map(({ id }) => id).sort()).toEqual(
        [first.id, second.id, loose.id, cancelled.id].sort(),
      );
      expect(people.summary).toEqual({
        issuesWithEvidence: 4,
        entries: 9,
        completedWithoutEvidence: 2,
      });
    });

    test("orders agents-only issues by their latest agent entry and reports its time", async () => {
      const { items } = await read("groupBy=none&addedBy=agents");
      expect(items.map(({ id, latestEvidenceAt }) => ({ id, latestEvidenceAt }))).toEqual([
        { id: third.id, latestEvidenceAt: at(9).toISOString() },
        { id: first.id, latestEvidenceAt: at(1).toISOString() },
      ]);
    });

    test("keeps agents-only ordering and cursor results after a person adds evidence", async () => {
      const query = "groupBy=none&addedBy=agents&limit=1";
      const firstPage = await read(query);
      expect(identifiers(firstPage.items)).toEqual([third.identifier]);
      expect(firstPage.nextCursor).not.toBeNull();
      const continuation = `${query}&cursor=${encodeURIComponent(firstPage.nextCursor!)}`;
      const secondPage = await read(continuation);
      expect(identifiers(secondPage.items)).toEqual([first.identifier]);
      expect(secondPage.nextCursor).toBeNull();

      const humanEntry = await evidence(first, "Additional human verification");
      try {
        await api.evidenceAt(humanEntry.id, at(11));
        expect(await read(query)).toEqual(firstPage);
        expect(await read(continuation)).toEqual(secondPage);
      } finally {
        await remove(humanEntry);
      }
    });

    test("rejects earlier cursors that lack a result revision", async () => {
      const [user] = await api.query<{ organisation_id: string }>(sql`
        select organisation_id from users where id = ${admin.userId}
      `);
      const oldScope = {
        org: user!.organisation_id,
        actor: admin.userId,
        projectEvidence: projectId,
        groupBy: "none",
        state: "all",
        addedBy: "anyone",
        q: "",
      };
      const position = async (issue: Issue) => {
        const time = engine === "postgres" ? cursorTime(sql`created_at`) : sql`created_at`;
        const [row] = await api.query<{ latest: string | number }>(sql`
          select ${time} as latest from issue_evidence
          where issue_id = ${issue.id} and removed_at is null
          order by created_at desc limit 1
        `);
        const { latest } = row!;
        const anchor = typeof latest === "number" ? cursorTimeFromDate(new Date(latest)) : latest;
        return JSON.stringify([0, "", "all", encodeCursor(anchor, issue.id)]);
      };
      const query = "groupBy=none&limit=1";
      // The third issue has a live agent entry titled "Release check". The old
      // query would use its newer human entry as the anchor for either filter.
      const excluded = await evidence(third, "Additional human verification");
      try {
        await api.evidenceAt(excluded.id, at(11));
        const anchor = await position(third);
        for (const [filters, parameters] of [
          [{ addedBy: "agents" }, "addedBy=agents"],
          [{ q: "release" }, "q=release"],
        ] as const) {
          expect(identifiers((await read(`${query}&${parameters}`)).items)).toEqual([
            third.identifier,
          ]);
          const oldCursor = cursorAfter({ ...oldScope, ...filters }, anchor);
          await request(`${projectPath}?${query}&${parameters}&cursor=${oldCursor}`, 400);
        }
      } finally {
        await remove(excluded);
      }
      const oldCursor = cursorAfter(oldScope, await position(third));
      await request(`${projectPath}?${query}&cursor=${oldCursor}`, 400);
    });

    test("pages a text search by matching entry times and previews", async () => {
      const { id } = await request<{ id: string }>("/projects", 201, "POST", {
        key: "PAG",
        name: "Text pagination",
        initiativeId,
      });
      const path = `/projects/${id}/evidence`;
      const higher = await createIssue("Higher-ranked issue", { projectId: id });
      const lower = await createIssue("Lower-ranked issue", { projectId: id });
      const newestMatch = await evidence(higher, "Inspected");
      const olderMatch = await evidence(lower, "Inspected");
      const excluded = await evidence(lower, "Unrelated entry");
      await api.evidenceAt(newestMatch.id, at(2));
      await api.evidenceAt(olderMatch.id, at(1));
      await api.evidenceAt(excluded.id, at(3));

      const query = "q=inspected&limit=1";
      const firstPage = await read(query, admin, path);
      expect(firstPage.nextCursor).not.toBeNull();
      const nextPage = await read(
        `${query}&cursor=${encodeURIComponent(firstPage.nextCursor!)}`,
        admin,
        path,
      );
      expect(
        [...firstPage.items, ...nextPage.items].map(({ id, latestEvidenceAt, evidence }) => ({
          id,
          latestEvidenceAt,
          previewIds: evidence.map((entry) => entry.id),
        })),
      ).toEqual([
        { id: higher.id, latestEvidenceAt: at(2).toISOString(), previewIds: [newestMatch.id] },
        { id: lower.id, latestEvidenceAt: at(1).toISOString(), previewIds: [olderMatch.id] },
      ]);
      expect(nextPage.nextCursor).toBeNull();
    });

    test.each([
      { key: "CRS", change: "an issue crosses the cursor", seconds: [9, 8, 10], order: [2, 0, 1] },
      { key: "SWP", change: "two issues swap places", seconds: [8, 9, 7], order: [1, 0, 2] },
      {
        key: "COL",
        change: "two time changes cancel under the old rank weights",
        seconds: [9.25, 7.875, 7],
        order: [0, 1, 2],
      },
      {
        key: "TIM",
        change: "a time changes within the same order",
        seconds: [9, 8, 6],
        order: [0, 1, 2],
      },
    ])(
      "rejects a continuation when $change and totals stay the same",
      async ({ key, seconds, order }) => {
        const { id } = await request<{ id: string }>("/projects", 201, "POST", {
          key,
          name: "Cursor revision",
          initiativeId,
        });
        const path = `/projects/${id}/evidence`;
        const fixtures: { issue: Issue; entry: Evidence }[] = [];
        for (const second of [9, 8, 7]) {
          const issue = await createIssue(`Issue ${second}`, { projectId: id });
          const entry = await evidence(issue, "Release check");
          await api.evidenceAt(entry.id, at(second));
          fixtures.push({ issue, entry });
        }

        const filters = "q=release";
        const firstPage = await read(`${filters}&limit=1`, admin, path);
        expect(firstPage.items.map(({ id }) => id)).toEqual([fixtures[0]!.issue.id]);
        expect(firstPage.nextCursor).not.toBeNull();
        const continuation = `${filters}&limit=1&cursor=${encodeURIComponent(firstPage.nextCursor!)}`;
        const nextPage = await read(continuation, admin, path);
        expect(nextPage.items.map(({ id }) => id)).toEqual([fixtures[1]!.issue.id]);

        for (const [index, fixture] of fixtures.entries()) {
          if (seconds[index] === 9 - index) continue;
          const replacement = await evidence(fixture.issue, "New release check");
          await api.evidenceAt(replacement.id, at(seconds[index]!));
          await remove(fixture.entry);
        }
        const fresh = await read(filters, admin, path);
        expect(fresh.items.map(({ id }) => id)).toEqual(
          order.map((index) => fixtures[index]!.issue.id),
        );
        expect(fresh.summary).toEqual(firstPage.summary);
        expect(fresh.groups).toEqual(firstPage.groups);
        await expect(request(`${path}?${continuation}`, 409)).resolves.toMatchObject({
          type: "urn:subspace:problem:stale-cursor",
          status: 409,
          detail: "The results changed. Load them again from the first page.",
        });
      },
    );

    test.each(["tracker", "milestone"] as const)(
      "rejects a continuation when %s keys change without rearranging issues",
      async (groupBy) => {
        const { id } = await request<{ id: string }>("/projects", 201, "POST", {
          key: groupBy === "tracker" ? "TRK" : "MIL",
          name: "Grouped cursor revision",
          initiativeId,
        });
        const path = `/projects/${id}/evidence`;
        const anchor = await createIssue("Anchor", { projectId: id });
        const next = await createIssue("Next", { projectId: id });
        if (groupBy === "tracker") {
          const tracker = await createIssue("Original group", { projectId: id, type: "tracker" });
          await api.query(
            sql`update issues set parent_id = ${tracker.id} where id in (${anchor.id}, ${next.id})`,
          );
        } else {
          const created = await request<typeof Milestone.Type>(
            `/projects/${id}/milestones`,
            201,
            "POST",
            { name: "Original checkpoint" },
          );
          await api.query(
            sql`update issues set milestone_id = ${created.id} where id in (${anchor.id}, ${next.id})`,
          );
        }
        await api.evidenceAt((await evidence(anchor, "First")).id, at(9));
        await api.evidenceAt((await evidence(next, "Second")).id, at(8));

        const query = `groupBy=${groupBy}`;
        const firstPage = await read(`${query}&limit=1`, admin, path);
        expect(firstPage.items.map(({ id }) => id)).toEqual([anchor.id]);
        expect(firstPage.nextCursor).not.toBeNull();
        if (groupBy === "tracker") {
          const destination = await createIssue("New group", { projectId: id, type: "tracker" });
          await api.query(
            sql`update issues set parent_id = ${destination.id} where id = ${next.id}`,
          );
        } else {
          const added = await request<typeof Milestone.Type>(
            `/projects/${id}/milestones`,
            201,
            "POST",
            { name: "Earlier checkpoint" },
          );
          await api.query(
            sql`update project_milestones set sort_order = sort_order + 1 where project_id = ${id}`,
          );
          await api.query(sql`update project_milestones set sort_order = 0 where id = ${added.id}`);
        }

        const fresh = await read(query, admin, path);
        expect(fresh.items.map(({ id }) => id)).toEqual([anchor.id, next.id]);
        await expect(
          request(
            `${path}?${query}&limit=1&cursor=${encodeURIComponent(firstPage.nextCursor!)}`,
            409,
          ),
        ).resolves.toMatchObject({ type: "urn:subspace:problem:stale-cursor" });
      },
    );

    test.skipIf(engine !== "postgres")(
      "invalidates the cursor after a sub-millisecond edit",
      async () => {
        const fixture = await evidence(first, "Precision check");
        try {
          await api.evidenceAt(fixture.id, at(20));
          const firstPage = await read("groupBy=none&limit=1");
          expect(firstPage.items[0]?.id).toBe(first.id);
          expect(firstPage.nextCursor).not.toBeNull();
          await api.query(
            sql`update issue_evidence set created_at = created_at + interval '1 microsecond' where id = ${fixture.id}`,
          );
          await expect(
            request(
              `${projectPath}?groupBy=none&cursor=${encodeURIComponent(firstPage.nextCursor!)}`,
              409,
            ),
          ).resolves.toMatchObject({ type: "urn:subspace:problem:stale-cursor" });
        } finally {
          await remove(fixture);
        }
      },
    );

    test("searches live titles and notes and issue keys and titles with literal, case-insensitive matching", async () => {
      for (const [needle, count] of [
        ["  étalon [*?]  ", 1],
        ["ñANDÚ", 1],
        [first.identifier.toLowerCase(), 7],
        ["CAFÉ REVIEW", 7],
      ] as const) {
        const result = await read(`q=${encodeURIComponent(needle)}`);
        expect(identifiers(result.items)).toEqual([first.identifier]);
        expect(result.items[0]?.evidence).toHaveLength(Math.min(count, 6));
        expect(result.summary).toEqual({
          issuesWithEvidence: 1,
          entries: count,
          completedWithoutEvidence: 2,
        });
      }
      const byNote = await read("q=ñandú&addedBy=agents");
      expect(byNote.items[0]).toMatchObject({
        latestEvidenceAt: at(1).toISOString(),
        evidence: [{ id: entries[1]!.id }],
      });
      // When the text matches the issue, every entry by the chosen authors counts.
      const key = encodeURIComponent(first.identifier);
      const byAgents = await read(`q=${key}&addedBy=agents`);
      expect(identifiers(byAgents.items)).toEqual([first.identifier]);
      expect(byAgents.items[0]?.evidenceCount).toBe(1);
      const byPeople = await read(`q=${key}&addedBy=people`);
      expect(byPeople.items[0]?.evidenceCount).toBe(6);
      expect(byPeople.items[0]?.evidence.map(({ id }) => id)).toEqual(
        entries
          .filter((_, index) => index !== 1)
          .reverse()
          .map(({ id }) => id),
      );
      for (const query of ["q=Discarded", "q=Archived", "q=ñandú&addedBy=people"]) {
        const result = await read(query);
        expect(result.items).toEqual([]);
        expect(result.groups).toEqual([]);
        expect(result.summary).toEqual({
          issuesWithEvidence: 0,
          entries: 0,
          completedWithoutEvidence: 2,
        });
      }
    });

    test("finds exact Unicode titles and treats search metacharacters literally", async () => {
      const { id } = await request<{ id: string }>("/projects", 201, "POST", {
        key: "TXT",
        name: "Example search project",
        initiativeId,
      });
      const path = `/projects/${id}/evidence`;
      const metacharacters = "[%_*?]\\";
      for (const title of ["İZMİR", "ΟΣ", metacharacters]) {
        const byIssue = await createIssue(title, { projectId: id });
        await evidence(byIssue, "Issue title check");
        const byEntry = await createIssue("Evidence title check", { projectId: id });
        await evidence(byEntry, title);
        const needles = title === metacharacters ? [title, ...title] : [title];
        for (const needle of needles) {
          const q = `q=${encodeURIComponent(needle)}`;
          const listed = await request<Page<Issue>>(`/issues?project=TXT&${q}`);
          expect(identifiers(listed.items)).toEqual([byIssue.identifier]);
          const result = await read(q, admin, path);
          expect(identifiers(result.items).sort()).toEqual(identifiers([byIssue, byEntry]).sort());
          expect(result.summary.entries).toBe(2);
        }
      }
    });

    test("pages across tracker groups with an equal-time tie and returns the newest six live entries", async () => {
      const expected = [...[first.id, second.id].sort(), third.id, loose.id, cancelled.id];
      const ids: string[] = [];
      let cursor: string | null = null;
      const { groups, summary } = await read();
      for (const id of expected) {
        const encoded = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
        const page = await read(`limit=1${encoded}`, admin, `/projects/${projectId}/evidence`);
        expect(page.groups).toEqual(groups);
        expect(page.summary).toEqual(summary);
        expect(page.items.map((row) => row.id)).toEqual([id]);
        ids.push(page.items[0]!.id);
        cursor = page.nextCursor;
      }
      expect(ids).toEqual(expected);
      expect(cursor).toBeNull();
      const row = (await read()).items.find(({ id }) => id === first.id)!;
      const issue = await request<Page<Evidence>>(`${issuePath(first)}/evidence?limit=6`);
      expect(row.evidence).toEqual(issue.items);
      expect(row.evidence.map(({ id }) => id)).toEqual(
        entries
          .slice(1)
          .reverse()
          .map(({ id }) => id),
      );
      // Milestone groups page in project order, with the `none` group last.
      const byMilestone = await read("groupBy=milestone");
      let milestoneCursor: string | null = null;
      const milestoneIds: string[] = [];
      do {
        const encoded = milestoneCursor ? `&cursor=${encodeURIComponent(milestoneCursor)}` : "";
        const page = await read(`groupBy=milestone&limit=1${encoded}`);
        expect(page.groups).toEqual(byMilestone.groups);
        milestoneIds.push(...page.items.map(({ id }) => id));
        milestoneCursor = page.nextCursor;
      } while (milestoneCursor);
      expect(milestoneIds).toEqual(byMilestone.items.map(({ id }) => id));
      expect(byMilestone.items.at(-1)?.groupKey).toBe("none");
      const anchor = (await read("limit=1")).nextCursor!;
      await request(`${projectPath}?state=open&cursor=${encodeURIComponent(anchor)}`, 400);
    });

    test("rejects cursor group tuples that do not match the grouping", async () => {
      const lastPosition = 2147483647;
      const cases = [
        ["tracker", [1, "zzz", trackerA.id]],
        ["tracker", [2, "X-2", trackerA.id]],
        ["tracker", [2, "EVC-02", trackerA.id]],
        ["tracker", [2, "EVC-3", trackerA.id]],
        ["tracker", [2, `${trackerA.identifier}\0`, trackerA.id]],
        ["tracker", [2, trackerA.identifier, "not-a-group"]],
        ["tracker", [0, trackerA.identifier, trackerA.id]],
        ["tracker", [0, "", "none"]],
        ["tracker", [lastPosition, trackerA.identifier, "none"]],
        ["tracker", [0, "", "all"]],
        ["milestone", [1, "zzz", early.id]],
        ["milestone", [0, "", "none"]],
        ["milestone", [lastPosition, "zzz", "none"]],
        ["milestone", [0, "", "all"]],
        ["none", [0, "zzz", "all"]],
        ["none", [1, "", "all"]],
        ["none", [lastPosition, "", "none"]],
        ["none", [0, "", trackerA.id]],
      ] as const;
      for (const groupBy of ["tracker", "milestone", "none"]) {
        const query = `groupBy=${groupBy}&limit=1`;
        const { nextCursor } = await read(query);
        expect(nextCursor).not.toBeNull();
        const [scope, position] = JSON.parse(Buffer.from(nextCursor!, "base64url").toString()) as [
          string,
          string,
        ];
        const anchor = JSON.parse(position) as [number, string, string, string, string];
        const [, , , timeAndId, revision] = anchor;
        for (const [grouping, tuple] of cases) {
          if (groupBy !== grouping) continue;
          const forged = JSON.stringify([...tuple, timeAndId, revision]);
          const cursor = Buffer.from(JSON.stringify([scope, forged])).toString("base64url");
          await request(`${projectPath}?${query}&cursor=${encodeURIComponent(cursor)}`, 400);
        }
        const invalidRevision = JSON.stringify([...anchor.slice(0, 4), "invalid"]);
        const cursor = Buffer.from(JSON.stringify([scope, invalidRevision])).toString("base64url");
        await request(`${projectPath}?${query}&cursor=${cursor}`, 400);
      }
    });

    test("lets a project viewer read with canEdit false and hides the project from other readers", async () => {
      const expected = await read();
      expect(expected.items.every(({ evidence }) => evidence.every(({ canEdit }) => canEdit))).toBe(
        true,
      );
      const visible = await read("", viewer);
      expect(visible).toEqual({
        ...expected,
        items: expected.items.map((row) => ({
          ...row,
          evidence: row.evidence.map((entry) => ({ ...entry, canEdit: false })),
        })),
      });
      for (const [person, reference] of [
        [nonMember, "EVC"],
        [foreign, projectId],
      ] as const) {
        const response = await api.call(`/api/v1/projects/${reference}/evidence`, person.token);
        expect(response.headers.get("content-type")).toContain("application/problem+json");
        expect(await json(response, 404)).toMatchObject({
          status: 404,
          detail: "Project not found.",
        });
      }
    });

    test("groups visible cross-project parents and withholds unreadable parent rows", async () => {
      const source = await request<{ id: string }>("/projects", 201, "POST", {
        key: "SRC",
        name: "Example source project",
        initiativeId,
      });
      const related = await request<{ id: string }>("/projects", 201, "POST", {
        key: "REL",
        name: "Example related project",
        initiativeId,
      });
      const tracker = await createIssue("Tracker in the related project", {
        projectId: related.id,
        type: "tracker",
      });
      const child = await createIssue("Child in the source project", {
        projectId: source.id,
        parentId: tracker.id,
      });
      const sibling = await createIssue("Child in the related project", {
        projectId: related.id,
        parentId: tracker.id,
      });
      await evidence(child, "Source evidence");
      await evidence(sibling, "Related evidence");
      await request(`/projects/${source.id}/members/${viewer.userId}`, 200, "PUT", {
        role: "viewer",
        version: 1,
      });
      const path = `/projects/${source.id}/evidence`;
      expect(await read("", admin, path)).toMatchObject({
        summary: { issuesWithEvidence: 1, entries: 1 },
        groups: [{ key: tracker.id, issuesWithEvidence: 1, issuesTotal: 1 }],
        items: [{ id: child.id, parent: { id: tracker.id } }],
      });
      expect(await read("", viewer, path)).toMatchObject({
        groups: [{ key: "none", tracker: null }],
        items: [{ id: child.id, parent: null }],
      });
      await request(`${issuePath(tracker)}/archive`, 200, "POST", {});
      expect(await read("", admin, path)).toMatchObject({
        groups: [{ key: "none", tracker: null }],
        items: [{ id: child.id, parent: null }],
      });
    });

    const rpc = async <T>(method: string, params = {}) =>
      json<{ result: T }>(
        await api.call(
          "/mcp",
          admin.token,
          "POST",
          {
            jsonrpc: "2.0",
            id: 1,
            method,
            params,
          },
          { Accept: "application/json, text/event-stream" },
        ),
        200,
      );

    test("groups eligible root trackers and continues the same search via the list", async () => {
      const project = await request<{ id: string }>("/projects", 201, "POST", {
        key: "PAR",
        name: "Parent selector",
        initiativeId,
      });
      const root = (title: string) =>
        createIssue(title, { projectId: project.id, type: "tracker" });
      const left = await root("Left");
      const right = await root("Right");
      const retired = await root("Archived");
      await request(issuePath(retired) + "/archive", 200, "POST", {});
      const child = await createIssue("Nested", {
        type: "tracker",
        projectId: project.id,
        parentId: left.id,
      });
      await createIssue("Open", { projectId: project.id, parentId: right.id });
      await createIssue("Ordinary", { projectId: project.id });
      const path =
        "/issues/groups?project=PAR&q=Example&groupBy=stateType&limitPerGroup=1&parentFor=";
      type Groups = {
        groups: { count: number; items: Issue[]; nextCursor: string | null; stateType: string }[];
      };
      for (const parentFor of ["new", child.identifier, left.id]) {
        const groups = await request<Groups>(path + parentFor);
        const mcp = await rpc("tools/call", {
          name: "subspace_group_issues",
          arguments: {
            filters: {
              project: "PAR",
              q: "Example",
              groupBy: "stateType",
              parentFor,
              limitPerGroup: 1,
            },
          },
        });
        expect(mcp.result).toMatchObject({ structuredContent: groups, isError: false });
        const populated = groups.groups.filter((g) => g.count);
        expect(populated).toHaveLength(1);
        const group = populated[0]!;
        if (parentFor === left.id) {
          expect(group).toMatchObject({ count: 1, items: [{ id: right.id }], nextCursor: null });
          continue;
        }
        expect(group.count).toBe(2);
        expect(group.items).toHaveLength(1);
        expect(group.nextCursor).toBeString();
        const page =
          "/issues?project=PAR&q=Example&type=tracker&parent=none&stateType=" +
          group.stateType +
          "&cursor=" +
          encodeURIComponent(group.nextCursor!);
        const rest = await request<Page<Issue>>(page + "&parentFor=" + parentFor);
        expect(new Set([...group.items, ...rest.items].map((i) => i.id))).toEqual(
          new Set([left.id, right.id]),
        );
        await request(page + "&parentFor=" + left.id, 400);
      }
      await request(path + "new&type=issue", 400);
      await request(path + child.id, 404, "GET", undefined, nonMember);
      const counts = await request<Groups>(
        "/issues/groups?project=PAR&q=Example&groupBy=state&limitPerGroup=0&parentFor=new",
      );
      expect(counts.groups.reduce((n, g) => n + g.count, 0)).toEqual(2);
      expect(counts.groups.flatMap((g) => g.items)).toEqual([]);
    });

    test("parent searches exclude archived projects even when browsing archives", async () => {
      const project = await request<{ id: string }>("/projects", 201, "POST", {
        key: "ROOT",
        name: "Parent choices",
        initiativeId,
      });
      const old = await request<{ id: string }>("/projects", 201, "POST", {
        key: "OLD",
        name: "Former choices",
        initiativeId,
      });
      const title = "Candidate search";
      const root = (projectId: string, name: string) =>
        createIssue(title + " " + name, { projectId, type: "tracker" });
      const left = await root(project.id, "Left");
      const hidden = await root(old.id, "Archived project");
      const right = await root(project.id, "Right");
      await request("/projects/" + old.id + "/archive", 200, "POST", {});
      const search = "type=tracker&parent=none&includeArchived=true&q=" + encodeURIComponent(title);
      const browse = await request<Page<Issue>>("/issues?" + search);
      expect(browse.items.map((i) => i.id)).toContain(hidden.id);
      for (const parentFor of ["new", second.identifier]) {
        const query = search + "&parentFor=" + parentFor;
        const groups = await request<{
          groups: { count: number; items: Issue[]; nextCursor: string | null; stateType: string }[];
        }>("/issues/groups?groupBy=stateType&limitPerGroup=1&" + query);
        const mcp = await rpc("tools/call", {
          name: "subspace_group_issues",
          arguments: {
            filters: {
              q: title,
              parentFor,
              includeArchived: true,
              groupBy: "stateType",
              limitPerGroup: 1,
            },
          },
        });
        expect(mcp.result).toMatchObject({ structuredContent: groups, isError: false });
        const populated = groups.groups.filter((g) => g.count);
        expect(populated).toHaveLength(1);
        const group = populated[0]!;
        expect(group.count).toBe(2);
        expect(group.nextCursor).toBeString();
        const rest = await request<Page<Issue>>(
          "/issues?" +
            query +
            "&stateType=" +
            group.stateType +
            "&cursor=" +
            encodeURIComponent(group.nextCursor!),
        );
        expect([...group.items, ...rest.items].map((i) => i.id).sort()).toEqual(
          [left.id, right.id].sort(),
        );
      }
    });
    test("filters issue lists and groups on REST and advertises and applies the same MCP filter", async () => {
      const tools = await rpc<{
        tools: { name: string; description: string; inputSchema: object }[];
      }>("tools/list");
      const list = tools.result.tools.find(({ name }) => name === "subspace_list_issues");
      const group = tools.result.tools.find(({ name }) => name === "subspace_group_issues");
      expect(list?.description).toContain("Set hasEvidence");
      expect(list?.inputSchema).toMatchObject({
        properties: {
          filters: {
            anyOf: expect.arrayContaining([
              expect.objectContaining({
                properties: expect.objectContaining({
                  hasEvidence: expect.objectContaining({
                    anyOf: expect.arrayContaining([expect.objectContaining({ type: "boolean" })]),
                  }),
                }),
              }),
            ]),
          },
        },
      });
      expect(group?.inputSchema).toMatchObject({
        properties: {
          filters: {
            properties: {
              hasEvidence: {
                anyOf: expect.arrayContaining([expect.objectContaining({ type: "boolean" })]),
              },
            },
          },
        },
      });
      for (const hasEvidence of [true, false]) {
        const query = `project=EVC&hasEvidence=${hasEvidence}`;
        const rest = await request<Page<Issue>>(`/issues?${query}`);
        const mcp = await rpc("tools/call", {
          name: "subspace_list_issues",
          arguments: { filters: { project: "EVC", hasEvidence } },
        });
        expect(mcp.result).toMatchObject({
          structuredContent: { items: rest.items },
          isError: false,
        });
        const count = hasEvidence ? 5 : 6;
        expect(rest.items).toHaveLength(count);
        const ids = rest.items.map(({ id }) => id);
        expect(ids.includes(first.id)).toBe(hasEvidence);
        expect(ids.includes(removedOnly.id)).toBe(!hasEvidence);
        expect(ids).not.toContain(archived.id);
        const groups = await request<{ groups: { count: number }[] }>(
          `/issues/groups?${query}&groupBy=stateType`,
        );
        expect(groups.groups.reduce((total, group) => total + group.count, 0)).toBe(count);
        const grouped = await rpc("tools/call", {
          name: "subspace_group_issues",
          arguments: { filters: { project: "EVC", hasEvidence, groupBy: "stateType" } },
        });
        expect(grouped.result).toMatchObject({ structuredContent: groups, isError: false });
      }
      const withArchived = await request<Page<Issue>>(
        "/issues?project=EVC&hasEvidence=true&includeArchived=true",
      );
      expect(withArchived.items.map(({ id }) => id)).toContain(archived.id);
    });

    test("orders tracker groups and issue pages by tracker number", async () => {
      const ordered = await request<{ id: string }>("/projects", 201, "POST", {
        key: "ORD",
        name: "Ordered trackers",
        initiativeId,
      });
      const add = (title: string, fields: object = {}) =>
        request<Issue>("/issues", 201, "POST", {
          projectId: ordered.id,
          title,
          summary: "Example work",
          ...fields,
        });
      const low = await add("Low tracker", { type: "tracker" });
      let high = low;
      // Create issues until the next tracker's number has two digits.
      while (Number(high.identifier.split("-")[1]) < 10)
        high = await add(`Filler ${high.identifier}`);
      high = await add("High tracker", { type: "tracker" });
      for (const tracker of [high, low]) {
        const child = await add(`Work under ${tracker.identifier}`, { parentId: tracker.id });
        await evidence(child, "Release check");
      }
      expect(identifiers([low, high])).toEqual(["ORD-2", "ORD-11"]);
      const path = `/projects/${ordered.id}/evidence`;
      const firstPage = await read("limit=1", admin, path);
      expect(firstPage.groups.map(({ key }) => key)).toEqual([low.id, high.id]);
      expect(firstPage.items.map(({ groupKey }) => groupKey)).toEqual([low.id]);
      expect(firstPage.nextCursor).not.toBeNull();
      const secondPage = await read(
        `limit=1&cursor=${encodeURIComponent(firstPage.nextCursor!)}`,
        admin,
        path,
      );
      expect(secondPage.items.map(({ groupKey }) => groupKey)).toEqual([high.id]);
      expect(secondPage.nextCursor).toBeNull();
    });

    test("returns only evidence screenshots, serves their bytes, and records no read activity", async () => {
      const upload = async <T>(
        path: string,
        bytes: Uint8Array<ArrayBuffer>,
        name: string,
        type: string,
      ) => {
        const form = new FormData();
        form.set("file", new File([bytes], name, { type }));
        return json<T>(
          await fetch(`${api.origin}/api/v1${path}`, {
            method: "POST",
            headers: { Authorization: `Bearer ${admin.token}` },
            body: form,
          }),
          201,
        );
      };
      const entry = entries.at(-1)!;
      const image = await upload<typeof Image.Type>(
        `${issuePath(first)}/images`,
        png,
        "issue.png",
        "image/png",
      );
      const attachment = await upload<typeof Attachment.Type>(
        `${issuePath(first)}/attachments`,
        new TextEncoder().encode("Example notes"),
        "notes.txt",
        "text/plain",
      );
      const shot = await upload<typeof IssueEvidenceImageUpload.Type>(
        `${issuePath(first)}/evidence/${entry.id}/images`,
        png,
        "evidence.png",
        "image/png",
      );
      const activity = () => request(`${issuePath(first)}/activity`);
      const before = await activity();
      const result = await read("", viewer);
      expect(
        result.items.flatMap((row) => row.evidence).find(({ id }) => id === entry.id),
      ).toMatchObject({ mediaRevision: 1 });
      const media = result.items.flatMap((row) => row.evidence.flatMap((entry) => entry.media));
      expect(media).toEqual([...shot.media]);
      expect(JSON.stringify(result)).not.toContain(image.id);
      expect(JSON.stringify(result)).not.toContain(attachment.mediaId);
      expect(shot.url).toBe(`/api/v1${issuePath(first)}/evidence/${entry.id}/images/${shot.id}`);
      const bytes = await api.call(shot.url, viewer.token);
      expect(bytes.status).toBe(200);
      expect(Buffer.from(await bytes.arrayBuffer())).toEqual(png);
      expect(await activity()).toEqual(before);
    });
  });
}
