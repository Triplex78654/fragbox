// Montage : découpe, format vertical, ralenti, texte, son, et frag movies.
const fs = require('fs');
const path = require('path');
const ff = require('./ffmpeg');
const library = require('./library');

const FONT = 'C\\:/Windows/Fonts/arialbd.ttf';
const escText = (t) => String(t).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\u2019").replace(/%/g, '\\%');

function videoCodecArgs(encoder) {
  if (encoder === 'h264_nvenc') return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-cq', '21', '-b:v', '0'];
  if (encoder === 'h264_amf') return ['-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '22'];
  if (encoder === 'h264_qsv') return ['-c:v', 'h264_qsv', '-global_quality', '22'];
  return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20'];
}

function uniqueName(dir, base) {
  let out = path.join(dir, `${base}.mp4`);
  for (let i = 2; fs.existsSync(out); i++) out = path.join(dir, `${base} ${i}.mp4`);
  return out;
}

// Exporte une version retouchée d'un clip, à côté de l'original.
async function exportEdit(opts, encoder, onProgress) {
  const { file, start = 0, end, vertical = false, slow = false, text = '', volumes = [] } = opts;
  const meta = library.readMeta(file);
  const tracks = await ff.probeAudioTracks(file);
  const duration = end ? end - start : (await ff.probeDuration(file)) - start;
  const speed = slow ? 0.5 : 1;

  const v = [];
  if (vertical) v.push('crop=ih*9/16:ih', 'scale=1080:1920');
  if (slow) v.push('setpts=2.0*PTS');
  if (text) v.push(`drawtext=fontfile='${FONT}':text='${escText(text)}':fontcolor=white:fontsize=h/14:borderw=4:bordercolor=black@0.7:x=(w-text_w)/2:y=h*0.08`);
  v.push('format=yuv420p');

  const filters = [`[0:v]${v.join(',')}[v]`];
  const map = ['-map', '[v]'];
  if (tracks > 0) {
    const parts = [];
    for (let i = 0; i < tracks; i++) {
      const vol = volumes[i] == null ? 1 : Number(volumes[i]);
      filters.push(`[0:a:${i}]volume=${vol}${slow ? ',atempo=0.5' : ''},aresample=48000[a${i}]`);
      parts.push(`[a${i}]`);
    }
    filters.push(tracks > 1 ? `${parts.join('')}amix=inputs=${tracks}:normalize=0[a]` : `${parts[0]}anull[a]`);
    map.push('-map', '[a]');
  }

  const suffix = [vertical && 'vertical', slow && 'ralenti', 'montage'].filter(Boolean).join(' ');
  const out = uniqueName(path.dirname(file), `${path.basename(file, '.mp4')} (${suffix})`);
  const args = ['-ss', String(start), ...(end ? ['-to', String(end)] : []), '-i', file,
    '-filter_complex', filters.join(';'), ...map, ...videoCodecArgs(encoder), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out];
  await ff.run(args, { onProgress: (t) => onProgress && onProgress(Math.min(1, t / (duration / speed))) });
  library.writeMeta(out, { ...meta, title: `${meta.title || 'Clip'} (${suffix})`, createdAt: new Date().toISOString(), edited: true, duration: duration / speed });
  return out;
}

// Assemble plusieurs clips en un frag movie, avec titre et musique au choix.
async function fragMovie(opts, encoder, onProgress) {
  const { files, title = 'Frag movie', music = '', musicVolume = 0.6, gameVolume = 0.8, vertical = false } = opts;
  if (!files || files.length < 1) throw new Error('Choisis au moins un clip.');
  const W = vertical ? 1080 : 1920; const H = vertical ? 1920 : 1080;
  const inputs = []; const filters = []; let total = 0;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    inputs.push('-i', f);
    const d = await ff.probeDuration(f);
    const tracks = await ff.probeAudioTracks(f);
    total += d;
    const fit = vertical ? `crop=ih*9/16:ih,scale=${W}:${H}` : `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2`;
    filters.push(`[${i}:v]${fit},fps=60,setsar=1,format=yuv420p[v${i}]`);
    if (tracks >= 2) {
      const parts = Array.from({ length: tracks }, (_, t) => `[${i}:a:${t}]`).join('');
      filters.push(`${parts}amix=inputs=${tracks}:normalize=0,volume=${gameVolume},aresample=48000,aformat=channel_layouts=stereo[a${i}]`);
    } else if (tracks === 1) {
      filters.push(`[${i}:a:0]volume=${gameVolume},aresample=48000,aformat=channel_layouts=stereo[a${i}]`);
    } else {
      filters.push(`aevalsrc=0|0:d=${d.toFixed(3)}:s=48000[a${i}]`);
    }
  }
  const pairs = files.map((_, i) => `[v${i}][a${i}]`).join('');
  filters.push(`${pairs}concat=n=${files.length}:v=1:a=1[vc][ac]`);

  let vOut = '[vc]';
  if (title) {
    filters.push(`[vc]drawtext=fontfile='${FONT}':text='${escText(title)}':fontcolor=white:fontsize=h/9:borderw=6:bordercolor=black@0.6:x=(w-text_w)/2:y=(h-text_h)/2:enable='lt(t,2.5)':alpha='if(lt(t,2),1,(2.5-t)/0.5)'[vt]`);
    vOut = '[vt]';
  }
  let aOut = '[ac]';
  if (music) {
    inputs.push('-stream_loop', '-1', '-i', music);
    const mi = files.length;
    filters.push(`[${mi}:a]volume=${musicVolume},aresample=48000,aformat=channel_layouts=stereo,atrim=0:${total.toFixed(3)},afade=t=out:st=${Math.max(0, total - 2).toFixed(3)}:d=2[m]`);
    filters.push('[ac][m]amix=inputs=2:normalize=0:duration=first[am]');
    aOut = '[am]';
  }

  const out = uniqueName(library.frageMoviesDir(), title.replace(/[<>:"/\\|?*]/g, '').trim() || 'Frag movie');
  await ff.run([...inputs, '-filter_complex', filters.join(';'), '-map', vOut, '-map', aOut,
    ...videoCodecArgs(encoder), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out],
  { onProgress: (t) => onProgress && onProgress(Math.min(1, t / total)) });
  library.writeMeta(out, { title, game: 'Frag movie', createdAt: new Date().toISOString(), duration: total, clips: files.length });
  return out;
}

// Réduit une vidéo pour qu'elle passe sous une taille donnée (pour Discord).
async function shrinkTo(file, maxBytes) {
  const d = await ff.probeDuration(file);
  const kbps = Math.max(300, Math.floor((maxBytes * 8 * 0.92) / d / 1000) - 128);
  const tracks = await ff.probeAudioTracks(file);
  const out = path.join(require('os').tmpdir(), `fragbox-discord-${Date.now()}.mp4`);
  const filters = ['[0:v]scale=-2:min(720\\,ih),format=yuv420p[v]'];
  const map = ['-map', '[v]'];
  if (tracks > 0) {
    const parts = Array.from({ length: tracks }, (_, t) => `[0:a:${t}]`).join('');
    filters.push(tracks > 1 ? `${parts}amix=inputs=${tracks}:normalize=0[a]` : `${parts}anull[a]`);
    map.push('-map', '[a]');
  }
  await ff.run(['-i', file, '-filter_complex', filters.join(';'), ...map, '-c:v', 'libx264', '-preset', 'veryfast',
    '-b:v', `${kbps}k`, '-maxrate', `${kbps}k`, '-bufsize', `${kbps * 2}k`, '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', out]);
  return out;
}

module.exports = { exportEdit, fragMovie, shrinkTo };
