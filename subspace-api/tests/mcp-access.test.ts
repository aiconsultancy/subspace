import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Exit, Layer, Scope } from "effect";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { server } from "../src/api";
import { jwtVerifiers, type RemoteFetch } from "../src/auth";
import { config } from "../src/config";
import { openSqlite } from "../src/db/sqlite";
import { organisations, users } from "../src/db/sqlite-schema";
import { mcpAccess } from "../src/mcp-access";
import { storage } from "../src/storage";
import { isolatedSqliteDatabase } from "./local-sqlite";

// Hosted MCP clients (claude.ai, Claude mobile, ChatGPT): the settings, the AuthKit token
// verifier, and the real `server()` with them on and off, against a SQLite member.

const authkit = "https://auth.example.com";
const authkitJwks = `${authkit}/oauth2/jwks`;
const sessionJwks = "https://workos.example.com/jwks";
const resource = "https://mcp.example.com/mcp";
const metadataUrl = "https://mcp.example.com/.well-known/oauth-protected-resource/mcp";
const metadata = {
  resource,
  authorization_servers: [authkit],
  bearer_methods_supported: ["header"],
  resource_name: "Subspace",
};
const hostedOrigin = "https://claude.ai";
const clientId = "client_example";
const organisation = "org_example";
const subject = "user_example";
const databaseUrl = "postgresql://subspace@127.0.0.1/subspace";
const workosSignIn = true;

const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "example" };
const other = await generateKeyPair("RS256");
const fetched: string[] = [];
/** Both the AuthKit domain's keys and the session JWKS serve the same key, as a worst case. */
const fetchRemote: RemoteFetch = (url) => {
  fetched.push(String(url));
  return Promise.resolve(
    String(url) === authkitJwks || String(url) === sessionJwks
      ? Response.json({ keys: [jwk] })
      : new Response("Not Found", { status: 404 }),
  );
};

/** An access token AuthKit issues to a hosted MCP client registered by its metadata document. */
function hostedToken(
  claims: Record<string, unknown> = {},
  options: {
    issuer?: string;
    audience?: string | string[] | null;
    expires?: string;
    sign?: CryptoKey;
  } = {},
) {
  const token = new SignJWT({
    org_id: organisation,
    client_id: "https://client.example.com/oauth/metadata.json",
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "example", typ: "at+jwt" })
    .setIssuer(options.issuer ?? authkit)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime(options.expires ?? "1h")
    .setJti(crypto.randomUUID());
  if (options.audience !== null) token.setAudience(options.audience ?? resource);
  return token.sign(options.sign ?? privateKey);
}

/** A WorkOS session access token for the API's own client, as the desktop and agents send. */
const sessionToken = (who = subject) =>
  new SignJWT({ sid: crypto.randomUUID(), org_id: organisation })
    .setProtectedHeader({ alg: "RS256", kid: "example" })
    .setIssuer("https://api.workos.com/")
    .setSubject(who)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);

