// The root stack calls this once for the workspace and again, on demand, for
// the fictional Fallow Reach rehearsal. Standalone API users can run seed:demo.
import { client, type Client, type Identified, type SeedIssue, type Versioned } from "./demo/api";
import { conversations } from "./demo/conversations";
import { dateAt, decisions, evidence, initiatives, labels, people, projects } from "./demo/data";
import { seedDocuments, seedDocumentType } from "./demo/documents";
import { demoGitHub } from "./demo/github";
import {
  missingFleetFields,
  nickEdit,
  type RegisteredAgent,
  type SeededFleet,
} from "./demo/backfill";
import { seedHistory, type SeedHistory } from "./demo/history";
import { chatScreenshot, image, issueFile } from "./demo/media";
import { pairedDemo } from "./demo/pairing";
import { defaults } from "./demo/settings";

const identity = {
  email: process.env.SEED_EMAIL ?? defaults.email,
  name: process.env.SEED_NAME ?? defaults.name,
  organisation: process.env.SEED_ORGANISATION ?? defaults.organisation,
};
const rootStack = process.env.SEED_ROOT_STACK === "1";
const pairedWorkspace = process.argv.includes("--paired-owner-stdin");
const workspaceOnly = process.argv.includes("--workspace-only");
const includeChat = process.argv.includes("--with-irc");
const managedIrc = rootStack && process.env.SEED_IRC_MODE === "api";
const ircHost = process.env.SEED_IRC_HOST ?? "127.0.0.1";

