#!/usr/bin/env node
// TuneYT – backend.
// Pobiera film z YouTube przez yt-dlp do lokalnego cache, liczy waveform (ffmpeg)
// i serwuje plik mp4 z obsługą Range, żeby przeglądarka mogła go odtwarzać i przewijać.
// Zero zależności npm – wystarczy Node >= 18, yt-dlp i ffmpeg.

'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = __dirname;
loadDotEnv(path.join(ROOT, '.env'));

const CFG = {
  port: int(process.env.PORT, 3000),
  host: process.env.HOST || '0.0.0.0',
  cacheDir: path.resolve(ROOT, process.env.CACHE_DIR || 'cache'),
  maxHeight: int(process.env.MAX_HEIGHT, 720),
  maxDuration: int(process.env.MAX_DURATION_SEC, 3 * 3600),
  cacheMaxBytes: Number(process.env.CACHE_MAX_GB || 5) * 1024 ** 3,
  password: process.env.APP_PASSWORD || '',
  ytdlp: process.env.YTDLP_BIN || 'yt-dlp',
  ffmpeg: process.env.FFMPEG_BIN || 'ffmpeg',
  cookies: process.env.YTDLP_COOKIES || '',
  extraArgs: (process.env.YTDLP_EXTRA_ARGS || '').split(' ').filter(Boolean),
  maxJobs: int(process.env.MAX_PARALLEL_DOWNLOADS, 2),
  queueMax: int(process.env.QUEUE_MAX, 30),
  perIpPerHour: int(process.env.DOWNLOADS_PER_IP_PER_HOUR, 15),
  globalPerHour: int(process.env.DOWNLOADS_PER_HOUR, 120),
  trustProxy: process.env.TRUST_PROXY === '1',
};

const PEAKS_PER_SEC = 50;
const PUBLIC_DIR = path.join(ROOT, 'public');
const TMP_DIR = path.join(CFG.cacheDir, 'tmp');
fs.mkdirSync(TMP_DIR, { recursive: true });
// po restarcie w tmp mogą zostać przerwane pobierania
for (const f of fs.readdirSync(TMP_DIR)) fs.rmSync(path.join(TMP_DIR, f), { force: true, recursive: true });

/** id -> { state: queued|downloading|processing|ready|error, progress, part, title, duration, error, proc } */
const jobs = new Map();
/** kolejka id czekających na pobranie */
const queue = [];
/** limity: ip -> [znaczniki czasu nowych pobrań] */
const hits = new Map();
const globalHits = [];
const HOUR = 3600_000;

// ---------------------------------------------------------------- helpers

function int(v, d) { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; }

function loadDotEnv(file) {
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch { /* brak .env – OK */ }
}

