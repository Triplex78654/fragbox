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
    gc.on('connectedToGC', () => {
      log('Connecté au coordinateur de CS2.');
      resolve(gc);
      const me = settings.load().steam.steamId64;
      if (me) gc.requestPlayersProfile(me, (p) => { if (p) saveRanks(p.rankings?.length ? p.rankings : [p.ranking]); });
    });
    gc.on('accountData', (hello) => {
      if (bot.steamID && String(bot.steamID.getSteamID64()) === String(settings.load().steam.steamId64)) {
        saveRanks(hello.rankings?.length ? hello.rankings : [hello.ranking]);
      }
    });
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

const ANALYSIS_VERSION = 3;

const WEAPONS = {
  ak47: 'AK-47', m4a1: 'M4A4', m4a1_silencer: 'M4A1-S', m4a1_silencer_off: 'M4A1-S', awp: 'AWP', deagle: 'Desert Eagle',
  usp_silencer: 'USP-S', usp_silencer_off: 'USP-S', hkp2000: 'P2000', glock: 'Glock-18', p250: 'P250', tec9: 'Tec-9',
  fiveseven: 'Five-SeveN', cz75a: 'CZ75-Auto', elite: 'Dual Berettas', revolver: 'R8', ssg08: 'SSG 08', galilar: 'Galil AR',
  famas: 'FAMAS', sg556: 'SG 553', aug: 'AUG', scar20: 'SCAR-20', g3sg1: 'G3SG1', mac10: 'MAC-10', mp9: 'MP9', mp7: 'MP7',
  mp5sd: 'MP5-SD', ump45: 'UMP-45', p90: 'P90', bizon: 'PP-Bizon', nova: 'Nova', xm1014: 'XM1014', mag7: 'MAG-7',
  sawedoff: 'Sawed-Off', m249: 'M249', negev: 'Negev', hegrenade: 'Grenade', inferno: 'Molotov', molotov: 'Molotov',
  incgrenade: 'Incendiaire', taser: 'Zeus', knife: 'Couteau', bayonet: 'Couteau', world: 'Chute'
};
const weaponName = (w) => {
  const k = String(w || '').replace(/^weapon_/, '').toLowerCase();
  if (WEAPONS[k]) return WEAPONS[k];
  if (k.startsWith('knife')) return 'Couteau';
  return k ? k.toUpperCase() : '?';
};
const mapName = (m) => {
  const k = String(m || '').replace(/^(de|cs|ar)_/, '');
  const special = { dust2: 'Dust II', overpass: 'Overpass', vertigo: 'Vertigo', ancient: 'Ancient', anubis: 'Anubis' };
  return special[k] || (k ? k.charAt(0).toUpperCase() + k.slice(1) : 'Inconnue');
};
const teamNum = (w) => {
  const s = String(w ?? '').toUpperCase();
  if (s === 'CT' || s === '3') return 3;
  if (s === 'T' || s === 'TERRORIST' || s === '2') return 2;
  return Number(w) || null;
};

