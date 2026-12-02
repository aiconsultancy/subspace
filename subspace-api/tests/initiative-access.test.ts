import { describe, expect, test } from "bun:test";
import { initiativeAccess, type InitiativeScopeNode } from "../src/initiative-access";

const person = { id: "reader", role: "member" as const, agentRank: null, agentFleetId: null };
const agent = { ...person, id: "officer", agentRank: "captain" as const, agentFleetId: "fleet-a" };

function node(id: string, options: Partial<InitiativeScopeNode> = {}) {
  return { id, parentId: null, ownerId: "someone", fleetId: null, archived: false, ...options };
}

function tree(...rows: InitiativeScopeNode[]) {
  return new Map(rows.map((row) => [row.id, row]));
}

describe("initiative access resolution", () => {
  const rows = tree(
    node("parent", { ownerId: person.id, fleetId: "fleet-a" }),
    node("child", { parentId: "parent" }),
    node("other-fleet", { parentId: "parent", fleetId: "fleet-b" }),
    node("private"),
  );

  test("a direct child Viewer takes precedence over inherited ownership", () => {
    const grants = initiativeAccess(
      rows,
      person,
      new Map([
        ["parent", "viewer"],
        ["child", "viewer"],
      ]),
      "scoped",
    );
    expect(grants.get("parent")).toMatchObject({
      role: "owner",
      source: "owner",
      fromInitiativeId: "parent",
    });
    expect(grants.get("child")).toMatchObject({
      role: "viewer",
      source: "direct",
      fromInitiativeId: "child",
    });
    expect(grants.get("other-fleet")).toMatchObject({
      role: "contributor",
      source: "inherited",
      fromInitiativeId: "parent",
    });
    expect(grants.has("private")).toBe(false);
  });

  test("an agent falls back to its fleet's branch and honours closer fleets", () => {
    const grants = initiativeAccess(rows, agent, new Map(), "scoped");
    expect(grants.get("child")).toMatchObject({
      role: "contributor",
      source: "fleet",
      fromInitiativeId: "parent",
    });
    expect(grants.has("other-fleet")).toBe(false);
    expect(grants.has("private")).toBe(false);
  });

  test("an explicit membership can narrow a fleet grant or add another branch", () => {
    const grants = initiativeAccess(
      rows,
      agent,
      new Map([
        ["child", "viewer"],
        ["private", "contributor"],
      ]),
      "scoped",
    );
    expect(grants.get("child")).toMatchObject({ role: "viewer", source: "direct" });
    expect(grants.get("private")).toMatchObject({ role: "contributor", source: "direct" });
  });

  test("a human organisation admin and organisation mode retain broad reads", () => {
    expect(
      initiativeAccess(rows, { ...person, role: "admin" }, new Map(), "scoped").get("private"),
    ).toMatchObject({ role: null, source: "organisationAdmin" });
    expect(initiativeAccess(rows, person, new Map(), "organisation").get("private")).toMatchObject({
      role: null,
      source: "organisation",
    });
  });

  test("archived ancestors are marked and corrupt paths grant no access", () => {
    const branches = tree(
      node("root", { ownerId: person.id, archived: true }),
      node("retained", { parentId: "root" }),
      node("broken", { ownerId: person.id, parentId: "missing" }),
      node("cycle", { ownerId: person.id, parentId: "cycle" }),
    );
    const grants = initiativeAccess(branches, person, new Map(), "scoped");
    expect(grants.get("retained")?.archived).toBe(true);
    expect(grants.has("broken")).toBe(false);
    expect(grants.has("cycle")).toBe(false);
  });
});
