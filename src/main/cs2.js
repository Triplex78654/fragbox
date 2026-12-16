// Pipeline CS2 : codes de partage → démo → kills → rejeu filmé dans CS2.
const fs = require('fs');
const path = require('path');
const net = require('net');
const { execFile, spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { EventEmitter } = require('events');
const { app } = require('electron');
const settings = require('./settings');

const TICKRATE = 64;
const DICT = 'ABCDEFGHJKLMNOPQRSTUVWXYZabcdefhijkmnopqrstuvwxyz23456789';

const events = new EventEmitter();
const log = (msg) => events.emit('log', msg);

const dataDir = () => {
  const d = path.join(app.getPath('userData'), 'cs2');
  fs.mkdirSync(path.join(d, 'matches'), { recursive: true });
  fs.mkdirSync(path.join(d, 'demos'), { recursive: true });
  return d;
};

// ---------- Codes de partage ----------

function decodeShareCode(code) {
  const chars = code.replace(/^CSGO-|-/g, '').split('').reverse();
  let big = 0n;
  for (const c of chars) big = big * 57n + BigInt(DICT.indexOf(c));
  const hex = big.toString(16).padStart(36, '0');
  const bytes = Buffer.from(hex, 'hex');
  return {
    matchId: bytes.subarray(0, 8).readBigUInt64LE().toString(),
    outcomeId: bytes.subarray(8, 16).readBigUInt64LE().toString(),
    token: bytes.subarray(16, 18).readUInt16LE()
  };
}

// Demande à l'API Steam les codes des matchs joués depuis le dernier connu.
async function fetchNewShareCodes() {
  const s = settings.load().steam;
  if (!s.apiKey || !s.steamId64 || !s.authCode || !s.lastShareCode) {
    throw new Error('Il manque la clé API Steam, ton SteamID, le code d\'authentification ou un premier code de partage (Réglages → CS2).');
  }
  const codes = [];
  let known = s.lastShareCode;
  for (let i = 0; i < 30; i++) {
    const url = `https://api.steampowered.com/ICSGOPlayers_730/GetNextMatchSharingCode/v1?key=${encodeURIComponent(s.apiKey)}&steamid=${s.steamId64}&steamidkey=${encodeURIComponent(s.authCode)}&knowncode=${encodeURIComponent(known)}`;
    const res = await fetch(url);
    if (res.status === 202) break; // plus de nouveau match
    if (res.status === 403) throw new Error('Steam refuse la clé API ou le code d\'authentification.');
    if (res.status === 412) throw new Error('Steam ne reconnaît pas le premier code de partage : copie le code de ton plus ancien match récent.');
    if (!res.ok) throw new Error(`Steam a répondu ${res.status}.`);
    const json = await res.json();
    const next = json?.result?.nextcode;
    if (!next || next === 'n/a') break;
    codes.push(next);
    known = next;
  }
  if (codes.length) settings.save({ steam: { lastShareCode: known } });
  return codes;
}

// ---------- Bot Steam (Game Coordinator) pour obtenir l'adresse des démos ----------

let bot = null;
let gc = null;
let gcReady = null;
let askGuard = async () => { throw new Error('Code Steam Guard requis.'); };
function setGuardAsker(fn) { askGuard = fn; }

function connectBot({ password } = {}) {
  if (gcReady) return gcReady;
  const SteamUser = require('steam-user');
  const GlobalOffensive = require('globaloffensive');
  const s = settings.load().steam;
  bot = new SteamUser({ autoRelogin: true });
  gc = new GlobalOffensive(bot);

  gcReady = new Promise((resolve, reject) => {
    const fail = (e) => { gcReady = null; reject(e); };
    bot.on('steamGuard', async (domain, callback, lastWrong) => {
      try {
        const code = await askGuard({ domain, lastWrong });
        callback(code);
      } catch (e) { fail(e); }
    });
    bot.on('refreshToken', (token) => settings.save({ steam: { botRefreshToken: token } }));
    bot.on('loggedOn', () => { log('Bot Steam connecté, lancement de CS2 côté serveur…'); bot.gamesPlayed([730]); });
    bot.on('error', (e) => fail(new Error(`Connexion Steam impossible : ${e.message}`)));
    gc.on('connectedToGC', () => { log('Connecté au coordinateur de CS2.'); resolve(gc); });
    setTimeout(() => fail(new Error('Le coordinateur de CS2 ne répond pas. Réessaie dans quelques minutes.')), 90000);
  });

  if (s.botRefreshToken) bot.logOn({ refreshToken: s.botRefreshToken });
  else if (s.botUser && password) bot.logOn({ accountName: s.botUser, password });
  else { gcReady = null; return Promise.reject(new Error('Connecte d\'abord le compte Steam secondaire (Réglages → CS2).')); }
  return gcReady;
}

function disconnectBot() {
  try { bot && bot.logOff(); } catch { /* déjà déconnecté */ }
  bot = null; gc = null; gcReady = null;
}

async function demoUrlFor(shareCode) {
  const client = await connectBot();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Pas de réponse de CS2 pour ce match.')), 30000);
    client.once('matchList', (matches) => {
      clearTimeout(timer);
      const m = matches && matches[0];
      const rounds = m?.roundstatsall || [];
      const url = m?.roundstats_legacy?.map || rounds.map((r) => r.map).filter(Boolean).pop();
      if (!url) return reject(new Error('Valve ne garde plus la démo de ce match (elles expirent après quelques semaines).'));
      resolve({ url, time: m.matchtime ? new Date(m.matchtime * 1000).toISOString() : null });
    });
    client.requestGame(shareCode);
  });
}

