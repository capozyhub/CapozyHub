/**
 * Christmas / New Year theme. Switched by NEXT_PUBLIC_FESTIVE_SEASON (read at build time,
 * so changing it needs a redeploy). Dates are Ghana time (UTC) and repeat every year.
 */
export const FESTIVE_ENABLED = process.env.NEXT_PUBLIC_FESTIVE_SEASON === 'true'

export type FestiveSeason = 'christmas' | 'newyear' | 'winter'
export type FestiveArea = 'public' | 'app' | 'admin'

/** [season, first day, last day] as month * 100 + day, both ends included. */
const WINDOWS: ReadonlyArray<readonly [FestiveSeason, number, number]> = [
    ['christmas', 1201, 1231],
    ['newyear', 101, 107],
    ['winter', 108, 201],
]

const ADMIN_PATH = /^\/admin(\/|$)/
const APP_PATH = /^\/(dashboard|developers)(\/|$)/

export function getFestiveSeason(date: Date, enabled: boolean = FESTIVE_ENABLED): FestiveSeason | null {
    if (!enabled) return null
    const day = (date.getUTCMonth() + 1) * 100 + date.getUTCDate()
    return WINDOWS.find(([, from, to]) => day >= from && day <= to)?.[0] ?? null
}

/** Anything that is not the console or a signed-in tool is a public page, shop slugs included. */
export function getFestiveArea(pathname: string): FestiveArea {
    if (ADMIN_PATH.test(pathname)) return 'admin'
    if (APP_PATH.test(pathname)) return 'app'
    return 'public'
}

/** Runs in <head> before first paint, so the plain look never flashes. */
export function festiveBootScript(): string {
    return `(function(){try{var t=new Date(),k=(t.getUTCMonth()+1)*100+t.getUTCDate(),w=${JSON.stringify(WINDOWS)},p=location.pathname,d=document.documentElement;for(var i=0;i<w.length;i++){if(k>=w[i][1]&&k<=w[i][2]){d.setAttribute('data-festive',w[i][0]);d.setAttribute('data-festive-area',${ADMIN_PATH}.test(p)?'admin':${APP_PATH}.test(p)?'app':'public');break}}}catch(e){}})()`
}
