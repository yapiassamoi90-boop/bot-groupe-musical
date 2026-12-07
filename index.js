import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadContentFromMessage
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import QRCode from 'qrcode';
import pino from 'pino';
import express from 'express';
import cron from 'node-cron';
import Groq, { toFile } from 'groq-sdk';
import admin from 'firebase-admin';
import ffmpegPath from 'ffmpeg-static';
import { readFileSync, existsSync, promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';

const PORT = Number(process.env.PORT || 10000);
const BOT_NAME = process.env.BOT_NAME || 'HBOT';
const CREATOR_NAME = process.env.CREATOR_NAME || 'ASSAMOI Yapi Hyppolite informaticien développeur d’applications';
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GROQ_VISION_MODEL = process.env.GROQ_VISION_MODEL || 'meta-llama/llama-4-scout-17b-16e-instruct';
const WHISPER_MODEL = process.env.WHISPER_MODEL || 'whisper-large-v3-turbo';
const VOICE_REPLY_ENABLED = String(process.env.VOICE_REPLY_ENABLED ?? 'true').toLowerCase() === 'true';
const WHATSAPP_GROUP_ID = process.env.WHATSAPP_GROUP_ID || '22567647800-1546850208@g.us';
const MAX_HISTORY = 12;
const MAX_CONVERSATIONS = 500;
const MAX_GROUP_MEMORY = 120;
const AUTH_DIR = process.env.AUTH_DIR || './auth_info';
const TIME_ZONE = 'Africa/Abidjan';
const COTISATION_MENSUELLE = 400;
const MOIS_DEBUT_COTISATION = { year: 2026, month: 10 }; // Début octobre 2026, sans date de fin
const WATCHDOG_INTERVAL_MS = 45000;
const STALE_CONNECTION_MS = 180000;

let sock = null;
let latestQR = null;
let qrDataURL = null;
let whatsappConnected = false;
let connexionEnCours = false;
let connectionGeneration = 0;
let reconnectTimer = null;
let reconnectAttempts = 0;
let lastActivityAt = Date.now();
const conversations = new Map();

const LISTE_OFFICIELLE_MEMBRES = [
  "Respo Joanna",
  "Chantre Lili",
  "Chantre Sea Franck",
  "Respo Assamoi",
  "Chantre madame Assamoi",
  "Respo Armand",
  "Maestro Ange",
  "Chantre Maman Anne",
  "Chantre maman DIBY",
  "Chantre Berenice",
  "Chantre Nancy",
  "Chantre Maman Diallo",
  "Maestro issouph",
  "Chantre Koulate jean Christ",
  "Chantre maman M’BROH",
  "Maestro Samuel",
  "Chantre Marina",
  "RESPO DJE",
  "Chantre Evodie",
  "Chantre Stéphane"
];

let groq = null;
if (GROQ_API_KEY) {
  groq = new Groq({ apiKey: GROQ_API_KEY });
  console.log('✅ Clé Groq configurée.');
}

let db = null;
try {
  if (!admin.apps.length) {
    const candidates = ['/etc/secrets/serviceAccountKey.json', './serviceAccountKey.json'];
    const serviceAccountPath = candidates.find(file => existsSync(file));
    if (serviceAccountPath) {
      admin.initializeApp({ credential: admin.credential.cert(JSON.parse(readFileSync(serviceAccountPath, 'utf8'))) });
    } else if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)) });
    }
  }
  if (admin.apps.length) db = admin.firestore();
} catch (error) {
  console.error('❌ Erreur Firebase :', error.message);
}

async function useFirebaseAuthState() {
  const baseDir = AUTH_DIR;
  if (!existsSync(baseDir)) await fs.mkdir(baseDir, { recursive: true });
  const readData = async (file) => {
    try {
      if (db) {
        const docRef = db.collection('whatsapp_auth').doc(file.replace(/[/\\.]/g, '_'));
        const doc = await docRef.get();
        if (doc.exists && doc.data()?.content) {
          return JSON.parse(doc.data().content, (k, v) => v?.type === 'Buffer' ? Buffer.from(v.data) : v);
        }
      }
      const filePath = path.join(baseDir, file);
      if (existsSync(filePath)) return JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch (e) { console.error(`Erreur lecture auth ${file}:`, e.message); }
    return null;
  };
  const writeData = async (data, file) => {
    try {
      const filePath = path.join(baseDir, file);
      const stringified = JSON.stringify(data, (k, v) => v instanceof Buffer ? { type: 'Buffer', data: Array.from(v) } : v);
      await fs.writeFile(filePath, stringified, 'utf8');
      if (db) {
        await db.collection('whatsapp_auth').doc(file.replace(/[/\\.]/g, '_')).set({ content: stringified, updatedAt: new Date() });
      }
    } catch (e) { console.error(`Erreur écriture auth ${file}:`, e.message); }
  };
  const creds = (await readData('creds.json')) || (await import('@whiskeysockets/baileys')).initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          for (const id of ids) data[id] = await readData(`${type}-${id}.json`);
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              tasks.push(data[category][id] ? writeData(data[category][id], `${category}-${id}.json`) : fs.unlink(path.join(AUTH_DIR, `${category}-${id}.json`)).catch(() => {}));
            }
          }
          await Promise.all(tasks);
        }
      }
    },
    saveCreds: () => writeData(creds, 'creds.json')
  };
}

