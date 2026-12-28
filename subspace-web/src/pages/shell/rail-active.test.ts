import { describe, expect, it } from "vitest";

import { activeRailItem } from "./rail-active.ts";

describe("activeRailItem", () => {
  it.each([
    ["/issues/mine", {}, "myIssues"],
    ["/channels/comms", {}, "channels"],
    ["/issues", { project: "PLAT" }, "issues"],
    ["/issues/PLAT-4", {}, "issues"],
    ["/trackers", { project: "PLAT" }, "trackers"],
    ["/projects", {}, "projects"],
    ["/projects/EVIDENCE", {}, "projects"],
    ["/project-evidence", { project: "PLAT" }, "projectEvidence"],
    ["/project-evidence/", {}, "projectEvidence"],
    ["/projects", { initiative: "abc" }, "initiative:abc"],
    ["/projects/PLAT", { initiative: "abc" }, "projects"],
    ["/decisions/D-00042-PLAT", {}, "decisions"],
    ["/admin/people", {}, "admin"],
    ["/admin/access", { initiative: "abc" }, "admin"],
    ["/admin/fleet-access", {}, "admin"],
    ["/admin/fleet-activity", {}, "admin"],
    ["/admin/document-types", {}, "admin"],
    ["/documents", {}, "documents"],
    ["/documents/PLAT-DOC-4", {}, "documents"],
    ["/issuesx", {}, null],
  ] as const)("marks %s %o as %s", (pathname, search, item) => {
    expect(activeRailItem(pathname, search)).toBe(item);
  });
});