function extractVideoId(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  let u;
  try { u = new URL(s); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else {
      const m = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/);
      if (m) id = m[1];
    }
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

const paths = (id) => ({
  video: path.join(CFG.cacheDir, `${id}.mp4`),
  meta: path.join(CFG.cacheDir, `${id}.json`),
});

async function readMeta(id) {
  try {
    const meta = JSON.parse(await fsp.readFile(paths(id).meta, 'utf8'));
    await fsp.access(paths(id).video);
    return meta;
  } catch { return null; }
}

function send(res, code, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  const data = isObj ? JSON.stringify(body) : body;
  res.writeHead(code, {
    'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(data);
}

function readBody(req, limit = 10_000) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function checkAuth(req) {
  if (!CFG.password) return true;
  const h = req.headers.authorization || '';
  const m = h.match(/^Basic (.+)$/);
  if (!m) return false;
  const pass = Buffer.from(m[1], 'base64').toString('utf8').split(':').slice(1).join(':');
  const a = crypto.createHash('sha256').update(pass).digest();
  const b = crypto.createHash('sha256').update(CFG.password).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- download job

function activeJobs() {
  let n = 0;
  for (const j of jobs.values()) if (j.state === 'downloading' || j.state === 'processing') n++;
  return n;
}

function clientIp(req) {
  if (CFG.trustProxy) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (xff.length) return xff[xff.length - 1];
  }
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

function prune(arr, now) { while (arr.length && now - arr[0] > HOUR) arr.shift(); }

/** null = OK, inaczej komunikat dla użytkownika */
function rateLimit(ip) {
  const now = Date.now();
  prune(globalHits, now);
  const mine = hits.get(ip) || [];
  prune(mine, now);
  if (CFG.perIpPerHour && mine.length >= CFG.perIpPerHour) {
    const wait = Math.ceil((HOUR - (now - mine[0])) / 60_000);
    return `Limit nowych filmów na godzinę wyczerpany. Spróbuj za ${wait} min (filmy już wczytane działają od razu).`;
  }
  if (CFG.globalPerHour && globalHits.length >= CFG.globalPerHour) {
    return 'Serwer pobrał w tej godzinie już bardzo dużo filmów. Spróbuj za chwilę.';
  }
  mine.push(now); globalHits.push(now);
  hits.set(ip, mine);
  return null;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, arr] of hits) { prune(arr, now); if (!arr.length) hits.delete(ip); }
}, 10 * 60_000).unref();

function enqueue(id) {
  jobs.set(id, { state: 'queued', progress: 0, part: 1, title: '', duration: 0, error: '' });
  queue.push(id);
  pump();
}

function pump() {
  while (queue.length && activeJobs() < CFG.maxJobs) startJob(queue.shift());
}

function startJob(id) {
  const job = jobs.get(id);
  job.state = 'downloading';

  const tmpBase = path.join(TMP_DIR, id);
  const h = CFG.maxHeight;
  // H.264 + AAC w mp4 działa w każdej przeglądarce; dalej fallbacki.
  const format = [
    `bv*[vcodec^=avc1][height<=${h}]+ba[acodec^=mp4a]`,
    `b[ext=mp4][height<=${h}]`,
    `bv*[height<=${h}]+ba`,
    'b',
  ].join('/');

  const args = [
    '--no-playlist', '--newline', '-N', '4', '--progress', '--no-simulate', '--no-part',
    '--match-filter', `duration <= ${CFG.maxDuration} & !is_live`,
    '--print', 'before_dl:META %(duration)s %(title)s',
    '--progress-template', 'download:PROG %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s',
    '-f', format, '-S', 'vcodec:h264,acodec:aac',
    '--merge-output-format', 'mp4',
    '-o', `${tmpBase}.%(ext)s`,
    ...(CFG.cookies ? ['--cookies', CFG.cookies] : []),
    ...CFG.extraArgs,
    '--', `https://www.youtube.com/watch?v=${id}`,
  ];

  const proc = spawn(CFG.ytdlp, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  job.proc = proc;
  let lastPct = 0; let stderrTail = '';

  const onLine = (line) => {
    if (line.startsWith('META ')) {
      const rest = line.slice(5);
      const sp = rest.indexOf(' ');
      job.duration = parseFloat(rest.slice(0, sp)) || 0;
      job.title = rest.slice(sp + 1);
    } else if (line.startsWith('PROG ')) {
      const [done, total, est] = line.slice(5).split(' ').map(Number);
      const t = total || est;
      if (t > 0 && done >= 0) {
        const pct = Math.min(100, (done / t) * 100);
        if (pct + 20 < lastPct) job.part++; // zaczęła się kolejna część (audio po wideo)
        lastPct = pct;
        job.progress = pct;
      }
    } else if (line.trim()) {
      stderrTail = (stderrTail + '\n' + line).slice(-2000);
    }
  };
  lineReader(proc.stdout, onLine);
  lineReader(proc.stderr, onLine);

  proc.on('error', (err) => fail(job, err.code === 'ENOENT' ? `Nie znaleziono ${CFG.ytdlp} – zainstaluj yt-dlp.` : err.message));
  proc.on('close', async (code) => {
    job.proc = null;
    if (job.state === 'error') return;
    if (code !== 0) {
      let msg = (stderrTail.match(/ERROR:.*$/m) || [stderrTail.trim().split('\n').pop() || `yt-dlp zakończył się kodem ${code}`])[0];
      if (/Sign in to confirm/i.test(msg)) msg += ' (YouTube blokuje serwer – patrz README: cookies)';
      return fail(job, msg);
    }
    try {
      const file = await findDownloaded(id);
      if (!file) {
        return fail(job, job.title ? 'Film pominięty (za długi albo transmisja na żywo).' : 'yt-dlp nie zapisał pliku.');
      }
      job.state = 'processing';
      job.progress = 0;
      const { peaks, duration } = await computePeaks(file);
      const p = paths(id);
      await fsp.rename(file, p.video);
      const meta = {
        id,
        title: job.title || id,
        duration: duration || job.duration,
        peaksPerSec: PEAKS_PER_SEC,
        peaks: peaks.toString('base64'),
        added: Date.now(),
      };
      await fsp.writeFile(p.meta, JSON.stringify(meta));
      job.state = 'ready';
      job.progress = 100;
      pump();
      setTimeout(() => jobs.delete(id), 60_000);
      pruneCache().catch((e) => console.error('pruneCache', e));
    } catch (e) {
      fail(job, e.message);
    }
  });
}

function fail(job, msg) {
  job.state = 'error';
  job.error = String(msg).replace(/^ERROR:\s*/, '');
  console.error('job error:', job.error);
  if (job.proc) job.proc.kill('SIGKILL');
  setImmediate(pump);
  for (const [id, j] of jobs) if (j === job) setTimeout(() => jobs.get(id) === job && jobs.delete(id), 30_000);
}

function lineReader(stream, cb) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.search(/[\r\n]/)) >= 0) { cb(buf.slice(0, i)); buf = buf.slice(i + 1); }
  });
  stream.on('end', () => buf && cb(buf));
}

