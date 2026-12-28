/**
 * The real IRC image, `../subspace-irc`, for `pnpm check:irc`: Vitest's
 * global setup builds it, starts it on a free loopback port and removes it
 * when the tests end. Needs Docker.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    readonly ircAddress: string;
  }
}

const image = "subspace-irc:check";

const docker = (...args: readonly string[]) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();

const accounts = ["mira", "tavi"].map((name) => ({
  name,
  password: `${name}-password`,
}));

const channels = ["#ops", "#design"].map((name) => ({
  name,
  topic: "Work in progress",
}));

export function setup(project: TestProject) {
  const context = fileURLToPath(new URL("../../subspace-irc", import.meta.url));

  docker("build", "--quiet", "--tag", image, context);

  const container = docker(
    "run",
    "--detach",
    "--init",
    "--rm",
    "--publish=127.0.0.1::8097",
    "--env=IRC_ENABLE_WS=true",
    "--env=IRC_OPER_NAME=operator",
    "--env=IRC_OPER_PASSWORD=operator-password",
    `--env=IRC_ACCOUNTS_JSON=${JSON.stringify(accounts)}`,
    `--env=IRC_CHANNELS_JSON=${JSON.stringify(channels)}`,
    image,
  );

  project.provide("ircAddress", `ws://${docker("port", container, "8097")}`);

  return () => {
    docker("rm", "--force", container);
  };
}
