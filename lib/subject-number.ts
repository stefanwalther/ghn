export interface ParsedSubjectUrl {
  owner: string;
  repo: string;
  kind: "PullRequest" | "Issue";
  number: number;
}

/**
 * Extracts GitHub repository coordinates and subject number from an HTML URL
 * when it matches the row's subject type. Works across github.com and
 * GitHub Enterprise hosts, and ignores trailing subpaths, queries, or hashes.
 */
export function parseSubjectUrl(input: {
  subjectType?: string | null;
  sourceUrl?: string | null;
}): ParsedSubjectUrl | null {
  if (input.subjectType !== "PullRequest" && input.subjectType !== "Issue") {
    return null;
  }
  if (!input.sourceUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(input.sourceUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/(pull|issues)\/(\d+)(?:\/|$)/);
  if (!match?.[1] || !match?.[2] || !match?.[3] || !match?.[4]) {
    return null;
  }
  const urlKind = match[3] === "pull" ? "PullRequest" : "Issue";
  if (urlKind !== input.subjectType) return null;
  const number = Number.parseInt(match[4], 10);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return {
    owner: match[1],
    repo: match[2],
    kind: input.subjectType,
    number,
  };
}

/** Extracts the positive PR number from a PullRequest notification's URL. */
export function parsePullNumber(input: {
  subjectType?: string | null;
  sourceUrl?: string | null;
}): number | null {
  if (input.subjectType !== "PullRequest") return null;
  const parsed = parseSubjectUrl(input);
  return parsed?.kind === "PullRequest" ? parsed.number : null;
}

export interface FormattedSubject {
  /** Subject text to display (with any matching trailing `(#n)` lifted out). */
  title: string;
  /** Formatted PR suffix such as `#142`, or null when none should be appended. */
  numberSuffix: string | null;
}

/**
 * Formats a notification subject alongside its optional PR number without
 * duplicating numbers that already appear in the title.
 *
 * When a squash-merge or Dependabot title ends with `(#142)` matching this PR,
 * the trailing tag is lifted out into `numberSuffix` so it renders in the
 * non-truncating mono slot instead of repeating as `(#142) #142` or clipping
 * off on narrow screens.
 */
export function formatSubjectWithPrNumber(
  subject: string,
  prNumber: number | null
): FormattedSubject {
  if (prNumber === null) {
    return { title: subject, numberSuffix: null };
  }
  const suffix = `#${prNumber}`;
  const trailingParens = new RegExp(`\\s*\\(#${prNumber}\\)\\s*$`);
  if (trailingParens.test(subject)) {
    const trimmed = subject.replace(trailingParens, "");
    if (trimmed.length > 0) {
      return { title: trimmed, numberSuffix: suffix };
    }
    return { title: subject, numberSuffix: null };
  }
  const alreadyMentioned = new RegExp(`(?:^|[^\\w#])#${prNumber}(?!\\d)`);
  if (alreadyMentioned.test(subject)) {
    return { title: subject, numberSuffix: null };
  }
  return { title: subject, numberSuffix: suffix };
}
