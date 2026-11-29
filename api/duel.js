// Fonction serveur Vercel : les Duels.
// 1. « lancer » : un membre poste un défi (tirage + son) dans #duels. Il reçoit un lien de défi.
// 2. « voir » : la page affiche le tirage d'un défi, sans dévoiler le son du lanceur.
// 3. « relever » : un autre membre répond avec son son ; le duel est posté avec un sondage Discord de 7 jours.
//
// Pas de base de données : le défi est rangé dans le lien lui-même, chiffré et signé (AES-256-GCM),
// donc personne ne peut lire le son du lanceur ni modifier le tirage.
// Les webhooks vivent dans des variables d'environnement (jamais envoyées au navigateur) :
// DISCORD_WEBHOOK_DUELS pour #duels (les duels et leurs sondages), DISCORD_WEBHOOK_DEFIS pour #défis
// (l'annonce des défis et des duels en cours). Sans DISCORD_WEBHOOK_DEFIS, les défis sont annoncés dans #duels.
const crypto = require("crypto");
const { LINK_RE, cleanText, escapeMd, normalizeSuno, tirageValide, webhookValide, ipDe, lireCorps, poster, infosWebhook } = require("./_discord.js");
const { creerLimiteur } = require("./_ia.js");

const DUREE_DEFI_MS = 14 * 24 * 3600 * 1000;   // un défi reste ouvert 14 jours
const DUREE_VOTE_H = 168;                       // sondage Discord : 7 jours
const COULEUR = 0xe0533d;

const limiteLancer = creerLimiteur({ parHeure: 3, maxJour: 200, ecartMs: 60 * 1000, nom: "défis" });
const limiteRelever = creerLimiteur({ parHeure: 3, maxJour: 200, ecartMs: 60 * 1000, nom: "duels" });
const deja = new Set();                         // anti-doublon (défi + IP, défi + son), en mémoire de l'instance

const webhook = () => process.env.DISCORD_WEBHOOK_DUELS || "";
const webhookDefis = () => webhookValide(process.env.DISCORD_WEBHOOK_DEFIS) ? process.env.DISCORD_WEBHOOK_DEFIS : webhook();
const site = () => {
  const s = String(process.env.SITE_URL || "").replace(/\/+$/, "");
  return /^https:\/\/[\w.-]+$/.test(s) ? s : "https://suno-fr.vercel.app";
};
const cle = () => crypto.createHash("sha256").update("duels-v1|" + (process.env.DUELS_SECRET || webhook())).digest();

function sceller(defi) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", cle(), iv);
  const chiffre = Buffer.concat([c.update(JSON.stringify(defi), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), chiffre]).toString("base64url");
}

// Renvoie le défi, ou null si le lien est abîmé, modifié ou signé avec une autre clé.
function ouvrir(jeton) {
  const s = String(jeton || "");
  if (s.length < 40 || s.length > 2000 || !/^[\w-]+$/.test(s)) return null;
  try {
    const brut = Buffer.from(s, "base64url");
    const d = crypto.createDecipheriv("aes-256-gcm", cle(), brut.subarray(0, 12));
    d.setAuthTag(brut.subarray(12, 28));
    const defi = JSON.parse(Buffer.concat([d.update(brut.subarray(28)), d.final()]).toString("utf8"));
    return defi && defi.v === 1 && typeof defi.i === "string" ? defi : null;
  } catch (e) {
    return null;
  }
}

const memePseudo = (x, y) => x.toLowerCase().replace(/\s+/g, "") === y.toLowerCase().replace(/\s+/g, "");

// Texte d'une réponse du sondage : 55 caractères au plus.
function reponse(pseudo, titre) {
  const t = titre ? pseudo + " · " + titre : pseudo;
  const c = Array.from(t);
  return c.length <= 55 ? t : c.slice(0, 54).join("").trim() + "…";
}

function lireMembre(b) {
  const pseudo = cleanText(b.pseudo, 32);
  const titre = cleanText(b.titre, 80);
  const lien = normalizeSuno(b.lien);
  if (!pseudo) return { error: "Indique ton pseudo Discord." };
  if (LINK_RE.test(pseudo) || LINK_RE.test(titre)) return { error: "Pas de lien dans le pseudo ou le titre." };
  if (!lien) return { error: "Ce lien ne ressemble pas à un lien Suno." };
  return { pseudo, titre, lien };
}

