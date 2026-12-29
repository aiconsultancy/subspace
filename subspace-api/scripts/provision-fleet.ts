import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { Schema } from "effect";
import { runCommand } from "../src/db/command";
import { databaseSelection } from "../src/db/settings";
import {
  FleetServicesSpec,
  InitialFleetGrants,
  StargateServiceSpec,
  validateFleetServices,
} from "../src/fleet-access-schema";
import {
  bootstrapFleetAccess,
  registerStargateRead,
  replaceFleetServices,
} from "../src/stores/fleet-access";
import { isUuid } from "../src/validation";
import { BootstrapRefused } from "../src/pairing-owner";
import { isProblem } from "../src/problems";
import { FleetProvisionSpec, provisionFleet, provisioningConfiguration } from "../src/provisioning";

const usage =
  "Usage: bun run --silent auth:provision-fleet [--services-for FLEET_UUID | --stargate-for FLEET_UUID | --bootstrap-access-for FLEET_UUID] [--file PATH]";
const maxInput = 64 * 1024;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

async function readInput(path?: string) {
  const file = path
    ? await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    : undefined;
  try {
    if (file) {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o077) !== 0)
        throw new Error("Not a private root-owned file");
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0;
    let input = "";
    for await (const chunk of file
      ? file.createReadStream({ autoClose: false })
      : Bun.stdin.stream()) {
      bytes += chunk.byteLength;
      if (bytes > maxInput) throw new Error("Input exceeds limit");
      input += decoder.decode(chunk, { stream: true });
    }
    return JSON.parse(input + decoder.decode()) as unknown;
  } finally {
    await file?.close();
  }
}

if (process.getuid?.() !== 0) fail("Run this command as root on the API host.");

const args = process.argv.slice(2);
const mode = args[0];
let fleetId: string | undefined;
if (mode === "--services-for" || mode === "--stargate-for" || mode === "--bootstrap-access-for") {
  [, fleetId] = args.splice(0, 2);
  if (!fleetId || !isUuid(fleetId)) fail(usage);
}
const [flag, path, ...extra] = args;
if (flag !== undefined && (flag !== "--file" || !path || extra.length > 0)) fail(usage);

const input = await readInput(path).catch(() =>
  fail(
    "Supply valid UTF-8 JSON, at most 64 KiB, from standard input or a private, root-owned regular file.",
  ),
);

function configure<A>(parse: () => A) {
  try {
    return parse();
  } catch (error) {
    return fail(error instanceof Error ? error.message : "The API configuration is not usable.");
  }
}

function fleetSpec() {
  try {
    return Schema.decodeUnknownSync(FleetProvisionSpec, { onExcessProperty: "error" })(input);
  } catch {
    return fail("Supply a valid fleet specification.");
  }
}

function fleetServices() {
  let services;
  try {
    services = Schema.decodeUnknownSync(FleetServicesSpec, { onExcessProperty: "error" })(input);
  } catch {
    return fail("Supply a valid fleet service catalogue.");
  }
  validateFleetServices(services);
  return services;
}

function fleetGrants() {
  try {
    return Schema.decodeUnknownSync(InitialFleetGrants, { onExcessProperty: "error" })(input);
  } catch {
    return fail("Supply valid initial fleet grants.");
  }
}

function fleetStargate() {
  try {
    return Schema.decodeUnknownSync(StargateServiceSpec, { onExcessProperty: "error" })(input);
  } catch {
    return fail("Supply a Stargate service with a canonical non-loopback HTTPS origin.");
  }
}

function fleetOperation(fleetId: string) {
  switch (mode) {
    case "--services-for":
      return replaceFleetServices(fleetId, configure(fleetServices));
    case "--stargate-for":
      return registerStargateRead(fleetId, fleetStargate().stargate);
    default:
      return bootstrapFleetAccess(fleetId, fleetGrants());
  }
}

try {
  const result = fleetId
    ? await runCommand(
        fleetOperation(fleetId),
        configure(() => databaseSelection(process.env)),
      )
    : await provisionInitialFleet();
  // This is the only place the plaintext grant leaves the process.
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  if (error instanceof BootstrapRefused) fail(error.message);
  if (
    isProblem(error) &&
    error.status < 500 &&
    "detail" in error &&
    typeof error.detail === "string"
  )
    fail(error.detail);
  fail(
    "The fleet could not be provisioned. Check the fleet specification, the database and its migrations.",
  );
}

function provisionInitialFleet() {
  const spec = fleetSpec();
  const configuration = configure(() => provisioningConfiguration(process.env));
  return runCommand(provisionFleet(spec, configuration.reserved), configuration.database);
}
