import { describe, expect, it } from "vitest";

import { apiErrorFor } from "@/lib/api/errors.ts";

import {
  accessLines,
  accessRows,
  awaitingAccess,
  buildInitiativeIndex,
  busyRoster,
  describeAccessLine,
  describeRoleReplacement,
  describeRosterChange,
  describeRosterReadProblem,
  rosterWriteProblem,
  initiativeChain,
  initiativeTree,
  ownedAbove,
  peopleCsv,
  peopleCsvName,
  planRoleChange,
  replacedRole,
  staleRoster,
  treeOrder,
} from "./roster.ts";

import type { AncestorRoster } from "./roster.ts";
import type {
  InitiativeName,
  PersonRow,
  Roster,
} from "@/integrations/admin/types.ts";

const platform: InitiativeName = {
  id: "plat",
  name: "Platform launch",
  parentId: null,
};

const payments: InitiativeName = {
  id: "pay",
  name: "Payments",
  parentId: "plat",
};

const cards: InitiativeName = { id: "cards", name: "Cards", parentId: "pay" };

const mobile: InitiativeName = {
  id: "mob",
  name: "Mobile client",
  parentId: null,
};

const all = [payments, mobile, cards, platform];

function problem(status: number, extra: Record<string, unknown> = {}) {
  return { type: "about:blank", title: "T", status, ...extra };
}

function person(overrides: Partial<PersonRow> = {}): PersonRow {
  return {
    id: "p1",
    displayName: "Jonas Weber",
    username: "jonas",
    kind: "human",
    email: "jonas@example.test",
    initiativeMemberships: [],
    ownedInitiativeIds: [],
    lastActiveAt: null,
    ...overrides,
  };
}

function roster(overrides: Partial<Roster> = {}): Roster {
  return {
    initiativeId: "pay",
    ownerId: "owner",
    version: 1,
    members: [],
    ...overrides,
  };
}

describe("the initiative tree", () => {
  it("nests sub-initiatives under their parent, by name", () => {
    const tree = initiativeTree(all);

    expect(tree.map((node) => node.initiative.name)).toStrictEqual([
      "Mobile client",
      "Platform launch",
    ]);
    expect(treeOrder(tree).map((item) => item.name)).toStrictEqual([
      "Mobile client",
      "Platform launch",
      "Payments",
      "Cards",
    ]);
  });

  it("puts an initiative whose parent is not listed at the top", () => {
    const tree = initiativeTree([payments, mobile]);

    expect(treeOrder(tree).map((item) => item.id)).toStrictEqual([
      "mob",
      "pay",
    ]);
  });

  it("survives a parent loop", () => {
    const a = { id: "a", name: "A", parentId: "b" };
    const b = { id: "b", name: "B", parentId: "a" };

    expect(initiativeChain("a", [a, b]).map((item) => item.id)).toStrictEqual([
      "a",
      "b",
    ]);
  });

  it("lists the chain nearest first", () => {
    expect(initiativeChain("cards", all).map((item) => item.id)).toStrictEqual([
      "cards",
      "pay",
      "plat",
    ]);
  });
});