function port(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${name} is invalid`);
  return value;
}

// An agent's name is its IRC nick and account, <fleet>-<captain-id> or
// <fleet>-admiral. A captain's ship is named after it, which gives its ship
// channel #<fleet>-<captain-id> (the standard fleet channels).
const fleets = [
  {
    slug: "aurora",
    name: "Aurora fleet",
    ircHost,
    ircPort: pairedWorkspace ? port("SEED_IRC_TLS_PORT", 6697) : port("SEED_IRC_PLAIN_PORT", 6667),
    ircTls: pairedWorkspace,
    commandChannel: "#aurora-command",
    agents: [
      { handle: "aurora-admiral", name: "aurora-admiral", rank: "rearAdmiral", ship: null },
      { handle: "aurora-lark", name: "aurora-lark", rank: "captain", ship: "Lark" },
      { handle: "aurora-ouzel", name: "aurora-ouzel", rank: "captain", ship: "Ouzel" },
      { handle: "aurora-vireo", name: "aurora-vireo", rank: "captain", ship: "Vireo" },
      { handle: "aurora-castor", name: "aurora-castor", rank: "captain", ship: "Castor" },
    ],
  },
  {
    slug: "borealis",
    name: "Borealis fleet",
    ircHost,
    ircPort: managedIrc ? port("SEED_IRC_PLAIN_PORT", 6667) : port("SEED_IRC_TLS_PORT", 6697),
    ircTls: !managedIrc,
    commandChannel: "#borealis-command",
    agents: [
      { handle: "borealis-admiral", name: "borealis-admiral", rank: "rearAdmiral", ship: null },
      { handle: "borealis-rigel", name: "borealis-rigel", rank: "captain", ship: "Rigel" },
    ],
  },
] as const;

type Actor = { userId: string; api: Client };
type Fleet = Identified & SeededFleet;
type Initiative = Versioned & {
  name: string;
  fleetId: string | null;
  fleetIds: string[];
  stakeholders: { name: string }[];
};
type Project = Versioned & { initiativeId: string | null; estimateScale: string };
type SeededProject = { id: string; issues: SeedIssue[]; media: string; document: string };
type Comment = Identified & { body: string; actualAuthor: { userId: string } };
type Todo = Versioned & { text: string; done: boolean };

const issueDate = (index: number, number: number) => dateAt(-24 + ((index * 2 + number) % 12), 9);
const day = (offset: number) => dateAt(offset).slice(0, 10);

async function signIn(email: string, name: string): Promise<Actor> {
  const { accessToken } = await client().write<{ accessToken: string }>("POST", "/auth/dev/token", {
    ...identity,
    email,
    name,
  });
  const api = client(accessToken);
  const { userId } = await api.get<{ userId: string }>("/me");
  return { userId, api };
}

async function seedFleets(admin: Client) {
  const ids = new Map<string, string>();
  for (const { slug, agents: _agents, ...fields } of fleets) {
    let fleet = await admin.find<Fleet>(`/fleets/${slug}`);
    if (!fleet) {
      fleet = await admin.write<Fleet>("POST", "/fleets", { slug, ...fields });
    } else {
      const changes = missingFleetFields(fleet, fields);
      if (Object.keys(changes).length) {
        fleet = await admin.write<Fleet>("PATCH", `/fleets/${slug}`, changes);
      }
    }
    ids.set(slug, fleet.id);
  }
  return ids;
}

/** Give an agent registered before nicks were recorded its nick, unless it already has one. */
async function recordNick(api: Client, agent: RegisteredAgent, ircNick: string) {
  const edit = nickEdit(agent, ircNick);
  // A 409 means another agent already holds the nick: leave both as someone set them.
  if (edit) await api.optionalWrite("PUT", `/agents/${agent.userId}`, edit, [409]);
}

async function seedActors(developer: Actor, paired: Awaited<ReturnType<typeof pairedDemo>> | null) {
  const actors = new Map([["developer", developer]]);
  const { api } = developer;
  const existing = await api.all<RegisteredAgent>("/agents");
  for (const person of people) {
    const email = `${person.handle}@example.com`;
    actors.set(
      person.handle,
      paired ? await paired.person(email, person.name) : await signIn(email, person.name),
    );
  }
  for (const fleet of fleets) {
    for (const { handle, ...agent } of fleet.agents) {
      const email = `${handle}@example.com`;
      let registered = existing.find((row) => row.serviceTokenClientId === email);
      if (registered) {
        await recordNick(api, registered, handle);
      } else {
        registered = await api.write<RegisteredAgent>("POST", "/agents", {
          ...agent,
          ircNick: handle,
          fleet: fleet.slug,
          defaultModel: "rehearsal-model",
          serviceTokenClientId: email,
        });
      }
      actors.set(
        handle,
        paired ? await paired.agent(registered.userId) : await signIn(email, agent.name),
      );
    }
  }
  return actors;
}

async function seedInitiatives(
  developer: Actor,
  actors: Map<string, Actor>,
  fleetIds: Map<string, string>,
) {
  const { api } = developer;
  const existing = await api.all<Initiative>("/initiatives?includeArchived=true");
  const result = [];
  for (const spec of initiatives) {
    let row = existing.find(({ name }) => name === spec.name);
    if (!row) {
      row = await api.write<Initiative>("POST", "/initiatives", {
        name: spec.name,
        description: spec.description,
        ownerId: actors.get(spec.stakeholders[0]!)!.userId,
        status: "active",
        targetDate: day(14),
        channelConfiguration: {
          channels: spec.channels,
          memberUserIds: [...actors.values()].map(({ userId }) => userId),
        },
      });
    }
    const primary = fleetIds.get(spec.fleet)!;
    const additional = (spec.additionalFleets ?? []).map((slug) => fleetIds.get(slug)!);
    const assigned = new Set(row.fleetIds);
    if (row.fleetId !== primary || additional.some((fleet) => !assigned.has(fleet))) {
      await api.write("PUT", `/initiatives/${row.id}/fleets`, {
        fleetIds: [...new Set([primary, ...assigned, ...additional])],
        version: row.version,
      });
    }
    for (const person of people.filter(({ handle }) => spec.stakeholders.includes(handle))) {
      if (!row.stakeholders.some(({ name }) => name === person.name)) {
        await api.write("POST", `/initiatives/${row.id}/stakeholders`, {
          name: person.name,
          role: person.role,
          slackHandle: `@${person.handle}`,
        });
      }
    }
    result.push(row.id);
  }
  return result;
}

function description(spec: (typeof projects)[number], summary: string, number: number) {
  const fixture = evidence[spec.key];
  if (number !== 1) {
    return `## Pilot scope\n\n${summary}\n\n[Rehearsal notes](https://example.com/fallow-reach/${spec.key.toLowerCase()})`;
  }
  return [
    "## Fallow Reach rehearsal",
    summary,
    fixture.report,
    "| Pass | Input | Evidence |\n| --- | --- | --- |\n| Baseline | Synthetic replay | Operator trace |\n| Pilot | Two repeat runs | Review screenshot |",
    `\`\`\`sh\n${fixture.code}\n\`\`\``,
    "### Acceptance\n\n- [x] Record the baseline\n- [ ] Repeat on the pilot configuration\n- [ ] Review the result with operations",
    `[Rehearsal notes](https://example.com/fallow-reach/${spec.key.toLowerCase()})`,
  ].join("\n\n");
}

