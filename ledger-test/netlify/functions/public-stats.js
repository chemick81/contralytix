// netlify/functions/public-stats.js
//
// Chiffres publics de la page d'accueil (14/12/2026) : comptes suivis, formules et prop firms du
// catalogue, et la liste des prop firms du catalogue (nom + site) pour le bandeau des logos.
// Aucune donnée personnelle : uniquement des comptages, arrondis vers le bas, et chaque chiffre
// n'est renvoyé que s'il dépasse un seuil (pour ne jamais afficher un chiffre faible).
// Cache 1 h en mémoire + Cache-Control 1 h (navigateur / CDN).

const { createClient } = require('@supabase/supabase-js');

const TTL = 60 * 60 * 1000;
let cache = { at: 0, body: null };

// Seuils d'affichage et arrondi « 300+ ».
const RULES = {
  accounts: { min: 100, step: 100 },
  traders: { min: 100, step: 50 },
  formulas: { min: 30, step: 10 },
  firms: { min: 5, step: 1 },
  payouts: { min: 50000, step: 10000 },
};
function shown(key, n) {
  const r = RULES[key];
  if (!r || !Number.isFinite(n) || n < r.min) return null;
  const v = Math.floor(n / r.step) * r.step;
  return { value: v, plus: v < n };
}

exports.handler = async () => {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' };
  try {
    if (!cache.body || Date.now() - cache.at > TTL) {
      const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
      const count = async (table, filter) => {
        let q = sb.from(table).select('id', { count: 'exact', head: true });
        if (filter) q = filter(q);
        const { count: c, error } = await q;
        if (error) throw error;
        return c || 0;
      };
      const [accounts, traders, formulas] = await Promise.all([
        count('accounts'),
        count('profiles'),
        count('propfirm_programs', q => q.eq('active', true)),
      ]);
      const { data: progs, error: e1 } = await sb.from('propfirm_programs').select('propfirm_id').eq('active', true);
      if (e1) throw e1;
      const byFirm = new Map();
      (progs || []).forEach(p => byFirm.set(p.propfirm_id, (byFirm.get(p.propfirm_id) || 0) + 1));
      const ids = [...byFirm.keys()];
      let firms = [];
      if (ids.length) {
        const { data: f, error: e2 } = await sb.from('propfirms').select('id,name,website,logo_url').in('id', ids);
        if (e2) throw e2;
        firms = (f || []).map(x => ({ name: x.name, website: x.website || '', logoUrl: x.logo_url || '', n: byFirm.get(x.id) || 0 }))
          .sort((a, b) => b.n - a.n).map(({ n, ...rest }) => rest);
      }
      let payoutsTotal = 0;
      const { data: pays, error: e3 } = await sb.from('payouts').select('amount');
      if (!e3) payoutsTotal = (pays || []).reduce((s, p) => s + (Number(p.amount) || 0), 0);
      cache = {
        at: Date.now(),
        body: {
          stats: {
            accounts: shown('accounts', accounts),
            traders: shown('traders', traders),
            formulas: shown('formulas', formulas),
            firms: shown('firms', firms.length),
            payouts: shown('payouts', payoutsTotal),
          },
          firms,
        },
      };
    }
    return { statusCode: 200, headers, body: JSON.stringify(cache.body) };
  } catch (err) {
    console.error('public-stats :', err.message);
    if (cache.body) return { statusCode: 200, headers, body: JSON.stringify(cache.body) };
    return { statusCode: 500, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ error: 'Chiffres indisponibles' }) };
  }
};
