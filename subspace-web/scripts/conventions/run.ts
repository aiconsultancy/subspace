/**
 * Runs the source convention checks. `check` runs this; the build checks
 * in `check-dist.ts` run after the production and mock builds.
 */
import { checkApiTypes } from "./api-types.ts";
import { findCaseClashes } from "./case-clash.ts";
import { colourScope, findColourLiterals } from "./colours.ts";
import { findFocusOutlineGaps, focusScope } from "./focus.ts";
import { checkRouteFile, routeScope } from "./routes.ts";
import {
  filesMatching,
  formatFindings,
  projectFiles,
  readProjectFile,
} from "./shared.ts";

import type { Finding } from "./shared.ts";

interface Scope {
  readonly include: readonly string[];
  readonly exclude: readonly string[];
}

type FileCheck = (path: string, text: string) => Finding[];

function eachFile(paths: readonly string[], scope: Scope, check: FileCheck) {
  return filesMatching(paths, scope.include, scope.exclude).flatMap((path) =>
    check(path, readProjectFile(path)),
  );
}

const paths = projectFiles();

const findings = [
  ...findCaseClashes(paths),
  ...eachFile(paths, colourScope, findColourLiterals),
  ...eachFile(paths, focusScope, findFocusOutlineGaps),
  ...eachFile(paths, routeScope, (path, text) =>
    checkRouteFile(path, text, readProjectFile),
  ),
  ...checkApiTypes(),
];

if (findings.length > 0) {
  console.error(formatFindings(findings));
  process.exitCode = 1;
} else {
  console.log("Conventions: all checks pass.");
}