function analyzeDemo(demoPath, steamId64) {
  const parser = require('@laihoe/demoparser2');
  const me = String(steamId64);
  const header = parser.parseHeader(demoPath) || {};
  const deaths = (parser.parseEvent(demoPath, 'player_death', ['team_num'], ['total_rounds_played']) || []).sort((x, y) => x.tick - y.tick);
  const roundEnds = (parser.parseEvent(demoPath, 'round_end', [], ['total_rounds_played']) || []).sort((x, y) => x.tick - y.tick);
  let roster = [];
  try { roster = parser.parsePlayerInfo(demoPath) || []; } catch { /* vieux format */ }

  // Ton équipe à chaque fin de manche (elle change à la mi-temps).
  const myTeamAt = new Map();
  try {
    const rows = parser.parseTicks(demoPath, ['team_num'], roundEnds.map((r) => r.tick), [me]) || [];
    for (const r of rows) myTeamAt.set(r.tick, Number(r.team_num));
  } catch { /* on se rabat sur les kills */ }

  const myName = (roster.find((p) => String(p.steamid) === me) || {}).name
    || (deaths.find((d) => String(d.attacker_steamid) === me) || {}).attacker_name || '';

  const rounds = new Map(); // numéro de manche (1, 2…) → infos
  const roundOf = (d) => d.total_rounds_played + 1;
  for (const d of deaths) {
    const r = roundOf(d);
    if (!rounds.has(r)) rounds.set(r, { round: r, deaths: [] });
    rounds.get(r).deaths.push(d);
  }
  // Associe chaque fin de manche à la manche dont les morts la précèdent.
  roundEnds.forEach((end, i) => {
    const r = i + 1;
    if (!rounds.has(r)) rounds.set(r, { round: r, deaths: [] });
    rounds.get(r).end = end;
  });

  const kills = deaths.filter((d) => String(d.attacker_steamid) === me && String(d.user_steamid) !== me)
    .map((d) => ({
      tick: d.tick, round: roundOf(d), victim: d.user_name || '?', weapon: weaponName(d.weapon),
      headshot: !!d.headshot, wallbang: Number(d.penetrated) > 0, noscope: !!d.noscope, smoke: !!d.thrusmoke,
      inair: !!d.attackerinair, blind: !!d.attackerblind, weaponRaw: String(d.weapon || '')
    }));
  const myDeaths = deaths.filter((d) => String(d.user_steamid) === me).length;
  const assists = deaths.filter((d) => String(d.assister_steamid) === me).length;

  let roundsWon = 0; let roundsLost = 0;
  const highlights = [];
  const roundList = [];
  for (const info of [...rounds.values()].sort((x, y) => x.round - y.round)) {
    const mineDeath = info.deaths.find((x) => String(x.attacker_steamid) === me || String(x.user_steamid) === me);
    let team = info.end ? myTeamAt.get(info.end.tick) : null;
    if (!team && mineDeath) team = String(mineDeath.attacker_steamid) === me ? mineDeath.attacker_team_num : mineDeath.user_team_num;
    const won = info.end && team ? teamNum(info.end.winner) === Number(team) : null;
    if (won === true) roundsWon++; else if (won === false) roundsLost++;

    const mine = info.deaths.filter((d) => String(d.attacker_steamid) === me && String(d.user_steamid) !== me);
    roundList.push({ round: info.round, won, kills: mine.length });
    if (!mine.length) continue;

    // Clutch : dernier en vie de ton équipe face à 2 adversaires ou plus, manche gagnée.
    let clutchVs = 0;
    if (team && won) {
      const teamDead = new Set(); const enemyDead = new Set();
      for (const d of info.deaths) {
        if (Number(d.user_team_num) === Number(team)) teamDead.add(String(d.user_steamid)); else enemyDead.add(String(d.user_steamid));
        if (!clutchVs && !teamDead.has(me) && teamDead.size === 4 && 5 - enemyDead.size >= 2) clutchVs = 5 - enemyDead.size;
      }
    }

    const n = mine.length;
    const heads = mine.filter((d) => d.headshot).length;
    let tag = null;
    if (n >= 5) tag = 'Ace';
    else if (clutchVs >= 2) tag = `Clutch 1v${clutchVs}`;
    else if (n >= 3) tag = `${n}K`;
    else if (n === 2 && heads === 2) tag = '2 HS';
    if (!tag) continue;
    highlights.push({
      id: `r${info.round}`, round: info.round, tag,
      kind: n >= 5 ? 'Aces' : clutchVs >= 2 ? 'Clutchs' : n >= 3 ? 'Multi-kills' : 'Headshots',
      kills: n, headshots: heads, ticks: mine.map((d) => d.tick),
      weapon: [...new Set(mine.map((d) => weaponName(d.weapon)))].join(', ')
    });
  }

  return {
    analysisVersion: ANALYSIS_VERSION,
    map: mapName(header.map_name),
    playerName: myName,
    kills: kills.length,
    deaths: myDeaths,
    assists,
    headshots: kills.filter((k) => k.headshot).length,
    roundsWon,
    roundsLost,
    result: roundsWon > roundsLost ? 'win' : roundsWon < roundsLost ? 'loss' : 'draw',
    rounds: roundList,
    killList: kills,
    highlights
  };
}

