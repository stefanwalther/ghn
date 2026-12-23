/**
 * Canonical SQLite expression matching `isReleaseItem` in `lib/filters.ts`:
 * `reason = 'release'`, `subject_type = 'Release'`, a leading `v<digits>.<digits>`
 * version tag (case-insensitive, ignoring leading ASCII whitespace), or
 * `chore(main): release` anywhere in the subject (case-insensitive).
 *
 * Shared verbatim by `notifications_facets_idx` (`db/schema.ts`,
 * `db/ensure-schema.ts`) and `lib/notifications-query.ts` so SQLite resolves
 * facet aggregation directly from the covering expression index without table
 * row lookups.
 */
export const RELEASE_ITEM_SQL =
  "(CASE WHEN reason = 'release' OR subject_type = 'Release' OR (lower(ltrim(subject, ' ' || char(9, 10, 13))) GLOB 'v[0-9]*' AND ltrim(substr(lower(ltrim(subject, ' ' || char(9, 10, 13))), 2), '0123456789') GLOB '.[0-9]*') OR instr(lower(subject), 'chore(main): release') > 0 THEN 1 ELSE 0 END)";
