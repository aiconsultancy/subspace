import { expect } from "bun:test";
import { Database as Sqlite } from "bun:sqlite";
import { entraTenant, isolatedDatabase, startApi } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type Param = string | number | null;
type Execute = (statement: string, values: Param[]) => Promise<unknown>;
type Person = { id: string; token: string };

/** extraEnv adds API settings, such as an agent token audience for signed agent keys. */
export async function collaborationFixture(
  engine: "postgres" | "sqlite",
  extraEnv: Record<string, string> = {},
) {
  const postgres = engine === "postgres" ? await isolatedDatabase("decision_collaboration") : null;
  const sqlite = engine === "sqlite" ? await isolatedSqliteDatabase() : null;
  const connection = sqlite ? new Sqlite(sqlite.path) : null;
  const run: Execute = async (statement, values) =>
    postgres
      ? postgres.client.query(statement, values)
      : connection!.query(statement).run(...values);
  const closeDb = async () => {
    connection?.close();
    await (postgres ?? sqlite)!.drop();
  };
  let api: Awaited<ReturnType<typeof startApi>> | undefined;
  try {
    const tenant = await entraTenant();
    const org = crypto.randomUUID();
    await run("insert into organisations (id, provider, external_id) values ($1, 'entra', $2)", [
      org,
      tenant.tenant,
    ]);
    const fleet = crypto.randomUUID();
    await run(
      "insert into fleets (id, organisation_id, slug, name) values ($1, $2, 'example', 'Example')",
      [fleet, org],
    );
    async function person(name: string, role = "member"): Promise<Person> {
      const subject = crypto.randomUUID();
      const id = crypto.randomUUID();
      await run(
        "insert into users (id, organisation_id, subject, display_name, role) values ($1, $2, $3, $4, $5)",
        [id, org, subject, name, role],
      );
      return { id, token: await tenant.sign(subject) };
    }
    const admin = await person("Alex", "admin");
    const lead = await person("Sam");
    const assignee = await person("Alex");
    const maker = await person("Sam");
    const reader = await person("Alex");
    async function agent(name: string, rank: string): Promise<Person> {
      const subject = crypto.randomUUID();
      const id = crypto.randomUUID();
      const agentNameColumn = engine === "sqlite" ? ", agent_name_key" : "";
      const agentNameValue = engine === "sqlite" ? ", $4" : "";
      await run(
        `
        insert into users (id, organisation_id, subject, display_name, agent_rank,
          agent_fleet_id, agent_fleet, agent_model, registered_by_id, agent_irc_nick, username${agentNameColumn})
        values ($1, $2, $3, $4, $5, $6, 'example', 'example-model', $7, $4, $4${agentNameValue})
      `,
        [id, org, subject, name, rank, fleet, admin.id],
      );
      return { id, token: await tenant.sign(subject) };
    }
    const recorder = await agent("example-recorder", "captain");
    const dispatcher = await agent("example-dispatcher", "rearAdmiral");
    const env = {
      ...tenant.env,
      ...(sqlite && { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: sqlite.path }),
      ...extraEnv,
    };
    api = await startApi(postgres?.url, env, tenant.fetchRemote);
    const call = api.call;
    async function json<T>(
      status: number,
      who: Person,
      path: string,
      method = "GET",
      data?: unknown,
    ): Promise<T> {
      const response = await call(`/api/v1${path}`, who.token, method, data);
      const text = await response.text();
      expect(response.status, text).toBe(status);
      return (text ? JSON.parse(text) : undefined) as T;
    }
    const project = await json<{ id: string }>(201, admin, "/projects", "POST", {
      key: "ACME",
      name: "Example project",
      leadId: lead.id,
    });
    const outside = await json<{ id: string }>(201, admin, "/projects", "POST", {
      key: "OTHER",
      name: "Example project",
      leadId: lead.id,
    });
    const mcp = async (who: Person, name: string, args: object) => {
      const response = await call(
        "/mcp",
        who.token,
        "POST",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        },
        { Accept: "application/json, text/event-stream" },
      );
      expect(response.status).toBe(200);
      const { result } = await response.json();
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      return result.structuredContent;
    };
    return {
      json,
      call,
      mcp,
      run,
      org,
      fleet,
      admin,
      lead,
      assignee,
      maker,
      reader,
      recorder,
      dispatcher,
      projectId: project.id,
      outsideId: outside.id,
      /** The database settings a fixture helper outside the API needs (service-identity-stack.ts). */
      databaseEnv: (sqlite
        ? { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: sqlite.path }
        : { DATABASE_URL: postgres?.url ?? "" }) as Record<string, string>,
      close: async () => {
        await api!.close();
        await closeDb();
      },
    };
  } catch (error) {
    await api?.close();
    await closeDb();
    throw error;
  }
}

export type CollaborationFixture = Awaited<ReturnType<typeof collaborationFixture>>;

export async function decisionStream(
  fixture: CollaborationFixture,
  project: string,
  who = fixture.admin,
) {
  let response = await fixture.call(`/api/v1/updates?project=${project}`, who.token);
  for (let attempt = 0; response.status === 503 && attempt < 30; attempt++) {
    await response.body?.cancel();
    await Bun.sleep(25);
    response = await fixture.call(`/api/v1/updates?project=${project}`, who.token);
  }
  expect(response.status).toBe(200);
  return updateEvents(response);
}

/** Reads the events of an update stream one at a time, without what only moves the position. */
export function updateEvents(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let position = "";
  return {
    /** Of the last event read, or of a later mark without an event. */
    position: () => position,
    close: () => reader.cancel(),
    async next(): Promise<{ event: string; data: unknown }> {
      while (!buffer.includes("\n\n")) {
        const { done, value } = await reader.read();
        if (done) throw new Error("The event stream closed.");
        buffer += decoder.decode(value, { stream: true });
      }
      const end = buffer.indexOf("\n\n");
      const block = buffer.slice(0, end);
      const [event, data] = block.split("\n");
      position = /^id: (.*)$/mu.exec(block)?.[1] ?? position;
      buffer = buffer.slice(end + 2);
      if (!data) return this.next();
      return { event: event!.slice(7), data: JSON.parse(data.slice(6)) };
    },
  };
}