describe("hosted MCP client settings", () => {
  test("are off unless configured", () => {
    expect(mcpAccess({}, workosSignIn)).toEqual({ allowedOrigins: new Set(), oauth: null });
    expect(mcpAccess({ MCP_ALLOWED_ORIGINS: " " }, false).allowedOrigins.size).toBe(0);
  });

  test("admit only exact HTTPS origins", () => {
    const access = mcpAccess(
      { MCP_ALLOWED_ORIGINS: "https://claude.ai, https://chat.example.com:8443," },
      workosSignIn,
    );
    expect([...access.allowedOrigins]).toEqual([
      "https://claude.ai",
      "https://chat.example.com:8443",
    ]);
    for (const value of [
      "http://claude.ai",
      "https://claude.ai/",
      "https://claude.ai/mcp",
      "https://Claude.ai",
      "https://claude.ai:443",
      "https://*.claude.ai",
      "*",
      "claude.ai",
      "https://user@claude.ai",
      "https://claude.ai,null",
    ]) {
      expect(() => mcpAccess({ MCP_ALLOWED_ORIGINS: value }, workosSignIn)).toThrow(
        "MCP_ALLOWED_ORIGINS must list exact HTTPS origins",
      );
    }
  });

  test("take the canonical public URL of /mcp and HTTPS issuers", () => {
    for (const value of [
      "http://mcp.example.com/mcp",
      "https://mcp.example.com/mcp/",
      "https://mcp.example.com/",
      "https://mcp.example.com",
      "https://mcp.example.com/api/mcp",
      "https://MCP.example.com/mcp",
      "https://mcp.example.com:443/mcp",
      "https://mcp.example.com/mcp?x=1",
      "https://mcp.example.com/mcp#x",
    ]) {
      expect(() => mcpAccess({ MCP_RESOURCE_URL: value }, workosSignIn)).toThrow(
        "MCP_RESOURCE_URL must be the public HTTPS URL of /mcp",
      );
    }
    for (const value of [
      "https://auth.example.com/",
      "http://auth.example.com",
      "https://auth.example.com?x=1",
      "https://auth.example.com#x",
      "https://*.example.com",
      "auth.example.com",
    ]) {
      expect(() => mcpAccess({ MCP_AUTHORIZATION_SERVERS: value }, workosSignIn)).toThrow(
        "MCP_AUTHORIZATION_SERVERS must list HTTPS issuer URLs",
      );
    }
  });

  test("turn on OAuth only with both a resource and an authorisation server, and WorkOS", () => {
    expect(mcpAccess({ MCP_RESOURCE_URL: resource }, workosSignIn).oauth).toBeNull();
    expect(mcpAccess({ MCP_AUTHORIZATION_SERVERS: authkit }, workosSignIn).oauth).toBeNull();
    const env = {
      MCP_RESOURCE_URL: "https://mcp.example.com:8443/mcp",
      MCP_AUTHORIZATION_SERVERS: `${authkit}, https://login.example.com/tenant`,
    };
    expect(mcpAccess(env, workosSignIn).oauth).toEqual({
      resource: "https://mcp.example.com:8443/mcp",
      authorizationServers: [authkit, "https://login.example.com/tenant"],
      metadataUrl: "https://mcp.example.com:8443/.well-known/oauth-protected-resource/mcp",
    });
    expect(() => mcpAccess(env, false)).toThrow("need WorkOS sign-in");
  });

  test("are read by config(), which refuses invalid values at start", () => {
    const base = { DATABASE_URL: databaseUrl, WORKOS_CLIENT_ID: clientId };
    expect(config(base).mcpAccess).toEqual({ allowedOrigins: new Set(), oauth: null });
    const env = {
      ...base,
      MCP_ALLOWED_ORIGINS: hostedOrigin,
      MCP_RESOURCE_URL: resource,
      MCP_AUTHORIZATION_SERVERS: authkit,
    };
    expect(config(env).mcpAccess).toEqual({
      allowedOrigins: new Set([hostedOrigin]),
      oauth: { resource, authorizationServers: [authkit], metadataUrl },
    });
    expect(() => config({ ...env, MCP_RESOURCE_URL: "https://mcp.example.com/" })).toThrow(
      "MCP_RESOURCE_URL must be the public HTTPS URL of /mcp",
    );
    expect(() => config({ ...env, MCP_ALLOWED_ORIGINS: "*" })).toThrow(
      "MCP_ALLOWED_ORIGINS must list exact HTTPS origins",
    );
    // WorkOS listed but its sign-in turned off, so only paired devices sign in.
    const pairingOnly = {
      ...env,
      AUTH_PROVIDERS: "workos,pairing",
      WORKOS_SIGN_IN_ENABLED: "false",
      DEVICE_TOKEN_AUDIENCE: "https://api.example.com",
    };
    expect(() => config(pairingOnly)).toThrow("need WorkOS sign-in");
    expect(config({ ...pairingOnly, MCP_RESOURCE_URL: "" }).mcpAccess.oauth).toBeNull();
  });
});

