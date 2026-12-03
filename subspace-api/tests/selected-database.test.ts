import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Effect, Redacted } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { generateKeyPair, SignJWT } from "jose";
import { agentTokenType, purgeAgentTokenIds, verifyKeyToken } from "../src/agent-keys";
import { agentTokenIssuer } from "../src/auth";
import { type Provider } from "../src/config";
import { databaseLayer } from "../src/db";
import { type SelectedDatabase } from "../src/db/selected";
import { sqliteRuntimeLayer } from "../src/db/sqlite-runtime";
import { findMember, findSignedInMember } from "../src/identity";
import { ircAuthenticatePath, ircAuthenticateRoute, mintIrcCredential } from "../src/irc";
import {
  providerOrganisationBindings,
  releaseProviderOrganisation,
  ReleaseRefused,
} from "../src/provider-organisations";
import { bootstrapOwner } from "../src/pairing-owner";
import { provisionMember } from "../src/registration";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

/**
 * The exported operations the API and host commands call, run through the selected database on
 * each backend. The same fictional sign-in, bootstrap, key token and IRC hook must give the same
 * answers.
 */

interface Harness {
  readonly run: <A, E>(effect: Effect.Effect<A, E, SelectedDatabase>) => Promise<A>;
  readonly close: () => Promise<void>;
}

async function sqliteHarness(): Promise<Harness> {
  const file = await isolatedSqliteDatabase();
  const layer = sqliteRuntimeLayer(file.path);
  return {
    run: (effect) => Effect.runPromise(Effect.scoped(effect.pipe(Effect.provide(layer)))),
    close: file.drop,
  };
}

async function postgresHarness(): Promise<Harness> {
  const database = await isolatedDatabase("selected_database");
  const layer = databaseLayer(database.url, 2);
  return {
    run: (effect) => Effect.runPromise(effect.pipe(Effect.provide(layer))),
    close: () => database.drop(),
  };
}

const tenant = "tenant.example.com";
const audience = "https://api.example.com";
const providers: ReadonlySet<Provider> = new Set(["entra"]);
const ircHost = "irc.example.com";
const hookToken = "hook-token-for-selected-database-tests";
const credentialSecret = Redacted.make("credential-secret-for-selected-database-tests");
const hookRoute = ircAuthenticateRoute(
  { token: Redacted.make(hookToken), provider: "entra", externalOrganisation: tenant },
  credentialSecret,
  [ircHost],
);

/** The hook's answer to one auth-script request: its status, and its JSON body. */
function ircAnswer(harness: Harness, body: unknown, bearer: string | undefined) {
  const request = new Request(`https://api.example.com${ircAuthenticatePath}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return harness
    .run(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* HttpRouter.toHttpEffect(hookRoute);
          return yield* handle.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(request),
            ),
          );
        }),
      ),
    )
    .then(async (response: HttpServerResponse.HttpServerResponse) => {
      const web = HttpServerResponse.toWeb(response);
      return { status: web.status, json: (await web.json()) as unknown };
    });
}

function cases(open: () => Promise<Harness>) {
  test("finds no member for an account nobody registered", async () => {
    const harness = await open();
    try {
      const found = await harness.run(
        findSignedInMember({ provider: "entra", externalOrganisation: tenant, subject: "nobody" }),
      );
      expect(found).toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  test("registers a person and finds them again by their account", async () => {
    const harness = await open();
    try {
      const identity = { provider: "entra" as const, externalOrganisation: tenant, subject: "ada" };
      const registered = await harness.run(
        provisionMember(identity, { displayName: "Ada Lovelace", email: null }, "member"),
      );
      const found = await harness.run(findMember(identity));
      expect(found?.id).toBe(registered.id);
      expect(found?.displayName).toBe("Ada Lovelace");
    } finally {
      await harness.close();
    }
  });

  test("bootstraps an owner and leaves no provider account linked", async () => {
    const harness = await open();
    try {
      const result = await harness.run(
        bootstrapOwner({
          externalOrganisation: "pairing-tenant",
          displayName: "Grace Hopper",
          email: null,
          lifetime: 600,
          reserved: new Set(),
        }),
      );
      expect(result.organisationCreated).toBe(true);
      expect(result.owner.displayName).toBe("Grace Hopper");
      expect(await harness.run(providerOrganisationBindings)).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test("refuses to release a provider organisation that does not exist", async () => {
    const harness = await open();
    try {
      await expect(
        harness.run(
          releaseProviderOrganisation(
            { provider: "pairing", externalId: "missing" },
            { provider: "entra", externalOrganisation: tenant },
          ),
        ),
      ).rejects.toBeInstanceOf(ReleaseRefused);
    } finally {
      await harness.close();
    }
  });

  test("refuses a key token whose credential is unknown", async () => {
    const harness = await open();
    try {
      const { privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519" });
      const fingerprint = "a".repeat(64);
      const token = await new SignJWT({})
        .setProtectedHeader({ alg: "EdDSA", typ: agentTokenType, kid: fingerprint })
        .setIssuer(agentTokenIssuer)
        .setSubject(fingerprint)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime("5m")
        .setJti(randomUUID())
        .sign(privateKey);
      const policy = { agentAudience: audience, deviceAudience: null, providers };
      await expect(harness.run(verifyKeyToken(token, policy))).rejects.toMatchObject({
        status: 401,
      });
    } finally {
      await harness.close();
    }
  });

  test("prunes expired token records without failing", async () => {
    const harness = await open();
    try {
      await harness.run(purgeAgentTokenIds);
    } finally {
      await harness.close();
    }
  });
}

function ircHookCases(open: () => Promise<Harness>) {
  test("accepts a member's IRC credential at the hook, which answers with the account", async () => {
    const harness = await open();
    try {
      const registered = await harness.run(
        provisionMember(
          { provider: "entra", externalOrganisation: tenant, subject: "linus" },
          { displayName: "Linus Torvalds", email: null },
          "member",
        ),
      );
      const { password } = mintIrcCredential(credentialSecret, registered.id, ircHost);
      const answer = await ircAnswer(
        harness,
        { accountName: registered.username, passphrase: password },
        hookToken,
      );
      expect(answer).toEqual({
        status: 200,
        json: { success: true, accountName: registered.username },
      });
    } finally {
      await harness.close();
    }
  });

  test("refuses a caller without the hook token", async () => {
    const harness = await open();
    try {
      const answer = await ircAnswer(harness, { passphrase: "sirc1.unused" }, "wrong-token");
      expect(answer.status).toBe(401);
    } finally {
      await harness.close();
    }
  });

  test("answers an unrecognised passphrase with a refusal, not an error", async () => {
    const harness = await open();
    try {
      const answer = await ircAnswer(harness, { passphrase: "sirc1.unused" }, hookToken);
      expect(answer).toEqual({ status: 200, json: { success: false } });
    } finally {
      await harness.close();
    }
  });
}

describe("selected database on SQLite", () => {
  cases(sqliteHarness);
  ircHookCases(sqliteHarness);
});

describe.skipIf(!testDatabase)("selected database on PostgreSQL", () => {
  cases(postgresHarness);
  ircHookCases(postgresHarness);
});
