(function () {
// Interface de Fragbox.
const { startVoice, stopVoice } = window.FragboxVoice;

const api = window.fragbox;
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const main = $('#main');
// Une miniature manquante reste invisible au lieu d'afficher une icône cassée.
document.addEventListener('error', (e) => { if (e.target.tagName === 'IMG') e.target.style.visibility = 'hidden'; }, true);

const state = {
  view: 'library',
  clips: [],
  filter: 'Tous',
  game: null,
  search: '',
  current: null,
  settings: null,
  rec: { recording: false },
  matches: [],
  movies: [],
  queue: loadQueue(),
  log: [],
  urls: new Map()
};

function loadQueue() { try { return JSON.parse(localStorage.getItem('queue') || '[]'); } catch { return []; } }
function saveQueue() {
  try { localStorage.setItem('queue', JSON.stringify(state.queue)); } catch { /* stockage indisponible */ }
  const b = $('#queueCount');
  b.hidden = !state.queue.length;
  b.textContent = state.queue.length;
}

// Les chemins Windows deviennent des adresses file:// utilisables par <img> et <video>.
function fileUrl(p) {
  if (!p) return '';
  if (/^(data|blob|https?):/.test(p)) return p;
  return window.fragbox.fileSrc(p);
}

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'err' ? 8000 : 4000);
}

// Toute erreur oubliée s'affiche au lieu de laisser un bouton qui « ne fait rien ».
let lastErr = { msg: '', at: 0 };
function showStray(err) {
  const msg = (err && (err.message || err.reason?.message)) || String(err || 'Erreur inconnue');
  if (/ResizeObserver|AbortError|The play\(\) request/.test(msg)) return;
  if (msg === lastErr.msg && Date.now() - lastErr.at < 5000) return;
  lastErr = { msg, at: Date.now() };
  console.error(err);
  toast(`Ça n'a pas marché : ${msg}`, 'err');
}
window.addEventListener('unhandledrejection', (e) => showStray(e.reason));
window.addEventListener('error', (e) => { if (e.error) showStray(e.error); });

async function act(fn, okMsg) {
  try {
    const r = await fn();
    if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg, 'ok');
    return r;
  } catch (e) {
    toast(e.message, 'err');
    return undefined;
  }
}

