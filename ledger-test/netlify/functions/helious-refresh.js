// netlify/functions/helious-refresh.js
//
// Fonction planifiée (voir netlify.toml) : relevé des données Helious du lundi au vendredi à 6:00 et
// 17:00 UTC, dans le budget de la formule gratuite (100 appels / mois). Le détail du budget et du plan
// de relevés est dans _helious-lib.js. Netlify refuse l'appel HTTP direct d'une fonction planifiée (403) :
// pour un relevé manuel, utiliser Admin › Réglages › Données de marché Helious.

const H = require('./_helious-lib');

exports.handler = async (event) => {
  try {
    const r = await H.runScheduled(event);
    console.log('helious-refresh :', JSON.stringify({ todo: r.todo, ok: r.results.map((x) => x.name + ':' + (x.ok ? 'ok' : x.code)), used: r.used, cap: r.cap }));
    return { statusCode: 200, body: JSON.stringify({ todo: r.todo, used: r.used, cap: r.cap }) };
  } catch (err) {
    console.error('helious-refresh :', String(err && err.message || err).replace(/hel_[A-Za-z0-9_-]+/g, '[clé]'));
    return { statusCode: 500, body: JSON.stringify({ error: 'échec du relevé' }) };
  }
};
