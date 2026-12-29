import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { adminOnlyTools } from "../src/agent-listener";
import { mcpInstructions, mcpTools, onBehalfMarker } from "../src/mcp-tools";

// The agent skills in the repository root's agent-skills/ teach agents this API's MCP tools.
const root = join(import.meta.dir, "../../agent-skills");
// The tracker skill for each harness's skills installer, and the plugin's own variant.
const trackerSkills = ["claude", "codex", "opencode", "skills"].map((folder) =>
  join(root, folder, "subspace-tracker/SKILL.md"),
);

function skillFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return skillFiles(path);
    return name.endsWith(".md") ? [path] : [];
  });
}

test("every MCP tool an agent skill names is in the API's tool catalogue", () => {
  const named = new Map<string, string[]>();
  for (const path of skillFiles(root)) {
    // Helper scripts such as subspace_token.mjs are files, not tools.
    for (const [name] of readFileSync(path, "utf8").matchAll(
      /\bsubspace_[a-z_]+\b(?!\.(?:mjs|py)\b)/gu,
    ))
      named.set(name, [...(named.get(name) ?? []), path]);
  }
  const unknown = [...named.keys()].filter((name) => !Object.hasOwn(mcpTools, name));
  expect(unknown).toEqual([]);
  expect(named.size).toBeGreaterThan(40);
});

test("the evidence skill is checked like the others and names helpers that ship with the plugin", () => {
  const evidence = join(root, "skills/subspace-evidence/SKILL.md");
  expect(skillFiles(root)).toContain(evidence);
  expect(readFileSync(evidence, "utf8")).toContain("subspace_evidence.mjs doctor");
  // A helper named with its extension is a file in agent-skills/bin, not a tool.
  const helpers = new Set(readdirSync(join(root, "bin")));
  for (const path of skillFiles(root))
    for (const [name] of readFileSync(path, "utf8").matchAll(/\bsubspace_[a-z_]+\.mjs\b/gu))
      expect([path, name, helpers.has(name)]).toEqual([path, name, true]);
  for (const path of trackerSkills) {
    const shared = /<!-- shared:start -->[\s\S]*<!-- shared:end -->/u.exec(
      readFileSync(path, "utf8"),
    )![0];
    expect(shared).toContain("`subspace-evidence` skill");
  }
});

test("the agent skills never teach an administrator tool as something an agent does", () => {
  for (const path of skillFiles(root))
    for (const name of adminOnlyTools) expect(readFileSync(path, "utf8")).not.toContain(name);
});

test("MCP tool schemas have no top-level schema combinators", () => {
  for (const [name, { inputSchema }] of Object.entries(mcpTools)) {
    const unsupported = Object.keys(inputSchema).filter((key) =>
      /^(anyOf|allOf|oneOf)$/u.test(key),
    );
    expect([name, inputSchema.type, unsupported]).toEqual([name, "object", []]);
  }
  expect(mcpTools.subspace_get_review_status.inputSchema).toMatchObject({
    properties: {
      document: expect.any(Object),
      documentRevision: expect.any(Object),
      issue: expect.any(Object),
      kind: expect.any(Object),
      subject: expect.any(Object),
      revision: expect.any(Object),
    },
  });
});

test("every tracker skill shares the same rules", () => {
  const shared = trackerSkills.map((path) => {
    const text = readFileSync(path, "utf8");
    const match = /<!-- shared:start -->[\s\S]*<!-- shared:end -->/u.exec(text);
    expect(match).not.toBeNull();
    return match![0];
  });
  expect(new Set(shared).size).toBe(1);
});

// MCP clients may cut long server instructions and tool descriptions (Claude Code keeps about the
// first 2 KB of each), so the filing rules must fit whole.
const clientLimit = 2048;

test("the MCP server's instructions and tool descriptions fit whole and name only an agent's tools", () => {
  const texts: [string, string][] = [
    ["instructions", mcpInstructions],
    ...Object.entries(mcpTools).map(([name, tool]): [string, string] => [name, tool.description]),
  ];
  for (const [owner, text] of texts) {
    expect([owner, text.length <= clientLimit]).toEqual([owner, true]);
    for (const [name] of text.matchAll(/\bsubspace_[a-z_]+\b/gu)) {
      expect([owner, name, Object.hasOwn(mcpTools, name)]).toEqual([owner, name, true]);
      expect([owner, name, adminOnlyTools.has(name)]).toEqual([owner, name, false]);
    }
  }
});

