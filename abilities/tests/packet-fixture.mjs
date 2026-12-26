import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { source } from "./collection.mjs";
export { head, base, mergeBase, url, issue, fixture, github, page, decision, attachment };
const head = "a".repeat(40),
  base = "b".repeat(40),
  mergeBase = "c".repeat(40);
const url = "https://github.com/example/navigation/pull/42";
const issue = {
  id: "i1",
  identifier: "NAV-1",
  projectKey: "NAV",
  type: "issue",
  state: { name: "Open", type: "started" },
  assignee: null,
  blocked: false,
  priority: 1,
  title: "Test a boat",
  summary: "The boat must float.",
  description: "Who observes?",
  parent: null,
  version: 3,
};
const doc = { reference: "DOC-1", revision: 5, issueId: "i1", title: "Trial", archived: false };
const attachment = {
  publicFileId: "FILE-1",
  fileName: "boat.txt",
  version: 1,
  sizeBytes: 2,
  sha256: head,
  contentType: "text/plain",
};
const decision = {
  identifier: "D-00001-NAV",
  projectKey: "NAV",
  title: "Choose a location",
  status: "proposed",
  decidedOn: "2026-01-02",
  decision: "London",
  context: "",
  why: "",
  alternatives: "",
  implications: "",
  options: [],
  answerNotes: null,
  answer: { option: null, other: null, notes: "" },
};
const page = (items = [], nextCursor = null) => Response.json({ items, nextCursor });

function fixture(mode, path) {
  switch (path) {
    case "/issues/NAV-1":
      return Response.json(issue);
    case "/issues/NAV-1/comments":
      return page();
    case "/issues/NAV-1/relations":
      return page([{ ...issue, identifier: "NAV-2", kind: "blocks" }]);
    case "/decisions":
      return page([decision]);
    case "/decisions/D-00001-NAV":
      return Response.json(
        mode === "answer"
          ? { ...decision, status: "accepted", customAnswer: "Use the harbour" }
          : decision,
      );
    case "/projects/NAV":
      return Response.json({
        key: "NAV",
        version: 2,
        description: null,
        requireFrontendDesignApproval: false,
        requiredHumanApprovalTypes: [],
        humanApprovalApprovers: {},
        humanApprovalRules: {},
      });
    case "/projects/NAV/review-requirements":
      return Response.json({
        version: 1,
        kinds: { spec: [], requirements: [], design: [], general: [] },
      });
    case "/issues/NAV-1/attachments":
      return page(
        [{ ...attachment, url: "never fetch or return this" }],
        mode === "denied" ? "next" : null,
      );
    case "/issues/NAV-1/documents":
      return page([doc]);
    case "/documents/DOC-1":
      if (mode === "denied") return Response.json({}, { status: 403 });
      if (mode === "missing") return Response.json({}, { status: 404 });
      return Response.json({
        ...doc,
        revision: mode === "stale" ? 6 : 5,
        content: "## Acceptance criteria\n- Floats for 10 minutes",
      });
    case "/issues/NAV-1/evidence":
      return page([{ id: "e1", version: 2, pullRequestUrl: url, commitSha: head }]);
    default:
      return Response.json({}, { status: 404 });
  }
}

function github(home) {
  const data = (name, value) => writeFileSync(join(home, name), JSON.stringify(value));
  const pr = {
    state: "open",
    title: "NAV-1 Work",
    body: null,
    merged: false,
    mergeable: true,
    draft: false,
    body_html: null,
    html_url: url,
    head: { sha: head },
    base: { ref: "main", sha: base },
    changed_files: 1,
  };
  data("pr", pr);
  data("green", {
    total_count: 3,
    check_runs: ["iOS gate", "lockfiles", "private terms"].map((name) => ({
      name,
      head_sha: head,
      pull_requests: [{ number: 42 }],
      app: { slug: "github-actions" },
      status: "completed",
      conclusion: "success",
    })),
  });
  data("moved", { ...pr, head: { sha: mergeBase } });
  data("policy", {
    type: "file",
    encoding: "base64",
    content: readFileSync(join(source, "../AGENTS.md")).toString("base64"),
  });
  const thread = {
    id: "r1",
    path: "a.ts",
    isResolved: false,
    isOutdated: true,
    comments: { nodes: [{ url: url + "#discussion_r1" }] },
  };
  for (const mode of ["ok", "unresolved", "move"])
    data(mode, {
      data: {
        repository: {
          pullRequest: {
            headRefOid: head,
            baseRefName: "main",
            reviewThreads: {
              pageInfo: { hasNextPage: false },
              nodes: [{ ...thread, isResolved: mode !== "unresolved" }],
            },
          },
        },
      },
    });
  writeFileSync(
    join(home, "gh"),
    `#!/bin/sh
set -eu
test "$1 $2 $3" = "api --hostname github.com"
if [ "$4" = graphql ]; then
 case "$6" in "query=query("*reviewThreads*) touch "$HOME/thread-check"; cat "$HOME/$MODE";exit;; *) exit 1;; esac
fi
test "$4 $5" = "--method GET"
for last in "$@"; do :; done
case "$last" in
 repos/example/navigation/pulls/42)
 if [ "$MODE" = move ] && [ -f "$HOME/thread-check" ];then cat "$HOME/moved";else cat "$HOME/pr";fi;;
 repos/example/navigation/git/ref/heads/main)
 if [ -f "$HOME/base-drift" ];then echo '{"object":{"sha":"${mergeBase}"}}';exit;fi
 echo '{"object":{"sha":"${base}"}}';;
 repos/example/navigation/contents/AGENTS.md?ref=${base}) cat "$HOME/policy";;
 repos/example/navigation/compare/${base}...${head}?per_page=1) echo '{"merge_base_commit":{"sha":"${mergeBase}"}}';;
 repos/example/navigation/compare/${mergeBase}...${head}?per_page=1) echo '{"files":[{"status":"added","filename":"a.ts"}]}';;
 repos/example/navigation/pulls/42/files*) echo '[{"status":"added","filename":"a.ts"}]';;
 repos/example/navigation/commits/${head}/check-runs*) if [ -f "$HOME/green-mode" ]; then cat "$HOME/green";exit;fi;echo '{"total_count":1,"check_runs":[{"name":"tests","app":{"slug":"github-actions"},"pull_requests":[{"number":42}],"head_sha":"${head}","status":"completed","conclusion":"success"}]}';;
 repos/example/navigation/commits/${head}/status*) echo '{"sha":"${head}","total_count":0,"statuses":[]}';;
 *) exit 1;;
esac
`,
    { mode: 0o700 },
  );
}
