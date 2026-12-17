import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import * as gui from "@opencode/plugin/gui";
import * as effect from "effect";

const app = mkdtempSync(join(tmpdir(), "subspace-opencode-"));
try {
  execFileSync("bash", ["../../subspace-desktop/scripts/bundle-opencode.sh", app, "0.16.0-test+capture"]);
  const dir = join(app, "Contents/Resources/subspace-fleet-opencode-pairing");
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  assert.equal(pkg.version, "0.16.0");
  assert.equal(pkg.name, "subspace-fleet-opencode-pairing");
  const entry = pkg.exports["./gui-experimental"];
  const code = readFileSync(join(dir, entry), "utf8");
  assert.equal(code, readFileSync(entry, "utf8"));

  // OpenCode's GUI host supplies the SDK and Effect in both processes.
  const modules = new Map([["@opencode/plugin/gui", gui], ["effect", effect]]);
  // Also check lazy imports such as the main process keyring dependency.
  for (const [, id] of code.matchAll(/(?:require|import)\(["'`]([^"'`]+)["'`]\)/g)) {
    assert.ok(id === "electron" || modules.has(id), `Unexpected bundle dependency ${id}`);
  }
  const module = { exports: {} };
  runInNewContext(code, {
    module, exports: module.exports,
    require(id) {
      assert.ok(modules.has(id), `Unexpected host module ${id}`);
      return modules.get(id);
    },
  });
  assert.ok(module.exports.default.main);
  assert.ok(module.exports.default.setup);

  // Run the same question helper with Node's real terminal line editor.
  // Read only what remains after the last erase-to-end-of-screen sequence.
  const helper = join(app, "question.mjs");
  execFileSync("bun", ["build", "src/question.ts", "--target=node", "--outfile", helper]);
  process.env.TERM = "xterm";
  const { ask } = await import(pathToFileURL(helper).href);
  for (const [label, typed, secret] of [
    ["Invite: ", "sample-invite", true],
    ["Connect to example.test? ", "y", false],
    ["1. Example\nSelect: ", "1", false],
  ]) {
    const input = new PassThrough();
    const screen = new PassThrough();
    let output = "";
    screen.setEncoding("utf8").on("data", (part) => { output += part; });
    const answer = ask(label, secret, input, screen);
    if (!secret) assert.ok(output.includes("\x1b[0J"), "expected terminal redraw");
    const line = stripVTControlCharacters(output.split("\x1b[0J").at(-1));
    assert.ok(line.includes(label.split("\n").at(-1)), "terminal cleared the question");
    input.write(typed + "\r");
    assert.equal(await answer, typed);
    if (secret) assert.ok(!output.includes(typed));
  }
} finally {
  rmSync(app, { recursive: true, force: true });
}

const cli = (...args) => spawnSync(process.execPath, ["dist/cli.js", ...args], { encoding: "utf8" });
assert.match(cli("--help").stdout, /Usage: subspace-fleet/);
assert.equal(cli("--session", "-h").status, 2);
assert.match(cli().stderr, /in a terminal/);