async function findDownloaded(id) {
  const files = await fsp.readdir(TMP_DIR);
  const f = files.find((n) => n === `${id}.mp4`) || files.find((n) => n.startsWith(`${id}.`) && !/\.f\d+\./.test(n));
  if (!f) return null;
  const full = path.join(TMP_DIR, f);
  if (!f.endsWith('.mp4')) {
    // np. webm – przepakuj do mp4 (bez rekodowania, jeśli się da)
    const out = path.join(TMP_DIR, `${id}.remux.mp4`);
    await run(CFG.ffmpeg, ['-v', 'error', '-y', '-i', full, '-c', 'copy', '-movflags', '+faststart', out]);
    await fsp.unlink(full).catch(() => {});
    return out;
  }
  return full;
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`${cmd}: ${err.trim().slice(-500)}`))));
  });
}

// Waveform: mono 8 kHz s16le -> maksimum |amplitudy| w kubełkach 1/50 s -> bajty 0..255
function computePeaks(file) {
  return new Promise((resolve, reject) => {
    const rate = 8000;
    const bucket = rate / PEAKS_PER_SEC;
    const p = spawn(CFG.ffmpeg, ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'],
      { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    let cur = 0; let n = 0; let total = 0; let leftover = null; let err = '';
    p.stdout.on('data', (chunk) => {
      if (leftover) { chunk = Buffer.concat([leftover, chunk]); leftover = null; }
      const len = chunk.length - (chunk.length % 2);
      if (len < chunk.length) leftover = chunk.subarray(len);
      for (let i = 0; i < len; i += 2) {
        const v = Math.abs(chunk.readInt16LE(i));
        if (v > cur) cur = v;
        if (++n === bucket) { out.push(cur); cur = 0; n = 0; }
      }
      total += len / 2;
    });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => reject(e.code === 'ENOENT' ? new Error('Nie znaleziono ffmpeg.') : e));
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error('ffmpeg: ' + err.trim().slice(-300)));
      if (n) out.push(cur);
      // normalizacja do najgłośniejszego miejsca, z lekką kompresją (sqrt) żeby ciche partie były widoczne
      let max = 1;
      for (const x of out) if (x > max) max = x;
      const buf = Buffer.alloc(out.length);
      for (let i = 0; i < out.length; i++) buf[i] = Math.round(Math.sqrt(out[i] / max) * 255);
      resolve({ peaks: buf, duration: total / rate });
    });
  });
}

async function pruneCache() {
  const files = await fsp.readdir(CFG.cacheDir);
  const items = [];
  let total = 0;
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const id = f.slice(0, -5);
    const p = paths(id);
    try {
      const st = await fsp.stat(p.video);
      const mst = await fsp.stat(p.meta);
      total += st.size;
      items.push({ id, size: st.size, used: mst.mtimeMs });
    } catch { /* niekompletny wpis */ }
  }
  items.sort((a, b) => a.used - b.used);
  while (total > CFG.cacheMaxBytes && items.length > 1) {
    const it = items.shift();
    if (jobs.has(it.id)) continue;
    await fsp.unlink(paths(it.id).video).catch(() => {});
    await fsp.unlink(paths(it.id).meta).catch(() => {});
    total -= it.size;
    console.log('cache: usunięto', it.id);
  }
}

// ---------------------------------------------------------------- static / media

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json', '.mp4': 'video/mp4',
};