describe("a person's access lines", () => {
  it("covers sub-initiatives, and the nearest role wins", () => {
    const lines = accessLines(
      person({
        initiativeMemberships: [
          { initiativeId: "plat", role: "viewer" },
          { initiativeId: "pay", role: "contributor" },
        ],
      }),
      all,
    );

    expect(lines.map((line) => describeAccessLine(line))).toStrictEqual([
      "Platform launch: Viewer",
      "Payments: Contributor",
      "Cards: Contributor, from Payments",
    ]);
  });

  it("makes an owner a contributor below, whatever is set there", () => {
    const lines = accessLines(
      person({
        ownedInitiativeIds: ["plat"],
        initiativeMemberships: [{ initiativeId: "pay", role: "viewer" }],
      }),
      all,
    );

    expect(lines.map((line) => describeAccessLine(line))).toStrictEqual([
      "Platform launch: Owner (contributor)",
      "Payments: Owner (contributor), from Platform launch (Viewer set here doesn’t apply)",
      "Cards: Owner (contributor), from Platform launch",
    ]);
  });

  it("names initiatives it cannot see as another initiative", () => {
    const lines = accessLines(
      person({
        initiativeMemberships: [{ initiativeId: "gone", role: "viewer" }],
      }),
      all,
    );

    expect(lines.map((line) => describeAccessLine(line))).toStrictEqual([
      "Another initiative: Viewer",
    ]);
  });

  it("matches raw-array output when reusing a prebuilt InitiativeIndex across edge cases", () => {
    const orphan: InitiativeName = {
      id: "orphan",
      name: "Orphan",
      parentId: "missing-parent",
    };

    const selfLoop: InitiativeName = {
      id: "self",
      name: "Self loop",
      parentId: "self",
    };

    const cycleA: InitiativeName = {
      id: "cyc-a",
      name: "Cycle A",
      parentId: "cyc-b",
    };

    const cycleB: InitiativeName = {
      id: "cyc-b",
      name: "Cycle B",
      parentId: "cyc-a",
    };

    const edgeInitiatives = [...all, orphan, selfLoop, cycleA, cycleB];
    const index = buildInitiativeIndex(edgeInitiatives);

    const cases: readonly PersonRow[] = [
      person({ id: "empty" }),
      person({
        id: "mixed",
        ownedInitiativeIds: ["plat", "orphan", "unlisted-owner"],
        initiativeMemberships: [
          { initiativeId: "pay", role: "viewer" },
          { initiativeId: "self", role: "contributor" },
          { initiativeId: "cyc-a", role: "viewer" },
          { initiativeId: "unlisted-owner", role: "viewer" },
          { initiativeId: "unlisted-member", role: "contributor" },
        ],
      }),
      person({
        id: "deep-override",
        initiativeMemberships: [
          { initiativeId: "plat", role: "viewer" },
          { initiativeId: "cards", role: "contributor" },
        ],
      }),
    ];

    for (const candidate of cases) {
      expect(accessLines(candidate, index)).toStrictEqual(
        accessLines(candidate, edgeInitiatives),
      );
    }

    expect(index.chainOf("cards")).toBe(index.chainOf("cards"));
    expect(index.chainOf("cyc-a").map((item) => item.id)).toStrictEqual([
      "cyc-a",
      "cyc-b",
    ]);
  });

  it("scales linearly with a prebuilt InitiativeIndex across many people and initiatives", () => {
    const initiatives: InitiativeName[] = [];

    for (let root = 0; root < 50; root++) {
      const rootId = `root-${String(root).padStart(3, "0")}`;

      initiatives.push({
        id: rootId,
        name: `Root ${String(root).padStart(3, "0")}`,
        parentId: null,
      });

      for (let child = 0; child < 9; child++) {
        initiatives.push({
          id: `${rootId}-c-${String(child)}`,
          name: `Child ${String(child)}`,
          parentId: rootId,
        });
      }
    }

    const index = buildInitiativeIndex(initiatives);

    const owners = Array.from({ length: 50 }, (_, i) =>
      person({
        id: `o-${String(i)}`,
        ownedInitiativeIds: [`root-${String(i).padStart(3, "0")}`],
        initiativeMemberships: [
          {
            initiativeId: `root-${String((i + 1) % 50).padStart(3, "0")}-c-0`,
            role: "viewer",
          },
        ],
      }),
    );

    const members = Array.from({ length: 450 }, (_, i) =>
      person({
        id: `m-${String(i)}`,
        initiativeMemberships: [
          {
            initiativeId: `root-${String(i % 50).padStart(3, "0")}-c-0`,
            role: "viewer",
          },
        ],
      }),
    );

    const people = [...owners, ...members];

    const started = performance.now();
    let totalLines = 0;

    for (const row of people) totalLines += accessLines(row, index).length;

    const elapsedMs = performance.now() - started;

    expect(totalLines).toBe(50 * 10 + 500);
    expect(elapsedMs).toBeLessThan(5000);
  });
});

