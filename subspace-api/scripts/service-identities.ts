/**
 * The installation's service identity switch, for the deployment workflow, never an API route.
 * See "Enabling service identities, and rolling back" in the API README.
 */
import { runServiceSwitch } from "../src/service-switch";
import { disableServiceIdentities, serviceSwitchStatus } from "../src/stores/service-switch/policy";

const usage = `Use: service-identities.ts status | disable | enable

  status    print {"available", "enabled", "identities", "active", "activeKeys"} as JSON
  disable   turn service identities off, revoke every service key and deactivate every
            service identity, in one transaction; a retry records nothing new
  enable    refused in this release

Keep service identities off unless every older or unverified API listener is proven unable
to serve this database or its serving copies (replicas, restores), loopback included.
Missing or stale evidence means off. Retire (disable) before any incompatible listener can
start, and repeat verification after a restore or rebind. A database or snapshot restore
can bring back an enabled switch with active keys: check status, and disable, before
serving a restored database. See "Enabling service identities, and rolling back" in the
API README.`;

const refusedEnable = `service-identities enable is refused: service identities stay off until the deployment
supplies verified proof that no older or unverified API listener can serve this database, which
this release cannot yet validate. See "Enabling service identities, and rolling back" in the API
README.`;

const name = process.argv[2];
if (name === "enable") {
  console.error(refusedEnable);
  process.exit(2);
}
if (name !== "status" && name !== "disable") {
  console.error(usage);
  process.exit(2);
}

try {
  const result = await runServiceSwitch<unknown>(process.env, (store) =>
    name === "status" ? serviceSwitchStatus(store) : disableServiceIdentities(store, new Date()),
  );
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(
    `service-identities ${name} failed: ${error instanceof Error ? error.message : "see the database settings"}`,
  );
  process.exitCode = 1;
}