const fmtDur = (s) => { s = Math.round(s || 0); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function fmtWhen(iso) {
  const d = new Date(iso); const now = new Date();
  const mins = Math.round((now - d) / 60000);
  if (mins < 1) return "À l'instant";
  if (mins < 60) return `Il y a ${mins} min`;
  const days = Math.floor((new Date(now.toDateString()) - new Date(d.toDateString())) / 86400000);
  if (days === 0) return `Aujourd'hui à ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
  if (days === 1) return 'Hier';
  if (days < 7) return d.toLocaleDateString('fr-FR', { weekday: 'long' }).replace(/^\w/, (c) => c.toUpperCase());
  return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });
}

const kindOf = (c) => c.kind || (c.source === 'voix' ? 'Vocal' : c.source === 'démo' ? 'Démo' : 'Manuels');
const tagOf = (c) => c.tag || (c.source === 'voix' ? 'Clip vocal' : c.edited ? 'Monté' : null);

// ---------- Navigation ----------

function go(view, extra = {}) {
  // Pendant un tournage 3D, changer de page couperait le clip en cours.
  if (state.rendering3d) { toast('Tournage en cours : attends la fin ou clique sur « Arrêter ».'); return; }
  Object.assign(state, { view }, extra);
  $$('.nav-item').forEach((b) => b.setAttribute('aria-current', b.dataset.view === view || (view === 'clip' && b.dataset.view === 'library') || ((view === 'replay' || view === 'match') && b.dataset.view === 'matches') ? 'page' : 'false'));
  render();
  main.scrollTop = 0;
}

function render() {
  const views = { library: viewLibrary, clip: viewClip, matches: viewMatches, match: viewMatch, movies: viewMovies, settings: viewSettings, replay: viewReplay, stats: viewStats };
  (views[state.view] || viewLibrary)();
  renderGames();
}

function renderGames() {
  const counts = {};
  for (const c of state.clips) if (c.game !== 'Frag movie') counts[c.game] = (counts[c.game] || 0) + 1;
  const games = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  $('#gameList').innerHTML = games.length
    ? games.map(([g, n]) => `<button class="game-link" data-game="${esc(g)}" aria-pressed="${state.game === g}"><span>${esc(g)}</span><span>${n}</span></button>`).join('')
    : '<span class="side-label" style="font-weight:400">Tes jeux apparaîtront ici.</span>';
  $$('.game-link').forEach((b) => b.onclick = () => go('library', { game: state.game === b.dataset.game ? null : b.dataset.game }));
}

// ---------- Bibliothèque ----------

function feedHtml(c, max = 1) {
  if (!c.weapon) return '';
  const rows = Array.from({ length: Math.min(max, c.kills || 1) }, (_, i) =>
    `<div class="feed-row"><span>Toi</span><span class="w">${esc(c.weapon.split(',')[0])}</span>${i === 0 && c.headshots ? '<span class="h">tête</span>' : ''}</div>`).join('');
  return `<div class="feed">${rows}</div>`;
}

function thumbHtml(c, big = false) {
  const tag = tagOf(c);
  return `<div class="thumb${big ? ' big' : ''}">
    ${c.map ? `<span class="ghost-map" aria-hidden="true">${esc(c.map)}</span>` : ''}
    <img src="${fileUrl(c.thumb)}?v=${c.duration ? 1 : 0}" alt="" loading="lazy">
    ${feedHtml(c, big ? 3 : 1)}
    ${tag ? `<span class="tag${tag === 'Ace' ? ' ace' : ''}">${esc(tag)}</span>` : ''}
    ${c.duration ? `<span class="dur">${fmtDur(c.duration)}</span>` : ''}
  </div>`;
}

function filtered() {
  const q = state.search.trim().toLowerCase();
  return state.clips.filter((c) => c.game !== 'Frag movie')
    .filter((c) => !state.game || c.game === state.game)
    .filter((c) => state.filter === 'Tous' || kindOf(c) === state.filter)
    .filter((c) => !q || [c.title, c.game, c.map, c.weapon, c.tag].join(' ').toLowerCase().includes(q));
}

function viewLibrary() {
  const hotkey = state.settings?.hotkey || 'F8';
  const kinds = ['Tous', ...new Set(state.clips.filter((c) => c.game !== 'Frag movie').map(kindOf))];
  const list = filtered();
  const latest = state.clips.find((c) => c.game !== 'Frag movie');

  let hero = '';
  if (latest && !state.search && !state.game && state.filter === 'Tous') {
    const same = latest.matchId ? state.clips.filter((c) => c.matchId === latest.matchId).length : 0;
    hero = `<section class="hero" aria-labelledby="heroTitle">
      <div style="position:relative">${thumbHtml(latest, true)}
        <button class="play" data-open="${esc(latest.file)}" aria-label="Lire ${esc(latest.title)}"><svg viewBox="0 0 24 24"><path d="M7 4l14 8-14 8z"/></svg></button></div>
      <div class="hero-copy">
        <span class="eyebrow">Ton dernier clip, ${esc(fmtWhen(latest.createdAt).toLowerCase())}</span>
        <h1 id="heroTitle">${esc(latest.title)}</h1>
        <p>${esc([latest.game, latest.map && `sur ${latest.map}`, latest.weapon && `à ${latest.weapon}`].filter(Boolean).join(' '))}.${same > 1 ? ` ${same} clips viennent de ce match.` : ''}</p>
        <div class="actions">
          <button class="btn light" data-open="${esc(latest.file)}">Ouvrir le clip</button>
          <button class="btn" data-discord="${esc(latest.file)}">Envoyer sur Discord</button>
        </div>
      </div>
    </section>`;
  }

  const grid = list.length
    ? `<div class="grid">${list.map((c) => `<div class="card-wrap"><button class="card" data-open="${esc(c.file)}">
        ${thumbHtml(c)}
        <span style="display:flex;flex-direction:column;gap:3px"><span class="card-title">${esc(c.title)}</span>
        <span class="card-meta">${esc([fmtWhen(c.createdAt), c.map].filter(Boolean).join(', '))}</span></span>
      </button>${fileActions(c.file)}</div>`).join('')}</div>`
    : state.clips.length
      ? '<div class="empty"><h2>Aucun clip ne correspond</h2><p>Change de filtre ou efface ta recherche.</p></div>'
      : `<div class="empty"><h2>Aucun clip pour l'instant</h2>
          <p>Lance un jeu : l'enregistrement démarre tout seul et garde en permanence les ${state.settings?.bufferSeconds || 30} dernières secondes. Quand il se passe un truc, appuie sur <span class="kbd">${esc(hotkey)}</span> ou dis « clip ça ».</p>
          <p>Pour CS2, Fragbox peut aussi récupérer tes matchs et filmer tes meilleurs moments tout seul.</p>
          <div class="actions"><button class="btn primary" data-go="matches">Configurer CS2</button><button class="btn" data-go="settings">Régler l'enregistrement</button></div></div>`;

  main.innerHTML = `<div class="page">
    <div class="toolbar">
      <label class="sr" for="search">Rechercher un clip</label>
      <input id="search" class="search" type="search" placeholder="Rechercher une carte, une arme, un jeu" value="${esc(state.search)}">
      <div class="actions spacer">
        <button class="btn" id="importDemo">Importer une démo</button>
        <button class="btn primary" data-go="movies">Créer un frag movie</button>
      </div>
    </div>
    ${hero}
    <section aria-labelledby="allTitle" style="display:flex;flex-direction:column;gap:18px">
      <div class="toolbar"><h2 id="allTitle" style="font-size:24px;font-weight:600;margin-right:14px">${state.game ? esc(state.game) : 'Tous les clips'}</h2>
        ${kinds.map((k) => `<button class="chip" data-filter="${esc(k)}" aria-pressed="${state.filter === k}">${esc(k)}</button>`).join('')}
        <button class="btn small ghost spacer" id="openFolder">Ouvrir le dossier</button>
      </div>
      ${grid}
    </section>
  </div>`;

  const s = $('#search');
  s.oninput = () => { state.search = s.value; const pos = s.selectionStart; viewLibrary(); const n = $('#search'); n.focus(); n.setSelectionRange(pos, pos); };
  $$('[data-filter]').forEach((b) => b.onclick = () => { state.filter = b.dataset.filter; viewLibrary(); });
  $('#importDemo').onclick = importDemo;
  $('#openFolder').onclick = () => api.call('lib:openFolder');
  bindCommon();
}

function bindCommon() {
  $$('[data-open]').forEach((b) => b.onclick = () => openClip(b.dataset.open));
  $$('[data-go]').forEach((b) => b.onclick = () => go(b.dataset.go));
  $$('[data-discord]').forEach((b) => b.onclick = () => sendDiscord(b.dataset.discord, b));
  $$('[data-share]').forEach((b) => b.onclick = (e) => { e.stopPropagation(); shareMenu(b.dataset.share, b); });
  $$('[data-delete]').forEach((b) => b.onclick = (e) => { e.stopPropagation(); deleteFile(b.dataset.delete); });
}

const ICON_SHARE = '<svg viewBox="0 0 24 24"><path d="M4 12v7a1 1 0 001 1h14a1 1 0 001-1v-7M12 3v12M7 8l5-5 5 5"/></svg>';
const ICON_DEL = '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>';

function fileActions(file) {
  return `<div class="file-actions">
    <button class="icon-btn solid" data-share="${esc(file)}" aria-label="Partager" title="Partager">${ICON_SHARE}</button>
    <button class="icon-btn solid danger" data-delete="${esc(file)}" aria-label="Supprimer" title="Supprimer">${ICON_DEL}</button>
  </div>`;
}

function shareMenu(file, anchor) {
  closeShareMenu();
  const menu = document.createElement('div');
  menu.className = 'share-menu'; menu.setAttribute('role', 'menu');
  const opts = [
    ['discord', 'Envoyer sur Discord'],
    ['r2', 'Copier un lien public'],
    ['drive', 'Copier dans Google Drive'],
    ['reveal', "Afficher dans l'explorateur"]
  ];
  menu.innerHTML = opts.map(([k, l]) => `<button role="menuitem" data-k="${k}">${l}</button>`).join('');
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  const w = menu.offsetWidth, h = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(r.right - w, innerWidth - w - 8))}px`;
  menu.style.top = `${r.bottom + 6 + h > innerHeight ? r.top - h - 6 : r.bottom + 6}px`;
  menu.querySelector('button').focus();
  menu.onclick = async (e) => {
    const k = e.target.closest('button')?.dataset.k; if (!k) return;
    closeShareMenu();
    if (k === 'discord') await act(() => api.call('share:discord', file), 'Envoyé sur Discord.');
    if (k === 'r2') await act(() => api.call('share:r2', file), 'Lien copié : tu peux le coller où tu veux.');
    if (k === 'drive') await act(() => api.call('share:drive', file), 'Copié dans ton dossier Google Drive.');
    if (k === 'reveal') api.call('lib:reveal', file);
  };
  setTimeout(() => {
    document.addEventListener('click', closeShareMenu, { once: true });
    document.addEventListener('keydown', escShare);
  });
}
function escShare(e) { if (e.key === 'Escape') closeShareMenu(); }
function closeShareMenu() { document.querySelector('.share-menu')?.remove(); document.removeEventListener('keydown', escShare); }

async function deleteFile(file) {
  const movie = state.movies.some((m) => m.file === file);
  const what = movie ? 'ce frag movie' : 'ce clip';
  if (!(await confirmBox(`Supprimer ${what} ?`, 'La vidéo sera supprimée de ton PC. Les liens déjà partagés ne sont pas touchés.', 'Supprimer'))) return;
  const ok = await act(() => api.call('lib:remove', file), movie ? 'Frag movie supprimé.' : 'Clip supprimé.');
  if (!ok) return;
  state.queue = state.queue.filter((f) => f !== file); saveQueue();
  await Promise.all([loadClips(), loadMatches(), api.call('movie:list').then((m) => { state.movies = m; })]);
  if (state.view === 'clip') go('library'); else render();
}

async function sendDiscord(file, btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Envoi…'; }
  await act(() => api.call('share:discord', file), 'Clip envoyé sur Discord.');
  if (btn) { btn.disabled = false; btn.textContent = 'Envoyer sur Discord'; }
}

async function importDemo() {
  const m = await act(() => api.call('cs2:importDemo'));
  if (m) { toast(`${m.map} : ${m.highlights.length} moments forts trouvés.`, 'ok'); await loadMatches(); go('matches'); }
}

// ---------- Lecteur de clip ----------

function openClip(file) {
  const c = state.clips.find((x) => x.file === file);
  if (!c) return;
  go('clip', { current: { ...c, start: 0, end: c.duration || 0, slow: false, vertical: false, text: '', volumes: null, tracks: null } });
}

async function viewClip() {
  const c = state.current;
  if (!c) return go('library');
  const others = state.clips.filter((x) => x.file !== c.file && (c.matchId ? x.matchId === c.matchId : x.game === c.game)).slice(0, 4);
  const inQueue = state.queue.includes(c.file);
  main.innerHTML = `<div class="page">
    <div class="toolbar">
      <button class="btn small ghost" id="back"><svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg>Bibliothèque</button>
      <span class="sub">${esc([c.game, c.map, fmtWhen(c.createdAt)].filter(Boolean).join(', '))}</span>
    </div>
    <div class="player-layout">
      <div class="player-col">
        <video id="video" src="${fileUrl(c.file)}" controls preload="metadata"></video>
        <div>
          <div class="timeline" id="tl" role="group" aria-label="Sélection du passage à garder">
            <div class="sel" id="sel"></div>
            ${(c.killOffsets || []).map((k) => `<div class="k" data-k="${k}"></div>`).join('')}
            <div class="head" id="head"></div>
            <button class="handle" id="hIn" aria-label="Début du passage"></button>
            <button class="handle" id="hOut" aria-label="Fin du passage"></button>
          </div>
          <div class="tl-legend" style="margin-top:8px"><span id="tIn">0:00</span><span>${c.killOffsets?.length ? `Les traits jaunes marquent tes ${c.killOffsets.length} kills` : 'Fais glisser les poignées pour garder un passage'}</span><span id="tOut">${fmtDur(c.duration)}</span></div>
        </div>
        <div class="actions">
          <button class="btn ${c.slow ? 'on' : ''}" id="tSlow" aria-pressed="${c.slow}">Ralenti</button>
          <button class="btn ${c.vertical ? 'on' : ''}" id="tVert" aria-pressed="${c.vertical}">Format vertical</button>
          <label class="sr" for="tText">Texte à afficher</label>
          <input id="tText" class="text" type="text" placeholder="Ajouter un texte" value="${esc(c.text)}" style="flex:1 1 200px">
          <button class="btn primary" id="export">Exporter le montage</button>
        </div>
        <div class="progress" id="exportBar" hidden><div></div></div>
      </div>
      <aside class="aside">
        <div style="display:flex;flex-direction:column;gap:8px">
          <label class="sr" for="title">Titre du clip</label>
          <input id="title" class="title-input" value="${esc(c.title)}">
          <span class="sub">${esc([c.kills && `${c.kills} kills`, c.weapon && `à ${c.weapon}`, c.duration && `${fmtDur(c.duration)}`].filter(Boolean).join(', ') || (c.source === 'voix' ? 'Clippé à la voix' : 'Clippé à la touche'))}</span>
        </div>
        <div style="display:flex;flex-direction:column;gap:10px">
          <button class="btn primary" data-discord="${esc(c.file)}">Envoyer sur Discord</button>
          <div class="two">
            <button class="btn" id="link">Copier le lien</button>
            <button class="btn" id="queue">${inQueue ? 'Retirer du montage' : 'Ajouter au montage'}</button>
            <button class="btn" id="drive">Copier sur Drive</button>
            <button class="btn" id="reveal">Voir le fichier</button>
          </div>
        </div>
        <div class="box" id="soundBox"><h2>Son</h2><span class="sub">Lecture des pistes…</span></div>
        ${others.length ? `<div style="display:flex;flex-direction:column;gap:12px"><h2 style="font-family:var(--body);font-size:15px">${c.matchId ? 'Dans le même match' : `Autres clips ${esc(c.game)}`}</h2>
          ${others.map((o) => `<button class="mini" data-open="${esc(o.file)}">${thumbHtml(o)}<span style="display:flex;flex-direction:column;gap:2px"><span style="font-weight:600">${esc(o.title)}</span><span class="card-meta">${esc(fmtWhen(o.createdAt))}</span></span></button>`).join('')}</div>` : ''}
        <button class="btn danger" id="del">Supprimer le clip</button>
      </aside>
    </div>
  </div>`;

  bindCommon();
  $('#back').onclick = () => go('library');
  const video = $('#video');
  video.onloadedmetadata = () => {
    if (Number.isFinite(video.duration) && video.duration > 0) {
      if (!c.end || c.end > video.duration || c.end === c.duration) c.end = video.duration;
      c.duration = video.duration;
    }
    drawTimeline();
  };
  video.ontimeupdate = () => {
    drawHead();
    if (c.end && video.currentTime > c.end && !video.paused) { video.pause(); video.currentTime = c.start; }
  };

  const tl = $('#tl');
  const pos = (x) => { const r = tl.getBoundingClientRect(); return Math.max(0, Math.min(1, (x - r.left) / r.width)) * (c.duration || 1); };
  tl.onclick = (e) => { if (e.target.classList.contains('handle')) return; video.currentTime = pos(e.clientX); };
  const drag = (which) => (e) => {
    e.preventDefault();
    const move = (ev) => {
      const t = pos(ev.clientX);
      if (which === 'in') c.start = Math.min(t, c.end - 0.5); else c.end = Math.max(t, c.start + 0.5);
      video.currentTime = which === 'in' ? c.start : c.end;
      drawTimeline();
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  $('#hIn').onpointerdown = drag('in');
  $('#hOut').onpointerdown = drag('out');
  const nudge = (which) => (e) => {
    const step = e.shiftKey ? 1 : 0.1;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const d = e.key === 'ArrowLeft' ? -step : step;
    if (which === 'in') c.start = Math.max(0, Math.min(c.start + d, c.end - 0.5)); else c.end = Math.min(c.duration, Math.max(c.end + d, c.start + 0.5));
    drawTimeline();
  };
  $('#hIn').onkeydown = nudge('in');
  $('#hOut').onkeydown = nudge('out');

  $('#tSlow').onclick = () => { c.slow = !c.slow; viewClip(); };
  $('#tVert').onclick = () => { c.vertical = !c.vertical; viewClip(); };
  $('#tText').oninput = (e) => { c.text = e.target.value; };
  $('#title').onchange = async (e) => {
    const t = e.target.value.trim(); if (!t) return;
    await act(() => api.call('lib:rename', c.file, t));
    c.title = t; const it = state.clips.find((x) => x.file === c.file); if (it) it.title = t;
  };
  $('#export').onclick = async () => {
    const bar = $('#exportBar'); bar.hidden = false; $('#export').disabled = true;
    const out = await act(() => api.call('edit:export', {
      file: c.file, start: c.start, end: c.end < c.duration - 0.05 ? c.end : undefined,
      vertical: c.vertical, slow: c.slow, text: c.text, volumes: c.volumes || []
    }), 'Montage exporté dans ta bibliothèque.');
    bar.hidden = true; $('#export').disabled = false;
    if (out) { await loadClips(); openClip(out); }
  };
  $('#link').onclick = () => act(() => api.call('share:r2', c.file), 'Lien copié : tu peux le coller où tu veux.');
  $('#drive').onclick = () => act(() => api.call('share:drive', c.file), 'Clip copié dans ton dossier Google Drive.');
  $('#reveal').onclick = () => api.call('lib:reveal', c.file);
  $('#queue').onclick = () => {
    state.queue = state.queue.includes(c.file) ? state.queue.filter((f) => f !== c.file) : [...state.queue, c.file];
    saveQueue(); viewClip();
  };
  $('#del').onclick = async () => {
    if (!(await confirmBox('Supprimer ce clip ?', 'Le fichier vidéo sera supprimé de ton PC.', 'Supprimer'))) return;
    await act(() => api.call('lib:remove', c.file), 'Clip supprimé.');
    state.queue = state.queue.filter((f) => f !== c.file); saveQueue();
    await loadClips(); go('library');
  };

  // Pistes audio : jeu, micro… réglables avant export.
  const tracks = c.tracks ?? await api.call('lib:tracks', c.file).catch(() => 0);
  c.tracks = tracks;
  const names = tracks === 2 ? ['Jeu', 'Ton micro'] : tracks === 1 ? ['Son'] : Array.from({ length: tracks }, (_, i) => `Piste ${i + 1}`);
  if (!c.volumes) c.volumes = names.map(() => 1);
  const box = $('#soundBox');
  if (box) {
    box.innerHTML = tracks
      ? `<h2>Son</h2>${names.map((n, i) => `<label class="row"><span>${n}</span><input type="range" min="0" max="2" step="0.05" value="${c.volumes[i]}" data-vol="${i}"><span>${Math.round(c.volumes[i] * 100)}%</span></label>`).join('')}<span class="sub">Appliqué quand tu exportes le montage.</span>`
      : '<h2>Son</h2><span class="sub">Ce clip n\'a pas de son. Choisis le son du jeu et ton micro dans les réglages.</span>';
    $$('[data-vol]', box).forEach((r) => r.oninput = () => { c.volumes[+r.dataset.vol] = +r.value; r.nextElementSibling.textContent = `${Math.round(r.value * 100)}%`; });
  }
}

function drawTimeline() {
  const c = state.current; if (!c || !c.duration) return;
  const pct = (t) => `${(t / c.duration) * 100}%`;
  $('#sel').style.left = pct(c.start); $('#sel').style.width = pct(c.end - c.start);
  $('#hIn').style.left = pct(c.start); $('#hOut').style.left = pct(c.end);
  $$('#tl .k').forEach((k) => { k.style.left = pct(+k.dataset.k); });
  $('#tIn').textContent = fmtDur(c.start); $('#tOut').textContent = fmtDur(c.end);
  drawHead();
}
function drawHead() {
  const c = state.current; const v = $('#video'); const h = $('#head');
  if (c && v && h && c.duration) h.style.left = `${(v.currentTime / c.duration) * 100}%`;
}

// ---------- Matchs CS2 ----------

// Sélection des kills à filmer, par match (gardée tant que l'app est ouverte).
const killSel = new Map();
function selOf(m) {
  if (!killSel.has(m.id)) {
    const done = new Set((m.recorded || []).flatMap((r) => r.ticks || []));
    const pre = (m.killList || []).map((k) => k.tick).filter((t) => !done.has(t));
    killSel.set(m.id, new Set(pre));
  }
  return killSel.get(m.id);
}
// File de tournage dans CS2 : tu ajoutes des matchs, et le tournage ne démarre que quand tu cliques.
const cs2Queue = (() => { try { return JSON.parse(localStorage.getItem('cs2Queue') || '[]'); } catch { return []; } })();
function saveCs2Queue() { try { localStorage.setItem('cs2Queue', JSON.stringify(cs2Queue)); } catch { /* stockage indisponible */ } }
function queueBar() {
  if (!cs2Queue.length) return '';
  const kills = cs2Queue.reduce((n, q) => n + q.ticks.length, 0);
  const mins = Math.max(1, Math.round((kills * 12 + cs2Queue.length * 60) / 60));
  return `<section class="notice qbar" aria-label="File de tournage CS2">
    <div><b>File de tournage CS2 : ${cs2Queue.length} match${cs2Queue.length > 1 ? 's' : ''}, ${kills} kill${kills > 1 ? 's' : ''}</b>
      <span class="sub">${cs2Queue.map((q) => esc(q.map)).join(', ')}. Environ ${mins} min. CS2 s'ouvre et prend l'écran : lance-le quand tu n'utilises pas le PC.</span></div>
    <label class="check"><input type="checkbox" id="qClose" checked> Fermer CS2 à la fin</label>
    <button class="btn" id="qClear">Vider</button>
    <button class="btn primary" id="qRun">Lancer le tournage dans CS2</button>
  </section>`;
}
const resultLabel = (m) => ({ win: 'Victoire', loss: 'Défaite', draw: 'Égalité' }[m.result] || '');

// Une ligne par match, façon historique Leetify : même présentation qu'il soit déjà analysé ou pas encore récupéré.
function matchRow(m) {
  const me = meOf(m);
  const busy = state.fetching?.[m.id];
  const hs = m.kills ? Math.round(((m.headshots || 0) / m.kills) * 100) : null;
  const img = m.mapImage;
  const status = m.remote
    ? (m.expired ? `<span class="sub">${m.source === 'faceit' ? 'Match FACEIT' : m.leetify ? 'Stats Leetify' : 'Démo expirée chez Valve'}</span>`
      : busy ? `<span class="fetching"><span class="spinner" aria-hidden="true"></span>${esc(busy)}</span>`
      : `<button class="btn small" data-fetch="${esc(m.id)}">Récupérer</button>`)
    : (m.highlights || []).slice(0, 3).map((h) => `<span class="pill${h.tag === 'Ace' ? ' ace' : ''}">${esc(h.tag)}</span>`).join('');
  const cell = (v, label, cls = '') => `<span class="kda ${cls}"><b>${v}</b><span>${label}</span></span>`;
  return `<article class="mrow${m.remote ? ' remote' : ''}">
    <button class="mrow-link" ${m.remote && !m.stats ? 'disabled' : `data-goto="${esc(m.id)}"`} aria-label="${esc(`${m.map}, ${fmtWhen(m.playedAt)}`)}">
      <span class="map-tile ${esc(m.result || '')}${img ? ' has-img' : ''}">${img ? `<img src="${fileUrl(img)}" alt="">` : `<span aria-hidden="true">${esc(m.map || 'CS2')}</span>`}</span>
      <span class="mrow-title"><b>${esc(m.map && m.map !== 'Match CS2' ? m.map : 'Carte inconnue')}</b><span class="sub">${esc(m.playedAt ? fmtWhen(m.playedAt) : 'Date inconnue')}</span></span>
      ${m.result ? `<span class="result ${esc(m.result)}">${resultLabel(m)}<b>${m.roundsWon} – ${m.roundsLost}</b></span>` : '<span class="result"><b>–</b></span>'}
      ${cell(me ? `<span class="r ${ratingBand(me.rating)[1]}">${fmtRating(me.rating)}</span>` : '–', 'Note')}
      ${cell(m.kills != null ? `${m.kills} / ${m.deaths ?? '–'} / ${m.assists ?? '–'}` : '–', 'K / D / A')}
      ${cell(me ? me.adr : '–', 'ADR')}
      ${cell(hs != null ? `${hs} %` : '–', 'à la tête')}
    </button>
    <span class="mrow-tags">${status}</span>
  </article>`;
}

// Clips filmés de ce match, dans l'ordre du match, chacun relié à ses kills.
function matchClips(m) {
  return (m.recorded || []).filter((r) => r.file && state.clips.some((c) => c.file === r.file))
    .sort((x, y) => Math.min(...(x.ticks || [0])) - Math.min(...(y.ticks || [0])));
}

function matchDetail(m) {
  const clips = matchClips(m);
  const choosing = state.choosing === m.id;
  const sel = selOf(m);
  const clipOfTick = new Map();
  clips.forEach((c, i) => (c.ticks || []).forEach((t, j) => clipOfTick.set(t, { i, offset: (c.killOffsets || [])[j] || 0 })));
  const cur = Math.min(state.playIdx?.[m.id] ?? 0, Math.max(0, clips.length - 1));

  const player = clips.length
    ? `<div class="mplayer">
        <video id="mvideo" data-match="${esc(m.id)}" src="${fileUrl(clips[cur].file)}" controls preload="metadata"></video>
        <div class="mplayer-bar"><span><b>${esc(clips[cur].tag || 'Kill')}</b>, manche ${clips[cur].round || ''}</span>
          <span class="sub">Clip ${cur + 1} sur ${clips.length}, enchaînés automatiquement</span>
          <span class="spacer"></span>
          ${m.movie ? `<button class="btn small" data-playfile="${esc(m.movie)}">Vidéo complète du match</button>` : ''}
          ${m.demoPath ? `<button class="btn small" data-watch="${esc(m.id)}">Revoir en 2D</button><button class="btn small" data-watch="${esc(m.id)}" data-cs2="1">Revoir dans CS2</button>` : ''}
        </div>
      </div>`
    : `<div class="mplayer empty-player">
        <div><h3>La vidéo de ce match n'est pas encore créée</h3>
        <p>Fragbox rejoue la démo dans sa carte 3D et filme ${choosing ? 'les kills que tu coches' : `tes ${m.kills} kills`}, sans ouvrir CS2. Garde Fragbox au premier plan pendant le tournage.</p></div>
        <div class="actions">
          <button class="btn primary" data-render3d="${esc(m.id)}" ${m.demoPath ? '' : 'disabled'}>Créer mes clips</button>
          <button class="btn" data-choose="${esc(m.id)}">${choosing ? 'Prendre tous mes kills' : 'Choisir les kills'}</button>
          ${m.demoPath ? `<button class="btn" data-watch="${esc(m.id)}">Revoir le match en 2D</button><button class="btn" data-watch="${esc(m.id)}" data-cs2="1">Regarder dans CS2</button>` : ''}
        </div>
        ${m.demoPath ? `<p class="sub">Tu préfères l'image du vrai jeu ? <button class="linkbtn" data-enqueue="${esc(m.id)}">${cs2Queue.some((q) => q.id === m.id) ? 'Déjà dans la file de tournage CS2' : 'Ajouter à la file de tournage CS2'}</button> : tu lances le tournage quand tu veux, depuis la page Matchs.</p>` : ''}
        ${m.demoPath ? '' : '<p class="sub">La démo de ce match a été supprimée.</p>'}
      </div>`;

  const byRound = new Map();
  for (const k of m.killList || []) {
    if (!byRound.has(k.round)) byRound.set(k.round, []);
    byRound.get(k.round).push(k);
  }
  const result = new Map((m.rounds || []).map((r) => [r.round, r.won]));
  const hlOf = new Map((m.highlights || []).map((h) => [h.round, h.tag]));
  const rows = [...byRound.entries()].map(([round, list]) => {
    const won = result.get(round);
    const first = clipOfTick.get(list[0].tick);
    const shot = first && state.clips.find((x) => x.file === clips[first.i].file);
    return `<div class="kr ${won === true ? 'w' : won === false ? 'l' : ''}">
      <span class="kr-n">${shot ? `<button class="kr-thumb" data-play="${esc(m.id)}|${first.i}|0" aria-label="Revoir la manche ${round}"><img src="${fileUrl(shot.thumb)}" alt=""></button>` : ''}<span><b>${round}</b><span>${won === true ? 'Gagnée' : won === false ? 'Perdue' : ''}</span></span></span>
      <div class="kr-feed">${list.map((k) => {
        const c = clipOfTick.get(k.tick);
        const box = choosing ? `<input type="checkbox" data-kill="${esc(m.id)}|${k.tick}" ${sel.has(k.tick) ? 'checked' : ''} aria-label="Garder ce kill">` : '';
        const tags = ICONS ? `<span class="icons">${killIcons(k)}</span>` : `<span class="w">${esc(k.weapon)}</span>${k.headshot ? '<span class="hs">HS</span>' : ''}${k.wallbang ? '<span class="tagx">à travers</span>' : ''}${k.noscope ? '<span class="tagx">no-scope</span>' : ''}`;
        const inner = `${box}<span class="you">Toi</span>${tags}<span class="victim">${esc(k.victim)}</span>${c ? '<svg viewBox="0 0 24 24" class="pl" aria-hidden="true"><path d="M7 4l14 8-14 8z"/></svg>' : ''}`;
        return c && !choosing
          ? `<button class="kf playable" data-play="${esc(m.id)}|${c.i}|${c.offset}" aria-label="Revoir ce kill">${inner}</button>`
          : `<label class="kf">${inner}</label>`;
      }).join('')}</div>
      ${hlOf.get(round) ? `<span class="pill${hlOf.get(round) === 'Ace' ? ' ace' : ''}">${esc(hlOf.get(round))}</span>` : '<span></span>'}
    </div>`;
  }).join('');

  return `<div class="mdetail">
    ${player}
    ${clips.length ? `<div class="mclips">${clips.map((c, i) => { const cl = state.clips.find((x) => x.file === c.file) || {}; return `<button class="mclip${i === cur ? ' on' : ''}" data-play="${esc(m.id)}|${i}|0">
        <div class="thumb"><img src="${fileUrl(cl.thumb)}" alt="" loading="lazy"><span class="tag${c.tag === 'Ace' ? ' ace' : ''}">${esc(c.tag || 'Kill')}</span>${cl.duration ? `<span class="dur">${fmtDur(cl.duration)}</span>` : ''}</div>
        <span class="card-title">Manche ${c.round || ''}</span></button>`; }).join('')}</div>` : ''}
    <div class="kr-head"><h3 class="mh">Tes kills, manche par manche</h3>${clips.length ? `<button class="btn small" data-choose="${esc(m.id)}">${choosing ? 'Annuler' : 'Filmer d\'autres kills'}</button>` : ''}</div>
    ${rows ? `<div class="krounds">${rows}</div>` : '<p class="sub">Aucun kill trouvé dans ce match.</p>'}
    ${choosing && clips.length ? `<div class="make-bar"><span><b>${sel.size}</b> kill${sel.size > 1 ? 's' : ''} choisi${sel.size > 1 ? 's' : ''}</span><span class="spacer"></span><button class="btn" data-enqueue="${esc(m.id)}" ${sel.size && m.demoPath ? '' : 'disabled'} title="Filmés plus tard dans le vrai jeu, quand tu lances la file">Ajouter à la file CS2</button><button class="btn primary" data-render3d="${esc(m.id)}" ${sel.size && m.demoPath ? '' : 'disabled'} title="Filmé dans la carte 3D de Fragbox, sans lancer CS2">Créer les clips</button></div>` : ''}
  </div>`;
}

async function viewMatches() {
  const s = state.settings || {};
  const st = s.steam || {};
  const ready = st.apiKey && st.steamId64 && st.authCode && st.lastShareCode;
  const botOk = !!st.botRefreshToken;

  const setup = `<section class="section" aria-labelledby="easyTitle">
    <h2 id="easyTitle">Le plus simple : depuis CS2</h2>
    <p>Dans CS2, onglet Regarder, puis Tes matchs : clique sur Télécharger à côté d'un match. Fragbox repère la démo toute seule, trouve tes kills et l'ajoute ici.</p>
    <div class="actions"><button class="btn" id="scanReplays">Analyser les démos déjà téléchargées</button></div>
  </section>
  <section class="section" aria-labelledby="setupTitle">
    <h2 id="setupTitle">Tout automatique : chaque match récupéré tout seul</h2>
    <p>Une fois relié, Fragbox vérifie tes matchs toutes les 30 minutes et les ajoute à la liste. Tu choisis ensuite lesquels télécharger pour les analyser et faire tes clips. Pour récupérer des matchs plus anciens, mets dans « Dernier code de partage connu » le code du plus ancien match visible dans CS2.</p>
    ${ready && botOk ? '<p class="done">Tout est relié. Les nouveaux matchs s\'ajoutent tout seuls à la liste.</p>' : `<ol class="steps">
      <li>Crée ta clé API Steam sur <a href="#" data-ext="https://steamcommunity.com/dev/apikey">steamcommunity.com/dev/apikey</a> (nom de domaine : mets « localhost »).</li>
      <li>Crée ton code d'authentification de matchs sur <a href="#" data-ext="https://help.steampowered.com/fr/wizard/HelpWithGameIssue/?appid=730&issueid=128">l'aide Steam</a>, à la ligne « Accès à l'historique de vos matchs ». Le dernier code de partage est sur la même page.</li>
      <li>Connecte le compte Steam qui téléchargera les démos : ton compte principal, ou un compte secondaire gratuit.</li>
    </ol>`}
    <div class="fields">
      <label class="field">Clé API Steam<input type="password" id="sApi" value="${esc(st.apiKey)}" autocomplete="off"></label>
      <label class="field">Ton SteamID64<input type="text" id="sId" value="${esc(st.steamId64)}" placeholder="7656119…"><small>${st.steamId64 ? 'Détecté automatiquement sur ce PC.' : 'Lance Steam une fois : il sera détecté tout seul.'}</small></label>
      <label class="field">Code d'authentification<input type="password" id="sAuth" value="${esc(st.authCode)}" placeholder="XXXX-XXXXX-XXXX" autocomplete="off"></label>
      <label class="field">Dernier code de partage connu<input type="text" id="sCode" value="${esc(st.lastShareCode)}" placeholder="CSGO-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx"></label>
    </div>
    <div class="actions"><button class="btn" id="saveSteam">Enregistrer</button></div>
    <div class="actions"><button class="btn primary" data-qr="1">${botOk ? 'Changer de compte Steam' : 'Connecter mon compte Steam'}</button>${botOk ? `<span class="done">Compte connecté : ${esc(st.botUser || 'Steam')}${st.botIsMain ? ' (ton compte principal, tes rangs s\'affichent dans Mes stats)' : ''}</span>` : ''}</div>
    <p class="sub">Tu scannes un QR code avec l'appli Steam de ton téléphone : pas de mot de passe à taper. Avec ton compte principal, Fragbox récupère aussi ton rang Premier et tes rangs compétitifs.</p>

  </section>`;

  const list = state.matches.map(matchRow).join('');
  main.innerHTML = `<div class="page">
    <div class="page-head"><h1>Matchs CS2</h1>
      <button class="btn" id="importDemo">Importer une démo</button>
      ${state.matches.some((x) => x.remote && !x.expired) ? `<button class="btn" id="fetchAll">Tout télécharger (${state.matches.filter((x) => x.remote && !x.expired).length})</button>` : ''}
      ${ready ? '<button class="btn primary" id="sync">Chercher mes nouveaux matchs</button>' : '<button class="btn" id="goSetup">Relier mon compte Steam</button>'}
    </div>
    ${(st.pendingCodes || []).length && !botOk ? `<div class="notice"><b>${st.pendingCodes.length} match${st.pendingCodes.length > 1 ? 's' : ''} en attente.</b> Steam les a trouvés, mais pour télécharger leurs démos Fragbox doit être connecté à un compte Steam (ton compte ou un compte secondaire), dans « Récupération des matchs » en bas de la page. <button class="btn small" data-qr="1">Connecter mon compte Steam</button></div>` : ''}
    ${queueBar()}
    <div class="log" id="log">${state.log.slice(-8).map((l) => `<div>${esc(l)}</div>`).join('')}</div>
    ${list ? `<div class="mlist">${list}</div>` : '<div class="empty"><h2>Aucun match pour l\'instant</h2><p>Télécharge un match dans CS2 (onglet Regarder, puis Tes matchs) : il apparaîtra ici tout seul.</p></div>'}
    ${list ? `<details class="setup" id="setupBox"${ready && botOk ? '' : ''}><summary>Récupération des matchs</summary><div class="form">${setup}</div></details>` : `<div class="form" id="setupBox">${setup}</div>`}
  </div>`;

  bindCommon();
  bindMatchActions();
}

const rerender = () => { const y = main.scrollTop; (state.view === 'match' ? viewMatch : viewMatches)(); main.scrollTop = y; };
function openMatchPage(id) { state.matchTab = state.matchTab && state.matchId === id ? state.matchTab : 'resume'; go('match', { matchId: id }); }

function bindMatchActions() {
  $$('[data-ext]').forEach((x) => x.onclick = (ev) => { ev.preventDefault(); api.call('app:openExternal', x.dataset.ext); });
  if ($('#importDemo')) $('#importDemo').onclick = importDemo;
  const openSetup = () => { const b = $('#setupBox'); if (b.tagName === 'DETAILS') b.open = true; b.scrollIntoView({ behavior: 'smooth' }); };
  ['#goSetup', '#goSetup2'].forEach((sel) => { const x = $(sel); if (x) x.onclick = openSetup; });
  $$('[data-qr]').forEach((b) => b.onclick = qrBox);
  $$('[data-fetch]').forEach((b) => b.onclick = async () => {
    const id = b.dataset.fetch;
    state.fetching = { ...(state.fetching || {}), [id]: 'Téléchargement…' };
    rerender();
    try { await api.call('cs2:fetchMatch', id); toast('Match téléchargé et analysé.'); }
    catch (e) { toast(e.message, 'err'); }
    delete state.fetching[id];
    await loadMatches(); rerender();
  });
  const remoteN = state.matches.filter((x) => x.remote && !x.expired).length;
  const all = $('#fetchAll'); if (all) all.onclick = async () => {
    for (const m of state.matches.filter((x) => x.remote && !x.expired)) {
      state.fetching = { ...(state.fetching || {}), [m.id]: 'Téléchargement…' }; rerender();
      try { await api.call('cs2:fetchMatch', m.id); } catch (e) { toast(e.message, 'err'); }
      delete state.fetching[m.id];
      await loadMatches(); rerender();
    }
  };
  void remoteN;
  $$('[data-goto]').forEach((b) => b.onclick = () => openMatchPage(b.dataset.goto));
  $$('[data-kill]').forEach((c) => c.onchange = () => {
    const [id, tick] = c.dataset.kill.split('|');
    const m = state.matches.find((x) => x.id === id); const sel = selOf(m);
    if (c.checked) sel.add(+tick); else sel.delete(+tick);
    rerender();
  });
  $$('[data-choose]').forEach((b) => b.onclick = () => {
    const id = b.dataset.choose;
    state.choosing = state.choosing === id ? null : id;
    if (state.choosing !== id) killSel.delete(id);
    rerender();
  });
  $$('[data-reveal]').forEach((b) => b.onclick = () => api.call('lib:reveal', b.dataset.reveal));
  $$('[data-playfile]').forEach((b) => b.onclick = () => api.call('lib:play', b.dataset.playfile));
  $$('[data-watch]').forEach((b) => b.onclick = async () => {
    const m = state.matches.find((x) => x.id === b.dataset.watch);
    if (!m) return;
    if (!b.dataset.cs2) return m.demoPath ? openReplay(m.id) : api.call('lib:play', m.movie);
    toast('Ouverture de CS2 via Steam : le match démarre dans une minute environ.', 'ok');
    b.disabled = true;
    await act(() => api.call('cs2:watch', m.id));
    b.disabled = false;
  });
  const mv = $('#mvideo');
  if (mv) {
    mv.onended = () => {
      const m = state.matches.find((x) => x.id === mv.dataset.match);
      const n = matchClips(m).length; const i = state.playIdx?.[m.id] ?? 0;
      if (i + 1 < n) { state.playIdx = { ...state.playIdx, [m.id]: i + 1 }; rerender(); $('#mvideo')?.play(); }
    };
  }
  $$('[data-play]').forEach((b) => b.onclick = () => {
    const [id, i, off] = b.dataset.play.split('|');
    state.playIdx = { ...state.playIdx, [id]: +i };
    rerender();
    const v = $('#mvideo');
    if (v) { v.currentTime = Math.max(0, +off - 2); v.play(); v.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
  });
  $$('[data-hl-pick]').forEach((b) => b.onclick = () => {
    const [id, round] = b.dataset.hlPick.split('|');
    const m = state.matches.find((x) => x.id === id); const sel = selOf(m);
    const h = m.highlights.find((x) => String(x.round) === round);
    const all = (h.ticks || []).every((t) => sel.has(t));
    (h.ticks || []).forEach((t) => (all ? sel.delete(t) : sel.add(t)));
    rerender();
  });
  if ($('#scanReplays')) $('#scanReplays').onclick = async () => {
    const r = await act(() => api.call('cs2:importReplays'), (x) => (x.length ? `${x.length} match(s) ajouté(s).` : 'Aucune nouvelle démo dans CS2.'));
    if (r) { await loadMatches(); rerender(); }
  };
  if ($('#saveSteam')) $('#saveSteam').onclick = async () => {
    await saveSettings({ steam: { apiKey: $('#sApi').value.trim(), steamId64: $('#sId').value.trim(), authCode: $('#sAuth').value.trim(), lastShareCode: $('#sCode').value.trim() } }, 'Infos Steam enregistrées.');
    rerender();
  };

  const sync = $('#sync');
  if (sync) sync.onclick = async () => {
    sync.disabled = true; sync.textContent = 'Recherche…';
    await act(() => api.call('cs2:sync'), (r) => (r.length ? `${r.length} match(s) ajouté(s).` : 'Tout est à jour.'));
    await loadMatches(); rerender();
  };
  $$('[data-enqueue]').forEach((b) => b.onclick = () => {
    const m = state.matches.find((x) => x.id === b.dataset.enqueue);
    const ticks = [...selOf(m)];
    if (!ticks.length) return toast('Choisis au moins un kill.', 'err');
    const i = cs2Queue.findIndex((q) => q.id === m.id);
    const item = { id: m.id, map: m.map, ticks };
    if (i >= 0) cs2Queue[i] = item; else cs2Queue.push(item);
    saveCs2Queue(); toast(`${m.map} ajouté à la file de tournage CS2 (${ticks.length} kill${ticks.length > 1 ? 's' : ''}).`, 'ok'); rerender();
  });
  const qClear = $('#qClear'); if (qClear) qClear.onclick = () => { cs2Queue.splice(0); saveCs2Queue(); rerender(); };
  const qRun = $('#qRun');
  if (qRun) qRun.onclick = async () => {
    qRun.disabled = true; qRun.textContent = 'Tournage en cours…';
    toast("CS2 va s'ouvrir : ne touche plus au PC jusqu'à la fin.");
    const r = await act(() => api.call('cs2:recordQueue', cs2Queue.slice(), { closeAfter: $('#qClose')?.checked !== false }),
      (x) => `Tournage terminé : ${x.clips} clip${x.clips > 1 ? 's' : ''} dans ta bibliothèque.`);
    if (r) {
      const failed = new Set((r.errors || []).map((e) => e.id));
      const keep = cs2Queue.filter((q) => failed.has(q.id)); cs2Queue.splice(0, cs2Queue.length, ...keep); saveCs2Queue();
      if (failed.size) toast(`${failed.size} match(s) n'ont pas pu être filmés et restent dans la file.`, 'err');
    }
    await loadMatches(); await loadClips(); rerender();
  };
  $$('[data-render3d]').forEach((b) => b.onclick = () => { const m = state.matches.find((x) => x.id === b.dataset.render3d); render3DClips(m, [...selOf(m)]); });
  $$('[data-record]').forEach((b) => b.onclick = async () => {
    const id = b.dataset.record;
    const m = state.matches.find((x) => x.id === id);
    const ticks = [...selOf(m)];
    if (!ticks.length) return toast('Choisis au moins un kill.', 'err');
    const combine = true;
    b.disabled = true; b.textContent = 'Tournage en cours…';
    const r = await act(() => api.call('cs2:record', id, { ticks, combine }), (x) => (x.movie ? 'La vidéo du match est prête dans Frag movies.' : 'Tournage terminé : tes clips sont dans la bibliothèque.'));
    killSel.delete(id); state.choosing = null; state.playIdx = { ...state.playIdx, [id]: 0 };
    await loadMatches(); await loadClips();
    if (r && r.movie) { state.movies = await api.call('movie:list'); api.call('lib:reveal', r.movie); }
    rerender();
  });
}

