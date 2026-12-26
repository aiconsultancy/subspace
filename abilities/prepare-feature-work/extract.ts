import type { BriefGap, PrepareFeatureWork } from "./contract.ts";

type Extract = (typeof PrepareFeatureWork.contract.output.Type)["extracts"][number];

/** Keep explicit statements with their sources. Never choose between conflicting requirements. */
export function briefText(gaps: (typeof BriefGap.Type)[]) {
  const extracts: Extract[] = [];
  const claims = new Map<string, boolean>();
  const add = (path: string, input: string, kind: Extract["kind"] = "context", comment = false) => {
    let fence = "";
    let excluded = 0;
    let level = 0;
    let skip = false;
    const onlyQuestions = kind === "question";
    let truncated = input.length > 10_000;
    for (const raw of input.slice(0, 10_000).split(/\r?\n/u)) {
      let text = raw
        .trim()
        .replace(/^(?:[-*+] |\d+[.)] )?(?:\[[xX ]\] )?/u, "")
        .trim();
      if (!text || text.startsWith("**On behalf of ")) continue;
      const marker = /^(`{3,}|~{3,})/u.exec(text)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker.startsWith(fence)) fence = "";
        continue;
      }
      if (fence) continue;
      const depth = /^(#+)\s/u.exec(text)?.[1].length ?? 0;
      if (excluded && (!depth || depth > excluded)) continue;
      excluded = 0;
      if (/^#+\s*(background|non[- ]goals|examples?)\b/iu.test(text)) {
        excluded = depth;
        continue;
      }
      if (comment && !text.endsWith("?")) continue;
      const heading =
        /^(?:#+\s*)?\**(acceptance criteria|acceptance|definition of done|open questions?|requirements?|specification)\**\s*(?::\**\s*(.*))?$/iu.exec(
          text,
        );
      if (heading) {
        level = depth;
        skip = false;
        kind = /^(acceptance|definition)/iu.test(heading[1])
          ? "acceptance"
          : /^open/iu.test(heading[1])
            ? "question"
            : "requirement";
        text = heading[2]?.trim() ?? "";
        if (!text) continue;
      } else if (text.startsWith("#")) {
        if (!level || depth <= level || /^#+\s*(background|non[- ]goals|examples?)\b/iu.test(text))
          skip = true;
        continue;
      }
      if (skip) continue;
      if (extracts.length >= 60) {
        truncated = true;
        break;
      }
      if (text.length > 500) truncated = true;
      text = text.slice(0, 500);
      const category =
        onlyQuestions || text.endsWith("?")
          ? "question"
          : kind === "context" && /\b(must|shall|should)\b/iu.test(text)
            ? "requirement"
            : kind;
      extracts.push({ path, text, kind: category });
      // Only exact positive vs negative modal pairs can be flagged mechanically.
      const claim = /^(.*?\b(?:must|shall|should))\s+(not\s+)?(.+)$/u.exec(text.toLowerCase());
      if (category !== "question" && claim) {
        const key = claim[1] + " " + claim[3].replace(/[.!]$/u, "");
        const negative = !!claim[2];
        if (claims.has(key) && claims.get(key) !== negative)
          gaps.push({ path, reason: "conflictingRequirement" });
        claims.set(key, negative);
      }
    }
    if (truncated) gaps.push({ path, reason: "textLimit" });
  };
  const lines = (kind: Extract["kind"]) => [
    ...new Set(extracts.filter((e) => e.kind === kind).map((e) => e.text)),
  ];
  return { add, extracts, lines };
}
