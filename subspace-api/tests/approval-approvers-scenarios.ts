import { expect, test, describe } from "bun:test";
import { Effect } from "effect";
import type { Member } from "../src/identity";

export type Mode = "organisation" | "scoped";
export type ApprovalRow = { readonly userId: string; readonly displayName: string };

export function approvalFixture(initiativeAccessMode: Mode) {
  const organisationId = crypto.randomUUID();
  const foreignOrganisationId = crypto.randomUUID();
  const user = (subject: string, displayName: string, values = {}) => ({
    id: crypto.randomUUID(),
    organisationId,
    subject,
    displayName,
    ...values,
  });
  const admin = user("admin", "Admin", { role: "admin" as const });
  const agentValues = {
    agentRank: "captain" as const,
    agentFleet: "alpha",
    agentModel: "example-model",
    agentIrcNick: "captain-ada",
    username: "captain-ada",
    registeredById: admin.id,
  };
  const users = {
    admin,
    lead: user("lead", "Lead"),
    rootOwner: user("root-owner", "Root Owner"),
    childOwner: user("child-owner", "Child Owner"),
    childMember: user("child-member", "Child Member"),
    rootContributor: user("root-contributor", "Root Contributor"),
    viewer: user("viewer", "Viewer"),
    stakeholder: user("stakeholder", "Stakeholder"),
    ancestorStakeholder: user("ancestor-stakeholder", "Ancestor Stakeholder"),
    inactive: user("inactive", "Inactive", { active: false }),
    agent: user("captain-ada", "Captain Ada", agentValues),
    tieA: user("tie-a", "Same Name"),
    tieB: user("tie-b", "Same Name"),
  };
  const foreign = {
    id: crypto.randomUUID(),
    organisationId: foreignOrganisationId,
    subject: "foreign",
    displayName: "Foreign",
  };
  const initiative = (ownerId: string, name: string, values = {}) => ({
    id: crypto.randomUUID(),
    organisationId,
    name,
    ownerId,
    ...values,
  });
  const root = initiative(users.rootOwner.id, "Root");
  const child = initiative(users.childOwner.id, "Child", { parentId: root.id });
  const archived = initiative(users.rootOwner.id, "Archived", { archived: true });
  const underArchived = initiative(users.childOwner.id, "Under Archived", {
    parentId: archived.id,
  });
  const membership = (initiativeId: string, userId: string, role: "contributor" | "viewer") => ({
    organisationId,
    initiativeId,
    userId,
    role,
  });
  const stakeholder = (initiativeId: string, userId: string) => ({
    organisationId,
    initiativeId,
    name: "Stakeholder",
    role: "Approver",
    slackHandle: "@stakeholder",
    userId,
  });
  return {
    organisationId,
    foreignOrganisationId,
    initiativeAccessMode,
    users,
    foreign,
    initiatives: { root, child, archived, underArchived },
    memberships: [
      membership(root.id, users.rootContributor.id, "contributor"),
      membership(child.id, users.childMember.id, "contributor"),
      membership(child.id, users.viewer.id, "viewer"),
      membership(child.id, users.inactive.id, "contributor"),
      membership(child.id, users.agent.id, "contributor"),
      membership(child.id, users.tieA.id, "contributor"),
      membership(child.id, users.tieB.id, "contributor"),
    ],
    stakeholders: [
      stakeholder(child.id, users.stakeholder.id),
      stakeholder(root.id, users.ancestorStakeholder.id),
    ],
  };
}

export type ApprovalFixture = ReturnType<typeof approvalFixture>;

