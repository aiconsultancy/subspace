import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, normalize } from "node:path";

// npm prepends project bins. Never let a relative, empty or project-specific
// PATH entry choose the client that receives the selected ship's password.
export function resolveClient(path: string, home = homedir()) {
  const allowed = new Set([
    "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/opt/local/bin",
    dirname(process.execPath), join(home, ".opencode/bin"), join(home, ".local/bin"),
    join(home, ".bun/bin"), join(home, "bin"),
  ]);
  const dirs = path.split(delimiter).filter(isAbsolute).map((dir) => normalize(dir).replace(/\/$/, ""))
    .filter((dir) => allowed.has(dir) && !dir.split("/").includes("node_modules"));
  for (const dir of dirs) {
    try {
      const executable = realpathSync(join(dir, "opencode"));
      if (!statSync(executable).isFile()) continue;
      accessSync(executable, constants.X_OK);
      return { executable, path: dirs.join(delimiter) };
    } catch {
      // Missing, inaccessible or broken link. Try the next installation.
    }
  }
  throw new Error("Install OpenCode v2 in a standard bin directory on PATH before pairing.");
}