// Icônes du fil des kills, tirées des fichiers de CS2 (null tant qu'elles ne sont pas chargées).
let ICONS = null;
api.call('cs2:icons').then((r) => { ICONS = r; if (state.view === 'matches') viewMatches(); }).catch(() => {});
const ico = (name, label) => (ICONS?.notice?.[name] ? `<img class="ki" src="${fileUrl(ICONS.notice[name])}" alt="${esc(label)}" title="${esc(label)}">` : '');
function weaponIco(raw, pretty) {
  const r = String(raw || '').replace(/^weapon_/, '');
  const f = ICONS?.weapons?.[r] || (r.startsWith('knife') || r === 'bayonet' ? ICONS?.weapons?.knife : null);
  return f ? `<img class="kw" src="${fileUrl(f)}" alt="${esc(pretty || r)}" title="${esc(pretty || r)}">` : `<span class="w">${esc(pretty || r)}</span>`;
}
// Ordre du jeu : arme, no-scope, fumée, mur, tête ; aveuglé et en l'air avant l'arme.
function killIcons(k) {
  return `${k.blind ? ico('blind_kill', 'Tireur aveuglé') : ''}${k.air || k.inair ? ico('inairkill', 'En l\'air') : ''}${weaponIco(k.wr || k.weaponRaw, k.w || k.weapon)}${k.ns || k.noscope ? ico('noscope', 'No-scope') : ''}${k.smoke ? ico('smoke_kill', 'À travers la fumée') : ''}${k.wall || k.wallbang ? ico('penetrate', 'À travers un mur') : ''}${k.hs || k.headshot ? ico('icon_headshot', 'Tir à la tête') : ''}`;
}

// ---------- Clips filmés dans la carte 3D de Fragbox (sans lancer CS2) ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const blobToB64 = (blob) => new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(String(f.result).split(',')[1] || ''); f.onerror = rej; f.readAsDataURL(blob); });

// Fil des kills façon CS2, dessiné dans la vidéo des clips 3D (en haut à droite).
const iconImgs = new Map();
function iconImg(path) {
  if (!path) return null;
  if (!iconImgs.has(path)) { const im = new Image(); im.src = fileUrl(path); iconImgs.set(path, im); }
  const im = iconImgs.get(path); return im.complete && im.naturalWidth ? im : null;
}
function drawKillFeed(g, d, t, ri) {
  const r = d.rounds[ri]; if (!r) return;
  const recent = (d.kills || []).filter((k) => k.t >= r.start && k.t <= t && t - k.t < d.tickrate * 6).slice(-5);
  const nm = (i) => (i >= 0 ? d.players[i]?.name || '?' : 'Monde');
  const col = (i) => TEAM_COLOR[(sampleAt(d, Math.max(d.first, t - 64))[i] || {}).team] || '#ddd';
  g.save(); g.font = '600 26px "Barlow", system-ui, sans-serif'; g.textBaseline = 'middle';
  let y = 40;
  for (const k of recent) {
    const parts = [];
    parts.push({ text: nm(k.a), color: col(k.a) });
    const wr = String(k.wr || k.weaponRaw || '').replace(/^weapon_/, '');
    const wim = iconImg(ICONS?.weapons?.[wr] || (wr.startsWith('knife') ? ICONS?.weapons?.knife : null));
    parts.push(wim ? { img: wim, h: 30 } : { text: k.w || wr, color: '#fff' });
    for (const [flag, key] of [[k.ns || k.noscope, 'noscope'], [k.smoke, 'smoke_kill'], [k.wall || k.wallbang, 'penetrate'], [k.hs || k.headshot, 'icon_headshot']]) {
      if (!flag) continue; const im = iconImg(ICONS?.notice?.[key]); if (im) parts.push({ img: im, h: 28 });
    }
    parts.push({ text: nm(k.v), color: col(k.v) });
    const w = parts.reduce((s, p) => s + (p.img ? (p.img.naturalWidth / p.img.naturalHeight) * p.h : g.measureText(p.text).width) + 12, 16);
    const x = 1920 - 40 - w;
    g.fillStyle = 'rgba(10,11,14,.72)'; g.fillRect(x, y - 22, w, 44);
    if ((k.a === d.me || k.v === d.me) && d.me >= 0) { g.strokeStyle = '#E5484D'; g.lineWidth = 3; g.strokeRect(x + 1.5, y - 20.5, w - 3, 41); }
    let cx = x + 12;
    for (const p of parts) {
      if (p.img) { const pw = (p.img.naturalWidth / p.img.naturalHeight) * p.h; g.drawImage(p.img, cx, y - p.h / 2, pw, p.h); cx += pw + 12; }
      else { g.fillStyle = p.color; g.fillText(p.text, cx, y + 1); cx += g.measureText(p.text).width + 12; }
    }
    y += 52;
  }
  g.restore();
}

async function render3DClips(m, ticks) {
  const T = [...ticks].sort((a, b) => a - b);
  if (!T.length) return toast('Choisis au moins un kill.', 'err');
  if (typeof MediaRecorder === 'undefined') return toast("L'enregistrement vidéo n'est pas disponible sur ce PC.", 'err');
  await openReplay(m.id);
  if (!rp) return;
  rp.mode = '3d'; rp.playing = false; viewReplay();
  const t0 = Date.now();
  let prepClicked = false;
  while (!(w3 && w3.ready)) {
    if (state.view !== 'replay') return;
    // Carte 3D pas encore extraite : on la prépare tout seuls (une seule fois par carte).
    const go = $('#go3d');
    if (go && !go.disabled && prepClicked) return toast("La carte 3D n'a pas pu être préparée. Réessaie.", 'err');
    if (go && !go.disabled) { prepClicked = true; toast(`Préparation de la carte 3D de ${m.map}, une seule fois (quelques minutes)…`); go.click(); }
    if ($('.radar-box .empty') && Date.now() - t0 > 2500) return toast("La carte 3D de ce match n'est pas disponible.", 'err');
    if (Date.now() - t0 > 900000) return toast("La carte 3D n'a pas pu se charger.", 'err');
    await sleep(300);
  }
  const d = rp.data, tr = d.tickrate;
  // Les kills à moins de 7 secondes d'écart vont dans le même clip.
  const segs = [];
  for (const t of T) { const last = segs[segs.length - 1]; if (last && t - last.b < 7 * tr) { last.b = t; last.ticks.push(t); } else segs.push({ a: t, b: t, ticks: [t] }); }
  // Voile qui empêche de quitter la page pendant le tournage (sinon le clip est coupé).
  const veil = document.createElement('div'); veil.className = 'render-veil';
  const banner = document.createElement('div'); banner.className = 'render-banner'; banner.setAttribute('role', 'status');
  const stopBtn = Object.assign(document.createElement('button'), { className: 'btn small', textContent: 'Arrêter' });
  let cancelled = false; stopBtn.onclick = () => { cancelled = true; stopBtn.disabled = true; };
  const msg = document.createElement('span'); banner.append(msg, stopBtn);
  document.body.append(veil, banner);
  state.rendering3d = true;
  const r = w3.renderer; const oldSize = r.getSize(new THREE.Vector2()); const oldPR = r.getPixelRatio();
  r.setPixelRatio(1); r.setSize(1920, 1080, false); w3.camera.aspect = 16 / 9; w3.camera.updateProjectionMatrix();
  w3.chosen = w3.follow = d.me; const sel = $('#camSel'); if (sel) sel.value = String(d.me);
  let made = 0;
  try {
    for (const [i, sg] of segs.entries()) {
      const ri = d.rounds.findIndex((x) => sg.a >= x.start && sg.a <= x.end); if (ri < 0) continue;
      if (cancelled) break;
      msg.textContent = `Tournage : clip ${i + 1} sur ${segs.length} (${sg.ticks.length} kill${sg.ticks.length > 1 ? 's' : ''})… Garde Fragbox au premier plan.`;
      rp.round = ri; rp.speed = 1; rp.tick = Math.max(d.rounds[ri].start, sg.a - 5 * tr); rp.playing = false;
      drawReplay(); await sleep(600); // la caméra se place
      const end = Math.min(d.rounds[ri].end, sg.b + 2.5 * tr);
      // On filme une copie de l'image 3D avec le fil des kills dessiné par-dessus, comme dans le jeu.
      const comp = Object.assign(document.createElement('canvas'), { width: 1920, height: 1080 });
      const g = comp.getContext('2d');
      let drawing = true;
      const paint = () => { if (!drawing) return; g.drawImage(r.domElement, 0, 0, 1920, 1080); drawKillFeed(g, d, rp.tick, ri); requestAnimationFrame(paint); };
      requestAnimationFrame(paint);
      const stream = comp.captureStream(60);
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm';
      const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 16e6 });
      const chunks = []; rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      const stopped = new Promise((res) => { rec.onstop = res; });
      rec.start(1000);
      // Le temps du clip est piloté ici, à vitesse réelle, et l'image est redessinée à chaque pas :
      // le clip couvre tout le passage (du premier au dernier kill), même si l'affichage ralentit.
      let last = performance.now();
      while (rp.tick < end && !cancelled && w3) {
        await new Promise((res) => requestAnimationFrame(res));
        const now = performance.now(); rp.tick = Math.min(end, rp.tick + ((now - last) / 1000) * tr); last = now;
        drawReplay();
      }
      rec.stop(); await stopped; drawing = false;
      if (cancelled || !w3) break;
      msg.textContent = `Enregistrement du clip ${i + 1}…`;
      const n = sg.ticks.length;
      await api.call('clip:import3d', await blobToB64(new Blob(chunks, { type: 'video/webm' })), {
        title: `${n === 1 ? 'Kill' : n === 5 ? 'Ace' : `${n}K`} en 3D, ${m.map}`, tag: n === 1 ? 'Kill' : n === 5 ? 'Ace' : `${n}K`, map: m.map, round: ri + 1, kills: n, matchId: m.id, ticks: sg.ticks
      });
      made++;
    }
  } catch (e) { toast(e.message || String(e), 'err'); }
  finally {
    state.rendering3d = false;
    banner.remove(); veil.remove();
    if (w3) { r.setPixelRatio(oldPR); r.setSize(oldSize.x, oldSize.y, false); w3.camera.aspect = oldSize.x / Math.max(1, oldSize.y); w3.camera.updateProjectionMatrix(); }
  }
  if (made) { toast(`${made} clip${made > 1 ? 's' : ''} 3D ajouté${made > 1 ? 's' : ''} à ta bibliothèque.`); await loadClips(); }
}

// ---------- Replay 2D d'un match (sans lancer le jeu) ----------

const TEAM_COLOR = { 3: '#5FA8E8', 2: '#EDB34A' };
let rp = null; // état du lecteur

async function openReplay(id) {
  const m = state.matches.find((x) => x.id === id);
  rp = null;
  go('replay', { replayId: id });
  main.innerHTML = `<div class="page"><div class="page-head"><button class="btn small" data-go="matches">Retour aux matchs</button></div>
    <div class="empty"><h2>Préparation du replay de ${esc(m?.map || 'ce match')}…</h2><p>Fragbox lit la démo une seule fois, environ 15 secondes. Les fois suivantes, le replay s'ouvre tout de suite.</p></div></div>`;
  bindCommon();
  const data = await act(() => api.call('cs2:replay', id));
  if (!data || state.view !== 'replay' || state.replayId !== id) return;
  rp = { data, round: 0, tick: data.rounds[0].live - 64 * 2, playing: true, speed: 2, last: 0, img: null, raf: 0, mode: '2d' };
  if (data.radar) { rp.img = new Image(); rp.img.src = fileUrl(data.radar.image); rp.img.onload = () => drawReplay(); }
  else rp.bounds = replayBounds(data);
  viewReplay();
}

function replayBounds(d) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let k = 0; k < d.frames.length; k += 8) for (const p of d.frames[k]) if (p) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
  const size = Math.max(x1 - x0, y1 - y0) * 1.1 || 1000;
  return { posX: (x0 + x1) / 2 - size / 2, posY: (y0 + y1) / 2 + size / 2, scale: size / 1024 };
}