async function serveFile(req, res, file, { cache = 'no-cache' } = {}) {
  let st;
  try { st = await fsp.stat(file); } catch { return send(res, 404, 'Not found'); }
  if (!st.isFile()) return send(res, 404, 'Not found');
  const type = MIME[path.extname(file)] || 'application/octet-stream';
  const ims = Date.parse(req.headers['if-modified-since'] || '');
  if (!req.headers.range && ims && Math.floor(st.mtimeMs / 1000) * 1000 <= ims) {
    res.writeHead(304, { 'Cache-Control': cache, 'Last-Modified': st.mtime.toUTCString() });
    return res.end();
  }
  const range = req.headers.range && req.headers.range.match(/^bytes=(\d*)-(\d*)$/);
  const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache, 'Last-Modified': st.mtime.toUTCString() };
  if (range) {
    let start = range[1] === '' ? null : Number(range[1]);
    let end = range[2] === '' ? null : Number(range[2]);
    if (start === null) { start = Math.max(0, st.size - end); end = st.size - 1; }
    if (end === null || end >= st.size) end = st.size - 1;
    if (start > end || start >= st.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    res.writeHead(206, { ...base, 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${st.size}` });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { ...base, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  }
}

// ---------------------------------------------------------------- routes

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (!checkAuth(req)) {
    return send(res, 401, 'Wymagane hasło', { 'WWW-Authenticate': 'Basic realm="TuneYT", charset="UTF-8"' });
  }

  if (p === '/api/load' && req.method === 'POST') {
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return send(res, 400, { error: 'Zły JSON' }); }
    const id = extractVideoId(body.url);
    if (!id) return send(res, 400, { error: 'To nie wygląda na link do YouTube.' });
    if (await readMeta(id)) return send(res, 200, { id, state: 'ready' });
    const existing = jobs.get(id);
    if (existing && existing.state !== 'error') return send(res, 200, { id, state: existing.state });
    if (queue.length >= CFG.queueMax) return send(res, 429, { error: 'Kolejka pobierania jest pełna, spróbuj za kilka minut.' });
    const limited = rateLimit(clientIp(req));
    if (limited) return send(res, 429, { error: limited });
    enqueue(id);
    return send(res, 202, { id, state: jobs.get(id).state });
  }

  let m;
  if ((m = p.match(/^\/api\/status\/([A-Za-z0-9_-]{11})$/))) {
    const id = m[1];
    const job = jobs.get(id);
    if (job && job.state !== 'ready') {
      const { proc, ...pub } = job;
      if (job.state === 'queued') pub.position = queue.indexOf(id) + 1;
      return send(res, 200, { id, ...pub });
    }
    const meta = await readMeta(id);
    if (meta) return send(res, 200, { id, state: 'ready', title: meta.title, duration: meta.duration });
    return send(res, 404, { id, state: 'unknown' });
  }

  if ((m = p.match(/^\/api\/meta\/([A-Za-z0-9_-]{11})$/))) {
    const meta = await readMeta(m[1]);
    if (!meta) return send(res, 404, { error: 'Brak w cache' });
    const now = new Date();
    fsp.utimes(paths(m[1]).meta, now, now).catch(() => {}); // „ostatnio używany” dla czyszczenia cache
    return send(res, 200, meta);
  }

  if (p === '/api/library' && process.env.PUBLIC_LIBRARY === '1') {
    const files = (await fsp.readdir(CFG.cacheDir)).filter((f) => f.endsWith('.json'));
    const list = [];
    for (const f of files) {
      try {
        const meta = JSON.parse(await fsp.readFile(path.join(CFG.cacheDir, f), 'utf8'));
        const st = await fsp.stat(path.join(CFG.cacheDir, f));
        list.push({ id: meta.id, title: meta.title, duration: meta.duration, used: st.mtimeMs });
      } catch { /* pomiń */ }
    }
    list.sort((a, b) => b.used - a.used);
    return send(res, 200, list.slice(0, 50));
  }

  if ((m = p.match(/^\/media\/([A-Za-z0-9_-]{11})\.mp4$/))) {
    return serveFile(req, res, paths(m[1]).video, { cache: 'public, max-age=604800' });
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
  const rel = p === '/' ? 'index.html' : decodeURIComponent(p).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden');
  return serveFile(req, res, file);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'Błąd serwera' });
    else res.end();
  });
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${CFG.port} jest zajęty – może aplikacja już działa? Ustaw inny PORT.`);
  else console.error(e);
  process.exit(1);
});

server.listen(CFG.port, CFG.host, () => {
  console.log(`TuneYT: http://${CFG.host}:${CFG.port}  (cache: ${CFG.cacheDir})`);
  if (process.env.OPEN_BROWSER === '1') {
    const url = `http://localhost:${CFG.port}`;
    const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  }
  if (!CFG.password && !['127.0.0.1', 'localhost', '::1'].includes(CFG.host)) console.log('Tryb publiczny (bez hasła). Limity: ' + CFG.perIpPerHour + ' nowych filmów/h na IP, ' + CFG.globalPerHour + '/h łącznie.');
});

module.exports = { extractVideoId };