async function seedProject(
  admin: Client,
  spec: (typeof projects)[number],
  index: number,
  initiativeId: string,
  actors: Map<string, Actor>,
  labelIds: Map<string, string>,
  history: SeedHistory | null,
) {
  const path = `/projects/${spec.key}`;
  const lead = actors.get(spec.lead)!;
  const captain = actors.get(spec.captain)!;
  let project = await admin.find<Project>(path);
  if (!project) {
    project = await admin.write<Project>("POST", "/projects", {
      name: spec.name,
      key: spec.key,
      leadId: lead.userId,
      description: spec.brief,
      status: spec.status,
      priority: index === 3 ? 1 : 2,
      startDate: day(-24),
      targetDate: day(12 + index * 3),
    });
  }
  if (project.initiativeId !== initiativeId) {
    project = await admin.write<Project>("PUT", `${path}/initiative`, {
      initiativeId,
      version: project.version,
    });
  }
  if (project.estimateScale === "notUsed") {
    ({ project } = await admin.write<{ project: Project }>("PUT", `${path}/estimate-scale`, {
      scale: "fibonacci",
      version: project.version,
    }));
  }
  const states = await admin.all<Identified & { type: string }>(`${path}/workflow-states`);
  const existing = await admin.all<SeedIssue>(`/issues?project=${spec.key}&includeArchived=true`);
  const result: SeedIssue[] = [];
  for (const [offset, [title, summary, state, label, priority, parent]] of spec.issues.entries()) {
    const number = offset + 1;
    let issue = existing.find((row) => row.title === title);
    const text = description(spec, summary, number);
    if (!issue) {
      issue = await (offset % 2 === 0 ? captain.api : lead.api).write<SeedIssue>(
        "POST",
        "/issues",
        {
          projectId: project.id,
          title,
          summary,
          description: text,
          stateId: states.find((row) => row.type === (state === "duplicate" ? "triage" : state))!
            .id,
          assigneeId: state === "backlog" ? null : offset % 3 === 0 ? captain.userId : lead.userId,
          ownerId: lead.userId,
          priority,
          estimate: [2, 3, 5, 8][offset % 4],
          dueDate: day(state === "completed" ? -7 + (offset % 5) : 7 + (offset % 8)),
          labelIds: [labelIds.get(label)!],
          parentId: parent ? result[parent - 1]!.id : null,
          ...(state === "duplicate" ? { relations: { duplicateOf: result[0]!.id } } : {}),
        },
      );
      await history?.issue(issue.id, issueDate(index, number));
    } else if (number <= 5 && issue.version === 1) {
      // Enrich the old starter issues while preserving existing descriptions and edits.
      const detail = await admin.get<SeedIssue & { description: string | null }>(
        `/issues/${issue.id}`,
      );
      if (!detail.description) {
        issue = await admin.write<SeedIssue>("PATCH", `/issues/${issue.id}`, {
          version: detail.version,
          description: text,
        });
      }
    }
    result.push(issue);
  }
  return { ...project, issues: result };
}

async function addComment(
  author: Actor,
  issue: SeedIssue,
  text: string | readonly [string, string],
  when: string,
  history: SeedHistory | null,
  parent?: string,
) {
  const [body, previous] = typeof text === "string" ? [text, undefined] : text;
  const path = `/issues/${issue.id}/comments`;
  const prior = (await author.api.all<Comment>(parent ? `${path}/${parent}/replies` : path)).find(
    (row) =>
      (row.body === body || row.body === previous) && row.actualAuthor.userId === author.userId,
  );
  if (prior) return prior.id;
  const saved = await author.api.write<Comment>("POST", path, {
    body,
    ...(parent ? { parentCommentId: parent } : {}),
  });
  await history?.comment(issue.id, saved.id, when);
  return saved.id;
}

async function seedTodos(author: Actor, issue: SeedIssue, texts: readonly string[]) {
  const path = `/issues/${issue.id}/todos`;
  const prior = await author.api.all<Todo>(path);
  const missing = texts.filter((text) => !prior.some((row) => row.text === text));
  if (!missing.length) return;
  const { items } = await author.api.write<{ items: Todo[] }>("POST", path, {
    items: missing.map((text) => ({ text })),
  });
  const first = items.find((item) => item.text === texts[0]);
  if (first)
    await author.api.write("PATCH", `${path}/${first.id}`, { version: first.version, done: true });
}

