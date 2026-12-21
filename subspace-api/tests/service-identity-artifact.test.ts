/**
 * What the API image ships has no way to turn service identities on: that needs proof this release
 * cannot validate (the README's "Enabling service identities, and rolling back"). This reads every
 * file the Dockerfile copies into the image and checks that each write of the switch turns it off,
 * and that nothing names an activation.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..");

/** The paths the image's `api` stage copies from this project, as the Dockerfile names them. */
function shippedPaths() {
  const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
  const stage = dockerfile.slice(dockerfile.indexOf(" AS api\n"));
  return [...stage.matchAll(/^COPY (?!--from)(.+) \S+$/gmu)].flatMap((copy) =>
    copy[1]!.split(/\s+/u),
  );
}

function filesUnder(path: string): string[] {
  const full = join(root, path);
  if (!statSync(full).isDirectory()) return [path];
  return readdirSync(full).flatMap((entry) => filesUnder(join(path, entry)));
}

const shipped = () =>
  shippedPaths()
    .flatMap(filesUnder)
    .filter((path) => /\.(ts|sql|json)$/u.test(path) && !path.endsWith("snapshot.json"))
    .map((path) => ({
      path: relative(root, join(root, path)),
      text: readFileSync(join(root, path), "utf8"),
    }));

describe("the shipped API has no activation operation", () => {
  test("the image copies the sources, scripts, migrations and package.json", () => {
    expect(shippedPaths()).toEqual(
      expect.arrayContaining(["src", "scripts", "drizzle", "drizzle-sqlite", "package.json"]),
    );
    expect(shipped().length).toBeGreaterThan(100);
  });

  test("nothing shipped names an activation", () => {
    const named = shipped()
      .filter(({ text }) => /enableServiceIdentities|serviceIdentitiesEnabled/u.test(text))
      .map(({ path }) => path);
    expect(named).toEqual([]);
  });

  test("every write of the switch in shipped code turns it off", () => {
    const writes = shipped().flatMap(({ path, text }) =>
      [
        ...text.matchAll(
          /\.(update|insert)\(serviceIdentitySwitch\)[^;]*?\.(set|values)\(\{([^}]*)\}/gu,
        ),
        ...text.matchAll(/(UPDATE|INSERT INTO)\s+["`]?service_identity_switch["`]?([^;]*)/giu),
      ].map((match) => ({ path, write: match[0] })),
    );
    expect(writes.length).toBeGreaterThanOrEqual(4);
    const activating = writes.filter(
      ({ write }) => !/enabled: false/u.test(write) && !/VALUES \(1, (false|0)\)/iu.test(write),
    );
    expect(activating).toEqual([]);
  });

  test("the command refuses enable before it reads any argument or database", () => {
    const script = readFileSync(join(root, "scripts/service-identities.ts"), "utf8");
    expect(script).toMatch(
      /if \(name === "enable"\) \{\n\s+console\.error\(refusedEnable\);\n\s+process\.exit\(2\);/u,
    );
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(
      Object.entries(pkg.scripts).filter(([, command]) =>
        /service-identities.*enable/u.test(command),
      ),
    ).toEqual([]);
  });
});