// Transforme les kills choisis en passages à filmer : un passage par manche,
// coupé en plusieurs si les kills sont trop éloignés pour un seul clip.
function segmentsFor(match, ticks, maxSeconds) {
  const chosen = match.killList.filter((k) => ticks.includes(k.tick)).sort((a, b) => a.tick - b.tick);
  const segs = [];
  for (const k of chosen) {
    const last = segs[segs.length - 1];
    const span = last ? (k.tick - last.startTick) / TICKRATE + 2 : 0;
    if (last && last.round === k.round && span <= maxSeconds) {
      last.kills.push(k);
      last.endTick = k.tick + 2 * TICKRATE;
    } else {
      segs.push({ round: k.round, kills: [k], startTick: Math.max(0, k.tick - 4 * TICKRATE), endTick: k.tick + 2 * TICKRATE });
    }
  }
  return segs.map((sgm) => {
    const n = sgm.kills.length;
    const hl = match.highlights.find((h) => h.round === sgm.round && h.kills === n);
    const tag = hl ? hl.tag : n > 1 ? `${n}K` : sgm.kills[0].headshot ? 'HS' : 'Kill';
    return {
      ...sgm,
      id: `r${sgm.round}-${sgm.kills[0].tick}`,
      tag,
      kind: hl ? hl.kind : n > 1 ? 'Multi-kills' : 'Kills',
      weapon: [...new Set(sgm.kills.map((k) => k.weapon))].join(', '),
      seconds: Math.round((sgm.endTick - sgm.startTick) / TICKRATE),
      killOffsets: sgm.kills.map((k) => Math.round(((k.tick - sgm.startTick) / TICKRATE) * 10) / 10)
    };
  });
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
  try { a.stats = require('./stats').computeStats(demoPath); } catch { /* stats indisponibles */ }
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
  const fresh = await fetchNewShareCodes();
  const st = settings.load().steam;
  const codes = [...new Set([...(st.pendingCodes || []), ...fresh])]
    .filter((c) => !listMatches().some((m) => m.id === decodeShareCode(c).matchId));
  if (!codes.length) { if (!quiet) log('Aucun nouveau match.'); settings.save({ steam: { pendingCodes: [] } }); return []; }
  if (!st.botRefreshToken) {
    // Sans compte connecté, on garde les matchs de côté au lieu de les perdre.
    settings.save({ steam: { pendingCodes: codes } });
    log(`${codes.length} match(s) trouvé(s). Pour télécharger leurs démos, connecte un compte Steam dans « Récupération des matchs ».`);
    return [];
  }
  log(`${codes.length} match(s) à récupérer.`);
  const done = [];
  const keep = [];
  for (const code of codes) {
    const { matchId } = decodeShareCode(code);
    try {
      log(`Récupération de la démo ${code}…`);
      const { url, time } = await demoUrlFor(code);
      const demo = path.join(dataDir(), 'demos', `${matchId}.dem`);
      await downloadDemo(url, demo);
      done.push(await processDemoFile(demo, { id: matchId, shareCode: code, playedAt: time }));
    } catch (e) {
      log(`Match ${code} : ${e.message}`);
      if (!/expirent|ne garde plus/.test(e.message)) keep.push(code);
    }
  }
  settings.save({ steam: { pendingCodes: keep } });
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

// Les matchs analysés par une ancienne version sont refaits (score, armes, kills un par un).
async function upgradeOldMatches() {
  const me = settings.load().steam.steamId64;
  if (!me) return;
  for (const m of listMatches()) {
    if (!m.demoPath || !fs.existsSync(m.demoPath)) continue;
    const old = (m.analysisVersion || 1) < ANALYSIS_VERSION;
    if (!old && m.stats) continue;
    try {
      const next = old ? { ...m, ...analyzeDemo(m.demoPath, me), recorded: m.recorded || [] } : { ...m };
      next.stats = require('./stats').computeStats(m.demoPath);
      saveMatch(next);
      await new Promise((r) => setTimeout(r, 50));
    } catch { /* démo illisible */ }
  }
}

function startAuto() {
  autoConfigure().then(upgradeOldMatches).then(importReplays).catch(() => {});
  watchReplays();
  const tick = async () => {
    const s = settings.load().steam;
    const ready = s.apiKey && s.steamId64 && s.authCode && s.lastShareCode;
    if (!ready) return;
    try { await syncMatches({ quiet: true }); } catch { /* réessaie plus tard */ }
  };
  setTimeout(tick, 60 * 1000);
  setInterval(tick, 30 * 60 * 1000);
}



// ---------- Rangs (Premier, compétitif, ailiers) ----------

const RANK_TYPES = { 6: 'competitive', 7: 'wingman', 11: 'premier' };
function ranksFile() { return path.join(dataDir(), 'ranks.json'); }
function loadRanks() { try { return JSON.parse(fs.readFileSync(ranksFile(), 'utf8')); } catch { return { history: [] }; } }
function saveRanks(list) {
  const r = loadRanks();
  let changed = false;
  for (const x of (list || []).filter(Boolean)) {
    const type = RANK_TYPES[x.rank_type_id];
    if (!type || !x.rank_id) continue;
    r[type] = { rank: x.rank_id, wins: x.wins || 0, perMap: (x.per_map_rank || []).map((m) => ({ mapId: m.map_id, rank: m.rank_id, wins: m.wins })) };
    if (type === 'premier') {
      const last = r.history[r.history.length - 1];
      if (!last || last.rating !== x.rank_id) r.history.push({ at: new Date().toISOString(), rating: x.rank_id });
    }
    changed = true;
  }
  if (!changed) return;
  r.updatedAt = new Date().toISOString();
  fs.writeFileSync(ranksFile(), JSON.stringify(r, null, 2));
  events.emit('ranks', r);
}

// ---------- Connexion Steam par QR code (appli Steam du téléphone) ----------

let qrSession = null;
async function qrLogin(onState) {
  const { LoginSession, EAuthTokenPlatformType } = require('steam-session');
  if (qrSession) { try { qrSession.cancelLoginAttempt(); } catch { /* déjà fini */ } }
  const session = new LoginSession(EAuthTokenPlatformType.SteamClient);
  qrSession = session;
  session.loginTimeout = 3 * 60 * 1000;
  session.on('remoteInteraction', () => onState({ status: 'scanned' }));
  session.on('authenticated', () => {
    const me = settings.load().steam.steamId64;
    const isMain = !me || String(session.steamID.getSteamID64()) === String(me);
    settings.save({ steam: { botRefreshToken: session.refreshToken, botUser: session.accountName, botIsMain: isMain } });
    if (!me) settings.save({ steam: { steamId64: String(session.steamID.getSteamID64()) } });
    disconnectBot();
    qrSession = null;
    onState({ status: 'done', account: session.accountName, isMain });
    log(`Compte Steam ${session.accountName} connecté.`);
    syncMatches({ quiet: false }).catch((e) => log(e.message));
  });
  session.on('timeout', () => { qrSession = null; onState({ status: 'expired' }); });
  session.on('error', (e) => { qrSession = null; onState({ status: 'error', error: e.message }); });
  const start = await session.startWithQR();
  const QR = require('qrcode');
  const image = await QR.toDataURL(start.qrChallengeUrl, { margin: 1, width: 280, color: { dark: '#111318', light: '#FFFFFF' } });
  session.on('polling', () => {});
  return { image };
}
function cancelQr() { if (qrSession) { try { qrSession.cancelLoginAttempt(); } catch { /* fini */ } qrSession = null; } }

// ---------- Revoir un match en 2D, sans lancer le jeu ----------

const REPLAY_VERSION = 4;
const STEP = 16; // un échantillon tous les 16 ticks (4 par seconde), lissé à l'affichage

async function replayData(matchId) {
  const m = listMatches().find((x) => x.id === matchId);
  if (!m) throw new Error('Match introuvable.');
  const dir = path.join(dataDir(), 'replays');
  fs.mkdirSync(dir, { recursive: true });
  const cache = path.join(dir, `${m.id}.json`);
  let root = null;
  try { ({ root } = await findCs2()); } catch { /* pas de CS2 : pas de radar */ }
  const { radar } = require('./mapImages');
  if (fs.existsSync(cache)) {
    try {
      const c = JSON.parse(fs.readFileSync(cache, 'utf8'));
      if (c.version === REPLAY_VERSION) return { ...c, radar: radar(c.mapCode || m.map, root) };
    } catch { /* on refait */ }
  }
  if (!m.demoPath || !fs.existsSync(m.demoPath)) throw new Error('La démo de ce match a été supprimée : impossible de le revoir.');
  log(`Préparation du replay 2D de ${m.map}…`);
  const parser = require('@laihoe/demoparser2');
  const f = m.demoPath;
  const header = parser.parseHeader(f) || {};
  const NADES = { smokegrenade_detonate: 'smoke', inferno_startburn: 'fire', flashbang_detonate: 'flash', hegrenade_detonate: 'he' };
  const all = (parser.parseEvents(f, ['round_freeze_end', 'round_end', 'round_start', 'player_death', 'bomb_planted', 'bomb_defused', 'bomb_exploded', 'smokegrenade_expired', 'inferno_expire', 'player_blind', ...Object.keys(NADES)], ['X', 'Y']) || [])
    .sort((a, b) => a.tick - b.tick);
  const of = (name) => all.filter((e) => e.event_name === name);
  const freeze = of('round_freeze_end');
  const ends = of('round_end');
  const starts = of('round_start');
  if (!ends.length) throw new Error('Cette démo ne contient aucune manche.');
  const first = Math.max(0, (freeze[0]?.tick || ends[0].tick) - 64 * 10);
  const last = ends[ends.length - 1].tick + 64 * 4;
  const ticks = [];
  for (let t = first; t <= last; t += STEP) ticks.push(t);
  const rows = parser.parseTicks(f, ['X', 'Y', 'Z', 'yaw', 'health', 'team_num', 'is_alive'], ticks) || [];

  const players = [];
  const idx = new Map();
  for (const r of rows) {
    const id = String(r.steamid);
    if (!idx.has(id) && Number(r.team_num) >= 2) { idx.set(id, players.length); players.push({ id, name: r.name || '?' }); }
  }
  const byTick = new Map();
  for (const r of rows) {
    const i = idx.get(String(r.steamid));
    if (i === undefined) continue;
    if (!byTick.has(r.tick)) byTick.set(r.tick, new Array(players.length).fill(null));
    const alive = r.is_alive && r.health > 0;
    byTick.get(r.tick)[i] = [Math.round(r.X), Math.round(r.Y), Math.round(r.yaw || 0), alive ? r.health : 0, Number(r.team_num), Math.round(r.Z || 0)];
  }
  const frames = ticks.map((t) => (byTick.get(t) || []).map((p) => p || 0));

  const sid = (v) => idx.get(String(v));
  const kills = of('player_death')
    .filter((d) => sid(d.user_steamid) !== undefined)
    .map((d) => ({
      t: d.tick, a: sid(d.attacker_steamid) ?? -1, v: sid(d.user_steamid), w: weaponName(d.weapon), wr: String(d.weapon || ''), hs: !!d.headshot,
      wall: Number(d.penetrated) > 0, smoke: !!d.thrusmoke, air: !!d.attackerinair, blind: !!d.attackerblind, ns: !!d.noscope,
      as: d.assister_steamid && sid(d.assister_steamid) !== undefined ? sid(d.assister_steamid) : -1, fa: !!d.assistedflash
    }));
  // Grenades : explosion, puis fin de la fumée ou du feu (même entité).
  const ENDS = { smokegrenade_detonate: 'smokegrenade_expired', inferno_startburn: 'inferno_expire' };
  const nades = all.filter((e) => NADES[e.event_name] && e.x !== undefined).map((e) => {
    const endName = ENDS[e.event_name];
    const end = endName && all.find((x) => x.event_name === endName && x.entityid === e.entityid && x.tick > e.tick);
    return { t: e.tick, end: end ? end.tick : null, type: NADES[e.event_name], x: Math.round(e.x), y: Math.round(e.y), z: Math.round(e.z || 0) };
  });
  const blinds = all.filter((e) => e.event_name === 'player_blind' && sid(e.user_steamid) !== undefined && e.blind_duration > 0.3)
    .map((e) => ({ t: e.tick, v: sid(e.user_steamid), d: Math.round(e.blind_duration * 10) / 10 }));

  // Trajectoires des grenades lancées (une position tous les 4 ticks).
  const THROWN = { CSmokeGrenadeProjectile: 'smoke', CMolotovProjectile: 'fire', CFlashbangProjectile: 'flash', CHEGrenadeProjectile: 'he', CDecoyProjectile: 'decoy' };
  const throws = [];
  try {
    const cur = new Map();
    for (const g of parser.parseGrenades(f) || []) {
      const type = THROWN[g.grenade_type];
      if (!type || g.x === null || g.x === undefined) continue;
      let tr = cur.get(g.grenade_entity_id);
      if (!tr || g.tick - tr.t1 > 32) {
        tr = { type, p: sid(g.steamid) ?? -1, t0: g.tick, t1: g.tick, pts: [] };
        cur.set(g.grenade_entity_id, tr); throws.push(tr);
      }
      if (g.tick - tr.t1 >= 4 || !tr.pts.length) { tr.pts.push([Math.round(g.x), Math.round(g.y), Math.round(g.z || 0)]); tr.t1 = g.tick; }
    }
  } catch { /* pas de trajectoires : seulement les explosions */ }
  for (const tr of throws) tr.step = tr.pts.length > 1 ? (tr.t1 - tr.t0) / (tr.pts.length - 1) : 4;
  const bomb = all.filter((e) => /^bomb_(planted|defused|exploded)$/.test(e.event_name))
    .map((e) => ({ t: e.tick, type: e.event_name.replace('bomb_', ''), x: Math.round(e.user_X ?? 0), y: Math.round(e.user_Y ?? 0) }));
  const rounds = ends.map((e, i) => {
    const prevEnd = i ? ends[i - 1].tick : first;
    const start = (starts.find((s) => s.tick >= prevEnd && s.tick < e.tick) || {}).tick || prevEnd;
    const live = (freeze.find((s) => s.tick >= prevEnd && s.tick < e.tick) || {}).tick || start;
    return { n: i + 1, start, live, end: e.tick + 64 * 3, winner: e.winner === 'CT' || e.winner === 3 ? 3 : 2 };
  });
  const me = String(settings.load().steam.steamId64 || '');
  const out = {
    version: REPLAY_VERSION, matchId: m.id, map: m.map, mapCode: header.map_name || m.map,
    tickrate: 64, first, step: STEP, me: idx.has(me) ? idx.get(me) : -1,
    players, frames, kills, nades, blinds, throws, bomb, rounds
  };
  fs.writeFileSync(cache, JSON.stringify(out));
  return { ...out, radar: radar(out.mapCode, root) };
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

async function findSteamExe() {
  const exe = (await regQuery('HKCU\\Software\\Valve\\Steam', 'SteamExe')).replace(/\//g, '\\');
  if (exe && fs.existsSync(exe)) return exe;
  const dir = (await regQuery('HKCU\\Software\\Valve\\Steam', 'SteamPath')).replace(/\//g, '\\');
  const guess = dir ? path.join(dir, 'steam.exe') : 'C:\\Program Files (x86)\\Steam\\steam.exe';
  if (fs.existsSync(guess)) return guess;
  throw new Error('Steam introuvable : ouvre Steam puis relance le tournage.');
}

function tryConsole(port) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port }, () => resolve(sock));
    sock.on('error', () => { sock.destroy(); resolve(null); });
  });
}