function viewReplay() {
  if (!rp || rp.data.matchId !== state.replayId) return;
  const d = rp.data;
  const m = state.matches.find((x) => x.id === d.matchId) || {};
  main.innerHTML = `<div class="page replay-page">
    <div class="toolbar"><button class="btn small" data-go="matches">Retour aux matchs</button>
      <h1 class="replay-title">${esc(d.map)}<span class="sub">${esc(fmtWhen(m.playedAt))}${m.roundsWon !== undefined ? `, ${m.roundsWon} – ${m.roundsLost}` : ''}</span></h1>
      <div class="seg spacer" role="group" aria-label="Vue"><button class="chip" data-mode="2d" aria-pressed="${rp.mode !== '3d'}">2D</button><button class="chip" data-mode="3d" aria-pressed="${rp.mode === '3d'}">3D</button></div>
      ${m.demoPath ? `<button class="btn small" data-watch="${esc(d.matchId)}" data-cs2="1">Regarder dans CS2</button>` : ''}</div>
    <div class="rounds" role="tablist" aria-label="Manches">${d.rounds.map((r, i) => `<button role="tab" class="rchip w${r.winner}" data-round="${i}" aria-selected="${i === rp.round}">${r.n}</button>`).join('')}</div>
    <div class="replay">
      <div class="radar-box"><canvas id="radar" width="1024" height="1024" aria-label="Vue du dessus de la manche"></canvas><div class="feed-overlay" id="rFeed"></div></div>
      <aside class="replay-side"><div id="rTeams"></div></aside>
    </div>
    <div class="rcontrols">
      <button class="icon-btn" id="rPlay" aria-label="Lecture ou pause"></button>
      <input type="range" id="rSeek" min="0" max="1000" value="0" aria-label="Position dans la manche">
      <span id="rTime" class="sub">0:00</span>
      <select id="rSpeed" aria-label="Vitesse">${[1, 2, 4, 8].map((s) => `<option value="${s}" ${s === rp.speed ? 'selected' : ''}>x${s}</option>`).join('')}</select>
    </div>
  </div>`;
  bindCommon();
  $$('[data-watch]').forEach((b) => b.onclick = async () => { toast('Ouverture de CS2 via Steam : le match démarre dans une minute environ.', 'ok'); await act(() => api.call('cs2:watch', b.dataset.watch)); });
  $$('[data-round]').forEach((b) => b.onclick = () => setRound(+b.dataset.round));
  $$('[data-mode]').forEach((b) => b.onclick = () => { if (rp.mode === b.dataset.mode) return; rp.mode = b.dataset.mode; close3D(); viewReplay(); });
  if (rp.mode === '3d') open3D(); else close3D();
  $('#rPlay').onclick = () => { rp.playing = !rp.playing; syncPlay(); };
  $('#rSpeed').onchange = (e) => { rp.speed = +e.target.value; };
  $('#rSeek').oninput = (e) => { const r = d.rounds[rp.round]; rp.tick = r.start + (r.end - r.start) * (e.target.value / 1000); drawReplay(); };
  syncPlay();
  cancelAnimationFrame(rp.raf);
  const loop = (now) => {
    if (state.view !== 'replay' || !document.getElementById('rSeek')) { close3D(); return; }
    const dt = rp.last ? Math.min(0.1, (now - rp.last) / 1000) : 0;
    rp.last = now;
    if (rp.playing) {
      rp.tick += dt * d.tickrate * rp.speed;
      const r = d.rounds[rp.round];
      if (rp.tick >= r.end) { if (rp.round < d.rounds.length - 1) setRound(rp.round + 1, true); else { rp.tick = r.end; rp.playing = false; syncPlay(); } }
    }
    drawReplay();
    rp.raf = requestAnimationFrame(loop);
  };
  rp.last = 0;
  rp.raf = requestAnimationFrame(loop);
}

// Effets des grenades : trajectoire en vol, puis fumée, feu, flash ou explosion.
const NADE_COLOR = { smoke: '#D9DDE4', fire: '#FF7A2E', flash: '#FFFFFF', he: '#E5484D', decoy: '#9AA0AA' };
const rand = (seed) => { const x = Math.sin(seed * 12.9898) * 43758.5453; return x - Math.floor(x); };
const easeOut = (k) => 1 - Math.pow(1 - Math.min(1, Math.max(0, k)), 3);

function drawNades(g, d, r, t, px, py, units) {
  const tr = d.tickrate;
  // En vol
  for (const th of d.throws || []) {
    if (th.t1 < r.start || th.t0 > t || t > th.t1 + 2) continue;
    const s = Math.min(th.pts.length - 1, (t - th.t0) / th.step);
    const a = Math.floor(s), f = s - a, P = th.pts[a], Q = th.pts[Math.min(th.pts.length - 1, a + 1)];
    const x = px(P[0] + (Q[0] - P[0]) * f), y = py(P[1] + (Q[1] - P[1]) * f);
    const from = Math.max(0, a - Math.round(tr * 0.7 / th.step));
    g.lineWidth = 2.5; g.lineCap = 'round';
    for (let k = from; k < a; k++) {
      g.strokeStyle = NADE_COLOR[th.type]; g.globalAlpha = 0.15 + 0.6 * ((k - from) / Math.max(1, a - from));
      g.beginPath(); g.moveTo(px(th.pts[k][0]), py(th.pts[k][1])); g.lineTo(px(th.pts[k + 1][0]), py(th.pts[k + 1][1])); g.stroke();
    }
    g.globalAlpha = 1;
    g.fillStyle = NADE_COLOR[th.type]; g.strokeStyle = 'rgba(10,11,14,.8)'; g.lineWidth = 2;
    g.beginPath(); g.arc(x, y, 5, 0, 7); g.fill(); g.stroke();
  }
  // Effets au sol
  for (const [ni, n] of d.nades.entries()) {
    if (n.t < r.start || n.t > t) continue;
    const age = (t - n.t) / tr;
    const x = px(n.x), y = py(n.y);
    if (n.type === 'smoke') {
      const end = n.end ? (n.end - n.t) / tr : 20;
      if (age > end + 1.5) continue;
      const grow = easeOut(age / 1.3), fade = age > end ? 1 - (age - end) / 1.5 : 1;
      const R = units(175) * grow;
      for (let k = 0; k < 9; k++) {
        const ang = rand(ni * 31 + k) * 6.28 + age * 0.05, dist = k ? R * (0.35 + 0.3 * rand(ni * 7 + k)) : 0;
        const cx = x + Math.cos(ang) * dist, cy = y + Math.sin(ang) * dist, rr = R * (k ? 0.55 : 0.75);
        const gr = g.createRadialGradient(cx, cy, 0, cx, cy, rr);
        gr.addColorStop(0, `rgba(226,230,236,${0.75 * fade})`); gr.addColorStop(1, 'rgba(200,205,214,0)');
        g.fillStyle = gr; g.beginPath(); g.arc(cx, cy, rr, 0, 7); g.fill();
      }
      g.strokeStyle = `rgba(235,238,243,${0.5 * fade})`; g.lineWidth = 2; g.beginPath(); g.arc(x, y, R, 0, 7); g.stroke();
    } else if (n.type === 'fire') {
      const end = n.end ? (n.end - n.t) / tr : 7;
      if (age > end + 0.8) continue;
      const grow = easeOut(age / 1.6), fade = age > end ? 1 - (age - end) / 0.8 : 1;
      const R = units(150) * grow;
      const base = g.createRadialGradient(x, y, 0, x, y, R);
      base.addColorStop(0, `rgba(255,170,60,${0.55 * fade})`); base.addColorStop(0.7, `rgba(235,80,30,${0.4 * fade})`); base.addColorStop(1, 'rgba(200,40,20,0)');
      g.fillStyle = base; g.beginPath(); g.arc(x, y, R, 0, 7); g.fill();
      for (let k = 0; k < 16; k++) {
        const ang = rand(ni * 13 + k) * 6.28, dist = R * Math.sqrt(rand(ni * 17 + k)) * 0.9;
        const flick = 0.6 + 0.4 * Math.sin(age * 14 + k * 1.7);
        const fx = x + Math.cos(ang) * dist, fy = y + Math.sin(ang) * dist, fr = units(30) * flick * grow;
        const gr = g.createRadialGradient(fx, fy, 0, fx, fy, fr);
        gr.addColorStop(0, `rgba(255,235,140,${0.9 * fade})`); gr.addColorStop(0.5, `rgba(255,120,30,${0.7 * fade})`); gr.addColorStop(1, 'rgba(230,50,20,0)');
        g.fillStyle = gr; g.beginPath(); g.arc(fx, fy, fr, 0, 7); g.fill();
      }
    } else if (n.type === 'flash') {
      if (age > 0.7) continue;
      const k = age / 0.7, R = units(60 + 340 * easeOut(k));
      const gr = g.createRadialGradient(x, y, 0, x, y, R);
      gr.addColorStop(0, `rgba(255,255,255,${1 - k})`); gr.addColorStop(0.4, `rgba(255,255,240,${0.6 * (1 - k)})`); gr.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = gr; g.beginPath(); g.arc(x, y, R, 0, 7); g.fill();
      g.strokeStyle = `rgba(255,255,255,${0.8 * (1 - k)})`; g.lineWidth = 3; g.beginPath(); g.arc(x, y, R * 0.8, 0, 7); g.stroke();
    } else if (n.type === 'he') {
      if (age > 0.9) continue;
      const k = age / 0.9;
      const core = g.createRadialGradient(x, y, 0, x, y, units(140));
      core.addColorStop(0, `rgba(255,220,120,${0.95 * (1 - k)})`); core.addColorStop(0.5, `rgba(240,90,40,${0.7 * (1 - k)})`); core.addColorStop(1, 'rgba(120,30,20,0)');
      g.fillStyle = core; g.beginPath(); g.arc(x, y, units(140), 0, 7); g.fill();
      g.strokeStyle = `rgba(255,140,80,${1 - k})`; g.lineWidth = 4; g.beginPath(); g.arc(x, y, units(60 + 320 * easeOut(k)), 0, 7); g.stroke();
    }
  }
}

function syncPlay() {
  const b = $('#rPlay'); if (!b) return;
  b.innerHTML = rp.playing ? '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14"/></svg>' : '<svg viewBox="0 0 24 24" class="fill"><path d="M8 5v14l11-7z"/></svg>';
}

function setRound(i, keepPlaying) {
  rp.round = i;
  rp.tick = rp.data.rounds[i].live - 64 * 2;
  if (!keepPlaying) rp.playing = true;
  $$('[data-round]').forEach((b) => b.setAttribute('aria-selected', String(+b.dataset.round === i)));
  $(`[data-round="${i}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  syncPlay();
}

function sampleAt(d, tick) {
  const s = Math.max(0, Math.min(d.frames.length - 1, (tick - d.first) / d.step));
  const a = Math.floor(s), b = Math.min(d.frames.length - 1, a + 1), f = s - a;
  const A = d.frames[a], B = d.frames[b];
  return d.players.map((_, i) => {
    const p = A[i], q = B[i] || p;
    if (!p) return null;
    let dy = q[2] - p[2]; if (dy > 180) dy -= 360; if (dy < -180) dy += 360;
    return { x: p[0] + (q[0] - p[0]) * f, y: p[1] + (q[1] - p[1]) * f, z: (p[5] || 0) + ((q[5] || 0) - (p[5] || 0)) * f, yaw: p[2] + dy * f, hp: p[3], team: p[4] };
  });
}

function drawReplay() {
  if (!rp) return;
  if (rp.mode === '3d') draw3D(rp.tick);
  // En 3D, le radar est dessiné hors écran : le fil des kills et les équipes restent à jour.
  const c = document.getElementById('radar') || (rp.off ||= Object.assign(document.createElement('canvas'), { width: 1024, height: 1024 }));
  const d = rp.data, g = c.getContext('2d');
  const cal = d.radar || rp.bounds;
  const px = (x) => (x - cal.posX) / cal.scale, py = (y) => (cal.posY - y) / cal.scale;
  const units = (u) => u / cal.scale;
  g.clearRect(0, 0, 1024, 1024);
  if (rp.img?.complete && rp.img.naturalWidth) g.drawImage(rp.img, 0, 0, 1024, 1024);
  const r = d.rounds[rp.round];
  const t = rp.tick;
  drawNades(g, d, r, t, px, py, units);
  // Bombe posée
  const plant = d.bomb.find((b) => b.type === 'planted' && b.t >= r.start && b.t <= Math.min(t, r.end));
  if (plant) {
    const done = d.bomb.find((b) => b.type !== 'planted' && b.t >= plant.t && b.t <= t);
    g.fillStyle = done?.type === 'defused' ? '#5FA8E8' : '#E5484D';
    g.fillRect(px(plant.x) - 9, py(plant.y) - 9, 18, 18);
    g.fillStyle = '#fff'; g.font = '700 14px Manrope, sans-serif'; g.textAlign = 'center'; g.fillText('C4', px(plant.x), py(plant.y) + 5);
  }
  // Morts de la manche
  const deaths = d.kills.filter((k) => k.t >= r.start && k.t <= t);
  const now = sampleAt(d, t);
  const deadPos = new Map();
  for (const k of deaths) { const s = sampleAt(d, k.t - 2)[k.v]; if (s) deadPos.set(k.v, s); }
  for (const [i, s] of deadPos) {
    g.strokeStyle = TEAM_COLOR[s.team] || '#999'; g.globalAlpha = 0.7; g.lineWidth = 4;
    const x = px(s.x), y = py(s.y);
    g.beginPath(); g.moveTo(x - 9, y - 9); g.lineTo(x + 9, y + 9); g.moveTo(x + 9, y - 9); g.lineTo(x - 9, y + 9); g.stroke();
    g.globalAlpha = 1;
  }
  // Joueurs vivants
  g.textAlign = 'center';
  now.forEach((s, i) => {
    if (!s || s.hp <= 0 || deadPos.has(i)) return;
    const x = px(s.x), y = py(s.y), col = TEAM_COLOR[s.team] || '#bbb';
    const a = -s.yaw * Math.PI / 180;
    g.strokeStyle = col; g.lineWidth = 4;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * 30, y + Math.sin(a) * 30); g.stroke();
    const bl = (d.blinds || []).find((b) => b.v === i && t >= b.t && t <= b.t + b.d * d.tickrate);
    if (bl) {
      const k = 1 - (t - bl.t) / (bl.d * d.tickrate);
      const gr = g.createRadialGradient(x, y, 4, x, y, 34);
      gr.addColorStop(0, `rgba(255,255,255,${0.95 * k})`); gr.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = gr; g.beginPath(); g.arc(x, y, 34, 0, 7); g.fill();
    }
    g.beginPath(); g.fillStyle = col; g.arc(x, y, 13, 0, 7); g.fill();
    if (i === d.me) { g.strokeStyle = '#fff'; g.lineWidth = 4; g.beginPath(); g.arc(x, y, 18, 0, 7); g.stroke(); }
    g.font = '600 17px Manrope, sans-serif'; g.lineWidth = 4; g.strokeStyle = 'rgba(10,11,14,.85)';
    const name = d.players[i].name.slice(0, 14);
    g.strokeText(name, x, y - 22); g.fillStyle = '#fff'; g.fillText(name, x, y - 22);
  });
  // Barre de temps, kill feed et équipes
  const seek = $('#rSeek'); if (seek && document.activeElement !== seek) seek.value = Math.round(((t - r.start) / (r.end - r.start)) * 1000);
  const secs = Math.max(0, (t - r.live) / d.tickrate);
  const time = $('#rTime'); if (time) time.textContent = `Manche ${r.n}, ${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, '0')}`;
  const feed = $('#rFeed');
  if (feed) {
    const recent = deaths.filter((k) => t - k.t < d.tickrate * 6).slice(-5);
    const key = recent.map((k) => k.t).join();
    if (feed.dataset.key !== key) {
      feed.dataset.key = key;
      const nm = (i) => (i >= 0 ? d.players[i].name : 'Monde');
      const col = (i) => TEAM_COLOR[sampleAt(d, Math.max(d.first, t - 64))[i]?.team] || '#ddd';
      feed.innerHTML = recent.map((k) => `<div class="feed-row kfeed${(k.a === d.me || k.v === d.me) && d.me >= 0 ? ' mine' : ''}"><span style="color:${col(k.a)}">${esc(nm(k.a))}</span>${k.as >= 0 ? `<span class="plus">+</span>${k.fa && ICONS?.weapons?.flashbang_assist ? `<img class="kw small" src="${fileUrl(ICONS.weapons.flashbang_assist)}" alt="Flash">` : ''}<span style="color:${col(k.as)}">${esc(nm(k.as))}</span>` : ''}<span class="icons">${killIcons(k)}</span><span style="color:${col(k.v)}">${esc(nm(k.v))}</span></div>`).join('');
    }
  }
  const teams = $('#rTeams');
  if (teams) {
    const html = [3, 2].map((tn) => {
      const list = now.map((s, i) => ({ s, i })).filter((o) => o.s && o.s.team === tn);
      const alive = list.filter((o) => o.s.hp > 0 && !deadPos.has(o.i)).length;
      return `<div class="rteam"><h3 style="color:${TEAM_COLOR[tn]}">${tn === 3 ? 'Anti-terroristes' : 'Terroristes'}<span>${alive} en vie</span></h3>
        ${list.map(({ s, i }) => { const hp = deadPos.has(i) ? 0 : s.hp; return `<div class="rplayer${hp ? '' : ' dead'}${i === d.me ? ' me' : ''}"><span class="nm">${esc(d.players[i].name)}</span><span class="hp"><i style="width:${hp}%;background:${TEAM_COLOR[tn]}"></i></span><b>${hp}</b></div>`; }).join('')}</div>`;
    }).join('');
    if (teams.dataset.html !== html) { teams.dataset.html = html; teams.innerHTML = html; }
  }
}

// ---------- Vue 3D du replay (vraie carte extraite de CS2) ----------

const S3 = 0.0254; // unités Source → mètres, axes comme l'export glTF : (y, z, x)
const v3 = (x, y, z) => new THREE.Vector3(y * S3, z * S3, x * S3);
let w3 = null; // monde 3D

function labelSprite(text, color) {
  const c = document.createElement('canvas'); c.width = 256; c.height = 64;
  const g = c.getContext('2d');
  g.font = '600 30px Manrope, sans-serif'; g.textAlign = 'center'; g.lineWidth = 6;
  g.strokeStyle = 'rgba(10,11,14,.9)'; g.strokeText(text.slice(0, 16), 128, 42); g.fillStyle = color; g.fillText(text.slice(0, 16), 128, 42);
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false, transparent: true }));
  sp.scale.set(1.6, 0.4, 1); sp.renderOrder = 10;
  return sp;
}

async function open3D() {
  const box = $('.radar-box'); if (!box || !rp) return;
  const st = await api.call('map3d:status', rp.data.mapCode || rp.data.map);
  if (!st.ready) return prepare3D(box);
  box.classList.add('three');
  box.innerHTML = `<div id="view3d"></div><div class="feed-overlay" id="rFeed"></div>
    <div class="cam3d"><label class="sr" for="camSel">Caméra</label><select id="camSel"><option value="-1">Caméra libre</option>${rp.data.players.map((p, i) => `<option value="${i}" ${i === rp.data.me ? 'selected' : ''}>Suivre ${esc(p.name)}</option>`).join('')}</select>
      <label class="sr" for="camMode">Vue</label><select id="camMode"><option value="fp">Vue du joueur</option><option value="tp">Vue à l'épaule</option></select></div>
    <div class="loading3d" id="load3d">Chargement de la carte 3D…</div>`;
  const el = $('#view3d');
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true }); // gardé pour filmer les clips 3D
  renderer.setPixelRatio(Math.min(2, devicePixelRatio));
  renderer.setSize(el.clientWidth, el.clientHeight);
  renderer.outputEncoding = THREE.sRGBEncoding;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  el.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#9FB4C8');
  scene.fog = new THREE.Fog('#9FB4C8', 120, 400);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x6a6258, 1.0));
  const sun = new THREE.DirectionalLight(0xfff1dc, 1.1); sun.position.set(40, 80, 20); scene.add(sun);
  const camera = new THREE.PerspectiveCamera(70, el.clientWidth / el.clientHeight, 0.1, 2000);
  const controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  w3 = { renderer, scene, camera, controls, el, players: [], fx: new THREE.Group(), follow: rp.data.me, chosen: rp.data.me, mode: 'fp', solids: [], ray: new THREE.Raycaster(), frame: 0, camDist: 3.2, ready: false };
  scene.add(w3.fx);
  $('#camSel').onchange = (e) => {
    w3.follow = w3.chosen = +e.target.value;
    if (w3.follow < 0) { const t = w3.controls.target; w3.camera.position.set(t.x, t.y + 45, t.z + 35); }
  };
  $('#camMode').onchange = (e) => { w3.mode = e.target.value; w3.camDist = 3.2; };
  new ResizeObserver(() => { if (!w3) return; renderer.setSize(el.clientWidth, el.clientHeight); camera.aspect = el.clientWidth / el.clientHeight; camera.updateProjectionMatrix(); }).observe(el);

  // Joueurs
  for (const p of rp.data.players) {
    const grp = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.6 });
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 1.45, 16), mat); body.position.y = 0.72;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.22, 16, 12), mat); head.position.y = 1.62;
    const nose = new THREE.Mesh(new THREE.ConeGeometry(0.12, 0.5, 10), mat); nose.rotation.x = Math.PI / 2; nose.position.set(0, 1.4, 0.45);
    const label = labelSprite(p.name, '#ffffff'); label.position.y = 2.3;
    grp.add(body, head, nose, label);
    const dead = new THREE.Mesh(new THREE.TorusGeometry(0.35, 0.08, 6, 4), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    dead.rotation.x = Math.PI / 2; dead.visible = false;
    scene.add(grp, dead);
    w3.players.push({ grp, mat, dead, label, capsule: [body, head, nose], agents: {} });
  }
  loadAgents();

  const loader = new THREE.GLTFLoader();
  const code = String(rp.data.mapCode || '').startsWith('de_') ? rp.data.mapCode : st.file.split(/[\\/]/).pop().replace('.glb', '');
  loader.load(st.url || window.fragbox.proto(`maps3d/${encodeURIComponent(code)}/${encodeURIComponent(code)}.glb`), (gltf) => {
    if (!w3) return;
    // La carte apporte son propre soleil (intensité ~2000 en unités Source) qui brûle tout en blanc : on le retire.
    const lights = [];
    gltf.scene.traverse((o) => {
      if (o.isLight) { lights.push(o); return; }
      if (!o.isMesh || !o.material) return;
      for (const m of [].concat(o.material)) {
        m.side = THREE.DoubleSide;
        m.vertexColors = false; // COLOR_0 sert de masque de mélange dans CS2, pas de couleur
        if (m.emissiveMap == null && m.emissive) m.emissive.setRGB(0, 0, 0);
        m.needsUpdate = true;
      }
      const n = (o.material.name || '').toLowerCase();
      const shader = String(o.material.userData?.vmat?.ShaderName || '').toLowerCase();
      if (/^tools|toolsclip|playerclip|nodraw|trigger|invisible|skybox|^sky_|_sky$/.test(n) || /effects|sprite|tools|sky/.test(shader)) { o.visible = false; return; }
      // Les vitres et l'eau sont translucides dans le jeu : sans ça elles bouchent la vue (souvent en rouge ou en bleu).
      if (/glass|water/.test(shader) || /glass/.test(n)) { for (const m of [].concat(o.material)) { m.transparent = true; m.opacity = 0.18; m.depthWrite = false; } return; }
      if (!/foliage|leaves|grass|decal|overlay/.test(n)) w3.solids.push(o);
    });
    lights.forEach((l) => l.parent && l.parent.remove(l));
    scene.add(gltf.scene);
    $('#load3d')?.remove();
    w3.ready = true;
    const p0 = sampleAt(rp.data, rp.tick).find(Boolean);
    if (p0) { const v = v3(p0.x, p0.y, p0.z); camera.position.set(v.x + 15, v.y + 25, v.z + 15); controls.target.copy(v); }
  }, (e) => { const l = $('#load3d'); if (l && e.total) l.textContent = `Chargement de la carte 3D… ${Math.round((e.loaded / e.total) * 100)} %`; },
  (err) => { const l = $('#load3d'); if (l) l.textContent = `La carte 3D n'a pas pu être chargée : ${err.message || err}`; });
}

