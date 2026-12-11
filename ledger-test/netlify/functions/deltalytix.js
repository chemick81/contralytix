// netlify/functions/deltalytix.js
//
// Connexion Deltalytix (OAuth, voir deltalytix-oauth.js) : une fois connecté, cette fonction
//   - renvoie les comptes (numéro, taille, libellé de prop firm, dates, breached) pour l'import ;
//   - pointe automatiquement le Radar inactivité à partir du P&L journalier (net des commissions).
// Les jetons OAuth sont conservés CHIFFRÉS dans broker_connections.token_enc (illisible par les
// utilisateurs) et renouvelés ici quand ils expirent. L'API Deltalytix n'envoie pas d'en-têtes CORS :
// tous les appels passent par le serveur.
//
// POST /api/deltalytix  { action: 'accounts' | 'sync' | 'disconnect', radar?: boolean }
// sync renvoie aussi la santé des comptes actifs (breached, marge avant drawdown) et les connexions
// broker en retard de synchro ; disconnect révoque l'accès chez Deltalytix.
// En-tête Authorization: Bearer <jeton Supabase> obligatoire. Configuration : voir _deltalytix-lib.js.

const { createClient } = require('@supabase/supabase-js');
const L = require('./_deltalytix-lib');

const SYNC_DAYS = 70;              // pointages écrits sur les ~2 derniers mois
const STALE_DAYS = 3;              // connexion broker sans synchro depuis plus longtemps : alerte
const TIME_BUDGET_MS = 8500;       // Netlify coupe une fonction synchrone vers 10 s

function json(status, body) {
  return { statusCode: status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) };
}
const normAccNum = (s) => String(s || '').trim().toLowerCase().replace(/[\s._-]+/g, '');
const isoDay = (v) => { const s = String(v || ''); return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null; };

async function allAccounts(token, deadline) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < 10; page++) {
    const q = `/accounts?includeMetrics=true&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const body = await L.dltx(token, q, deadline);
    (Array.isArray(body && body.data) ? body.data : []).forEach((a) => out.push(a));
    cursor = body && body.nextCursor;
    if (!cursor) break;
  }
  return out;
}

// Journées tradées d'après les trades bruts (GET /trades, portée trades:read), par compte.
// Pourquoi pas seulement metrics.dailyPnL : Deltalytix y écarte les trades « sous le buffer » d'un
// compte qui a eu un payout (lib/account-metrics.ts, considerBuffer) — un compte réellement tradé
// pouvait donc paraître inactif dans le Radar (constaté le 14/10/2026 sur un PA Bulenox).
// Même découpage des journées que Deltalytix : date UTC de l'heure d'entrée, P&L net des commissions.
// Renvoie { map: Map(numéro normalisé → { 'AAAA-MM-JJ': pnl }), complete } ; incomplet si le temps manque
// ou si la portée manque (on complète alors avec dailyPnL).
async function recentTradesDaily(token, since, deadline) {
  const map = new Map();
  let cursor = null;
  let complete = false;
  try {
    for (let page = 0; page < 40; page++) {
      if (deadline - Date.now() < 2500) break;   // garder du temps pour écrire les pointages
      const q = `/trades?from=${encodeURIComponent(since)}&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const body = await L.dltx(token, q, deadline);
      (Array.isArray(body && body.data) ? body.data : []).forEach((t) => {
        const n = normAccNum(t.accountNumber);
        const d = new Date(t.entryDate);
        if (!n || Number.isNaN(d.getTime())) return;
        const day = d.toISOString().slice(0, 10);
        const pnl = (Number(t.pnl) || 0) - (Number(t.commission) || 0);
        if (!map.has(n)) map.set(n, {});
        const m = map.get(n);
        m[day] = (m[day] || 0) + pnl;
      });
      cursor = body && body.nextCursor;
      if (!cursor) { complete = true; break; }
    }
  } catch (e) {
    if (e.code === 'token_invalid') throw e;
    // insufficient_scope, timeout, erreur ponctuelle : on garde ce qui a été lu, dailyPnL complète.
  }
  return { map, complete };
}