function connectConsole(port, timeoutMs = 240000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.createConnection({ host: '127.0.0.1', port }, () => resolve(sock));
      sock.on('error', () => {
        sock.destroy();
        if (Date.now() - started > timeoutMs) reject(new Error('CS2 ne s\'est pas ouvert à temps. Vérifie que Steam est connecté, puis relance.'));
        else setTimeout(attempt, 2000);
      });
    };
    attempt();
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Ouvre la démo d'un match dans CS2 (lancé par Steam) et renvoie la console du jeu.
async function openDemo(m, root, why = '') {
  const destDir = path.join(root, 'game', 'csgo', 'fragbox');
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(m.demoPath, path.join(destDir, `${m.id}.dem`));
  const port = 2121;
  // CS2 doit être lancé par Steam, sinon il refuse de démarrer (« Failed to connect with local Steam Client process »).
  let sock = await tryConsole(port);
  if (sock) {
    log('CS2 est déjà ouvert : chargement de la démo…');
    sock.write(`playdemo fragbox/${m.id}\n`);
    return sock;
  }
  if (await cs2Running()) throw new Error('Ferme CS2, puis relance : Fragbox doit ouvrir le jeu lui-même pour le piloter.');
  const steamExe = await findSteamExe();
  log(`Ouverture de CS2 via Steam${why ? ` (${why})` : ''}…`);
  const game = spawn(steamExe, ['-applaunch', '730', '-netconport', String(port), '-novid', '-console', '+playdemo', `fragbox/${m.id}`], { detached: true, stdio: 'ignore' });
  game.unref();
  sock = await connectConsole(port);
  log('CS2 est ouvert. Chargement de la démo…');
  return sock;
}

