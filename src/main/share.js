// Partage : Discord (webhook), Cloudflare R2 (lien public), dossier Google Drive synchronisé.
const fs = require('fs');
const path = require('path');
const settings = require('./settings');
const editor = require('./editor');
const library = require('./library');

const DISCORD_LIMIT = 10 * 1024 * 1024; // limite d'un webhook sans boost

async function toDiscord(file, message = '') {
  const s = settings.load();
  if (!s.discordWebhook) throw new Error('Ajoute l\'adresse du webhook de ton salon Discord dans Réglages → Partage.');
  let send = file; let temp = null;
  if (fs.statSync(file).size > DISCORD_LIMIT) {
    temp = await editor.shrinkTo(file, DISCORD_LIMIT - 300 * 1024);
    send = temp;
  }
  const meta = library.readMeta(file);
  const form = new FormData();
  form.append('payload_json', JSON.stringify({ content: message || `**${meta.title || 'Nouveau clip'}**${meta.map ? ` sur ${meta.map}` : ''}` }));
  form.append('files[0]', new Blob([fs.readFileSync(send)], { type: 'video/mp4' }), path.basename(file));
  const res = await fetch(s.discordWebhook, { method: 'POST', body: form });
  if (temp) fs.rmSync(temp, { force: true });
  if (!res.ok) throw new Error(`Discord a refusé l'envoi (${res.status}).`);
  library.writeMeta(file, { sharedDiscord: new Date().toISOString() });
  return true;
}

async function toR2(file) {
  const { r2 } = settings.load();
  if (!r2.accountId || !r2.accessKeyId || !r2.secretAccessKey || !r2.bucket) {
    throw new Error('Remplis les accès Cloudflare R2 dans Réglages → Partage.');
  }
  const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${r2.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: r2.accessKeyId, secretAccessKey: r2.secretAccessKey }
  });
  const key = `clips/${Date.now()}-${path.basename(file).replace(/[^\w.\-]/g, '_')}`;
  await client.send(new PutObjectCommand({ Bucket: r2.bucket, Key: key, Body: fs.readFileSync(file), ContentType: 'video/mp4' }));
  const url = r2.publicBaseUrl ? `${r2.publicBaseUrl.replace(/\/$/, '')}/${key}` : key;
  library.writeMeta(file, { link: url });
  return url;
}

async function toDrive(file) {
  const { driveDir } = settings.load();
  if (!driveDir) throw new Error('Choisis ton dossier Google Drive dans Réglages → Partage.');
  const dest = path.join(driveDir, 'Fragbox', path.basename(file));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(file, dest);
  library.writeMeta(file, { drive: dest });
  return dest;
}

module.exports = { toDiscord, toR2, toDrive };