// Plateforme de chaque compte, d'après les connexions broker Deltalytix (portée connections:read).
const SERVICE_PLATFORM = { tradovate: 'TRADOVATE', rithmic: 'RITHMIC', 'rithmic-protocol': 'RITHMIC', dxfeed: 'DXFEED', projectx: 'PROJECTX', topstepx: 'PROJECTX' };
async function connectionsOf(token, deadline) {
  try {
    const body = await L.dltx(token, '/connections?limit=100', deadline);
    return { list: Array.isArray(body && body.data) ? body.data : [], scope: true };
  } catch (e) {
    if (e.code === 'insufficient_scope') return { list: [], scope: false };
    if (e.code === 'token_invalid') throw e;
    return { list: [], scope: true };   // information facultative
  }
}
// Abonnement Deltalytix de l'utilisateur (18/10/2026). Sert à débloquer solde / drawdown / objectif
// sur les cartes pour un compte Contralytix Free abonné chez Deltalytix (partenariat).
// À ce jour GET /me ne renvoie que { id, email, language } : le statut est lu de façon tolérante
// (subscription.plan / status / endDate / trialEndsAt, ou plan / isPaid / isPro) pour fonctionner dès
// que Deltalytix l'ajoutera. Inconnu → known:false (jamais considéré comme payant par défaut).
async function deltalytixPlanOf(token, deadline) {
  try {
    const me = await L.dltx(token, '/me', deadline);
    const sub = (me && (me.subscription || me.subscriptions)) || null;
    const plan = String((sub && sub.plan) || (me && me.plan) || '').trim();
    const status = String((sub && sub.status) || (me && me.subscriptionStatus) || '').toUpperCase();
    const ends = (sub && (sub.endDate || sub.trialEndsAt)) || null;
    const flag = me && (me.isPaid ?? me.isPro ?? me.paid);
    if (typeof flag === 'boolean') return { known: true, paid: flag, plan: plan || null };
    if (!plan && !status) return { known: false, paid: false, plan: null };
    const notExpired = !ends || new Date(ends).getTime() > Date.now();
    const paid = !/^(FREE|BASIC_FREE|NONE)$/i.test(plan || 'FREE') && /^(ACTIVE|TRIAL|TRIALING|PAST_DUE)?$/.test(status) && notExpired;
    return { known: true, paid, plan: plan || null };
  } catch (e) {
    if (e.code === 'token_invalid') throw e;
    return { known: false, paid: false, plan: null };
  }
}
function platformMap(conns) {
  const map = new Map();
  conns.forEach((c) => {
    const p = SERVICE_PLATFORM[String(c.service || '').toLowerCase()] || null;
    if (!p) return;
    (Array.isArray(c.accountNumbers) ? c.accountNumbers : []).forEach((n) => { const k = normAccNum(n); if (k && !map.has(k)) map.set(k, p); });
  });
  return map;
}