async function downloadDemo(url, out) {
  const bz2 = require('unbzip2-stream');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Téléchargement de la démo impossible (${res.status}).`);
  const src = Readable.fromWeb(res.body);
  if (url.endsWith('.bz2')) await pipeline(src, bz2(), fs.createWriteStream(out));
  else await pipeline(src, fs.createWriteStream(out));
  return out;
}

// ---------- Analyse de la démo ----------

function analyzeDemo(demoPath, steamId64) {
  const parser = require('@laihoe/demoparser2');
  const header = parser.parseHeader(demoPath) || {};
  const deaths = parser.parseEvent(demoPath, 'player_death', ['team_num'], ['total_rounds_played']) || [];
  const roundEnds = parser.parseEvent(demoPath, 'round_end', [], ['total_rounds_played']) || [];
  let roster = [];
  try { roster = parser.parsePlayerInfo(demoPath) || []; } catch { /* vieux format */ }

  const me = String(steamId64);
  const myName = (roster.find((p) => String(p.steamid) === me) || {}).name
    || (deaths.find((d) => String(d.attacker_steamid) === me) || {}).attacker_name || '';
  const myTeamOf = (round) => {
    const d = deaths.find((x) => x.total_rounds_played === round && (String(x.attacker_steamid) === me || String(x.user_steamid) === me));
    if (!d) return null;
    return String(d.attacker_steamid) === me ? d.attacker_team_num : d.user_team_num;
  };

  const byRound = new Map();
  for (const d of deaths) {
    if (!byRound.has(d.total_rounds_played)) byRound.set(d.total_rounds_played, []);
    byRound.get(d.total_rounds_played).push(d);
  }

  const kills = deaths.filter((d) => String(d.attacker_steamid) === me && String(d.user_steamid) !== me)
    .map((d) => ({ tick: d.tick, round: d.total_rounds_played + 1, victim: d.user_name, weapon: d.weapon, headshot: !!d.headshot }));

  const highlights = [];
  let roundsWon = 0; let roundsLost = 0;
  for (const [round, list] of byRound) {
    const team = myTeamOf(round);
    const end = roundEnds.find((r) => r.total_rounds_played === round + 1 || r.total_rounds_played === round);
    const won = end && team != null ? Number(end.winner) === Number(team) : null;
    if (won === true) roundsWon++; else if (won === false) roundsLost++;

    const mine = list.filter((d) => String(d.attacker_steamid) === me && String(d.user_steamid) !== me);
    if (!mine.length) continue;

    // Clutch : tu es le dernier en vie de ton équipe face à 2 adversaires ou plus, et la manche est gagnée.
    let clutchVs = 0;
    if (team != null) {
      const teamDead = new Set(); const enemyDead = new Set();
      const teamSize = Math.max(1, new Set(roster.filter((p) => Number(p.team_number) === Number(team)).map((p) => String(p.steamid))).size || 5);
      const enemySize = Math.max(1, new Set(roster.filter((p) => p.team_number != null && Number(p.team_number) !== Number(team) && Number(p.team_number) > 1).map((p) => String(p.steamid))).size || 5);
      for (const d of list) {
        if (Number(d.user_team_num) === Number(team)) teamDead.add(String(d.user_steamid)); else enemyDead.add(String(d.user_steamid));
        const meAlive = !teamDead.has(me);
        if (!clutchVs && meAlive && teamSize - teamDead.size === 1 && enemySize - enemyDead.size >= 2) clutchVs = enemySize - enemyDead.size;
      }
      if (!won) clutchVs = 0;
    }

    const n = mine.length;
    const heads = mine.filter((d) => d.headshot).length;
    let tag = null;
    if (n >= 5) tag = 'Ace';
    else if (clutchVs >= 2) tag = `1 contre ${clutchVs}`;
    else if (n >= 3) tag = `${n} kills`;
    else if (n === 2 && heads === 2) tag = '2 têtes';
    if (!tag) continue;

    const first = mine[0].tick; const last = mine[mine.length - 1].tick;
    const start = Math.max(0, first - 5 * TICKRATE);
    const endTick = last + 3 * TICKRATE;
    const weapons = [...new Set(mine.map((d) => d.weapon))];
    highlights.push({
      id: `r${round + 1}`,
      round: round + 1,
      tag,
      kind: n >= 5 ? 'Aces' : clutchVs >= 2 ? 'Clutchs' : n >= 3 ? 'Multi-kills' : 'Headshots',
      kills: n,
      headshots: heads,
      weapon: weapons.join(', '),
      startTick: start,
      endTick,
      seconds: Math.round((endTick - start) / TICKRATE),
      killOffsets: mine.map((d) => Math.round(((d.tick - start) / TICKRATE) * 10) / 10)
    });
  }

  return {
    map: (header.map_name || '').replace(/^de_/, '').replace(/^\w/, (c) => c.toUpperCase()) || 'Inconnue',
    playerName: myName,
    kills: kills.length,
    headshots: kills.filter((k) => k.headshot).length,
    roundsWon,
    roundsLost,
    killList: kills,
    highlights
  };
}

// ---------- Matchs enregistrés ----------

function listMatches() {
  const dir = path.join(dataDir(), 'matches');
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
    .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } })
    .filter(Boolean)
    .sort((a, b) => String(b.playedAt || b.addedAt).localeCompare(String(a.playedAt || a.addedAt)));
}

function saveMatch(m) {
  fs.writeFileSync(path.join(dataDir(), 'matches', `${m.id}.json`), JSON.stringify(m, null, 2));
  events.emit('matches', listMatches());
}

async function processDemoFile(demoPath, extra = {}) {
  const s = settings.load();
  if (!s.steam.steamId64) await autoConfigure();
  if (!settings.load().steam.steamId64) throw new Error('Indique ton SteamID64 dans Matchs CS2.');
  log('Analyse de la démo…');
  const a = analyzeDemo(demoPath, settings.load().steam.steamId64);
  const id = extra.id || path.basename(demoPath, '.dem');
  const m = {
    id,
    shareCode: extra.shareCode || null,
    playedAt: extra.playedAt || fs.statSync(demoPath).mtime.toISOString(),
    addedAt: new Date().toISOString(),
    demoPath,
    ...a,
    recorded: []
  };
  if (a.playerName && !s.steam.playerName) settings.save({ steam: { playerName: a.playerName } });
  saveMatch(m);
  log(`${a.map} : ${a.kills} kills, ${a.highlights.length} moments forts.`);
  return m;
}

function cs2Running() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq cs2.exe', '/FO', 'CSV', '/NH'], { windowsHide: true }, (err, out) => {
      resolve(!err && /cs2\.exe/i.test(String(out)));
    });
  });
}

let syncing = false;
async function syncMatches({ quiet = false } = {}) {
  if (syncing) return [];
  const s = settings.load().steam;
  if (s.botIsMain && await cs2Running()) {
    throw new Error('Ferme CS2 pour récupérer tes démos : avec ton compte principal, Steam te déconnecterait de la partie.');
  }
  syncing = true;
  try { return await doSync(quiet); } finally { syncing = false; }
}

async function doSync(quiet) {
  const codes = await fetchNewShareCodes();
  if (!codes.length) { if (!quiet) log('Aucun nouveau match.'); return []; }
  if (!codes.length) { log('Aucun nouveau match.'); return []; }
  log(`${codes.length} nouveau(x) match(s) trouvé(s).`);
  const done = [];
  for (const code of codes) {
    const { matchId } = decodeShareCode(code);
    if (listMatches().some((m) => m.id === matchId)) continue;
    try {
      log(`Récupération de la démo ${code}…`);
      const { url, time } = await demoUrlFor(code);
      const demo = path.join(dataDir(), 'demos', `${matchId}.dem`);
      await downloadDemo(url, demo);
      done.push(await processDemoFile(demo, { id: matchId, shareCode: code, playedAt: time }));
    } catch (e) {
      log(`Match ${code} ignoré : ${e.message}`);
    }
  }
  disconnectBot();
  return done;
}


// ---------- Configuration automatique ----------

// Trouve le compte Steam connecté sur ce PC (SteamID64 et pseudo), sans rien demander.
async function detectSteamAccount() {
  const steam = (await regQuery('HKCU\\Software\\Valve\\Steam', 'SteamPath')).replace(/\//g, '\\');
  if (!steam) return null;
  let vdf = '';
  try { vdf = fs.readFileSync(path.join(steam, 'config', 'loginusers.vdf'), 'utf8'); } catch { return null; }
  const users = [...vdf.matchAll(/"(\d{17})"\s*\{([^}]*)\}/g)].map((m) => ({
    steamId64: m[1],
    name: (m[2].match(/"PersonaName"\s+"([^"]*)"/i) || [])[1] || '',
    recent: /"MostRecent"\s+"1"/i.test(m[2])
  }));
  return users.find((u) => u.recent) || users[0] || null;
}

async function autoConfigure() {
  const s = settings.load();
  if (!s.steam.steamId64) {
    const acc = await detectSteamAccount();
    if (acc) {
      settings.save({ steam: { steamId64: acc.steamId64, playerName: s.steam.playerName || acc.name } });
      log(`Compte Steam détecté : ${acc.name || acc.steamId64}.`);
    }
  }
}

// Les démos téléchargées depuis CS2 (onglet Regarder) arrivent dans game/csgo/replays : on les analyse toutes seules.
const seenDemos = new Set();
async function importReplays() {
  let root;
  try { ({ root } = await findCs2()); } catch { return []; }
  const dir = path.join(root, 'game', 'csgo', 'replays');
  if (!fs.existsSync(dir)) return [];
  const known = new Set(listMatches().map((m) => m.demoPath));
  const added = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.dem'))) {
    const full = path.join(dir, f);
    if (known.has(full) || seenDemos.has(full)) continue;
    seenDemos.add(full);
    try { added.push(await processDemoFile(full, { id: path.basename(f, '.dem') })); } catch (e) { log(`Démo ${f} ignorée : ${e.message}`); }
  }
  return added;
}

function watchReplays() {
  findCs2().then(({ root }) => {
    const dir = path.join(root, 'game', 'csgo', 'replays');
    fs.mkdirSync(dir, { recursive: true });
    let timer = null;
    fs.watch(dir, () => { clearTimeout(timer); timer = setTimeout(() => importReplays(), 8000); });
  }).catch(() => { /* CS2 pas installé */ });
}

function startAuto() {
  autoConfigure().then(importReplays).catch(() => {});
  watchReplays();
  const tick = async () => {
    const s = settings.load().steam;
    const ready = s.apiKey && s.steamId64 && s.authCode && s.lastShareCode && s.botRefreshToken;
    if (!ready) return;
    try { await syncMatches({ quiet: true }); } catch { /* réessaie plus tard */ }
  };
  setTimeout(tick, 60 * 1000);
  setInterval(tick, 30 * 60 * 1000);
}

// ---------- Rejeu dans CS2 pour filmer les moments forts ----------

function regQuery(key, value) {
  return new Promise((resolve) => {
    execFile('reg', ['query', key, '/v', value], { windowsHide: true }, (err, out) => {
      if (err) return resolve('');
      const m = String(out).match(new RegExp(`${value}\\s+REG_\\w+\\s+(.+)`));
      resolve(m ? m[1].trim() : '');
    });
  });
}

async function findCs2() {
  const s = settings.load();
  const candidates = [];
  if (s.cs2Path) candidates.push(s.cs2Path);
  const steam = (await regQuery('HKCU\\Software\\Valve\\Steam', 'SteamPath')).replace(/\//g, '\\');
  if (steam) {
    const libs = [steam];
    try {
      const vdf = fs.readFileSync(path.join(steam, 'steamapps', 'libraryfolders.vdf'), 'utf8');
      for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) libs.push(m[1].replace(/\\\\/g, '\\'));
    } catch { /* pas de bibliothèque en plus */ }
    for (const l of libs) candidates.push(path.join(l, 'steamapps', 'common', 'Counter-Strike Global Offensive'));
  }
  for (const c of candidates) {
    const exe = path.join(c, 'game', 'bin', 'win64', 'cs2.exe');
    if (fs.existsSync(exe)) return { root: c, exe };
  }
  throw new Error('CS2 introuvable. Indique son dossier dans Réglages → CS2.');
}

function connectConsole(port, timeoutMs = 180000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => resolve(sock));
      sock.on('error', () => {
        sock.destroy();
        if (Date.now() - started > timeoutMs) reject(new Error('CS2 ne s\'est pas ouvert à temps.'));
        else setTimeout(attempt, 2000);
      });
    };
    attempt();
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function recordHighlights(matchId, recorder, onlyIds = null) {
  const m = listMatches().find((x) => x.id === matchId);
  if (!m) throw new Error('Match introuvable.');
  if (!m.demoPath || !fs.existsSync(m.demoPath)) throw new Error('La démo de ce match a été supprimée.');
  const list = m.highlights.filter((h) => !onlyIds || onlyIds.includes(h.id));
  if (!list.length) throw new Error('Aucun moment fort à filmer.');
  const s = settings.load();
  const { root, exe } = await findCs2();

  const destDir = path.join(root, 'game', 'csgo', 'fragbox');
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(m.demoPath, path.join(destDir, `${m.id}.dem`));

  const port = 2121;
  log('Ouverture de CS2 avec la démo…');
  const game = spawn(exe, ['-netconport', String(port), '-novid', '-console', '+playdemo', `fragbox/${m.id}`], { detached: true, stdio: 'ignore' });
  game.unref();
  const sock = await connectConsole(port);
  const send = (cmd) => sock.write(`${cmd}\n`);
  log('CS2 est ouvert. Chargement de la démo…');
  await wait(25000);
  await recorder.start();
  send('cl_draw_only_deathnotices 1');
  send('demo_timescale 1');

  const name = m.playerName || s.steam.playerName;
  for (const h of list) {
    log(`Manche ${h.round} : ${h.tag}…`);
    send('demo_pause');
    send(`demo_gototick ${h.startTick}`);
    await wait(3000);
    if (name) send(`spec_player "${name.replace(/"/g, '')}"`);
    send('spec_mode 4');
    send('demo_resume');
    const secs = Math.min(h.seconds, s.bufferSeconds + 6);
    await wait(secs * 1000 + 800);
    send('demo_pause');
    await wait(1500);
    try {
      const file = await recorder.saveClip({
        seconds: secs,
        source: 'démo',
        meta: {
          game: 'Counter-Strike 2', title: `${h.tag} en manche ${h.round}`, map: m.map, weapon: h.weapon,
          tag: h.tag, kind: h.kind, kills: h.kills, killOffsets: h.killOffsets, matchId: m.id
        }
      });
      m.recorded.push({ id: h.id, file });
      saveMatch(m);
    } catch (e) { log(`Clip raté : ${e.message}`); }
  }
  send('cl_draw_only_deathnotices 0');
  send('disconnect');
  sock.end();
  if (!s.keepDemos) {
    try { fs.unlinkSync(m.demoPath); fs.unlinkSync(path.join(destDir, `${m.id}.dem`)); m.demoPath = null; saveMatch(m); } catch { /* déjà supprimée */ }
  }
  log('Terminé : les clips sont dans ta bibliothèque.');
  return m;
}

module.exports = {
  events, decodeShareCode, fetchNewShareCodes, syncMatches, processDemoFile, analyzeDemo,
  listMatches, recordHighlights, connectBot, disconnectBot, setGuardAsker, findCs2,
  startAuto, importReplays, detectSteamAccount
};