test("a person's local agent asks the person to decide through a logged decision", () => {
  const skill = readFileSync(join(root, "claude/subspace-tracker/SKILL.md"), "utf8");
  const shared = /<!-- shared:start -->[\s\S]*<!-- shared:end -->/u.exec(skill)![0];
  expect(shared).toContain("## Ask the person to decide");
  for (const text of [shared, mcpInstructions, mcpTools.subspace_log_decision.description]) {
    expect(text).toContain("assigneeId");
    expect(text).toContain("subspace_show");
  }
  // Both tell the agent not to carry on until the person has answered.
  expect(mcpInstructions).toContain("wait for the answer");
  expect(shared).toContain("then stop");
});

test("the MCP server states the tracker skill's rules for filing work at the point of use", () => {
  const skill = readFileSync(join(root, "claude/subspace-tracker/SKILL.md"), "utf8");
  const shared = /<!-- shared:start -->[\s\S]*<!-- shared:end -->/u.exec(skill)![0];
  // The skill and the server agree on the marker, the size of an issue and its summary.
  expect(shared).toContain(onBehalfMarker);
  expect(shared).toContain("one working session");
  expect(shared).toContain("one-line summary");
  const filing = {
    instructions: mcpInstructions,
    subspace_create_issue: mcpTools.subspace_create_issue.description,
  };
  for (const [owner, text] of Object.entries(filing)) {
    for (const rule of [
      "subspace-tracker skill",
      "subspace_list_issues",
      "includeArchived true",
      "stateType",
      "one working session",
      "small finding, review note or follow-up",
      "one issue per area",
      "one-line summary",
      "at most 300 characters",
      "what it groups",
      "when the scope changes",
      'type "tracker"',
      "parentId",
      "Keep trees shallow",
      "General updates",
      "direct children",
      'kind "human"',
      onBehalfMarker,
      'kind "agent"',
    ])
      expect([owner, rule, text.includes(rule)]).toEqual([owner, rule, true]);
  }
});

test("agents comment only when a person needs to read or act", () => {
  const skill = readFileSync(join(root, "claude/subspace-tracker/SKILL.md"), "utf8");
  const shared = /<!-- shared:start -->[\s\S]*<!-- shared:end -->/u.exec(skill)![0];
  const texts = {
    shared,
    instructions: mcpInstructions,
    subspace_create_comment: mcpTools.subspace_create_comment.description,
  };
  for (const [owner, text] of Object.entries(texts)) {
    for (const rule of [
      "a person needs to read or act",
      "status comment",
      "subspace_set_status_comment",
    ])
      expect([owner, rule, text.includes(rule)]).toEqual([owner, rule, true]);
    // A change with no text of its own is recorded by the issue's activity, not a comment.
    expect([owner, text.includes("one-line comment")]).toEqual([owner, false]);
  }
  expect(mcpInstructions).toContain(
    "never to acknowledge, report waiting or restate unchanged state",
  );
  expect(mcpInstructions).toContain("with screenshots for UI changes");
  expect(mcpTools.subspace_create_decision_comment.description).toContain(
    "a person needs to read or act",
  );
  for (const [name, tool] of Object.entries(mcpTools))
    expect([name, tool.description.includes("one-line comment")]).toEqual([name, false]);
});

test("the prescribed search for existing work finds open, closed and archived issues", () => {
  // Filters combine, so a search told to filter by closed states would miss an open duplicate.
  const closedOnly = /stateType\W+completed/u;
  const skill = readFileSync(join(root, "claude/subspace-tracker/SKILL.md"), "utf8");
  const searches = {
    skill,
    instructions: mcpInstructions,
    subspace_create_issue: mcpTools.subspace_create_issue.description,
    subspace_list_issues: mcpTools.subspace_list_issues.description,
  };
  for (const [owner, text] of Object.entries(searches))
    expect([owner, closedOnly.test(text)]).toEqual([owner, false]);
  expect(skill).toContain('"includeArchived": true');
  expect(mcpTools.subspace_list_issues.description).toContain("every state, open and closed");
  expect(mcpTools.subspace_update_issue.description).toContain("one-line summary current");
});