// Vrais modèles CT (SAS) et T (Phoenix) extraits de CS2 ; à défaut, les silhouettes simples restent.
async function loadAgents() {
  try {
    let st = await api.call('map3d:agentsStatus');
    if (!st.ready && st.toolReady) st = await api.call('map3d:agents').catch(() => st);
    if (!st.ready || !w3) return;
    const loader = new THREE.GLTFLoader();
    const load = (k) => new Promise((ok, ko) => loader.load(window.fragbox.proto(`maps3d/agents/${k}/${k}.glb`), ok, undefined, ko));
    const [ct, t] = await Promise.all([load('ct'), load('t')]);
    if (!w3) return;
    const prep = (g) => {
      const root = g.scene;
      root.traverse((o) => { if (o.isLight) o.visible = false; if (o.isMesh) { for (const m of [].concat(o.material)) { m.vertexColors = false; m.side = THREE.DoubleSide; } o.frustumCulled = false; } });
      relaxArms(root);
      // Taille d'un joueur (~1,83 m), pieds au sol.
      const box = new THREE.Box3().setFromObject(root);
      const h = box.max.y - box.min.y;
      if (h > 0) root.scale.setScalar(1.83 / h);
      const box2 = new THREE.Box3().setFromObject(root);
      root.position.y -= box2.min.y;
      const wrap = new THREE.Group(); wrap.add(root); return wrap;
    };
    const base = { 3: prep(ct), 2: prep(t) };
    const clone = THREE.SkeletonUtils ? (o) => THREE.SkeletonUtils.clone(o) : (o) => o.clone(true);
    for (const P of w3.players) {
      for (const team of [2, 3]) { const m = clone(base[team]); m.visible = false; P.grp.add(m); P.agents[team] = m; }
      P.capsule.forEach((c) => (c.visible = false));
      P.real = true;
    }
  } catch (e) { console.warn('Modèles CT/T indisponibles', e); }
}

// Le modèle sort en pose « T » : on baisse les bras le long du corps.
function relaxArms(root) {
  root.updateMatrixWorld(true);
  const bones = []; root.traverse((o) => { if (o.isBone) bones.push(o); });
  const upper = bones.filter((b) => /arm_upper|upperarm|upper_arm/i.test(b.name) && !/twist|helper|fix/i.test(b.name));
  for (const b of upper) {
    const child = b.children.find((c) => c.isBone && !/twist|helper|fix/i.test(c.name)) || b.children.find((c) => c.isBone);
    if (!child) continue;
    const p0 = new THREE.Vector3().setFromMatrixPosition(b.matrixWorld);
    const p1 = new THREE.Vector3().setFromMatrixPosition(child.matrixWorld);
    const cur = p1.sub(p0).normalize();
    if (cur.y < -0.6) continue; // déjà le long du corps
    const want = new THREE.Vector3(cur.x * 0.25, -1, cur.z * 0.25 + 0.15).normalize();
    const qWorld = new THREE.Quaternion().setFromUnitVectors(cur, want);
    const bWorld = new THREE.Quaternion(); b.getWorldQuaternion(bWorld);
    const pWorld = new THREE.Quaternion(); if (b.parent) b.parent.getWorldQuaternion(pWorld);
    b.quaternion.copy(pWorld.invert().multiply(qWorld).multiply(bWorld));
    root.updateMatrixWorld(true);
  }
}

function close3D() {
  if (!w3) return;
  // Libère vraiment la mémoire de la carte (géométries et textures), pas seulement le rendu.
  try {
    w3.scene.traverse((o) => {
      o.geometry?.dispose?.();
      for (const m of [].concat(o.material || [])) { for (const k of Object.keys(m)) if (m[k]?.isTexture) m[k].dispose(); m.dispose?.(); }
    });
  } catch { /* rien */ }
  try { w3.renderer.dispose(); w3.renderer.forceContextLoss(); } catch { /* déjà libéré */ }
  w3 = null;
}

function prepare3D(box) {
  box.classList.add('three');
  box.innerHTML = `<div class="prep3d"><h3>Carte 3D de ${esc(rp.data.map)}</h3>
    <p>Fragbox extrait la vraie carte de tes fichiers CS2, une seule fois. Il utilise l'outil libre Source 2 Viewer, téléchargé automatiquement la première fois (environ 70 Mo).</p>
    <label class="check"><input type="checkbox" id="tex3d" checked> Avec les textures (plus joli, quelques centaines de Mo sur ton disque)</label>
    <div class="actions"><button class="btn primary" id="go3d">Préparer la carte 3D</button></div>
    <div class="progress" id="bar3d" hidden><div></div></div><p class="sub" id="txt3d"></p></div>`;
  $('#go3d').onclick = async () => {
    $('#go3d').disabled = true; $('#bar3d').hidden = false;
    const off = api.on('map3d:progress', (p) => {
      const t = $('#txt3d'); if (t) t.textContent = p.text || '';
      const b = $('#bar3d > div'); if (b && p.p !== null && p.p !== undefined) b.style.width = `${Math.round(p.p * 100)}%`;
    });
    const r = await act(() => api.call('map3d:build', rp.data.mapCode || rp.data.map, { textures: $('#tex3d').checked }), 'Carte 3D prête.');
    off();
    if (r && r.ready && rp.mode === '3d') open3D(); else if ($('#go3d')) $('#go3d').disabled = false;
  };
}

const FX_LIFE = { smoke: 20, fire: 7, flash: 0.6, he: 0.8 };
function draw3D(t) {
  if (!w3 || !rp) return;
  const d = rp.data, r = d.rounds[rp.round];
  const now = sampleAt(d, t);
  const deathPos = new Map();
  for (const k of d.kills) if (k.t >= r.start && k.t <= t) { const s = sampleAt(d, k.t - 2)[k.v]; if (s) deathPos.set(k.v, s); }
  now.forEach((s, i) => {
    const P = w3.players[i]; if (!P) return;
    const alive = s && s.hp > 0 && !deathPos.has(i);
    P.grp.visible = !!alive;
    if (s) P.mat.color.set(TEAM_COLOR[s.team] || '#bbbbbb');
    if (alive) { P.grp.position.copy(v3(s.x, s.y, s.z || 0)); P.grp.rotation.y = (s.yaw * Math.PI) / 180; }
    const dp = deathPos.get(i);
    P.dead.visible = !!dp;
    if (dp) { P.dead.position.copy(v3(dp.x, dp.y, (dp.z || 0) + 2)); P.dead.material.color.set(TEAM_COLOR[dp.team] || '#bbbbbb'); }
  });
  // Effets des grenades : on les recrée à chaque image (peu nombreux à la fois).
  w3.fx.clear();
  const tr = d.tickrate;
  for (const th of d.throws || []) {
    if (th.t1 < r.start || th.t0 > t || t > th.t1 + 2) continue;
    const sIdx = Math.min(th.pts.length - 1, Math.floor((t - th.t0) / th.step));
    const pts = th.pts.slice(Math.max(0, sIdx - 12), sIdx + 1).map((p) => v3(p[0], p[1], p[2] || 0));
    if (pts.length > 1) w3.fx.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: NADE_COLOR[th.type], transparent: true, opacity: 0.8 })));
    const ball = new THREE.Mesh(new THREE.SphereGeometry(0.09, 8, 6), new THREE.MeshBasicMaterial({ color: NADE_COLOR[th.type] }));
    ball.position.copy(pts[pts.length - 1] || v3(th.pts[0][0], th.pts[0][1], th.pts[0][2] || 0)); w3.fx.add(ball);
  }
  for (const [ni, n] of d.nades.entries()) {
    if (n.t < r.start || n.t > t) continue;
    const age = (t - n.t) / tr;
    const end = n.end ? (n.end - n.t) / tr : FX_LIFE[n.type];
    if (age > end + 1.5) continue;
    const c = v3(n.x, n.y, n.z || 0);
    const fade = age > end ? Math.max(0, 1 - (age - end) / 1.5) : 1;
    if (n.type === 'smoke') {
      const R = 144 * S3 * easeOut(age / 1.3);
      for (let k = 0; k < 7; k++) {
        const m = new THREE.Mesh(new THREE.SphereGeometry(R * (k ? 0.6 : 0.8), 14, 10), new THREE.MeshLambertMaterial({ color: 0xd8dde4, transparent: true, opacity: 0.82 * fade, depthWrite: false }));
        const a = rand(ni * 31 + k) * 6.28;
        m.position.set(c.x + (k ? Math.cos(a) * R * 0.45 : 0), c.y + R * (0.45 + 0.25 * rand(ni + k)), c.z + (k ? Math.sin(a) * R * 0.45 : 0));
        w3.fx.add(m);
      }
    } else if (n.type === 'fire') {
      const R = 130 * S3 * easeOut(age / 1.6);
      const floor = new THREE.Mesh(new THREE.CircleGeometry(R, 28), new THREE.MeshBasicMaterial({ color: 0xff6a1a, transparent: true, opacity: 0.55 * fade, depthWrite: false }));
      floor.rotation.x = -Math.PI / 2; floor.position.set(c.x, c.y + 0.05, c.z); w3.fx.add(floor);
      for (let k = 0; k < 14; k++) {
        const a = rand(ni * 13 + k) * 6.28, dist = R * Math.sqrt(rand(ni * 17 + k)) * 0.9, flick = 0.6 + 0.4 * Math.sin(age * 14 + k * 1.7);
        const f = new THREE.Mesh(new THREE.ConeGeometry(0.18 * flick, 0.9 * flick, 6), new THREE.MeshBasicMaterial({ color: k % 2 ? 0xffb347 : 0xff5a1f, transparent: true, opacity: 0.85 * fade, blending: THREE.AdditiveBlending, depthWrite: false }));
        f.position.set(c.x + Math.cos(a) * dist, c.y + 0.45 * flick, c.z + Math.sin(a) * dist); w3.fx.add(f);
      }
    } else if (n.type === 'flash' && age < 0.6) {
      const k = age / 0.6;
      const m = new THREE.Mesh(new THREE.SphereGeometry(0.5 + 6 * easeOut(k), 16, 12), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 1 - k, blending: THREE.AdditiveBlending, depthWrite: false }));
      m.position.copy(c); w3.fx.add(m);
    } else if (n.type === 'he' && age < 0.8) {
      const k = age / 0.8;
      const m = new THREE.Mesh(new THREE.SphereGeometry(0.5 + 3.5 * easeOut(k), 16, 12), new THREE.MeshBasicMaterial({ color: 0xff7a2e, transparent: true, opacity: 0.9 * (1 - k), blending: THREE.AdditiveBlending, depthWrite: false }));
      m.position.copy(c); w3.fx.add(m);
    }
  }
  // Caméra qui suit un joueur ; s'il meurt, on passe à un coéquipier vivant (comme le spectateur de CS2).
  const isAlive = (i) => { const s = now[i]; return !!s && s.hp > 0 && !deathPos.has(i); };
  if (w3.chosen >= 0) {
    let next = w3.follow;
    if (isAlive(w3.chosen)) next = w3.chosen; // nouvelle manche : on revient au joueur choisi
    else if (next < 0 || !isAlive(next)) {
      const team = (now[w3.chosen] || deathPos.get(w3.chosen) || {}).team;
      const alive = now.map((s, i) => i).filter(isAlive);
      next = alive.find((i) => now[i].team === team) ?? alive[0] ?? w3.follow;
    }
    if (next !== w3.follow) { w3.follow = next; const sel = $('#camSel'); if (sel) sel.value = String(next); }
  }
  w3.players.forEach((P, i) => {
    const hide = w3.mode === 'fp' && i === w3.follow && w3.chosen >= 0;
    const team = now[i] && now[i].team;
    P.label.visible = !hide;
    if (P.real) { P.agents[2].visible = !hide && team !== 3; P.agents[3].visible = !hide && team === 3; }
    else P.capsule.forEach((c) => (c.visible = !hide));
  });
  const f = w3.follow >= 0 && w3.chosen >= 0 ? now[w3.follow] : null;
  if (f && isAlive(w3.follow)) {
    const head = v3(f.x, f.y, (f.z || 0) + 64);
    const yaw = (f.yaw * Math.PI) / 180;
    const fwd = new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
    if (w3.mode === 'fp') {
      w3.camera.position.lerp(head, 0.35);
      w3.controls.target.lerp(head.clone().add(fwd.clone().multiplyScalar(4)), 0.35);
    } else {
      const back = new THREE.Vector3(-fwd.x * 3.2, 1.2, -fwd.z * 3.2);
      // Pas à travers les murs : on rapproche la caméra si un mur se trouve entre elle et le joueur.
      if (w3.solids.length && (w3.frame++ % 3 === 0)) {
        const dir = back.clone().normalize();
        w3.ray.set(head, dir); w3.ray.far = back.length();
        const hit = w3.ray.intersectObjects(w3.solids, false)[0];
        w3.camDist = hit ? Math.max(0.3, hit.distance - 0.3) : back.length();
      }
      const want = head.clone().add(back.normalize().multiplyScalar(w3.camDist));
      w3.camera.position.lerp(want, 0.25);
      w3.controls.target.lerp(head.clone().add(fwd.multiplyScalar(4)), 0.25);
    }
  }
  w3.controls.update();
  w3.renderer.render(w3.scene, w3.camera);
}

// ---------- Statistiques façon Leetify ----------

const RANK_NAMES = ['', 'Argent I', 'Argent II', 'Argent III', 'Argent IV', 'Argent Élite', 'Argent Élite Master', "Nova d'or I", "Nova d'or II", "Nova d'or III", "Nova d'or Master", 'Gardien I', 'Gardien II', 'Gardien Élite', 'Gardien Distingué', 'Aigle légendaire', 'Aigle légendaire Master', 'Suprême Master First Class', 'Élite globale'];
const premierTier = (r) => (r >= 30000 ? 'gold' : r >= 25000 ? 'red' : r >= 20000 ? 'pink' : r >= 15000 ? 'purple' : r >= 10000 ? 'blue' : r >= 5000 ? 'sky' : 'grey');
const fmtRating = (r) => (r == null || Number.isNaN(r) ? '–' : r > 0 ? `+${r.toFixed(2)}` : r.toFixed(2));
const ratingBand = (r) => (r == null ? ['', ''] : r > 5.12 ? ['Excellent', 'great'] : r > 2.09 ? ['Bon', 'good'] : r >= -2.09 ? ['Dans la moyenne', 'avg'] : r >= -5.12 ? ['En dessous', 'sub'] : ['Difficile', 'poor']);
const meOf = (m) => m.stats?.players.find((p) => p.id === String(state.settings?.steam?.steamId64));
// Stats complètes (calculées depuis la démo), à distinguer de celles venues de Leetify ou de Steam sans démo.
const meFull = (m) => (m.stats?.partial ? null : meOf(m));

function premierBadge(r) {
  return `<span class="premier ${premierTier(r)}"><b>${String(r).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}</b></span>`;
}

const BUY = { pistol: 'Pistolets', eco: 'Éco', semi: 'Demi-achat', force: 'Force buy', full: 'Achat complet' };
const SIDE = { 2: 'T', 3: 'CT' };
const myId = () => String(state.settings?.steam?.steamId64 || '');
const nameOf = (m) => { const map = new Map((m.stats?.players || []).map((p) => [p.id, p.name])); return (id) => map.get(id) || '?'; };
// Équipe finale du joueur ; les manches donnent le côté (T/CT) de chacun à chaque manche.
const myTeamIn = (m, r) => (r.side ? r.side[myId()] : null) ?? meOf(m)?.team;

function scoreboard(m) {
  if (!m.stats) return '<p class="sub">Les statistiques de ce match ne sont pas encore calculées.</p>';
  const me = myId();
  const myTeam = meOf(m)?.team;
  const teams = [...new Set(m.stats.players.map((p) => p.team))].sort((a, b) => (a === myTeam ? -1 : b === myTeam ? 1 : 0));
  const score = (tn) => (tn === myTeam ? m.roundsWon : m.roundsLost);
  const table = (tn) => `<div class="board-wrap"><div class="board-title ${tn === myTeam ? 'mine' : ''}"><b>${tn === myTeam ? 'Ton équipe' : 'Adversaires'}</b><span class="board-score">${score(tn) ?? ''}</span></div>
    <table class="board"><thead><tr><th scope="col">Joueur</th><th scope="col" title="Note d'impact façon Leetify">Note</th><th scope="col">K</th><th scope="col">D</th><th scope="col">A</th><th scope="col">+/-</th><th scope="col">ADR</th><th scope="col">KAST</th><th scope="col">HS</th><th scope="col" title="Duels d'ouverture gagnés / tentés">1ers duels</th><th scope="col">Clutchs</th><th scope="col" title="Note côté T / côté CT">T / CT</th></tr></thead><tbody>
    ${m.stats.players.filter((p) => p.team === tn).map((p) => `<tr class="${p.id === me ? 'me' : ''}"><th scope="row">${esc(p.name)}</th><td class="r ${ratingBand(p.rating)[1]}">${fmtRating(p.rating)}</td><td>${p.k}</td><td>${p.d}</td><td>${p.a}</td><td class="${p.k - p.d > 0 ? 'pos' : p.k - p.d < 0 ? 'neg' : ''}">${p.k - p.d > 0 ? '+' : ''}${p.k - p.d}</td><td>${p.adr ?? '–'}</td><td>${p.kast != null ? `${p.kast} %` : '–'}</td><td>${p.hs} %</td><td>${m.stats.partial ? '–' : `${p.open.won}/${p.open.att}`}</td><td>${m.stats.partial ? '–' : `${p.clutch.won}/${p.clutch.att}`}</td><td class="sub">${p.ratingT != null ? `${fmtRating(p.ratingT)} / ${fmtRating(p.ratingCT)}` : '–'}</td></tr>`).join('')}
  </tbody></table></div>`;
  return teams.map(table).join('');
}

// Courbe des chances de victoire de ton équipe pendant la manche.
function probLine(pts, mine, w = 180, h = 34) {
  if (!pts?.length) return '';
  const T = Math.max(1, pts[pts.length - 1][0]);
  const y = (p) => (h - 3 - (mine === 3 ? p : 1 - p) * (h - 6)).toFixed(1);
  let d = `M0,${y(pts[0][1])}`;
  for (const [t, p] of pts.slice(1)) d += ` H${((t / T) * w).toFixed(1)} V${y(p)}`;
  return `<svg class="prob" viewBox="0 0 ${w} ${h}" aria-hidden="true"><line x1="0" x2="${w}" y1="${h / 2}" y2="${h / 2}" class="mid"/><path d="${d}"/></svg>`;
}