export type ApprovalBackend = {
  readonly member: (id: string) => Effect.Effect<Member, unknown>;
  readonly candidates: (
    member: Member,
    initiativeId: string | null,
    onlyUserId?: string,
  ) => Effect.Effect<readonly ApprovalRow[], unknown>;
  readonly validate: (
    member: Member,
    initiativeId: string | null,
    input: Readonly<Record<string, string>>,
    enabled: ReadonlySet<string>,
  ) => Effect.Effect<Readonly<Record<string, string>>, unknown>;
  readonly active: (member: Member, id: string) => Effect.Effect<boolean, unknown>;
  readonly seedProject: (data: ApprovalFixture) => Effect.Effect<void, unknown>;
  readonly list: (
    member: Member,
    reference: string,
  ) => Effect.Effect<{ readonly items: readonly ApprovalRow[] }, unknown>;
};

/** Runs `use` against one backend seeded with the fixture, and releases the backend afterwards. */
export type ApprovalHarness = (
  mode: Mode,
  use: (backend: ApprovalBackend, data: ApprovalFixture) => Effect.Effect<void, unknown>,
) => Promise<void>;

const row = (user: { readonly id: string; readonly displayName: string }): ApprovalRow => ({
  userId: user.id,
  displayName: user.displayName,
});

const sortedIds = (...ids: string[]) => [...ids].sort();

