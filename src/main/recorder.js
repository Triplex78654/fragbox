// Enregistrement en continu : FFmpeg écrit des morceaux de 2 s en boucle,
// et un clip assemble les derniers morceaux quand tu appuies sur la touche ou dis « clip ça ».
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const ff = require('./ffmpeg');
const settings = require('./settings');
const loopback = require('./loopback');

const SEGMENT = 2; // secondes par morceau

const GAMES = {
  'cs2.exe': 'Counter-Strike 2',
  'r5apex.exe': 'Apex Legends',
  'r5apex_dx12.exe': 'Apex Legends',
  'fortniteclient-win64-shipping.exe': 'Fortnite',
  'huntgame.exe': 'Hunt: Showdown',
  'valorant-win64-shipping.exe': 'Valorant',
  'leagueoflegends.exe': 'League of Legends',
  'wow.exe': 'World of Warcraft',
  'robloxplayerbeta.exe': 'Roblox',
  'gmod.exe': "Garry's Mod",
  'rocketleague.exe': 'Rocket League',
  'overwatch.exe': 'Overwatch 2'
};

class Recorder extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.wanted = false;
    this.encoder = null;
    this.currentGame = null;
    this.failures = 0;
    this.dir = path.join(os.tmpdir(), 'fragbox-buffer');
    this.lastError = '';
  }

  status() {
    return {
      recording: !!this.proc,
      wanted: this.wanted,
      encoder: this.encoder,
      game: this.currentGame,
      error: this.lastError
    };
  }

  async pickEncoder() {
    const s = settings.load();
    if (s.encoder !== 'auto') { this.encoder = s.encoder; return; }
    for (const e of ['h264_nvenc', 'h264_amf', 'h264_qsv']) {
      if (await ff.encoderWorks(e)) { this.encoder = e; return; }
    }
    this.encoder = 'libx264';
  }

  buildArgs(gamePipe) {
    const s = settings.load();
    const fps = s.fps;
    const kbps = Math.round(s.bitrateMbps * 1000);
    const args = ['-hide_banner', '-loglevel', 'warning', '-y'];
    let videoFilter = [];

    if (s.captureMethod === 'ddagrab') {
      args.push('-f', 'lavfi', '-i', `ddagrab=output_idx=${s.monitorIndex}:framerate=${fps}:draw_mouse=1`);
      videoFilter.push('hwdownload', 'format=bgra');
    } else {
      args.push('-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', '1', '-i', 'desktop');
    }

    const audio = [];
    if (gamePipe) audio.push({ pipe: gamePipe });
    else if (s.gameAudioDevice && s.gameAudioDevice !== loopback.LOOPBACK) audio.push(s.gameAudioDevice);
    if (s.micDevice) audio.push(s.micDevice);
    for (const dev of audio) {
      if (dev.pipe) args.push('-f', 'f32le', '-ar', '48000', '-ac', '2', '-thread_queue_size', '1024', '-i', dev.pipe);
      else args.push('-f', 'dshow', '-audio_buffer_size', '50', '-thread_queue_size', '1024', '-i', `audio=${dev}`);
    }

    if (s.outputHeight) videoFilter.push(`scale=-2:${s.outputHeight}`);
    videoFilter.push(this.encoder === 'libx264' ? 'format=yuv420p' : 'format=nv12');
    args.push('-map', '0:v', '-vf', videoFilter.join(','));
    audio.forEach((_, i) => args.push('-map', `${i + 1}:a`));

    args.push('-c:v', this.encoder, '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`, '-g', String(fps), '-keyint_min', String(fps));
    if (this.encoder === 'h264_nvenc') args.push('-preset', 'p4', '-rc', 'cbr', '-forced-idr', '1');
    if (this.encoder === 'h264_amf') args.push('-quality', 'speed', '-rc', 'cbr');
    if (this.encoder === 'h264_qsv') args.push('-preset', 'veryfast');
    if (this.encoder === 'libx264') args.push('-preset', 'ultrafast', '-tune', 'zerolatency');
    if (audio.length) args.push('-c:a', 'aac', '-b:a', '160k', '-ar', '48000');

    const wrap = Math.ceil(s.bufferSeconds / SEGMENT) + 4;
    args.push('-f', 'segment', '-segment_time', String(SEGMENT), '-segment_wrap', String(wrap),
      '-reset_timestamps', '1', '-segment_format', 'mpegts', path.join(this.dir, 'buf%03d.ts'));
    return args;
  }

  async start() {
    this.wanted = true;
    if (this.proc) return;
    if (!this.encoder) await this.pickEncoder();
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.mkdirSync(this.dir, { recursive: true });
    let gamePipe = null;
    if (settings.load().gameAudioDevice === loopback.LOOPBACK) {
      try { gamePipe = await loopback.openPipe(); } catch (e) { this.emit('error', `${e.message} Le clip sera enregistré sans le son du PC.`); }
    }
    if (!this.wanted || this.proc) return;
    const args = this.buildArgs(gamePipe);
    const started = Date.now();
    let log = '';
    this.proc = spawn(ff.ffmpegPath(), args, { windowsHide: true });
    this.proc.stderr.on('data', (d) => { log = (log + d).slice(-4000); });
    this.proc.on('close', (code) => {
      this.proc = null;
      this.emit('status', this.status());
      if (!this.wanted) return;
      // Plantage : on réessaie, et on passe en capture compatible si la capture rapide échoue tout de suite.
      this.lastError = log.trim().split(/\r?\n/).slice(-3).join(' ');
      this.failures += 1;
      const s = settings.load();
      if (Date.now() - started < 5000 && this.failures >= 2) {
        if (s.captureMethod === 'ddagrab') settings.save({ captureMethod: 'gdigrab' });
        else if (this.encoder !== 'libx264') this.encoder = 'libx264';
      }
      if (this.failures < 6) setTimeout(() => this.wanted && this.start(), 3000);
      this.emit('error', `L'enregistrement s'est arrêté (code ${code}). ${this.lastError}`);
    });
    setTimeout(() => { if (this.proc) { this.failures = 0; this.lastError = ''; } }, 8000);
    this.emit('status', this.status());
  }

  stop() {
    this.wanted = false;
    if (!this.proc) return;
    try { this.proc.stdin.write('q'); } catch { /* déjà fermé */ }
    const p = this.proc;
    setTimeout(() => { try { p.kill(); } catch { /* fini */ } }, 1500);
  }

  async restart() {
    this.stop();
    this.encoder = null;
    await new Promise((r) => setTimeout(r, 1800));
    await this.start();
  }

  // Assemble les dernières secondes du tampon en un fichier MP4.
  async saveClip({ seconds, source = 'touche', meta = {} } = {}) {
    const s = settings.load();
    const len = Math.min(seconds || s.bufferSeconds, s.bufferSeconds);
    if (!fs.existsSync(this.dir)) throw new Error("L'enregistrement n'est pas lancé.");
    const parts = fs.readdirSync(this.dir)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => ({ f: path.join(this.dir, f), t: fs.statSync(path.join(this.dir, f)).mtimeMs, size: fs.statSync(path.join(this.dir, f)).size }))
      .filter((p) => p.size > 0)
      .sort((a, b) => a.t - b.t);
    if (!parts.length) throw new Error("Rien n'est encore enregistré : attends quelques secondes.");
    const need = Math.ceil(len / SEGMENT) + 1;
    const pick = parts.slice(-need);

    const stamp = new Date();
    const game = meta.game || this.currentGame || 'Bureau';
    const base = `${game.replace(/[^\w\- ]/g, '').trim() || 'Clip'} ${stamp.toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '-')}`;
    const outDir = path.join(s.clipsDir, game.replace(/[^\w\- ]/g, '').trim() || 'Bureau');
    fs.mkdirSync(outDir, { recursive: true });
    const out = path.join(outDir, `${base}.mp4`);

    // Copie des morceaux avant que FFmpeg ne les réécrive.
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fragbox-clip-'));
    const list = pick.map((p, i) => {
      const copy = path.join(work, `p${i}.ts`);
      fs.copyFileSync(p.f, copy);
      return `file '${copy.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
    }).join('\n');
    const listFile = path.join(work, 'list.txt');
    fs.writeFileSync(listFile, list);
    const joined = path.join(work, 'joined.ts');
    await ff.run(['-f', 'concat', '-safe', '0', '-i', listFile, '-map', '0', '-c', 'copy', joined]);
    await ff.run(['-sseof', `-${len}`, '-i', joined, '-map', '0', '-c', 'copy', '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', out]);
    fs.rmSync(work, { recursive: true, force: true });

    const info = {
      title: meta.title || (source === 'voix' ? 'Clip vocal' : `Clip ${game}`),
      game,
      source,
      createdAt: stamp.toISOString(),
      ...meta
    };
    fs.writeFileSync(out.replace(/\.mp4$/, '.json'), JSON.stringify(info, null, 2));
    this.emit('clip', { file: out, ...info });
    return out;
  }

  // Regarde quel jeu tourne, pour nommer les clips et lancer l'enregistrement tout seul.
  watchGames() {
    const tick = () => {
      execFile('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true }, (err, stdout) => {
        if (err) return;
        const running = String(stdout).toLowerCase();
        let found = null;
        for (const [exe, name] of Object.entries(GAMES)) {
          if (running.includes(`"${exe}"`)) { found = name; break; }
        }
        if (found !== this.currentGame) {
          this.currentGame = found;
          const s = settings.load();
          if (s.recordOnlyInGame && s.autoRecord !== false) {
            if (found) this.start(); else this.stop();
          }
          this.emit('status', this.status());
        }
      });
    };
    tick();
    this.timer = setInterval(tick, 5000);
  }
}

module.exports = new Recorder();
module.exports.GAMES = GAMES;
