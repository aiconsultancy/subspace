/**
 * WEB-28: how the portal is released. Everything on the tracker is done, each
 * issue with evidence, and its captain says so in `#example-anvil`.
 */
import type { IssueSeed } from "@/mocks/fixtures/issues.ts";

export const releases: readonly IssueSeed[] = [
  {
    key: "WEB-28",
    type: "tracker",
    title: "Release the portal in steps, and undo it in a minute",
    summary: "The tested build, to a few customers first.",
    description:
      "The release plan (WEB-DOC-3) moves customers in three steps, and must be able to take everybody back within five minutes. When we started, a release was built twice, the list of invited customers was part of the build, and it took half an hour to undo.",
    state: "done",
    priority: 2,
    owner: "rui",
    assignee: "moss",
    createdBy: "rui",
    labels: ["chore"],
    milestone: "M3 Open to every customer",
    created: "2026-11-16T14:00:00Z",
    updated: "2026-12-03T16:52:00Z",
    followers: ["ada", "joe"],
  },
  {
    key: "WEB-29",
    title: "Release the build that was tested",
    description:
      "The portal is built once for the checks and again for the release. Keep the first build, and release that one.",
    state: "done",
    priority: 2,
    owner: "rui",
    assignee: "moss",
    labels: ["chore"],
    parent: "WEB-28",
    estimate: 3,
    cycle: 1,
    milestone: "M3 Open to every customer",
    created: "2026-11-16T14:10:00Z",
    updated: "2026-11-24T15:15:00Z",
  },
  {
    key: "WEB-30",
    title: "Go back to the last release with one command",
    description:
      "Keep the last five releases ready to serve. One command puts the one before back, without a build.",
    state: "done",
    priority: 1,
    owner: "rui",
    assignee: "moss",
    labels: ["chore"],
    parent: "WEB-28",
    estimate: 3,
    cycle: 2,
    milestone: "M3 Open to every customer",
    created: "2026-11-16T14:20:00Z",
    updated: "2026-12-01T11:42:00Z",
  },
  {
    key: "WEB-31",
    title: "Release to a list of customers first",
    description:
      "The steps of WEB-DOC-3 are 200, 1,000 and 3,400 customers. The list of invited customers is in the code, so each step would need a build. Let a release name who gets it, and everyone else keep the page they have.",
    state: "done",
    priority: 2,
    owner: "rui",
    assignee: "moss",
    labels: ["web", "chore"],
    parent: "WEB-28",
    estimate: 5,
    cycle: 2,
    milestone: "M3 Open to every customer",
    created: "2026-11-16T14:30:00Z",
    updated: "2026-12-03T16:50:00Z",
  },
];