function roundsTab(m) {
  const rs = m.stats?.rounds || [];
  if (!rs.length || !rs[0].kills) return '<p class="sub">Le détail des manches se calcule au prochain démarrage de Fragbox (une seule fois par match).</p>';
  const name = nameOf(m); const me = myId();
  return `<p class="sub">La courbe montre les chances de victoire de ton équipe pendant la manche : chaque kill la fait monter ou descendre, la pose de la bombe aussi.</p>
  <div class="rlist">${rs.map((r) => {
    const mine = myTeamIn(m, r); const won = r.winner === mine; const other = mine === 3 ? 2 : 3;
    const imp = r.impact?.[me];
    return `<div class="rrow ${won ? 'w' : 'l'}">
      <span class="rn"><b>${r.n}</b><span>${won ? 'Gagnée' : 'Perdue'}</span><span class="sidetag s${mine}">${SIDE[mine] || ''}</span></span>
      <span class="rbuy"><span>${esc(BUY[r.buy?.[mine]] || '')}</span><span class="sub">contre ${esc((BUY[r.buy?.[other]] || '').toLowerCase())}</span></span>
      ${probLine(r.prob, mine)}
      <span class="rfeed">${(r.kills || []).filter((k) => !k.plant).map((k) => {
        const kt = r.side?.[k.k]; const vt = r.side?.[k.v];
        return `<span class="kf small${k.k === me || k.v === me ? ' me' : ''}"><span class="t${kt}">${esc(k.k ? name(k.k) : 'Monde')}</span>${ICONS ? `<span class="icons">${killIcons({ wr: k.w, w: k.w, hs: k.hs, wall: k.wall, smoke: k.smoke, ns: k.ns, blind: k.blind, air: k.air })}</span>` : `<span class="w">${esc(k.w)}</span>`}<span class="t${vt}">${esc(name(k.v))}</span></span>`;
      }).join('')}${r.planted ? '<span class="pill bomb">Bombe posée</span>' : ''}${r.clutch && r.clutch.id === me ? `<span class="pill ace">Clutch 1v${r.clutch.vs}${r.clutch.won ? ' gagné' : ''}</span>` : ''}</span>
      <span title="Chances de victoire que tu as fait gagner (ou perdre) à ton équipe" class="rimp ${imp > 0 ? 'pos' : imp < 0 ? 'neg' : ''}">${imp != null ? `${imp > 0 ? '+' : ''}${imp.toFixed(0)} %` : ''}</span>
    </div>`;
  }).join('')}</div>`;
}

function duelsTab(m) {
  const st = m.stats; if (!st?.duels) return '<p class="sub">Les duels se calculent au prochain démarrage de Fragbox.</p>';
  const myTeam = meOf(m)?.team;
  const mine = st.players.filter((p) => p.team === myTeam); const them = st.players.filter((p) => p.team !== myTeam);
  const n = new Map(st.duels.map(([a, b, c]) => [`${a}|${b}`, c]));
  return `<p class="sub">Combien de fois chaque joueur de ton équipe (en ligne) a tué chaque adversaire (en colonne), et l'inverse.</p>
  <div class="duels-wrap"><table class="board duels"><thead><tr><th scope="col"></th>${them.map((p) => `<th scope="col">${esc(p.name)}</th>`).join('')}</tr></thead><tbody>
  ${mine.map((a) => `<tr class="${a.id === myId() ? 'me' : ''}"><th scope="row">${esc(a.name)}</th>${them.map((b) => { const x = n.get(`${a.id}|${b.id}`) || 0, y = n.get(`${b.id}|${a.id}`) || 0; return `<td class="${x > y ? 'pos' : x < y ? 'neg' : ''}">${x} – ${y}</td>`; }).join('')}</tr>`).join('')}
  </tbody></table></div>`;
}

function utilTab(m) {
  if (!m.stats) return '';
  const myTeam = meOf(m)?.team;
  const rows = [...m.stats.players].sort((a, b) => (a.team === myTeam ? -1 : 1) - (b.team === myTeam ? -1 : 1));
  return `<table class="board"><thead><tr><th scope="col">Joueur</th><th scope="col">Flashs</th><th scope="col">Ennemis aveuglés</th><th scope="col">Kills aidés par flash</th><th scope="col">Fumées</th><th scope="col">HE</th><th scope="col">Dégâts HE</th><th scope="col">Molotovs</th><th scope="col">Dégâts feu</th><th scope="col">Précision</th></tr></thead><tbody>
    ${rows.map((p) => `<tr class="${p.id === myId() ? 'me' : ''}"><th scope="row"><span class="t${p.team}">${esc(p.name)}</span></th><td>${p.util.flashes}</td><td>${p.util.enemiesFlashed}</td><td>${p.util.flashAssists}</td><td>${p.util.smokes}</td><td>${p.util.he}</td><td>${Math.round(p.util.heDmg)}</td><td>${p.util.fire}</td><td>${Math.round(p.util.fireDmg)}</td><td>${p.acc.pct} %</td></tr>`).join('')}
  </tbody></table>`;
}

// Page d'un match, façon Leetify + Allstar : résumé, manches, duels, utilitaires, kills et clips.
function viewMatch() {
  const m = state.matches.find((x) => x.id === state.matchId);
  if (!m) return go('matches');
  const me = meOf(m);
  const tab = state.matchTab || 'resume';
  const tabs = [['resume', 'Résumé'], ['rounds', 'Manches'], ['kills', 'Mes kills et clips'], ['duels', 'Duels'], ['util', 'Utilitaires']];
  const needDemo = m.remote && tab !== 'resume' && !(tab === 'util' && m.stats?.source === 'leetify');
  const busy = state.fetching?.[m.id];
  const demoNote = `<div class="empty"><h2>Il faut la démo pour cette partie</h2><p>${m.expired ? (m.source === 'faceit' ? 'Les démos FACEIT ne se récupèrent pas encore dans Fragbox.' : 'Valve ne garde plus la démo de ce match : le résumé vient de ' + (m.stats?.source === 'leetify' ? 'Leetify' : 'Steam') + '.') : 'Récupère la démo pour voir les manches, les duels, tes kills et créer tes clips.'}</p>${m.expired ? '' : busy ? `<p class="fetching"><span class="spinner"></span>${esc(busy)}</p>` : `<button class="btn primary" data-fetch="${esc(m.id)}">Récupérer la démo</button>`}</div>`;
  const body = needDemo ? demoNote : tab === 'rounds' ? roundsTab(m) : tab === 'duels' ? duelsTab(m) : tab === 'util' ? utilTab(m) : tab === 'kills' ? matchDetail(m)
    : `${me ? `<div class="kpis">
        <div class="kpi"><span>Ta note</span><b><span class="r ${ratingBand(me.rating)[1]}">${fmtRating(me.rating)}</span></b><small>${ratingBand(me.rating)[0]}</small></div>
        <div class="kpi"><span>K / D / A</span><b>${me.k} / ${me.d} / ${me.a}</b></div>
        <div class="kpi"><span>ADR</span><b>${me.adr ?? '–'}</b></div><div class="kpi"><span>KAST</span><b>${me.kast != null ? `${me.kast} %` : '–'}</b></div>
        <div class="kpi"><span>Tirs à la tête</span><b>${me.hs} %</b></div>
        ${me.ratingT != null && me.ratingCT != null ? `<div class="kpi"><span>Côté T / CT</span><b>${fmtRating(me.ratingT)} <small>/</small> ${fmtRating(me.ratingCT)}</b></div>` : ''}
      </div>` : ''}
      ${(m.highlights || []).length ? `<div class="hl-row">${m.highlights.map((h) => `<span class="pill${h.tag === 'Ace' ? ' ace' : ''}">${esc(h.tag)} <small>manche ${h.round}</small></span>`).join('')}</div>` : ''}
      ${scoreboard(m)}
      ${m.stats?.partial ? `<p class="sub">Stats venues de ${m.stats.source === 'leetify' ? 'Leetify' : 'Steam'}${m.leetify ? ` · <a href="#" data-ext="${esc(m.leetify.url)}">voir sur Leetify</a>` : ''}. ${m.remote && !m.expired ? 'Récupère la démo pour le détail des manches et tes clips.' : ''}</p>` : ''}
      ${me && me.roundImpact?.length ? `<section class="box"><h2>Ton impact, manche par manche</h2><div class="rbars">${me.roundImpact.map((v, i) => `<span title="Manche ${i + 1} : ${v > 0 ? '+' : ''}${v}" class="${v >= 0 ? 'up' : 'down'}" style="height:${Math.min(100, Math.abs(v))}%"></span>`).join('')}</div><p class="sub">Au-dessus de la ligne, tu as fait gagner des chances de victoire à ton équipe.</p></section>` : ''}`;
  main.innerHTML = `<div class="page match-page">
    <header class="match-hero ${esc(m.result || '')}" ${m.mapImage ? `style="--hero:url('${fileUrl(m.mapImage)}')"` : ''}>
      <button class="btn small" data-go="matches">← Matchs</button>
      <div class="hero-main">
        <div><h1>${esc(m.map)}</h1><p class="sub">${esc(fmtWhen(m.playedAt))}${m.shareCode ? ' · Matchmaking' : ''}</p></div>
        <div class="hero-score ${esc(m.result || '')}"><span>${resultLabel(m)}</span><b>${m.roundsWon ?? '–'} : ${m.roundsLost ?? '–'}</b></div>
      </div>
      <div class="actions">
        ${m.remote && !m.expired ? `<button class="btn primary" data-fetch="${esc(m.id)}" ${state.fetching?.[m.id] ? 'disabled' : ''}>${state.fetching?.[m.id] ? esc(state.fetching[m.id]) : 'Récupérer la démo'}</button>` : ''}
        ${m.demoPath ? `<button class="btn" data-watch="${esc(m.id)}">Revoir en 2D / 3D</button><button class="btn" data-watch="${esc(m.id)}" data-cs2="1">Regarder dans CS2</button>` : ''}
        ${m.remote ? '' : '<button class="btn primary" data-tab="kills">Créer mes clips</button>'}
      </div>
    </header>
    <nav class="tabs" aria-label="Sections du match">${tabs.map(([k, l]) => `<button class="tab${k === tab ? ' on' : ''}" data-tab="${k}" aria-current="${k === tab ? 'page' : 'false'}">${l}</button>`).join('')}</nav>
    <div class="tab-body">${body}</div>
  </div>`;
  bindCommon();
  bindMatchActions();
  $$('[data-tab]').forEach((b) => b.onclick = () => { state.matchTab = b.dataset.tab; viewMatch(); });
}

