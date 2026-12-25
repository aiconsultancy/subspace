import { expect } from "bun:test";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { channelStatusSources, type SourceTx } from "../src/channel-status-sources";
import type { Member } from "../src/identity";
import { postgresRows, sqliteRows } from "../src/stores/fleet-reads/queries";
import { starbaseRollup } from "../src/stores/starbase-rollup";

type Fixture = {
  fleet: { id: string };
  issue: { id: string; stateId: string; organisationId: string };
  completed: string;
  canceled: string;
  duplicate: string;
};

/** Exercise the activity lookup and outcome formatter together on the completed fixture issue. */
export function verifyTerminalTransitions(tx: SourceTx, owner: Member, fixture: Fixture) {
  return Effect.gen(function* () {
    const { completed, canceled, duplicate, issue, fleet } = fixture;
    const run = tx.backend === "postgres" ? postgresRows(tx.db) : sqliteRows(tx.db);
    const read = () =>
      channelStatusSources(tx, owner, fleet.id).pipe(
        Effect.map((sources) => sources.forShip(null)),
      );
    let previousStateId = completed;
    const record = (data: Record<string, string>) =>
      run(sql`insert into issue_activity (id, organisation_id, issue_id, kind, data)
        values (${crypto.randomUUID()}, ${issue.organisationId}, ${issue.id}, 'issue.changed', ${JSON.stringify(data)}) returning id`);
    const move = (stateId: string) =>
      Effect.gen(function* () {
        yield* run(sql`update issues set state_id=${stateId} where id=${issue.id} returning id`);
        yield* record({ previousStateId, stateId });
        previousStateId = stateId;
      });

    // Cover both directions of every pair of terminal states.
    let previousOutcomes = starbaseRollup(yield* read(), []).outcomes;
    const labels = new Map([
      [completed, "Completed"],
      [canceled, "Cancelled"],
      [duplicate, "Marked duplicate"],
    ]);
    for (const id of [canceled, duplicate, completed, duplicate, canceled, completed]) {
      yield* move(id);
      const { body, outcomes } = starbaseRollup({ ...(yield* read()), previousOutcomes }, []);
      previousOutcomes = outcomes;
      expect(body).toContain(labels.get(id)! + " WEB-1.");
      expect(body).not.toContain("Reopened");
    }

    // Incomplete historical activity cannot prove a return to open work.
    yield* record({ previousStateId: completed });
    yield* record({ previousStateId: "unknown", stateId: issue.stateId });
    expect((yield* read()).outcomeItems[0]!.lastClosure).toBeNull();

    // A real trip through an active state between checks must survive a later correction.
    yield* move(issue.stateId);
    yield* move(canceled);
    yield* move(completed);
    const facts = yield* read();
    const rollup = starbaseRollup({ ...facts, previousOutcomes }, []);
    expect(rollup.body).toContain("Reopened WEB-1. Completed WEB-1.");
    expect(starbaseRollup({ ...facts, previousOutcomes: rollup.outcomes }, []).reported).toBe(
      false,
    );
  });
}
