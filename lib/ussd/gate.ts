/**
 * The shop-code gate. Non-members must enter a shop code before they see any menu.
 * On unless the admin has explicitly switched it off, so a missing or unreadable setting
 * can never open the menu to everyone.
 */
export const storefrontGateOn = (raw: unknown): boolean => String(raw ?? '').trim().toLowerCase() !== 'false'