const SYSTEM_PROMPT = `Tu es ${BOT_NAME}, un assistant WhatsApp intelligent, chaleureux et bienveillant, créé et développé par ${CREATOR_NAME}. Réponds en français simple et naturel avec modération d'emojis.`;

function nettoyerTexte(texte = '') {
  return String(texte).replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').trim();
}

function obtenirDateAbidjan(date = new Date()) {
  return new Intl.DateTimeFormat('fr-FR', {
    timeZone: TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).format(date);
}

function obtenirMoisAnneeAbidjan(date = new Date()) {
  const parts = new Intl.DateTimeFormat('fr-FR', {
    timeZone: TIME_ZONE,
    month: '2-digit',
    year: 'numeric'
  }).formatToParts(date);
  const month = Number(parts.find(p => p.type === 'month')?.value || 10);
  const year = Number(parts.find(p => p.type === 'year')?.value || 2026);
  return { year, month };
}

function calculerMoisAttendusDepuisDebut(date = new Date()) {
  const { year, month } = obtenirMoisAnneeAbidjan(date);
  const ecartMois = (year - MOIS_DEBUT_COTISATION.year) * 12 + (month - MOIS_DEBUT_COTISATION.month) + 1;
  return Math.max(1, ecartMois);
}

function obtenirMessageReel(message) {
  let contenu = message?.message;
  while (contenu) {
    if (contenu.ephemeralMessage?.message) { contenu = contenu.ephemeralMessage.message; continue; }
    if (contenu.viewOnceMessage?.message) { contenu = contenu.viewOnceMessage.message; continue; }
    if (contenu.viewOnceMessageV2?.message) { contenu = contenu.viewOnceMessageV2.message; continue; }
    break;
  }
  return contenu || {};
}

function obtenirTexteMessage(message) {
  const contenu = obtenirMessageReel(message);
  return (
    contenu.conversation ||
    contenu.extendedTextMessage?.text ||
    contenu.imageMessage?.caption ||
    contenu.videoMessage?.caption ||
    ''
  ).trim();
}

function extraireCommande(texte = '') {
  const match = String(texte).trim().match(/!\s*(aide|help|id|status|etat|resetia|programme|cotisation|cotisations|c|setprogramme|retard|impayes|statut|bilan|medit)\b/i);
  return match ? `!${match[1].toLowerCase()}` : null;
}

function estCommande(texte = '') {
  return Boolean(extraireCommande(texte));
}

function estMessageDeMoi(message) { return message?.key?.fromMe === true; }
function estMessageDeGroupe(message) { return String(message?.key?.remoteJid || '').endsWith('@g.us'); }
function obtenirConversationId(message) {
  const jid = message?.key?.remoteJid || '';
  const p = message?.key?.participant || '';
  return estMessageDeGroupe(message) ? `${jid}:${p}` : jid;
}
function obtenirJid(message) { return message?.key?.remoteJid || ''; }

function contientNomBot(texte = '') {
  return /\b(h[\s-]?bot|bot)\b/i.test(String(texte || ''));
}

function estMentionBot(texte = '', message = null) {
  const contenu = message ? obtenirMessageReel(message) : {};
  const mentionedJids =
    contenu.extendedTextMessage?.contextInfo?.mentionedJid ||
    contenu.imageMessage?.contextInfo?.mentionedJid ||
    contenu.audioMessage?.contextInfo?.mentionedJid ||
    [];

  const botNumero = (sock?.user?.id || '').split(':')[0].split('@')[0];
  const mentionneParJid = botNumero
    ? mentionedJids.some((jid) => String(jid).includes(botNumero))
    : false;

  return mentionneParJid || contientNomBot(texte);
}

function retirerNomBot(texte = '') {
  return String(texte || '')
    .replace(/@?(h[\s-]?bot|bot)\b/gi, '')
    .replace(/^[\s,.:;!?-]+|[\s,.:;!?-]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function estMessageAudio(message) {
  const c = obtenirMessageReel(message);
  return Boolean(c.audioMessage || c.pttMessage);
}

function obtenirHistorique(id) {
  if (!conversations.has(id)) conversations.set(id, []);
  return conversations.get(id);
}

function ajouterHistorique(id, role, content) {
  const h = obtenirHistorique(id);
  h.push({ role, content });
  while (h.length > MAX_HISTORY * 2) h.shift();
  while (conversations.size > MAX_CONVERSATIONS) {
    const oldestKey = conversations.keys().next().value;
    conversations.delete(oldestKey);
  }
}

function reinitialiserHistorique(id) { conversations.delete(id); }

async function genererIA(texte, conversationId, options = {}) {
  if (!groq) return 'Service IA non configuré.';
  const historique = obtenirHistorique(conversationId);
  try {
    const reponse = await groq.chat.completions.create({
      model: options.model || GROQ_MODEL,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...historique, { role: 'user', content: texte }],
      max_completion_tokens: 1200
    });
    const resultat = nettoyerTexte(reponse.choices?.[0]?.message?.content || '');
    ajouterHistorique(conversationId, 'user', texte);
    ajouterHistorique(conversationId, 'assistant', resultat);
    return resultat;
  } catch {
    return 'Je rencontre un problème technique.';
  }
}

async function envoyerTexte(jid, texte) {
  if (!sock || !whatsappConnected) return false;
  try { await sock.sendMessage(jid, { text: String(texte) }); return true; } catch { return false; }
}

async function envoyerReponse(jid, texte, messageOriginal = null) {
  if (!sock || !whatsappConnected) return false;
  try {
    const options = messageOriginal?.key ? { quoted: messageOriginal } : {};
    await sock.sendMessage(jid, { text: texte, ...options });
    return true;
  } catch { return false; }
}

async function telechargerMedia(message, type) {
  const contenu = obtenirMessageReel(message);
  const media = type === 'audio' ? (contenu.audioMessage || contenu.pttMessage) : contenu.imageMessage;
  const stream = await downloadContentFromMessage(media, type);
  const morceaux = [];
  for await (const m of stream) morceaux.push(m);
  return Buffer.concat(morceaux);
}

async function transcrireAudio(buffer) {
  const fichier = await toFile(buffer, 'message.ogg', { type: 'audio/ogg' });
  const resultat = await groq.audio.transcriptions.create({
    file: fichier,
    model: WHISPER_MODEL,
    language: 'fr',
    response_format: 'text'
  });
  return typeof resultat === 'string' ? resultat : resultat.text || '';
}

function decouperTexteVocal(texte = '', maxLen = 220) {
  const propre = nettoyerTexte(texte)
    .replace(/[*_#`~>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!propre) return [];
  const morceaux = [];
  const phrases = propre.match(/[^.!?]+[.!?]?/g) || [propre];
  let courant = '';
  for (const phrase of phrases) {
    const p = phrase.trim();
    if (!p) continue;
    if (p.length > maxLen) {
      if (courant) { morceaux.push(courant); courant = ''; }
      for (let i = 0; i < p.length; i += maxLen) {
        morceaux.push(p.slice(i, i + maxLen).trim());
      }
      continue;
    }
    const candidat = courant ? `${courant} ${p}` : p;
    if (candidat.length <= maxLen) {
      courant = candidat;
    } else {
      morceaux.push(courant);
      courant = p;
    }
  }
  if (courant) morceaux.push(courant);
  return morceaux.slice(0, 6);
}

async function genererAudioMp3(texte) {
  const segments = decouperTexteVocal(texte, 220);
  if (!segments.length) throw new Error('Texte vocal vide');

  const buffersMp3 = [];
  for (const segment of segments) {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(segment)}&tl=fr&client=gtx`;
    const reponse = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    });
    if (!reponse.ok) throw new Error('Erreur TTS réseau');
    buffersMp3.push(Buffer.from(await reponse.arrayBuffer()));
  }

  return Buffer.concat(buffersMp3);
}

async function convertirMp3EnOgg(mp3Buffer) {
  const dossier = await fs.mkdtemp(path.join(os.tmpdir(), 'hbot-'));
  const mp3Path = path.join(dossier, 'input.mp3');
  const oggPath = path.join(dossier, 'output.ogg');
  try {
    await fs.writeFile(mp3Path, mp3Buffer);
    await new Promise((resolve, reject) => {
      const proc = spawn(ffmpegPath, [
        '-y',
        '-i', mp3Path,
        '-vn',
        '-ac', '1',
        '-ar', '48000',
        '-c:a', 'libopus',
        '-b:a', '32k',
        '-f', 'ogg',
        oggPath
      ]);
      proc.on('close', code => (code === 0 ? resolve() : reject(new Error(`ffmpeg code ${code}`))));
    });
    return await fs.readFile(oggPath);
  } finally {
    await fs.rm(dossier, { recursive: true, force: true });
  }
}

async function envoyerReponseVocale(jid, texte, messageOriginal = null) {
  if (!sock || !whatsappConnected) return false;
  if (!VOICE_REPLY_ENABLED) {
    return envoyerReponse(jid, texte, messageOriginal);
  }
  try {
    const mp3 = await genererAudioMp3(texte);
    const ogg = await convertirMp3EnOgg(mp3);
    const options = messageOriginal?.key ? { quoted: messageOriginal } : {};
    await sock.sendMessage(jid, {
      audio: ogg,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: true,
      ...options
    });
    return true;
  } catch (err) {
    console.error('Erreur génération vocale :', err.message);
    return envoyerReponse(jid, 'Désolé, je n’ai pas pu générer la réponse vocale pour le moment.', messageOriginal);
  }
}

function encoderJid(jid) { return Buffer.from(jid).toString('base64url'); }

async function ajouterMemoireGroupe(jid, texte) {
  if (!db || !jid || !texte) return;
  try {
    const ref = db.collection('hbot2_group_memory').doc(encoderJid(jid));
    await db.runTransaction(async t => {
      const snap = await t.get(ref);
      const old = snap.exists ? snap.data().items || [] : [];
      const items = [...old, { text: texte.slice(0, 1000), date: new Date().toISOString() }].slice(-MAX_GROUP_MEMORY);
      t.set(ref, { jid, items, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    });
  } catch {}
}

async function lireMemoireGroupe(jid) {
  if (!db) return [];
  try {
    const s = await db.collection('hbot2_group_memory').doc(encoderJid(jid)).get();
    return s.exists ? s.data().items || [] : [];
  } catch { return []; }
}

function obtenirNomTransaction(data) {
  return String(data.name || data.memberName || data.nom || data.member || data.membre || 'Membre').trim();
}

function obtenirMontantTransaction(data) {
  return Number(data.amount || data.montant || 0);
}

function formaterMontant(montant) {
  return new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 0 }).format(montant);
}

function normaliserNom(nom = '') {
  return String(nom)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function estJoanna(nom = '') {
  return normaliserNom(nom).includes('joanna');
}

function placerJoannaEnTete(liste, getNomFn = (x) => x.nom) {
  const joannaItems = [];
  const autresItems = [];
  for (const item of liste) {
    if (estJoanna(getNomFn(item))) {
      joannaItems.push(item);
    } else {
      autresItems.push(item);
    }
  }
  return [...joannaItems, ...autresItems];
}

async function getCotisationsReport() {
  if (!db) return '⚠️ Firebase indisponible.';
  try {
    const snapshot = await db.collection('transactions').get();
    if (snapshot.empty) return '📊 *TOTAL DES COTISATIONS* 🪙\nAucune cotisation enregistrée.';

    const totauxParMembre = {};
    let joannaTotal = 0;
    let nomExactJoanna = 'Respo Joanna';

    snapshot.docs.forEach(doc => {
      const data = doc.data();
      const nomBrut = obtenirNomTransaction(data);
      const montant = obtenirMontantTransaction(data);
      if (estJoanna(nomBrut)) {
        joannaTotal += montant;
        if (nomBrut.length > nomExactJoanna.length) nomExactJoanna = nomBrut;
      } else {
        totauxParMembre[nomBrut] = (totauxParMembre[nomBrut] || 0) + montant;
      }
    });

    const autres = Object.keys(totauxParMembre)
      .map(nom => ({ nom, total: totauxParMembre[nom] }))
      .sort((a, b) => b.total - a.total);

    const classement = [];
    if (joannaTotal > 0) classement.push({ nom: nomExactJoanna, total: joannaTotal });
    classement.push(...autres);

    const lignes = classement.map((item, index) => `${index === 0 ? '🥇' : '✅'} *${item.nom}* : *${formaterMontant(item.total)} FCFA*`);
    return [
      '📊 *TOTAL DES COTISATIONS PAR MEMBRE* 🪙',
      '',
      ...lignes,
      '',
      '💡 Cotisation continue (400 FCFA / mois depuis oct. 2026). Merci pour votre fidélité ! 🙏✨'
    ].join('\n');
  } catch {
    return '❌ Erreur récupération cotisations.';
  }
}

async function getStatutsCotisationsReport() {
  if (!db) return '⚠️ Firebase indisponible.';
  try {
    const txSnap = await db.collection('transactions').get();

    const totauxParCle = new Map();
    const montantsParMembre = new Map();

    txSnap.docs.forEach((doc) => {
      const data = doc.data();
      const nom = obtenirNomTransaction(data);
      const montant = obtenirMontantTransaction(data);
      const cle = normaliserNom(nom);
      if (cle) {
        totauxParCle.set(cle, (totauxParCle.get(cle) || 0) + montant);
        if (!montantsParMembre.has(cle)) montantsParMembre.set(cle, []);
        montantsParMembre.get(cle).push(montant);
      }
    });

    const maintenant = new Date();
    const moisAttendusADate = calculerMoisAttendusDepuisDebut(maintenant);
    const attenduADate = moisAttendusADate * COTISATION_MENSUELLE;

    const aJour = [];
    const enRetardPartiel = [];
    const rienDonne = [];

    for (const membre of LISTE_OFFICIELLE_MEMBRES) {
      const cleMembre = normaliserNom(membre);
      let total = totauxParCle.get(cleMembre) || 0;
      let listeVersements = montantsParMembre.get(cleMembre) || [];

      if (total === 0) {
        for (const [cleTx, val] of totauxParCle.entries()) {
          if (cleTx.includes(cleMembre) || cleMembre.includes(cleTx)) {
            total += val;
            listeVersements = listeVersements.concat(montantsParMembre.get(cleTx) || []);
          }
        }
      }

      const moisCouverts = Math.floor(total / COTISATION_MENSUELLE);
      const restePourDate = Math.max(0, attenduADate - total);
      const avanceFCFA = Math.max(0, total - attenduADate);
      const dernierePaie = listeVersements.length ? listeVersements[listeVersements.length - 1] : 0;
      const montantSuggeré = dernierePaie >= COTISATION_MENSUELLE ? dernierePaie : COTISATION_MENSUELLE;

      if (total >= attenduADate) {
        aJour.push({
          membre,
          total,
          moisCouverts,
          avanceFCFA,
          montantSuggeré
        });
      } else if (total > 0) {
        enRetardPartiel.push({
          membre,
          total,
          moisCouverts,
          restePourDate,
          montantSuggeré
        });
      } else {
        rienDonne.push({
          membre,
          restePourDate: attenduADate,
          montantSuggeré: COTISATION_MENSUELLE
        });
      }
    }

    const aJourTries = placerJoannaEnTete(
      aJour.sort((a, b) => b.total - a.total),
      (x) => x.membre
    );
    const retardPartielTries = placerJoannaEnTete(
      enRetardPartiel.sort((a, b) => b.total - a.total),
      (x) => x.membre
    );
    const rienDonneTries = placerJoannaEnTete(rienDonne, (x) => x.membre);

    const totalEnRetard = retardPartielTries.length + rienDonneTries.length;

    const formaterFicheAJour = (x, idx) => {
      const puce = idx === 0 && estJoanna(x.membre) ? '🥇' : '•';
      const detailAvance = x.avanceFCFA > 0 ? ` | ✨ Avance : +${formaterMontant(x.avanceFCFA)} FCFA` : ' | ✅ À jour à date';
      return [
        `${puce} *${x.membre}*`,
        `   └ Montant : *${formaterMontant(x.total)} FCFA* (${x.moisCouverts} mois couverts)${detailAvance} | 🔮 Prochaine paie : ~${formaterMontant(x.montantSuggeré)} FCFA`
      ].join('\n');
    };

    const formaterFicheRetard = (x, idx) => {
      const puce = idx === 0 && estJoanna(x.membre) ? '🥇' : '•';
      return [
        `${puce} *${x.membre}*`,
        `   └ Montant : *${formaterMontant(x.total)} FCFA* (${x.moisCouverts} mois couverts) | ⚠️ Manque à date : *${formaterMontant(x.restePourDate)} FCFA*`
      ].join('\n');
    };

    const formaterFicheRien = (x, idx) => {
      const puce = idx === 0 && estJoanna(x.membre) ? '🥇' : '•';
      return [
        `${puce} *${x.membre}*`,
        `   └ Montant : *0 FCFA* (0 mois couverts) | ⚠️ Manque à date : *${formaterMontant(x.restePourDate)} FCFA*`
      ].join('\n');
    };

    const lignes = [
      '📋 *SUIVI DES COTISATIONS CONTINUES (400 FCFA / MOIS — DEPUIS OCT. 2026)* 🪙',
      `📌 *Attendu à date (${moisAttendusADate} mois) :* ${formaterMontant(attenduADate)} FCFA  |  ⚠️ *En retard :* ${totalEnRetard}`,
      '♾️ *Rythme :* 400 FCFA / mois (continue en 2027 et au-delà)',
      '',
      '━━━━━━━━━━━━━━━━━━━━',
      `✅ *PERSONNES À JOUR (≥ ${formaterMontant(attenduADate)} FCFA — ${aJourTries.length})*`,
      '━━━━━━━━━━━━━━━━━━━━',
      '',
      ...(aJourTries.length ? aJourTries.map(formaterFicheAJour) : ['• Aucune']),
      '',
      '━━━━━━━━━━━━━━━━━━━━',
      `🟡 *EN RETARD PARTIEL (< ${formaterMontant(attenduADate)} FCFA — ${retardPartielTries.length})*`,
      '━━━━━━━━━━━━━━━━━━━━',
      '',
      ...(retardPartielTries.length ? retardPartielTries.map(formaterFicheRetard) : ['• Aucune']),
      '',
      '━━━━━━━━━━━━━━━━━━━━',
      `🔴 *RIEN DONNÉ (0 FCFA — ${rienDonneTries.length})*`,
      '━━━━━━━━━━━━━━━━━━━━',
      '',
      ...(rienDonneTries.length ? rienDonneTries.map(formaterFicheRien) : ['• Aucune'])
    ];

    return lignes.join('\n').replace(/\n{3,}/g, '\n\n');
  } catch (err) {
    console.error('Erreur getStatutsCotisationsReport :', err);
    return '❌ Erreur calcul des statuts.';
  }
}

async function getImpayesReport() {
  if (!db) return '⚠️ Firebase indisponible.';
  try {
    const txSnap = await db.collection('transactions').get();
    const totauxParCle = new Map();

    txSnap.docs.forEach((doc) => {
      const data = doc.data();
      const nom = obtenirNomTransaction(data);
      const montant = obtenirMontantTransaction(data);
      const cle = normaliserNom(nom);
      if (cle) {
        totauxParCle.set(cle, (totauxParCle.get(cle) || 0) + montant);
      }
    });

    const moisAttendusADate = calculerMoisAttendusDepuisDebut(new Date());
    const attenduADate = moisAttendusADate * COTISATION_MENSUELLE;
    const enRetard = [];

    for (const membre of LISTE_OFFICIELLE_MEMBRES) {
      const cleMembre = normaliserNom(membre);
      let total = totauxParCle.get(cleMembre) || 0;

      if (total === 0) {
        for (const [cleTx, val] of totauxParCle.entries()) {
          if (cleTx.includes(cleMembre) || cleMembre.includes(cleTx)) {
            total += val;
          }
        }
      }

      if (total < attenduADate) {
        enRetard.push({
          membre,
          total,
          manque: attenduADate - total
        });
      }
    }

    const tries = placerJoannaEnTete(
      enRetard.sort((a, b) => b.total - a.total),
      (x) => x.membre
    );

    if (tries.length === 0) return `🎉 Tout le monde est à jour à date (${formaterMontant(attenduADate)} FCFA) !`;

    return [
      `⏳ *PERSONNES EN RETARD (< ${formaterMontant(attenduADate)} FCFA — ${moisAttendusADate} mois)* ⚠️`,
      '',
      ...tries.map(
        (x, idx) =>
          `${idx === 0 && estJoanna(x.membre) ? '🥇' : '❌'} *${x.membre}* — ${formaterMontant(x.total)} FCFA (manque *${formaterMontant(x.manque)} FCFA*)`
      ),
      '',
      `Total en retard : ${tries.length} personne(s)`
    ].join('\n');
  } catch {
    return '❌ Erreur rapport retards.';
  }
}

function getEtatConnexionReport() {
  const etatWA = whatsappConnected ? '🟢 Connecté' : '🔴 Déconnecté';
  const etatFB = db ? '🟢 Connecté' : '🔴 Indisponible';
  const heureAbidjan = obtenirDateAbidjan(new Date());
  const derniereAct = obtenirDateAbidjan(new Date(lastActivityAt));

  return [
    `📡 *ÉTAT DE CONNEXION ${BOT_NAME}*`,
    '',
    `• *WhatsApp :* ${etatWA}`,
    `• *Tentatives de reconnexion :* ${reconnectAttempts}`,
    `• *Firebase :* ${etatFB}`,
    `• *Dernière activité :* ${derniereAct}`,
    `• *Heure d'Abidjan :* ${heureAbidjan}`
  ].join('\n');
}

let texteProgrammeMois = `⛪ *ÉGLISE DES ASSEMBLÉES DE DIEU ABOBO BELLEVILLE - TEMPLE LA RESTAURATION DIVINE*\n\n📅 *PROGRAMME NOVEMBRE ET DÉCEMBRE*\n\n🔴 *NOVEMBRE*\n• *01/11/26* : Adoration: Anne | Célébration: Nancy\n• *08/11/26* : Adoration: Joanne | Célébration: Mme M'Bro\n• *15/11/26* : Adoration: Nancy | Célébration: Anne\n• *22/11/26* : Adoration: Berenice | Célébration: Mme Diallo\n• *29/11/26* : Adoration: Mme M'Bro | Célébration: Marie Ange\n\n🟢 *DÉCEMBRE*\n• *06/12/26* : Adoration: Mme Diallo | Célébration: Berenice\n• *13/12/26* : Adoration: Nancy | Célébration: Joanne\n• *20/12/26* : Adoration: Marie Ange | Célébration: Mme Diallo\n• *27/12/26* : Adoration: Joanne | Célébration: Anne`;

async function traiterCommande(jid, texte, message, reponseEnVocal = false) {
  const commande = extraireCommande(texte) || texte.trim().split(/\s+/)[0].toLowerCase();
  const envoyer = (contenu) => (reponseEnVocal
    ? envoyerReponseVocale(jid, contenu, message)
    : envoyerReponse(jid, contenu, message));

  switch (commande) {
    case '!aide':
    case '!help':
      await envoyer(
        `🤖 *COMMANDES HBOT*\n🆔 !id\n📡 !status / !etat\n🧠 !resetia\n📅 !programme\n🪙 !cotisation / !c\n📋 !statut / !bilan\n⚠️ !retard / !impayes\n🌅 !medit`
      );
      return true;
    case '!id':
      await envoyer(`🆔 ID : ${jid}`);
      return true;
    case '!status':
    case '!etat':
      await envoyer(getEtatConnexionReport());
      return true;
    case '!resetia':
      reinitialiserHistorique(obtenirConversationId(message));
      await envoyer('🧠 Mémoire réinitialisée !');
      return true;
    case '!programme':
      await envoyer(texteProgrammeMois);
      return true;
    case '!cotisation':
    case '!cotisations':
    case '!c':
      await envoyer(await getCotisationsReport());
      return true;
    case '!statut':
    case '!bilan':
      await envoyer(await getStatutsCotisationsReport());
      return true;
    case '!retard':
    case '!impayes':
      await envoyer(await getImpayesReport());
      return true;
    case '!medit':
      try {
        const prompt = 'Génère une courte méditation biblique du matin. Un verset exact, explication simple, encouragement. Max 5 lignes.';
        const medit = await genererIA(prompt, 'meditation-matin');
        await envoyer('🌅 *MÉDITATION DU MATIN* 🙏\n\n' + medit + '\n\nExcellente journée ! ✨');
      } catch {
        await envoyer('❌ Erreur génération méditation.');
      }
      return true;
    default:
      return false;
  }
}

async function traiterMessage(message) {
  lastActivityAt = Date.now();
  if (!message?.message || estMessageDeMoi(message)) return;
  const jid = obtenirJid(message);
  if (!jid || jid === 'status@broadcast') return;

  const texte = obtenirTexteMessage(message);
  const groupe = estMessageDeGroupe(message);
  const audio = estMessageAudio(message);
  const mention = estMentionBot(texte, message);

  // Commande écrite avec "!" : exécution immédiate et réponse écrite
  if (!audio && texte && estCommande(texte)) {
    await traiterCommande(jid, texte, message, false);
    return;
  }

  // En groupe : un message écrit sans mention de HBOT reste en attente
  if (groupe && !audio && !mention) {
    if (texte) {
      await ajouterMemoireGroupe(jid, texte);
    }
    return;
  }

  // Message vocal : transcrit l'audio et répond uniquement en vocal (si le groupe a bien appelé HBOT)
  if (audio) {
    try {
      const audioBuffer = await telechargerMedia(message, 'audio');
      const transcription = (await transcrireAudio(audioBuffer) || '').trim();
      const appelVocalHbot = contientNomBot(transcription) || mention;

      // En groupe : attend d'entendre "Hbot" (ou mention) avant d'intervenir
      if (groupe && !appelVocalHbot) {
        if (transcription) {
          await ajouterMemoireGroupe(jid, `[Vocal en attente] ${transcription}`);
        }
        return;
      }

      const texteVocalNettoye = retirerNomBot(transcription) || transcription;

      if (estCommande(texteVocalNettoye)) {
        await traiterCommande(jid, texteVocalNettoye, message, true);
        return;
      }

      if (!texteVocalNettoye) {
        await envoyerReponseVocale(jid, 'Oui, je t’écoute. Que puis-je faire pour toi ?', message);
        return;
      }

      const memoireGroupe = groupe ? await lireMemoireGroupe(jid) : [];
      let question = texteVocalNettoye;
      if (memoireGroupe.length) {
        question += '\n\nContexte mémorisé :\n' + memoireGroupe.slice(-8).map((i) => `- ${i.text}`).join('\n');
      }
      const reponse = await genererIA(question, obtenirConversationId(message));
      if (groupe) await ajouterMemoireGroupe(jid, `[Vocal Hbot] ${transcription}`);
      await envoyerReponseVocale(jid, reponse, message);
    } catch (err) {
      console.error('Erreur traitement vocal :', err);
      await envoyerReponseVocale(jid, 'Désolé, une erreur est survenue lors du traitement de ton vocal.', message);
    }
    return;
  }

  // Message écrit : répond uniquement par écrit
  if (texte) {
    const texteNettoye = groupe ? retirerNomBot(texte) : texte;
    if (estCommande(texteNettoye || texte)) {
      await traiterCommande(jid, texteNettoye || texte, message, false);
      return;
    }

    const questionFinale = groupe && !texteNettoye
      ? 'Bonjour, oui je suis bien là. Comment puis-je t’aider ?'
      : (texteNettoye || texte);

    const conversationId = obtenirConversationId(message);
    const memoireGroupe = groupe ? await lireMemoireGroupe(jid) : [];
    let question = questionFinale;
    if (memoireGroupe.length) {
      question += '\n\nContexte mémorisé :\n' + memoireGroupe.slice(-8).map((i) => `- ${i.text}`).join('\n');
    }

    const reponse = await genererIA(question, conversationId);
    if (groupe) await ajouterMemoireGroupe(jid, texte);

    await envoyerReponse(jid, reponse, message);
  }
}

async function envoyerAuGroupe(texte) {
  if (!WHATSAPP_GROUP_ID || !sock || !whatsappConnected) return false;
  try {
    await sock.sendMessage(WHATSAPP_GROUP_ID, { text: texte });
    lastActivityAt = Date.now();
    return true;
  } catch {
    return false;
  }
}

function planifierReconnexion(delaiMs = 5000, raison = 'déconnexion') {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectAttempts += 1;
  const backoff = Math.min(delaiMs * Math.min(reconnectAttempts, 6), 60000);
  console.log(`🔄 Reconnexion ${BOT_NAME} prévue dans ${Math.round(backoff / 1000)}s (${raison}, tentative #${reconnectAttempts}).`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToWhatsApp().catch(() => {});
  }, backoff);
}

async function fermerSocketProprement() {
  if (!sock) return;
  try {
    sock.ev.removeAllListeners('creds.update');
    sock.ev.removeAllListeners('connection.update');
    sock.ev.removeAllListeners('messages.upsert');
    if (typeof sock.end === 'function') sock.end(undefined);
  } catch {}
  sock = null;
}

function demarrerSurveillanceConnexion() {
  setInterval(async () => {
    try {
      const socketOuvert = Boolean(sock?.user?.id) && whatsappConnected;
      if (!socketOuvert && !connexionEnCours && !reconnectTimer) {
        planifierReconnexion(4000, 'watchdog déconnecté');
        return;
      }

      if (socketOuvert && Date.now() - lastActivityAt > STALE_CONNECTION_MS && sock?.ws?.readyState !== 1) {
        whatsappConnected = false;
        planifierReconnexion(3000, 'socket inactif');
      }
    } catch (err) {
      console.error('Erreur watchdog connexion :', err.message);
    }
  }, WATCHDOG_INTERVAL_MS);
}

function configurerCron() {
  cron.schedule('30 6 * * *', async () => {
    try {
      const prompt = 'Génère une courte méditation biblique du matin. Un verset exact, explication simple, encouragement. Max 5 lignes.';
      const medit = await genererIA(prompt, 'meditation-matin');
      await envoyerAuGroupe('🌅 *MÉDITATION DU MATIN* 🙏\n\n' + medit + '\n\nExcellente journée ! ✨');
    } catch {}
  }, { timezone: TIME_ZONE });

  const envoyerBilanEtStatuts = async (enTete) => {
    const rapportCotisations = await getCotisationsReport();
    const rapportStatuts = await getStatutsCotisationsReport();
    await envoyerAuGroupe(`${enTete}\n\n${rapportCotisations}\n\n${rapportStatuts}`);
  };

  // Chaque dimanche à 17h00
  cron.schedule('0 17 * * 0', async () => {
    await envoyerBilanEtStatuts('📢 *BILAN DES COTISATIONS DU DIMANCHE* 🪙');
  }, { timezone: TIME_ZONE });

  // Chaque lundi à 10h00
  cron.schedule('0 10 * * 1', async () => {
    await envoyerBilanEtStatuts('📌 *POINT DES COTISATIONS DU LUNDI* 🪙');
  }, { timezone: TIME_ZONE });

  // Chaque samedi à 12h00
  cron.schedule('0 12 * * 6', async () => {
    await envoyerBilanEtStatuts('🔔 *RAPPEL DES COTISATIONS DU SAMEDI* 🪙');
  }, { timezone: TIME_ZONE });

  console.log('✅ Crons configurés.');
}

async function connectToWhatsApp() {
  if (connexionEnCours) return;
  connexionEnCours = true;
  const generation = ++connectionGeneration;
  try {
    await fermerSocketProprement();
    const { state, saveCreds } = await useFirebaseAuthState();
    const { version } = await fetchLatestBaileysVersion();
    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: [BOT_NAME, 'Chrome', '1.0.0'],
      keepAliveIntervalMs: 25000,
      retryRequestDelayMs: 2000
    });
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async update => {
      if (generation !== connectionGeneration) return;
      const { connection, qr } = update;
      if (qr) {
        latestQR = qr;
        qrDataURL = await QRCode.toDataURL(qr);
        console.log('📱 QR prêt.');
      }
      if (connection === 'open') {
        whatsappConnected = true;
        reconnectAttempts = 0;
        lastActivityAt = Date.now();
        qrDataURL = null;
        latestQR = null;
        console.log(`✅ ${BOT_NAME} connecté.`);
      }
      if (connection === 'close') {
        whatsappConnected = false;
        const statusCode = (update.lastDisconnect?.error instanceof Boom)
          ? update.lastDisconnect.error.output?.statusCode
          : null;
        if (statusCode === DisconnectReason.loggedOut) {
          console.log('⚠️ Session déconnectée depuis WhatsApp (loggedOut).');
        } else {
          planifierReconnexion(5000, `fermeture (${statusCode || 'réseau'})`);
        }
      }
    });
    sock.ev.on('messages.upsert', async event => {
      if (generation !== connectionGeneration || event.type !== 'notify') return;
      for (const message of event.messages || []) traiterMessage(message).catch(() => {});
    });
  } catch {
    planifierReconnexion(10000, 'erreur initialisation');
  } finally {
    connexionEnCours = false;
  }
}