// Regarder le match entier dans CS2, à la place du joueur.
async function watchDemo(matchId) {
  const m = listMatches().find((x) => x.id === matchId);
  if (!m) throw new Error('Match introuvable.');
  if (!m.demoPath || !fs.existsSync(m.demoPath)) throw new Error('La démo de ce match a été supprimée : impossible de le revoir.');
  const { root } = await findCs2();
  const sock = await openDemo(m, root, 'revoir le match');
  const s = settings.load();
  await wait(20000);
  if (s.steam.steamId64) sock.write(`spec_player_by_accountid ${(BigInt(s.steam.steamId64) - 76561197960265728n).toString()}\nspec_mode 4\n`);
  sock.end();
  return true;
}

// Image de la carte pour chaque match.
async function map3dStatus(map) { return require('./map3d').status(map); }
async function map3dBuild(map, opts, onProgress) {
  const { root } = await findCs2();
  return require('./map3d').build(map, root, opts, onProgress);
}

async function killIcons() {
  let root = null;
  try { ({ root } = await findCs2()); } catch { /* CS2 absent */ }
  return require('./mapImages').icons(root);
}

async function withMapImages(list) {
  let root = null;
  try { ({ root } = await findCs2()); } catch { /* CS2 absent */ }
  const { mapImage } = require('./mapImages');
  return list.map((m) => ({ ...m, mapImage: mapImage(m.map, root) }));
}


