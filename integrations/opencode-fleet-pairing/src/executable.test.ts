import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { resolveClient } from "./executable";

test("no client is selected when PATH is empty or contains only project bins", () => {
  const project = join(tmpdir(), "checkout");
  for (const path of ["", ".", ":bin:", project, join(project, "node_modules/.bin")]) {
    expect(() => resolveClient(path)).toThrow("before pairing");
  }
});

test("selects the first executable in a standard bin and resolves its link once", () => {
  const home = mkdtempSync(join(tmpdir(), "opencode-home-"));
  try {
    const dirs = ["bin", ".local/bin", ".opencode/bin"].map((dir) => join(home, dir));
    for (const dir of dirs) mkdirSync(dir, { recursive: true });
    const file = (dir: string) => join(dir, "opencode");
    writeFileSync(file(dirs[0]), "", { mode: 0o600 });
    const target = join(home, "client");
    writeFileSync(target, "", { mode: 0o700 });
    symlinkSync(target, file(dirs[1]));
    writeFileSync(file(dirs[2]), "", { mode: 0o700 });
    const path = ["", ".", join(home, "checkout/bin"), ...dirs, ""].join(delimiter);
    expect(resolveClient(path, home)).toEqual({
      executable: realpathSync(target), path: dirs.join(delimiter),
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
