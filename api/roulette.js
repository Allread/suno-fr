// Fonction serveur Vercel : reçoit un son de la Roulette à Idées et le poste dans #roulette.
// L'URL du webhook Discord n'est jamais envoyée au navigateur : elle vit dans la
// variable d'environnement DISCORD_WEBHOOK_URL (réglages du projet Vercel).
const DATA = require("../data.js");

const PERSOS = new Set(DATA.persos);
const FILMS = new Set(DATA.films);
const STYLES = new Set(DATA.styles);
const COOLDOWN_MS = 60 * 1000;          // 1 envoi par minute et par adresse IP
const LINK_RE = /https?:|www\.|discord\.gg|\.(com|fr|net|org|gg|io)\b/i;
const lastByIp = new Map();             // anti-spam simple, en mémoire de l'instance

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
  const parts = s.split(" × ");
  if (parts.length > 2 || !parts.every(p => STYLES.has(p))) return false;
  return parts.length === 1 || parts[0] !== parts[1];
}

module.exports = async (req, res) => {
  const reply = (code, body) => res.status(code).json(body);
  const fail = (code, error) => reply(code, { ok: false, error });

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return fail(405, "Méthode non autorisée.");
  }

  const webhook = process.env.DISCORD_WEBHOOK_URL || "";
  if (!/^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+/.test(webhook)) {
    return fail(500, "Le webhook Discord n'est pas configuré sur le serveur.");
  }

  let b = req.body;
  if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = null; } }
  if (!b || typeof b !== "object") return fail(400, "Requête invalide.");

  // Pot de miel : un robot a rempli le champ caché. On fait semblant que tout va bien.
  if (b.website) return reply(200, { ok: true });

  const pseudo = cleanText(b.pseudo, 32);
  const titre = cleanText(b.titre, 80);
  const lien = normalizeSuno(b.lien);
  const perso = String(b.perso ?? "");
  const film = String(b.film ?? "");
  const style = String(b.style ?? "");

  if (!pseudo) return fail(400, "Indique ton pseudo Discord.");
  if (LINK_RE.test(pseudo) || LINK_RE.test(titre)) return fail(400, "Pas de lien dans le pseudo ou le titre.");
  if (!lien) return fail(400, "Ce lien ne ressemble pas à un lien Suno.");
  if (!PERSOS.has(perso) || !FILMS.has(film) || !validStyle(style)) {
    return fail(400, "Ce tirage ne vient pas de la roulette.");
  }

  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "inconnue";
  const now = Date.now();
  const last = lastByIp.get(ip) || 0;
  if (now - last < COOLDOWN_MS) {
    return fail(429, "Attends encore " + Math.ceil((COOLDOWN_MS - (now - last)) / 1000) + " s avant de reposter.");
  }
  if (lastByIp.size > 5000) lastByIp.clear();
  lastByIp.set(ip, now);

  const payload = {
    username: "Roulette à Idées",
    allowed_mentions: { parse: [] },   // aucun @everyone, @here, rôle ou membre ne peut être mentionné
    content: "🎰 **" + escapeMd(pseudo) + "** a relevé le défi de la Roulette !\n" + lien,
    embeds: [{
      title: titre ? escapeMd(titre) : "Nouveau son de la Roulette",
      url: lien,
      color: 0xf3c34a,
      fields: [
        { name: "🎭 Personnage", value: perso, inline: true },
        { name: "🎬 Film", value: film, inline: true },
        { name: "🎵 Style", value: style, inline: true }
      ],
      footer: { text: "La Roulette à Idées · Suno France" },
      timestamp: new Date(now).toISOString()
    }]
  };

  let r;
  try {
    r = await fetch(webhook + (webhook.includes("?") ? "&" : "?") + "wait=true", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
  } catch (e) {
    lastByIp.delete(ip);
    return fail(502, "Discord ne répond pas, réessaie dans un instant.");
  }

  if (r.status === 429) {
    lastByIp.delete(ip);
    return fail(503, "Discord est saturé, réessaie dans une minute.");
  }
  if (!r.ok) {
    lastByIp.delete(ip);
    console.error("Discord a refusé le message", r.status, await r.text().catch(() => ""));
    return fail(502, "Discord a refusé le message (code " + r.status + ").");
  }
  return reply(200, { ok: true });
};
