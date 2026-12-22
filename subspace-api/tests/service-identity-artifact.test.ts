/**
 * A tripwire, not a proof: what the API image ships has no reviewed way to turn service identities
 * on, which needs proof this release cannot validate (the README's "Enabling service identities, and
 * rolling back"). It reads the application sources the image's `api` stage copies and pins its
 * stage-to-stage copies, but does not inspect generated assets or dependencies. It is an inventory
 * of the write forms it recognises: Drizzle `.update(`, `.insert(` and `.delete(` calls on the
 * table's symbol, and `update`, `insert`, `replace`, `merge`, `delete`, `truncate` and `copy ...
 * from` statements in `sql` templates and migration SQL. It does not show that no other write
 * exists. A Drizzle match runs only to the end of its chain or the next object-property line, so
 * one whose values span lines stops at the opening of `.values({` and cannot see a later
 * `onConflictDoUpdate`. It checks:
 * - only the inventoried files name the switch table, each exactly as often as reviewed;
 * - each recognised write of the switch is one of the pinned statements, all of which set it off;
 *   twelve activating forms, upserts among them, are recognised and match none of them;
 * - the recognised writes of `service_agents` are exactly the two service identity stores' insert
 *   of a new row and update of its assignee;
 * - no shipped code outside its own module names the enrolment policy, and only that module calls
 *   `store.enrol(`;
 * - the restoration names appear only in the two service identity stores, their contract and the
 *   policy;
 * - the reactivation mark names appear only in the two credential stores, the schemas and their
 *   migrations, and only the two credential stores contain a recognised `agent_credentials` insert;
 * - the command refuses `enable` before it reads a database.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..");

const image = readFileSync(join(root, "Dockerfile"), "utf8");

/** The paths the image's `api` stage copies from this project, as the Dockerfile names them. */
function shippedPaths() {
  const stage = image.slice(image.indexOf(" AS api\n"));
  return [...stage.matchAll(/^COPY (?!--from)(.+) \S+$/gmu)].flatMap((copy) =>
    copy[1]!.split(/\s+/u),
  );
}

function filesUnder(path: string): string[] {
  const full = join(root, path);
  if (!statSync(full).isDirectory()) return [path];
  return readdirSync(full).flatMap((entry) => filesUnder(join(path, entry)));
}

const shippedSource = (path: string) =>
  /\.(?:[cm]?[jt]s|[jt]sx|sql|json)$/u.test(path) && !path.endsWith("snapshot.json");
const shipped = () =>
  shippedPaths()
    .flatMap(filesUnder)
    .filter(shippedSource)
    .map((path) => ({
      path: relative(root, join(root, path)),
      text: readFileSync(join(root, path), "utf8"),
    }));

const reference = /serviceIdentitySwitch|service_identity_switch/gu;

/**
 * Every shipped file that names the switch table, and how often, as last reviewed. A change here
 * means a new reference to review: a read, or a write the checks below must classify.
 */
const inventory: Record<string, number> = {
  "drizzle/20261222135346_service_reactivation/migration.sql": 1,
  "drizzle-sqlite/20261222135626_service_reactivation/migration.sql": 1,
  "src/schema.ts": 3,
  "src/db/sqlite-schema.ts": 4,
  "src/stores/sign-in-queries.ts": 3,
  "src/stores/key-token/postgres.ts": 3,
  "src/stores/key-token/sqlite.ts": 2,
  "src/stores/service-switch/postgres.ts": 13,
  "src/stores/service-switch/sqlite.ts": 13,
  "drizzle/20261221160459_service_identity_switch/migration.sql": 3,
  "drizzle/20261222111307_service_retirement_receipt/migration.sql": 1,
  "drizzle-sqlite/20261222111308_service_retirement_receipt/migration.sql": 1,
  "drizzle-sqlite/20261221160500_service_identity_switch/migration.sql": 4,
};

