/** A pull request link the evidence API accepts. */
export function issueEvidencePullRequestUrl(value: string) {
  const url = URL.parse(value);

  return url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !/[\s\p{Cc}]/u.test(value)
    ? url
    : null;
}

export const issueEvidenceCommitPattern = /^[0-9a-f]{7,64}$/iu;