process.on('uncaughtException', (err) => {
  console.error('❌ Exception non interceptée :', err.message);
  whatsappConnected = false;
  planifierReconnexion(5000, 'uncaughtException');
});

process.on('unhandledRejection', (reason) => {
  const messageErreur = reason instanceof Error ? reason.message : String(reason || '');
  if (messageErreur.includes('Unsupported state or unable to authenticate data')) {
    console.warn('⚠️ Trame WhatsApp ignorée (authentification/déchiffrement impossible).');
    return;
  }
  console.error('❌ Promesse rejetée non gérée :', reason);
});

const app = express();
app.get('/', (req, res) => {
  if (whatsappConnected) return res.send(`<h2>✅ ${BOT_NAME} connecté !</h2><p>Créateur : ${CREATOR_NAME}</p>`);
  if (!qrDataURL) return res.send(`<h2>⏳ Chargement QR... rafraîchis</h2>`);
  res.send(`<h2>Scanne ce QR :</h2><img src="${qrDataURL}" style="width:280px"/>`);
});
app.get('/health', (req, res) => res.json({
  status: 'ok',
  whatsapp: whatsappConnected,
  reconnectAttempts,
  time: obtenirDateAbidjan()
}));

async function demarrer() {
  app.listen(PORT, '0.0.0.0', () => console.log(`🌐 Serveur ${BOT_NAME} sur ${PORT}`));
  configurerCron();
  demarrerSurveillanceConnexion();
  await connectToWhatsApp();
}
demarrer();
