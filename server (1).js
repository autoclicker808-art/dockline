import express from 'express';
import { spawn } from 'node:child_process';
import { createWriteStream, promises as fs } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

const app = express();
const HOSTS = /(^|\.)(youtube\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|x\.com|twitter\.com|reddit\.com|vimeo\.com|twitch\.tv|soundcloud\.com|pinterest\.com|dailymotion\.com)$/i;
const QUALITY = ['audio', '2160', '1440', '1080', '720', '480', '360'];
const EXT = /^(mp4|mov|mkv|webm|mp3|m4a|wav|aac|ogg|flac)$/;
const MAX_JOBS = 4;
const YT = ['--js-runtimes', 'node']; // YouTube needs a JS runtime for yt-dlp
const why = r => (r.err.trim().split('\n').filter(Boolean).pop() || '').replace(/^ERROR:\s*/, '').slice(0, 220);
let busy = 0;

const run = (cmd, args) => new Promise(resolve => {
  const p = spawn(cmd, args);
  let out = '', err = '';
  p.stdout.on('data', d => (out += d));
  p.stderr.on('data', d => (err += d));
  p.on('error', e => resolve({ code: 1, out, err: String(e) }));
  p.on('close', code => resolve({ code, out, err }));
});

const okUrl = u => {
  try {
    const x = new URL(u);
    return /^https?:$/.test(x.protocol) && HOSTS.test(x.hostname) ? x.href : null;
  } catch { return null; }
};
const fail = (res, code, error) => res.status(code).json({ error });

// Runs fn in a temp dir with a concurrency cap; cleans up on error.
async function job(res, fn) {
  if (busy >= MAX_JOBS) return fail(res, 429, 'Server is busy. Try again in a moment.');
  busy++;
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'dl-'));
  const clean = () => fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  try { await fn(dir, clean); }
  catch { if (!res.headersSent) fail(res, 500, 'Something went wrong.'); clean(); }
  finally { busy--; }
}

app.get('/api/info', async (req, res) => {
  const url = okUrl(req.query.url);
  if (!url) return fail(res, 400, 'That link is not supported.');
  const r = await run('yt-dlp', ['-J', ...YT, '--no-playlist', '--no-warnings', '--', url]);
  if (r.code) return fail(res, 502, 'Could not read this link: ' + why(r));
  const j = JSON.parse(r.out);
  const heights = [...new Set((j.formats || []).filter(f => f.vcodec && f.vcodec !== 'none' && f.height).map(f => f.height))];
  res.json({
    title: j.title, thumb: j.thumbnail, duration: j.duration, uploader: j.uploader,
    maxHeight: heights.length ? Math.max(...heights) : 0,
  });
});

app.get('/api/download', (req, res) => {
  const url = okUrl(req.query.url);
  const q = String(req.query.q);
  if (!url || !QUALITY.includes(q)) return fail(res, 400, 'That link is not supported.');
  job(res, async (dir, clean) => {
    const base = ['--no-playlist', '--no-warnings', '--restrict-filenames', '--concurrent-fragments', '8',
      '-o', path.join(dir, '%(title).60B.%(ext)s')];
    const fmt = q === 'audio'
      ? ['-f', 'bestaudio', '-x', '--audio-format', 'mp3', '--audio-quality', '0']
      : ['-f', `bv*[height<=${q}][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=${q}]+ba/b[height<=${q}]/b`,
         '--merge-output-format', 'mp4'];
    const r = await run('yt-dlp', [...YT, ...base, ...fmt, '--', url]);
    const f = (await fs.readdir(dir))[0];
    if (r.code || !f) { clean(); return fail(res, 502, 'Could not download: ' + why(r)); }
    if (req.query.t) res.cookie('dl' + String(req.query.t).replace(/\W/g, ''), '1', { maxAge: 60000 });
    res.download(path.join(dir, f), () => clean());
  });
});

// Raw upload body -> ffmpeg trim. Stream copy by default (near-instant), re-encode when exact=1.
app.post('/api/cut', (req, res) => {
  const ss = parseFloat(req.query.ss), to = parseFloat(req.query.to);
  const ext = String(req.query.ext).toLowerCase();
  if (!(ss >= 0 && to > ss) || !EXT.test(ext)) return fail(res, 400, 'Invalid trim range or file type.');
  job(res, async (dir, clean) => {
    const inp = path.join(dir, 'in.' + ext), out = path.join(dir, 'cut.' + ext);
    await pipeline(req, createWriteStream(inp));
    if ((await fs.stat(inp)).size > 2e9) { clean(); return fail(res, 413, 'File is too large (2 GB max).'); }
    const mode = req.query.exact === '1'
      ? ['-preset', 'veryfast', '-crf', '20']
      : ['-c', 'copy', '-avoid_negative_ts', 'make_zero'];
    const r = await run('ffmpeg', ['-y', '-ss', String(ss), '-to', String(to), '-i', inp, ...mode, out]);
    if (r.code) { clean(); return fail(res, 422, 'Could not cut this file.'); }
    res.download(out, 'cut.' + ext, () => clean());
  });
});

app.get('/api/ping', (req, res) => res.set('Cache-Control', 'no-store').end('ok'));

const chunk = randomBytes(65536);
app.get('/api/speed/down', (req, res) => {
  let left = Math.min(Math.max(+req.query.mb || 20, 1), 100) * 1048576;
  res.set({ 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': left });
  res.on('close', () => (left = 0));
  const send = () => {
    while (left > 0) {
      const n = Math.min(left, chunk.length);
      left -= n;
      if (!res.write(n === chunk.length ? chunk : chunk.subarray(0, n))) return res.once('drain', send);
    }
    res.end();
  };
  send();
});

app.post('/api/speed/up', (req, res) => {
  let bytes = 0;
  req.on('data', c => (bytes += c.length));
  req.on('end', () => res.set('Cache-Control', 'no-store').json({ bytes }));
});

app.get('/', (req, res) => res.sendFile(path.resolve('index.html')));

// Sites change often; keep yt-dlp fresh.
const update = () => run('yt-dlp', ['-U']);
update();
setInterval(update, 12 * 3600e3);

app.listen(process.env.PORT || 3000, () => console.log('Dockline running'));