/** Each recognised write in text, as far as its statement or chain runs. */
const insertSql = String.raw`(?:replace|merge)\s+into|insert\s+(?:or\s+\w+\s+)?into`;
const allSql = String.raw`update(?:\s+only)?|${insertSql}|delete\s+from|truncate(?:\s+table)?`;
function tableWrites(
  text: string,
  symbol: string,
  table: string,
  methods: string,
  sqlWrites: string,
) {
  const qualifier = '(?:(?:["`]?\\w+["`]?)\\s*\\.\\s*)?';
  const name = '["`]?' + table + '["`]?(?!\\w)';
  const target = String.raw`(?:\$\{\s*(?:\w+\.)*${symbol}\s*\}|${qualifier}${name})`;
  const writes = [
    // Drizzle, the table named directly or through a namespace: the chain up to the next property.
    ...text.matchAll(
      new RegExp(
        String.raw`\.(?:${methods})\(\s*(?:\w+\.)*${symbol}\s*\)[\s\S]*?(?=\n\s*\w+: |\n\s*\}[;,)]|$)`,
        "gu",
      ),
    ),
    // An sql template or migration SQL, up to the end of the statement.
    ...text.matchAll(new RegExp(String.raw`\b(?:${sqlWrites})\s+${target}[^;]*`, "giu")),
    // COPY TO only reads. COPY FROM (including an optional column list) is a bulk insert.
    ...text.matchAll(
      new RegExp(String.raw`\bcopy\s+${target}(?:\s*\([^)]*\))?\s+from\b[^;]*`, "giu"),
    ),
  ];
  return writes.map((match) => match[0].replace(/\s+/gu, " ").trim());
}

const switchWrites = (text: string) =>
  tableWrites(
    text,
    "serviceIdentitySwitch",
    "service_identity_switch",
    "update|insert|delete",
    allSql,
  );
const serviceWrites = (text: string) =>
  tableWrites(text, "serviceAgents", "service_agents", "update|insert|delete", allSql);
const reactivationMark =
  /\b(?:subspace\.service_reactivation|service_lifecycle_marks|restore_service|restoreService)\b/u;
const credentialInserts = (files: ReturnType<typeof shipped>) =>
  Object.fromEntries(
    files
      .filter(({ path }) => shippedSource(path))
      .flatMap(({ path, text }) => {
        const inserts = tableWrites(
          text,
          "agentCredentials",
          "agent_credentials",
          "insert",
          insertSql,
        );
        return inserts.length ? [[path, inserts.length]] : [];
      }),
  );
const credentialStores = {
  "src/stores/credential-management/postgres.ts": 1,
  "src/stores/credential-management/sqlite.ts": 1,
};

// Pin the whole statement, including its conflict handling and any trailing assignments.
const storeWrites = [
  ".update(serviceIdentitySwitch) .set({ retirementReceipt: id }) .where(eq(serviceIdentitySwitch.id, 1)), ),",
  ".update(serviceIdentitySwitch) .set({ enabled: false, changedAt: at }) .where(eq(serviceIdentitySwitch.id, 1)), ),",
];
const reviewed = {
  "src/stores/service-switch/postgres.ts": [
    ...storeWrites,
    "insert into service_identity_switch (id, enabled, changed_at) values (1, false, ${at.toISOString()}) on conflict do nothing returning id",
  ],
  "src/stores/service-switch/sqlite.ts": [
    ...storeWrites,
    "insert into service_identity_switch (id, enabled, changed_at) values (1, false, ${at.getTime()}) on conflict do nothing returning id",
  ],
  "drizzle/20261221160459_service_identity_switch/migration.sql": [
    'INSERT INTO "service_identity_switch" ("id", "enabled") VALUES (1, false)',
  ],
  "drizzle-sqlite/20261221160500_service_identity_switch/migration.sql": [
    "INSERT INTO `service_identity_switch` (`id`, `enabled`) VALUES (1, 0)",
  ],
};

