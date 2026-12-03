import { Effect, Schema } from "effect";
import { defaultDevEmail, defaultDevName, defaultDevOrg, DevCredentials } from "../src/api";
import { mintDevToken, readDevKey } from "../src/auth";
import { config } from "../src/config";
import { runCommand } from "../src/db/command";
import { onBackend } from "../src/db/selected";
import { localMember } from "../src/identity";
import { existingDevTokenAllowedPostgres } from "../src/stores/dev-bootstrap/postgres";
import { existingDevTokenAllowedSqlite } from "../src/stores/dev-bootstrap/sqlite";

const options = config();
const { dev, database } = options;
if (!dev) throw new Error("Set AUTH_PROVIDERS=dev and ENABLE_DEV_AUTH=true to mint a local token.");

const credentials = Schema.decodeUnknownSync(DevCredentials)({
  email: process.argv[2] ?? defaultDevEmail,
  name: process.argv[4] ?? defaultDevName,
  organisation: process.argv[3] ?? defaultDevOrg,
});
const email = credentials.email!.toLowerCase();
const org = credentials.organisation!;
const key = await readDevKey(dev.keyPath);

const existingOnly = process.env.DEV_TOKEN_EXISTING_ONLY === "true";
const member = await runCommand(
  Effect.gen(function* () {
    // On an existing tracker, the installer must not add a person or organisation by mistake.
    if (existingOnly) {
      const allowed = yield* onBackend({
        postgres: (db) => existingDevTokenAllowedPostgres(db, org, email),
        sqlite: ({ db }) => existingDevTokenAllowedSqlite(db, org, email),
      });
      if (!allowed) return;
    }
    return yield* localMember(email, credentials.name!, org, dev, options.reservedUsernames, {
      name: process.argv[4],
      email,
    });
  }),
  database,
);
if (!member) {
  console.error(
    `The database has no member ${email} in development organisation ${org}, and DEV_TOKEN_EXISTING_ONLY=true forbids adding one.`,
  );
  process.exit(4);
}
if (!member.active) throw new Error("This membership is inactive.");
// Output is intentionally machine-readable for the caller. Redirect it into a
// private variable or store if you do not want it to appear in your terminal.
console.log(await mintDevToken(key, email, org));