// Drawdown réellement configuré dans Deltalytix (18/10/2026). `isConfigured` est vrai dès qu'un objectif
// OU un drawdown est saisi : avec un objectif seul, Deltalytix calcule un « niveau de drawdown » égal au
// solde de départ (ou au plus haut en trailing) et un remainingLoss sans signification. On ne retient
// donc le drawdown que si son niveau diffère de ces deux valeurs (cf. lib/account-metrics.ts).
const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
const round2 = (v) => v == null ? null : Math.round(v * 100) / 100;
function hasDrawdown(a, m) {
  if (!m || !m.isConfigured || num(m.remainingLoss) == null) return false;
  const level = num(m.drawdownLevel), start = num(a && a.startingBalance), high = num(m.highestBalance);
  if (level == null) return true; // ancien format sans niveau : on fait confiance à isConfigured
  const near = (x) => x != null && Math.abs(level - x) < 0.01;
  return !(near(start) || near(high));
}
// Compte breached d'après Deltalytix : drawdown configuré, au moins un jour tradé, plus aucune marge.
const isBreached = (m, a) => !!(m && hasDrawdown(a, m) && Number(m.totalTradingDays) > 0 && Number(m.remainingLoss) <= 0);
const lastDayOf = (m) => {
  const days = m && m.dailyPnL && typeof m.dailyPnL === 'object' ? Object.keys(m.dailyPnL).map(isoDay).filter(Boolean).sort() : [];
  return days.length ? days[days.length - 1] : null;
};
// Santé d'un compte Contralytix actif (cartes de compte, proposition « passer en Breached »).
function healthOf(a, tradeDays) {
  const m = a.metrics || null;
  const rl = m && m.isConfigured && Number.isFinite(Number(m.remainingLoss)) ? Math.round(Number(m.remainingLoss) * 100) / 100 : null;
  const fromTrades = tradeDays ? Object.keys(tradeDays).sort().slice(-1)[0] || null : null;
  const fromMetrics = lastDayOf(m);
  // Jauges des cartes de compte (18/10/2026) : drawdown restant et objectif, seulement s'ils sont
  // configurés dans Deltalytix. Montants arrondis au centime ; jamais de valeur inventée.
  const dd = hasDrawdown(a, m);
  const ddUsed = dd ? num(m.drawdownProgress) : null;               // % du drawdown déjà consommé
  const ddLeft = dd ? Math.max(0, num(m.remainingLoss)) : null;
  const ddTotal = dd && ddUsed != null && ddUsed < 100 ? ddLeft * 100 / (100 - ddUsed) : null;
  const toTarget = m ? num(m.remainingToTarget) : null;
  const prog = m ? num(m.progress) : null;
  const hasTarget = (toTarget != null && toTarget > 0) || (prog != null && prog > 0);
  return {
    breached: isBreached(m, a),
    lastTradeDay: [fromMetrics, fromTrades].filter(Boolean).sort().slice(-1)[0] || null,
    remainingLoss: dd ? round2(ddLeft) : null,
    drawdownTotal: round2(ddTotal),
    drawdownLevel: dd ? round2(num(m.drawdownLevel)) : null,
    remainingToTarget: hasTarget ? round2(Math.max(0, toTarget || 0)) : null,
    targetProgress: hasTarget && prog != null ? Math.round(prog * 10) / 10 : null,
    balance: Number.isFinite(Number(a.balance)) ? Number(a.balance) : null,
    startingBalance: num(a.startingBalance),
    hidden: a.hidden === true,
  };
}

// Comptes renvoyés au navigateur pour l'import (pas de P&L détaillé ici).
function slimAccount(a) {
  const number = String(a.number || a.accountNumber || '').trim();
  const label = String(a.propfirm || '').trim();
  const m = a.metrics || null;
  const days = m && m.dailyPnL && typeof m.dailyPnL === 'object' ? Object.keys(m.dailyPnL).map(isoDay).filter(Boolean).sort() : [];
  const lastDay = days.length ? days[days.length - 1] : null;
  return {
    number,
    // Le libellé « propfirm » est saisi dans Deltalytix : parfois vide ou égal au numéro.
    propfirm: label && normAccNum(label) !== normAccNum(number) ? label : null,
    size: Number(a.startingBalance) > 0 ? Math.round(Number(a.startingBalance)) : null,
    balance: Number.isFinite(Number(a.balance)) ? Number(a.balance) : null,
    // Compte perdu d'après Deltalytix : drawdown configuré et plus aucune marge de perte.
    breached: isBreached(m, a),
    // Premier jour tradé : sert de date d'activation (PA) ou d'achat (challenge) à l'import.
    firstTradeDay: days.length ? days[0] : null,
    lastTradeDay: lastDay,
    // Comptes masqués dans le tableau de bord Deltalytix (groupe « Hidden Accounts ») : ignorés à l'import.
    hidden: a.hidden === true || !!(a.group && a.group.name === 'Hidden Accounts'),
  };
}

