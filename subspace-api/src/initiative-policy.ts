import { Effect } from "effect";
import type { Database } from "./db";
import { onBackend } from "./db/selected";
import type { Member } from "./identity";
import type { InitiativeScopeNode } from "./initiative-access";
import type {
  initiativeAuthorisation,
  InitiativeAccessMode,
  InitiativeCaller,
} from "./stores/initiative-access/policy";
export {
  readableIssueExists,
  readableIssueIds,
  readableProjectIds,
} from "./stores/initiative-access/postgres";
export { visibleProjectFilter } from "./stores/initiative-access/query";
import { postgresInitiativeAuthorisation } from "./stores/initiative-access/postgres";
import { sqliteInitiativeAuthorisation } from "./stores/initiative-access/sqlite";

export {
  initiativeAccessDto,
  requireProjectContributor,
  waitingForInitiative,
  type InitiativePolicy,
} from "./stores/initiative-access/policy";

type Db = (typeof Database)["Service"];

export const initiativeMode = (db: Db, member: Pick<Member, "organisationId">) =>
  postgresInitiativeAuthorisation(db).mode(member);

export const loadInitiativePolicy = (
  db: Db,
  member: InitiativeCaller,
  knownRows?: ReadonlyMap<string, InitiativeScopeNode>,
  knownMode?: InitiativeAccessMode,
) => postgresInitiativeAuthorisation(db).load(member, knownRows, knownMode);

export const scopedInitiativePolicy = (db: Db, member: InitiativeCaller) =>
  postgresInitiativeAuthorisation(db).scoped(member);

export const usersInInitiativeScope = (
  db: Db,
  organisationId: string,
  rows: ReadonlyMap<string, InitiativeScopeNode>,
  people: readonly Member[],
  initiativeIds: ReadonlySet<string>,
  unplacedProject = false,
  contributor = false,
  projects: readonly { id: string; initiativeId: string | null }[] = [],
) =>
  postgresInitiativeAuthorisation(db).usersInScope(
    organisationId,
    rows,
    people,
    initiativeIds,
    unplacedProject,
    contributor,
    projects,
  );

export const requireProjectPeople = (
  db: Db,
  member: Member,
  project: { id: string; initiativeId: string | null },
  people: readonly Member[],
) => postgresInitiativeAuthorisation(db).requirePeople(member, project, people);

export const requireScopedAdmin = (db: Db, member: Member) =>
  postgresInitiativeAuthorisation(db).requireAdmin(member);

export const currentInitiativeActor = (db: Db, member: Member) =>
  postgresInitiativeAuthorisation(db).currentActor(member);

export const currentScopedActor = <M extends InitiativeCaller>(db: Db, member: M) =>
  postgresInitiativeAuthorisation(db).currentScopedActor(member);

export const requireProjectWrite = (
  db: Db,
  member: Member,
  project: { id: string; initiativeId: string | null },
) => postgresInitiativeAuthorisation(db).requireProjectWrite(member, project);

export const initiativeProfile = (member: Member) => {
  const read = (authorisation: ReturnType<typeof initiativeAuthorisation>) =>
    Effect.map(authorisation.callerAccess(member), (access) =>
      authorisation.profile(member, access),
    );
  return onBackend({
    postgres: (db) => read(postgresInitiativeAuthorisation(db)),
    sqlite: ({ db }) => read(sqliteInitiativeAuthorisation(db)),
  });
};
