import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const source = join(import.meta.dir, "..");
const suco = join(source, "node_modules/suco/src/main.ts");
const reads = [
  "prepare-feature-work",
  "prepare-review",
  "check-project-health",
  "prepare-standup",
  "plan-initiative",
  "check-delivery-readiness",
  "prepare-fleet-briefing",
  "check-review-clearance",
  "prepare-issue-work",
  "read-subspace-issue",
  "find-subspace-issues",
  "find-subspace-projects",
  "find-subspace-decisions",
  "read-subspace-decision",
];
const writes = [
  "complete-issue",
  "coordinate-fleet",
  "collect-delivery-evidence",
  "comment-on-subspace-issue",
  "create-subspace-issue",
  "ensure-subspace-issue",
  "post-subspace-project-update",
  "propose-subspace-decision",
  "update-subspace-issue",
];
const names = [...reads, ...writes];
// Exercise an owner-qualified, pinned install outside either checkout.
function collection(home) {
  const repo = join(home, "hub/example/collection.git");
  for (const folder of [...names, "_subspace"])
    cpSync(join(source, folder), join(repo, "abilities", folder), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, SUCO_DATA: "memory" };
  const git = (...args) => {
    const p = Bun.spawnSync(["git", ...args], { cwd: repo, env });
    if (p.exitCode) throw new Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
  git("init", "-q");
  git("add", "abilities");
  git("-c", "user.name=Example", "-c", "user.email=user@example.test", "commit", "-qm", "fixture");
  writeFileSync(
    join(home, ".gitconfig"),
    '[url "' + home + '/hub/"]\n  insteadOf = https://github.com/\n',
  );
  const revision = "example/collection#" + git("rev-parse", "HEAD");
  async function cli(settings, ...args) {
    const p = Bun.spawn([process.execPath, "--no-install", "--no-env-file", suco, ...args], {
      cwd: home,
      env: { ...env, ...settings },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    if (code !== 0 && !stderr.trim().startsWith("{")) throw new Error(stderr);
    return JSON.parse(code === 0 ? stdout : stderr);
  }
  return { env, cli, revision };
}

export { source, suco, reads, names, collection };

export function marketplaceReceipts(source, { head, target, mergeBase }) {
  return ["thermo", "thermo-general", "thermo-test-suite"].map((requirement) => ({
    source,
    head,
    target,
    mergeBase,
    requirement,
    session: requirement,
    independent: true,
    verdict: "clear",
    openFindings: [],
    decisionsRecorded: true,
  }));
}
