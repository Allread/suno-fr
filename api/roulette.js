// Fonction serveur Vercel : reçoit un son de la Roulette à Idées et le poste dans #roulette.
// L'URL du webhook Discord n'est jamais envoyée au navigateur : elle vit dans la
// variable d'environnement DISCORD_WEBHOOK_URL (réglages du projet Vercel).
const { LINK_RE, cleanText, escapeMd, normalizeSuno, tirageValide, webhookValide, ipDe, lireCorps, poster } = require("./_discord.js");

const COOLDOWN_MS = 60 * 1000;          // 1 envoi par minute et par adresse IP
const lastByIp = new Map();             // anti-spam simple, en mémoire de l'instance

module.exports = async (req, res) => {
  const reply = (code, body) => res.status(code).json(body);
  const fail = (code, error) => reply(code, { ok: false, error });

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return fail(405, "Méthode non autorisée.");
  }

  const webhook = process.env.DISCORD_WEBHOOK_URL || "";
  if (!webhookValide(webhook)) return fail(500, "Le webhook Discord n'est pas configuré sur le serveur.");

  const b = lireCorps(req);
  if (!b) return fail(400, "Requête invalide.");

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
  if (!tirageValide(perso, film, style)) return fail(400, "Ce tirage ne vient pas de la roulette.");

  const ip = ipDe(req);
  const now = Date.now();
  const last = lastByIp.get(ip) || 0;
  if (now - last < COOLDOWN_MS) {
    return fail(429, "Attends encore " + Math.ceil((COOLDOWN_MS - (now - last)) / 1000) + " s avant de reposter.");
  }
  if (lastByIp.size > 5000) lastByIp.clear();
  lastByIp.set(ip, now);

  const envoi = await poster(webhook, {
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
  });
  if (!envoi.ok) {
    lastByIp.delete(ip);
    return fail(envoi.code, envoi.error);
  }
  return reply(200, { ok: true });
};
