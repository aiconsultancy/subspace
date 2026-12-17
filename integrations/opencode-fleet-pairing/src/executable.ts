import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";

const prefixes = ["/opt/homebrew", "/usr/local", "/usr", "/opt/local", "/home/linuxbrew/.linuxbrew"];
const packages = prefixes.flatMap((prefix) => [
  join(prefix, "Cellar/opencode/"), join(prefix, "lib/node_modules/opencode-ai/"),
]);

// npm prepends project bins. Never let a relative, empty or project-specific
// PATH entry choose the client that receives the selected ship's password.
export function resolveClient(path: string, home = homedir()) {
  const root = realpathSync(home);
  const allowed = new Set([
    "/bin", ...prefixes.map((prefix) => join(prefix, "bin")),
    ...[".opencode/bin", ".local/bin", ".bun/bin", "bin"].map((dir) => join(root, dir)),
  ]);
  const dirs: string[] = [];
  for (const entry of path.split(delimiter)) {
    if (!isAbsolute(entry) || entry.split("/").includes("node_modules")) continue;
    try {
      const dir = realpathSync(entry);
      if (allowed.has(dir) && !dir.includes(delimiter)) dirs.push(dir);
    } catch {
      // Ignore missing or inaccessible PATH entries.
    }
  }
  for (const dir of dirs) {
    try {
      const executable = realpathSync(join(dir, "opencode"));
      if (!allowed.has(dirname(executable)) && !packages.some((prefix) => executable.startsWith(prefix))) continue;
      if (!statSync(executable).isFile()) continue;
      accessSync(executable, constants.X_OK);
      return { executable, path: dirs.join(delimiter) };
    } catch {
      // Missing, inaccessible or broken link. Try the next installation.
    }
  }
  throw new Error("Install OpenCode v2 in a standard bin directory on PATH before pairing.");
}
