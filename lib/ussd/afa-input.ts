/**
 * What a caller types for an AFA registration, turned into the values the website form sends.
 * Pure. The final check is still lib/afa-validation.ts (validateAfaRegistration), run by the
 * server when the order is priced, so nothing here is the last word.
 */
import { VALID_REGIONS, ageOn } from '@/lib/afa-validation'

export const AFA_REGIONS: readonly string[] = VALID_REGIONS

/** Everything the registration needs, as the website form stores it. */
export interface AfaForm {
    fullName: string
    idNumber: string
    /** YYYY-MM-DD */
    dob: string
    region: string
    location: string
}

type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string }

/** At least two words, letters and . ' - only, so nothing that reaches an admin page can carry markup. */
export function parseName(raw: string): Parsed<string> {
    const name = raw.trim().replace(/\s+/g, ' ')
    if (name.length < 3 || name.length > 100) return { ok: false, reason: 'name' }
    if (!/^[A-Za-z][A-Za-z.'-]*(?: [A-Za-z][A-Za-z.'-]*)+$/.test(name)) return { ok: false, reason: 'name' }
    return { ok: true, value: name }
}

/** GHA-123456789-0, typed with or without dashes or spaces. */
export function parseGhanaCard(raw: string): Parsed<string> {
    const m = raw.toUpperCase().replace(/[\s-]/g, '').match(/^GHA(\d{9})(\d)$/)
    return m ? { ok: true, value: `GHA-${m[1]}-${m[2]}` } : { ok: false, reason: 'id' }
}

/** DDMMYYYY (or DD/MM/YYYY) to YYYY-MM-DD. A real calendar date, and 18 or older. */
export function parseDob(raw: string, asOf: Date = new Date()): Parsed<string> {
    const m = raw.trim().replace(/[\s/.-]/g, '').match(/^(\d{2})(\d{2})(\d{4})$/)
    if (!m) return { ok: false, reason: 'dob' }
    const [day, month, year] = [Number(m[1]), Number(m[2]), Number(m[3])]
    const date = new Date(Date.UTC(year, month - 1, day))
    const real = year >= 1900 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    if (!real) return { ok: false, reason: 'dob' }
    // ageOn reads local-time parts, so hand it a local date with the same calendar day.
    if (ageOn(new Date(year, month - 1, day), asOf) < 18) return { ok: false, reason: 'age' }
    return { ok: true, value: `${m[3]}-${m[2]}-${m[1]}` }
}

/** A town or area: letters, digits and a few marks, no angle brackets. */
export function parseLocation(raw: string): Parsed<string> {
    const place = raw.trim().replace(/\s+/g, ' ')
    if (place.length < 2 || place.length > 100 || !/^[A-Za-z0-9][A-Za-z0-9 .,'/#()&-]*$/.test(place)) return { ok: false, reason: 'location' }
    return { ok: true, value: place }
}

/** The form the website sends, for the same validator and order code the website uses. */
export function toFormData(form: AfaForm, phone: string): Record<string, string> {
    return {
        full_name: form.fullName, phone, id_type: 'Ghana Card', id_number: form.idNumber,
        date_of_birth: form.dob, region: form.region, location: form.location,
    }
}
