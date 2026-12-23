/** Build a Teams Files tab for a single deployment. No credentials enter the package. */
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { chromium } from "@playwright/test";
import JSZip from "jszip";

const text = { type: "string" } as const;

const options = {
  origin: text,
  "app-id": text,
  "client-id": text,
  developer: text,
  website: text,
  privacy: text,
  terms: text,
  version: text,
  output: text,
};

const favicon = readFileSync(
  new URL("../public/favicon.svg", import.meta.url),
  "utf8",
);

function required(name: string, value: string | undefined) {
  if (!value?.trim() || value !== value.trim() || /\p{Cc}/u.test(value)) {
    throw new Error(`Supply a non-empty --${name} value.`);
  }

  return value;
}

function guid(name: string, value: string | undefined) {
  const id = required(name, value);

  if (
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(id) ||
    /^[-0]+$/u.test(id)
  ) {
    throw new Error(`--${name} must be a non-empty UUID.`);
  }

  return id.toLowerCase();
}

function httpsUrl(name: string, value: string | undefined) {
  const raw = required(name, value);
  const url = new URL(raw);

  if (
    !/^https:\/\//iu.test(raw) ||
    url.username ||
    url.password ||
    url.hostname.includes("*") ||
    url.href.length > 2048
  ) {
    throw new Error(
      `--${name} must be an HTTPS URL without credentials or wildcards.`,
    );
  }

  return url;
}

function deployment(value: string | undefined) {
  const url = httpsUrl("origin", value);

  if (
    url.href !== `${url.origin}/` ||
    url.port ||
    !/^[a-z0-9.-]+$/u.test(url.hostname)
  ) {
    throw new Error(
      "Supply --origin as an HTTPS origin without a path, query or custom port.",
    );
  }

  return url;
}

function accent() {
  const fill = /<rect\b[^>]*\bfill="(#[\da-f]{6})"/iu.exec(favicon)?.[1];

  if (!fill) throw new Error("The favicon must have a solid background.");

  return fill;
}

export function packageSettings(args: string[]) {
  const { values } = parseArgs({ options, args });
  const site = deployment(values.origin);
  const client = guid("client-id", values["client-id"]);
  const developer = required("developer", values.developer);
  const version = values.version ?? "1.0.0";
  const output = required("output", values.output);

  if (Array.from(developer).length > 32)
    throw new Error("--developer allows up to 32 characters.");

  if (
    !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/u.test(version) ||
    version.length > 256
  )
    throw new Error("Supply --version as major.minor.patch.");

  if (!output.endsWith(".zip"))
    throw new Error("--output must be a .zip file.");

  const manifest = {
    $schema:
      "https://developer.microsoft.com/en-us/json-schemas/teams/v1.19/MicrosoftTeams.schema.json",
    manifestVersion: "1.19",
    version,
    id: guid("app-id", values["app-id"]),
    developer: {
      name: developer,
      websiteUrl: httpsUrl("website", values.website).href,
      privacyUrl: httpsUrl("privacy", values.privacy).href,
      termsOfUseUrl: httpsUrl("terms", values.terms).href,
    },
    name: { short: "Subspace Files", full: "Subspace project files" },
    description: {
      short: "Share project files from a Teams group chat.",
      full: "Add files to the linked Subspace project and share attachment references with the people in this group chat.",
    },
    icons: { color: "color.png", outline: "outline.png" },
    accentColor: accent(),
    configurableTabs: [
      {
        configurationUrl: `${site.origin}/teams-files.html?configure=true`,
        scopes: ["groupChat"],
      },
    ],
    validDomains: [site.hostname],
    permissions: ["identity"],
    webApplicationInfo: {
      id: client,
      resource: `api://${site.hostname}/${client}`,
    },
    authorization: {
      permissions: {
        resourceSpecific: [
          { name: "ChatSettings.Read.Chat", type: "Application" },
          { name: "ChatMember.Read.Chat", type: "Application" },
        ],
      },
    },
  };

  return { manifest, output };
}

// Render the existing symbol on an opaque tile and as a transparent monochrome outline.
async function icons(background: string) {
  const browser = await chromium.launch();

  try {
    const page = await browser.newPage();
    const symbol = favicon.replace(/<rect\b[^>]*\/>/u, "");

    const render = async (
      size: number,
      margin: number,
      svg: string,
      fill: string,
    ) => {
      await page.setViewportSize({ width: size, height: size });
      await page.setContent(
        `<style>body{margin:${margin}px;background:${fill}}svg{display:block;width:100%}</style>${svg}`,
      );

      return page.screenshot({ omitBackground: true });
    };

    const color = await render(192, 32, symbol, background);

    const outline = await render(
      32,
      0,
      symbol.replace(/stroke="[^"]+"/u, 'stroke="white"'),
      "transparent",
    );

    return { color, outline };
  } finally {
    await browser.close();
  }
}

export async function archive(
  manifest: ReturnType<typeof packageSettings>["manifest"],
  images: Awaited<ReturnType<typeof icons>>,
) {
  const zip = new JSZip();
  zip.file("manifest.json", JSON.stringify(manifest, null, 2));
  zip.file(manifest.icons.color, images.color);
  zip.file(manifest.icons.outline, images.outline);

  return zip.generateAsync({ type: "nodebuffer" });
}

if (import.meta.main) {
  const { manifest, output } = packageSettings(process.argv.slice(2));
  const content = await archive(manifest, await icons(manifest.accentColor));
  writeFileSync(output, content, { flag: "wx" });
}
