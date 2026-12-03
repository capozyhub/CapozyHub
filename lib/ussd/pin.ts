/** The 4-digit PIN that protects wallet payment over USSD. Stored salted and hashed. */
import { randomBytes, scryptSync, timingSafeEqual } from 'crypto'

export const isPin = (v: unknown): v is string => typeof v === 'string' && /^\d{4}$/.test(v)

/** Refuse the PINs a guesser tries first: one repeated digit, or a straight run. */
export const isWeakPin = (pin: string) => /^(\d)\1{3}$/.test(pin) || '0123456789'.includes(pin) || '9876543210'.includes(pin)

export function hashPin(pin: string): string {
    const salt = randomBytes(16)
    return `${salt.toString('hex')}:${scryptSync(pin, salt, 32).toString('hex')}`
}

export function verifyPin(pin: string, stored: string): boolean {
    const [salt, hash] = stored.split(':')
    if (!salt || !hash) return false
    const expected = Buffer.from(hash, 'hex')
    const actual = scryptSync(pin, Buffer.from(salt, 'hex'), 32)
    return expected.length === actual.length && timingSafeEqual(expected, actual)
}