async function viewStats() {
  const ranks = await api.call('cs2:ranks').catch(() => ({ history: [] }));
  const st = state.settings?.steam || {};
  // Aperçu détaillé : seulement les matchs analysés depuis leur démo (les autres n'ont pas toutes les stats).
  const games = state.matches.filter((m) => meFull(m)).slice(0, 30);
  const sum = (f) => games.reduce((s, m) => s + (f(meFull(m)) || 0), 0);
  const n = games.length;
  const name = st.playerName || (n ? meOf(games[0]).name : 'Toi');
  const rounds = sum((p) => p.rounds) || 1;
  const k = sum((p) => p.k), d = sum((p) => p.d) || 1;
  const avg = {
    rating: n ? sum((p) => p.rating * p.rounds) / rounds : 0,
    kd: k / d, adr: sum((p) => p.adr * p.rounds) / rounds, hs: k ? sum((p) => (p.hs / 100) * p.k) / k * 100 : 0,
    kast: sum((p) => (p.kast / 100) * p.rounds) / rounds * 100,
    win: n ? games.filter((m) => m.result === 'win').length / n * 100 : 0,
    acc: sum((p) => p.acc.hits) / (sum((p) => p.acc.shots) || 1) * 100,
    headAcc: sum((p) => p.acc.hits * p.acc.head / 100) / (sum((p) => p.acc.hits) || 1) * 100,
    openWin: sum((p) => p.open.won) / (sum((p) => p.open.att) || 1) * 100, openAtt: sum((p) => p.open.att) / Math.max(1, n),
    trades: sum((p) => p.trades.kills) / Math.max(1, n), traded: sum((p) => p.trades.traded) / (d || 1) * 100,
    clutchW: sum((p) => p.clutch.won), clutchA: sum((p) => p.clutch.att),
    flashes: sum((p) => p.util.flashes) / Math.max(1, n), perFlash: sum((p) => p.util.enemiesFlashed) / (sum((p) => p.util.flashes) || 1),
    flashAssists: sum((p) => p.util.flashAssists) / Math.max(1, n), hePer: sum((p) => p.util.heDmg) / (sum((p) => p.util.he) || 1),
    utilDmg: sum((p) => p.util.heDmg + p.util.fireDmg) / Math.max(1, n),
    multi: [2, 3, 4, 5].map((x) => sum((p) => p.multi[x]))
  };
  // Repères d'un joueur moyen, pour dire ce qui va bien et ce qui est à travailler.
  const checks = [
    ['Dégâts par manche', avg.adr, 80, (v) => `${Math.round(v)}`],
    ['Précision sur les ennemis', avg.acc, 20, (v) => `${v.toFixed(1)} %`],
    ['Tirs à la tête', avg.headAcc, 18, (v) => `${Math.round(v)} %`],
    ["Duels d'ouverture gagnés", avg.openWin, 50, (v) => `${Math.round(v)} %`],
    ['Manches utiles (KAST)', avg.kast, 70, (v) => `${Math.round(v)} %`],
    ['Ennemis aveuglés par flash', avg.perFlash, 0.8, (v) => v.toFixed(2)],
    ['Dégâts par HE', avg.hePer, 20, (v) => `${Math.round(v)}`]
  ].map(([label, v, ref, f]) => ({ label, v, ref, f, ratio: v / ref }));
  const strengths = checks.filter((c) => c.ratio >= 1.1).sort((a, b) => b.ratio - a.ratio).slice(0, 3);
  const work = checks.filter((c) => c.ratio < 0.95).sort((a, b) => a.ratio - b.ratio).slice(0, 3);

  const maps = new Map();
  for (const m of games) {
    const p = meOf(m); const x = maps.get(m.map) || { n: 0, w: 0, r: 0, rounds: 0, adr: 0 };
    x.n += 1; x.w += m.result === 'win' ? 1 : 0; x.r += p.rating * p.rounds; x.rounds += p.rounds; x.adr += p.adr * p.rounds;
    maps.set(m.map, x);
  }
  const hist = ranks.history || [];
  const chart = (vals, h = 90) => {
    if (vals.length < 2) return '';
    const min = Math.min(...vals), max = Math.max(...vals), span = max - min || 1;
    const pts = vals.map((v, i) => `${(i / (vals.length - 1)) * 600},${h - 6 - ((v - min) / span) * (h - 12)}`).join(' ');
    return `<svg class="spark" viewBox="0 0 600 ${h}" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts}"/></svg>`;
  };
  const band = ratingBand(avg.rating);
  const kpi = (label, value, sub = '') => `<div class="kpi"><span>${label}</span><b>${value}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
  const row = (label, value) => `<div class="srow"><span>${label}</span><b>${value}</b></div>`;

  const stab = state.statsTab || 'apercu';
  const all = state.matches.filter((m) => meOf(m)?.rating != null);
  let otherTab = '';
  if (stab === 'cartes') {
    const mm = new Map();
    for (const m of all) {
      const p = meOf(m); const x = mm.get(m.map) || { n: 0, w: 0, r: 0, rounds: 0, t: [], ct: [], img: m.mapImage };
      x.n += 1; x.w += m.result === 'win' ? 1 : 0; x.r += p.rating * p.rounds; x.rounds += p.rounds;
      if (p.ratingT != null) { x.t.push(p.ratingT); x.ct.push(p.ratingCT); }
      mm.set(m.map, x);
    }
    const avgOf = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
    otherTab = `<p class="sub">Sur tes ${all.length} matchs analysés.</p><div class="map-cards">${[...mm].sort((a, b) => b[1].n - a[1].n).map(([map, x]) => {
      const t = avgOf(x.t), ct = avgOf(x.ct), r = x.r / x.rounds;
      return `<section class="map-card"${x.img ? ` style="--hero:url('${fileUrl(x.img)}')"` : ''}><h2>${esc(map)}</h2>
        <div class="srow"><span>Victoires</span><b>${Math.round((x.w / x.n) * 100)} %</b></div><div class="srow"><span>Matchs</span><b>${x.n}</b></div>
        <div class="srow"><span>Note</span><b class="r ${ratingBand(r)[1]}">${fmtRating(r)}</b></div>
        <div class="srow"><span>Côté T</span><b class="r ${t != null ? ratingBand(t)[1] : ''}">${t != null ? fmtRating(t) : '–'}</b></div>
        <div class="srow"><span>Côté CT</span><b class="r ${ct != null ? ratingBand(ct)[1] : ''}">${ct != null ? fmtRating(ct) : '–'}</b></div></section>`;
    }).join('')}</div>`;
  } else if (stab === 'coequipiers') {
    const mates = new Map();
    for (const m of all) {
      const me = meOf(m);
      for (const p of m.stats.players) {
        if (p.id === me.id || p.team !== me.team) continue;
        const x = mates.get(p.id) || { name: p.name, n: 0, w: 0, mine: 0, theirs: 0 };
        x.name = p.name; x.n += 1; x.w += m.result === 'win' ? 1 : 0; x.mine += me.rating; x.theirs += p.rating;
        mates.set(p.id, x);
      }
    }
    const list = [...mates.values()].filter((x) => x.n >= 2).sort((a, b) => b.n - a.n);
    otherTab = list.length ? `<p class="sub">Les joueurs avec qui tu as joué au moins 2 matchs.</p><table class="board"><thead><tr><th scope="col">Joueur</th><th scope="col">Matchs ensemble</th><th scope="col">Victoires ensemble</th><th scope="col">Ta note avec lui</th><th scope="col">Sa note</th></tr></thead><tbody>
      ${list.map((x) => `<tr><th scope="row">${esc(x.name)}</th><td>${x.n}</td><td>${Math.round((x.w / x.n) * 100)} %</td><td class="r ${ratingBand(x.mine / x.n)[1]}">${fmtRating(x.mine / x.n)}</td><td class="r ${ratingBand(x.theirs / x.n)[1]}">${fmtRating(x.theirs / x.n)}</td></tr>`).join('')}</tbody></table>`
      : '<div class="empty"><h2>Pas encore de coéquipiers réguliers</h2><p>Ils apparaissent dès que tu as joué au moins 2 matchs analysés avec la même personne.</p></div>';
  } else if (stab === 'records') {
    const best = (f, label, fmt) => { let top = null; for (const m of all) { const v = f(m); if (v != null && (!top || v > top.v)) top = { v, m }; } return top ? `<button class="record" data-goto-match="${esc(top.m.id)}"><span>${label}</span><b>${fmt(top.v)}</b><small>${esc(top.m.map)} · ${esc(fmtWhen(top.m.playedAt))} · ${top.m.roundsWon ?? ''} : ${top.m.roundsLost ?? ''}</small></button>` : ''; };
    const sorted = [...all].sort((a, b) => String(a.playedAt).localeCompare(String(b.playedAt)));
    let streak = 0, cur = 0; for (const m of sorted) { cur = m.result === 'win' ? cur + 1 : 0; streak = Math.max(streak, cur); }
    otherTab = `<div class="records">
      ${best((m) => meOf(m).rating, 'Meilleure note', fmtRating)}
      ${best((m) => meOf(m).k, 'Le plus de kills', (v) => v)}
      ${best((m) => meOf(m).adr, 'Meilleur ADR', (v) => v)}
      ${best((m) => meOf(m).a, 'Le plus de passes décisives', (v) => v)}
      ${best((m) => meOf(m).hs * (meOf(m).k >= 10 ? 1 : 0) || null, 'Meilleur % à la tête (10 kills min.)', (v) => `${v} %`)}
      ${best((m) => meOf(m).multi?.[5] || meOf(m).multi?.[4] ? (meOf(m).multi[5] * 10 + meOf(m).multi[4]) : null, 'Aces et 4K', (v) => `${Math.floor(v / 10)} ace, ${v % 10} × 4K`)}
      ${best((m) => meOf(m).clutch.won || null, 'Clutchs gagnés', (v) => v)}
      <div class="record"><span>Plus longue série de victoires</span><b>${streak}</b><small>sur tes matchs analysés</small></div>
    </div>`;
  } else if (stab === 'historique') {
    otherTab = `<table class="board"><thead><tr><th scope="col">Carte</th><th scope="col">Date</th><th scope="col">Score</th><th scope="col">Note</th><th scope="col">K</th><th scope="col">D</th><th scope="col">K/D</th><th scope="col">ADR</th></tr></thead><tbody>
      ${all.map((m) => { const p = meOf(m); return `<tr class="clickable" data-goto-match="${esc(m.id)}"><th scope="row">${esc(m.map)}</th><td>${esc(fmtWhen(m.playedAt))}</td><td class="${m.result === 'win' ? 'win' : m.result === 'loss' ? 'loss' : ''}">${m.roundsWon ?? ''} : ${m.roundsLost ?? ''}</td><td class="r ${ratingBand(p.rating)[1]}">${fmtRating(p.rating)}</td><td>${p.k}</td><td>${p.d}</td><td>${(p.k / Math.max(1, p.d)).toFixed(2)}</td><td>${p.adr}</td></tr>`; }).join('')}
    </tbody></table>`;
  }
  main.innerHTML = `<div class="page stats-page">
    <div class="stats-head">
      <div><h1>${esc(name)}</h1><p class="sub">${n ? `Sur tes ${n} derniers matchs analysés` : 'Aucun match analysé pour l\'instant'}</p></div>
      <div class="ranks">
        ${ranks.premier ? `<div class="rank-card"><span>Premier</span>${premierBadge(ranks.premier.rank)}<small>${ranks.premier.wins} victoires</small></div>` : ''}
        ${ranks.competitive ? `<div class="rank-card"><span>Compétitif</span><b>${esc(RANK_NAMES[ranks.competitive.rank] || '')}</b><small>${ranks.competitive.wins} victoires</small></div>` : ''}
        ${ranks.wingman ? `<div class="rank-card"><span>Ailiers</span><b>${esc(RANK_NAMES[ranks.wingman.rank] || '')}</b><small>${ranks.wingman.wins} victoires</small></div>` : ''}
        ${!ranks.premier && !ranks.competitive ? `<div class="rank-card empty-rank"><span>Ton rang</span><small>Connecte ton compte Steam principal pour l'afficher.</small><button class="btn small primary" data-qr="1">Connecter mon compte Steam</button></div>` : ''}
      </div>
    </div>
    <nav class="tabs" aria-label="Sections du profil">${[['apercu', 'Aperçu'], ['cartes', 'Cartes'], ['coequipiers', 'Coéquipiers'], ['records', 'Records'], ['historique', 'Historique']].map(([k, l]) => `<button class="tab${k === stab ? ' on' : ''}" data-stab="${k}">${l}</button>`).join('')}</nav>
    ${stab !== 'apercu' ? otherTab : `
    ${hist.length > 1 ? `<section class="box"><h2>Évolution de ton rang Premier</h2>${chart(hist.map((h) => h.rating))}<p class="sub">De ${hist[0].rating} à ${hist[hist.length - 1].rating}, relevé à chaque connexion de Fragbox à Steam.</p></section>` : ''}
    ${n ? `
    <div class="kpis">
      ${kpi('Note d\'impact', `<span class="r ${band[1]}">${fmtRating(avg.rating)}</span>`, band[0])}
      ${kpi('K/D', avg.kd.toFixed(2))}${kpi('ADR', Math.round(avg.adr))}${kpi('Tirs à la tête', `${Math.round(avg.hs)} %`, 'des kills')}
      ${kpi('KAST', `${Math.round(avg.kast)} %`)}${kpi('Victoires', `${Math.round(avg.win)} %`)}
    </div>
    <section class="box"><h2>Ta note d'impact, match par match</h2>
      <div class="rbars big">${[...games].reverse().map((m) => { const r = meOf(m).rating; return `<span title="${esc(m.map)}, ${esc(fmtWhen(m.playedAt))} : ${fmtRating(r)}" class="${r >= 0 ? 'up' : 'down'}" style="height:${Math.min(100, Math.abs(r) * 6)}%"></span>`; }).join('')}</div>
      <p class="sub">Comme sur Leetify : chaque kill, dégât, flash ou échange qui fait monter les chances de victoire de ton équipe te rapporte des points ; chaque mort t'en retire. 0 = joueur moyen.</p></section>
    <div class="focus">
      <section class="box"><h2>Tes points forts</h2>${strengths.length ? strengths.map((c) => row(c.label, `${c.f(c.v)} <small>repère ${c.f(c.ref)}</small>`)).join('') : '<p class="sub">Joue encore quelques matchs pour les voir apparaître.</p>'}</section>
      <section class="box"><h2>À travailler</h2>${work.length ? work.map((c) => row(c.label, `${c.f(c.v)} <small>repère ${c.f(c.ref)}</small>`)).join('') : '<p class="sub">Rien sous la moyenne, bien joué.</p>'}</section>
    </div>
    <div class="sgrid">
      <section class="box"><h2>Tir</h2>${row('Précision sur les ennemis', `${avg.acc.toFixed(1)} %`)}${row('Touches à la tête', `${Math.round(avg.headAcc)} %`)}${row('Kills à la tête', `${Math.round(avg.hs)} %`)}${row('Multi-kills', `${avg.multi[0]} × 2K, ${avg.multi[1]} × 3K, ${avg.multi[2]} × 4K, ${avg.multi[3]} ace`)}</section>
      <section class="box"><h2>Duels</h2>${row("Duels d'ouverture gagnés", `${Math.round(avg.openWin)} %`)}${row("Duels d'ouverture par match", avg.openAtt.toFixed(1))}${row('Kills d\'échange par match', avg.trades.toFixed(1))}${row('Tes morts vengées', `${Math.round(avg.traded)} %`)}${row('Clutchs gagnés', `${avg.clutchW} sur ${avg.clutchA}`)}</section>
      <section class="box"><h2>Utilitaires</h2>${row('Flashs par match', avg.flashes.toFixed(1))}${row('Ennemis aveuglés par flash', avg.perFlash.toFixed(2))}${row('Kills aidés par tes flashs', `${avg.flashAssists.toFixed(1)} par match`)}${row('Dégâts par HE', Math.round(avg.hePer))}${row('Dégâts des grenades par match', Math.round(avg.utilDmg))}</section>
    </div>
    <section class="box"><h2>Par carte</h2><table class="board maps"><thead><tr><th scope="col">Carte</th><th scope="col">Matchs</th><th scope="col">Victoires</th><th scope="col">ADR</th><th scope="col">Note</th></tr></thead><tbody>
      ${[...maps].sort((a, b) => b[1].n - a[1].n).map(([map, x]) => `<tr><th scope="row">${esc(map)}</th><td>${x.n}</td><td>${Math.round((x.w / x.n) * 100)} %</td><td>${Math.round(x.adr / x.rounds)}</td><td class="r ${ratingBand(x.r / x.rounds)[1]}">${fmtRating(x.r / x.rounds)}</td></tr>`).join('')}
    </tbody></table></section>
    <section class="box"><h2>Derniers matchs</h2><table class="board"><thead><tr><th scope="col">Match</th><th scope="col">Score</th><th scope="col">K/D/A</th><th scope="col">ADR</th><th scope="col">HS</th><th scope="col">Note</th></tr></thead><tbody>
      ${games.slice(0, 12).map((m) => { const p = meOf(m); return `<tr class="clickable" data-goto-match="${esc(m.id)}"><th scope="row">${esc(m.map)} <span class="sub">${esc(fmtWhen(m.playedAt))}</span></th><td class="${m.result === 'win' ? 'win' : m.result === 'loss' ? 'loss' : ''}">${m.roundsWon ?? ''} – ${m.roundsLost ?? ''}</td><td>${p.k}/${p.d}/${p.a}</td><td>${p.adr}</td><td>${p.hs}%</td><td class="r ${ratingBand(p.rating)[1]}">${fmtRating(p.rating)}</td></tr>`; }).join('')}
    </tbody></table></section>`
    : `<div class="empty"><h2>Pas encore de statistiques</h2><p>Les stats sont calculées à partir des démos de tes matchs. Télécharge un match dans CS2, ou connecte ton compte Steam pour les récupérer tout seul.</p><div class="actions"><button class="btn primary" data-qr="1">Connecter mon compte Steam</button><button class="btn" data-go="matches">Voir mes matchs</button></div></div>`}`}
  </div>`;
  $$('[data-stab]').forEach((b) => b.onclick = () => { state.statsTab = b.dataset.stab; viewStats(); });
  bindCommon();
  $$('[data-qr]').forEach((b) => b.onclick = qrBox);
  $$('[data-goto-match]').forEach((r) => r.onclick = () => openMatchPage(r.dataset.gotoMatch));
}

// Connexion Steam par QR code
async function qrBox() {
  const d = $('#dialog');
  d.innerHTML = `<form method="dialog" class="qr-form"><h2>Connecter ton compte Steam</h2>
    <div class="qr-wrap" id="qrImg"><span class="sub">Préparation du QR code…</span></div>
    <ol class="steps"><li>Ouvre l'appli Steam sur ton téléphone.</li><li>Touche l'icône du bouclier (Steam Guard), puis « Scanner un QR code ».</li><li>Scanne ce code et valide la connexion.</li></ol>
    <p class="sub" id="qrState">Le code est valable 3 minutes. Ton mot de passe n'est jamais demandé.</p>
    <div class="actions"><button class="btn" value="cancel">Fermer</button></div></form>`;
  d.showModal();
  d.onclose = () => { off(); api.call('cs2:qrCancel'); };
  const off = api.on('cs2:qr', async (s) => {
    const el = $('#qrState'); if (!el) return;
    if (s.status === 'scanned') el.textContent = 'Code scanné : valide la connexion dans l\'appli Steam.';
    if (s.status === 'expired') el.textContent = 'Le code a expiré. Ferme et recommence.';
    if (s.status === 'error') el.textContent = `Connexion impossible : ${s.error}`;
    if (s.status === 'done') {
      el.textContent = `Compte ${s.account} connecté. Fragbox récupère tes matchs…`;
      state.settings = await api.call('settings:get'); state.accounts = null;
      setTimeout(() => { if (d.open) d.close(); render(); }, 1500);
    }
  });
  const r = await act(() => api.call('cs2:qrStart'));
  const box = $('#qrImg');
  if (r && box) box.innerHTML = `<img src="${r.image}" alt="QR code de connexion Steam" width="280" height="280">`;
  else if (box) box.innerHTML = '<span class="sub">Impossible de joindre Steam pour le moment.</span>';
}

// ---------- Frag movies ----------

async function viewMovies() {
  const items = state.queue.map((f) => state.clips.find((c) => c.file === f)).filter(Boolean);
  if (items.length !== state.queue.length) { state.queue = items.map((i) => i.file); saveQueue(); }
  const total = items.reduce((s, c) => s + (c.duration || 0), 0);
  const suggestions = state.clips.filter((c) => c.game !== 'Frag movie' && !state.queue.includes(c.file)).slice(0, 8);

  main.innerHTML = `<div class="page">
    <div class="page-head"><h1>Frag movies</h1></div>
    <div class="player-layout">
      <div class="player-col">
        <h2 style="font-size:20px;font-weight:600">Ton montage${items.length ? `, ${items.length} clips, ${fmtDur(total)}` : ''}</h2>
        ${items.length ? `<div class="queue">${items.map((c, i) => `<div class="q-item">
          <span class="n">${i + 1}</span>${thumbHtml(c)}
          <span style="display:flex;flex-direction:column;gap:2px;min-width:0"><span style="font-weight:600">${esc(c.title)}</span><span class="card-meta">${esc([c.game, c.map].filter(Boolean).join(', '))}</span></span>
          <span style="display:flex;gap:6px">
            <button class="icon-btn" data-up="${i}" aria-label="Monter"${i === 0 ? ' disabled' : ''}><svg viewBox="0 0 24 24"><path d="M6 15l6-6 6 6"/></svg></button>
            <button class="icon-btn" data-down="${i}" aria-label="Descendre"${i === items.length - 1 ? ' disabled' : ''}><svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button>
            <button class="icon-btn" data-rm="${i}" aria-label="Retirer"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
          </span></div>`).join('')}</div>`
        : '<div class="empty"><h2>Ton montage est vide</h2><p>Ajoute des clips depuis leur page avec « Ajouter au montage », ou pioche dans tes derniers clips ci-dessous.</p></div>'}
        ${suggestions.length ? `<h2 style="font-size:17px;font-weight:600;margin-top:8px">Derniers clips</h2>
          <div class="grid">${suggestions.map((c) => `<button class="card" data-add="${esc(c.file)}">${thumbHtml(c)}<span class="card-title">${esc(c.title)}</span><span class="card-meta">Ajouter au montage</span></button>`).join('')}</div>` : ''}
      </div>
      <aside class="aside">
        <div class="box">
          <h2>Réglages du montage</h2>
          <label class="field">Titre<input type="text" id="mTitle" value="${esc(localStorage.getItem('mTitle') || 'Mes meilleurs frags')}"></label>
          <div class="field">Musique
            <div style="display:flex;gap:8px;align-items:center"><button class="btn small" id="mMusic">Choisir un fichier</button><span class="sub" id="mMusicName" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc((state.music || '').split(/[\\/]/).pop() || 'Aucune')}</span></div>
            <small>Utilise une musique libre de droits si tu publies la vidéo.</small></div>
          <label class="row"><span>Musique</span><input type="range" id="mMv" min="0" max="1.5" step="0.05" value="0.6"><span></span></label>
          <label class="row"><span>Son du jeu</span><input type="range" id="mGv" min="0" max="1.5" step="0.05" value="0.8"><span></span></label>
          <label class="check"><input type="checkbox" id="mVert"> Format vertical (TikTok, Shorts)</label>
          <button class="btn primary" id="mMake" ${items.length ? '' : 'disabled'}>Créer le frag movie</button>
          <div class="progress" id="mBar" hidden><div></div></div>
        </div>
        ${state.movies.length ? `<div style="display:flex;flex-direction:column;gap:12px"><h2 style="font-family:var(--body);font-size:15px">Tes frag movies</h2>
          ${state.movies.map((m) => `<div class="mini-wrap"><button class="mini" data-movie="${esc(m.file)}" title="Lire la vidéo"><div class="thumb"><img src="${fileUrl(m.thumb)}" alt=""></div><span style="display:flex;flex-direction:column;gap:2px;min-width:0"><span style="font-weight:600">${esc(m.title)}</span><span class="card-meta">${esc(fmtWhen(m.createdAt))}${m.duration ? `, ${fmtDur(m.duration)}` : ''}</span></span></button>${fileActions(m.file)}</div>`).join('')}</div>` : ''}
      </aside>
    </div>
  </div>`;

  bindCommon();
  const move = (i, d) => { const q = state.queue; [q[i], q[i + d]] = [q[i + d], q[i]]; saveQueue(); viewMovies(); };
  $$('[data-up]').forEach((b) => b.onclick = () => move(+b.dataset.up, -1));
  $$('[data-down]').forEach((b) => b.onclick = () => move(+b.dataset.down, 1));
  $$('[data-rm]').forEach((b) => b.onclick = () => { state.queue.splice(+b.dataset.rm, 1); saveQueue(); viewMovies(); });
  $$('[data-add]').forEach((b) => b.onclick = () => { state.queue.push(b.dataset.add); saveQueue(); viewMovies(); });
  $$('[data-movie]').forEach((b) => b.onclick = () => api.call('lib:play', b.dataset.movie));
  $('#mTitle').oninput = (e) => { try { localStorage.setItem('mTitle', e.target.value); } catch { /* rien */ } };
  $$('.aside input[type=range]').forEach((r) => { const out = r.nextElementSibling; const f = () => { out.textContent = `${Math.round(r.value * 100)}%`; }; r.oninput = f; f(); });
  $('#mMusic').onclick = async () => {
    const f = await act(() => api.call('pickFile', [{ name: 'Musique', extensions: ['mp3', 'wav', 'ogg', 'm4a', 'flac'] }]));
    if (f) { state.music = f; $('#mMusicName').textContent = f.split(/[\\/]/).pop(); }
  };
  $('#mMake').onclick = async () => {
    $('#mMake').disabled = true; $('#mBar').hidden = false;
    const out = await act(() => api.call('movie:make', {
      files: state.queue, title: $('#mTitle').value.trim(), music: state.music || '',
      musicVolume: +$('#mMv').value, gameVolume: +$('#mGv').value, vertical: $('#mVert').checked
    }), 'Frag movie terminé.');
    if (out) { state.movies = await api.call('movie:list'); api.call('lib:reveal', out); }
    viewMovies();
  };
}

// ---------- Réglages ----------

async function viewSettings() {
  const s = state.settings;
  const devices = state.devices || [];
  const encoders = state.encoders || ['auto'];
  const opt = (v, label, cur) => `<option value="${esc(v)}" ${String(cur) === String(v) ? 'selected' : ''}>${esc(label)}</option>`;
  const encName = { auto: 'Automatique', h264_nvenc: 'NVIDIA (NVENC)', h264_amf: 'AMD (AMF)', h264_qsv: 'Intel (Quick Sync)', libx264: 'Processeur (x264)' };

  const acc = state.accounts;
  const stm = acc?.steam;
  const steamState = !acc ? '<span class="sub">Vérification…</span>'
    : !stm.connected ? '<span class="acc-state off">Pas connecté</span>'
    : stm.valid ? `<span class="acc-state on">Connecté : ${esc(stm.user || 'Steam')}${stm.isMain ? ' (compte principal)' : ''}</span>`
    : '<span class="acc-state warn">Connexion expirée : reconnecte-toi</span>';
  const linked = (ok) => (ok ? '<span class="acc-state on">Relié</span>' : '<span class="acc-state off">Pas relié</span>');
  main.innerHTML = `<div class="page"><div class="page-head"><h1>Réglages</h1></div>
  <section class="section" id="accounts"><h2>Comptes</h2>
    <p>Relie tes comptes à Fragbox. Rien n'est partagé sans que tu le demandes.</p>
    <div class="acc-grid">
      <div class="acc"><div class="acc-head"><b>Steam</b>${steamState}</div>
        <p class="sub">Récupère tous tes matchs CS2, leurs démos et tes rangs Premier et compétitifs. Connexion par QR code avec l'appli Steam : pas de mot de passe.</p>
        <div class="actions"><button class="btn ${stm?.connected && stm?.valid ? '' : 'primary'}" type="button" data-qr="1">${stm?.connected ? 'Reconnecter' : 'Connecter'}</button>${stm?.connected ? '<button class="btn" type="button" id="steamOut">Déconnecter</button>' : ''}</div></div>
      <div class="acc"><div class="acc-head"><b>Leetify</b>${s.leetifyKey ? '<span class="acc-state on">Relié</span>' : '<span class="acc-state off">Pas relié</span>'}</div>
        <p class="sub">Les stats de tous tes matchs analysés par Leetify (note, ADR, aim…), sans télécharger les démos. Clé gratuite : connecte-toi sur leetify.com avec Steam, puis <a href="#" data-ext="https://leetify.com/app/developer">leetify.com/app/developer</a>.</p>
        ${s.leetifyKey ? `<div class="actions"><button class="btn primary" type="button" id="ltSync">Importer mes matchs</button><button class="btn" type="button" id="ltForget">Retirer la clé</button></div>`
          : `<label class="field">Clé API Leetify<input type="text" id="ltKey" autocomplete="off" spellcheck="false" placeholder="Colle ta clé ici (Ctrl+V)"></label><div class="actions"><button class="btn primary" type="button" id="ltSave">Vérifier et enregistrer</button></div>`}</div>
      <div class="acc"><div class="acc-head"><b>Discord</b>${linked(!!s.discordWebhook)}</div>
        <p class="sub">Envoie tes clips dans un salon de ton serveur en un clic.</p>
        <div class="actions"><button class="btn" type="button" data-scroll="share">Configurer</button></div></div>
      <div class="acc"><div class="acc-head"><b>Google Drive</b>${linked(!!s.driveDir)}</div>
        <p class="sub">Copie tes clips dans ton Drive pour les retrouver partout.</p>
        <div class="actions"><button class="btn" type="button" data-scroll="share">Configurer</button></div></div>
      <div class="acc"><div class="acc-head"><b>Cloudflare R2</b>${linked(!!(s.r2 && s.r2.bucket))}</div>
        <p class="sub">Un lien public pour partager un clip à n'importe qui.</p>
        <div class="actions"><button class="btn" type="button" data-scroll="share">Configurer</button></div></div>
    </div>
    ${acc ? `<div class="launchers"><span class="sub">Lanceurs sur ce PC :</span>${acc.launchers.map((l) => `<span class="pill-l ${l.installed ? 'on' : ''}">${esc(l.name)}${l.installed ? ' ✓' : ''}</span>`).join('')}</div>
    <p class="sub">Les jeux de tous ces lanceurs sont enregistrés et clippés de la même façon. Steam est le seul à donner accès à l'historique des matchs ; FACEIT et les autres réseaux arriveront ensuite.</p>` : ''}
  </section>
  <form class="form" id="form">
    <section class="section"><h2>Enregistrement</h2>
      <p>Fragbox garde en permanence les dernières secondes de ton écran. Rien n'est écrit sur ton disque tant que tu ne clippes pas.</p>
      <div class="fields">
        <label class="field">Touche pour clipper<input type="text" id="hotkey" value="${esc(s.hotkey)}" readonly><small>Clique, puis appuie sur la touche voulue.</small></label>
        <label class="field">Durée gardée<select id="bufferSeconds">${[15, 20, 30, 45, 60, 90].map((n) => opt(n, `${n} secondes`, s.bufferSeconds)).join('')}</select></label>
        <label class="field">Images par seconde<select id="fps">${[30, 60, 120, 144].map((n) => opt(n, `${n} i/s`, s.fps)).join('')}</select></label>
        <label class="field">Résolution<select id="outputHeight">${[[0, 'Celle de ton écran'], [1440, '1440p'], [1080, '1080p'], [720, '720p']].map(([v, l]) => opt(v, l, s.outputHeight)).join('')}</select></label>
        <label class="field">Qualité<select id="bitrateMbps">${[[10, 'Légère, 10 Mb/s'], [20, 'Bonne, 20 Mb/s'], [35, 'Très bonne, 35 Mb/s'], [50, 'Maximale, 50 Mb/s']].map(([v, l]) => opt(v, l, s.bitrateMbps)).join('')}</select></label>
        <label class="field">Encodeur<select id="encoder">${opt('auto', encName.auto, s.encoder)}${encoders.filter((e) => e !== 'auto').map((e) => opt(e, encName[e] || e, s.encoder)).join('')}</select><small>Ta carte graphique encode la vidéo sans ralentir ton jeu.</small></label>
        <label class="field">Capture<select id="captureMethod">${opt('ddagrab', 'Rapide (Windows 10 et 11)', s.captureMethod)}${opt('gdigrab', 'Compatible', s.captureMethod)}</select></label>
        <label class="field">Écran<select id="monitorIndex">${[0, 1, 2].map((n) => opt(n, n === 0 ? 'Écran principal' : `Écran ${n + 1}`, s.monitorIndex)).join('')}</select></label>
        <label class="field">Son du jeu<select id="gameAudioDevice">${opt('__loopback__', 'Son du PC (écouteurs, haut-parleurs)', s.gameAudioDevice)}${opt('', 'Aucun', s.gameAudioDevice)}${devices.map((d) => opt(d, d, s.gameAudioDevice)).join('')}</select><small>« Son du PC » enregistre ce que tu entends dans tes écouteurs, sans rien régler dans Windows.</small></label>
        <label class="field">Ton micro<select id="micDevice">${opt('', 'Aucun', s.micDevice)}${devices.map((d) => opt(d, d, s.micDevice)).join('')}</select><small>Enregistré sur une piste à part, réglable au montage.</small></label>
      </div>
      <label class="field">Démarrage de l'enregistrement<select id="recMode">
        ${opt('game', 'Tout seul quand un jeu se lance', s.autoRecord === false ? 'manual' : s.recordOnlyInGame ? 'game' : 'always')}
        ${opt('manual', 'Seulement quand je clique sur Démarrer', s.autoRecord === false ? 'manual' : s.recordOnlyInGame ? 'game' : 'always')}
        ${opt('always', 'Tout le temps, dès que Fragbox est ouvert', s.autoRecord === false ? 'manual' : s.recordOnlyInGame ? 'game' : 'always')}
      </select><small>Jeux reconnus : ${esc(['Counter-Strike 2', 'Apex', 'Fortnite', 'Hunt', 'Valorant', 'LoL', 'World of Warcraft', 'Roblox', "Garry's Mod", 'Rocket League', 'Overwatch 2'].join(', '))}.</small></label>
      <label class="check"><input type="checkbox" id="clipSound" ${s.clipSound ? 'checked' : ''}> Jouer un son quand un clip est enregistré</label>
      <label class="check"><input type="checkbox" id="autoClipCs2" ${s.autoClipCs2 !== false ? 'checked' : ''}> Clips automatiques dans CS2 : Fragbox clippe tout seul tes séries de kills</label>
      <label class="field">À partir de<select id="autoClipMin">${[1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${(s.autoClipMin || 2) === n ? 'selected' : ''}>${n === 1 ? 'chaque kill' : n === 5 ? 'un ace' : `${n} kills dans la manche`}</option>`).join('')}</select></label>
      <span class="sub">Encodeur utilisé : ${esc(encName[state.rec.encoder] || state.rec.encoder || 'pas encore choisi')}</span>
    </section>
    <section class="section"><h2>Commande vocale</h2>
      <p>Dis « clip ça » pour enregistrer sans lâcher ta souris. La reconnaissance tourne sur ton PC : ta voix n'est jamais envoyée sur internet. Le modèle français (environ 40 Mo) se télécharge à la première activation.</p>
      <label class="check"><input type="checkbox" id="voiceEnabled" ${s.voiceEnabled ? 'checked' : ''}> Activer la commande vocale</label>
      <div class="progress" id="voiceBar" hidden><div></div></div>
    </section>
    <section class="section"><h2>Dossiers</h2>
      <div class="fields"><div class="field">Dossier des clips<input type="text" value="${esc(s.clipsDir)}" readonly><button class="btn small" type="button" data-pick="clipsDir" style="align-self:flex-start">Changer</button></div></div>
    </section>
    <section class="section"><h2>CS2</h2>
      <div class="fields">
        <div class="field">Dossier de CS2<input type="text" value="${esc(s.cs2Path || 'Détection automatique')}" readonly><button class="btn small" type="button" data-pick="cs2Path" style="align-self:flex-start">Choisir</button></div>
      </div>
      <label class="check"><input type="checkbox" id="keepDemos" ${s.keepDemos ? 'checked' : ''}> Garder les démos après le tournage (environ 100 Mo par match)</label>
      <button class="btn small" type="button" data-go="matches" style="align-self:flex-start">Relier le compte Steam</button>
    </section>
    <section class="section" id="share"><h2>Partage</h2>
      <div class="fields">
        <label class="field">Webhook Discord<input type="password" id="discordWebhook" value="${esc(s.discordWebhook)}" placeholder="https://discord.com/api/webhooks/…" autocomplete="off"><small>Paramètres du salon, Intégrations, Webhooks. Les clips de plus de 10 Mo sont réduits automatiquement.</small></label>
        <div class="field">Dossier Google Drive<input type="text" value="${esc(s.driveDir || 'Aucun')}" readonly><button class="btn small" type="button" data-pick="driveDir" style="align-self:flex-start">Choisir</button><small>Le dossier de Google Drive pour ordinateur (15 Go gratuits).</small></div>
      </div>
      <h3 style="font-family:var(--body);font-size:15px">Cloudflare R2, pour un lien public</h3>
      <div class="fields">
        <label class="field">ID du compte<input type="text" id="r2accountId" value="${esc(s.r2.accountId)}" autocomplete="off"></label>
        <label class="field">Bucket<input type="text" id="r2bucket" value="${esc(s.r2.bucket)}"></label>
        <label class="field">Clé d'accès<input type="text" id="r2accessKeyId" value="${esc(s.r2.accessKeyId)}" autocomplete="off"></label>
        <label class="field">Clé secrète<input type="password" id="r2secretAccessKey" value="${esc(s.r2.secretAccessKey)}" autocomplete="off"></label>
        <label class="field">Adresse publique du bucket<input type="text" id="r2publicBaseUrl" value="${esc(s.r2.publicBaseUrl)}" placeholder="https://pub-xxxx.r2.dev"></label>
      </div>
    </section>
    <section class="section"><h2>Application</h2>
      <p>Version ${esc(state.update?.current || '')}. <span id="updateStatus">${esc(updateText(state.update))}</span></p>
      <div class="actions"><button class="btn small" type="button" id="checkUpdate">Chercher une mise à jour</button><button class="btn small" type="button" id="makeShortcut">Remettre l'icône sur le bureau</button></div>
    </section>
    <div class="actions"><button class="btn primary" type="button" id="saveAll">Enregistrer les réglages</button></div>
  </form></div>`;

  bindCommon();
  $$('#accounts [data-qr]').forEach((b) => b.onclick = async () => { await qrBox(); });
  $$('[data-scroll]').forEach((b) => b.onclick = () => document.getElementById(b.dataset.scroll)?.scrollIntoView({ behavior: 'smooth' }));
  $$('#accounts [data-ext]').forEach((x) => x.onclick = (ev) => { ev.preventDefault(); api.call('app:openExternal', x.dataset.ext); });
  const lts = $('#ltSave'); if (lts) lts.onclick = async () => {
    lts.disabled = true; lts.textContent = 'Vérification…';
    try { await api.call('leetify:validate', $('#ltKey').value); state.settings = await api.call('settings:get'); toast('Clé Leetify enregistrée. Import de tes matchs…'); const n = await api.call('leetify:sync'); toast(`Leetify : ${n} match(s) ajouté(s).`); await loadMatches(); }
    catch (e) { toast(e.message, 'err'); }
    viewSettings();
  };
  const ltsy = $('#ltSync'); if (ltsy) ltsy.onclick = async () => { ltsy.disabled = true; ltsy.textContent = 'Import…'; try { const n = await api.call('leetify:sync'); toast(n ? `Leetify : ${n} match(s) ajouté(s) ou complété(s).` : 'Tout est déjà à jour.'); await loadMatches(); } catch (e) { toast(e.message, 'err'); } viewSettings(); };
  const ltf = $('#ltForget'); if (ltf) ltf.onclick = async () => { await api.call('leetify:forget'); state.settings = await api.call('settings:get'); viewSettings(); };
  const out = $('#steamOut'); if (out) out.onclick = async () => {
    if (!(await confirmBox('Déconnecter Steam ?', 'Fragbox ne pourra plus récupérer tes matchs ni tes rangs tant que tu ne te reconnectes pas.', 'Déconnecter'))) return;
    await api.call('accounts:steamLogout'); state.settings = await api.call('settings:get'); state.accounts = null; viewSettings();
  };
  if (!state.accounts || Date.now() - (state.accountsAt || 0) > 60000) {
    api.call('accounts:status').then((a) => { state.accounts = a; state.accountsAt = Date.now(); if (state.view === 'settings' && !document.activeElement?.matches('input, select')) { const y = main.scrollTop; viewSettings(); main.scrollTop = y; } }).catch(() => {});
  }
  const hk = $('#hotkey');
  hk.onkeydown = (e) => {
    e.preventDefault();
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
    const mods = [e.ctrlKey && 'CommandOrControl', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean);
    let key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
    if (key === ' ') key = 'Space';
    hk.value = [...mods, key].join('+');
  };
  $$('[data-pick]').forEach((b) => b.onclick = async () => {
    const v = await act(() => api.call('settings:pickFolder', b.dataset.pick));
    if (v) { state.settings = await api.call('settings:get'); viewSettings(); }
  });
  $('#voiceEnabled').onchange = async (e) => {
    await saveSettings({ voiceEnabled: e.target.checked });
    if (e.target.checked) initVoice(); else stopVoice(setVoiceUi);
  };
  $('#checkUpdate').onclick = async () => { const u = await act(() => api.call('update:check')); if (u) { setUpdateUi(u); $('#updateStatus').textContent = updateText(u); } };
  $('#makeShortcut').onclick = () => act(() => api.call('app:shortcut'), 'Icône Fragbox ajoutée sur ton bureau.');
  $('#saveAll').onclick = async () => {
    const num = (id) => +$(`#${id}`).value;
    await saveSettings({
      hotkey: hk.value, bufferSeconds: num('bufferSeconds'), fps: num('fps'), outputHeight: num('outputHeight'), bitrateMbps: num('bitrateMbps'),
      encoder: $('#encoder').value, captureMethod: $('#captureMethod').value, monitorIndex: num('monitorIndex'),
      gameAudioDevice: $('#gameAudioDevice').value, micDevice: $('#micDevice').value,
      recordOnlyInGame: $('#recMode').value !== 'always', autoRecord: $('#recMode').value !== 'manual', clipSound: $('#clipSound').checked, autoClipCs2: $('#autoClipCs2').checked, autoClipMin: +$('#autoClipMin').value, keepDemos: $('#keepDemos').checked,
      discordWebhook: $('#discordWebhook').value.trim(),
      r2: { accountId: $('#r2accountId').value.trim(), bucket: $('#r2bucket').value.trim(), accessKeyId: $('#r2accessKeyId').value.trim(), secretAccessKey: $('#r2secretAccessKey').value, publicBaseUrl: $('#r2publicBaseUrl').value.trim() }
    }, 'Réglages enregistrés.');
  };

  if (!state.devices) {
    state.devices = await api.call('audio:devices').catch(() => []);
    state.encoders = await api.call('rec:encoders').catch(() => ['libx264']);
    if (state.view === 'settings') viewSettings();
  }
}

async function saveSettings(patch, msg) {
  const s = await act(() => api.call('settings:set', patch), msg);
  if (s) state.settings = s;
  return s;
}

// ---------- Boîtes de dialogue ----------

function confirmBox(title, text, okLabel) {
  const d = $('#dialog');
  d.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2><p>${esc(text)}</p><div class="actions"><button class="btn danger" value="ok">${esc(okLabel)}</button><button class="btn" value="cancel">Annuler</button></div></form>`;
  d.showModal();
  return new Promise((res) => { d.onclose = () => res(d.returnValue === 'ok'); });
}

function guardBox({ domain, lastWrong }) {
  const d = $('#dialog');
  d.innerHTML = `<form method="dialog"><h2>Code Steam Guard</h2>
    <p>${lastWrong ? 'Le code précédent était faux. ' : ''}${domain ? `Entre le code envoyé à l'adresse en ${esc(domain)}.` : "Entre le code affiché dans l'appli Steam du compte bot."}</p>
    <label class="field">Code<input type="text" id="gCode" autocomplete="one-time-code" autofocus></label>
    <div class="actions"><button class="btn primary" value="ok">Valider</button></div></form>`;
  d.showModal();
  d.onclose = () => api.call('cs2:guardReply', $('#gCode')?.value || '');
}

// ---------- Enregistrement et voix ----------

function setRecUi(s) {
  state.rec = s;
  const hotkey = state.settings?.hotkey || 'F8';
  $('#recDot').classList.toggle('on', !!s.recording);
  $('#recTitle').textContent = s.recording ? 'Enregistrement en cours' : s.wanted ? 'Démarrage…' : 'Enregistrement arrêté';
  $('#recSub').textContent = s.recording
    ? `${s.game && state.settings?.recordOnlyInGame && state.settings?.autoRecord !== false ? `Lancé tout seul : ${s.game} est ouvert. ` : s.game ? `${s.game}. ` : ''}Les ${state.settings?.bufferSeconds || 30} dernières secondes sont gardées. Appuie sur ${hotkey} ou dis « clip ça ».`
    : s.error ? s.error.slice(0, 140) : state.settings?.autoRecord === false ? 'Démarre seulement quand tu cliques.' : state.settings?.recordOnlyInGame ? 'Démarre tout seul quand tu lances un jeu.' : 'Arrêté.';
  $('#recToggle').textContent = s.recording || s.wanted ? 'Arrêter' : 'Démarrer';
  $('#clipBtn').disabled = !s.recording;
}

function setVoiceUi(text, mode = '') {
  $('#voiceText').textContent = text;
  $('#voiceLine').className = `voice-line ${mode}`;
}

function beep() {
  if (!state.settings?.clipSound) return;
  try {
    const ctx = new AudioContext();
    [[880, 0], [1320, 0.09]].forEach(([f, t]) => {
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.frequency.value = f; o.type = 'triangle';
      g.gain.setValueAtTime(0.0001, ctx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + t + 0.12);
      o.connect(g).connect(ctx.destination); o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.14);
    });
    setTimeout(() => ctx.close(), 600);
  } catch { /* pas de son */ }
}

async function initVoice() {
  setVoiceUi('Préparation de la commande vocale…');
  try {
    const url = await api.call('voice:model');
    await startVoice({
      url,
      onState: setVoiceUi,
      onCommand: () => api.call('rec:clip', 'voix').catch((e) => toast(e.message, 'err'))
    });
  } catch (e) {
    setVoiceUi('Commande vocale indisponible');
    toast(`Commande vocale : ${e.message}`, 'err');
  }
}


// ---------- Mises à jour ----------

function setUpdateUi(u) {
  state.update = u;
  const card = $('#updateCard'); const btn = $('#updateBtn'); const bar = $('#updateBar');
  const show = ['available', 'downloading', 'ready'].includes(u.status);
  card.hidden = !show;
  if (!show) return;
  bar.hidden = u.status !== 'downloading';
  $('#updateBar > div').style.width = `${Math.round((u.progress || 0) * 100)}%`;
  if (u.status === 'available') {
    $('#updateTitle').textContent = `Version ${u.latest} disponible`;
    $('#updateSub').textContent = u.error ? u.error : `Tu as la version ${u.current}. Un clic suffit, Fragbox redémarre tout seul.`;
    btn.textContent = 'Mettre à jour';
    btn.disabled = false;
  } else if (u.status === 'downloading') {
    $('#updateTitle').textContent = `Téléchargement de la ${u.latest}`;
    $('#updateSub').textContent = `${Math.round((u.progress || 0) * 100)} %`;
    btn.textContent = 'Téléchargement…';
    btn.disabled = true;
  } else {
    $('#updateTitle').textContent = 'Installation…';
    $('#updateSub').textContent = 'Fragbox redémarre sur la nouvelle version.';
    btn.textContent = 'Redémarrer maintenant';
    btn.disabled = false;
  }
  if (state.view === 'settings') { const v = $('#updateStatus'); if (v) v.textContent = updateText(u); }
}

function updateText(u) {
  if (!u) return '';
  return {
    idle: '', checking: 'Recherche d\'une mise à jour…', uptodate: u.error || 'Tu as la dernière version.',
    available: `La version ${u.latest} est disponible.`, downloading: 'Téléchargement en cours…',
    ready: 'Mise à jour prête à installer.', error: `Impossible de vérifier : ${u.error}`
  }[u.status] || '';
}

// Un seul clic : télécharge, puis installe et redémarre dès que c'est prêt.
$('#updateBtn').onclick = async () => {
  const u = state.update || {};
  if (u.status === 'ready') return api.call('update:install');
  const r = await act(() => api.call('update:download'));
  if (r && r.status === 'ready') api.call('update:install');
};
api.on('update:state', setUpdateUi);

// ---------- Données ----------

async function loadClips() { state.clips = await api.call('lib:list'); }
async function loadMatches() { state.matches = await api.call('cs2:matches'); }

api.on('rec:status', setRecUi);
api.on('rec:error', (m) => toast(m, 'err'));
api.on('rec:clipping', () => beep());
api.on('rec:clip', async (c) => {
  toast(`Clip enregistré : ${c.title}`, 'ok');
  await loadClips();
  if (state.view === 'library') viewLibrary(); else renderGames();
});
api.on('lib:item', (it) => {
  const c = state.clips.find((x) => x.file === it.file);
  if (c) Object.assign(c, it);
  if (state.view === 'library' && !document.activeElement?.matches('#search')) viewLibrary();
});
api.on('cs2:log', (m) => {
  state.log = [...state.log, `${new Date().toLocaleTimeString('fr-FR')}  ${m}`].slice(-60);
  const el = $('#log');
  if (el) { el.insertAdjacentHTML('beforeend', `<div>${esc(state.log[state.log.length - 1])}</div>`); el.scrollTop = el.scrollHeight; }
});
api.on('cs2:fetch', (p) => {
  state.fetching = state.fetching || {};
  state.fetching[p.id] = p.text;
  if (state.view === 'matches' && !document.activeElement?.matches('input')) viewMatches();
});
api.on('cs2:matches', (m) => {
  state.matches = m;
  if (state.fetching) for (const id of Object.keys(state.fetching)) if (!m.some((x) => x.id === id && x.remote)) delete state.fetching[id];
  if (state.view === 'matches' && !document.activeElement?.matches('input')) viewMatches();
  if (state.view === 'match' && $('#mvideo')?.paused !== false) { const cur = JSON.stringify(m.find((x) => x.id === state.matchId) || null); if (cur !== state.lastMatchJson) { state.lastMatchJson = cur; viewMatch(); } }
});
api.on('cs2:guard', guardBox);
api.on('progress', ({ job, p }) => {
  const bar = { export: '#exportBar', movie: '#mBar', voice: '#voiceBar' }[job];
  const el = bar && $(`${bar} > div`);
  if (el) { el.parentElement.hidden = false; el.style.width = `${Math.round(p * 100)}%`; }
  if (job === 'voice') setVoiceUi(`Téléchargement du modèle vocal, ${Math.round(p * 100)} %`);
});

$$('.nav-item').forEach((b) => b.onclick = () => go(b.dataset.view, b.dataset.view === 'library' ? { game: null } : {}));
$('#recToggle').onclick = async () => {
  const s = state.rec.recording || state.rec.wanted ? await api.call('rec:stop') : await act(() => api.call('rec:start'));
  if (s) setRecUi(s);
};
$('#clipBtn').onclick = () => api.call('rec:clip', 'touche').catch((e) => toast(e.message, 'err'));

(async function boot() {
  state.settings = await api.call('settings:get');
  saveQueue();
  await Promise.all([loadClips(), loadMatches(), api.call('movie:list').then((m) => { state.movies = m; })]);
  setRecUi(await api.call('rec:status'));
  setUpdateUi(await api.call('update:state'));
  go('library');
  if (state.settings.voiceEnabled) initVoice(); else setVoiceUi('Commande vocale éteinte');
})();

})();