type IssueEvidence = Versioned & {
  title: string;
  media: readonly { fileName: string }[];
};

/**
 * An evidence entry from the issue's fixture: what its screenshot shows, the report and the command
 * that reproduces it, then the screenshot itself. An API without issue evidence is left as it was.
 */
async function seedIssueEvidence(author: Actor, issue: SeedIssue, spec: (typeof projects)[number]) {
  const fixture = evidence[spec.key];
  const path = `/issues/${issue.id}/evidence`;
  const page = await author.api.find<{ items: IssueEvidence[] }>(`${path}?limit=100`);
  if (!page) return;
  const entry =
    page.items.find((item) => item.title === fixture.alt) ??
    (await author.api.write<IssueEvidence>("POST", path, {
      title: fixture.alt,
      note: `${fixture.report}\n\n\`\`\`sh\n${fixture.code}\n\`\`\``,
      pullRequestUrl: `https://example.com/fallow-reach/${spec.key.toLowerCase()}/pull/7`,
    }));
  if (entry.media.some((screenshot) => screenshot.fileName === fixture.file)) return;
  const body = new FormData();
  body.set("file", image(fixture.file), fixture.file);
  await author.api.write("POST", `${path}/${entry.id}/images`, body);
}

async function seedCollaboration(
  spec: (typeof projects)[number],
  index: number,
  rows: SeedIssue[],
  actors: Map<string, Actor>,
  history: SeedHistory | null,
) {
  const fixture = evidence[spec.key];
  const lead = actors.get(spec.lead)!;
  const captain = actors.get(spec.captain)!;
  const issue = rows[0]!;
  const media = await issueFile(lead.api, issue.id, fixture.file, image(fixture.file), "images");
  const reference = media.markdownReference ?? media.url;
  const screenshot = `\n\n![${fixture.alt}](${reference})`;
  const report = fixture.report + screenshot;
  const thread = await addComment(
    lead,
    issue,
    "previousReport" in fixture ? [report, fixture.previousReport + screenshot] : report,
    dateAt(-12 + index, 10),
    history,
  );
  await addComment(captain, issue, fixture.response, dateAt(-9 + index, 14), history, thread);
  await addComment(
    actors.get("developer")!,
    issue,
    fixture.next,
    dateAt(-6 + index, 15),
    history,
    thread,
  );
  await seedTodos(captain, issue, fixture.todos);
  await seedIssueEvidence(captain, issue, spec);

  const secondary = rows[1]!;
  const followUp = [
    [
      "The drift only starts after the second burn. Use three waypoints and keep the relay's original coordinates in the trace.",
      "Confirmed. I will add a case that recomputes the second leg without changing the first.",
    ],
    [
      "The six-hour report stalls after 18,000 samples. Shorter reports stay responsive.",
      "I can page by sample range. Let's keep the same CSV column order for comparisons.",
    ],
    [
      "At regional zoom the eastern checkpoint label covers the corridor. The checkpoint should yield first.",
      "I will keep the corridor pinned and use the narrow-window snapshot for the review.",
    ],
    [
      "The new counters agree after the first handover. We still need the delayed acknowledgement case.",
      "I can add the delayed case to the simulator run and compare sent and replayed counts.",
    ],
  ][index]!;
  const followUpThread = await addComment(
    lead,
    secondary,
    followUp[0]!,
    dateAt(-8 + index, 10),
    history,
  );
  await addComment(
    captain,
    secondary,
    followUp[1]!,
    dateAt(-5 + index, 15),
    history,
    followUpThread,
  );
  if (spec.key === "NAV" || spec.key === "RELAY") {
    const log = spec.key === "NAV" ? "tile-replay.txt" : "relay-handover.txt";
    const text =
      spec.key === "NAV"
        ? "09:41:01 replay=fallow-reach cache=cold\n09:41:02 decode_ms=87 pointer_ms=4\n09:41:04 decode_ms=41 cache=warm\n"
        : "relay handover rehearsal\nframes sent: 240\nframes acknowledged: 240\nreplays filtered: 1\n";
    const attachment = await issueFile(
      captain.api,
      issue.id,
      log,
      new Blob([text], { type: "text/plain" }),
      "attachments",
    );
    await addComment(
      captain,
      issue,
      `[Download the rehearsal trace](${attachment.markdownReference ?? attachment.url})`,
      dateAt(-2, 11),
      history,
      thread,
    );
  }
  return reference;
}