describe("an initiative's access rows", () => {
  const above: AncestorRoster[] = [
    {
      initiative: platform,
      roster: roster({
        initiativeId: "plat",
        ownerId: "ada",
        members: [
          { userId: "noor", displayName: "Noor Haddad", role: "viewer" },
          { userId: "rui", displayName: "Rui Barros", role: "contributor" },
          { userId: "jonas", displayName: "Jonas Weber", role: "viewer" },
        ],
      }),
    },
  ];

  const here = roster({
    ownerId: "jonas",
    members: [
      { userId: "noor", displayName: "Noor Haddad", role: "contributor" },
      { userId: "ada", displayName: "Ada Kim", role: "viewer" },
    ],
  });

  it("lists owners above, roles set here and inherited roles", () => {
    const rows = accessRows(here, above);

    expect(rows.owners).toStrictEqual([
      {
        userId: "ada",
        from: platform,
        member: { userId: "ada", displayName: "Ada Kim", role: "viewer" },
      },
    ]);
    expect(rows.members).toStrictEqual([
      {
        member: {
          userId: "noor",
          displayName: "Noor Haddad",
          role: "contributor",
        },
        replaces: { role: "viewer", from: platform },
      },
    ]);
    expect(rows.inherited).toStrictEqual([
      {
        userId: "rui",
        displayName: "Rui Barros",
        role: "contributor",
        from: platform,
      },
    ]);
  });

  it("finds the role a membership replaces and an ownership above", () => {
    expect(replacedRole("rui", above)).toStrictEqual({
      role: "contributor",
      from: platform,
    });
    expect(replacedRole("mei", above)).toBeNull();
    expect(ownedAbove("ada", above)).toBe(platform);
    expect(ownedAbove("rui", above)).toBeNull();
  });

  it("lists this owner only when a membership is also set here", () => {
    const rows = accessRows(
      roster({
        ownerId: "jonas",
        members: [
          { userId: "jonas", displayName: "Jonas Weber", role: "viewer" },
        ],
      }),
      [],
    );

    expect(rows.owners).toStrictEqual([
      {
        userId: "jonas",
        from: null,
        member: { userId: "jonas", displayName: "Jonas Weber", role: "viewer" },
      },
    ]);
    expect(rows.members).toStrictEqual([]);
  });
});

