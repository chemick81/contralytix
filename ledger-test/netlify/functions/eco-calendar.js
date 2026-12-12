// netlify/functions/eco-calendar.js
//
// Calendrier économique de la semaine (12/12/2026) pour le widget « Annonces éco » du Dashboard.
// Source : flux public du calendrier ForexFactory (nfs.faireconomy.media), qui demande de ne pas être
// interrogé trop souvent. On garde donc une copie en mémoire 1 h par instance, et le navigateur / le CDN
// gardent la réponse 30 min (Cache-Control). Le flux donne titre, devise, date (heure de New York),
// impact, prévision et précédent ; pas le chiffre réel publié.
//
// Semaine prochaine (?week=next, 12/12/2026) : le flux ForexFactory ne couvre que la semaine en cours,
// on lit donc l'API publique financecalendar.com (sans clé, lien de crédit obligatoire près des données,
// affiché dans le widget). Elle donne aussi le chiffre réel une fois publié. Champs lus de façon tolérante.

const SRC = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
const TTL = 60 * 60 * 1000;
let cache = { at: 0, events: null };
let cacheNext = { at: 0, key: '', events: null };
const FC = 'https://www.financecalendar.com/wp-json/fc/v1/calendar';
const CUR = { US:'USD', EU:'EUR', EZ:'EUR', DE:'EUR', FR:'EUR', IT:'EUR', ES:'EUR', GB:'GBP', UK:'GBP', JP:'JPY', CA:'CAD', AU:'AUD', CN:'CNY', CH:'CHF', NZ:'NZD', NO:'NOK', SE:'SEK', IN:'INR', HK:'HKD' };
function nextWeekRange(){
  const d = new Date(); const day = d.getUTCDay(); // 0 dimanche
  const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + ((8 - day) % 7 || 7)));
  const sun = new Date(mon.getTime() + 6 * 86400000);
  return { from: mon.toISOString().slice(0, 10), to: sun.toISOString().slice(0, 10) };
}
function fcImpact(v){ const s = String(v || '').toLowerCase(); return s.startsWith('h') ? 'high' : s.startsWith('m') ? 'medium' : s === 'holiday' ? 'holiday' : 'low'; }
async function loadNextWeek(){
  const { from, to } = nextWeekRange();
  const key = from;
  if (cacheNext.events && cacheNext.key === key && Date.now() - cacheNext.at < TTL) return cacheNext;
  const res = await fetch(`${FC}?from=${from}&to=${to}&limit=500`, { headers: { 'Accept': 'application/json', 'User-Agent': 'Contralytix/1.0 (+https://contralytix.fr)' } });
  if (!res.ok) throw new Error(`financecalendar a répondu ${res.status}`);
  const j = await res.json();
  const raw = Array.isArray(j) ? j : (j.events || j.data || j.items || []);
  const events = raw.map(e => {
    const at = e.time_utc || e.release_at_utc || e.datetime_utc || e.date_utc || (e.date ? e.date + 'T00:00:00Z' : null);
    const country = String(e.country || e.country_code || '').toUpperCase();
    const title = e.title || e.name || e.series_name || e.series || '';
    if (!at || !title) return null;
    const allDay = !!(e.all_day || e.time_precision === 'day' || (!e.time_utc && !e.release_at_utc));
    return {
      title: String(title).slice(0, 120),
      cur: String(e.currency || CUR[country] || country).slice(0, 5),
      at: new Date(at).toISOString(),
      impact: e.holiday_status ? 'holiday' : fcImpact(e.impact || e.importance),
      forecast: e.consensus != null && e.consensus !== '' ? String(e.consensus).slice(0, 20) + (e.unit && /%/.test(e.unit) && !/%/.test(String(e.consensus)) ? '%' : '') : '',
      previous: e.prior != null && e.prior !== '' ? String(e.prior).slice(0, 20) + (e.unit && /%/.test(e.unit) && !/%/.test(String(e.prior)) ? '%' : '') : '',
      actual: e.actual != null && e.actual !== '' ? String(e.actual).slice(0, 20) : '',
      allDay,
    };
  }).filter(Boolean).sort((a, b) => a.at.localeCompare(b.at));
  cacheNext = { at: Date.now(), key, events };
  return cacheNext;
}

const IMPACT = { High: 'high', Medium: 'medium', Low: 'low', Holiday: 'holiday' };

exports.handler = async (event) => {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=1800' };
  if (event && event.queryStringParameters && event.queryStringParameters.week === 'next') {
    try {
      const c = await loadNextWeek();
      return { statusCode: 200, headers, body: JSON.stringify({ events: c.events, at: c.at, source: 'financecalendar' }) };
    } catch (err) {
      console.error('eco-calendar (semaine prochaine) :', err.message);
      if (cacheNext.events) return { statusCode: 200, headers, body: JSON.stringify({ events: cacheNext.events, at: cacheNext.at, source: 'financecalendar', stale: true }) };
      return { statusCode: 502, headers, body: JSON.stringify({ error: 'Semaine prochaine indisponible pour le moment' }) };
    }
  }
  try {
    if (!cache.events || Date.now() - cache.at > TTL) {
      const res = await fetch(SRC, { headers: { 'Accept': 'application/json', 'User-Agent': 'Contralytix/1.0 (+https://contralytix.fr)' } });
      if (!res.ok) {
        if (cache.events) return { statusCode: 200, headers, body: JSON.stringify({ events: cache.events, at: cache.at, stale: true }) };
        return { statusCode: 502, headers, body: JSON.stringify({ error: `Le calendrier a répondu ${res.status}` }) };
      }
      const raw = await res.json();
      const events = (Array.isArray(raw) ? raw : [])
        .filter(e => e && e.title && e.date)
        .map(e => ({
          title: String(e.title).slice(0, 120),
          cur: String(e.country || '').slice(0, 5),
          at: new Date(e.date).toISOString(),
          impact: IMPACT[e.impact] || 'low',
          forecast: e.forecast ? String(e.forecast).slice(0, 20) : '',
          previous: e.previous ? String(e.previous).slice(0, 20) : '',
          allDay: /T00:00:00/.test(String(e.date)) && /Holiday/i.test(String(e.impact)),
        }))
        .sort((a, b) => a.at.localeCompare(b.at));
      cache = { at: Date.now(), events };
    }
    return { statusCode: 200, headers, body: JSON.stringify({ events: cache.events, at: cache.at }) };
  } catch (err) {
    console.error('eco-calendar :', err.message);
    if (cache.events) return { statusCode: 200, headers, body: JSON.stringify({ events: cache.events, at: cache.at, stale: true }) };
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'Calendrier économique indisponible' }) };
  }
};
