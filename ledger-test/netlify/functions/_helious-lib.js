// netlify/functions/_helious-lib.js
//
// Données de marché Helious (18/12/2026), formule gratuite : 100 appels par mois, données décalées de 60 min.
// Utilisé par helious-refresh.js (fonction planifiée) et helious.js (lecture pour l'application).
//
// Principe : SEUL le serveur appelle Helious, à heures fixes. Le résultat est gardé dans Netlify Blobs
// (magasin « helious ») et tous les utilisateurs lisent cette copie : le nombre d'appels ne dépend pas
// du nombre d'utilisateurs. La clé reste côté serveur (variable HELIOUS_API_KEY), jamais dans le navigateur,
// jamais dans une URL ni dans les journaux.
//
// Budget (jours de bourse ≈ 21-23 par mois) :
//   - 06:00 UTC  /v1/vol (volatilité + amplitude implicite)  1 appel
//                /v1/feed (actus commentées)                  1 appel
//                lundi seulement : /v1/earnings + /v1/rate-odds   2 appels
//                calendrier seulement si une annonce forte a eu lieu après le relevé de la veille (FOMC…)
//   - 17:00 UTC  /v1/calendar (réels du jour + 14 jours à venir, 5 zones)   1 appel
//   ≈ 3 appels par jour de bourse + 2 le lundi ≈ 75-80 par mois. Plafond dur : HELIOUS_MONTHLY_CAP (défaut 90),
//   et arrêt si Helious annonce moins de 3 crédits restants. Les erreurs ne coûtent rien chez Helious.
//
// Variables Netlify : HELIOUS_API_KEY (obligatoire), HELIOUS_MONTHLY_CAP (optionnel, défaut 90).

const BASE = 'https://api.helious.io';
const UA = 'Contralytix/1.0 (+https://contralytix.fr)';
const DATASETS = ['vol', 'feed', 'calendar', 'earnings', 'rateodds'];
const intEnv = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : d; };

/* ---------- Stockage (Netlify Blobs, repli en mémoire) ---------- */
let mem = {};
let blobStore = null;
function connect(event) {
  blobStore = null;
  try {
    const blobs = require('@netlify/blobs');
    if (event && event.blobs && blobs.connectLambda) blobs.connectLambda(event);
    blobStore = blobs.getStore('helious');
  } catch (e) { console.warn('helious : Netlify Blobs indisponible, cache en mémoire seulement :', e.message); }
}
async function getJSON(key) {
  if (blobStore) { try { const v = await blobStore.get(key, { type: 'json' }); if (v) return v; } catch (e) { console.warn('helious get', key, e.message); } }
  return mem[key] || null;
}
async function setJSON(key, value) {
  mem[key] = value;
  if (blobStore) { try { await blobStore.setJSON(key, value); } catch (e) { console.warn('helious set', key, e.message); } }
}

/* ---------- Budget mensuel ---------- */
function monthKey(d = new Date()) { return d.toISOString().slice(0, 7); }
async function budget() {
  const b = await getJSON('budget');
  const m = monthKey();
  if (!b || b.month !== m) return { month: m, used: 0, creditsLeft: b && b.month === m ? b.creditsLeft : null, log: [] };
  return b;
}
function cap() { return intEnv(process.env.HELIOUS_MONTHLY_CAP, 90); }

