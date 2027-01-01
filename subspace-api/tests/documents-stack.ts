/**
 * Test support: the real API on one engine, in an organisation whose access is by initiative, with
 * a person for each kind of access to a document's home.
 */
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import type { Tracer } from "effect";
import type { mcpTools } from "../src/mcp-tools";
import { agentKey, agentToken } from "./certificates";
import { entraTenant, isolatedDatabase, signedInPerson, startApi } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

export type Engine = "sqlite" | "postgres";
export type Caller = { readonly id: string; readonly token: () => Promise<string> };
export type Versioned = { id: string; version: number };
export type Named = { id: string; name: string };
export type Place = { kind: "project" | "initiative"; id: string; name: string };
export type Doc = Versioned & {
  title: string;
  content: string;
  revisionNumber: number;
  lastSavedAt: string;
  archivedAt: string | null;
  home: Place | null;
  parentId: string | null;
  childCount: number;
  path: { id: string; title: string }[];
};
export type Saved = { document: Doc; outcome: string };
export type Page<T> = { items: T[]; nextCursor: string | null; totalCount: number };
export type Row = Doc & { usedIn: Page<{ target: { id: string }; label: string }> };
export type Problem = {
  status: number;
  detail: string;
  errors: Record<string, string[]>;
  currentVersion?: number;
};

const adminRole = "Example.Admin";
const audience = "https://api.example.com";

const commitScript = `
  import pg from "pg";
  const client = new pg.Client(process.env.COMMIT_URL);
  await client.connect();
  await client.query(process.env.COMMIT_SQL);
  await client.end();
`;

async function database(engine: Engine) {
  const none: Record<string, string> = {};
  if (engine === "postgres") {
    const { client, drop, url } = await isolatedDatabase("documents");
    const run = async (sql: string) => (await client.query(sql)).rows as Record<string, unknown>[];
    // This process serves the API too, so only another process can commit before it goes on. The
    // wait stops the test's own timer, so a commit that a lock holds up needs a limit here. The API
    // call that waits for it gives up after ten seconds too.
    const runNow = (sql: string) => {
      const { success, exitCode, signalCode, exitedDueToTimeout, stderr } = Bun.spawnSync(
        [process.execPath, "-e", commitScript],
        {
          cwd: import.meta.dir,
          env: { ...process.env, COMMIT_URL: url, COMMIT_SQL: sql },
          timeout: 10_000,
          killSignal: "SIGKILL",
        },
      );
      if (success) return;
      const reason = exitedDueToTimeout ? "timed out" : `exited with ${signalCode ?? exitCode}`;
      throw new Error(`The other process ${reason}: ${stderr.toString()}`);
    };
    return { drop, url, env: none, run, runNow };
  }
  const { drop, path } = await isolatedSqliteDatabase();
  const run = async (sql: string) => {
    using db = new Database(path);
    return db.query(sql).all() as Record<string, unknown>[];
  };
  const runNow = (sql: string) => {
    using db = new Database(path);
    db.run(sql);
  };
  return {
    drop,
    url: undefined,
    env: { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: path },
    run,
    runNow,
  };
}

