import { describe, expect, it } from "vitest";

import {
  publishedLine,
  reportDateHeading,
  withoutNameHeading,
} from "./daily-update-view.ts";
import {
  listNames,
  projectCount,
  roleName,
  roleSource,
} from "./initiative-view.ts";
import { projectByline, projectSteps } from "./project-status.ts";
import { trackerCardTitle } from "./tracker-title.ts";

import type { InitiativeAccess } from "@/integrations/identity/types.ts";

const names: Readonly<Record<string, string>> = {
  parent: "Platform launch",
};

const nameOf = (id: string) => names[id];

function access(
  source: InitiativeAccess["source"],
  fromInitiativeId: string | null,
): InitiativeAccess {
  return {
    role: "contributor",
    source,
    fromInitiativeId,
    canEditWork: true,
    canManageSettings: false,
    canManageMembers: false,
    canTransferOwnership: false,
  };
}

describe("the initiative page's wording", () => {
  it.each([
    ["direct", "child", "set here"],
    ["inherited", "parent", "from Platform launch"],
    ["inherited", "hidden", "from an initiative above this one"],
    ["owner", "child", "as its owner"],
    ["owner", "parent", "as owner of Platform launch"],
    ["owner", "hidden", "as owner of an initiative above this one"],
    ["fleet", null, null],
  ] as const)("explains a %s role from %s", (source, from, expected) => {
    expect(roleSource(access(source, from), "child", nameOf)).toBe(expected);
  });

  it("names roles and counts projects", () => {
    expect(roleName(access("direct", null))).toBe("Contributor");
    expect(roleName(null)).toBeNull();
    expect(projectCount(0)).toBe("no projects yet");
    expect(projectCount(1)).toBe("1 project");
    expect(projectCount(3)).toBe("3 projects");
  });

  it("joins names in English", () => {
    expect(listNames(["A"])).toBe("A");
    expect(listNames(["A", "B"])).toBe("A and B");
    expect(listNames(["A", "B", "C"])).toBe("A, B and C");
  });
});

describe("a daily update", () => {
  it("heads a briefing with its calendar date", () => {
    expect(reportDateHeading("2026-12-03")).toBe("Thursday 3 December 2026");
    expect(reportDateHeading("soon")).toBe("soon");
  });

  it("says when it was published", () => {
    expect(publishedLine("2026-12-03", "not a time")).toBe("");
    expect(publishedLine("2026-12-03", "2026-12-03T12:30:00")).toBe(
      "Published 12:30",
    );
    expect(publishedLine("2026-11-21", "2026-11-23T09:02:00")).toBe(
      "Published 23 Nov 2026 at 09:02",
    );
  });

  it("drops a first heading that only repeats the initiative's name", () => {
    expect(
      withoutNameHeading("## Platform launch\n\nAll good.", "Platform launch"),
    ).toBe("All good.");
    expect(
      withoutNameHeading(
        "## Platform &amp; launch\n\nAll good.",
        "Platform & launch",
      ),
    ).toBe("All good.");
    expect(
      withoutNameHeading("## Weekly round-up\n\nAll good.", "Platform launch"),
    ).toBe("## Weekly round-up\n\nAll good.");
  });
});

describe("a project's status and trackers", () => {
  it("marks the current step and those before it", () => {
    expect(
      projectSteps("started").map((step) => [
        step.name,
        step.past,
        step.current,
      ]),
    ).toStrictEqual([
      ["Backlog", true, false],
      ["Planned", true, false],
      ["Started", false, true],
      ["Completed", false, false],
    ]);
  });

  it("puts paused before completed and ends a cancelled project", () => {
    expect(projectSteps("paused").map((step) => step.name)).toStrictEqual([
      "Backlog",
      "Planned",
      "Started",
      "Paused",
      "Completed",
    ]);
    expect(projectSteps("canceled").at(-1)).toStrictEqual({
      id: "canceled",
      name: "Cancelled",
      past: false,
      current: true,
    });
  });

  it("writes the byline from what the project has", () => {
    expect(projectByline("Ada Kim", "2026-10-01", "2027-01-29")).toBe(
      "Led by Ada Kim · 1 Oct 2026 to 29 Jan 2027",
    );
    expect(projectByline(null, "2026-10-01", null)).toBe("From 1 Oct 2026");
    expect(projectByline(null, null, "2027-01-29")).toBe("Target 29 Jan 2027");
    expect(projectByline(null, null, null)).toBe("");
  });

  it.each([
    ["Platform API: billing exports", "Billing exports"],
    ["Observability and alerts", "Observability and alerts"],
    ["Mobile app: offline mode", "Mobile app: offline mode"],
    [
      "Platform API and more words here too: x",
      "Platform API and more words here too: x",
    ],
    ["Platform API: ", "Platform API: "],
  ])("shortens %s", (title, expected) => {
    expect(trackerCardTitle(title, "Platform API")).toBe(expected);
  });
});
