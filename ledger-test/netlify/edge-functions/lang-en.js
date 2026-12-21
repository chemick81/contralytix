// netlify/edge-functions/lang-en.js
//
// Version anglaise de la page d'accueil (21/12/2026). Google a classé https://contralytix.fr/?lang=en
// en « Autre page avec balise canonique correcte » : le HTML envoyé par le serveur portait la canonique
// française (https://contralytix.fr/), corrigée seulement ensuite par le script de la page.
// Pour ?lang=en uniquement, on réécrit l'en-tête avant l'envoi : canonique et og:url vers ?lang=en,
// <html lang="en">, titre, description, og:locale et textes de partage en anglais. Chaque langue a ainsi
// sa propre canonique, comme le demandent les balises hreflang. Toute autre adresse passe sans changement.

const EN_URL = 'https://contralytix.fr/?lang=en';
const EN_TITLE = 'Contralytix — Prop Firm Account Money Management';
const EN_DESC = 'Contralytix, money management for prop firm traders: Challenge, PA and Live accounts, costs, payouts and real net, next payout computed from each prop firm’s rules, inactivity radar.';

const attr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export function rewriteEnglishHead(html) {
  const head = html.indexOf('</head>');
  if (head < 0) return html;
  let h = html.slice(0, head);
  const rest = html.slice(head);
  h = h
    .replace(/<html lang="fr"/, '<html lang="en"')
    .replace(/<title>[^<]*<\/title>/, `<title>${EN_TITLE}</title>`)
    .replace(/<link rel="canonical" href="[^"]*"\s*\/?>/, `<link rel="canonical" href="${EN_URL}" />`)
    .replace(/<meta name="description" content="[^"]*"\s*\/?>/, `<meta name="description" content="${attr(EN_DESC)}" />`)
    .replace(/<meta property="og:locale" content="[^"]*"\s*\/?>/, '<meta property="og:locale" content="en_US" />')
    .replace(/<meta property="og:url" content="[^"]*"\s*\/?>/, `<meta property="og:url" content="${EN_URL}" />`)
    .replace(/<meta property="og:title" content="[^"]*"\s*\/?>/, `<meta property="og:title" content="${attr(EN_TITLE)}" />`)
    .replace(/<meta property="og:description" content="[^"]*"\s*\/?>/, `<meta property="og:description" content="${attr(EN_DESC)}" />`)
    .replace(/<meta name="twitter:title" content="[^"]*"\s*\/?>/, `<meta name="twitter:title" content="${attr(EN_TITLE)}" />`)
    .replace(/<meta name="twitter:description" content="[^"]*"\s*\/?>/, `<meta name="twitter:description" content="${attr(EN_DESC)}" />`);
  return h + rest;
}

export default async (request, context) => {
  const url = new URL(request.url);
  if (url.searchParams.get('lang') !== 'en') return; // rien à faire : réponse normale
  const res = await context.next();
  const type = res.headers.get('content-type') || '';
  if (!res.ok || !type.includes('text/html')) return res;
  const html = rewriteEnglishHead(await res.text());
  const headers = new Headers(res.headers);
  headers.delete('content-length');
  headers.set('content-language', 'en');
  return new Response(html, { status: res.status, headers });
};

export const config = { path: '/' };
