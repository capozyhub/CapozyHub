/** Shop codes: four characters a caller types on a keypad. */
import { randomInt } from 'crypto'

// Generated codes leave out look-alikes (0/O, 1/I/L) and always mix a letter and a digit.
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ'
const DIGITS = '23456789'
const ALL = LETTERS + DIGITS

const pick = (set: string) => set[randomInt(set.length)]

export function generateShopCode(): string {
    const chars = [pick(LETTERS), pick(DIGITS), pick(ALL), pick(ALL)]
    for (let i = chars.length - 1; i > 0; i--) {
        const j = randomInt(i + 1)
        ;[chars[i], chars[j]] = [chars[j], chars[i]]
    }
    return chars.join('')
}

/** An owner-chosen code, upper-cased, or null when it is not exactly 4 letters or numbers. */
export function normalizeShopCode(input: unknown): string | null {
    if (typeof input !== 'string') return null
    const code = input.trim().toUpperCase()
    return /^[A-Z0-9]{4}$/.test(code) ? code : null
}