describe("hosted MCP client tokens", () => {
  const base = {
    DATABASE_URL: databaseUrl,
    WORKOS_CLIENT_ID: clientId,
    WORKOS_JWKS_URL: sessionJwks,
  };
  const oauth = { MCP_RESOURCE_URL: resource, MCP_AUTHORIZATION_SERVERS: authkit };
  const verifiers = jwtVerifiers(config({ ...base, ...oauth }), null, fetchRemote);
  /** The bearer middleware's check for a request for `/mcp`. */
  const verify = (token: string) => verifiers(token, { mcp: true });

  test("are not accepted while OAuth is off", async () => {
    const off = jwtVerifiers(config(base), null, fetchRemote);
    expect(await off(await hostedToken(), { mcp: true })).toBeNull();
  });

  test("verify with the AuthKit domain's keys for exactly the resource", async () => {
    fetched.length = 0;
    expect(await verify(await hostedToken())).toMatchObject({
      provider: "workos",
      subject,
      externalOrganisation: organisation,
    });
    expect(fetched).toEqual([authkitJwks]);
    expect(
      await verify(
        await hostedToken({}, { audience: [resource, "https://other.example.com/mcp"] }),
      ),
    ).not.toBeNull();
    expect(await verify(await hostedToken({}, { expires: "-2s" }))).not.toBeNull();
  });

  test("refuse another audience, issuer, kind or key, and a token without an organisation", async () => {
    for (const token of [
      hostedToken({}, { audience: null }),
      hostedToken({}, { audience: clientId }),
      hostedToken({}, { audience: "https://mcp.example.com" }),
      hostedToken({}, { audience: "https://mcp.example.com/mcp/" }),
      hostedToken({}, { issuer: `${authkit}/` }),
      hostedToken({}, { issuer: "https://api.workos.com/" }),
      hostedToken({}, { issuer: "https://other.example.com" }),
      hostedToken({ org_id: undefined }),
      hostedToken({ org_id: "" }),
      hostedToken({ sub_profile: "ai_agent" }),
      hostedToken({ act: { sub: "client_other" } }),
      hostedToken({}, { expires: "-1m" }),
      hostedToken({}, { sign: other.privateKey }),
      new SignJWT({ org_id: organisation })
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer(authkit)
        .setAudience(resource)
        .setSubject(subject)
        .setExpirationTime("1h")
        .sign(crypto.getRandomValues(new Uint8Array(32))),
      Promise.resolve("not-a-token"),
      Promise.resolve(""),
    ]) {
      expect(await verify(await token)).toBeNull();
    }
  });

  test("would not pass the API's WorkOS session verification, even with its issuer and keys", async () => {
    // Why hosted clients' tokens have their own verifier: AuthKit's tokens for an MCP client name
    // that client in client_id and need not carry sid, so the session verifier refuses them.
    const session = jwtVerifiers(
      config({
        DATABASE_URL: databaseUrl,
        WORKOS_CLIENT_ID: clientId,
        WORKOS_ISSUER: authkit,
        WORKOS_JWKS_URL: authkitJwks,
      }),
      null,
      fetchRemote,
    );
    expect(await session(await hostedToken())).toBeNull();
    expect(await session(await hostedToken({ client_id: undefined }))).toBeNull();
    expect(
      await session(await hostedToken({ client_id: undefined, sid: "session" })),
    ).not.toBeNull();
  });

  test("are refused off /mcp by the same check that accepts native session tokens", async () => {
    const token = await hostedToken();
    expect(await verify(token)).not.toBeNull();
    expect(await verifiers(token, { mcp: false })).toBeNull();
    expect(await verifiers(token)).toBeNull();
    const session = await sessionToken();
    expect(await verifiers(session, { mcp: false })).not.toBeNull();
    expect(await verify(session)).not.toBeNull();
  });

  test("can share an issuer with WorkOS sessions without widening either", async () => {
    // A custom authentication domain can be both WORKOS_ISSUER and the AuthKit issuer: its session
    // tokens are accepted everywhere, as before, and hosted clients' tokens on /mcp only.
    const shared = jwtVerifiers(
      config({ ...base, ...oauth, WORKOS_ISSUER: authkit, WORKOS_JWKS_URL: authkitJwks }),
      null,
      fetchRemote,
    );
    const hosted = await hostedToken();
    expect(await shared(hosted, { mcp: true })).toMatchObject({ provider: "workos", subject });
    expect(await shared(hosted, { mcp: false })).toBeNull();
    const session = await hostedToken({ client_id: undefined, sid: "session" }, { audience: null });
    expect(await shared(session, { mcp: false })).not.toBeNull();
    expect(await shared(session, { mcp: true })).not.toBeNull();
    // A hosted client's token that also looks like a session token (sid, no client_id) is still
    // for the MCP resource, so it stays on /mcp; without OAuth on, nothing names that resource.
    const lookalike = await hostedToken({ client_id: undefined, sid: "session" });
    expect(await shared(lookalike, { mcp: false })).toBeNull();
    expect(await shared(lookalike, { mcp: true })).toMatchObject({ provider: "workos", subject });
    for (const audience of [resource, [resource, "https://other.example.com"]]) {
      const token = await hostedToken({ client_id: undefined, sid: "session" }, { audience });
      expect(await shared(token, { mcp: false })).toBeNull();
    }
  });
});

