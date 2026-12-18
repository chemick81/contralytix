// netlify/functions/helious.js
//
// Lecture des données de marché Helious pour l'application (18/12/2026). Ne lit QUE la copie gardée
// par helious-refresh.js (Netlify Blobs) : aucun appel Helious par visite.
//
// Accès : session Supabase obligatoire. Admins toujours ; autres utilisateurs seulement si
// Admin › Réglages › « Données de marché Helious » est ouvert (app_settings.global.heliousPublic).
// Tant que ce réglage est coupé, les données ne sortent pas vers les abonnés (conditions Helious :
// l'usage commercial et la redistribution relèvent de la formule Ultimate / d'un accord écrit).
//
// GET                    → { vol, feed, calendar, earnings, rateodds, source }   (+ budget pour un admin)
// GET ?raw=1  (admin)    → ajoute la réponse brute de /v1/vol (format à vérifier)
// POST {refresh:"vol"}   (admin) → relevé immédiat, compté dans le budget du mois
//
// Premier passage : si un jeu de données n'a jamais été relevé, la lecture déclenche UN relevé
// (au plus une tentative toutes les 6 h par jeu de données), pour ne pas attendre le prochain créneau.

const A = require('./_ai-lib');
const H = require('./_helious-lib');

const SOURCE = { name: 'Helious', url: 'https://helious.io', cite: 'Helious, https://helious.io' };

async function heliousPublic(client) {
  try {
    const { data } = await client.from('app_settings').select('value').eq('key', 'global').maybeSingle();
    return !!(data && data.value && data.value.heliousPublic);
  } catch (e) { return false; }
}

exports.handler = async (event) => {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' };
  const out = (status, body) => ({ statusCode: status, headers, body: JSON.stringify(body) });
  try {
    H.connect(event);
    const client = A.db();
    const user = await A.userFromEvent(client, event);
    if (!user) return out(401, { error: 'Session requise.' });
    if (!user.isAdmin && !(await heliousPublic(client))) return out(403, { error: 'Données de marché non ouvertes.', code: 'closed' });

    if (event.httpMethod === 'POST') {
      if (!user.isAdmin) return out(403, { error: 'Réservé aux admins.' });
      let body = {}; try { body = JSON.parse(event.body || '{}'); } catch (e) {}
      const name = String(body.refresh || '');
      if (!H.DATASETS.includes(name)) return out(400, { error: 'Jeu de données inconnu.' });
      const r = await H.refresh(name, { translateMs: 6000 });
      const b = await H.budget();
      return out(200, { result: r, budget: { used: b.used, cap: H.cap(), creditsLeft: b.creditsLeft, log: (b.log || []).slice(-12) } });
    }

    // Amorçage : jeu de données jamais relevé, dernière tentative il y a plus de 6 h.
    if (process.env.HELIOUS_API_KEY) {
      for (const n of H.DATASETS) {
        const d = await H.getJSON('ds_' + n);
        if (d && d.at) continue;
        if (d && d.tried && Date.now() - new Date(d.tried).getTime() < 6 * 3600e3) continue;
        await H.refresh(n, { translate: false });
        break; // un seul relevé par lecture : la fonction doit répondre vite
      }
    }

    const qs = event.queryStringParameters || {};
    const data = await H.readAll({ withRaw: user.isAdmin && qs.raw === '1' });
    data.source = SOURCE;
    data.configured = !!process.env.HELIOUS_API_KEY;
    if (user.isAdmin) {
      const b = await H.budget();
      data.budget = { used: b.used, cap: H.cap(), creditsLeft: b.creditsLeft, month: b.month, log: (b.log || []).slice(-12) };
    } else {
      // Les erreurs techniques restent pour les admins.
      H.DATASETS.forEach((n) => { if (data[n]) data[n].error = data[n].error ? 'indisponible' : null; });
    }
    return out(200, data);
  } catch (err) {
    console.error('helious :', String(err && err.message || err).replace(/hel_[A-Za-z0-9_-]+/g, '[clé]'));
    return out(500, { error: 'Données de marché indisponibles.' });
  }
};