/* ---------- Appel Helious (compté) ---------- */
function scrub(s) { const k = process.env.HELIOUS_API_KEY || ''; let t = String(s || ''); if (k.length >= 8) t = t.split(k).join('[clé]'); return t.replace(/hel_[A-Za-z0-9_-]+/g, '[clé]').slice(0, 300); }
async function call(path, params) {
  const key = process.env.HELIOUS_API_KEY;
  if (!key) { const e = new Error('HELIOUS_API_KEY absente'); e.code = 'not_configured'; throw e; }
  const b = await budget();
  if (b.used + 1 > cap()) { const e = new Error(`plafond mensuel atteint (${b.used}/${cap()})`); e.code = 'budget'; throw e; }
  if (b.creditsLeft != null && b.creditsLeft < 3) { const e = new Error(`crédits Helious presque épuisés (${b.creditsLeft})`); e.code = 'budget'; throw e; }
  const qs = new URLSearchParams(params || {}).toString();
  const url = BASE + path + (qs ? '?' + qs : '');
  let res, body;
  try {
    res = await fetch(url, { headers: { 'Authorization': 'Bearer ' + key, 'Accept': 'application/json', 'User-Agent': UA } });
    body = await res.json().catch(() => null);
  } catch (e) { const er = new Error('Helious injoignable'); er.code = 'unreachable'; throw er; }
  const charged = Number(res.headers.get('x-credits-charged') || (body && body.meta && body.meta.credits_charged) || (res.ok ? 1 : 0)) || 0;
  const left = res.headers.get('x-credits-remaining') ?? (body && body.meta ? body.meta.credits_left : null);
  const nb = await budget();
  nb.used += charged;
  if (left != null && left !== '' && Number.isFinite(Number(left))) nb.creditsLeft = Number(left);
  nb.log = [...(nb.log || []), { at: new Date().toISOString(), path, status: res.status, charged }].slice(-40);
  await setJSON('budget', nb);
  if (!res.ok || !body || body.error) {
    const msg = body && body.error ? (body.error.code || '') + ' ' + (body.error.message || '') : 'HTTP ' + res.status;
    const e = new Error(scrub(msg)); e.code = (body && body.error && body.error.code) || 'http_' + res.status; throw e;
  }
  return body;
}

