// Outils communs aux fonctions qui postent dans Discord (roulette, duels).
// Le tiret bas au début du nom empêche Vercel d'en faire une route publique.
const DATA = require("../data.js");

const PERSOS = new Set(DATA.persos);
const FILMS = new Set(DATA.films);
const STYLES = new Set(DATA.styles);
const LINK_RE = /https?:|www\.|discord\.gg|\.(com|fr|net|org|gg|io)\b/i;
const WEBHOOK_RE = /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/;

// Caractères de contrôle, sauts de ligne et caractères invisibles (construits par code).
const INVISIBLE = new RegExp("[" + [[0x00, 0x1f], [0x7f, 0x7f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff]]
  .map(([a, b]) => String.fromCharCode(a) + "-" + String.fromCharCode(b)).join("") + "]", "g");

// Texte libre : on retire sauts de ligne, caractères invisibles, liens masqués et blocs de code.
function cleanText(value, max) {
  const s = String(value ?? "")
    .replace(INVISIBLE, " ")
    .replace(/[`<>\[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(s).slice(0, max).join("").trim();
}

// Échappe la mise en forme Discord (gras, italique, barré, spoiler).
const escapeMd = s => s.replace(/([\\*_~|])/g, "\\$1");

// Accepte suno.com/song/…, suno.com/s/… et suno.com/embed/…, renvoie un lien propre.
function normalizeSuno(raw) {
  let u;
  try { u = new URL(String(raw ?? "").trim()); } catch (e) { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  if (!["suno.com", "www.suno.com", "app.suno.ai"].includes(u.hostname.toLowerCase())) return null;
  const m = u.pathname.match(/^\/(song|s|embed)\/([A-Za-z0-9-]{4,64})\/?$/);
  if (!m) return null;
  return "https://suno.com/" + (m[1] === "embed" ? "song" : m[1]) + "/" + m[2];
}

// Un style simple ou deux styles différents séparés par « × », tous tirés de la liste.
function validStyle(s) {
  const parts = String(s).split(" × ");
  if (parts.length > 2 || !parts.every(p => STYLES.has(p))) return false;
  return parts.length === 1 || parts[0] !== parts[1];
}

const tirageValide = (perso, film, style) => PERSOS.has(perso) && FILMS.has(film) && validStyle(style);

const webhookValide = url => WEBHOOK_RE.test(String(url || ""));

const ipDe = req => String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "inconnue";

function lireCorps(req) {
  let b = req.body;
  if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = null; } }
  return b && typeof b === "object" && !Array.isArray(b) ? b : null;
}

// Poste un message ; renvoie { ok } ou { ok:false, code, error } prêt à renvoyer au navigateur.
async function poster(webhook, payload) {
  let r;
  try {
    r = await fetch(webhook + (webhook.includes("?") ? "&" : "?") + "wait=true", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
  } catch (e) {
    return { ok: false, code: 502, error: "Discord ne répond pas, réessaie dans un instant." };
  }
  if (r.status === 429) return { ok: false, code: 503, error: "Discord est saturé, réessaie dans une minute." };
  if (!r.ok) {
    console.error("Discord a refusé le message", r.status, await r.text().catch(() => ""));
    return { ok: false, code: 502, error: "Discord a refusé le message (code " + r.status + ")." };
  }
  let message = null;
  try { message = await r.json(); } catch (e) {}   // réponse sans contenu : le message est parti quand même
  return { ok: true, message };
}

// Serveur et salon d'un webhook (pour fabriquer un lien direct vers un message). Gardé en mémoire.
const cacheWebhooks = new Map();
async function infosWebhook(webhook) {
  if (cacheWebhooks.has(webhook)) return cacheWebhooks.get(webhook);
  try {
    const r = await fetch(webhook.split("?")[0]);
    if (!r.ok) return null;
    const j = await r.json();
    const infos = { guild_id: j.guild_id || null, channel_id: j.channel_id || null };
    if (infos.guild_id) cacheWebhooks.set(webhook, infos);
    return infos;
  } catch (e) {
    return null;
  }
}

module.exports = { PERSOS, FILMS, STYLES, LINK_RE, cleanText, escapeMd, normalizeSuno, validStyle, tirageValide, webhookValide, ipDe, lireCorps, poster, infosWebhook };