// Filme dans CS2 les kills choisis : un clip par passage, et en option une vidéo qui les enchaîne.
async function recordKills(matchId, recorder, { ticks, combine = false } = {}) {
  const m = listMatches().find((x) => x.id === matchId);
  if (!m) throw new Error('Match introuvable.');
  if (!m.demoPath || !fs.existsSync(m.demoPath)) throw new Error('La démo de ce match a été supprimée.');
  const s = settings.load();
  const segs = segmentsFor(m, ticks || [], Math.max(10, s.bufferSeconds));
  if (!segs.length) throw new Error('Choisis au moins un kill.');
  const { root } = await findCs2();

  const destDir = path.join(root, 'game', 'csgo', 'fragbox');
  const sock = await openDemo(m, root, `${segs.length} passage${segs.length > 1 ? 's' : ''} à filmer`);
  const send = (cmd) => sock.write(`${cmd}\n`);
  await wait(25000);
  await recorder.start();
  send('cl_draw_only_deathnotices 1');
  send('demo_timescale 1');

  const accountId = (BigInt(s.steam.steamId64) - 76561197960265728n).toString();
  const name = m.playerName || s.steam.playerName;
  const files = [];
  for (const [i, h] of segs.entries()) {
    log(`Passage ${i + 1} sur ${segs.length} : manche ${h.round}, ${h.tag}…`);
    send('demo_pause');
    send(`demo_gototick ${h.startTick}`);
    await wait(3000);
    send(`spec_player_by_accountid ${accountId}`);
    if (name) send(`spec_player "${name.replace(/"/g, '')}"`);
    send('spec_mode 4');
    send('demo_resume');
    await wait(h.seconds * 1000 + 800);
    send('demo_pause');
    await wait(1500);
    try {
      const file = await recorder.saveClip({
        seconds: h.seconds,
        source: 'démo',
        meta: {
          game: 'Counter-Strike 2', title: `${h.tag} en manche ${h.round}`, map: m.map, weapon: h.weapon,
          tag: h.tag, kind: h.kind, kills: h.kills.length, headshots: h.kills.filter((k) => k.headshot).length,
          killOffsets: h.killOffsets, matchId: m.id
        }
      });
      files.push(file);
      m.recorded = [...(m.recorded || []), { id: h.id, round: h.round, tag: h.tag, ticks: h.kills.map((k) => k.tick), killOffsets: h.killOffsets, file }];
      saveMatch(m);
    } catch (e) { log(`Clip raté : ${e.message}`); }
  }
  send('cl_draw_only_deathnotices 0');
  send('disconnect');
  sock.end();

  let movie = null;
  if (combine && files.length > 1) {
    log('Montage de la vidéo du match…');
    const editor = require('./editor');
    const date = new Date(m.playedAt).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });
    movie = await editor.fragMovie({ files, title: `${m.map}, ${date}` }, recorder.encoder || 'libx264');
  }
  if (movie) { m.movie = movie; saveMatch(m); }
  if (!s.keepDemos) {
    try { fs.unlinkSync(m.demoPath); fs.unlinkSync(path.join(destDir, `${m.id}.dem`)); m.demoPath = null; saveMatch(m); } catch { /* déjà supprimée */ }
  }
  log(movie ? 'Terminé : la vidéo du match est dans Frag movies, les clips dans ta bibliothèque.' : 'Terminé : les clips sont dans ta bibliothèque.');
  return { files, movie };
}

// Un clip ou une vidéo supprimés disparaissent aussi des matchs.
function forgetFile(file) {
  for (const m of listMatches()) {
    const rec = (m.recorded || []).filter((r) => r.file !== file);
    if (rec.length !== (m.recorded || []).length || m.movie === file) {
      m.recorded = rec;
      if (m.movie === file) m.movie = null;
      saveMatch(m);
    }
  }
}

module.exports = { map3dStatus, map3dBuild, killIcons, forgetFile, watchDemo, withMapImages, replayData, qrLogin, cancelQr, loadRanks,
  events, decodeShareCode, fetchNewShareCodes, syncMatches, processDemoFile, analyzeDemo,
  listMatches, recordKills, connectBot, disconnectBot, setGuardAsker, findCs2,
  startAuto, importReplays, detectSteamAccount
};
