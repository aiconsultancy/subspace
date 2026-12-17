#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { delimiter, isAbsolute } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { connect } from "./terminal";

const { stdin, stderr } = process;

async function ask(prompt: string, hidden = false) {
  stderr.write(prompt);
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const reader = createInterface({ input: stdin, output: hidden ? muted : stderr, terminal: true });
  const controller = new AbortController();
  reader.once("SIGINT", () => controller.abort());
  reader.once("close", () => controller.abort());
  try {
    return await reader.question("", { signal: controller.signal });
  } finally {
    reader.close();
    if (hidden) stderr.write("\n");
  }
}

async function main(args: string[]) {
  const usage = "Usage: subspace-fleet [--session ID]\n";
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(usage);
    return 0;
  }
  if (args.length && !(args.length === 2 && args[0] === "--session" && /^[A-Za-z0-9][\w-]*$/.test(args[1]))) {
    stderr.write(usage);
    return 2;
  }
  if (process.platform === "win32") throw new Error("The fleet launcher needs macOS or Linux.");
  if (!stdin.isTTY || !stderr.isTTY) throw new Error("Run subspace-fleet in a terminal.");
  // npm exec prepends project-local bins. Do not send a fleet password to a
  // repository's own executable when looking for the user's OpenCode CLI.
  const path = (process.env.PATH ?? "").split(delimiter)
    .filter((dir) => isAbsolute(dir) && !dir.split(/[\\/]/).includes("node_modules"))
    .join(delimiter);
  const environment = { ...process.env, PATH: path };
  const options = { shell: false, windowsHide: true, env: environment };
  const version = spawnSync("opencode", ["--version"], { ...options, encoding: "utf8" });
  if (version.status !== 0 || !/^(?:opencode )?v?2\./i.test(version.stdout.trim())) {
    throw new Error("Install the OpenCode v2 CLI before pairing.");
  }
  return connect(ask, (argv, env) => {
    const child = spawnSync("opencode", argv, {
      ...options, stdio: "inherit", env: { ...environment, ...env },
    });
    if (child.error) throw new Error("Could not start OpenCode.");
    return child.status ?? 1;
  }, args[1]);
}

main(process.argv.slice(2)).then((status) => { process.exitCode = status; }, (error) => {
  stderr.write(error?.name === "AbortError" ? "Cancelled.\n" : `${error.message}\n`);
  process.exitCode = 1;
});
