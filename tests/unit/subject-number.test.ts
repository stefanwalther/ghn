import { describe, expect, test } from "vitest";
import {
  formatSubjectWithPrNumber,
  parsePullNumber,
  parseSubjectUrl,
} from "@/lib/subject-number";

describe("parseSubjectUrl", () => {
  test("parses GitHub and Enterprise pull request and issue URLs", () => {
    expect(
      parseSubjectUrl({
        subjectType: "PullRequest",
        sourceUrl: "https://github.com/stefanwalther/ghn/pull/42#discussion",
      })
    ).toEqual({
      owner: "stefanwalther",
      repo: "ghn",
      kind: "PullRequest",
      number: 42,
    });
    expect(
      parseSubjectUrl({
        subjectType: "PullRequest",
        sourceUrl: "https://github.enterprise.local/org/repo/pull/108/files?w=1",
      })
    ).toEqual({
      owner: "org",
      repo: "repo",
      kind: "PullRequest",
      number: 108,
    });
    expect(
      parseSubjectUrl({
        subjectType: "Issue",
        sourceUrl: "https://github.com/stefanwalther/ghn/issues/9/",
      })
    ).toEqual({
      owner: "stefanwalther",
      repo: "ghn",
      kind: "Issue",
      number: 9,
    });
  });

  test("returns null for non-matching, malformed, or non-positive URLs", () => {
    const invalid = [
      { subjectType: "Release", sourceUrl: "https://github.com/stefanwalther/ghn/releases/tag/v1.0.0" },
      { subjectType: "CheckSuite", sourceUrl: "https://github.com/stefanwalther/ghn" },
      { subjectType: null, sourceUrl: "https://github.com/stefanwalther/ghn/pull/1" },
      { subjectType: "PullRequest", sourceUrl: "" },
      { subjectType: "PullRequest", sourceUrl: null },
      { subjectType: "PullRequest", sourceUrl: "not-a-url" },
      { subjectType: "PullRequest", sourceUrl: "ftp://github.com/stefanwalther/ghn/pull/1" },
      { subjectType: "PullRequest", sourceUrl: "https://github.com/stefanwalther/ghn" },
      { subjectType: "PullRequest", sourceUrl: "https://github.com/stefanwalther/ghn/issues/1" },
      { subjectType: "Issue", sourceUrl: "https://github.com/stefanwalther/ghn/pull/1" },
      { subjectType: "PullRequest", sourceUrl: "https://github.com/stefanwalther/ghn/pull/0" },
    ];
    for (const input of invalid) {
      expect(parseSubjectUrl(input)).toBeNull();
    }
  });
});

describe("parsePullNumber", () => {
  test("extracts positive PR numbers and ignores non-PR notifications", () => {
    expect(
      parsePullNumber({
        subjectType: "PullRequest",
        sourceUrl: "https://github.com/stefanwalther/ghn/pull/179",
      })
    ).toBe(179);
    expect(
      parsePullNumber({
        subjectType: "Issue",
        sourceUrl: "https://github.com/stefanwalther/ghn/issues/178",
      })
    ).toBeNull();
    expect(
      parsePullNumber({
        subjectType: "PullRequest",
        sourceUrl: "https://github.com/stefanwalther/ghn",
      })
    ).toBeNull();
  });
});

describe("formatSubjectWithPrNumber", () => {
  test("appends the PR suffix to ordinary titles", () => {
    expect(
      formatSubjectWithPrNumber(
        "feat(inbox): show pull request number inline",
        179
      )
    ).toEqual({
      title: "feat(inbox): show pull request number inline",
      numberSuffix: "#179",
    });
  });

  test("lifts a matching trailing (#n) into the suffix without duplication", () => {
    expect(
      formatSubjectWithPrNumber(
        "chore(deps): bump postgres from 3.4.7 to 3.4.9 (#819)",
        819
      )
    ).toEqual({
      title: "chore(deps): bump postgres from 3.4.7 to 3.4.9",
      numberSuffix: "#819",
    });
  });

  test("preserves a trailing (#n) when it names a different PR", () => {
    expect(
      formatSubjectWithPrNumber('Revert "bump postgres (#819)"', 825)
    ).toEqual({
      title: 'Revert "bump postgres (#819)"',
      numberSuffix: "#825",
    });
  });

  test("omits a duplicate suffix when the PR number already appears in the title", () => {
    expect(formatSubjectWithPrNumber("PR #42 in repo-0", 42)).toEqual({
      title: "PR #42 in repo-0",
      numberSuffix: null,
    });
    expect(formatSubjectWithPrNumber("[#42] Fix redirect", 42)).toEqual({
      title: "[#42] Fix redirect",
      numberSuffix: null,
    });
  });

  test("does not confuse longer numbers or cross-repo refs with this PR number", () => {
    expect(formatSubjectWithPrNumber("Follow up on #420", 42)).toEqual({
      title: "Follow up on #420",
      numberSuffix: "#42",
    });
    expect(formatSubjectWithPrNumber("Sync with other#42", 42)).toEqual({
      title: "Sync with other#42",
      numberSuffix: "#42",
    });
  });

  test("never empties a title consisting solely of (#n) and passes through null PR numbers", () => {
    expect(formatSubjectWithPrNumber("(#42)", 42)).toEqual({
      title: "(#42)",
      numberSuffix: null,
    });
    expect(formatSubjectWithPrNumber("Fix flaky login redirect", null)).toEqual({
      title: "Fix flaky login redirect",
      numberSuffix: null,
    });
  });
});
