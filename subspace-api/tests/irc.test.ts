import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenApi } from "effect/http-api";
import { Redacted } from "effect";
import { parseCertificate } from "../src/agent-keys";
import { documentedApi } from "../src/api";
import { config, ircServers } from "../src/config";
import {
  ircCredentialLifetimeSeconds,
  listedServer,
  mintIrcCredential,
  readIrcCredential,
  sameSecret,
} from "../src/irc";
import { mcpTools } from "../src/mcp-tools";
import { agentKey } from "./certificates";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";

const secret = Redacted.make("an example credential secret of at least 32 bytes");
const hookToken = "an-example-hook-token-of-at-least-32-bytes";
const userId = "0f1e2d3c-4b5a-4968-8776-655443322110";
const databaseUrl = "postgresql://subspace@127.0.0.1/subspace";

const host = "irc.example.com";

describe("IRC credentials", () => {
  test("a credential is sirc1. and an opaque payload of at most 200 characters", () => {
    const now = Date.UTC(2026, 10, 23, 21, 0, 0);
    const { password, expiresAt } = mintIrcCredential(secret, userId, host, now);
    expect(password.startsWith("sirc1.")).toBe(true);
    expect(password.length).toBeLessThanOrEqual(200);
    expect(password).toMatch(/^sirc1\.[A-Za-z0-9_-]+$/u);
    expect(password).not.toContain(userId);
    expect(password).not.toContain(host);
    expect(expiresAt.toISOString()).toBe("2026-11-23T21:10:00.000Z");
    expect(readIrcCredential(secret, password, [host], now)).toEqual({ ok: true, userId });
  });

  test("it is bound to the IRC server's host, ignoring ASCII case", () => {
    const now = Date.now();
    const { password } = mintIrcCredential(secret, userId, "IRC.Example.COM", now);
    expect(readIrcCredential(secret, password, ["irc.example.com"], now).ok).toBe(true);
    expect(readIrcCredential(secret, password, ["other.example.com", host], now).ok).toBe(true);
    // A host no longer listed, or another server's, never accepts it.
    expect(readIrcCredential(secret, password, ["other.example.com"], now)).toEqual({
      ok: false,
      reason: "signature",
    });
    expect(readIrcCredential(secret, password, [], now)).toEqual({
      ok: false,
      reason: "signature",
    });
  });

  test("it is valid for ten minutes and reusable until then", () => {
    const now = Date.now();
    const { password } = mintIrcCredential(secret, userId, host, now);
    expect(ircCredentialLifetimeSeconds).toBe(600);
    expect(readIrcCredential(secret, password, [host], now).ok).toBe(true);
    expect(readIrcCredential(secret, password, [host], now + 599_000).ok).toBe(true);
    expect(readIrcCredential(secret, password, [host], now + 600_000)).toEqual({
      ok: false,
      reason: "expired",
    });
    // A credential that claims to last longer than a fresh one is refused too.
    const future = mintIrcCredential(secret, userId, host, now + 3_600_000).password;
    expect(readIrcCredential(secret, future, [host], now)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  test("a tampered, foreign or malformed credential is refused", () => {
    const { password } = mintIrcCredential(secret, userId, host);
    const flip = (index: number) =>
      password.slice(0, index) + (password[index] === "A" ? "B" : "A") + password.slice(index + 1);
    // In the user ID, in the expiry and in the signature.
    for (const index of [8, 30, password.length - 5])
      expect(readIrcCredential(secret, flip(index), [host])).toEqual({
        ok: false,
        reason: "signature",
      });
    const other = Redacted.make("a different credential secret of 32 bytes or more");
    expect(readIrcCredential(other, password, [host])).toEqual({ ok: false, reason: "signature" });
    for (const malformed of [
      "",
      "sirc1.",
      password.replace("sirc1.", "sirc2."),
      password.slice(0, -1),
      `${password}A`,
      password.replace(/.$/u, "="),
      `${password.slice(0, -1)}+`,
    ])
      expect(readIrcCredential(secret, malformed, [host])).toEqual({
        ok: false,
        reason: "malformed",
      });
  });

  test("a credential for a key credential is sirc2. and names that credential", () => {
    const credentialId = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
    const now = Date.now();
    const { password } = mintIrcCredential(secret, userId, host, now, credentialId);
    expect(password).toMatch(/^sirc2\.[A-Za-z0-9_-]{96}$/u);
    expect(password.length).toBeLessThanOrEqual(200);
    expect(password).not.toContain(credentialId);
    expect(readIrcCredential(secret, password, [host], now)).toEqual({
      ok: true,
      userId,
      credentialId,
    });
    expect(readIrcCredential(secret, password, [host], now + 600_000)).toEqual({
      ok: false,
      reason: "expired",
    });
    // The credential ID is signed, and so is the prefix: neither format passes for the other.
    const flip = (index: number) =>
      password.slice(0, index) + (password[index] === "A" ? "B" : "A") + password.slice(index + 1);
    expect(readIrcCredential(secret, flip(40), [host], now)).toEqual({
      ok: false,
      reason: "signature",
    });
    const unbound = mintIrcCredential(secret, userId, host, now).password;
    for (const malformed of [
      password.replace("sirc2.", "sirc1."),
      unbound.replace("sirc1.", "sirc2."),
      password.slice(0, -1),
      "sirc3." + password.slice(6),
    ])
      expect(readIrcCredential(secret, malformed, [host], now)).toEqual({
        ok: false,
        reason: "malformed",
      });
  });

  test("secrets are compared whatever their lengths", () => {
    expect(sameSecret(hookToken, Redacted.make(hookToken))).toBe(true);
    expect(sameSecret(`${hookToken}x`, Redacted.make(hookToken))).toBe(false);
    expect(sameSecret("", Redacted.make(hookToken))).toBe(false);
  });

  test("a requested server matches a listed host, and its port where the entry gives one", () => {
    const servers = ircServers("IRC.example.com:6697,chat.example.com,[2001:DB8::1]:6697,::1");
    expect(servers).toEqual([
      { host: "irc.example.com", port: 6697 },
      { host: "chat.example.com", port: null },
      { host: "2001:db8::1", port: 6697 },
      { host: "::1", port: null },
    ]);
    expect(listedServer(servers, "irc.EXAMPLE.com", 6697)).toBe(true);
    expect(listedServer(servers, "irc.example.com", 6667)).toBe(false);
    expect(listedServer(servers, "Chat.Example.Com", 6667)).toBe(true);
    expect(listedServer(servers, "[2001:db8::1]", 6697)).toBe(true);
    expect(listedServer(servers, "::1", 1)).toBe(true);
    expect(listedServer(servers, "irc.example.com.evil.example", 6697)).toBe(false);
    expect(listedServer(servers, "evil.example", 6697)).toBe(false);
  });
});

describe("IRC configuration", () => {
  const base = { DATABASE_URL: databaseUrl, AUTH_PROVIDERS: "dev", ENABLE_DEV_AUTH: "true" };
  const servers = { IRC_AUTH_SERVERS: "irc.example.com:6697" };
  const hook = {
    ...base,
    ...servers,
    IRC_CREDENTIAL_SECRET: Redacted.value(secret),
    IRC_AUTH_HOOK_TOKEN: hookToken,
    IRC_AUTH_ORGANISATION: "dev:local",
  };

  test("nothing is on until configured, and the credential secret works alone", () => {
    expect(config(base).irc).toEqual({
      credentialSecret: null,
      servers: [],
      headquartersServer: null,
      hook: null,
    });
    const alone = config({
      ...base,
      ...servers,
      IRC_CREDENTIAL_SECRET: Redacted.value(secret),
    }).irc;
    expect(Redacted.value(alone.credentialSecret!)).toBe(Redacted.value(secret));
    expect(alone.servers).toEqual([{ host: "irc.example.com", port: 6697 }]);
    expect(alone.hook).toBeNull();
    const full = config(hook).irc;
    expect(full.hook).toMatchObject({ provider: "dev", externalOrganisation: "local" });
    expect(Redacted.value(full.hook!.token)).toBe(hookToken);
    // Secrets stay out of logs and JSON.
    expect(JSON.stringify(full)).not.toContain(hookToken);
    expect(JSON.stringify(full)).not.toContain(Redacted.value(secret));
  });

  test("headquarters must be one configured IRC server with the organisation hook", () => {
    expect(config(hook).irc.headquartersServer).toBeNull();
    expect(config({ ...hook, IRC_HQ_SERVER: "IRC.EXAMPLE.COM" }).irc.headquartersServer).toEqual({
      host: "irc.example.com",
      port: 6697,
    });
    for (const address of [
      "elsewhere.example.com",
      "irc.example.com:6667",
      "irc.example.com,irc.example.com",
    ]) {
      expect(() => config({ ...hook, IRC_HQ_SERVER: address })).toThrow(
        "IRC_HQ_SERVER must name one",
      );
    }
    const { IRC_AUTH_HOOK_TOKEN: _, IRC_AUTH_ORGANISATION: __, ...credentials } = hook;
    expect(() => config({ ...credentials, IRC_HQ_SERVER: "irc.example.com" })).toThrow(
      "IRC_HQ_SERVER must name one",
    );
  });

  test("secrets can come from files, and short, empty or doubled secrets are refused", async () => {
    const folder = await mkdtemp(join(tmpdir(), "subspace-irc-"));
    try {
      const secretFile = join(folder, "secret");
      const tokenFile = join(folder, "token");
      await writeFile(secretFile, `${Redacted.value(secret)}\n`);
      await writeFile(tokenFile, `${hookToken}\n`);
      const { IRC_CREDENTIAL_SECRET: _, IRC_AUTH_HOOK_TOKEN: __, ...withoutSecrets } = hook;
      const fromFiles = config({
        ...withoutSecrets,
        IRC_CREDENTIAL_SECRET_FILE: secretFile,
        IRC_AUTH_HOOK_TOKEN_FILE: tokenFile,
      }).irc;
      expect(Redacted.value(fromFiles.credentialSecret!)).toBe(Redacted.value(secret));
      expect(Redacted.value(fromFiles.hook!.token)).toBe(hookToken);
      expect(() => config({ ...hook, IRC_CREDENTIAL_SECRET_FILE: secretFile })).toThrow(
        "Set IRC_CREDENTIAL_SECRET or IRC_CREDENTIAL_SECRET_FILE, not both",
      );
      expect(() =>
        config({ ...base, ...servers, IRC_CREDENTIAL_SECRET_FILE: join(folder, "missing") }),
      ).toThrow("IRC_CREDENTIAL_SECRET_FILE must name a readable file");
      const empty = join(folder, "empty");
      await writeFile(empty, "\n");
      expect(() => config({ ...base, ...servers, IRC_CREDENTIAL_SECRET_FILE: empty })).toThrow(
        "must not be empty",
      );
    } finally {
      await rm(folder, { recursive: true });
    }
    expect(() => config({ ...base, ...servers, IRC_CREDENTIAL_SECRET: "x".repeat(31) })).toThrow(
      "IRC_CREDENTIAL_SECRET must be at least 32 bytes",
    );
    // The hook token and the credential secret must be different secrets.
    expect(() => config({ ...hook, IRC_AUTH_HOOK_TOKEN: Redacted.value(secret) })).toThrow(
      "IRC_AUTH_HOOK_TOKEN and IRC_CREDENTIAL_SECRET must be different secrets",
    );
    expect(() => config({ ...hook, IRC_AUTH_HOOK_TOKEN: "short" })).toThrow(
      "IRC_AUTH_HOOK_TOKEN must be at least 32 bytes",
    );
    expect(() => config({ ...hook, IRC_AUTH_HOOK_TOKEN: `${hookToken} with spaces` })).toThrow(
      "printable ASCII",
    );
  });

  test("credentials need the IRC server's hosts, and the hosts need the secret", () => {
    const { IRC_AUTH_SERVERS: _, ...withoutServers } = hook;
    expect(() => config(withoutServers)).toThrow("IRC_CREDENTIAL_SECRET needs IRC_AUTH_SERVERS");
    expect(() =>
      config({ ...base, IRC_CREDENTIAL_SECRET: Redacted.value(secret), IRC_AUTH_SERVERS: " , " }),
    ).toThrow("IRC_CREDENTIAL_SECRET needs IRC_AUTH_SERVERS");
    expect(() => config({ ...base, ...servers })).toThrow(
      "IRC_AUTH_SERVERS needs IRC_CREDENTIAL_SECRET",
    );
    for (const value of [
      "irc.example.com:0",
      "irc.example.com:70000",
      "irc.example.com:port",
      "irc.example.com:",
      "irc example.com",
      "https://irc.example.com",
      "[::1",
      "-irc.example.com",
    ])
      expect(() => config({ ...hook, IRC_AUTH_SERVERS: value })).toThrow(
        "IRC_AUTH_SERVERS must be",
      );
  });

  test("the hook needs its token, its organisation and the credential secret together", () => {
    expect(() => config({ ...hook, IRC_AUTH_ORGANISATION: "" })).toThrow(
      "Set IRC_AUTH_HOOK_TOKEN and IRC_AUTH_ORGANISATION together",
    );
    expect(() => config({ ...hook, IRC_AUTH_HOOK_TOKEN: "" })).toThrow(
      "Set IRC_AUTH_HOOK_TOKEN and IRC_AUTH_ORGANISATION together",
    );
    expect(() => config({ ...hook, IRC_CREDENTIAL_SECRET: "" })).toThrow(
      "The IRC auth hook needs IRC_CREDENTIAL_SECRET",
    );
    for (const organisation of ["local", ":local", "dev:", "okta:example"])
      expect(() => config({ ...hook, IRC_AUTH_ORGANISATION: organisation })).toThrow(
        "IRC_AUTH_ORGANISATION must be <provider>:<organisation>",
      );
    expect(() => config({ ...hook, IRC_AUTH_ORGANISATION: "entra:" + userId })).toThrow(
      "IRC_AUTH_ORGANISATION must name a provider in AUTH_PROVIDERS",
    );
    const entra = {
      ...hook,
      AUTH_PROVIDERS: "entra",
      ENTRA_TENANT_ID: userId,
      ENTRA_CLIENT_ID: userId,
      ENTRA_AUDIENCE: userId,
    };
    expect(
      config({ ...entra, IRC_AUTH_ORGANISATION: `entra:${userId.toUpperCase()}` }).irc.hook,
    ).toMatchObject({ provider: "entra", externalOrganisation: userId });
    expect(() => config({ ...entra, IRC_AUTH_ORGANISATION: "entra:example" })).toThrow(
      "Entra tenant by its UUID",
    );
  });
});

test("the credential route is documented and the hook is not, and neither is an MCP tool", () => {
  const document = OpenApi.fromApi(documentedApi) as { paths: Record<string, unknown> };
  expect(Object.keys(document.paths)).toContain("/api/v1/me/irc-credential");
  expect(Object.keys(document.paths).some((path) => path.includes("/irc/"))).toBe(false);
  expect(Object.keys(mcpTools).filter((name) => /irc|credential/iu.test(name))).toEqual([]);
});

describe.skipIf(!testDatabase)("IRC sign-in over HTTP", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let tenant: Awaited<ReturnType<typeof entraTenant>>;
  let api: Awaited<ReturnType<typeof startApi>>;
  let bare: Awaited<ReturnType<typeof startApi>>;
  let credentialsOnly: Awaited<ReturnType<typeof startApi>>;
  const listed = "irc.example.com:6697,chat.example.com";

  beforeAll(async () => {
    database = await isolatedDatabase("irc");
    tenant = await entraTenant();
    api = await startApi(
      database.url,
      {
        ...tenant.env,
        IRC_CREDENTIAL_SECRET: Redacted.value(secret),
        IRC_AUTH_HOOK_TOKEN: hookToken,
        // The tenant in upper case, as an operator might paste it.
        IRC_AUTH_ORGANISATION: `entra:${tenant.tenant.toUpperCase()}`,
        IRC_AUTH_SERVERS: listed,
      },
      tenant.fetchRemote,
    );
    bare = await startApi(database.url, tenant.env, tenant.fetchRemote);
    credentialsOnly = await startApi(
      database.url,
      { ...tenant.env, IRC_CREDENTIAL_SECRET: Redacted.value(secret), IRC_AUTH_SERVERS: listed },
      tenant.fetchRemote,
    );
  });
  afterAll(async () => {
    await api?.close();
    await bare?.close();
    await credentialsOnly?.close();
    await database?.drop();
  });

  const person = async (claims: Record<string, unknown>, oid = crypto.randomUUID()) => {
    const token = await tenant.sign(oid, claims);
    const me = await api.call("/api/v1/me", token);
    expect(me.status).toBe(200);
    return { token, oid, ...((await me.json()) as { userId: string; username: string }) };
  };
  const ircServer = { host: "irc.example.com", port: 6697 };
  const credential = async (token: string, server = api, body: unknown = ircServer) => {
    const response = await server.call("/api/v1/me/irc-credential", token, "POST", body);
    return { status: response.status, response, body: await response.json() };
  };
  const hook = async (body: unknown, token = hookToken, server = api) => {
    const response = await server.call("/api/v1/irc/authenticate", token, "POST", body);
    return { status: response.status, body: await response.text() };
  };
  const raw = (text: string) =>
    fetch(`${api.origin}/api/v1/irc/authenticate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hookToken}`, "Content-Type": "application/json" },
      body: text,
    });
  const yes = (accountName: string) => ({
    status: 200,
    body: JSON.stringify({ success: true, accountName }),
  });
  const no = { status: 200, body: JSON.stringify({ success: false }) };

  test("a person gets a credential for their account, and the hook accepts it", async () => {
    const corin = await person({ given_name: "Corin", family_name: "Tarrowmere" });
    expect(corin.username).toBe("corin");
    const before = Date.now();
    const issued = await credential(corin.token);
    expect(issued.status).toBe(200);
    expect(issued.response.headers.get("cache-control")).toBe("private, no-store");
    expect(Object.keys(issued.body).sort()).toEqual(["account", "expiresAt", "password"]);
    expect(issued.body.account).toBe("corin");
    expect(issued.body.password).toMatch(/^sirc1\./u);
    expect(issued.body.password.length).toBeLessThanOrEqual(200);
    expect(issued.body.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u);
    const expires = Date.parse(issued.body.expiresAt);
    expect(expires).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000 + 599_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 600_000);

    const good = { accountName: "corin", passphrase: issued.body.password };
    expect(await hook(good)).toEqual(yes("corin"));
    // Reusable until it expires; case and a device suffix are ignored; Ergo's other fields too.
    expect(await hook(good)).toEqual(yes("corin"));
    expect(await hook({ ...good, accountName: "CORIN@laptop-1" })).toEqual(yes("corin"));
    expect(
      await hook({
        ...good,
        certfp: "",
        peerCerts: ["-----BEGIN CERTIFICATE-----"],
        ip: "192.0.2.10",
        oauth2: { token: "ignored" },
        cookies: { session: "ignored" },
      }),
    ).toEqual(yes("corin"));
  });

  test("expired, tampered and foreign credentials are refused", async () => {
    const tamsin = await person({ given_name: "Tamsin", family_name: "Quarrie" });
    const expired = mintIrcCredential(secret, tamsin.userId, host, Date.now() - 601_000).password;
    expect(await hook({ accountName: "tamsin", passphrase: expired })).toEqual(no);
    const { body } = await credential(tamsin.token);
    const tampered = `${body.password.slice(0, -2)}${body.password.endsWith("AA") ? "BB" : "AA"}`;
    expect(await hook({ accountName: "tamsin", passphrase: tampered })).toEqual(no);
    const foreign = mintIrcCredential(
      Redacted.make("another server's credential secret, 32 bytes"),
      tamsin.userId,
      host,
    ).password;
    expect(await hook({ accountName: "tamsin", passphrase: foreign })).toEqual(no);
  });

  test("the account name must be the credential's own account", async () => {
    const bryony = await person({ given_name: "Bryony", family_name: "Lisle" });
    const other = await person({ given_name: "Merrin", family_name: "Oakes" });
    const { body } = await credential(bryony.token);
    expect(await hook({ accountName: other.username, passphrase: body.password })).toEqual(no);
    expect(await hook({ accountName: "bryonylisle", passphrase: body.password })).toEqual(no);
    expect(await hook({ passphrase: body.password })).toEqual(no);
    expect(await hook({ accountName: "@bryony", passphrase: body.password })).toEqual(no);
    expect(await hook({ accountName: "bryony", passphrase: body.password })).toEqual(yes("bryony"));
  });

  test("a deactivated person's credential is refused", async () => {
    const jory = await person({ given_name: "Jory", family_name: "Pellow" });
    const { body } = await credential(jory.token);
    expect(await hook({ accountName: "jory", passphrase: body.password })).toEqual(yes("jory"));
    await database.client.query("UPDATE users SET active = false WHERE id = $1", [jory.userId]);
    expect(await hook({ accountName: "jory", passphrase: body.password })).toEqual(no);
    // And they can no longer obtain one.
    expect((await credential(jory.token)).status).toBe(403);
  });

  test("another organisation's user is refused, even with this server's secret", async () => {
    const [{ id: org }] = (
      await database.client.query(
        "INSERT INTO organisations (provider, external_id) VALUES ('dev', 'elsewhere') RETURNING id",
      )
    ).rows;
    const [{ id }] = (
      await database.client.query(
        "INSERT INTO users (organisation_id, subject, display_name, username) VALUES ($1, 'ext@example.com', 'Elsewhere', 'mallory') RETURNING id",
        [org],
      )
    ).rows;
    const { password } = mintIrcCredential(secret, id, host);
    expect(await hook({ accountName: "mallory", passphrase: password })).toEqual(no);
    // An unknown user too.
    const ghost = mintIrcCredential(secret, crypto.randomUUID(), host).password;
    expect(await hook({ accountName: "ghost", passphrase: ghost })).toEqual(no);
  });

  test("an agent's account is its IRC nick, and an agent without one gets 409", async () => {
    const owner = await person({ given_name: "Owner" });
    const [{ organisation_id: org }] = (
      await database.client.query("SELECT organisation_id FROM users WHERE id = $1", [owner.userId])
    ).rows;
    const agent = async (name: string, nick: string | null) => {
      const oid = crypto.randomUUID();
      await database.client.query(
        `INSERT INTO users (organisation_id, subject, display_name, agent_rank, agent_fleet, agent_model, registered_by_id, agent_irc_nick)
         VALUES ($1, $2, $3, 'crew', 'alpha', 'example-model', $4, $5)`,
        [org, oid, name, owner.userId, nick],
      );
      return tenant.sign(oid);
    };
    const ouzel = await credential(await agent("Ouzel", "Ouzel-1"));
    expect(ouzel.status).toBe(200);
    expect(ouzel.body.account).toBe("Ouzel-1");
    expect(await hook({ accountName: "ouzel-1@vm", passphrase: ouzel.body.password })).toEqual(
      yes("Ouzel-1"),
    );
    const nickless = await credential(await agent("Vireo", null));
    expect(nickless.status).toBe(409);
    expect(nickless.body.detail).toBe(
      "Agent 'Vireo' has no IRC nick. Ask an administrator to set one.",
    );
  });

  test("a certfp signs in the agent whose active irc credential it is, as its nick", async () => {
    const owner = await person({ given_name: "Keeper" });
    const [{ organisation_id: org }] = (
      await database.client.query("SELECT organisation_id FROM users WHERE id = $1", [owner.userId])
    ).rows;
    const agent = async (name: string, nick: string | null) =>
      (
        await database.client.query(
          `INSERT INTO users (organisation_id, subject, display_name, agent_rank, agent_fleet, agent_model, registered_by_id, agent_irc_nick)
           VALUES ($1, $2, $3, 'captain', 'alpha', 'example-model', $4, $5) RETURNING id`,
          [org, crypto.randomUUID(), name, owner.userId, nick],
        )
      ).rows[0].id as string;
    const credential = async (userId: string, scopes: string, organisation = org) => {
      const key = agentKey(Math.random() < 0.5 ? "ed25519" : "p256");
      const parsed = await parseCertificate(key.certificate);
      if (!parsed.ok) throw new Error("The test certificate did not parse.");
      const [{ id }] = (
        await database.client.query(
          `INSERT INTO agent_credentials (organisation_id, user_id, fingerprint, algorithm, certificate, public_key, scopes)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [
            organisation,
            userId,
            key.fingerprint,
            parsed.certificate.algorithm,
            parsed.certificate.pem,
            parsed.certificate.publicKey,
            scopes,
          ],
        )
      ).rows;
      return { id: id as string, certfp: key.fingerprint };
    };
    const lark = await agent("Lark", "Lark-7");
    const good = await credential(lark, "{api,irc}");
    // Ergo reports the fingerprint in lower-case hex; any case is the same fingerprint.
    expect(await hook({ certfp: good.certfp })).toEqual(yes("Lark-7"));
    expect(await hook({ certfp: good.certfp.toUpperCase(), accountName: "" })).toEqual(
      yes("Lark-7"),
    );
    expect(await hook({ certfp: good.certfp, passphrase: "" })).toEqual(yes("Lark-7"));
    const used = await database.client.query(
      "SELECT last_used_at FROM agent_credentials WHERE id = $1",
      [good.id],
    );
    expect(used.rows[0].last_used_at).toBeInstanceOf(Date);
    // A passphrase decides when there is one, as before.
    expect(await hook({ certfp: good.certfp, passphrase: "a local password" })).toEqual(no);

    // A credential without the irc scope, a revoked one, an unknown or malformed fingerprint.
    const apiOnly = await credential(lark, "{api}");
    expect(await hook({ certfp: apiOnly.certfp })).toEqual(no);
    const revoked = await credential(lark, "{irc}");
    expect(await hook({ certfp: revoked.certfp })).toEqual(yes("Lark-7"));
    await database.client.query("UPDATE agent_credentials SET revoked_at = now() WHERE id = $1", [
      revoked.id,
    ]);
    expect(await hook({ certfp: revoked.certfp })).toEqual(no);
    for (const certfp of [
      "ab".repeat(32),
      good.certfp.slice(1),
      `${good.certfp}00`,
      "zz".repeat(32),
    ])
      expect(await hook({ certfp })).toEqual(no);

    // An agent without a nick, a deactivated agent, and another organisation's agent.
    const vireo = await agent("Vireo-Nickless", null);
    expect(await hook({ certfp: (await credential(vireo, "{irc}")).certfp })).toEqual(no);
    const deactivated = await credential(lark, "{irc}");
    await database.client.query("UPDATE users SET active = false WHERE id = $1", [lark]);
    expect(await hook({ certfp: deactivated.certfp })).toEqual(no);
    expect(await hook({ certfp: good.certfp })).toEqual(no);
    await database.client.query("UPDATE users SET active = true WHERE id = $1", [lark]);
    expect(await hook({ certfp: good.certfp })).toEqual(yes("Lark-7"));
    const [{ id: elsewhere }] = (
      await database.client.query(
        "INSERT INTO organisations (provider, external_id) VALUES ('dev', 'elsewhere-irc') RETURNING id",
      )
    ).rows;
    const [{ id: stranger }] = (
      await database.client.query(
        "INSERT INTO users (organisation_id, subject, display_name, role) VALUES ($1, 'owner@example.com', 'Owner', 'admin') RETURNING id",
        [elsewhere],
      )
    ).rows;
    const [{ id: foreign }] = (
      await database.client.query(
        `INSERT INTO users (organisation_id, subject, display_name, agent_rank, agent_fleet, agent_model, registered_by_id, agent_irc_nick)
         VALUES ($1, 'agent@example.com', 'Foreign', 'captain', 'alpha', 'example-model', $2, 'Foreign-1') RETURNING id`,
        [elsewhere, stranger],
      )
    ).rows;
    expect(await hook({ certfp: (await credential(foreign, "{irc}", elsewhere)).certfp })).toEqual(
      no,
    );
  });

  test("a password bound to a key credential works only while that credential may sign in to IRC", async () => {
    const owner = await person({ given_name: "Warden" });
    const [{ organisation_id: org }] = (
      await database.client.query("SELECT organisation_id FROM users WHERE id = $1", [owner.userId])
    ).rows;
    const [{ id: lark }] = (
      await database.client.query(
        `INSERT INTO users (organisation_id, subject, display_name, agent_rank, agent_fleet, agent_model, registered_by_id, agent_irc_nick)
         VALUES ($1, $2, 'Lark Bound', 'captain', 'alpha', 'example-model', $3, 'Lark-9') RETURNING id`,
        [org, crypto.randomUUID(), owner.userId],
      )
    ).rows;
    const credential = async (userId: string, scopes: string) => {
      const key = agentKey("ed25519");
      const parsed = await parseCertificate(key.certificate);
      if (!parsed.ok) throw new Error("The test certificate did not parse.");
      const [{ id }] = (
        await database.client.query(
          `INSERT INTO agent_credentials (organisation_id, user_id, fingerprint, algorithm, certificate, public_key, scopes)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [
            org,
            userId,
            key.fingerprint,
            parsed.certificate.algorithm,
            parsed.certificate.pem,
            parsed.certificate.publicKey,
            scopes,
          ],
        )
      ).rows;
      return id as string;
    };
    const bound = (credentialId: string, user = lark) =>
      mintIrcCredential(secret, user, host, Date.now(), credentialId).password;
    const key = await credential(lark, "{api,irc}");
    const password = bound(key);
    expect(await hook({ accountName: "Lark-9", passphrase: password })).toEqual(yes("Lark-9"));
    const used = await database.client.query(
      "SELECT last_used_at FROM agent_credentials WHERE id = $1",
      [key],
    );
    expect(used.rows[0].last_used_at).toBeInstanceOf(Date);
    // Another user's credential, an unknown one and one without the irc scope.
    expect(
      await hook({
        accountName: "Lark-9",
        passphrase: bound(await credential(owner.userId, "{api,irc}")),
      }),
    ).toEqual(no);
    expect(await hook({ accountName: "Lark-9", passphrase: bound(crypto.randomUUID()) })).toEqual(
      no,
    );
    expect(
      await hook({ accountName: "Lark-9", passphrase: bound(await credential(lark, "{api}")) }),
    ).toEqual(no);
    // Once revoked, a password it already holds is refused at the next sign-in.
    await database.client.query("UPDATE agent_credentials SET revoked_at = now() WHERE id = $1", [
      key,
    ]);
    expect(await hook({ accountName: "Lark-9", passphrase: password })).toEqual(no);
  });

  test("anything but a good credential answers success false with 200", async () => {
    const kj = await person({ given_name: "Demelza", family_name: "Rowe" });
    const { body } = await credential(kj.token);
    // A certificate alone signs in only an agent whose key credential it is.
    expect(await hook({ accountName: "demelza", certfp: "ab".repeat(32) })).toEqual(no);
    expect(
      await hook({ accountName: "demelza", certfp: "ab".repeat(32), passphrase: body.password }),
    ).toEqual(yes("demelza"));
    // Local accounts' passwords and empty input are left to Ergo.
    expect(await hook({ accountName: "demelza", passphrase: "a local password" })).toEqual(no);
    expect(await hook({ accountName: "demelza", passphrase: "" })).toEqual(no);
    expect(await hook({})).toEqual(no);
    for (const text of ["", "not json", "[]", "null", '"sirc1."', '{"passphrase": 7}'])
      expect([text, (await raw(text)).status, await (await raw(text)).text()]).toEqual([
        text,
        200,
        JSON.stringify({ success: false }),
      ]);
  });

  test("a hook body over 256 KiB answers 200 with success false, even with a good credential", async () => {
    const lowen = await person({ given_name: "Lowen", family_name: "Carne" });
    const { body } = await credential(lowen.token);
    const good = { accountName: "lowen", passphrase: body.password };
    expect(await hook(good)).toEqual(yes("lowen"));
    const huge = JSON.stringify({ ...good, peerCerts: ["a".repeat(300_000)] });
    const response = await raw(huge);
    expect([response.status, await response.text()]).toEqual([
      200,
      JSON.stringify({ success: false }),
    ]);
  });

  test("a credential is issued only for a listed IRC server, by host and port", async () => {
    const jenna = await person({ given_name: "Jenna", family_name: "Rescorla" });
    const notListed = await credential(jenna.token, api, {
      host: "irc.elsewhere.example",
      port: 6697,
    });
    expect(notListed.status).toBe(404);
    expect(notListed.response.headers.get("content-type")).toContain("application/problem+json");
    expect(notListed.body.detail).toBe("No account sign-in for this server");
    // The entry names a port, so another port is not this server.
    expect(
      (await credential(jenna.token, api, { host: "irc.example.com", port: 6667 })).status,
    ).toBe(404);
    // Case does not matter; an entry without a port accepts any.
    const upper = await credential(jenna.token, api, { host: "IRC.Example.COM", port: 6697 });
    expect(upper.status).toBe(200);
    expect(await hook({ accountName: "jenna", passphrase: upper.body.password })).toEqual(
      yes("jenna"),
    );
    const chat = await credential(jenna.token, api, { host: "chat.example.com", port: 7000 });
    expect(chat.status).toBe(200);
    expect(await hook({ accountName: "jenna", passphrase: chat.body.password })).toEqual(
      yes("jenna"),
    );
  });

  test("a credential bound to a host that is no longer listed is refused", async () => {
    const morva = await person({ given_name: "Morva", family_name: "Teague" });
    const issued = await credential(morva.token);
    expect(issued.status).toBe(200);
    // The same deployment after its IRC server moved: same secrets, another host.
    const moved = await startApi(
      database.url,
      {
        ...tenant.env,
        IRC_CREDENTIAL_SECRET: Redacted.value(secret),
        IRC_AUTH_HOOK_TOKEN: hookToken,
        IRC_AUTH_ORGANISATION: `entra:${tenant.tenant}`,
        IRC_AUTH_SERVERS: "irc.new.example",
      },
      tenant.fetchRemote,
    );
    try {
      const old = { accountName: "morva", passphrase: issued.body.password };
      expect(await hook(old, hookToken, moved)).toEqual(no);
      const fresh = await credential(morva.token, moved, { host: "irc.new.example", port: 6697 });
      expect(fresh.status).toBe(200);
      expect(
        await hook({ accountName: "morva", passphrase: fresh.body.password }, hookToken, moved),
      ).toEqual(yes("morva"));
      // And the new server's credential is no good where it was not issued.
      expect(await hook({ accountName: "morva", passphrase: fresh.body.password })).toEqual(no);
    } finally {
      await moved.close();
    }
  });

  test("the IRC server must be named in a well-formed body", async () => {
    const elestren = await person({ given_name: "Elestren" });
    const send = (body?: string) =>
      fetch(`${api.origin}/api/v1/me/irc-credential`, {
        method: "POST",
        headers: { Authorization: `Bearer ${elestren.token}`, "Content-Type": "application/json" },
        body,
      });
    for (const body of [
      undefined,
      "",
      "not json",
      "{}",
      '{"host":"irc.example.com"}',
      '{"port":6697}',
      '{"host":"irc.example.com","port":"6697"}',
      '{"host":"irc.example.com","port":0}',
      '{"host":"irc.example.com","port":6697.5}',
      '{"host":"irc example.com","port":6697}',
      '{"host":7,"port":6697}',
    ]) {
      const response = await send(body);
      expect([body, response.status]).toEqual([body, 400]);
      expect(response.headers.get("content-type")).toContain("application/problem+json");
    }
  });

  test("a wrong or missing hook token is refused before anything is read", async () => {
    const response = await api.call("/api/v1/irc/authenticate", undefined, "POST", {});
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
    expect((await hook({}, `${hookToken}x`)).status).toBe(401);
    expect((await hook({}, hookToken.slice(0, -1))).status).toBe(401);
    // A user's bearer token is not the hook token.
    const user = await person({ given_name: "Morwen" });
    expect((await hook({}, user.token)).status).toBe(401);
  });

  test("the routes are absent when unconfigured", async () => {
    const user = await person({ given_name: "Elowen" });
    const off = await credential(user.token, bare);
    expect(off.status).toBe(404);
    expect(off.body.detail).toBe("This server does not issue IRC credentials.");
    expect((await hook({}, hookToken, bare)).status).toBe(404);
    // A credential secret alone issues credentials but serves no hook.
    expect((await credential(user.token, credentialsOnly)).status).toBe(200);
    expect((await hook({}, hookToken, credentialsOnly)).status).toBe(404);
    // A credential needs a signed-in user.
    expect((await api.call("/api/v1/me/irc-credential", undefined, "POST")).status).toBe(401);
  });
});