describe("planning a roster change", () => {
  const current = roster({
    members: [{ userId: "noor", displayName: "Noor Haddad", role: "viewer" }],
  });

  it.each([
    ["owner", "viewer", { kind: "owner" }],
    ["noor", "viewer", { kind: "none" }],
    [
      "noor",
      "contributor",
      { kind: "set", role: "contributor", previous: "viewer" },
    ],
    ["noor", null, { kind: "remove", previous: "viewer" }],
    ["mei", null, { kind: "none" }],
    ["mei", "viewer", { kind: "set", role: "viewer", previous: null }],
  ] as const)("plans %s → %s", (userId, role, plan) => {
    expect(planRoleChange(current, userId, role)).toStrictEqual(plan);
  });

  const fromPlatform = { role: "contributor", from: platform } as const;

  it.each([
    ["mei", "Mei Lin", "viewer", null, "Mei Lin can now view Payments."],
    [
      "mei",
      "Mei Lin",
      "contributor",
      null,
      "Mei Lin can now contribute to Payments.",
    ],
    [
      "mei",
      "Mei Lin",
      "viewer",
      fromPlatform,
      "Mei Lin is now a viewer in Payments, set here.",
    ],
    [
      "noor",
      "Noor Haddad",
      "contributor",
      null,
      "Noor Haddad is now a contributor in Payments.",
    ],
    [
      "noor",
      "Noor Haddad",
      null,
      null,
      "Noor Haddad no longer has access to Payments.",
    ],
    [
      "noor",
      "Noor Haddad",
      null,
      fromPlatform,
      "Noor Haddad is now a contributor in Payments, from Platform launch.",
    ],
  ] as const)(
    "describes %s → %s",
    (userId, name, role, inherited, sentence) => {
      expect(
        describeRosterChange(
          name,
          "Payments",
          planRoleChange(current, userId, role),
          inherited,
        ),
      ).toBe(sentence);
    },
  );

  it("warns before replacing a role", () => {
    expect(
      describeRoleReplacement(
        "Noor Haddad",
        "Payments",
        "viewer",
        "contributor",
      ),
    ).toBe(
      "Noor Haddad is already a viewer in Payments. Choose Change role to make them a contributor.",
    );
  });

  it("explains a failed write", () => {
    expect(
      rosterWriteProblem(apiErrorFor(409, problem(409, { currentVersion: 3 }))),
    ).toBe(staleRoster);
    expect(
      describeRosterReadProblem(
        apiErrorFor(409, problem(409, { currentVersion: 3 })),
      ),
    ).toBe(busyRoster);
    expect(
      rosterWriteProblem(
        apiErrorFor(
          403,
          problem(403, {
            detail: "Initiative membership requires a human administrator.",
          }),
        ),
      ),
    ).toBe("Initiative membership requires a human administrator.");
    expect(rosterWriteProblem(apiErrorFor(404, problem(404)))).toBe(
      "This initiative isn’t available. It doesn’t exist, or you don’t have access to it.",
    );
  });
});

describe("people awaiting access", () => {
  const rows = [
    person({ id: "a" }),
    person({
      id: "b",
      initiativeMemberships: [{ initiativeId: "plat", role: "viewer" }],
    }),
    person({ id: "c", ownedInitiativeIds: ["plat"] }),
    person({ id: "d" }),
    person({ id: "e" }),
    person({ id: "f", kind: "agent" }),
  ];

  it("leaves out people with access, administrators and those dismissed", () => {
    expect(
      awaitingAccess(rows, new Set(["d"]), new Set(["e"])).map((row) => row.id),
    ).toStrictEqual(["a"]);
  });
});

describe("the People export", () => {
  it("writes one quoted row per person and guards formulas", () => {
    const csv = peopleCsv(
      [
        person({
          displayName: "=Weber, Jonas",
          initiativeMemberships: [{ initiativeId: "plat", role: "viewer" }],
          lastActiveAt: "2026-11-28T15:30:00Z",
        }),
        person({ id: "ada", displayName: "Ada Kim", username: null }),
      ],
      all,
      new Set(["ada"]),
    );

    expect(csv).toBe(
      [
        "Name,Username,Email,Access,Last active",
        `"'=Weber, Jonas",jonas,jonas@example.test,"Platform launch: Viewer; Payments: Viewer, from Platform launch; Cards: Viewer, from Platform launch",2026-11-28T15:30:00Z`,
        "Ada Kim,,jonas@example.test,Administrator (every initiative),",
        "",
      ].join("\r\n"),
    );
  });

  it("names the file by the day", () => {
    expect(peopleCsvName(new Date(2026, 11, 4, 9))).toBe(
      "subspace-people-2026-12-04.csv",
    );
  });

  it("includes the membership grants of an Entra-only administrator", () => {
    const admin = person({
      id: "casey",
      isAdmin: true,
      isAdminForAllSignIns: false,
      initiativeMemberships: [{ initiativeId: "plat", role: "viewer" }],
    });

    expect(peopleCsv([admin], all, new Set([admin.id]))).toContain(
      "Administrator (every initiative with Entra sign-in); Platform launch: Viewer",
    );
  });
});