// A built web app, so the well-known paths are shown never to fall through to index.html.
const root = mkdtempSync(join(tmpdir(), "subspace-mcp-access-"));
const webDirectory = join(root, "dist");
mkdirSync(webDirectory, { recursive: true });
writeFileSync(join(webDirectory, "index.html"), "<!doctype html><title>Subspace</title>");

function freePort() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  return port!;
}

const fixtures: { drop: () => Promise<void> }[] = [];
let scope: Scope.Closeable;

/** Starts `server()` on a SQLite file holding one WorkOS member, with `env` added. */
async function start(env: Record<string, string>) {
  const fixture = await isolatedSqliteDatabase();
  fixtures.push(fixture);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const db = yield* openSqlite(fixture.path);
        const [created] = yield* db
          .insert(organisations)
          .values({ provider: "workos", externalId: organisation })
          .returning({ id: organisations.id });
        yield* db.insert(users).values({
          organisationId: created!.id,
          subject,
          displayName: "Example Member",
          username: "examplemember",
        });
      }),
    ),
  );
  const options = config({
    DATABASE_BACKEND: "sqlite",
    SQLITE_DATABASE_PATH: fixture.path,
    NODE_ENV: "development",
    AUTH_PROVIDERS: "workos",
    WORKOS_CLIENT_ID: clientId,
    WORKOS_JWKS_URL: sessionJwks,
    WEB_DIR: webDirectory,
    PORT: String(freePort()),
    ...env,
  });
  await Effect.runPromise(
    Layer.buildWithScope(
      server(options, null, {
        store: storage({ STORAGE_PATH: join(dirname(fixture.path), "blobs") }),
        fetchRemote,
      }),
      scope,
    ),
  );
  return options;
}

let hosted: { port: number; agentPort: number };
let closed: number;

beforeAll(async () => {
  scope = await Effect.runPromise(Scope.make());
  const agentPort = freePort();
  const on = await start({
    AGENT_PORT: String(agentPort),
    AGENT_ORGANISATION: `workos:${organisation}`,
    MCP_ALLOWED_ORIGINS: hostedOrigin,
    MCP_RESOURCE_URL: resource,
    MCP_AUTHORIZATION_SERVERS: authkit,
  });
  hosted = { port: on.port, agentPort };
  closed = (await start({})).port;
});

afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  await Promise.all(fixtures.map((fixture) => fixture.drop()));
  rmSync(root, { recursive: true, force: true });
});

function send(
  port: number,
  path: string,
  options: {
    method?: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
) {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
      ...options.headers,
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(5000),
  });
}

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25" },
};
const whoami = {
  jsonrpc: "2.0",
  id: 2,
  method: "tools/call",
  params: { name: "subspace_whoami", arguments: {} },
};
const wellKnown = [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
];

