// Prints the code reviews that an issue's project has turned on, one `review:model` a line. The
// run-reviews command of the AICD skills marketplace calls it. A review in the project's own words is
// saved as a text file, and its line names that file.

import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { accessToken, apiRequest, loadSettings, TokenError } from "./subspace_token.mjs";

export function reviewLines(reviews, folder = () => mkdtempSync(join(tmpdir(), "subspace-reviews-"))) {
  let directory;
  return reviews.flatMap(({ name, models, instructions }, index) => {
    let review = name;
    // The command would take a name that is not a skill's for a file on this computer.
    if (instructions === null && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
      throw new TokenError(`${JSON.stringify(name)} is not the name of a ready-made review.`);
    }
    const unknown = models.find(model => !/^(?:opus|sol|[A-Za-z0-9][\w.-]*\/[^\s,]+)$/.test(model));
    if (unknown !== undefined) throw new TokenError(`${JSON.stringify(unknown)} is not a model that can review.`);
    if (instructions !== null) {
      directory ??= folder();
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      review = join(directory, `${index + 1}-${slug || "review"}.md`);
      writeFileSync(review, `# ${name}\n\n${instructions}\n`, { mode: 0o600 });
    }
    return models.map(model => `${review}:${model}`);
  });
}

async function main([issue, ...extra]) {
  if (!issue || extra.length) throw new TokenError("Usage: node subspace_reviews.mjs ISSUE");
  const settings = await loadSettings();
  // A paired device signs each request by itself.
  const read = async path => apiRequest(settings, "GET", path, { token: await accessToken(settings) });
  const { projectKey } = await read(`/issues/${encodeURIComponent(issue)}`);
  const { reviews } = await read(`/projects/${encodeURIComponent(projectKey)}/code-reviews`);
  if (!reviews.length) {
    throw new TokenError(`${projectKey} has no reviews turned on. Choose them in its settings, under Reviews.`);
  }
  console.log(reviewLines(reviews).join("\n"));
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`subspace_reviews: ${error instanceof TokenError ? error.message : error.stack}`);
    process.exitCode = 1;
  });
}
