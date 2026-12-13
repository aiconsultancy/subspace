import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { OpenApi } from "effect/http-api";
import { SignJWT } from "jose";
import { agentTokenType, parseCertificate, purgeAgentTokenIds } from "../src/agent-keys";
import { documentedApi } from "../src/api";
import { agentTokenAudience, config } from "../src/config";
import { databaseLayer } from "../src/db";
import { agentKey, agentToken, certificateDer, keyPair, pem, type AgentKey } from "./certificates";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

const audience = "https://api.example.com";

describe("certificates", () => {
  test("an Ed25519 or P-256 certificate is read, and its fingerprint is the SHA-256 of its DER", async () => {
    for (const kind of ["ed25519", "p256"] as const) {
      const key = agentKey(kind);
      const check = await parseCertificate(key.certificate);
      expect(check.ok).toBe(true);
      if (!check.ok) continue;
      expect(check.certificate.fingerprint).toBe(key.fingerprint);
      expect(check.certificate.fingerprint).toMatch(/^[0-9a-f]{64}$/u);
      expect(check.certificate.algorithm).toBe(kind === "ed25519" ? "EdDSA" : "ES256");
      expect(check.certificate.pem).toBe(key.certificate);
      // Windows line endings, one long line, and surrounding whitespace are the same certificate.
      for (const variant of [
        key.certificate.replaceAll("\n", "\r\n"),
        `-----BEGIN CERTIFICATE-----\n${key.der.toString("base64")}\n-----END CERTIFICATE-----`,
        `\n  ${key.certificate}\n`,
      ]) {
        const again = await parseCertificate(variant);
        expect(again.ok && again.certificate.fingerprint).toBe(key.fingerprint);
      }
    }
  });

  test("RSA, other curves and anything malformed are refused", async () => {
    for (const kind of ["rsa", "p384"] as const)
      expect(await parseCertificate(agentKey(kind).certificate)).toEqual({
        ok: false,
        reason: "key",
      });
    const key = agentKey("ed25519");
    const body = key.der.toString("base64");
    const block = (base64: string, label = "CERTIFICATE") =>
      `-----BEGIN ${label}-----\n${base64}\n-----END ${label}-----\n`;
    for (const malformed of [
      "",
      "not a certificate",
      key.der.toString("base64"),
      block(body, "PUBLIC KEY"),
      block(Buffer.from("not DER").toString("base64")),
      // Two certificates, or one with bytes after it.
      `${key.certificate}${agentKey("ed25519").certificate}`,
      block(Buffer.concat([key.der, Buffer.from([0, 0])]).toString("base64")),
      // Truncated, or base64 that is not canonical.
      block(key.der.subarray(0, key.der.length - 1).toString("base64")),
      block(`${body.slice(0, -2)}${body.at(-2) === "A" ? "B" : "A"}=`),
      block(body.replace(/(.{10})/u, "$1 ")),
      `text before\n${key.certificate}`,
      block("A".repeat(20_000)),
    ])
      expect([malformed.slice(0, 40), (await parseCertificate(malformed)).ok]).toEqual([
        malformed.slice(0, 40),
        false,
      ]);
  });

  test("validity dates are not enforced: only the key and the fingerprint matter", async () => {
    const keys = keyPair("ed25519");
    const expired = certificateDer("ed25519", keys, {
      notBefore: new Date("2020-01-01T00:00:00Z"),
      notAfter: new Date("2021-01-01T00:00:00Z"),
    });
    expect((await parseCertificate(pem(expired))).ok).toBe(true);
    const notYet = certificateDer("ed25519", keys, {
      notBefore: new Date("2040-01-01T00:00:00Z"),
      notAfter: new Date("2041-01-01T00:00:00Z"),
    });
    expect((await parseCertificate(pem(notYet))).ok).toBe(true);
  });
});

describe("AGENT_TOKEN_AUDIENCE", () => {
  test("the document policy defaults on with signed agent auth and validates its override", () => {
    const base = {
      DATABASE_URL: "postgresql://subspace@127.0.0.1/subspace",
      WORKOS_CLIENT_ID: "client_example",
    };
    expect(config(base).rearAdmiralDocumentWrites).toBe(false);
    const signed = { ...base, AGENT_TOKEN_AUDIENCE: audience };
    expect(config(signed).rearAdmiralDocumentWrites).toBe(true);
    expect(
      config({ ...signed, REAR_ADMIRAL_DOCUMENT_WRITES: "false" }).rearAdmiralDocumentWrites,
    ).toBe(false);
    expect(() => config({ ...signed, REAR_ADMIRAL_DOCUMENT_WRITES: "anything" })).toThrow(
      "REAR_ADMIRAL_DOCUMENT_WRITES must be true or false",
    );
  });

  test("it is the API's public origin, or unset", () => {
    expect(agentTokenAudience({})).toBeNull();
    expect(agentTokenAudience({ AGENT_TOKEN_AUDIENCE: " " })).toBeNull();
    for (const origin of [
      "https://api.example.com",
      "https://api.example.com:8443",
      "http://127.0.0.1:3000",
      "http://[::1]:3000",
    ])
      expect(agentTokenAudience({ AGENT_TOKEN_AUDIENCE: origin })).toBe(origin);
    for (const value of [
      "https://api.example.com/",
      "https://api.example.com/api",
      "https://API.example.com",
      "https://api.example.com:443",
      "https://user@api.example.com",
      "https://api.example.com?x=1",
      "api.example.com",
      "ftp://api.example.com",
    ])
      expect(() => agentTokenAudience({ AGENT_TOKEN_AUDIENCE: value })).toThrow(
        "AGENT_TOKEN_AUDIENCE must be the API's public origin",
      );
    // Any identity provider for people, in production.
    expect(
      config({
        DATABASE_URL: "postgresql://subspace@127.0.0.1/subspace",
        NODE_ENV: "production",
        WORKOS_CLIENT_ID: "client_example",
        AGENT_TOKEN_AUDIENCE: audience,
      }).agentTokenAudience,
    ).toBe(audience);
  });
});

test("the credential routes are documented", () => {
  const document = OpenApi.fromApi(documentedApi) as {
    paths: Record<string, Record<string, unknown>>;
  };
  expect(Object.keys(document.paths["/api/v1/agents/{agentId}/credentials"]!).sort()).toEqual([
    "get",
    "post",
  ]);
  expect(
    Object.keys(document.paths["/api/v1/agents/{agentId}/credentials/{credentialId}"]!),
  ).toEqual(["delete"]);
});

