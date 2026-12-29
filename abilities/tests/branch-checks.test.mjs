import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suco } from "./collection.mjs";

test("branch checks run only for the previewed clean revision", () => {
  const home = mkdtempSync(join(tmpdir(), "branch-checks-"));
  const cwd = join(home, "repo");
  const env = { HOME: home, PATH: `${home}:${process.env.PATH}`, SUCO_DATA: "memory" };
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const name = "check-subspace-branch";
  const cli = (...args) => {
    const result = Bun.spawnSync([process.execPath, "--no-env-file", suco, ...args], { cwd, env });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return JSON.parse(result.stdout.toString());
  };
  const run = (input) => cli("run", name, "--input", JSON.stringify(input));
  try {
    mkdirSync(cwd);
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    cpSync(join(import.meta.dir, "../../.agents/abilities", name),
      join(cwd, ".agents/abilities", name), { recursive: true });
    writeFileSync(join(cwd, "prek.toml"), "");
    git("add", ".");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", base);
    git("switch", "-qc", "feat/check");
    cli("trust", name);
    expect(run({}).status).toBe("empty");
    writeFileSync(join(cwd, "README.md"), "change");
    git("add", ".");
    git("commit", "-qm", "change");
    const head = git("rev-parse", "HEAD");
    const approval = { base, head };
    const marker = join(home, "ran");
    writeFileSync(join(home, "prek"), `#!/bin/sh
echo "$*" >> "$HOME/ran"
test "$PRE_COMMIT_REMOTE_BRANCH" = refs/heads/feat/check || exit 2
exit "\${CODE:-0}"
`, { mode: 0o755 });
    expect(run({})).toMatchObject({ status: "preview", base, head, files: ["README.md"] });
    expect(run({ approval: { base, head: base } }).status).toBe("stale");
    writeFileSync(join(cwd, "extra"), "dirty");
    expect(run({ approval }).status).toBe("dirty");
    expect(existsSync(marker)).toBe(false);
    rmSync(join(cwd, "extra"));
    expect(run({ approval }).status).toBe("passed");
    expect(readFileSync(marker, "utf8").trim()).toBe(
      `run --stage pre-push --from-ref ${base} --to-ref ${head}`,
    );
    env.CODE = "1";
    expect(run({ approval }).status).toBe("failed");
    writeFileSync(join(home, "prek"), "#!/bin/sh\ntouch unexpected-output\n");
    expect(run({ approval }).status).toBe("stale");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