// Comptes Contralytix de l'utilisateur (même règle que l'application : créés par lui, ou rattachés
// à un de ses traders, créé par lui ou dont l'e-mail est celui de son compte).
async function userAccounts(db, userId, email) {
  // E-mail comparé sans tenir compte des majuscules (ilike), caractères spéciaux neutralisés.
  const em = String(email || '').trim().replace(/["\\,()]/g, '').replace(/([%_])/g, '\\$1');
  const orTraders = [`created_by.eq.${userId}`, ...(em ? [`email.ilike."${em}"`] : [])].join(',');
  const { data: traders, error: tErr } = await db.from('traders').select('id').or(orTraders);
  if (tErr) throw new Error(tErr.message);
  const ids = (traders || []).map((t) => `"${String(t.id).replace(/"/g, '')}"`);
  const orAccounts = [`created_by.eq.${userId}`, ...(ids.length ? [`trader_id.in.(${ids.join(',')})`] : [])].join(',');
  const { data: accounts, error } = await db.from('accounts').select('id, account_number, type, status').or(orAccounts);
  if (error) throw new Error(error.message);
  return accounts || [];
}

// Synchro « lecture » (radar, santé des comptes, P&L) pour un utilisateur. Partagée par le bouton
// (action 'sync') et par la fonction d'arrière-plan deltalytix-refresh-background (synchro auto, 27/11/2026).
async function runSync(db, user, token, { radar, deadline }) {
  const saveState = (patch) => db.from('broker_connections').update({ ...patch, updated_at: new Date().toISOString() })
    .eq('user_id', user.id).eq('provider', L.PROVIDER);
  const remote = await allAccounts(token, deadline);
  const byNum = new Map();
  const remoteByNum = new Map();
  remote.forEach((a) => {
    const n = normAccNum(a.number || a.accountNumber);
    if (!n) return;
    remoteByNum.set(n, a);
    byNum.set(n, (a.metrics && a.metrics.dailyPnL && typeof a.metrics.dailyPnL === 'object') ? a.metrics.dailyPnL : {});
  });
  const since = new Date(Date.now() - SYNC_DAYS * 86400000).toISOString().slice(0, 10);
  const allMine = await userAccounts(db, user.id, user.email);
  // Connexions broker : plateforme de chaque compte + connexions en retard de synchro
  // (portée connections:read ; absente des autorisations données avant le 13/10/2026).
  const conns = await connectionsOf(token, deadline);
  const connectionsScope = conns.scope;
  const plat = platformMap(conns.list);
  const trades = await recentTradesDaily(token, since, deadline);
  // Santé des comptes (tous types) trouvés dans Deltalytix : actifs, ou sans plateforme connue.
  const health = [];
  allMine.forEach((a) => {
    const k = normAccNum(a.account_number);
    const r = remoteByNum.get(k);
    if (!r && !plat.has(k)) return;
    if (a.status === 'ACTIF' && r) health.push({ accountId: a.id, ...healthOf(r, trades.map.get(k)), platform: plat.get(k) || null });
    else if (plat.has(k)) health.push({ accountId: a.id, platform: plat.get(k), inactive: a.status !== 'ACTIF' });
  });
  // Connexions en retard (corrigé le 23/10/2026) : on renvoie l'identifiant Contralytix des comptes
  // concernés (accountIds) pour que l'alerte nomme exactement les bons. Un trader peut avoir plusieurs
  // connexions de la même plateforme (un login Rithmic par prop firm) : la plateforme ne suffit pas.
  // Un compte présent aussi dans une connexion À JOUR n'est pas signalé (il est bien suivi).
  const stale = [];
  const activeIdByNum = new Map(allMine.filter((a) => a.status === 'ACTIF').map((a) => [normAccNum(a.account_number), a.id]));
  const limit = Date.now() - STALE_DAYS * 86400000;
  const isStale = (c) => { const last = c.lastSyncedAt ? Date.parse(c.lastSyncedAt) : 0; return !last || last < limit; };
  const freshNums = new Set();
  conns.list.filter((c) => !isStale(c)).forEach((c) => (Array.isArray(c.accountNumbers) ? c.accountNumbers : []).forEach((n) => freshNums.add(normAccNum(n))));
  conns.list.filter(isStale).forEach((c) => {
    const nums = (Array.isArray(c.accountNumbers) ? c.accountNumbers : []).map(normAccNum)
      .filter((n) => activeIdByNum.has(n) && !freshNums.has(n));
    if (!nums.length) return;
    stale.push({ service: String(c.service || ''), lastSyncedAt: c.lastSyncedAt || null, accounts: nums.length, accountIds: [...new Set(nums.map((n) => activeIdByNum.get(n)))] });
  });
  const mine = allMine.filter((a) => (a.type === 'PA' || a.type === 'LIVE') && a.status === 'ACTIF');
  const now = new Date().toISOString();
  const rows = [];
  let matched = 0;
  const matchedIds = [];
  const missingIds = [];
  // Challenges actifs (25/11/2026, Calendrier P&L) : leurs journées sont aussi écrites, pour que le
  // calendrier et le P&L du jour les comptent comme dans Deltalytix. Ils restent hors des compteurs
  // (matched / funded / missingIds), qui ne concernent que les comptes financés du Radar.
  const chAct = allMine.filter((a) => a.type === 'CHALLENGE' && a.status === 'ACTIF');
  const seenDays = new Map(); // compte → jours (>= since) renvoyés par Deltalytix à cette synchro
  [...mine, ...chAct].forEach((a) => {
    const isCh = a.type === 'CHALLENGE';
    const k = normAccNum(a.account_number);
    const fromTrades = trades.map.get(k);
    if (!byNum.has(k) && !fromTrades) { if (!isCh) missingIds.push(a.id); return; }
    if (!isCh) matchedIds.push(a.id);
    // dailyPnL d'abord, puis les journées des trades bruts (prioritaires sur la période lue).
    const daily = { ...(byNum.get(k) || {}), ...(fromTrades || {}) };
    // P&L « au-dessus du buffer » (22/11/2026, Trading plan) : c'est exactement metrics.dailyPnL de
    // Deltalytix (considerBuffer). Gardé à part dans pnl_buffer ; pnl reste le P&L brut (Radar).
    // Un jour tradé absent de dailyPnL = tout sous le buffer → 0. Pas de dailyPnL du tout → inconnu.
    const dpRaw = byNum.get(k) || {};
    const dp = {};
    Object.entries(dpRaw).forEach(([day, v]) => { const d = isoDay(day); if (d && Number.isFinite(Number(v))) dp[d] = (dp[d] || 0) + Number(v); });
    const hasDp = Object.keys(dp).length > 0;
    const bufOf = (d) => (hasDp ? Math.round((dp[d] || 0) * 100) / 100 : null);
    if (!isCh) matched++;
    seenDays.set(a.id, new Set());
    let lastOld = null;
    Object.entries(daily).forEach(([day, pnl]) => {
      const d = isoDay(day);
      if (!d || !Number.isFinite(Number(pnl))) return;
      if (d < since) { if (!lastOld || d > lastOld[0]) lastOld = [d, pnl]; return; }
      seenDays.get(a.id).add(d);
      rows.push({ user_id: user.id, account_id: a.id, day: d, traded: true, pnl: Math.round(Number(pnl) * 100) / 100, pnl_buffer: bufOf(d), source: 'deltalytix', updated_at: now });
    });
    // Aucun trade récent : on écrit quand même le dernier jour tradé connu (point de départ du Radar).
    if (lastOld && !rows.some((r) => r.account_id === a.id)) {
      rows.push({ user_id: user.id, account_id: a.id, day: lastOld[0], traded: true, pnl: Math.round(Number(lastOld[1]) * 100) / 100, pnl_buffer: bufOf(lastOld[0]), source: 'deltalytix', updated_at: now });
    }
  });
  // Pointages écrits seulement si le Radar est activé (le navigateur l'indique ; absent = oui).
  if (radar === false) rows.length = 0;
  // Journées corrigées à la main (source 'edited') ou importées d'un relevé Tradovate / R|Trader Pro
  // (source 'tradovate' / 'rithmic'), 23/11/2026 : jamais remplacées par la synchro, c'est le choix du trader.
  if (rows.length) {
    const ids = [...new Set(rows.map((r) => r.account_id))];
    const { data: edited, error: edErr } = await db.from('dormancy_logs').select('account_id, day').in('account_id', ids).in('source', ['edited', 'added', 'tradovate', 'rithmic']).gte('day', since);
    if (!edErr && edited && edited.length) {
      const skip = new Set(edited.map((e) => e.account_id + '|' + e.day));
      for (let i = rows.length - 1; i >= 0; i--) if (skip.has(rows[i].account_id + '|' + rows[i].day)) rows.splice(i, 1);
    }
  }
  // Journées Deltalytix disparues (25/11/2026) : un jour écrit par une synchro précédente que Deltalytix
  // ne renvoie plus (trade supprimé ou rattaché à un autre compte) est retiré, sinon il gonfle le
  // calendrier P&L. Seulement sur la période lue, pour les comptes trouvés, source 'deltalytix', et
  // seulement si la lecture des trades est complète (sinon un jour pourrait manquer à tort).
  if (rows.length && trades.complete && seenDays.size) {
    const ids = [...seenDays.keys()];
    const { data: old, error: oldErr } = await db.from('dormancy_logs').select('account_id, day').in('account_id', ids).eq('source', 'deltalytix').gte('day', since);
    if (!oldErr && old && old.length) {
      const gone = {};
      old.forEach((r) => { if (!seenDays.get(r.account_id).has(r.day)) (gone[r.account_id] = gone[r.account_id] || []).push(r.day); });
      for (const [accId, days] of Object.entries(gone)) {
        const { error: delErr } = await db.from('dormancy_logs').delete().eq('account_id', accId).eq('source', 'deltalytix').in('day', days);
        if (delErr) console.error('Deltalytix : nettoyage des journées disparues', delErr.message);
      }
    }
  }
  for (let i = 0; i < rows.length; i += 500) {
    let { error } = await db.from('dormancy_logs').upsert(rows.slice(i, i + 500), { onConflict: 'account_id,day' });
    // Colonne pnl_buffer absente (migration 20261122 pas jouée) : on écrit sans, la synchro ne casse pas.
    if (error && /pnl_buffer/.test(error.message || '')) {
      ({ error } = await db.from('dormancy_logs').upsert(rows.slice(i, i + 500).map(({ pnl_buffer, ...r }) => r), { onConflict: 'account_id,day' }));
    }
    if (error) throw new Error(`dormancy_logs : ${error.message}`);
  }
  const dltxPlan = await deltalytixPlanOf(token, deadline);
  await saveState({ last_sync_at: now, last_error: null });
  return { matched, funded: mine.length, matchedIds, missingIds, days: rows.length, syncedAt: now, health, stale, connectionsScope, tradesComplete: trades.complete, dltxPlan };
}

// Une connexion dont l'e-mail Deltalytix est celui d'un AUTRE utilisateur Contralytix (par ex. inscrit
// après coup) est coupée, jetons révoqués chez Deltalytix (18/10/2026). Renvoie l'e-mail si coupée, sinon null.
async function guardOwner(db, user) {
  const { data: conn } = await db.from('broker_connections').select('account_email, token_enc')
    .eq('user_id', user.id).eq('provider', L.PROVIDER).maybeSingle();
  const de = conn && conn.account_email ? String(conn.account_email).trim() : '';
  const same = de && String(user.email || '').trim().toLowerCase() === de.toLowerCase();
  const taken = conn && de && !same ? await L.otherUserWithEmail(db, de, user.id) : false;
  if (taken !== true) return null;
  const t = L.unpackTokens(conn.token_enc);
  if (t) await Promise.all([L.revokeToken(t.refresh_token), L.revokeToken(t.access_token)]);
  await db.from('broker_connections').delete().eq('user_id', user.id).eq('provider', L.PROVIDER);
  return de;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Méthode non autorisée' });
  if (!L.configured()) return json(501, { error: 'not_configured' });
  const deadline = Date.now() + TIME_BUDGET_MS;
  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  const user = await L.supabaseUser(db, event);
  if (!user) return json(401, { error: 'Session invalide, reconnecte-toi.' });

  let body = {};
  try { body = JSON.parse(event.body || '{}'); } catch (e) { return json(400, { error: 'Requête invalide' }); }
  const action = body.action;
  const saveState = (patch) => db.from('broker_connections').update({ ...patch, updated_at: new Date().toISOString() })
    .eq('user_id', user.id).eq('provider', L.PROVIDER);

  try {
    if (action === 'disconnect') {
      // Révoque aussi l'accès chez Deltalytix (refresh token + jeton d'accès), puis efface notre copie.
      const { data: conn } = await db.from('broker_connections').select('token_enc')
        .eq('user_id', user.id).eq('provider', L.PROVIDER).maybeSingle();
      const t = conn ? L.unpackTokens(conn.token_enc) : null;
      if (t) await Promise.all([L.revokeToken(t.refresh_token), L.revokeToken(t.access_token)]);
      await db.from('broker_connections').delete().eq('user_id', user.id).eq('provider', L.PROVIDER);
      return json(200, { connected: false });
    }

    // Contrôle à chaque action (18/10/2026) : voir guardOwner.
    const cut = await guardOwner(db, user);
    if (cut) return json(409, { error: 'email_other_user', code: 'email_other_user', email: cut });
    const token = await L.accessTokenFor(db, user.id);

    if (action === 'accounts') {
      const raw = await allAccounts(token, deadline);
      const conns = await connectionsOf(token, deadline);
      const plat = platformMap(conns.list);
      const accounts = raw.map(slimAccount).filter((a) => a.number)
        .map((a) => ({ ...a, platform: plat.get(normAccNum(a.number)) || null }));
      await saveState({ last_error: null });
      return json(200, { accounts, connectionsScope: conns.scope });
    }

    if (action === 'sync') return json(200, await runSync(db, user, token, { radar: body.radar, deadline }));

    // ---- Profil › Connexions (12/12/2026) : connexions Tradovate / Rithmic du compte Deltalytix ----
    // Les erreurs de ces actions ne touchent pas last_error (ce n'est pas la synchro qui échoue).
    const connErr = (e) => {
      const code = e.code || 'error';
      if (code === 'token_invalid') return json(409, { error: 'Deltalytix a refusé l’accès. Reconnecte Deltalytix.', code });
      if (code === 'insufficient_scope') return json(403, { error: 'Reconnecte Deltalytix pour autoriser Contralytix à gérer tes connexions.', code });
      if (code === 'timeout') return json(202, { pending: true, error: 'Deltalytix travaille encore : la liste se mettra à jour dans un instant.', code });
      const detail = e.detail || String(e.message || '').replace(/^HTTP \d+\s*/, '');
      return json(e.status === 422 || e.status === 400 ? 422 : 502, { error: detail ? `Deltalytix : ${detail}` : 'Deltalytix a renvoyé une erreur. Réessaie plus tard.', code });
    };
    if (action === 'connections') {
      try {
        const out = await L.dltx(token, '/connections?limit=100', deadline);
        const list = (Array.isArray(out && out.data) ? out.data : []).map((c) => ({
          id: c.id, service: String(c.service || ''), externalId: c.externalId || null, environment: c.environment || null,
          lastSyncedAt: c.lastSyncedAt || null, accountNumbers: Array.isArray(c.accountNumbers) ? c.accountNumbers.slice(0, 60).map(String) : [],
        }));
        return json(200, { connections: list });
      } catch (e) { return connErr(e); }
    }
    if (action === 'connection_sync') {
      const id = String(body.id || '');
      if (!/^[\w-]{1,80}$/.test(id)) return json(400, { error: 'Connexion inconnue.' });
      try {
        const r = await L.dltxPost(token, `/connections/${encodeURIComponent(id)}/sync`, Math.max(2000, deadline - Date.now() - 300));
        return json(200, { status: r && r.status || null, imported: Number(r && r.imported) || 0, duplicates: Number(r && r.duplicates) || 0, warning: r && r.warning || null });
      } catch (e) {
        if (/DUPLICATE_TRADES/i.test(String(e.message || ''))) return json(200, { status: 'completed', imported: 0, duplicates: 0 });
        return connErr(e);
      }
    }
    if (action === 'connection_create') {
      // Seul Rithmic est créé depuis Contralytix (Tradovate : tableau de bord Deltalytix, limite de leur API).
      // Identifiants transmis tels quels à Deltalytix, jamais enregistrés ni journalisés ici.
      const username = String(body.username || '').trim(), password = String(body.password || '');
      const systemName = String(body.systemName || '').trim(), gatewayId = String(body.gatewayId || '').trim();
      const historyStartDate = String(body.historyStartDate || '');
      if (!username || !password || !systemName || !/^\d{4}-\d{2}-\d{2}$/.test(historyStartDate) || username.length > 120 || password.length > 200 || systemName.length > 80 || gatewayId.length > 40) {
        return json(400, { error: 'Renseigne l’identifiant, le mot de passe, le système Rithmic et la date de début.' });
      }
      const payload = { service: 'rithmic-protocol', username, password, systemName, historyStartDate };
      if (gatewayId) payload.gatewayId = gatewayId;
      try {
        const r = await L.dltxPost(token, '/connections', Math.max(2000, deadline - Date.now() - 300), payload);
        return json(201, { id: r && r.id, accountNumbers: Array.isArray(r && r.accountNumbers) ? r.accountNumbers.map(String) : [], imported: Number(r && r.imported) || 0, duplicates: Number(r && r.duplicates) || 0, warning: r && r.warning || null });
      } catch (e) { return connErr(e); }
    }

    return json(400, { error: 'Action inconnue' });
  } catch (e) {
    const code = e.code || 'error';
    if (code === 'not_connected') return json(409, { error: 'not_connected', code });
    if (code === 'migration_missing') return json(500, { error: 'migration_missing', code });
    console.error('Deltalytix :', code, e.message);
    try { await saveState({ last_error: code }); } catch (_) { /* */ }
    const msg = {
      token_invalid: 'Deltalytix a refusé l’accès (autorisation retirée ou expirée). Reconnecte Deltalytix.',
      timeout: 'Deltalytix met trop de temps à répondre. Réessaie dans un instant.',
      unreachable: 'Deltalytix est injoignable pour le moment. Réessaie plus tard.',
      api_error: 'Deltalytix a renvoyé une erreur. Réessaie plus tard.',
    }[code] || 'Erreur pendant l’échange avec Deltalytix. Réessaie plus tard.';
    return json(code === 'token_invalid' ? 409 : 502, { error: msg, code });
  }
};

exports.runSync = runSync;
exports.guardOwner = guardOwner;
exports._test = { slimAccount, normAccNum, healthOf, platformMap, recentTradesDaily };