export function approvalScenarios(harness: ApprovalHarness) {
  test("lists organisation-wide candidates on the initiative itself", () =>
    harness("organisation", (backend, data) =>
      Effect.gen(function* () {
        const { users, initiatives } = data;
        const lead = yield* backend.member(users.lead.id);
        const [tieA, tieB] = sortedIds(users.tieA.id, users.tieB.id);
        expect(yield* backend.candidates(lead, initiatives.child.id)).toEqual([
          row(users.childMember),
          row(users.childOwner),
          { userId: tieA!, displayName: "Same Name" },
          { userId: tieB!, displayName: "Same Name" },
          row(users.stakeholder),
          row(users.viewer),
        ]);
      }),
    ));

  test("scopes candidates to contributors along the initiative branch", () =>
    harness("scoped", (backend, data) =>
      Effect.gen(function* () {
        const { users, initiatives } = data;
        const lead = yield* backend.member(users.lead.id);
        const [tieA, tieB] = sortedIds(users.tieA.id, users.tieB.id);
        expect(yield* backend.candidates(lead, initiatives.child.id)).toEqual([
          row(users.childMember),
          row(users.childOwner),
          row(users.rootContributor),
          row(users.rootOwner),
          { userId: tieA!, displayName: "Same Name" },
          { userId: tieB!, displayName: "Same Name" },
        ]);
      }),
    ));

  test("limits standalone approval candidates to administrators in scoped mode", () =>
    harness("scoped", (backend, data) =>
      Effect.gen(function* () {
        const lead = yield* backend.member(data.users.lead.id);
        expect(yield* backend.candidates(lead, null)).toEqual([row(data.users.admin)]);
        expect(yield* backend.candidates(lead, data.initiatives.archived.id)).toEqual([]);
        expect(yield* backend.candidates(lead, data.initiatives.underArchived.id)).toEqual([]);
      }),
    ));

  test("filters to one user and keeps the write-scope rule", () =>
    harness("scoped", (backend, data) =>
      Effect.gen(function* () {
        const { users, initiatives } = data;
        const lead = yield* backend.member(users.lead.id);
        const child = initiatives.child.id;
        expect(yield* backend.candidates(lead, child, users.childMember.id.toUpperCase())).toEqual([
          row(users.childMember),
        ]);
        expect(yield* backend.candidates(lead, child, users.viewer.id)).toEqual([]);
        expect(yield* backend.candidates(lead, child, users.stakeholder.id)).toEqual([]);
      }),
    ));

  test("keeps a stakeholder and viewer candidate in organisation mode", () =>
    harness("organisation", (backend, data) =>
      Effect.gen(function* () {
        const { users, initiatives } = data;
        const lead = yield* backend.member(users.lead.id);
        expect(yield* backend.candidates(lead, initiatives.child.id, users.stakeholder.id)).toEqual(
          [row(users.stakeholder)],
        );
        expect(yield* backend.candidates(lead, initiatives.child.id, users.viewer.id)).toEqual([
          row(users.viewer),
        ]);
      }),
    ));

  test("validates approver choices against the candidate list", () =>
    harness("scoped", (backend, data) =>
      Effect.gen(function* () {
        const { users, initiatives } = data;
        const lead = yield* backend.member(users.lead.id);
        const child = initiatives.child.id;
        const enabled = new Set(["spec", "requirements"]);
        expect(
          yield* backend.validate(
            lead,
            child,
            { Spec: users.childMember.id.toUpperCase() },
            enabled,
          ),
        ).toEqual({ spec: users.childMember.id });
        expect(yield* backend.validate(lead, child, {}, enabled)).toEqual({});
        const invalid: ReadonlyArray<Readonly<Record<string, string>>> = [
          { spec: users.childMember.id, SPEC: users.childOwner.id },
          { design: users.childMember.id },
          { spec: users.viewer.id },
          { spec: users.agent.id },
          { spec: users.inactive.id },
          { spec: data.foreign.id },
        ];
        for (const input of invalid) {
          expect(yield* Effect.flip(backend.validate(lead, child, input, enabled))).toMatchObject({
            status: 400,
          });
        }
      }),
    ));

  test("accepts a viewer approver in organisation mode only", () =>
    harness("organisation", (backend, data) =>
      Effect.gen(function* () {
        const { users, initiatives } = data;
        const lead = yield* backend.member(users.lead.id);
        expect(
          yield* backend.validate(
            lead,
            initiatives.child.id,
            { spec: users.viewer.id },
            new Set(["spec"]),
          ),
        ).toEqual({ spec: users.viewer.id });
      }),
    ));

  test("reports only active human members as approval users", () =>
    harness("scoped", (backend, data) =>
      Effect.gen(function* () {
        const { users } = data;
        const lead = yield* backend.member(users.lead.id);
        expect(yield* backend.active(lead, users.childMember.id)).toBe(true);
        expect(yield* backend.active(lead, users.childMember.id.toUpperCase())).toBe(true);
        expect(yield* backend.active(lead, users.agent.id)).toBe(false);
        expect(yield* backend.active(lead, users.inactive.id)).toBe(false);
        expect(yield* backend.active(lead, data.foreign.id)).toBe(false);
        expect(yield* backend.active(lead, crypto.randomUUID())).toBe(false);
      }),
    ));

  describe("project approver listing", () => {
    test("lets the project lead list candidates while scoped", () =>
      harness("scoped", (backend, data) =>
        Effect.gen(function* () {
          yield* backend.seedProject(data);
          const lead = yield* backend.member(data.users.childOwner.id);
          const { items } = yield* backend.list(lead, "APP");
          expect(items.map(({ userId }) => userId)).toEqual([
            data.users.childMember.id,
            data.users.childOwner.id,
            data.users.rootContributor.id,
            data.users.rootOwner.id,
            ...sortedIds(data.users.tieA.id, data.users.tieB.id),
          ]);
        }),
      ));

    test("refuses non-lead members, viewers and projects outside scope", () =>
      harness("scoped", (backend, data) =>
        Effect.gen(function* () {
          yield* backend.seedProject(data);
          const member = yield* backend.member(data.users.childMember.id);
          expect(yield* Effect.flip(backend.list(member, "APP"))).toMatchObject({ status: 403 });
          const viewer = yield* backend.member(data.users.viewer.id);
          expect(yield* Effect.flip(backend.list(viewer, "APP"))).toMatchObject({ status: 403 });
          const lead = yield* backend.member(data.users.lead.id);
          expect(yield* Effect.flip(backend.list(lead, "APP"))).toMatchObject({ status: 404 });
        }),
      ));

    test("lets an organisation admin list candidates", () =>
      harness("scoped", (backend, data) =>
        Effect.gen(function* () {
          yield* backend.seedProject(data);
          const admin = yield* backend.member(data.users.admin.id);
          const { items } = yield* backend.list(admin, "APP");
          expect(items.length).toBe(6);
        }),
      ));
  });
}
