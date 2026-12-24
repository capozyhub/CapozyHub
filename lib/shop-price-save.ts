/**
 * Makes `rows` the shop's data prices. It writes them first and only then removes the others,
 * so a failure part way can leave an extra old price but never lose one.
 * `db` is the service-role client and `shopId` must already be verified as the caller's.
 */
export async function replaceShopPrices(
    db: any,
    shopId: string,
    rows: Array<{ package_id: string } & Record<string, unknown>>,
): Promise<{ ok: boolean; error?: string }> {
    if (rows.length > 0) {
        const { error } = await db.from('shop_pricing').upsert(rows, { onConflict: 'shop_id,package_id' })
        if (error) return { ok: false, error: error.message }
    }
    let removal = db.from('shop_pricing').delete().eq('shop_id', shopId)
    // No rows means every submitted price was at cost (a sub-agent selling with no markup).
    if (rows.length > 0) removal = removal.not('package_id', 'in', `(${rows.map(r => r.package_id).join(',')})`)
    const { error } = await removal
    return error ? { ok: false, error: error.message } : { ok: true }
}