export async function documentsStack(engine: Engine, tracer?: Tracer.Tracer) {
  const tenant = await entraTenant();
  const { drop, url, env, run, runNow } = await database(engine);
  const api = await startApi(
    url,
    { ...tenant.env, ...env, ENTRA_ADMIN_ROLE: adminRole, AGENT_TOKEN_AUDIENCE: audience },
    tenant.fetchRemote,
    undefined,
    undefined,
    tracer,
  );
  const person = async (name: string, roles: string[] = []): Promise<Caller> => {
    const { id, token } = await signedInPerson(tenant, api, name, roles);
    return { id, token: async () => token };
  };
  const admin = await person("Ada", [adminRole]);
  const people = {
    admin,
    /** Leads every project that `project` makes. */
    lead: await person("Lee"),
    /** Owns every initiative that `initiative` makes. */
    owner: await person("Olu"),
    contributor: await person("Cy"),
    viewer: await person("Vic"),
    /** Holds no grant, so waits for access to an initiative. */
    waiting: await person("Wes"),
  };

  async function send(path: string, by: Caller, method: string, body?: unknown) {
    const response = await api.call(`/api/v1${path}`, await by.token(), method, body);
    return {
      status: response.status,
      headers: response.headers,
      body: response.status === 204 ? undefined : await response.json(),
    };
  }
  async function call<T = Record<string, unknown>>(
    status: number,
    path: string,
    by = admin,
    method = "GET",
    body?: unknown,
  ) {
    const response = await send(path, by, method, body);
    expect(
      response.status,
      `${method} ${path}: ${JSON.stringify(response.body)}`.slice(0, 600),
    ).toBe(status);
    return response.body as T;
  }
  const post = <T = Saved>(path: string, body?: unknown, by = admin, status = 200) =>
    call<T>(status, path, by, "POST", body);
  const put = <T = Saved>(path: string, body?: unknown, by = admin, status = 200) =>
    call<T>(status, path, by, "PUT", body);

  /** Calls an MCP tool. `status` is 200, or that of the problem the tool should answer. */
  async function tool<T = Record<string, unknown>>(
    name: keyof typeof mcpTools,
    args: object,
    by = admin,
    status = 200,
  ) {
    const params = { name, arguments: args };
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params };
    const response = await api.call("/mcp", await by.token(), "POST", call);
    const { result } = (await response.json()) as {
      result: { isError: boolean; structuredContent: { status?: number } };
    };
    const answer = JSON.stringify(result).slice(0, 600);
    expect(result.isError ? result.structuredContent.status : 200, `${name}: ${answer}`).toBe(
      status,
    );
    return result.structuredContent as T;
  }

  async function grant(kind: "projects" | "initiatives", id: string, who: Caller, role: string) {
    const members = `/${kind}/${id}/members`;
    const { version } = await call<Versioned>(200, members);
    await put(`${members}/${who.id}`, { version, role });
  }

  /** An initiative that everybody but `waiting` can read, in the role they are named for. */
  async function initiative(name: string) {
    const made = await post<Versioned>(
      "/initiatives",
      { name, ownerId: people.owner.id },
      admin,
      201,
    );
    await grant("initiatives", made.id, people.contributor, "contributor");
    await grant("initiatives", made.id, people.viewer, "viewer");
    await grant("initiatives", made.id, people.lead, "contributor");
    return { id: made.id, name };
  }

  async function project(key: string, initiativeId: string | null, leadId = people.lead.id) {
    const input = { key, name: `${key} project`, initiativeId, leadId };
    return post<Versioned & Named>("/projects", input, admin, 201);
  }

  async function captain(fleet: string) {
    await post(
      "/fleets",
      {
        name: "Example fleet",
        slug: fleet,
        ircHost: "irc.example.com",
        ircPort: 6697,
        ircTls: true,
      },
      admin,
      201,
    );
    const { userId } = await post<{ userId: string }>(
      "/agents",
      {
        name: "Osprey",
        rank: "rearAdmiral",
        fleet,
        defaultModel: "example-model",
        serviceTokenClientId: crypto.randomUUID(),
      },
      admin,
      201,
    );
    const key = agentKey("ed25519");
    await post(
      `/agents/${userId}/credentials`,
      { certificate: key.certificate, scopes: ["api"] },
      admin,
      201,
    );
    return { id: userId, token: () => agentToken(key, audience) } satisfies Caller;
  }

  await run("update organisations set initiative_access_mode = 'scoped'");
  const [organisation] = await run("select id from organisations");

  return {
    ...people,
    captain,
    call,
    databaseUrl: url,
    grant,
    initiative,
    organisationId: String(organisation!.id),
    post,
    project,
    put,
    run,
    /** Commits the statements on another connection before this call returns. */
    runNow,
    send,
    tool,
    updates: async (project: string, by = admin, position?: string) =>
      api.call(`/api/v1/updates?project=${project}`, await by.token(), "GET", undefined, {
        ...(position !== undefined && { "Last-Event-ID": position }),
      }),
    /** Creates a document in the home and returns it. */
    async create(home: Named & { kind: Place["kind"] }, title: string, content = "First edition.") {
      const named = home.kind === "project" ? { projectId: home.id } : { initiativeId: home.id };
      const input = { title, content, home: { kind: home.kind, ...named } };
      return (await post("/documents", input, admin, 201)).document;
    },
    async close() {
      await api.close();
      await drop();
    },
  };
}
export type DocumentsStack = Awaited<ReturnType<typeof documentsStack>>;
