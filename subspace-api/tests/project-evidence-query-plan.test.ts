import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { issueEvidence as sqliteEvidence, issues as sqliteIssues } from "../src/db/sqlite-schema";
import { issueEvidence as postgresEvidence, issues as postgresIssues } from "../src/schema";
import { projectEvidencePage } from "../src/stores/issue-evidence/project-query";
import { liveEvidenceForIssue } from "../src/stores/issue-evidence/query";
import { testDatabase } from "./entra-stack";
import { openProjectEvidenceFixture } from "./project-evidence-fixture";

type PostgresPlan = { "Subplan Name"?: string; Plans?: PostgresPlan[] };

function findSubplan(plan: PostgresPlan, name: string): PostgresPlan | undefined {
  if (plan["Subplan Name"] === name) return plan;
  for (const child of plan.Plans ?? []) {
    const match = findSubplan(child, name);
    if (match) return match;
  }
  return undefined;
}

async function json<T>(pending: Promise<Response>, status: number): Promise<T> {
  const response = await pending;
  const body = await response.text();
  expect(response.status, body).toBe(status);
  return JSON.parse(body) as T;
}

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(
    `project evidence query plan on ${engine}`,
    () => {
      let api: Awaited<ReturnType<typeof openProjectEvidenceFixture>>;
      beforeAll(async () => {
        api = await openProjectEvidenceFixture(engine);
      });
      afterAll(async () => {
        await api?.close();
      });

      test("plans evidence counts and absence checks with the live index after a long removal history", async () => {
        const { accessToken } = await json<{ accessToken: string }>(
          api.call("/api/v1/auth/dev/token", undefined, "POST", {
            email: "administrator@example.test",
            organisation: "example-plan",
          }),
          200,
        );
        const post = <T>(path: string, data: object) =>
          json<T>(api.call(`/api/v1${path}`, accessToken, "POST", data), 201);
        const { id: projectId } = await post<{ id: string }>("/projects", {
          key: "EVC",
          name: "Example evidence",
        });
        const { id: issueId } = await post<{ id: string }>("/issues", {
          projectId,
          title: "Work with evidence",
          summary: "Example work",
        });
        const { id: removedOnlyId } = await post<{ id: string }>("/issues", {
          projectId,
          title: "Work with removed evidence",
          summary: "Example work",
        });
        const { id: seedId } = await post<{ id: string }>(`/issues/${issueId}/evidence`, {
          title: "Proof",
        });
        const [seed] = await api.query<{ organisation_id: string }>(sql`
        select organisation_id from issue_evidence where id = ${seedId}
      `);
        const org = seed!.organisation_id;
        const id =
          engine === "postgres"
            ? sql`gen_random_uuid()`
            : sql`printf('00000000-0000-4000-8000-%012x', n)`;
        await api.query(sql`
        with recursive history(n) as (select 1 union all select n + 1 from history where n < 2000)
        insert into issue_evidence (id, organisation_id, issue_id, title, created_by_id, removed_by_id, removed_at)
        select ${id}, organisation_id, ${removedOnlyId}, 'Retired entry', created_by_id, created_by_id, created_at
        from issue_evidence cross join history where issue_evidence.id = ${seedId}
      `);
        await api.query(sql`analyze issue_evidence`);

        const issues = engine === "postgres" ? postgresIssues : sqliteIssues;
        const issueEvidence = engine === "postgres" ? postgresEvidence : sqliteEvidence;
        const liveEvidence = liveEvidenceForIssue(issueEvidence, issues.organisationId, issues.id);
        const absence = sql`
        select ${issues.id} from ${issues}
        where ${issues.organisationId} = ${org} and ${issues.projectId} = ${projectId}
          and not exists ${liveEvidence}
      `;
        const page = projectEvidencePage(
          engine,
          org,
          projectId,
          null,
          {
            groupBy: "tracker",
            state: "all",
            addedBy: "anyone",
            q: "",
          },
          2,
        );
        const explain =
          engine === "postgres" ? sql`explain (format json)` : sql`explain query plan`;
        const liveIndex = "issue_evidence_live_issue_created_idx";
        const absencePlan = await api.query(sql`${explain} ${absence}`);
        expect(JSON.stringify(absencePlan)).toContain(liveIndex);

        if (engine === "postgres") {
          const [row] = await api.query<{ "QUERY PLAN": { Plan: PostgresPlan }[] }>(
            sql`${explain} ${page}`,
          );
          const matching = findSubplan(row!["QUERY PLAN"][0]!.Plan, "CTE matching_entries");
          expect(matching).toBeDefined();
          expect(JSON.stringify(matching)).toContain(liveIndex);
        } else {
          const plan = await api.query<{ detail: string }>(sql`${explain} ${page}`);
          const matching = plan.find(({ detail }) => /^(SEARCH|SCAN) e\b/u.test(detail));
          expect(matching?.detail).toContain(liveIndex);
        }
      });
    },
  );
}
