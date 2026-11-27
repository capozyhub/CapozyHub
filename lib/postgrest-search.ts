// lib/postgrest-search.ts
//
// Safe free-text search terms for PostgREST `.or()` filters.
//
// A search term is interpolated into a filter string such as
//   email.ilike.%term%,first_name.ilike.%term%
// where `,` `(` `)` and `.` have meaning. The old fix stripped every character outside a small
// allow-list, which kept the filter safe but searched for something other than what the admin
// typed ("O'Brien" became "OBrien", "+233 24 ..." lost nothing but "Ama-Serwaa's" did).
//
// This quotes the value instead, as PostgREST documents: wrap it in double quotes and
// backslash-escape `"` and `\`. Everything inside the quotes is data, so any real name,
// email or phone can be searched as typed. LIKE wildcards in the term are escaped too, so
// a typed `%` or `_` matches itself instead of widening the search.

export const MAX_SEARCH_LENGTH = 60

export type SearchTerm = { ok: true; term: string | null } | { ok: false; error: string }

/**
 * Trims a raw search parameter. Empty means "no search". Too long, or containing control
 * characters, is refused (the caller should answer 400) rather than silently shortened or
 * altered, so the results always match what was typed.
 */
export function parseSearchTerm(raw: string | null | undefined): SearchTerm {
    const term = (raw ?? '').trim()
    if (!term) return { ok: true, term: null }
    if (term.length > MAX_SEARCH_LENGTH) return { ok: false, error: 'Search term is too long' }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(term)) return { ok: false, error: 'Invalid search term' }
    return { ok: true, term }
}

/** `column.ilike."%term%"` with the term escaped for both LIKE and the PostgREST filter syntax. */
export function ilikeContains(column: string, term: string): string {
    const likeEscaped = term.replace(/[\\%_]/g, (c) => `\\${c}`)
    const quoted = likeEscaped.replace(/[\\"]/g, (c) => `\\${c}`)
    return `${column}.ilike."%${quoted}%"`
}

/** Joins an ilike-contains condition per column into one `.or()` argument. */
export function orIlikeContains(columns: string[], term: string): string {
    return columns.map((c) => ilikeContains(c, term)).join(',')
}