function lireDefi(jeton, maintenant) {
  const defi = ouvrir(jeton);
  if (!defi) return { code: 404, error: "Ce lien de défi est invalide. Vérifie que tu l'as copié en entier." };
  if (!(defi.e > maintenant)) return { code: 410, error: "Ce défi a expiré : les défis restent ouverts 14 jours." };
  return { defi };
}

// Prévient #défis qu'un duel vient de commencer, avec un lien direct vers le duel dans #duels.
// Seulement si #défis a son propre webhook. Un échec ici n'annule pas le duel, déjà posté.
async function annoncerDuel(defi, m, jeton, message, maintenant) {
  const cible = process.env.DISCORD_WEBHOOK_DEFIS || "";
  if (!webhookValide(cible) || cible === webhook()) return;
  try {
    const salon = message && message.channel_id;
    let serveur = message && message.guild_id;
    if (salon && !serveur) serveur = ((await infosWebhook(webhook())) || {}).guild_id;
    const lienDuel = salon && serveur && message.id ? "https://discord.com/channels/" + serveur + "/" + salon + "/" + message.id : "";
    const ou = salon ? "<#" + salon + ">" : "#duels";
    const finVote = Math.floor((maintenant + DUREE_VOTE_H * 3600 * 1000) / 1000);
    const a = escapeMd(defi.a), bb = escapeMd(m.pseudo);
    const envoi = await poster(cible, {
      username: "Duels · Suno France",
      allowed_mentions: { parse: [] },
      content: "🔥 Un défi vient d'être relevé : **" + a + "** contre **" + bb + "** !",
      embeds: [{
        title: "⚔️ Duel en cours : " + a + " contre " + bb,
        url: lienDuel || undefined,
        color: COULEUR,
        description: "Écoutez les deux sons et votez dans " + ou + " jusqu'au <t:" + finVote + ":f>."
          + (lienDuel ? "\n👉 [Aller au duel et voter](" + lienDuel + ")" : "")
          + "\n\nLe défi reste ouvert : [le relever à ton tour](" + site() + "/duels/?d=" + jeton + ")",
        fields: [
          { name: "🎭 Personnage", value: defi.p, inline: true },
          { name: "🎬 Film", value: defi.f, inline: true },
          { name: "🎵 Style", value: defi.s, inline: true }
        ],
        timestamp: new Date(maintenant).toISOString()
      }]
    });
    if (!envoi.ok) console.error("Annonce du duel dans #défis impossible :", envoi.error);
  } catch (e) {
    console.error("Annonce du duel dans #défis impossible :", e.message);
  }
}

const memoriser = cleDoublon => {
  if (deja.size > 5000) deja.clear();
  deja.add(cleDoublon);
};

