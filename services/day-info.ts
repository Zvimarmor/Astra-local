/**
 * One-line extras for the morning briefing: weather (Open-Meteo) and Shabbat/holiday times
 * (Hebcal). Both are free, need no key and get only the city. Best effort: a failed lookup
 * returns null and the line is simply left out.
 */
export interface City { latitude: number; longitude: number; geonameid: string }

async function getJson(url: string): Promise<any> {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

/** WMO weather code → emoji. */
function weatherEmoji(code: number): string {
    if (code >= 95) return '⛈️';
    if ([71, 73, 75, 77, 85, 86].includes(code)) return '❄️';
    if (code >= 51) return '🌧️';
    if (code === 45 || code === 48) return '🌫️';
    if (code >= 3) return '☁️';
    return code >= 1 ? '🌤️' : '☀️';
}

export function weatherLine(d: any): string | null {
    const day = d?.daily;
    const [min, max, rain, code] = [day?.temperature_2m_min?.[0], day?.temperature_2m_max?.[0], day?.precipitation_probability_max?.[0], day?.weather_code?.[0]];
    if (typeof min !== 'number' || typeof max !== 'number') return null;
    return `${weatherEmoji(code ?? 0)} ${Math.round(min)}–${Math.round(max)} מעלות${rain >= 30 ? `, ${rain}% סיכוי לגשם` : ''}`;
}

/** Candle lighting today, with the time it ends. Null on an ordinary day. */
export function shabbatLine(d: any, date: string): string | null {
    const items = (d?.items || []) as any[];
    const candles = items.find(i => i.category === 'candles' && String(i.date).startsWith(date));
    if (!candles) return null;
    const end = items.find(i => i.category === 'havdalah' && i.date > candles.date);
    const name = new Date(`${date}T12:00:00Z`).getUTCDay() === 5 ? 'שבת' : 'חג';
    return `🕯️ כניסת ${name} ${candles.date.slice(11, 16)}${end ? ` · יציאה ${end.date.slice(11, 16)}` : ''}`;
}

export async function dayInfoLines(date: string, city: City): Promise<string[]> {
    const end = new Date(`${date}T12:00:00Z`);
    end.setUTCDate(end.getUTCDate() + 3);
    const results = await Promise.allSettled([
        getJson(`https://api.open-meteo.com/v1/forecast?latitude=${city.latitude}&longitude=${city.longitude}` +
            '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code&timezone=Asia%2FJerusalem' +
            `&start_date=${date}&end_date=${date}`).then(weatherLine),
        getJson(`https://www.hebcal.com/hebcal?v=1&cfg=json&c=on&M=on&maj=on&i=on&geo=geoname&geonameid=${city.geonameid}` +
            `&start=${date}&end=${end.toISOString().slice(0, 10)}`).then(j => shabbatLine(j, date)),
    ]);
    return results.flatMap((r, i) => {
        if (r.status === 'rejected') console.warn(`[DayInfo] ${i ? 'Hebcal' : 'weather'} unavailable: ${String(r.reason?.message || r.reason).slice(0, 120)}`);
        return r.status === 'fulfilled' && r.value ? [r.value] : [];
    });
}
