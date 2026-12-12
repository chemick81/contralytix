// netlify/functions/eco-calendar.js
//
// Calendrier économique de la semaine (12/12/2026) pour le widget « Annonces éco » du Dashboard.
// Source : flux public du calendrier ForexFactory (nfs.faireconomy.media), qui demande de ne pas être
// interrogé trop souvent. On garde donc une copie en mémoire 1 h par instance, et le navigateur / le CDN
// gardent la réponse 30 min (Cache-Control). Le flux donne titre, devise, date (heure de New York),
// impact, prévision et précédent ; pas le chiffre réel publié.

const SRC = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
const TTL = 60 * 60 * 1000;
let cache = { at: 0, events: null };

const IMPACT = { High: 'high', Medium: 'medium', Low: 'low', Holiday: 'holiday' };

exports.handler = async () => {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=1800' };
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