describe("the API with hosted MCP clients configured", () => {
  test("serves the protected resource metadata at both well-known paths, uncached, GET only", async () => {
    for (const path of wellKnown) {
      const response = await send(hosted.port, path);
      expect([path, response.status]).toEqual([path, 200]);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual(metadata);
      expect((await send(hosted.port, path, { body: {} })).status).toBe(404);
    }
  });

  test("points every 401 from /mcp at the metadata, and no other path's", async () => {
    const missing = await send(hosted.port, "/mcp", { body: initialize });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${metadataUrl}"`,
    );
    for (const token of [
      "not-a-token",
      await hostedToken({}, { audience: "https://other.example.com/mcp" }),
    ]) {
      const invalid = await send(hosted.port, "/mcp", { token, body: initialize });
      expect(invalid.status).toBe(401);
      expect(invalid.headers.get("www-authenticate")).toBe(
        `Bearer error="invalid_token", resource_metadata="${metadataUrl}"`,
      );
    }
    const listen = await send(hosted.port, "/mcp");
    expect(listen.status).toBe(401);
    expect(listen.headers.get("www-authenticate")).toContain(metadataUrl);
    const me = await send(hosted.port, "/api/v1/me");
    expect(me.status).toBe(401);
    expect(me.headers.get("www-authenticate")).toBeNull();
  });

  test("accepts an AuthKit token for the resource on /mcp only, as the person's membership", async () => {
    const token = await hostedToken();
    const started = await send(hosted.port, "/mcp", { token, body: initialize });
    expect(started.status).toBe(200);
    expect(started.headers.get("www-authenticate")).toBeNull();
    expect(await started.json()).toMatchObject({ result: { protocolVersion: "2025-11-25" } });
    const me = await send(hosted.port, "/mcp", { token, body: whoami });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      result: { structuredContent: { username: "examplemember", kind: "human" }, isError: false },
    });
    // The token's audience is /mcp: the rest of the API refuses it.
    expect((await send(hosted.port, "/api/v1/me", { token })).status).toBe(401);
    // A person without an active membership is refused as with any other sign-in.
    const stranger = await new SignJWT({ org_id: organisation })
      .setProtectedHeader({ alg: "RS256", kid: "example" })
      .setIssuer(authkit)
      .setAudience(resource)
      .setSubject("user_other")
      .setExpirationTime("1h")
      .sign(privateKey);
    expect((await send(hosted.port, "/mcp", { token: stranger, body: initialize })).status).toBe(
      403,
    );
    // Native clients' session tokens keep working, on /mcp and elsewhere.
    const session = await sessionToken();
    expect((await send(hosted.port, "/mcp", { token: session, body: initialize })).status).toBe(
      200,
    );
    expect((await send(hosted.port, "/api/v1/me", { token: session })).status).toBe(200);
  });

  test("admits the listed origins and refuses every other", async () => {
    for (const token of [await hostedToken(), await sessionToken()]) {
      const allowed = await send(hosted.port, "/mcp", {
        token,
        body: initialize,
        headers: { Origin: hostedOrigin },
      });
      expect(allowed.status).toBe(200);
      for (const origin of ["https://other.example.com", "null", "https://claude.ai.example.com"]) {
        const refused = await send(hosted.port, "/mcp", {
          token,
          body: initialize,
          headers: { Origin: origin },
        });
        expect([origin, refused.status]).toEqual([origin, 403]);
      }
    }
    const listen = await send(hosted.port, "/mcp", {
      token: await hostedToken(),
      headers: { Origin: hostedOrigin },
    });
    expect(listen.status).toBe(405);
  });

  test("leaves the agent listener as it was", async () => {
    for (const path of wellKnown) expect((await send(hosted.agentPort, path)).status).toBe(404);
    const unnamed = await send(hosted.agentPort, "/mcp", { body: initialize });
    expect(unnamed.status).toBe(401);
    expect(unnamed.headers.get("www-authenticate")).toBeNull();
    const bearer = await send(hosted.agentPort, "/mcp", {
      token: await hostedToken(),
      body: initialize,
    });
    expect(bearer.status).toBe(401);
    expect(bearer.headers.get("www-authenticate")).toBeNull();
    const browser = await send(hosted.agentPort, "/mcp", {
      body: initialize,
      headers: { Origin: hostedOrigin },
    });
    expect(browser.status).toBe(403);
  });
});

describe("the API without hosted MCP client settings", () => {
  test("serves no metadata, not even the web app, and no challenge", async () => {
    for (const path of wellKnown) {
      const response = await send(closed, path);
      expect([path, response.status]).toEqual([path, 404]);
      expect(await response.text()).not.toContain("<!doctype html>");
    }
    expect((await send(closed, "/")).status).toBe(200);
    const missing = await send(closed, "/mcp", { body: initialize });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBeNull();
  });

  test("refuses AuthKit tokens for MCP clients and every Origin", async () => {
    const hostedRefused = await send(closed, "/mcp", {
      token: await hostedToken(),
      body: initialize,
    });
    expect(hostedRefused.status).toBe(401);
    expect(hostedRefused.headers.get("www-authenticate")).toBeNull();
    const token = await sessionToken();
    expect((await send(closed, "/mcp", { token, body: initialize })).status).toBe(200);
    const browser = await send(closed, "/mcp", {
      token,
      body: initialize,
      headers: { Origin: hostedOrigin },
    });
    expect(browser.status).toBe(403);
  });
});