async function checkFleetRotation(
  api: Awaited<ReturnType<typeof startApi>>,
  admin: string,
  projectId: string,
  fleets: readonly { id: string; slug: string; token: () => Promise<string> }[],
) {
  const offered = await api.call("/api/v1/issues", admin, "POST", {
    projectId,
    title: "Shared automatic offer",
    summary: "Verify that one fleet holds the current automatic offer.",
    readyForAgents: true,
  });
  expect(offered.status).toBe(201);
  const issue = (await offered.json()) as { id: string; version: number; identifier: string };
  const { id, identifier } = issue;
  let { version } = issue;
  const order = [...fleets].sort((a, b) => a.id.localeCompare(b.id));
  const start = (Number(identifier.split("-").at(-1)) - 1) % order.length;
  const first = order[start]!;
  const second = order[(start + 1) % order.length]!;
  const path = `/api/v1/issues/${id}`;
  const offerId = crypto.randomUUID();
  const nextId = crypto.randomUUID();
  const claim = async (
    token: () => Promise<string>,
    id: string,
    timeoutSeconds: number,
    release?: true,
  ) => {
    const response = await api.call(`${path}/fleet-offer`, await token(), "POST", {
      offerId: id,
      timeoutSeconds,
      release,
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const [current, waiting] = await Promise.all([
    claim(first.token, offerId, 1),
    claim(second.token, nextId, 1),
  ]);
  expect(current).toMatchObject({ kind: "held" });
  expect(waiting).toEqual({ kind: "waiting" });

  const agent = await api.call("/api/v1/agents", admin, "POST", {
    name: "Offer-captain",
    rank: "captain",
    fleet: second.slug,
    ship: "Offer test ship",
    defaultModel: "example-model",
    serviceTokenClientId: crypto.randomUUID(),
  });
  expect(agent.status).toBe(201);
  const { userId: assigneeId } = (await agent.json()) as { userId: string };

  expect(
    (
      await api.call(path, await first.token(), "PATCH", {
        version,
        readyForAgents: false,
        primaryFleetDispatch: true,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await api.call(`${path}/fleet-offer/accept`, await second.token(), "POST", {
        version,
        assigneeId,
        offerId: nextId,
      })
    ).status,
  ).toBe(409);

  await Bun.sleep(1100);
  expect(await claim(second.token, nextId, 30)).toMatchObject({ kind: "held" });
  expect(
    (
      await api.call(`${path}/fleet-offer/accept`, await first.token(), "POST", {
        version,
        assigneeId,
        offerId,
      })
    ).status,
  ).toBe(409);
  const edited = await api.call(path, admin, "PATCH", {
    version,
    title: "Shared automatic offer (edited)",
  });
  expect(edited.status).toBe(200);
  expect(await claim(second.token, nextId, 30, true)).toEqual({ kind: "waiting" });
  ({ version } = (await edited.json()) as { version: number });

  const againId = crypto.randomUUID();
  expect(await claim(first.token, againId, 30)).toMatchObject({ kind: "held" });
  expect(await claim(first.token, againId, 30, true)).toEqual({ kind: "waiting" });
  expect(await claim(second.token, nextId, 30)).toMatchObject({ kind: "held" });
  const result = await api.call(`${path}/fleet-offer/accept`, await second.token(), "POST", {
    version,
    assigneeId,
    offerId: nextId,
  });
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    assignee: { userId: assigneeId },
    readyForAgents: false,
  });
}

async function checkFleetCheckout(
  api: Awaited<ReturnType<typeof startApi>>,
  admin: string,
  member: string,
  key: AgentKey,
) {
  const desired = () =>
    agentToken(key, audience).then((token) => api.call("/api/v1/fleet-checkouts", token));
  const { id: fleetId } = (await (await api.call("/api/v1/fleets/keys", admin)).json()) as {
    id: string;
  };
  const { userId: ownerId } = (await (await api.call("/api/v1/me", admin)).json()) as {
    userId: string;
  };
  const createInitiative = async (name: string, parentId?: string) => {
    const response = await api.call("/api/v1/initiatives", admin, "POST", {
      name,
      ownerId,
      parentId,
    });
    expect(response.status).toBe(201);
    return (await response.json()) as { id: string };
  };
  const parent = await createInitiative("Checkout parent");
  const child = await createInitiative("Checkout child", parent.id);
  expect(
    (await api.call(`/api/v1/initiatives/${parent.id}/fleet`, admin, "PUT", { fleetId })).status,
  ).toBe(200);
  const repository = "example/checkout";
  const linkProject = async (key: string, initiativeId?: string) => {
    const response = await api.call("/api/v1/projects", admin, "POST", {
      key,
      name: key,
      initiativeId,
    });
    expect(response.status).toBe(201);
    const { id, version } = (await response.json()) as { id: string; version: number };
    const endpoint = `/api/v1/projects/${id}/repositories`;
    const link = await api.call(endpoint, admin, "PUT", { version, repositories: [repository] });
    expect(link.status).toBe(200);
    const data = (await link.json()) as {
      version: number;
      items: { fleetCheckoutEnabled: boolean }[];
    };
    expect(data.items[0]?.fleetCheckoutEnabled).toBe(false);
    return { id, endpoint, enable: `${endpoint}/fleet-checkout`, version: data.version };
  };
  const own = await linkProject("OWNCO", child.id);
  const unassigned = await linkProject("OUTCO");
  const payload = (project: { version: number }, repositories = [repository]) => ({
    version: project.version,
    repositories,
  });
  expect((await api.call("/api/v1/fleet-checkouts", admin)).status).toBe(403);
  expect((await api.call(own.enable, member, "PUT", payload(own))).status).toBe(403);
  expect(
    (await api.call(own.enable, await agentToken(key, audience), "PUT", payload(own))).status,
  ).toBe(403);
  expect(
    (await api.call(own.enable, admin, "PUT", payload(own, ["example/unlinked"]))).status,
  ).toBe(404);
  expect((await api.call(unassigned.enable, admin, "PUT", payload(unassigned))).status).toBe(200);
  expect(await (await desired()).json()).toEqual({ repositories: [] });
  const enabled = await api.call(own.enable, admin, "PUT", payload(own));
  expect(enabled.status).toBe(200);
  expect(await (await desired()).json()).toEqual({ repositories: [repository] });
  expect((await api.call(own.enable, admin, "PUT", payload(own, []))).status).toBe(409);
  const updated = (await enabled.json()) as { version: number };
  const additional = "example/new-checkout";
  const invalid = "example/..";
  const relinked = await api.call(
    own.endpoint,
    admin,
    "PUT",
    payload(updated, [repository, additional, invalid]),
  );
  expect(relinked.status).toBe(200);
  const mappings = (await relinked.json()) as { version: number };
  expect(await (await api.call(own.endpoint, admin)).json()).toMatchObject({
    version: mappings.version,
    supportsFleetCheckout: true,
    items: [
      { repository: invalid, fleetCheckoutEnabled: false },
      { repository, fleetCheckoutEnabled: true },
      { repository: additional, fleetCheckoutEnabled: false },
    ],
  });
  expect((await api.call(own.enable, admin, "PUT", payload(mappings, [invalid]))).status).toBe(400);
  expect(await (await desired()).json()).toEqual({ repositories: [repository] });
  const both = await api.call(
    own.enable,
    admin,
    "PUT",
    payload(mappings, [additional, repository]),
  );
  expect(both.status).toBe(200);
  expect(await (await desired()).json()).toEqual({ repositories: [repository, additional] });
  const partner = await api.call("/api/v1/fleets", admin, "POST", {
    name: "Partner fleet",
    slug: "checkout-partner",
    ircHost: "irc.example.com",
    ircPort: 6697,
    ircTls: true,
  });
  expect(partner.status).toBe(201);
  const { id: partnerId } = (await partner.json()) as { id: string };
  const second = await api.call("/api/v1/agents", admin, "POST", {
    name: "Partner-admiral",
    rank: "rearAdmiral",
    fleet: "checkout-partner",
    defaultModel: "example-model",
    serviceTokenClientId: crypto.randomUUID(),
  });
  expect(second.status).toBe(201);
  const { userId: partnerUser } = (await second.json()) as { userId: string };
  const partnerKey = agentKey("ed25519");
  expect(
    (
      await api.call(`/api/v1/agents/${partnerUser}/credentials`, admin, "POST", {
        certificate: partnerKey.certificate,
        scopes: ["api"],
      })
    ).status,
  ).toBe(201);
  const parentPath = `/api/v1/initiatives/${parent.id}`;
  const { version: parentVersion } = (await (await api.call(parentPath, admin)).json()) as {
    version: number;
  };
  const joined = await api.call(`${parentPath}/fleets`, admin, "PUT", {
    version: parentVersion,
    fleetIds: [fleetId, partnerId],
  });
  expect(joined.status).toBe(200);
  expect(await joined.json()).toMatchObject({ fleetId, fleetIds: [fleetId, partnerId] });
  expect(
    (
      await api.call(`${parentPath}/fleets`, admin, "PUT", {
        version: parentVersion,
        fleetIds: [fleetId],
      })
    ).status,
  ).toBe(409);
  const asPartner = () => agentToken(partnerKey, audience);
  expect(await (await api.call("/api/v1/fleet-checkouts", await asPartner())).json()).toEqual({
    repositories: [repository, additional],
  });

  await checkFleetRotation(api, admin, own.id, [
    { id: fleetId, slug: "keys", token: () => agentToken(key, audience) },
    { id: partnerId, slug: "checkout-partner", token: asPartner },
  ]);

  const catalogue = `/api/v1/initiatives/${child.id}/repositories`;
  const { version: catalogueVersion } = (await (await api.call(catalogue, admin)).json()) as {
    version: number;
  };
  const standalone = "example/initiative-only";
  expect(
    (
      await api.call(catalogue, admin, "PUT", {
        version: catalogueVersion,
        repository: standalone,
        fleetCheckoutEnabled: true,
      })
    ).status,
  ).toBe(200);
  expect(await (await desired()).json()).toEqual({
    repositories: [repository, additional, standalone].sort(),
  });
  const checkoutDraft = (await (await api.call(own.endpoint, admin)).json()) as {
    version: number;
  };
  expect(
    (
      await api.call(catalogue, admin, "PUT", {
        version: catalogueVersion + 1,
        repository,
        fleetCheckoutEnabled: false,
      })
    ).status,
  ).toBe(200);
  expect(
    (await api.call(own.enable, admin, "PUT", payload(checkoutDraft, [repository]))).status,
  ).toBe(409);

  const event = {
    id: crypto.randomUUID(),
    kind: "repository.checkout",
    outcome: "failed",
    subject: standalone,
    summary: "GitHub denied read access.",
  };
  expect((await api.call("/api/v1/fleet-activity", admin, "POST", event)).status).toBe(403);
  for (const summary of [event.summary, "Duplicate report"]) {
    expect(
      (await api.call("/api/v1/fleet-activity", await asPartner(), "POST", { ...event, summary }))
        .status,
    ).toBe(204);
  }
  expect(
    (
      await api.call("/api/v1/fleet-activity", await asPartner(), "POST", {
        ...event,
        id: crypto.randomUUID(),
        outcome: "waiting",
      })
    ).status,
  ).toBe(204);
  const activity = `/api/v1/fleets/${partnerId}/activity`;
  expect((await api.call(activity, member)).status).toBe(403);
  expect((await api.call(activity, await agentToken(key, audience))).status).toBe(403);
  expect(
    await (
      await api.call(`${activity}?outcome=failed&subject=${encodeURIComponent(standalone)}`, admin)
    ).json(),
  ).toMatchObject({
    items: [{ ...event, actorId: partnerUser }],
    nextCursor: null,
  });
  const page = (await (await api.call(`${activity}?limit=1`, admin)).json()) as {
    items: { id: string }[];
    nextCursor: string;
  };
  const older = (await (
    await api.call(`${activity}?limit=1&cursor=${encodeURIComponent(page.nextCursor)}`, admin)
  ).json()) as { items: { id: string }[]; nextCursor: string | null };
  expect(older.items).toHaveLength(1);
  expect(older.items[0]?.id).not.toBe(page.items[0]?.id);
  expect(older.nextCursor).toBeNull();

  // Any of the fleet's agents reports for its own fleet, recorded as itself.
  const captain = await api.call("/api/v1/agents", admin, "POST", {
    name: "Partner-captain",
    rank: "captain",
    fleet: "checkout-partner",
    ship: "Partner checkout ship",
    defaultModel: "example-model",
    serviceTokenClientId: crypto.randomUUID(),
  });
  expect(captain.status).toBe(201);
  const { userId: captainUser } = (await captain.json()) as { userId: string };
  const captainKey = agentKey("p256");
  expect(
    (
      await api.call(`/api/v1/agents/${captainUser}/credentials`, admin, "POST", {
        certificate: captainKey.certificate,
        scopes: ["api"],
      })
    ).status,
  ).toBe(201);
  const checkedOut = {
    id: crypto.randomUUID(),
    kind: "repository.checkout",
    outcome: "ready",
    subject: standalone,
    summary: "Checked out for the captain and its crew.",
  };
  expect(
    (
      await api.call(
        "/api/v1/fleet-activity",
        await agentToken(captainKey, audience),
        "POST",
        checkedOut,
      )
    ).status,
  ).toBe(204);
  expect(
    (
      await api.call(
        "/api/v1/fleet-activity",
        await agentToken(captainKey, audience),
        "POST",
        checkedOut,
      )
    ).status,
  ).toBe(204);
  expect(
    (
      await api.call("/api/v1/fleet-activity", await asPartner(), "POST", {
        ...checkedOut,
        summary: "Another agent's report with the same ID.",
      })
    ).status,
  ).toBe(409);
  expect(await (await api.call(`${activity}?outcome=ready`, admin)).json()).toMatchObject({
    items: [{ ...checkedOut, actorId: captainUser, actorName: "Partner-captain" }],
    nextCursor: null,
  });
  const { version: afterEnable } = (await (await api.call(catalogue, admin)).json()) as {
    version: number;
  };
  expect(
    (
      await api.call(
        `${catalogue}?version=${afterEnable}&repository=${encodeURIComponent(standalone)}`,
        admin,
        "DELETE",
      )
    ).status,
  ).toBe(200);
  const bothEnabled = (await (await api.call(own.endpoint, admin)).json()) as { version: number };
  expect((await api.call(own.enable, admin, "PUT", payload(bothEnabled, []))).status).toBe(200);
  expect(await (await desired()).json()).toEqual({ repositories: [] });
}

test("SQLite signed fleet checkouts use the same repository and fleet policy", async () => {
  const database = await isolatedSqliteDatabase();
  let api: Awaited<ReturnType<typeof startApi>> | undefined;
  try {
    const tenant = await entraTenant();
    const adminRole = "Subspace.Admin";
    api = await startApi(
      undefined,
      {
        ...tenant.env,
        NODE_ENV: "production",
        DATABASE_BACKEND: "sqlite",
        SQLITE_DATABASE_PATH: database.path,
        ENTRA_ADMIN_ROLE: adminRole,
        AGENT_TOKEN_AUDIENCE: audience,
      },
      tenant.fetchRemote,
    );
    const admin = await tenant.sign(crypto.randomUUID(), { roles: [adminRole] });
    const member = await tenant.sign(crypto.randomUUID());
    expect((await api.call("/api/v1/me", member)).status).toBe(200);
    expect(
      (
        await api.call("/api/v1/fleets", admin, "POST", {
          name: "Example fleet",
          slug: "keys",
          ircHost: "irc.example.com",
          ircPort: 6697,
          ircTls: true,
        })
      ).status,
    ).toBe(201);
    const registration = await api.call("/api/v1/agents", admin, "POST", {
      name: "Checkout-admiral",
      rank: "rearAdmiral",
      fleet: "keys",
      defaultModel: "example-model",
      serviceTokenClientId: crypto.randomUUID(),
    });
    expect(registration.status).toBe(201);
    const { userId } = (await registration.json()) as { userId: string };
    const key = agentKey("ed25519");
    expect(
      (
        await api.call(`/api/v1/agents/${userId}/credentials`, admin, "POST", {
          certificate: key.certificate,
          scopes: ["api"],
        })
      ).status,
    ).toBe(201);

    await checkFleetCheckout(api, admin, member, key);
  } finally {
    await api?.close();
    await database.drop();
  }
}, 60_000);

describe.skipIf(!testDatabase)("agent tokens on the main listener", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let tenant: Awaited<ReturnType<typeof entraTenant>>;
  let api: Awaited<ReturnType<typeof startApi>>;
  let unconfigured: Awaited<ReturnType<typeof startApi>>;
  let admin: string;
  let member: string;
  const adminRole = "Subspace.Admin";
  let wholeBlobReads = 0;
  const ranges: [number, number][] = [];

  beforeAll(async () => {
    database = await isolatedDatabase("agent_keys");
    tenant = await entraTenant();
    const env = { ...tenant.env, NODE_ENV: "production", ENTRA_ADMIN_ROLE: adminRole };
    const blobs = new Map<string, Uint8Array>();
    const getBlob = async (id: string) => {
      const bytes = blobs.get(id);
      if (!bytes) throw new Error("Upload bytes missing");
      return bytes;
    };
    api = await startApi(
      database.url,
      {
        ...env,
        AGENT_TOKEN_AUDIENCE: audience,
        IRC_CREDENTIAL_SECRET: "an example credential secret of at least 32 bytes",
        IRC_AUTH_SERVERS: "irc.example.com:6697",
      },
      tenant.fetchRemote,
      {
        put: async (id, bytes) => {
          blobs.set(id, bytes);
          return "written";
        },
        get: async (id) => {
          wholeBlobReads++;
          return getBlob(id);
        },
        range: async (id, offset, length) => {
          ranges.push([offset, length]);
          return (await getBlob(id)).subarray(offset, offset + length);
        },
        delete: async (id) => {
          blobs.delete(id);
        },
      },
    );
    unconfigured = await startApi(database.url, env, tenant.fetchRemote);
    admin = await tenant.sign(crypto.randomUUID(), {
      given_name: "Kerensa",
      family_name: "Doble",
      roles: [adminRole],
    });
    member = await tenant.sign(crypto.randomUUID(), { given_name: "Morwen" });
    expect((await api.call("/api/v1/me", member)).status).toBe(200);
    const fleet = await api.call("/api/v1/fleets", admin, "POST", {
      name: "Example fleet",
      slug: "keys",
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
    });
    expect(fleet.status).toBe(201);
  });
  afterAll(async () => {
    await api?.close();
    await unconfigured?.close();
    await database?.drop();
  });

  let agents = 0;
  /** A rear admiral registered by the administrator, with an IRC nick. */
  const registerAgent = async () => {
    const name = `Keyed-${++agents}`;
    const response = await api.call("/api/v1/agents", admin, "POST", {
      name,
      rank: "rearAdmiral",
      fleet: "keys",
      defaultModel: "example-model",
      serviceTokenClientId: crypto.randomUUID(),
      ircNick: name,
    });
    expect(response.status).toBe(201);
    return (await response.json()) as { userId: string; name: string; version: number };
  };
  const addKey = async (agentId: string, key: AgentKey, scopes = ["api"], label?: string) => {
    const response = await api.call(`/api/v1/agents/${agentId}/credentials`, admin, "POST", {
      certificate: key.certificate,
      scopes,
      ...(label ? { label } : {}),
    });
    expect(response.status).toBe(201);
    return (await response.json()) as { id: string; fingerprint: string };
  };
  const keyedAgent = async (kind: "ed25519" | "p256" = "ed25519", scopes = ["api"]) => {
    const agent = await registerAgent();
    const key = agentKey(kind);
    const credential = await addKey(agent.userId, key, scopes);
    return { agent, key, credential };
  };
  const me = async (token: string, server = api) => {
    const response = await server.call("/api/v1/me", token);
    return { status: response.status, response, body: await response.json() };
  };
  const mcp = (token: string, method: string, params?: unknown) =>
    api.call("/mcp", token, "POST", { jsonrpc: "2.0", id: 1, method, params });

  test("fleet checkouts are opt-in, versioned and scoped to the project's inherited fleet", async () => {
    const { key } = await keyedAgent();
    await checkFleetCheckout(api, admin, member, key);
  }, 60_000);

  test("initiative daily activity and writes use signed fleet and project scope", async () => {
    const { agent, key } = await keyedAgent("p256");
    const { id: fleetId } = (await (await api.call("/api/v1/fleets/keys", admin)).json()) as {
      id: string;
    };
    const { userId: ownerId } = (await me(admin)).body as { userId: string };
    const createInitiative = async (name: string, parentId?: string) => {
      const response = await api.call("/api/v1/initiatives", admin, "POST", {
        name,
        ownerId,
        parentId,
      });
      expect(response.status).toBe(201);
      return (await response.json()) as { id: string };
    };
    const parent = await createInitiative("Reporting parent");
    const child = await createInitiative("Reporting child", parent.id);
    const unrelated = await createInitiative("Unrelated initiative");
    expect(
      (await api.call(`/api/v1/initiatives/${parent.id}/fleet`, admin, "PUT", { fleetId })).status,
    ).toBe(200);
    const createProject = async (key: string, initiativeId?: string) => {
      const response = await api.call("/api/v1/projects", admin, "POST", {
        key,
        name: key,
        leadId: ownerId,
        initiativeId,
      });
      expect(response.status).toBe(201);
      return (await response.json()) as { id: string };
    };
    const project = await createProject("REPORT", child.id);
    const outsideProject = await createProject("OUTSIDE", unrelated.id);
    const unplacedProject = await createProject("UNPLACED");
    const db = database.client;
    const { rows } = await db.query<{ organisation_id: string }>(
      "SELECT organisation_id FROM projects WHERE id=$1",
      [project.id],
    );
    const org = rows[0]!.organisation_id;
    for (const [id, repo] of [
      [project.id, "example/local"],
      [unplacedProject.id, "example/local"],
      [project.id, "example/shared"],
      [outsideProject.id, "example/shared"],
    ])
      await db.query(
        "INSERT INTO project_repositories(organisation_id, project_id, repository) VALUES($1,$2,$3)",
        [org, id, repo],
      );
    for (const repo of ["example/local", "example/shared", "example/unlinked", "example/legacy"]) {
      await db.query(
        "INSERT INTO github_pull_requests(organisation_id, repository, number, title, state, is_draft, head_branch, base_branch, github_updated_at, last_observed_at) VALUES($1,$2,7,'Recent work','merged',false,'test','main',$3,$3)",
        [org, repo, "2026-07-01T04:00:00Z"],
      );
    }
    // A row that already existed before activity tracking may be read again with the same version.
    await db.query(
      "INSERT INTO project_repositories(organisation_id, project_id, repository) VALUES($1,$2,'example/legacy')",
      [org, project.id],
    );
    await db.query(
      "DELETE FROM github_pull_request_activity WHERE organisation_id=$1 AND pull_request_id IN (SELECT id FROM github_pull_requests WHERE organisation_id=$1 AND repository='example/legacy')",
      [org],
    );
    await db.query(
      "UPDATE github_pull_requests SET github_updated_at = github_updated_at, last_observed_at = $1 WHERE organisation_id=$2 AND repository='example/legacy'",
      ["2026-07-01T04:30:00Z", org],
    );
    const titlePrefix = "A".repeat(199);
    const revisedTitle = titlePrefix + "😀";
    await db.query(
      "UPDATE github_pull_requests SET title = $1, last_observed_at = $2 WHERE organisation_id=$3 AND repository='example/local'",
      [revisedTitle, "2026-07-01T04:15:00Z", org],
    );
    await db.query(
      "UPDATE github_pull_requests SET github_updated_at = $1, last_observed_at = $1, title = 'Later work' WHERE organisation_id=$2 AND repository='example/local'",
      ["2026-07-01T10:00:00Z", org],
    );
    const decision = await db.query<{ id: string }>(
      `INSERT INTO project_decisions(organisation_id, identifier, project_id, recorded_by_id,
        title, decided_on, decision, made_by_type, updated_at, version)
       VALUES($1,'REPORT-DEC-1',$2,$3,'Later decision','2026-07-01','Proceed','agent','2026-07-02T03:00:00Z',2)
       RETURNING id`,
      [org, project.id, agent.userId],
    );
    await db.query(
      `INSERT INTO project_decision_revisions(organisation_id, decision_id, number, snapshot, saved_at, saved_by, changed_fields)
       VALUES($1,$2,1,'{"title":"Initial decision","status":"proposed"}','2026-07-01T03:00:00Z','{}','[]'),
             ($1,$2,2,'{"title":"Later decision","status":"proposed"}','2026-07-02T03:00:00Z','{}','["title"]')`,
      [org, decision.rows[0]!.id],
    );
    const activity = `/api/v1/fleets/${fleetId}/initiative-daily-update-activity?from=2026-06-30T08:30:00Z&through=2026-07-01T08:30:00Z`;
    const callSigned = async (path: string, method?: "PUT", body?: unknown) =>
      api.call(path, await agentToken(key, audience), method, body);
    expect((await api.call(activity, admin)).status).toBe(403);
    const active = await callSigned(activity);
    expect(active.status).toBe(200);
    expect(await active.json()).toMatchObject({
      items: [
        {
          initiativeId: child.id,
          evidence: [
            {
              kind: "pullRequest",
              reference: "https://github.com/example/local/pull/7",
              title: revisedTitle,
            },
            {
              kind: "decision",
              reference: "REPORT-DEC-1",
              title: "Initial decision",
            },
          ],
        },
      ],
      nextAfter: null,
    });

    const feed = `/api/v1/initiatives/${child.id}/daily-updates`;
    const date = "2026-07-01";
    const window = {
      from: "2026-06-30T08:30:00Z",
      through: "2026-07-01T08:30:00Z",
      timeZone: "Europe/London",
    };
    expect((await api.call(`${feed}/${date}`, admin, "PUT", window)).status).toBe(403);
    expect(
      (await callSigned(`/api/v1/initiatives/${unrelated.id}/daily-updates/${date}`, "PUT", window))
        .status,
    ).toBe(403);
    expect((await callSigned(`${feed}/2026-07-02`, "PUT", window)).status).toBe(400);
    const now = Date.now();
    const cutoff = new Date(now + 60 * 60_000).toISOString();
    await db.query(
      "INSERT INTO github_pull_requests(organisation_id, repository, number, title, state, is_draft, head_branch, base_branch, github_updated_at, last_observed_at) VALUES($1,'example/local',8,'Work before the cutoff','open',false,'test','main',$2,$2)",
      [org, new Date(now).toISOString()],
    );
    const from = new Date(now - 60_000).toISOString();
    const earlyActivity = await callSigned(
      `/api/v1/fleets/${fleetId}/initiative-daily-update-activity?${new URLSearchParams({ from, through: cutoff })}`,
    );
    expect(earlyActivity.status).toBe(503);
    const future = await callSigned(`${feed}/${cutoff.slice(0, 10)}`, "PUT", {
      from,
      through: cutoff,
      timeZone: "UTC",
    });
    expect(future.status).toBe(503);
    expect(await (await api.call(feed, admin)).json()).toEqual({ items: [], nextBefore: null });

    const first = await callSigned(`${feed}/${date}`, "PUT", window);
    expect(first.status).toBe(200);
    const saved = (await first.json()) as { body: string };
    expect(saved.body).toContain(` · ${titlePrefix} (merged)`);
    expect(saved).toMatchObject({
      initiativeId: child.id,
      reportDate: date,
      authorId: agent.userId,
      body: expect.stringContaining("example/local"),
    });
    expect(await (await callSigned(`${feed}/${date}`, "PUT", window)).json()).toEqual(saved);
    expect(
      (
        await callSigned(`${feed}/2026-06-30`, "PUT", {
          from: "2026-06-29T08:30:00Z",
          through: "2026-06-30T08:30:00Z",
          timeZone: window.timeZone,
        })
      ).status,
    ).toBe(204);
    expect(await (await api.call(`${feed}?from=${date}&through=${date}`, admin)).json()).toEqual({
      items: [saved],
      nextBefore: null,
    });
  });

  test("an officer reads a shared chat file with its own API identity", async () => {
    const { key } = await keyedAgent();
    const file = "A shared plan";
    const upload = await api.call("/api/v1/chat/uploads", member, "POST", {
      uploadId: crypto.randomUUID(),
      fileName: "plan.txt",
      contentType: "text/plain",
      base64: Buffer.from(file).toString("base64"),
    });
    expect(upload.status).toBe(201);
    const { reference } = (await upload.json()) as { reference: string };
    const metadata = await api.call(
      `/api/v1/chat/uploads/${reference}`,
      await agentToken(key, audience),
    );
    expect(metadata.status).toBe(200);
    const bytes = await api.call(
      `/api/v1/chat/uploads/${reference}/content`,
      await agentToken(key, audience),
    );
    expect(await bytes.text()).toBe(file);
    for (const offset of [0, 2]) {
      const response = await mcp(await agentToken(key, audience), "tools/call", {
        name: "subspace_read_chat_upload",
        arguments: { reference, offset },
      });
      expect(response.status).toBe(200);
      const { result } = await response.json();
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        fileName: "plan.txt",
        reference,
        offset,
        nextOffset: null,
        ...(offset
          ? { base64: Buffer.from(file.slice(offset)).toString("base64") }
          : { text: file }),
      });
    }
  });

  test("an officer pages a chat upload in bounded byte ranges", async () => {
    const { key } = await keyedAgent();
    const first = "a".repeat(32_768);
    const last = "tail";
    const upload = await api.call("/api/v1/chat/uploads", member, "POST", {
      uploadId: crypto.randomUUID(),
      fileName: "report.txt",
      contentType: "text/plain",
      base64: Buffer.from(first + last).toString("base64"),
    });
    expect(upload.status).toBe(201);
    const { reference } = (await upload.json()) as { reference: string };
    const wholeBefore = wholeBlobReads;
    const rangesBefore = ranges.length;
    const page = async (offset: number) => {
      const response = await mcp(await agentToken(key, audience), "tools/call", {
        name: "subspace_read_chat_upload",
        arguments: { reference, offset },
      });
      expect(response.status).toBe(200);
      return (await response.json()).result;
    };
    for (const [offset, text, nextOffset] of [
      [0, first, first.length],
      [first.length, last, null],
    ] as const) {
      const result = await page(offset);
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({ offset, nextOffset });
      expect(Buffer.from(result.structuredContent.base64, "base64").toString()).toBe(text);
    }
    expect((await page(first.length + last.length + 1)).isError).toBe(true);
    expect(wholeBlobReads).toBe(wholeBefore);
    expect(ranges.slice(rangesBefore)).toEqual([
      [0, first.length],
      [first.length, last.length],
    ]);
  });

  test("an agent with a freshly generated Ed25519 or P-256 key is that agent in production", async () => {
    for (const kind of ["ed25519", "p256"] as const) {
      const { agent, key, credential } = await keyedAgent(kind);
      expect(credential.fingerprint).toBe(key.fingerprint);
      // Minted as a client would: header alg, typ and kid; claims iss, sub, aud, iat, exp, jti.
      const iat = Math.floor(Date.now() / 1000);
      const token = await new SignJWT({
        iss: "subspace-agent",
        sub: key.fingerprint,
        aud: audience,
        iat,
        exp: iat + 300,
        jti: crypto.randomUUID(),
      })
        .setProtectedHeader({
          alg: kind === "ed25519" ? "EdDSA" : "ES256",
          typ: "subspace-agent+jwt",
          kid: key.fingerprint,
        })
        .sign(key.privateKey);
      const read = await me(token);
      expect(read.status).toBe(200);
      expect(read.response.headers.get("cache-control")).toBe("private, no-store");
      expect(read.body).toMatchObject({
        userId: agent.userId,
        kind: "agent",
        agentName: agent.name,
        agentRank: "rearAdmiral",
        fleet: "keys",
        isAdmin: false,
      });
      const tools = await mcp(await agentToken(key, audience), "tools/list");
      expect(tools.status).toBe(200);
      expect(((await tools.json()).result.tools as unknown[]).length).toBeGreaterThan(0);
    }
  });

  test("a signed rear admiral can file without setting dispatch in another fleet's project", async () => {
    const { key } = await keyedAgent();
    const foreignFleet = await api.call("/api/v1/fleets", admin, "POST", {
      name: "Foreign monitoring fleet",
      slug: "different-keys",
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
    });
    expect(foreignFleet.status).toBe(201);
    const { id: fleetId } = (await foreignFleet.json()) as { id: string };
    const { body: owner } = await me(admin);
    const initiative = await api.call("/api/v1/initiatives", admin, "POST", {
      name: "Website monitoring",
      ownerId: owner.userId,
    });
    expect(initiative.status).toBe(201);
    const { id: initiativeId } = (await initiative.json()) as { id: string };
    expect(
      (await api.call(`/api/v1/initiatives/${initiativeId}/fleet`, admin, "PUT", { fleetId }))
        .status,
    ).toBe(200);
    const project = await api.call("/api/v1/projects", admin, "POST", {
      name: "Website production",
      key: "WEB",
    });
    expect(project.status).toBe(201);
    const { id: projectId, version } = (await project.json()) as { id: string; version: number };
    expect(
      (
        await api.call(`/api/v1/projects/${projectId}/initiative`, admin, "PUT", {
          version,
          initiativeId,
        })
      ).status,
    ).toBe(200);
    const tracker = await api.call("/api/v1/issues", admin, "POST", {
      projectId,
      type: "tracker",
      title: "Website production failures",
      summary: "Group findings from read-only monitoring.",
    });
    expect(tracker.status).toBe(201);
    const { id: parentId } = (await tracker.json()) as { id: string };
    const finding = {
      projectId,
      parentId,
      idempotencyKey: "monitoring:website:fixture",
      title: "Example finding",
      summary: "Investigate the website error.",
    };
    const file = (body: typeof finding & { readyForAgents?: boolean }) =>
      agentToken(key, audience).then((token) =>
        api.call("/api/v1/issues/idempotent", token, "POST", body),
      );
    expect((await file({ ...finding, readyForAgents: false })).status).toBe(403);
    const filed = await file(finding);
    expect(filed.status).toBe(201);
    const issue = (await filed.json()) as { id: string };
    expect(issue).toMatchObject({ parentId, readyForAgents: false, version: 1 });
    const replay = await file({ ...finding, readyForAgents: true });
    expect(replay.status).toBe(201);
    expect(await replay.json()).toMatchObject({ id: issue.id, readyForAgents: false, version: 1 });
  });

  test("a token is accepted once: a replayed jti is refused, on this or any instance", async () => {
    const { key } = await keyedAgent();
    const token = await agentToken(key, audience);
    expect((await me(token)).status).toBe(200);
    expect((await me(token)).status).toBe(401);
    const second = await startApi(
      database.url,
      { ...tenant.env, NODE_ENV: "production", AGENT_TOKEN_AUDIENCE: audience },
      tenant.fetchRemote,
    );
    try {
      expect((await me(token, second)).status).toBe(401);
      const fresh = await agentToken(key, audience);
      expect((await me(fresh, second)).status).toBe(200);
      expect((await me(fresh)).status).toBe(401);
    } finally {
      await second.close();
    }
    // The same jti from another credential is another token.
    const other = await keyedAgent();
    const jti = crypto.randomUUID();
    expect((await me(await agentToken(key, audience, { claims: { jti } }))).status).toBe(200);
    expect((await me(await agentToken(other.key, audience, { claims: { jti } }))).status).toBe(200);
  });

  test("each refusal: key, times, lifetime, audience, typ, alg, kid, subject, issuer", async () => {
    const { key } = await keyedAgent("ed25519");
    const p256 = await keyedAgent("p256");
    const stranger = agentKey("ed25519");
    const now = Math.floor(Date.now() / 1000);
    const unsigned = (header: object, claims: object) =>
      `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(
        JSON.stringify(claims),
      ).toString("base64url")}.`;
    const refusals: Record<string, string | Promise<string>> = {
      "wrong key": agentToken(key, audience, { signWith: stranger.privateKey }),
      expired: agentToken(key, audience, { issuedAt: now - 400 }),
      "too long a lifetime": agentToken(key, audience, { lifetime: 301 }),
      "no lifetime": agentToken(key, audience, { lifetime: 0 }),
      "issued in the future": agentToken(key, audience, { issuedAt: now + 120, lifetime: 60 }),
      "wrong audience": agentToken(key, "https://other.example.com"),
      "audience with a path": agentToken(key, `${audience}/`),
      "audience in an array": agentToken(key, audience, { claims: { aud: [audience] } }),
      "typ JWT": agentToken(key, audience, { header: { typ: "JWT" } }),
      "typ in another case": agentToken(key, audience, { header: { typ: "Subspace-Agent+JWT" } }),
      "no typ": agentToken(key, audience, { header: { typ: undefined } }),
      "alg HS256 keyed by the certificate": agentToken(key, audience, {
        header: { alg: "HS256" },
        signWith: new TextEncoder().encode(key.certificate),
      }),
      "alg none": unsigned(
        { alg: "none", typ: agentTokenType, kid: key.fingerprint },
        {
          iss: "subspace-agent",
          sub: key.fingerprint,
          aud: audience,
          iat: now,
          exp: now + 60,
          jti: crypto.randomUUID(),
        },
      ),
      "alg ES256 for an Ed25519 key": agentToken(p256.key, audience, {
        header: { kid: key.fingerprint },
        claims: { sub: key.fingerprint },
      }),
      "alg EdDSA for a P-256 key": agentToken(key, audience, {
        header: { kid: p256.key.fingerprint },
        claims: { sub: p256.key.fingerprint },
      }),
      "unknown fingerprint": agentToken(stranger, audience),
      "kid not a fingerprint": agentToken(key, audience, { header: { kid: "agent" } }),
      "subject not the fingerprint": agentToken(key, audience, {
        claims: { sub: p256.key.fingerprint },
      }),
      "no jti": agentToken(key, audience, { claims: { jti: undefined } }),
      "another issuer": agentToken(key, audience, { claims: { iss: "subspace-dev" } }),
    };
    for (const [reason, token] of Object.entries(refusals)) {
      const response = await me(await token);
      expect([reason, response.status]).toEqual([reason, 401]);
    }
    // The fingerprint compares as hex in either case; the key itself is unchanged.
    const upper = await agentToken(key, audience, {
      header: { kid: key.fingerprint.toUpperCase() },
    });
    expect((await me(upper)).status).toBe(200);
    expect((await me(await agentToken(key, audience))).status).toBe(200);
  });

  test("agent tokens are refused when AGENT_TOKEN_AUDIENCE is not set", async () => {
    const { key } = await keyedAgent();
    const response = await me(await agentToken(key, audience), unconfigured);
    expect(response.status).toBe(401);
  });

  test("a revoked credential is refused and the agent's other credential still works", async () => {
    const { agent, key, credential } = await keyedAgent();
    const spare = agentKey("p256");
    await addKey(agent.userId, spare, ["api", "irc"], "spare");
    expect((await me(await agentToken(spare, audience))).status).toBe(200);
    const revoked = await api.call(
      `/api/v1/agents/${agent.userId}/credentials/${credential.id}`,
      admin,
      "DELETE",
    );
    expect(revoked.status).toBe(200);
    expect((await revoked.json()).revokedAt).toEqual(expect.any(String));
    expect((await me(await agentToken(key, audience))).status).toBe(401);
    expect((await me(await agentToken(spare, audience))).status).toBe(200);
    // Revoking again changes nothing; the record is kept.
    const again = await api.call(
      `/api/v1/agents/${agent.userId}/credentials/${credential.id}`,
      admin,
      "DELETE",
    );
    expect(again.status).toBe(200);
    const list = await (await api.call(`/api/v1/agents/${agent.userId}/credentials`, admin)).json();
    expect(list.items.map((item: { fingerprint: string }) => item.fingerprint).sort()).toEqual(
      [key.fingerprint, spare.fingerprint].sort(),
    );
    expect(list.items.find((item: { label: string }) => item.label === "spare")).toMatchObject({
      scopes: ["api", "irc"],
      algorithm: "ES256",
      revokedAt: null,
      lastUsedAt: expect.any(String),
      createdByUserId: expect.any(String),
    });
    // A revoked key cannot be registered again, here or to another agent.
    const readd = await api.call(`/api/v1/agents/${agent.userId}/credentials`, admin, "POST", {
      certificate: key.certificate,
      scopes: ["api"],
    });
    expect(readd.status).toBe(409);
  });

  test("moving an agent to another fleet revokes its keys; other edits keep them", async () => {
    const { agent, key, credential } = await keyedAgent();
    const spare = agentKey("p256");
    await addKey(agent.userId, spare, ["api", "irc"]);
    const current = await (await api.call(`/api/v1/agents/${agent.userId}`, admin)).json();
    const edit = (fields: Record<string, unknown>, version: number) =>
      api.call(`/api/v1/agents/${agent.userId}`, admin, "PUT", {
        name: current.name,
        rank: current.rank,
        fleet: current.fleet,
        defaultModel: current.defaultModel,
        serviceTokenClientId: current.serviceTokenClientId,
        ircNick: current.ircNick,
        ...fields,
        version,
      });
    // An edit within the fleet keeps every key.
    const kept = await edit({ defaultModel: "another-model" }, current.version);
    expect(kept.status).toBe(200);
    expect((await me(await agentToken(key, audience))).status).toBe(200);
    const fleet = await api.call("/api/v1/fleets", admin, "POST", {
      name: "Other fleet",
      slug: `other-${agents}`,
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
    });
    expect(fleet.status).toBe(201);
    const other = await fleet.json();
    const moved = await edit({ fleet: other.slug }, (await kept.json()).version);
    expect(moved.status).toBe(200);
    expect((await moved.json()).fleetId).toBe(other.id);
    // The previous fleet's gateway can no longer act as the agent in its new fleet.
    expect((await me(await agentToken(key, audience))).status).toBe(401);
    expect((await me(await agentToken(spare, audience))).status).toBe(401);
    const list = await (await api.call(`/api/v1/agents/${agent.userId}/credentials`, admin)).json();
    const adminId = (await (await api.call("/api/v1/me", admin)).json()).userId;
    for (const item of list.items)
      expect(item).toMatchObject({ revokedAt: expect.any(String), revokedByUserId: adminId });
    const audit = await database.client.query(
      "SELECT changes FROM audit_logs WHERE action = 'agentCredentialRevoked' AND entity_id = $1",
      [credential.id],
    );
    expect(audit.rows.map((row) => row.changes)).toEqual([
      expect.objectContaining({
        agentId: agent.userId,
        reason: "fleetChanged",
        toFleetId: other.id,
      }),
    ]);
    // A fresh key, registered in the new fleet, works.
    const fresh = agentKey();
    await addKey(agent.userId, fresh);
    expect((await me(await agentToken(fresh, audience))).body.fleetId).toBe(other.id);
  });

  test("a deactivated agent is refused with 403, and a credential without api is refused", async () => {
    const { agent, key } = await keyedAgent();
    const deactivate = await api.call(
      `/api/v1/agents/${agent.userId}/deactivate`,
      admin,
      "POST",
      {},
    );
    expect(deactivate.status).toBe(200);
    const refused = await me(await agentToken(key, audience));
    expect(refused.status).toBe(403);
    expect(refused.body.detail).toBe(
      `Agent '${agent.name}' is deactivated. Ask a human to reactivate it.`,
    );
    await api.call(`/api/v1/agents/${agent.userId}/reactivate`, admin, "POST", {});
    expect((await me(await agentToken(key, audience))).status).toBe(200);

    const ircOnly = await keyedAgent("ed25519", ["irc"]);
    expect((await me(await agentToken(ircOnly.key, audience))).status).toBe(401);
  });

  test("an agent token never reaches an administrator route or MCP tool", async () => {
    const { agent, key } = await keyedAgent();
    const token = () => agentToken(key, audience);
    const fleet = await api.call("/api/v1/fleets", await token(), "POST", {
      name: "Rogue fleet",
      slug: "rogue",
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
    });
    expect(fleet.status).toBe(403);
    const register = await api.call("/api/v1/agents", await token(), "POST", {
      name: "Rogue",
      rank: "captain",
      fleet: "keys",
      ship: "Example",
      defaultModel: "example-model",
      serviceTokenClientId: crypto.randomUUID(),
    });
    expect(register.status).toBe(403);
    const credentials = await api.call(`/api/v1/agents/${agent.userId}/credentials`, await token());
    expect(credentials.status).toBe(403);
    const add = await api.call(
      `/api/v1/agents/${agent.userId}/credentials`,
      await token(),
      "POST",
      {
        certificate: agentKey().certificate,
        scopes: ["api"],
      },
    );
    expect(add.status).toBe(403);
    const tool = await mcp(await token(), "tools/call", {
      name: "subspace_create_fleet",
      arguments: {
        fleet: {
          name: "Rogue fleet",
          slug: "rogue",
          ircHost: "irc.example.com",
          ircPort: 6697,
          ircTls: true,
        },
      },
    });
    expect(tool.status).toBe(200);
    const result = (await tool.json()).result;
    expect(result.isError).toBe(true);
    expect(result.structuredContent.status).toBe(403);
  });

  test("an agent gets an IRC credential only with the irc scope", async () => {
    const server = { host: "irc.example.com", port: 6697 };
    const apiOnly = await keyedAgent("ed25519", ["api"]);
    const refused = await api.call(
      "/api/v1/me/irc-credential",
      await agentToken(apiOnly.key, audience),
      "POST",
      server,
    );
    expect(refused.status).toBe(403);
    const both = await keyedAgent("p256", ["api", "irc"]);
    const issued = await api.call(
      "/api/v1/me/irc-credential",
      await agentToken(both.key, audience),
      "POST",
      server,
    );
    expect(issued.status).toBe(200);
    const body = await issued.json();
    expect(body.account).toBe(both.agent.name);
    // Bound to the key credential that asked for it.
    expect(body.password).toMatch(/^sirc2\./u);
  });

  test("administrators manage credentials; certificates are read strictly; others are refused", async () => {
    const agent = await registerAgent();
    const path = `/api/v1/agents/${agent.userId}/credentials`;
    const add = (body: unknown, token = admin) => api.call(path, token, "POST", body);
    const key = agentKey();
    expect((await add({ certificate: key.certificate, scopes: ["api"] }, member)).status).toBe(403);
    expect((await api.call(path, member)).status).toBe(403);
    for (const body of [
      { certificate: agentKey("rsa").certificate, scopes: ["api"] },
      { certificate: agentKey("p384").certificate, scopes: ["api"] },
      { certificate: "not a certificate", scopes: ["api"] },
      { certificate: key.certificate, scopes: [] },
      { certificate: key.certificate, scopes: ["api", "api"] },
      { certificate: key.certificate, scopes: ["admin"] },
      { certificate: key.certificate },
      { certificate: key.certificate, scopes: ["api"], agentId: crypto.randomUUID() },
    ]) {
      const response = await add(body);
      expect([JSON.stringify(body).slice(0, 60), response.status]).toEqual([
        JSON.stringify(body).slice(0, 60),
        400,
      ]);
    }
    const rsa = await (
      await add({ certificate: agentKey("rsa").certificate, scopes: ["api"] })
    ).json();
    expect(rsa.errors).toEqual({
      certificate: ["Use a certificate with an Ed25519 or ECDSA P-256 key."],
    });
    const created = await add({
      certificate: key.certificate,
      scopes: ["irc", "api"],
      label: "vm",
    });
    expect(created.status).toBe(201);
    const credential = await created.json();
    expect(credential).toMatchObject({
      agentId: agent.userId,
      fingerprint: key.fingerprint,
      algorithm: "EdDSA",
      scopes: ["api", "irc"],
      label: "vm",
      certificate: key.certificate,
      lastUsedAt: null,
      revokedAt: null,
    });
    // The same certificate again, for this agent or another, is refused.
    expect((await add({ certificate: key.certificate, scopes: ["api"] })).status).toBe(409);
    const other = await registerAgent();
    expect(
      (
        await api.call(`/api/v1/agents/${other.userId}/credentials`, admin, "POST", {
          certificate: key.certificate,
          scopes: ["api"],
        })
      ).status,
    ).toBe(409);
    // A person is not an agent, and an unknown ID or credential is not found.
    const person = await (await api.call("/api/v1/me", member)).json();
    expect((await api.call(`/api/v1/agents/${person.userId}/credentials`, admin)).status).toBe(404);
    expect(
      (await api.call(`/api/v1/agents/${crypto.randomUUID()}/credentials`, admin)).status,
    ).toBe(404);
    expect(
      (
        await api.call(
          `${path.replace(agent.userId, other.userId)}/${credential.id}`,
          admin,
          "DELETE",
        )
      ).status,
    ).toBe(404);

    const audit = await database.client.query(
      "SELECT action, entity_id, changes FROM audit_logs WHERE entity_id = $1 ORDER BY occurred_at",
      [credential.id],
    );
    expect(audit.rows.map((row) => row.action)).toEqual(["agentCredentialAdded"]);
    expect(JSON.stringify(audit.rows)).not.toContain("BEGIN CERTIFICATE");
    await api.call(`${path}/${credential.id}`, admin, "DELETE");
    const after = await database.client.query(
      "SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY occurred_at",
      [credential.id],
    );
    expect(after.rows.map((row) => row.action)).toEqual([
      "agentCredentialAdded",
      "agentCredentialRevoked",
    ]);
  });

  test("a certificate active in another organisation cannot be registered here", async () => {
    const key = agentKey();
    const [{ id: org }] = (
      await database.client.query(
        "INSERT INTO organisations (provider, external_id) VALUES ('dev', 'elsewhere-keys') RETURNING id",
      )
    ).rows;
    const [{ id: owner }] = (
      await database.client.query(
        "INSERT INTO users (organisation_id, subject, display_name, role) VALUES ($1, 'owner@example.com', 'Owner', 'admin') RETURNING id",
        [org],
      )
    ).rows;
    const [{ id: elsewhere }] = (
      await database.client.query(
        `INSERT INTO users (organisation_id, subject, display_name, agent_rank, agent_fleet, agent_model, registered_by_id)
         VALUES ($1, 'agent@example.com', 'Elsewhere', 'crew', 'alpha', 'example-model', $2) RETURNING id`,
        [org, owner],
      )
    ).rows;
    const parsed = await parseCertificate(key.certificate);
    if (!parsed.ok) throw new Error("The test certificate did not parse.");
    await database.client.query(
      `INSERT INTO agent_credentials (organisation_id, user_id, fingerprint, algorithm, certificate, public_key, scopes)
       VALUES ($1, $2, $3, 'EdDSA', $4, $5, '{api}')`,
      [org, elsewhere, key.fingerprint, parsed.certificate.pem, parsed.certificate.publicKey],
    );
    const agent = await registerAgent();
    const response = await api.call(`/api/v1/agents/${agent.userId}/credentials`, admin, "POST", {
      certificate: key.certificate,
      scopes: ["api"],
    });
    expect(response.status).toBe(409);
    // Its token is never this organisation's agent's; and an organisation whose identity provider
    // this deployment does not accept is not served at all.
    expect((await me(await agentToken(key, audience))).status).toBe(401);
    await database.client.query("UPDATE organisations SET provider = 'entra' WHERE id = $1", [org]);
    const read = await me(await agentToken(key, audience));
    expect(read.status).toBe(200);
    expect(read.body.userId).toBe(elsewhere);
  });

  test("accepted tokens are recorded until shortly after they expire, then purged", async () => {
    const { credential, key } = await keyedAgent();
    const jti = crypto.randomUUID();
    expect((await me(await agentToken(key, audience, { claims: { jti } }))).status).toBe(200);
    const recorded = await database.client.query(
      "SELECT expires_at FROM agent_token_ids WHERE credential_id = $1 AND jti = $2",
      [credential.id, jti],
    );
    expect(recorded.rows).toHaveLength(1);
    const expires = (recorded.rows[0].expires_at as Date).valueOf();
    expect(expires).toBeGreaterThan(Date.now() + 290_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 306_000);
    await database.client.query(
      "INSERT INTO agent_token_ids (credential_id, jti, expires_at) VALUES ($1, 'old', now() - interval '6 minutes'), ($1, 'recent', now() - interval '1 minute')",
      [credential.id],
    );
    await Effect.runPromise(
      purgeAgentTokenIds.pipe(Effect.provide(databaseLayer(database.url, 2))),
    );
    const left = await database.client.query(
      "SELECT jti FROM agent_token_ids WHERE credential_id = $1 ORDER BY jti",
      [credential.id],
    );
    expect(left.rows.map((row) => row.jti)).toEqual([jti, "recent"].sort());
  });
});