async function seedDecisions(admin: Client, projectsByKey: Map<string, SeededProject>) {
  const unsupported = [404, 405, 501];
  const notice = "Demo decisions skipped: this API does not expose decision writes and reads.";
  const enabled = await admin.find("/decisions?limit=1", unsupported);
  if (!enabled) {
    console.error(notice);
    return;
  }

  const known = new Map(
    (await admin.all<SeedIssue>("/decisions")).map((row) => [row.title, row.id]),
  );
  for (const spec of decisions) {
    if (known.has(spec.title)) continue;
    const project = projectsByKey.get(spec.key)!;
    const issueIds = spec.issues.map((number) => project.issues[number - 1]!.id);
    const created = await admin.optionalWrite<Identified>(
      "POST",
      "/decisions",
      {
        projectId: project.id,
        issueIds,
        title: spec.title,
        decision: spec.decision,
        why: spec.why,
        context: `Pilot evidence is attached to ${project.issues[0]!.identifier}. See ${project.document} for the rehearsal checklist.`,
        evidenceKind: "documentOrUrl",
        evidenceReference: project.media,
        evidenceExcerpt: evidence[spec.key].alt,
        implications: "Update the rehearsal checklist and use this result for the next review.",
        status: spec.status,
        decidedOn: day(spec.day),
        tags: ["pilot", "fallow-reach"],
        supersedesId: "supersedes" in spec ? known.get(spec.supersedes) : null,
      },
      unsupported,
    );
    if (!created) {
      console.error(notice);
      return;
    }
    known.set(spec.title, created.id);
  }
}

async function main() {
  const paired = pairedWorkspace ? await pairedDemo() : null;
  const history = rootStack ? await seedHistory(process.env, identity.organisation) : null;
  try {
    const developer = paired?.owner ?? (await signIn(identity.email, identity.name));
    const { api } = developer;
    const fleetIds = await seedFleets(api);
    if (workspaceOnly) {
      console.error("Local workspace ready (demo data disabled).");
      return;
    }

    const actors = await seedActors(developer, paired);
    const initiativeIds = await seedInitiatives(developer, actors, fleetIds);
    const labelIds = new Map(
      (await api.all<Identified & { name: string }>("/labels?includeArchived=true")).map((row) => [
        row.name,
        row.id,
      ]),
    );
    for (const label of labels) {
      if (!labelIds.has(label.name)) {
        const { id } = await api.write<Identified>("POST", "/labels", label);
        labelIds.set(label.name, id);
      }
    }

    const github = await demoGitHub(api, rootStack);
    const documentType = await seedDocumentType(api);
    const projectsByKey = new Map<string, SeededProject>();
    for (const [index, spec] of projects.entries()) {
      const project = await seedProject(
        api,
        spec,
        index,
        initiativeIds[spec.initiative]!,
        actors,
        labelIds,
        history,
      );
      const media = await seedCollaboration(spec, index, project.issues, actors, history);
      const issue = project.issues[0]!;
      const document = await seedDocuments(api, spec, issue, documentType);
      await addComment(
        actors.get(spec.lead)!,
        issue,
        `See ${document} for the rehearsal checklist and the evidence to capture.`,
        dateAt(-3 + index, 10),
        history,
      );
      await github?.(spec.key, project.issues, index, spec.captain);
      projectsByKey.set(spec.key, { ...project, media, document });
    }
    await seedDecisions(api, projectsByKey);
    if (includeChat) {
      const screenshot = await chatScreenshot(developer.api, evidence.NAV.file);
      const byKey = new Map([...projectsByKey].map(([key, row]) => [key, row.issues]));
      console.log(
        JSON.stringify(conversations(byKey, screenshot, projectsByKey.get("NAV")!.document)),
      );
    }
    console.error(
      `Fallow Reach demo ready: ${projects.length} projects, ${projects.reduce((sum, project) => sum + project.issues.length, 0)} issues.`,
    );
  } finally {
    await history?.close();
    await paired?.close();
  }
}

await main();