module.exports = async (req, res) => {
  const reply = (code, body) => res.status(code).json(body);
  const fail = (code, error, extra) => reply(code, Object.assign({ ok: false, error }, extra || {}));

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return fail(405, "Méthode non autorisée.");
  }
  if (!webhookValide(webhook())) return fail(503, "Les duels ne sont pas encore configurés sur le serveur.");

  const b = lireCorps(req);
  if (!b) return fail(400, "Requête invalide.");
  const action = String(b.action || "");
  const maintenant = Date.now();

  // ——— Afficher un défi ———
  if (action === "voir") {
    const d = lireDefi(b.d, maintenant);
    if (d.error) return fail(d.code, d.error);
    return reply(200, { ok: true, defi: { perso: d.defi.p, film: d.defi.f, style: d.defi.s, pseudo: d.defi.a, expire: d.defi.e } });
  }

  if (action !== "lancer" && action !== "relever") return fail(400, "Action inconnue.");

  // Pot de miel : un robot a rempli le champ caché. On fait semblant que tout va bien.
  if (b.website) return reply(200, { ok: true });

  const m = lireMembre(b);
  if (m.error) return fail(400, m.error);
  const ip = ipDe(req);

  // ——— Lancer un défi ———
  if (action === "lancer") {
    const perso = String(b.perso ?? ""), film = String(b.film ?? ""), style = String(b.style ?? "");
    if (!tirageValide(perso, film, style)) return fail(400, "Ce tirage ne vient pas de la roulette.");

    const place = limiteLancer.reserver(ip, maintenant);
    if (!place.ok) return fail(place.code, place.error, place.extra);

    const expire = maintenant + DUREE_DEFI_MS;
    const jeton = sceller({ v: 1, p: perso, f: film, s: style, a: m.pseudo, l: m.lien, t: m.titre, e: expire, i: crypto.randomBytes(8).toString("base64url") });
    const lien = site() + "/duels/?d=" + jeton;

    const envoi = await poster(webhookDefis(), {
      username: "Duels · Suno France",
      allowed_mentions: { parse: [] },
      content: "⚔️ **" + escapeMd(m.pseudo) + "** lance un défi ! Même tirage pour tout le monde : qui relève ?\n👉 [Relever le défi](<" + lien + ">)",
      embeds: [{
        title: "⚔️ Défi de " + escapeMd(m.pseudo),
        url: lien,
        color: COULEUR,
        description: "Crée ton son avec ce tirage, puis réponds via le lien. Chaque réponse ouvre un duel dans #duels, où la commu vote pendant 7 jours.\nDéfi ouvert jusqu'au <t:" + Math.floor(expire / 1000) + ":D>.",
        fields: [
          { name: "🎭 Personnage", value: perso, inline: true },
          { name: "🎬 Film", value: film, inline: true },
          { name: "🎵 Style", value: style, inline: true }
        ],
        footer: { text: "Le son du lanceur reste secret jusqu'au duel" },
        timestamp: new Date(maintenant).toISOString()
      }]
    });
    if (!envoi.ok) {
      place.rembourser();
      return fail(envoi.code, envoi.error);
    }
    return reply(200, { ok: true, lien, expire });
  }

  // ——— Relever un défi ———
  const d = lireDefi(b.d, maintenant);
  if (d.error) return fail(d.code, d.error);
  const defi = d.defi;
  if (memePseudo(m.pseudo, defi.a)) return fail(400, "Tu ne peux pas relever ton propre défi.");
  if (m.lien === defi.l) return fail(400, "Ce son est celui du lanceur : il te faut ton propre son.");
  const cleIp = defi.i + "|ip|" + ip, cleSon = defi.i + "|son|" + m.lien;
  if (deja.has(cleIp) || deja.has(cleSon)) return fail(409, "Tu as déjà relevé ce défi. Un duel par défi, c'est la règle !");

  const place = limiteRelever.reserver(ip, maintenant);
  if (!place.ok) return fail(place.code, place.error, place.extra);

  const a = escapeMd(defi.a), bb = escapeMd(m.pseudo);
  const ligne = (rond, pseudo, titre, lien) => rond + " **" + pseudo + "**" + (titre ? " · *" + escapeMd(titre) + "*" : "") + "\n" + lien;
  const envoi = await poster(webhook(), {
    username: "Duels · Suno France",
    allowed_mentions: { parse: [] },
    content: [
      "⚔️ **DUEL** : **" + a + "** contre **" + bb + "**",
      "🎭 " + escapeMd(defi.p) + " · 🎬 " + escapeMd(defi.f) + " · 🎵 " + escapeMd(defi.s),
      "",
      ligne("🔴", a, defi.t, defi.l),
      ligne("🔵", bb, m.titre, m.lien),
      "",
      "Écoutez les deux sons et votez ci-dessous 👇 (vote ouvert 7 jours)"
    ].join("\n"),
    poll: {
      question: { text: "Quel son tu préfères ?" },
      answers: [
        { poll_media: { text: reponse(defi.a, defi.t), emoji: { name: "🔴" } } },
        { poll_media: { text: reponse(m.pseudo, m.titre), emoji: { name: "🔵" } } }
      ],
      duration: DUREE_VOTE_H,
      allow_multiselect: false,
      layout_type: 1
    }
  });
  if (!envoi.ok) {
    place.rembourser();
    return fail(envoi.code, envoi.error);
  }
  memoriser(cleIp);
  memoriser(cleSon);
  await annoncerDuel(defi, m, String(b.d), envoi.message, maintenant);
  return reply(200, { ok: true });
};

module.exports._interne = {
  sceller, ouvrir, reponse,
  reinitialiser() { limiteLancer.reinitialiser(); limiteRelever.reinitialiser(); deja.clear(); }
};
