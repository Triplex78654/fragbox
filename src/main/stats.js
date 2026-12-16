// Statistiques détaillées d'un match, inspirées de Leetify : note d'impact, duels, échanges, clutchs,
// utilitaires, précision. Tout est calculé depuis la démo, pour les 10 joueurs.

const GUNS_EXCLUDED = /knife|bayonet|grenade|flashbang|molotov|incgrenade|decoy|c4|taser|inferno|world/i;
const TRADE_WINDOW = 5 * 64; // 5 s

// Chance de victoire des anti-terroristes selon les joueurs en vie et la bombe.
function winCT(ct, t, planted) {
  if (ct <= 0) return 0;
  if (t <= 0) return 1;
  const x = 0.95 * (ct - t) + 0.12 * (ct + t - 10) * Math.sign(ct - t) - (planted ? 1.1 : 0) + 0.05;
  return 1 / (1 + Math.exp(-x));
}

function computeStats(demoPath) {
  const parser = require('@laihoe/demoparser2');
  const ev = (parser.parseEvents(demoPath, [
    'round_freeze_end', 'round_end', 'player_death', 'player_hurt', 'weapon_fire', 'player_blind', 'bomb_planted'
  ], ['team_num']) || []).sort((a, b) => a.tick - b.tick);
  const of = (n) => ev.filter((e) => e.event_name === n);
  const ends = of('round_end');
  const freezes = of('round_freeze_end');
  if (!ends.length) return null;

  // Équipe et vie au début et à la fin de chaque manche.
  const startTicks = ends.map((e, i) => (freezes.find((f) => f.tick < e.tick && (i === 0 || f.tick > ends[i - 1].tick)) || { tick: i ? ends[i - 1].tick + 1 : 1 }).tick);
  const snap = parser.parseTicks(demoPath, ['team_num', 'is_alive'], [...startTicks, ...ends.map((e) => e.tick)]) || [];
  const P = new Map(); // steamid → stats
  const get = (id, name) => {
    id = String(id);
    if (!P.has(id)) P.set(id, {
      id, name: name || '?', team: 0, k: 0, d: 0, a: 0, dmg: 0, hsk: 0, kastRounds: 0, rounds: 0, impact: 0,
      open: { att: 0, won: 0 }, trades: { kills: 0, traded: 0 }, clutch: { att: 0, won: 0 }, multi: { 2: 0, 3: 0, 4: 0, 5: 0 },
      util: { flashes: 0, smokes: 0, he: 0, fire: 0, enemiesFlashed: 0, flashAssists: 0, heDmg: 0, fireDmg: 0 },
      acc: { shots: 0, hits: 0, head: 0 }, roundImpact: []
    });
    const p = P.get(id); if (name && p.name === '?') p.name = name;
    return p;
  };
  for (const r of snap) if (Number(r.team_num) >= 2) get(r.steamid, r.name);
  const isPlayer = (id) => id && P.has(String(id));

  const rounds = [];
  ends.forEach((end, i) => {
    const start = startTicks[i];
    const inRound = (e) => e.tick > (i ? ends[i - 1].tick : 0) && e.tick <= end.tick;
    const winner = end.winner === 'CT' || end.winner === 3 ? 3 : 2;
    const teamAt = new Map(); const alive = { 2: new Set(), 3: new Set() };
    for (const r of snap.filter((x) => x.tick === start)) {
      const t = Number(r.team_num); if (t < 2 || !isPlayer(r.steamid)) continue;
      teamAt.set(String(r.steamid), t); alive[t].add(String(r.steamid));
    }
    const aliveEnd = new Set(snap.filter((x) => x.tick === end.tick && x.is_alive).map((x) => String(x.steamid)));
    for (const id of teamAt.keys()) { const p = get(id); p.rounds += 1; p.team = teamAt.get(id); }

    const hp = new Map([...teamAt.keys()].map((id) => [id, 100]));
    const dmgOn = new Map(); // victime → Map(attaquant → dégâts)
    const kast = new Set(); const kills = new Map(); const impact = new Map();
    const add = (id, v) => impact.set(id, (impact.get(id) || 0) + v);
    let planted = false; let first = true;
    const deathsSoFar = [];
    let clutcher = null;

    for (const e of ev.filter(inRound)) {
      if (e.tick < start && e.event_name !== 'weapon_fire') continue;
      const a = String(e.attacker_steamid || ''), u = String(e.user_steamid || '');
      if (e.event_name === 'bomb_planted') planted = true;
      else if (e.event_name === 'weapon_fire' && isPlayer(u)) {
        const w = String(e.weapon || '');
        const p = get(u);
        if (/flashbang/.test(w)) p.util.flashes += 1;
        else if (/smokegrenade/.test(w)) p.util.smokes += 1;
        else if (/hegrenade/.test(w)) p.util.he += 1;
        else if (/molotov|incgrenade/.test(w)) p.util.fire += 1;
        else if (!GUNS_EXCLUDED.test(w)) p.acc.shots += 1;
      } else if (e.event_name === 'player_blind' && isPlayer(a) && isPlayer(u)) {
        if (teamAt.get(a) && teamAt.get(a) !== teamAt.get(u) && e.blind_duration > 1.1) get(a).util.enemiesFlashed += 1;
      } else if (e.event_name === 'player_hurt' && isPlayer(a) && isPlayer(u) && teamAt.get(a) !== teamAt.get(u)) {
        const real = Math.min(e.dmg_health || 0, hp.get(u) ?? 100);
        hp.set(u, Math.max(0, (hp.get(u) ?? 100) - real));
        const p = get(a); p.dmg += real;
        if (!dmgOn.has(u)) dmgOn.set(u, new Map());
        dmgOn.get(u).set(a, (dmgOn.get(u).get(a) || 0) + real);
        const w = String(e.weapon || '');
        if (w === 'hegrenade') p.util.heDmg += real;
        else if (w === 'inferno') p.util.fireDmg += real;
        else if (!GUNS_EXCLUDED.test(w)) { p.acc.hits += 1; if (e.hitgroup === 'head') p.acc.head += 1; }
      } else if (e.event_name === 'player_death' && isPlayer(u)) {
        const ut = teamAt.get(u); if (!ut) continue;
        const ot = ut === 3 ? 2 : 3;
        const before = winCT(alive[3].size, alive[2].size, planted);
        alive[ut].delete(u);
        const after = winCT(alive[3].size, alive[2].size, planted);
        const delta = Math.abs(after - before); // gain pour l'équipe adverse
        const victim = get(u); victim.d += 1; add(u, -delta);
        const killerOk = isPlayer(a) && a !== u && teamAt.get(a) === ot;
        // Échange : la victime avait tué un coéquipier du tueur juste avant.
        const isTrade = killerOk && deathsSoFar.some((x) => x.a === u && teamAt.get(x.u) === ot && e.tick - x.t <= TRADE_WINDOW);
        if (killerOk) {
          const k = get(a); k.k += 1; if (e.headshot) k.hsk += 1;
          kills.set(a, (kills.get(a) || 0) + 1); kast.add(a);
          if (isTrade) { k.trades.kills += 1; for (const x of deathsSoFar) if (x.a === u && teamAt.get(x.u) === ot && e.tick - x.t <= TRADE_WINDOW && !x.traded) { x.traded = true; get(x.u).trades.traded += 1; kast.add(x.u); } }
          if (first) { k.open.att += 1; k.open.won += 1; victim.open.att += 1; }
        }
        first = false;
        const assister = String(e.assister_steamid || '');
        if (isPlayer(assister) && teamAt.get(assister) === ot) {
          get(assister).a += 1; kast.add(assister);
          if (e.assistedflash) get(assister).util.flashAssists += 1;
        }
        // Partage du mérite façon Leetify : tueur 35, dégâts 30, flash 15, échange 20.
        const parts = [];
        if (killerOk) parts.push(['kill', 35]);
        const dm = [...(dmgOn.get(u) || new Map())].filter(([id]) => id !== a && teamAt.get(id) === ot);
        if (dm.length) parts.push(['dmg', 30]);
        if (e.assistedflash && isPlayer(assister)) parts.push(['flash', 15]);
        if (isTrade) parts.push(['trade', 20]);
        const total = parts.reduce((s, [, w]) => s + w, 0) || 1;
        for (const [kind, w] of parts) {
          const share = delta * (w / total);
          if (kind === 'kill' || kind === 'trade') add(a, share);
          else if (kind === 'flash') add(assister, share);
          else { const sum = dm.reduce((s, [, v]) => s + v, 0) || 1; for (const [id, v] of dm) add(id, share * (v / sum)); }
        }
        deathsSoFar.push({ t: e.tick, a, u });
        // Clutch : un seul joueur en vie contre au moins un adversaire.
        if (!clutcher) for (const tm of [2, 3]) {
          const other = tm === 3 ? 2 : 3;
          if (alive[tm].size === 1 && alive[other].size >= 1) { clutcher = { id: [...alive[tm]][0], team: tm, vs: alive[other].size }; break; }
        }
      }
    }
    if (clutcher) { const c = get(clutcher.id); c.clutch.att += 1; if (winner === clutcher.team) c.clutch.won += 1; }
    for (const id of teamAt.keys()) {
      if (aliveEnd.has(id)) kast.add(id);
      if (kast.has(id)) get(id).kastRounds += 1;
      const n = kills.get(id) || 0; if (n >= 2) get(id).multi[Math.min(5, n)] += 1;
      const v = (impact.get(id) || 0) * 100;
      get(id).impact += v; get(id).roundImpact.push(Math.round(v * 10) / 10);
    }
    rounds.push({ n: i + 1, winner, clutch: clutcher ? { id: clutcher.id, vs: clutcher.vs, won: winner === clutcher.team } : null });
  });

  const players = [...P.values()].filter((p) => p.rounds > 0).map((p) => ({
    id: p.id, name: p.name, team: p.team, k: p.k, d: p.d, a: p.a, rounds: p.rounds,
    adr: Math.round(p.dmg / p.rounds), hs: p.k ? Math.round((p.hsk / p.k) * 100) : 0,
    kast: Math.round((p.kastRounds / p.rounds) * 100), rating: Math.round((p.impact / p.rounds) * 100) / 100,
    open: p.open, trades: p.trades, clutch: p.clutch, multi: p.multi, util: p.util,
    acc: { shots: p.acc.shots, hits: p.acc.hits, pct: p.acc.shots ? Math.round((p.acc.hits / p.acc.shots) * 1000) / 10 : 0, head: p.acc.hits ? Math.round((p.acc.head / p.acc.hits) * 100) : 0 },
    roundImpact: p.roundImpact
  })).sort((x, y) => y.rating - x.rating);
  return { version: 1, players, rounds };
}

module.exports = { computeStats };
