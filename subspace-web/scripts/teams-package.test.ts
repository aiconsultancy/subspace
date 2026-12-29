import JSZip from "jszip";
import { describe, expect, it } from "vitest";

import { archive, packageSettings } from "./teams-package.ts";

const appId = "11111111-1111-4111-8111-111111111111";
const clientId = "22222222-2222-4222-8222-222222222222";

const args = [
  "--origin",
  "https://tracker.example.com/",
  "--app-id",
  appId,
  "--client-id",
  clientId,
  "--developer",
  "Example",
  "--website",
  "https://example.com",
  "--privacy",
  "https://example.com/privacy",
  "--terms",
  "https://example.com/terms",
  "--output",
  "example.zip",
];

describe("Teams Files package", () => {
  it("restricts the configurable tab to the selected site and group chats", () => {
    const { manifest } = packageSettings(args);
    expect(manifest.id).toBe(appId);
    expect(manifest.manifestVersion).toBe("1.19");
    expect(manifest.version).toBe("1.0.0");
    expect(manifest.configurableTabs).toStrictEqual([
      {
        configurationUrl:
          "https://tracker.example.com/teams-files.html?configure=true",
        scopes: ["groupChat"],
      },
    ]);
    expect(manifest.validDomains).toStrictEqual(["tracker.example.com"]);
  });

  it("uses the dedicated Entra client and only the two chat permissions", () => {
    const { manifest } = packageSettings(args);
    expect(manifest.webApplicationInfo).toStrictEqual({
      id: clientId,
      resource: `api://tracker.example.com/${clientId}`,
    });
    expect(manifest.permissions).toStrictEqual(["identity"]);
    expect(manifest.authorization.permissions.resourceSpecific).toStrictEqual([
      { name: "ChatSettings.Read.Chat", type: "Application" },
      { name: "ChatMember.Read.Chat", type: "Application" },
    ]);
    expect(manifest.developer).toStrictEqual({
      name: "Example",
      websiteUrl: "https://example.com/",
      privacyUrl: "https://example.com/privacy",
      termsOfUseUrl: "https://example.com/terms",
    });
  });

  it("requires the deployment identifiers, developer details and destination", () => {
    for (let i = 0; i < args.length; i += 2) {
      const omitted = args.toSpliced(i, 2);
      expect(() => packageSettings(omitted)).toThrow("Supply a non-empty");
    }
  });

  it.each([
    ["--origin", "http://example.com"],
    ["--origin", "https://*.example.com"],
    ["--origin", "https://example.com/other"],
    ["--origin", "https://example.com?token=example"],
    ["--privacy", "https://user:password@example.com"],
    ["--terms", "http://example.com"],
    ["--website", "file:///website"],
    ["--developer", "   "],
    ["--developer", "x".repeat(33)],
    ["--app-id", "example"],
    ["--client-id", "00000000-0000-0000-0000-000000000000"],
    ["--version", "1.1"],
    ["--output", "file.json"],
  ])("rejects invalid %s value %s", (name, value) => {
    expect(() => packageSettings([...args, name, value])).toThrow(name);
  });

  it("puts the deployment manifest and both named icons at the ZIP root", async () => {
    const { manifest } = packageSettings([...args, "--version", "1.2.3"]);
    const images = { color: Buffer.from("tile"), outline: Buffer.from("mark") };

    const zip = await JSZip.loadAsync(await archive(manifest, images), {
      checkCRC32: true,
    });

    expect(Object.keys(zip.files).toSorted()).toStrictEqual([
      "color.png",
      "manifest.json",
      "outline.png",
    ]);
    await expect(zip.file("manifest.json")?.async("string")).resolves.toBe(
      JSON.stringify(manifest, null, 2),
    );
    expect(manifest.version).toBe("1.2.3");
    await expect(
      zip.file(manifest.icons.color)?.async("nodebuffer"),
    ).resolves.toStrictEqual(images.color);
    await expect(
      zip.file(manifest.icons.outline)?.async("nodebuffer"),
    ).resolves.toStrictEqual(images.outline);
  });
});