/* ---------- Normalisation ---------- */
const CUR = { US: 'USD', EU: 'EUR', DE: 'EUR', GB: 'GBP', JP: 'JPY' };
const num = (v) => { if (v === null || v === undefined || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
const str = (v, n) => (v === null || v === undefined ? '' : String(v).slice(0, n || 160));
const lowImp = (v) => { const s = String(v || '').toLowerCase(); return ['high', 'medium', 'low', 'holiday'].includes(s) ? s : 'low'; };

function normCalendar(data) {
  const rows = Array.isArray(data && data.events) ? data.events : [];
  return rows.filter((e) => e && e.title && e.datetime_utc).map((e) => ({
    id: str(e.id, 40),
    title: str(e.title, 120),
    cur: str(e.currency, 5) || CUR[e.country] || str(e.country, 5),
    at: new Date(e.datetime_utc).toISOString(),
    impact: lowImp(e.impact),
    type: str(e.type, 30),
    status: str(e.status, 12),
    forecast: str(e.forecast, 20),
    previous: str(e.previous, 20),
    actual: str(e.actual, 20),
    surprise: str(e.surprise, 12),
    sigma: num(e.sigma),
    tentative: !!e.time_tentative,
    speaker: str(e.speaker, 60),
  })).sort((a, b) => a.at.localeCompare(b.at));
}

function normEarnings(data) {
  const rows = Array.isArray(data && data.earnings) ? data.earnings : [];
  const from = Date.now() - 3 * 864e5, to = Date.now() + 21 * 864e5;
  return rows.filter((e) => e && e.symbol && (e.reports_at_utc || e.date)).map((e) => {
    const at = e.reports_at_utc ? new Date(e.reports_at_utc) : new Date(String(e.date) + 'T21:00:00Z');
    return {
      symbol: str(e.symbol, 10), company: str(e.company, 60), at: at.toISOString(), session: str(e.session, 8),
      confirmed: !!e.time_confirmed, estimated: !!e.date_estimated, impact: lowImp(e.impact),
      epsEst: num(e.eps_estimate), epsAct: num(e.eps_actual), surprisePct: num(e.surprise_pct), verdict: str(e.verdict, 10),
      marketCap: num(e.market_cap), reported: !!e.reported,
    };
  }).filter((e) => { const t = new Date(e.at).getTime(); return t >= from && t <= to; }).sort((a, b) => a.at.localeCompare(b.at));
}

function normRateOdds(data) {
  if (!data || data.available === false) return null;
  const today = new Date().toISOString().slice(0, 10);
  const meetings = (Array.isArray(data.meetings) ? data.meetings : []).filter((m) => m && m.meeting_date && m.meeting_date >= today).slice(0, 4).map((m) => ({
    date: str(m.meeting_date, 10), changeBps: num(m.change_bps), rateAfter: num(m.rate_after_pct),
    outcomes: (Array.isArray(m.outcomes) ? m.outcomes : []).map((o) => ({ o: str(o.outcome, 12), bps: num(o.bps), p: num(o.probability_pct) })).sort((a, b) => (b.p || 0) - (a.p || 0)),
  }));
  const sp = data.starting_point || {};
  return { asOf: str(data.as_of_utc, 40), target: Array.isArray(sp.target_range_pct) ? sp.target_range_pct.map(num) : null, effective: num(sp.effective_rate_pct), meetings };
}

function normFeed(data) {
  const all = (Array.isArray(data && data.items) ? data.items : []).filter((x) => x && x.title && (!x.kind || x.kind === 'headline'));
  const now = Date.now();
  const recent = all.filter((x) => { const t = new Date(x.created_at || x.carried_at || 0).getTime(); return now - t <= 20 * 3600e3; });
  const pool = recent.length >= 3 ? recent : all;
  const avg = (k) => { const v = pool.map((x) => num(x[k])).filter((n) => n !== null && n !== 0); return v.length ? { v: Math.round(v.reduce((s, n) => s + n, 0) / v.length * 10) / 10, n: v.length } : { v: 0, n: 0 }; };
  const weight = (x) => Math.abs(num(x.equity_score) || 0) * 1.2 + Math.abs(num(x.score) || 0);
  const items = pool.slice().sort((a, b) => weight(b) - weight(a) || String(b.created_at).localeCompare(String(a.created_at))).slice(0, 6)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    .map((x) => ({ id: str(x.id, 40), title: str(x.title, 200), read: str(x.helious_read, 320), at: str(x.created_at, 40), eq: num(x.equity_score), eqDir: str(x.equity_direction, 30), bond: num(x.score), dir: str(x.direction, 30), topic: str(x.topic, 20) }));
  return { items, equity: avg('equity_score'), bonds: avg('score'), count: pool.length };
}

// /v1/vol : format non documenté en détail (et illisible sans clé). Lecture tolérante : on cherche
// l'entrée VXN (Nasdaq-100) et VIX, avec amplitude en %, en points, part utilisée, centile sur 1 an.
function walk(o, fn, path = '', depth = 0) {
  if (!o || typeof o !== 'object' || depth > 7) return;
  fn(o, path);
  for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object') walk(v, fn, path + '.' + k, depth + 1);
}
function pickGauge(data, re) {
  const found = [];
  walk(data, (o, path) => {
    if (Array.isArray(o)) return;
    const label = Object.entries(o).filter(([, v]) => typeof v === 'string').map(([, v]) => v).join(' ') + ' ' + path;
    if (!re.test(label)) return;
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      const n = num(v); if (n === null || typeof v === 'boolean') continue;
      const kk = k.toLowerCase();
      if (/percentile|pctile|rank/.test(kk)) out.percentile = out.percentile ?? n;
      else if (/used/.test(kk)) out.usedPct = out.usedPct ?? n;
      else if (/(point|pts)/.test(kk)) out.movePts = out.movePts ?? n;
      else if (/(move|implied|expected|range).*(pct|percent)|^(pct|percent|move_pct|implied_pct)$/.test(kk)) out.movePct = out.movePct ?? n;
      else if (/^(level|value|last|close|price|index|current|vxn|vix)$/.test(kk)) out.level = out.level ?? n;
      else if (/(underlying|spot|ref)/.test(kk)) out.under = out.under ?? n;
    }
    if (Object.keys(out).length) found.push({ path, ...out });
  });
  const merged = {};
  found.forEach((f) => { for (const [k, v] of Object.entries(f)) if (k !== 'path' && merged[k] == null) merged[k] = v; });
  return Object.keys(merged).length ? merged : null;
}
// Format constaté le 18/12/2026 : current.data.rows[{key:'VXN', level, pctile, regime, bar…}],
// implied_move.inputs.VXN.level, implied_move.rates[] et implied_move.futures[] (taux). Une éventuelle ligne
// indice actions (NQ / NDX / QQQ) dans un tableau de implied_move donne le prix et l'amplitude en points.
function normVol(data) {
  const rows = (data && data.current && data.current.data && Array.isArray(data.current.data.rows)) ? data.current.data.rows : [];
  const im = (data && data.implied_move) || {};
  const inp = im.inputs || {};
  if (rows.length || Object.keys(inp).length) {
    const g = (k) => {
      const r = rows.find((x) => x && x.key === k) || {}, i = inp[k] || {};
      const level = num(i.level) ?? num(r.level);
      if (level == null) return null;
      return { level, percentile: num(r.pctile), regime: str(r.regime, 20), bar: str(r.bar, 10), chg: num(r.chg ?? i.chg), movePct: Math.round(level / Math.sqrt(252) * 100) / 100 };
    };
    const vxn = g('VXN'), vix = g('VIX');
    let eq = null;
    for (const v of Object.values(im)) {
      if (!Array.isArray(v)) continue;
      for (const it of v) {
        if (!it || typeof it !== 'object') continue;
        const id = [it.contract, it.symbol, it.key, it.label].filter(Boolean).join(' ');
        if (/\bM?NQ\b|NQ=F|NDX|QQQ|Nasdaq/i.test(id)) { eq = it; break; }
      }
      if (eq) break;
    }
    if (vxn && eq) {
      const price = num(eq.price ?? eq.last ?? eq.level ?? eq.close);
      if (price) { vxn.under = price; vxn.underSym = str(eq.contract || eq.symbol || eq.key, 12); }
      const ip = num(eq.implied_pct ?? eq.implied_move_pct);
      if (ip) vxn.movePct = ip;
      const pts = num(eq.implied_points ?? eq.implied_pts);
      if (pts) vxn.movePts = pts;
      const used = num(eq.used_pct);
      if (used != null) vxn.usedPct = used;
    }
    return { vxn, vix };
  }
  const vxn = pickGauge(data, /\bVXN\b|nasdaq|QQQ|NDX/i);
  const vix = pickGauge(data, /\bVIX\b|SPY|S&P/i);
  if (vxn && vxn.movePct == null && vxn.level != null) vxn.movePct = Math.round(vxn.level / Math.sqrt(252) * 100) / 100;
  return { vxn, vix };
}

/* ---------- Relevés ---------- */
const FETCHERS = {
  vol: () => call('/v1/vol', { limit: 1 }).then((b) => ({ data: normVol(b.data), raw: b.data })),
  feed: () => call('/v1/feed', { kind: 'headline', limit: 40 }).then((b) => ({ data: normFeed(b.data), raw: null })),
  calendar: () => call('/v1/calendar', { days_back: 1, days_ahead: 14, limit: 500, detail: 'full' }).then((b) => ({ data: normCalendar(b.data), raw: null })),
  earnings: () => call('/v1/earnings', { limit: 80 }).then((b) => ({ data: normEarnings(b.data), raw: null })),
  rateodds: () => call('/v1/rate-odds').then((b) => ({ data: normRateOdds(b.data), raw: null })),
};
async function translateFeed(feed, ms) {
  if (!feed || !feed.items || !feed.items.length || !process.env.GEMINI_API_KEY) return feed;
  try {
    const A = require('./_ai-lib');
    const src = feed.items.map((x, i) => ({ i, t: x.title, r: x.read }));
    const prompt = 'Traduis en français, style concis de salle de marché, sans rien ajouter ni retirer. Garde les noms propres, sigles et chiffres. Réponds uniquement en JSON : un tableau d’objets {"i":nombre,"t":titre,"r":lecture}.\n' + JSON.stringify(src);
    const r = await A.callSite({ prompt, json: true, maxTokens: 2000, deadline: Date.now() + (ms || 15000) });
    const arr = JSON.parse(String(r.text).replace(/^```(json)?|```$/g, '').trim());
    (Array.isArray(arr) ? arr : []).forEach((o) => { const it = feed.items[o.i]; if (it) { it.titleFr = str(o.t, 220); it.readFr = str(o.r, 340); } });
  } catch (e) { console.warn('helious : traduction des actus impossible :', e.message); }
  return feed;
}
async function refresh(name, opts = {}) {
  if (!FETCHERS[name]) throw new Error('jeu de données inconnu');
  const prev = (await getJSON('ds_' + name)) || {};
  await setJSON('ds_' + name, { ...prev, tried: new Date().toISOString() });
  try {
    let { data, raw } = await FETCHERS[name]();
    if (name === 'feed' && opts.translate !== false) data = await translateFeed(data, opts.translateMs);
    const rec = { at: new Date().toISOString(), tried: new Date().toISOString(), data, error: null };
    await setJSON('ds_' + name, rec);
    if (raw) await setJSON('raw_' + name, { at: rec.at, raw });
    return { name, ok: true };
  } catch (e) {
    await setJSON('ds_' + name, { ...prev, tried: new Date().toISOString(), error: scrub(e.message), errorCode: e.code || null });
    return { name, ok: false, code: e.code, error: scrub(e.message) };
  }
}

// Plan de la fonction planifiée (cron 0 6,17 * * 1-5).
async function scheduledPlan(now = new Date()) {
  const morning = now.getUTCHours() < 12;
  const dow = now.getUTCDay();
  if (!morning) return ['calendar'];
  const todo = ['vol', 'feed'];
  const old = async (n, h) => { const d = await getJSON('ds_' + n); return !d || !d.at || Date.now() - new Date(d.at).getTime() > h * 3600e3; };
  if (dow === 1 || await old('earnings', 6 * 24)) todo.push('earnings');
  if (dow === 1 || await old('rateodds', 6 * 24)) todo.push('rateodds');
  // Annonce forte publiée après le relevé du soir (ex. FOMC à 19:00 UTC) : on relit le calendrier le matin.
  const cal = await getJSON('ds_calendar');
  if (!cal || !cal.at) todo.push('calendar');
  else {
    const since = new Date(cal.at).getTime();
    const late = (cal.data || []).some((e) => e.impact === 'high' && e.cur === 'USD' && new Date(e.at).getTime() > since && new Date(e.at).getTime() < now.getTime() - 3600e3);
    if (late) todo.push('calendar');
  }
  return todo;
}
async function runScheduled(event) {
  connect(event);
  const todo = await scheduledPlan();
  const results = [];
  for (const n of todo) results.push(await refresh(n));
  const b = await budget();
  return { todo, results, used: b.used, cap: cap() };
}

async function readAll({ withRaw } = {}) {
  const out = {};
  for (const n of DATASETS) {
    const d = await getJSON('ds_' + n);
    out[n] = d ? { at: d.at || null, data: d.data || null, error: d.error || null, tried: d.tried || null } : { at: null, data: null, error: null, tried: null };
  }
  if (withRaw) out.raw = { vol: await getJSON('raw_vol') };
  return out;
}

module.exports = { DATASETS, connect, refresh, runScheduled, readAll, budget, cap, getJSON, setJSON, scheduledPlan,
  _internal: { normCalendar, normEarnings, normRateOdds, normFeed, normVol, pickGauge } };