describe("service activation remains inaccessible to routes (a tripwire)", () => {
  test("all stage-to-stage inputs are reviewed", () => {
    expect(image.split("\n").filter((line) => /^\s*(?:copy|add)\b.*--from/iu.test(line))).toEqual([
      "COPY --from=web package.json pnpm-lock.yaml pnpm-workspace.yam[l] .pnpmfile.cj[s] .npmr[c] ./",
      "COPY --from=web --exclude=node_modules --exclude=dist . ./",
      "COPY --from=dependencies /app/node_modules ./node_modules",
      "COPY --from=mcp-apps /app/dist/mcp-apps ./dist/mcp-apps",
      "COPY --from=web-app /web/dist /app/web",
    ]);
  });

  test("the image copies the sources, scripts, migrations and package.json", () => {
    expect(shippedPaths()).toEqual(
      expect.arrayContaining(["src", "scripts", "drizzle", "drizzle-sqlite", "package.json"]),
    );
    expect(shipped().length).toBeGreaterThan(100);
  });

  test("only the inventoried files name the switch table, each as often as reviewed", () => {
    const found = Object.fromEntries(
      shipped()
        .map(({ path, text }) => [path, text.match(reference)?.length ?? 0] as const)
        .filter(([, count]) => count > 0),
    );
    expect(found).toEqual(inventory);
  });

  test("every write of the switch in shipped code sets it off", () => {
    const writes = shipped().flatMap(({ path, text }) => {
      const statements = switchWrites(text);
      return statements.length ? [[path, statements]] : [];
    });
    expect(Object.fromEntries(writes)).toEqual(reviewed);
  });

  test("only the reviewed stores insert service rows or change assignees or write reactivation marks", () => {
    expect(
      shipped()
        .filter(({ text }) => reactivationMark.test(text))
        .map(({ path }) => path)
        .sort(),
    ).toEqual([
      "drizzle-sqlite/20261222135626_service_reactivation/migration.sql",
      "drizzle/20261222135346_service_reactivation/migration.sql",
      "src/db/sqlite-schema.ts",
      "src/schema.ts",
      "src/stores/credential-management/postgres.ts",
      "src/stores/credential-management/sqlite.ts",
    ]);
    expect(
      Object.fromEntries(
        shipped().flatMap(({ path, text }) => {
          const writes = serviceWrites(text);
          return writes.length ? [[path, writes]] : [];
        }),
      ),
    ).toEqual({
      "src/stores/service-agents/postgres.ts": [
        ".update(serviceAgents) .set({ assigneeId }) .where( and(eq(serviceAgents.organisationId, organisationId), eq(serviceAgents.userId, userId)), ), ),",
        ".insert(serviceAgents).values(row), ),",
      ],
      "src/stores/service-agents/sqlite.ts": [
        ".update(sqlite.serviceAgents) .set({ assigneeId: canonical(assigneeId) }) .where( and( eq(sqlite.serviceAgents.organisationId, canonical(organisationId)), eq(sqlite.serviceAgents.userId, canonical(userId)), ), ), ),",
        ".insert(sqlite.serviceAgents).values({",
      ],
    });
  });

  test("the guarded enrolment policy has no shipped caller", () => {
    expect(
      shipped()
        .filter(({ text }) => /\benrolServiceAgentWith\b/u.test(text))
        .map(({ path }) => path),
    ).toEqual(["src/stores/service-agents/policy.ts"]);
  });

  test("only the two guarded adapters implement restoration and nothing calls it", () => {
    const references = (pattern: RegExp) =>
      shipped()
        .flatMap(({ path, text }) => [...text.matchAll(pattern)].map(() => path))
        .sort();
    expect(references(/\brestoreServiceAgent\b/gu)).toEqual([
      "src/stores/service-agents/contract.ts",
      "src/stores/service-agents/postgres.ts",
      "src/stores/service-agents/sqlite.ts",
    ]);
    expect(references(/\brestoreLocked\b/gu)).toEqual([
      "src/stores/service-agents/contract.ts",
      "src/stores/service-agents/policy.ts",
      "src/stores/service-agents/postgres.ts",
      "src/stores/service-agents/postgres.ts",
      "src/stores/service-agents/sqlite.ts",
      "src/stores/service-agents/sqlite.ts",
    ]);
  });

  test("only the enrolment policy calls the guarded store", () => {
    expect(
      shipped()
        .filter(({ text }) => /\bstore\.enrol\(/u.test(text))
        .map(({ path }) => path),
    ).toEqual(["src/stores/service-agents/policy.ts"]);
  });

  test("only the two credential stores insert into agent_credentials", () => {
    expect(credentialInserts(shipped())).toEqual(credentialStores);
  });

  test("an extra credential insert in application code or a migration changes the inventory", () => {
    const files = shipped();
    for (const extra of [
      { path: "src/fixture.ts", text: "tx.insert(schema.agentCredentials).values(row)" },
      { path: "scripts/fixture.mts", text: "tx.insert(schema.agentCredentials).values(row)" },
      { path: "scripts/fixture.cjs", text: 'COPY "public"."agent_credentials" (id) FROM STDIN;' },
      {
        path: "drizzle/fixture/migration.sql",
        text: 'INSERT INTO "agent_credentials" VALUES (NULL);',
      },
    ])
      expect(credentialInserts([...files, extra])).toEqual({
        ...credentialStores,
        [extra.path]: 1,
      });
    expect(
      credentialInserts([
        ...files,
        { path: "scripts/export.cjs", text: "COPY agent_credentials TO STDOUT;" },
      ]),
    ).toEqual(credentialStores);
  });

  test("the off-only check recognises service identity writes and mark references", () => {
    for (const statement of [
      "tx.insert(schema.serviceAgents).values(row)",
      "tx.execute(sql`UPDATE ${serviceAgents} SET assignee_id = null`)",
      'INSERT INTO "service_agents" VALUES (NULL);',
      'DELETE FROM "public"."service_agents";',
    ])
      expect(serviceWrites(statement)).toHaveLength(1);
    expect(reactivationMark.test("subspace.service_reactivation")).toBe(true);
    expect(reactivationMark.test("service_lifecycle_marks")).toBe(true);
  });

  test("the write check catches the forms that could turn it on", () => {
    const activations = [
      ".update(schema.serviceIdentitySwitch)\n        .set({ enabled: true })",
      ".update(serviceIdentitySwitch).set({ enabled: sql`true` })",
      ".insert(serviceIdentitySwitch)\n        .values({ id: 1, enabled: false })\n        .onConflictDoUpdate({ target: serviceIdentitySwitch.id, set: { enabled: true } })",
      ".insert(serviceIdentitySwitch).values({ id: 1, enabled: on })",
      "tx.execute(sql`update ${serviceIdentitySwitch} set enabled = true`)",
      "tx.run(sql`insert or replace into ${sqlite.serviceIdentitySwitch} values (1, 1, 0)`)",
      'INSERT INTO "service_identity_switch" ("id", "enabled") VALUES (1, true);',
      "INSERT INTO service_identity_switch VALUES (1, false) ON CONFLICT (id) DO UPDATE SET enabled = true;",
      "UPDATE service_identity_switch SET enabled = 1;",
      "REPLACE INTO main.service_identity_switch VALUES (1, 1);",
      'MERGE INTO "public"."service_identity_switch" USING input ON true;',
      "UPDATE public.service_identity_switch SET enabled = true;",
    ];
    for (const text of activations) {
      const writes = switchWrites(text);
      expect(writes).toHaveLength(1);
      expect(Object.values(reviewed).flat()).not.toContain(writes[0]!);
    }
  });

  test("the command refuses enable before it reads any argument or database", () => {
    for (const env of [
      { DATABASE_URL: "postgresql://nobody@unreachable.invalid:1/none" },
      { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: "/nonexistent/subspace.sqlite" },
      {},
    ]) {
      const done = Bun.spawnSync(
        ["bun", "scripts/service-identities.ts", "enable", "--verified-instances", "all"],
        { cwd: root, env: { PATH: process.env.PATH ?? "", ...env } },
      );
      expect([env, done.exitCode]).toEqual([env, 2]);
      expect(done.stderr.toString()).toContain("Enabling service identities, and rolling back");
    }
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(
      Object.entries(pkg.scripts).filter(([, command]) =>
        /service-identities.*enable/u.test(command),
      ),
    ).toEqual([]);
  });
});
