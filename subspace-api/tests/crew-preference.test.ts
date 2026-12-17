import { expect, test } from "bun:test";
import { Effect } from "effect";
import { fleetAccessGrants, fleets, organisations, users } from "../src/db/sqlite-schema";
import { SelectedDatabase } from "../src/db/selected";
import { sqliteRuntimeLayer } from "../src/db/sqlite-runtime";
import { validateOpenCodeRoster } from "../src/opencode-pairing-roster";
import { crewPreference, saveCrewPreference } from "../src/stores/opencode-pairings";
import { isolatedSqliteDatabase } from "./local-sqlite";

test("roster IDs match the display names by position and are unique within each ship", () => {
  const ship = {
    id: "officer-code-aster",
    name: "Aster",
    origin: "https://aster.example.test",
    crew: ["Pilot", "Engineer"],
  };
  validateOpenCodeRoster([ship]);
  validateOpenCodeRoster([{ ...ship, crewIds: ["pilot", "engineer"] }]);
  for (const crewIds of [["pilot"], ["pilot", "pilot"], ["Pilot", "engineer"]])
    expect(() => validateOpenCodeRoster([{ ...ship, crewIds }])).toThrow();
});

test("SQLite keeps preferences independent for two operators choosing the same crew", async () => {
  const fixture = await isolatedSqliteDatabase();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const selected = yield* SelectedDatabase;
        if (selected.backend !== "sqlite") throw new Error("Expected SQLite");
        const { db } = selected;
        const organisationId = crypto.randomUUID();
        const fleetId = crypto.randomUUID();
        yield* db
          .insert(organisations)
          .values({ id: organisationId, provider: "dev", externalId: "personal" });
        yield* db
          .insert(fleets)
          .values({ id: fleetId, organisationId, slug: "aster", name: "Aster" });
        const first = crypto.randomUUID(),
          second = crypto.randomUUID();
        const preferred = { officerId: "officer-code-aster", crewId: "pilot" };
        for (const userId of [first, second]) {
          yield* db
            .insert(users)
            .values({ id: userId, organisationId, subject: userId, displayName: "Operator" });
          yield* db
            .insert(fleetAccessGrants)
            .values({ organisationId, fleetId, userId, role: "admiral", pairing: true });
          expect(yield* crewPreference(fleetId, userId)).toBeNull();
          yield* saveCrewPreference(fleetId, userId, preferred);
        }
        yield* saveCrewPreference(fleetId, first, null);
        expect(yield* crewPreference(fleetId, first)).toBeNull();
        expect(yield* crewPreference(fleetId, second)).toEqual(preferred);
      }).pipe(Effect.provide(sqliteRuntimeLayer(fixture.path))),
    );
  } finally {
    await fixture.drop();
  }
});
