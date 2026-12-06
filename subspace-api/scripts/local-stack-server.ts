// Root Compose only. Use the normal signed webhook endpoint for the bundled
// GitHub fixtures, with a private local key and no GitHub App or network calls.
import { readDevKey } from "../src/auth";
import { config } from "../src/config";
import { runCommand } from "../src/db/command";
import { localMember } from "../src/identity";
import { defaults, webhookKeyPath } from "./demo/settings";

const options = config();
if (options.dev && !options.workos && !options.entra && !options.github.organisationId) {
  const member = await runCommand(
    localMember(
      defaults.email,
      defaults.name,
      defaults.organisation,
      options.dev,
      options.reservedUsernames,
    ),
    options.database,
  );
  process.env.GITHUB_ORGANISATION_ID = member.organisationId;
  process.env.GITHUB_WEBHOOK_SECRET = (await readDevKey(webhookKeyPath)).toString("hex");
}

await import("../src/main");
