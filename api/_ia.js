// Outils communs aux fonctions qui appellent l'IA (paroles, inspiration).
// Le tiret bas au début du nom empêche Vercel d'en faire une route publique.

const ENDPOINT = "https://ai-gateway.vercel.sh/v1/chat/completions";
const ENDPOINT_OPENAI = "https://api.openai.com/v1/chat/completions";
const EFFORTS = new Set(["off", "none", "minimal", "low", "medium", "high"]);   // « off » : réflexion désactivée
const HEURE_MS = 60 * 60 * 1000;

const nombre = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

// Caractères de contrôle et invisibles (construits par code, sans échappement \u).
const INVISIBLE = new RegExp("[" + [[0x00, 0x1f], [0x7f, 0x7f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff]]
  .map(([a, b]) => String.fromCharCode(a) + "-" + String.fromCharCode(b)).join("") + "]", "g");

// Texte d'un formulaire public : une ligne, sans caractères invisibles ni balises.
function nettoyerTexte(valeur, max) {
  const s = String(valeur ?? "").replace(INVISIBLE, " ").replace(/[`<>\[\]{}]/g, "").replace(/\s+/g, " ").trim();
  return Array.from(s).slice(0, max).join("").trim();
}

function ipDe(req) {
  return String(req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || "").split(",")[0].trim() || "inconnue";
}

function jetonIA(req) {
  return process.env.AI_GATEWAY_API_KEY || req.headers["x-vercel-oidc-token"] || process.env.VERCEL_OIDC_TOKEN || "";
}

function lireCorps(req) {
  let b = req.body;
  if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = null; } }
  return b && typeof b === "object" && !Array.isArray(b) ? b : null;
}

// Limites : par IP (fenêtre glissante d'une heure, délai minimal entre deux demandes) et
// globale par jour. Les compteurs vivent dans la mémoire de l'instance : c'est approximatif,
// le vrai plafond reste le crédit AI Gateway.
function creerLimiteur({ parHeure, maxJour, ecartMs, nom }) {
  const parIp = new Map();
  let jour = { cle: "", total: 0 };
  return {
    parHeure,
    reserver(ip, maintenant) {
      const historique = (parIp.get(ip) || []).filter(t => maintenant - t < HEURE_MS);
      if (historique.length && maintenant - historique[historique.length - 1] < ecartMs) {
        return { ok: false, code: 429, error: "Doucement ! Attends quelques secondes avant de relancer.",
          extra: { attente: Math.ceil((ecartMs - (maintenant - historique[historique.length - 1])) / 1000) } };
      }
      if (historique.length >= parHeure) {
        const attente = Math.ceil((HEURE_MS - (maintenant - historique[0])) / 60000);
        return { ok: false, code: 429, error: "Tu as utilisé tes " + parHeure + " " + nom + " de l'heure. Reviens dans " + attente + " min.", extra: { restant: 0 } };
      }
      const cleJour = new Date(maintenant).toISOString().slice(0, 10);
      if (jour.cle !== cleJour) jour = { cle: cleJour, total: 0 };
      if (jour.total >= maxJour) return { ok: false, code: 429, error: "Le plafond du jour est atteint pour tout le monde. Reviens demain !", extra: { restant: 0 } };
      if (parIp.size > 5000) parIp.clear();
      historique.push(maintenant);
      parIp.set(ip, historique);
      jour.total++;
      return {
        ok: true,
        restant: Math.max(0, parHeure - historique.length),
        rembourser() {
          const i = historique.lastIndexOf(maintenant);
          if (i >= 0) historique.splice(i, 1);
          jour.total = Math.max(0, jour.total - 1);
        }
      };
    },
    reinitialiser() { parIp.clear(); jour = { cle: "", total: 0 }; }
  };
}

// « openai:gpt-5.4-mini@none » : appel direct à OpenAI avec la clé OPENAI_API_KEY.
// « mistral/mistral-small » : passage par Vercel AI Gateway.
function lireModele(entree) {
  const [nom, effort] = String(entree).trim().split("@");
  const direct = /^openai:/.test(nom);
  return { id: direct ? nom.slice(7) : nom, direct: direct ? "openai" : null, effort: EFFORTS.has(effort) ? effort : null };
}
const nomModele = m => (m.direct ? m.direct + ":" : "") + m.id + (m.effort ? "@" + m.effort : "");

// Si une clé OpenAI est configurée dans Vercel, GPT passe en premier ; les autres modèles restent en secours.
function avecOpenAI(liste) {
  if (!process.env.OPENAI_API_KEY) return liste;
  const modele = String(process.env.OPENAI_MODELE || "gpt-5.4-mini").replace(/[^\w.:-]/g, "");
  return ["openai:" + modele + "@none"].concat(liste);
}
const iaConfiguree = jeton => !!(jeton || process.env.OPENAI_API_KEY);

async function appelerModele({ id, direct, effort }, messages, jeton, delai, maxTokens) {
  const reflechit = effort && effort !== "none" && effort !== "off";
  let url = ENDPOINT, cle = jeton, corpsRequete;
  if (direct === "openai") {
    // API OpenAI : max_completion_tokens et reasoning_effort ; température laissée par défaut.
    url = ENDPOINT_OPENAI;
    cle = process.env.OPENAI_API_KEY || "";
    corpsRequete = { model: id, messages, max_completion_tokens: reflechit ? maxTokens + 3000 : maxTokens, reasoning_effort: effort && effort !== "off" ? effort : "none" };
  } else {
    corpsRequete = {
      model: id,
      messages,
      max_tokens: reflechit ? maxTokens + 3000 : maxTokens,   // la réflexion compte dans ce plafond
      temperature: 0.8,
      ...(effort === "off" ? { reasoning: { enabled: false } } : effort ? { reasoning: { effort, exclude: true } } : {})
    };
  }
  if (!cle) return { statut: 0, corps: null };
  const ctrl = new AbortController();
  const minuteur = setTimeout(() => ctrl.abort(), delai);
  try {
    const r = await fetch(url, {
      method: "POST",
      signal: ctrl.signal,
      headers: { Authorization: "Bearer " + cle, "Content-Type": "application/json" },
      body: JSON.stringify(corpsRequete)
    });
    const corps = await r.json().catch(() => null);
    return { statut: r.status, corps };
  } catch (e) {
    return { statut: e && e.name === "AbortError" ? 504 : 502, corps: null };
  } finally {
    clearTimeout(minuteur);
  }
}

// Essaie les modèles dans l'ordre jusqu'à ce que « lire » accepte une réponse.
// lire(contenu) renvoie le résultat, ou null si la réponse est inutilisable.
async function essayerModeles({ modeles, messages, jeton, debut, lire, etiquette, maxTokens, delaiModele, delaiTotal }) {
  let dernier = 0, pasActive = false, refus = null;
  for (const modele of modeles.map(lireModele)) {
    const reste = delaiTotal - (Date.now() - debut);
    if (reste < 5000) break;
    const t0 = Date.now();
    const { statut, corps } = await appelerModele(modele, messages, jeton, Math.min(delaiModele, reste), maxTokens);
    if (statut === 0) continue;                                                          // pas de clé pour ce fournisseur
    dernier = statut;
    if (statut === 200) {
      const choix = corps && corps.choices && corps.choices[0];
      const contenu = choix && choix.message && typeof choix.message.content === "string" ? choix.message.content : "";
      const resultat = lire(contenu);
      const u = (corps && corps.usage) || {};
      // Journal sans contenu : modèle, durée, fin et nombre de jetons.
      console.log(etiquette, nomModele(modele), (Date.now() - t0) + " ms", choix && choix.finish_reason, "sortie " + (u.completion_tokens || 0),
        "réflexion " + ((u.completion_tokens_details || {}).reasoning_tokens || 0), resultat && resultat.refus ? "refus " + resultat.refus : resultat ? "ok" : "inutilisable");
      if (resultat && resultat.refus) { refus = resultat.refus; break; }   // le modèle refuse à raison : inutile d'en essayer un autre
      if (resultat) return { ok: true, resultat, tronque: !!choix && choix.finish_reason === "length" };
      dernier = 502;
      continue;
    }
    const detail = corps && corps.error ? JSON.stringify(corps.error).slice(0, 300) : "";
    console.error(modele.direct ? "OpenAI a refusé" : "AI Gateway a refusé", etiquette, nomModele(modele), statut, (Date.now() - t0) + " ms", detail);
    if (modele.direct) continue;                                                         // clé OpenAI refusée ou crédit épuisé : on passe aux modèles de secours
    if (statut === 401) break;                                                           // jeton refusé
    if (statut === 403 && /credit card/i.test(detail)) { pasActive = true; break; }       // crédit gratuit pas encore débloqué
  }
  return { ok: false, dernier, pasActive, refus };
}

// Message d'erreur selon le dernier statut reçu.
function messageEchec({ dernier, pasActive }, quoi) {
  if (pasActive) return [503, "L'IA n'est pas encore activée sur le serveur. Préviens un admin."];
  if (dernier === 401) return [503, "Le serveur n'arrive pas à s'identifier auprès de l'IA. Préviens un admin."];
  if (dernier === 429) return [503, "L'IA est très demandée en ce moment. Réessaie dans une minute."];
  if (dernier === 402 || dernier === 403) return [503, "Le crédit gratuit d'IA est épuisé pour le moment. Réessaie plus tard !"];
  if (dernier === 504) return [504, "L'IA met trop de temps à répondre. Réessaie."];
  return [502, "L'IA n'a pas pu écrire " + quoi + " cette fois. Réessaie."];
}

const majuscule = s => s.charAt(0).toUpperCase() + s.slice(1);

function nettoyerTitre(brut) {
  let titre = String(brut || "").replace(/[*_`#]/g, "").replace(/^["'«»“”\s]+|["'«»“”\s]+$/g, "").slice(0, 80).trim();
  if (titre.length > 3 && titre === titre.toUpperCase()) titre = titre.toLowerCase();   // TITRE EN CAPITALES
  return majuscule(titre);
}

module.exports = {
  nombre, nettoyerTexte, ipDe, jetonIA, lireCorps, creerLimiteur, lireModele, avecOpenAI, iaConfiguree, essayerModeles, messageEchec, majuscule, nettoyerTitre
};
