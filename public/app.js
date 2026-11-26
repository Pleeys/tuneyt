'use strict';
/* TuneYT – frontend.
 * Tempo:   video.playbackRate + preservesPitch (rozciąganie czasu robi przeglądarka, obraz zostaje zsynchronizowany)
 * Pitch:   dźwięk z <video> idzie przez Web Audio do AudioWorkletu z phase vocoderem (pitch-worklet.js)
 */

const $ = (id) => document.getElementById(id);
const video = $('video');
const els = {
  form: $('loadForm'), url: $('urlInput'), loadBtn: $('loadBtn'),
  status: $('status'), statusText: $('statusText'), statusBar: $('statusBar'),
  player: $('player'), title: $('title'), bigPlay: $('bigPlay'),
  tempo: $('tempo'), tempoVal: $('tempoVal'), pitch: $('pitch'), pitchVal: $('pitchVal'),
  setA: $('setA'), setB: $('setB'), aTime: $('aTime'), bTime: $('bTime'),
  wave: $('wave'), seek: $('seek'), cur: $('curTime'), dur: $('durTime'),
  play: $('playBtn'), icoPlay: $('icoPlay'), icoPause: $('icoPause'),
  loopBtn: $('loopBtn'), volume: $('volume'),
  library: $('library'), libraryWrap: $('libraryWrap'),
};

const ZOOMS = [3, 6, 12, 24, 48, 0]; // sekundy widoczne na waveformie; 0 = cały utwór
const state = {
  id: null, meta: null, peaks: null, peaksPerSec: 50, duration: 0,
  tempo: 100, pitch: 0, a: null, b: null, loop: false,
  zoomIdx: 2, seeking: false,
};

// ------------------------------------------------------------------ utils

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function fmt(t, withMs = false) {
  if (!Number.isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const base = `${m}:${String(s).padStart(2, '0')}`;
  return withMs ? `${base}.${String(Math.floor((t % 1) * 10))}` : base;
}
function setPct(range) {
  const min = +range.min; const max = +range.max;
  range.style.setProperty('--pct', `${((+range.value - min) / (max - min)) * 100}%`);
}
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
};

// ------------------------------------------------------------------ audio

const audio = { ctx: null, src: null, node: null, gainParam: null, mode: 'none' };

function ensureAudio() {
  if (audio.ctx) { if (audio.ctx.state === 'suspended') audio.ctx.resume(); return; }
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  audio.ctx = new Ctx({ latencyHint: 'interactive' });
  audio.src = audio.ctx.createMediaElementSource(video);
  audio.src.connect(audio.ctx.destination); // do czasu aż pitch-shifter będzie gotowy
  setupPitchNode().catch((e) => console.warn('Pitch shifter niedostępny:', e));
}

async function setupPitchNode() {
  const ctx = audio.ctx;
  let node;
  if (ctx.audioWorklet && window.isSecureContext) {
    await ctx.audioWorklet.addModule('pitch-worklet.js');
    node = new AudioWorkletNode(ctx, 'pitch-shifter', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
    });
    audio.pitchParam = node.parameters.get('pitch');
    audio.mode = 'worklet';
  } else {
    // Fallback dla http:// (AudioWorklet wymaga HTTPS): ten sam algorytm w ScriptProcessorNode.
    const Cls = await loadProcessorClassOnMainThread(ctx.sampleRate);
    const proc = new Cls();
    node = ctx.createScriptProcessor(2048, 2, 2);
    const param = { value: 1 };
    node.onaudioprocess = (e) => {
      const ib = e.inputBuffer; const ob = e.outputBuffer;
      const ins = [ib.getChannelData(0), ib.numberOfChannels > 1 ? ib.getChannelData(1) : ib.getChannelData(0)];
      const outs = [ob.getChannelData(0), ob.getChannelData(1)];
      proc.process([ins], [outs], { pitch: [param.value] });
    };
    audio.pitchParam = param;
    audio.mode = 'script';
  }
  audio.src.disconnect();
  audio.src.connect(node);
  node.connect(ctx.destination);
  audio.node = node;
  applyPitch();
}

function loadProcessorClassOnMainThread(sr) {
  return new Promise((resolve, reject) => {
    window.AudioWorkletProcessor = class {};
    window.sampleRate = sr;
    window.registerProcessor = (_name, cls) => resolve(cls);
    const s = document.createElement('script');
    s.src = 'pitch-worklet.js';
    s.onerror = reject;
    document.head.appendChild(s);
  });
}

function applyPitch() {
  const ratio = Math.pow(2, state.pitch / 12);
  if (!audio.pitchParam) return;
  if (audio.mode === 'worklet') audio.pitchParam.setValueAtTime(ratio, audio.ctx.currentTime);
  else audio.pitchParam.value = ratio;
}

function applyTempo() {
  video.preservesPitch = true;
  video.mozPreservesPitch = true;
  video.webkitPreservesPitch = true;
  video.playbackRate = state.tempo / 100;
  video.defaultPlaybackRate = state.tempo / 100;
}

// ------------------------------------------------------------------ controls

function setTempo(v, save = true) {
  state.tempo = clamp(Math.round(+v || 100), 25, 200);
  els.tempo.value = state.tempo; setPct(els.tempo);
  if (document.activeElement !== els.tempoVal) els.tempoVal.value = state.tempo;
  applyTempo();
  if (save) saveSettings();
}

function setPitch(v, save = true) {
  state.pitch = clamp(Math.round((parseFloat(String(v).replace(',', '.')) || 0) * 100) / 100, -12, 12);
  els.pitch.value = state.pitch; setPct(els.pitch);
  if (document.activeElement !== els.pitchVal) els.pitchVal.value = (state.pitch > 0 ? '+' : '') + state.pitch.toFixed(2);
  applyPitch();
  if (save) saveSettings();
}

function setA(t) {
  state.a = t == null ? null : clamp(t, 0, state.duration);
  if (state.a != null && state.b != null && state.b <= state.a) state.b = null;
  updateLoopUi(); saveSettings();
}
function setB(t) {
  state.b = t == null ? null : clamp(t, 0, state.duration);
  if (state.a != null && state.b != null && state.b <= state.a) {
    [state.a, state.b] = [state.b, state.a];
  }
  if (state.a == null && state.b != null) state.a = 0;
  if (state.a != null && state.b != null) state.loop = true;
  updateLoopUi(); saveSettings();
}
function clearLoop() { state.a = null; state.b = null; state.loop = false; updateLoopUi(); saveSettings(); }
function hasLoop() { return state.a != null && state.b != null && state.b > state.a; }

function updateLoopUi() {
  els.aTime.textContent = state.a == null ? '–' : fmt(state.a, true);
  els.bTime.textContent = state.b == null ? '–' : fmt(state.b, true);
  els.setA.classList.toggle('set', state.a != null);
  els.setB.classList.toggle('set', state.b != null);
  els.loopBtn.classList.toggle('on', state.loop && hasLoop());
}

function saveSettings() {
  if (!state.id) return;
  store.set(`tuneyt:${state.id}`, { tempo: state.tempo, pitch: state.pitch, a: state.a, b: state.b, loop: state.loop });
}

function togglePlay() {
  ensureAudio();
  if (video.paused) {
    if (state.loop && hasLoop() && (video.currentTime >= state.b || video.currentTime < state.a - 0.05)) video.currentTime = state.a;
    video.play().catch((e) => console.warn(e));
  } else video.pause();
}

function seekTo(t) {
  video.currentTime = clamp(t, 0, Math.max(0, state.duration - 0.05));
}

// ------------------------------------------------------------------ loading

let pollTimer = null;

function showStatus(text, pct = null, isError = false) {
  els.status.hidden = false;
  els.status.classList.toggle('error', isError);
  els.statusText.textContent = text;
  els.statusBar.style.width = pct == null ? '0%' : `${pct}%`;
}
function hideStatus() { els.status.hidden = true; }

async function loadUrl(url) {
  clearTimeout(pollTimer);
  els.loadBtn.disabled = true;
  showStatus('Sprawdzam link…', 2);
  try {
    const r = await fetch('api/load', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `Błąd ${r.status}`);
    if (data.state === 'ready') return openVideo(data.id);
    poll(data.id);
  } catch (e) {
    showStatus(e.message, null, true);
    els.loadBtn.disabled = false;
  }
}

async function poll(id) {
  try {
    const r = await fetch(`api/status/${id}`);
    const s = await r.json();
    if (s.state === 'ready') return openVideo(id);
    if (s.state === 'error') throw new Error(s.error || 'Nie udało się pobrać filmu.');
    if (s.state === 'unknown') throw new Error('Zadanie zniknęło – spróbuj jeszcze raz.');
    const what = s.state === 'queued' ? `W kolejce do pobrania (pozycja ${s.position || '?'})…`
      : s.state === 'processing' ? 'Przygotowuję waveform…'
      : `Pobieram na serwer${s.part > 1 ? ' (audio)' : ''}… ${Math.floor(s.progress || 0)}%`;
    const total = s.state === 'processing' ? 97 : ((s.part > 1 ? 70 : 0) + (s.progress || 0) * (s.part > 1 ? 0.25 : 0.7));
    showStatus((s.title ? `„${s.title}” – ` : '') + what, total);
    pollTimer = setTimeout(() => poll(id), s.state === 'queued' ? 2000 : 800);
  } catch (e) {
    showStatus(e.message, null, true);
    els.loadBtn.disabled = false;
  }
}

async function openVideo(id) {
  try {
    showStatus('Wczytuję…', 99);
    const r = await fetch(`api/meta/${id}`);
    if (!r.ok) throw new Error('Nie ma tego filmu w cache.');
    const meta = await r.json();
    state.id = id;
    state.meta = meta;
    state.duration = meta.duration || 0;
    state.peaksPerSec = meta.peaksPerSec || 50;
    const bin = atob(meta.peaks || '');
    state.peaks = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) state.peaks[i] = bin.charCodeAt(i);

    video.pause();
    video.src = `media/${id}.mp4`;
    els.title.textContent = meta.title;
    document.title = `${meta.title} – TuneYT`;
    els.player.hidden = false;
    els.dur.textContent = fmt(state.duration);
    els.seek.max = state.duration || 100;

    const saved = store.get(`tuneyt:${id}`) || {};
    state.a = saved.a ?? null; state.b = saved.b ?? null; state.loop = !!saved.loop;
    setTempo(saved.tempo ?? state.tempo, false);
    setPitch(saved.pitch ?? state.pitch, false);
    updateLoopUi();

    const u = new URL(location.href);
    u.searchParams.set('v', id);
    history.replaceState(null, '', u);
    els.url.value = `https://youtu.be/${id}`;
    hideStatus();
    remember(meta);
    loadLibrary();
    resizeCanvas();
  } catch (e) {
    showStatus(e.message, null, true);
  } finally {
    els.loadBtn.disabled = false;
  }
}

function remember(meta) {
  const list = (store.get('tuneyt:recent') || []).filter((x) => x.id !== meta.id);
  list.unshift({ id: meta.id, title: meta.title, duration: meta.duration });
  store.set('tuneyt:recent', list.slice(0, 30));
}

function loadLibrary() {
  const list = store.get('tuneyt:recent') || [];
  els.library.innerHTML = '';
  for (const it of list) {
    if (!it || !/^[A-Za-z0-9_-]{11}$/.test(it.id)) continue;
    const li = document.createElement('li');
    const b = document.createElement('button');
    const t = document.createElement('span'); t.textContent = it.title || it.id;
    const d = document.createElement('span'); d.textContent = fmt(it.duration);
    b.append(t, d);
    // przez /api/load: jeśli film wypadł z cache serwera, pobierze się ponownie
    b.onclick = () => { loadUrl(`https://youtu.be/${it.id}`); window.scrollTo({ top: 0, behavior: 'smooth' }); };
    li.append(b);
    els.library.append(li);
  }
  els.libraryWrap.hidden = list.length === 0;
}

// ------------------------------------------------------------------ waveform

const cv = els.wave;
const g = cv.getContext('2d');
let W = 0; let H = 0; let DPR = 1;
const colors = {};

function readColors() {
  const cs = getComputedStyle(document.documentElement);
  for (const k of ['wave', 'wave-played', 'loop', 'accent', 'muted']) colors[k] = cs.getPropertyValue(`--${k}`).trim();
}

function resizeCanvas() {
  DPR = window.devicePixelRatio || 1;
  const r = cv.getBoundingClientRect();
  W = Math.max(1, Math.round(r.width * DPR));
  H = Math.max(1, Math.round(r.height * DPR));
  cv.width = W; cv.height = H;
}

function view(t = video.currentTime) {
  const span = ZOOMS[state.zoomIdx];
  if (!span || !state.duration) {
    const pps = W / Math.max(state.duration, 0.001);
    return { start: 0, pps };
  }
  const pps = W / span;
  return { start: t - W / 2 / pps, pps };
}
const timeAtX = (x, v) => v.start + x / v.pps;
const xAtTime = (t, v) => (t - v.start) * v.pps;

function drawWave() {
  if (!W || !state.peaks) return;
  const t = video.currentTime;
  const v = view(t);
  g.clearRect(0, 0, W, H);

  // pętla
  if (state.a != null) {
    const xa = xAtTime(state.a, v);
    const xb = state.b != null ? xAtTime(state.b, v) : xa;
    if (state.b != null) {
      g.fillStyle = colors.loop;
      g.fillRect(xa, 0, xb - xa, H);
    }
    g.fillStyle = colors.accent;
    g.fillRect(Math.round(xa) - DPR / 2, 0, DPR, H);
    if (state.b != null) g.fillRect(Math.round(xb) - DPR / 2, 0, DPR, H);
    g.font = `${11 * DPR}px system-ui, sans-serif`;
    g.fillText('A', xa + 4 * DPR, 14 * DPR);
    if (state.b != null) g.fillText('B', xb + 4 * DPR, 14 * DPR);
  }

  // słupki
  const bar = 2 * DPR; const gap = 1.5 * DPR; const stepPx = bar + gap;
  const mid = H / 2; const maxH = H * 0.42;
  const peaks = state.peaks; const pps = state.peaksPerSec;
  const playX = xAtTime(t, v);
  // wyrównujemy słupki do siatki czasu, żeby nie „pływały” przy przewijaniu
  const secPerBar = stepPx / v.pps;
  const firstBar = Math.floor(v.start / secPerBar);
  const nBars = Math.ceil(W / stepPx) + 2;
  for (let i = 0; i < nBars; i++) {
    const t0 = (firstBar + i) * secPerBar;
    const t1 = t0 + secPerBar;
    if (t1 < 0 || t0 > state.duration) continue;
    let p0 = Math.max(0, Math.floor(t0 * pps));
    const p1 = Math.min(peaks.length, Math.max(p0 + 1, Math.ceil(t1 * pps)));
    let m = 0;
    for (; p0 < p1; p0++) if (peaks[p0] > m) m = peaks[p0];
    const h = Math.max(DPR, (m / 255) * maxH);
    const x = xAtTime(t0, v);
    g.fillStyle = x + bar <= playX ? colors['wave-played'] : colors.wave;
    g.fillRect(x, mid - h, bar, h * 2);
  }

  // głowica
  g.fillStyle = '#fff';
  g.fillRect(Math.round(playX) - DPR, 0, 2 * DPR, H);
}

// interakcja z waveformem
let drag = null;
cv.addEventListener('pointerdown', (e) => {
  if (!state.duration) return;
  cv.setPointerCapture(e.pointerId);
  const x = e.offsetX * DPR;
  const v = view();
  drag = { x0: x, v0: v, t0: video.currentTime, moved: false, select: e.shiftKey, anchor: timeAtX(x, v) };
  if (drag.select) { state.a = clamp(drag.anchor, 0, state.duration); state.b = null; }
});
cv.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const x = e.offsetX * DPR;
  if (Math.abs(x - drag.x0) > 4 * DPR) drag.moved = true;
  if (!drag.moved) return;
  cv.classList.add('dragging');
  if (drag.select) {
    const t = clamp(timeAtX(x, drag.v0), 0, state.duration);
    state.a = Math.min(drag.anchor, t); state.b = Math.max(drag.anchor, t);
    updateLoopUi();
  } else if (ZOOMS[state.zoomIdx]) {
    seekTo(drag.t0 - (x - drag.x0) / drag.v0.pps); // przeciąganie fali jak taśmy
  } else {
    seekTo(timeAtX(x, drag.v0));
  }
});
const endDrag = (e) => {
  if (!drag) return;
  cv.classList.remove('dragging');
  if (drag.select) {
    if (drag.moved && hasLoop()) { state.loop = true; seekTo(state.a); } else { state.a = drag.anchor; state.b = null; }
    updateLoopUi(); saveSettings();
  } else if (!drag.moved && e.type === 'pointerup') {
    seekTo(timeAtX(e.offsetX * DPR, drag.v0));
  }
  drag = null;
};
cv.addEventListener('pointerup', endDrag);
cv.addEventListener('pointercancel', endDrag);
cv.addEventListener('wheel', (e) => {
  if (!state.duration) return;
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) { zoom(e.deltaY > 0 ? 1 : -1); return; }
  const v = view();
  seekTo(video.currentTime + ((e.deltaX || e.deltaY) * DPR) / v.pps);
}, { passive: false });

function zoom(dir) { state.zoomIdx = clamp(state.zoomIdx + dir, 0, ZOOMS.length - 1); }

// ------------------------------------------------------------------ main loop

function frame() {
  const t = video.currentTime;
  if (state.loop && hasLoop() && !video.paused && !drag && t >= state.b) {
    video.currentTime = state.a;
  }
  if (!state.seeking) {
    els.seek.value = t;
    setPct(els.seek);
  }
  els.cur.textContent = fmt(t);
  drawWave();
  requestAnimationFrame(frame);
}

// ------------------------------------------------------------------ events

els.form.addEventListener('submit', (e) => {
  e.preventDefault();
  const url = els.url.value.trim();
  if (url) loadUrl(url);
});
els.url.addEventListener('paste', () => setTimeout(() => {
  const url = els.url.value.trim();
  if (/youtu\.?be/.test(url)) loadUrl(url);
}, 0));

els.tempo.addEventListener('input', () => setTempo(els.tempo.value));
els.pitch.addEventListener('input', () => setPitch(els.pitch.value));
els.tempoVal.addEventListener('change', () => { setTempo(els.tempoVal.value); els.tempoVal.blur(); });
els.pitchVal.addEventListener('change', () => { setPitch(els.pitchVal.value); els.pitchVal.blur(); });
els.tempoVal.addEventListener('blur', () => setTempo(state.tempo, false));
els.pitchVal.addEventListener('blur', () => setPitch(state.pitch, false));
$('tempoReset').onclick = () => setTempo(100);
$('pitchReset').onclick = () => setPitch(0);
document.querySelectorAll('[data-step]').forEach((b) => {
  b.addEventListener('click', () => {
    const [what, d] = b.dataset.step.split(':');
    if (what === 'tempo') setTempo(state.tempo + +d);
    else setPitch(Math.round(state.pitch + +d));
  });
});

els.setA.onclick = () => setA(video.currentTime);
els.setB.onclick = () => setB(video.currentTime);
$('clearLoop').onclick = clearLoop;
els.loopBtn.onclick = () => {
  if (!hasLoop()) return;
  state.loop = !state.loop; updateLoopUi(); saveSettings();
};

$('zoomIn').onclick = () => zoom(-1);
$('zoomOut').onclick = () => zoom(1);

els.play.onclick = togglePlay;
els.bigPlay.onclick = togglePlay;
video.addEventListener('click', togglePlay);
$('back5').onclick = () => seekTo(video.currentTime - 5);
$('fwd5').onclick = () => seekTo(video.currentTime + 5);
$('toStart').onclick = () => seekTo(hasLoop() && state.loop ? state.a : 0);

els.seek.addEventListener('input', () => { state.seeking = true; setPct(els.seek); seekTo(+els.seek.value); });
els.seek.addEventListener('change', () => { state.seeking = false; });

els.volume.addEventListener('input', () => { video.volume = +els.volume.value; setPct(els.volume); store.set('tuneyt:volume', video.volume); });

const syncPlayUi = () => {
  els.icoPlay.toggleAttribute('hidden', !video.paused);
  els.icoPause.toggleAttribute('hidden', video.paused);
  els.bigPlay.hidden = !video.paused;
};
video.addEventListener('play', syncPlayUi);
video.addEventListener('pause', syncPlayUi);
video.addEventListener('ended', () => {
  if (state.loop && hasLoop()) { video.currentTime = state.a; video.play(); }
  syncPlayUi();
});
video.addEventListener('loadedmetadata', () => {
  if (video.duration && Math.abs(video.duration - state.duration) > 0.5) {
    state.duration = video.duration; els.seek.max = video.duration; els.dur.textContent = fmt(video.duration);
  }
  applyTempo();
});
video.addEventListener('ratechange', () => {
  // niektóre przeglądarki resetują playbackRate przy zmianie źródła
  if (Math.abs(video.playbackRate - state.tempo / 100) > 1e-3) applyTempo();
});
video.addEventListener('error', () => {
  if (video.src) showStatus('Przeglądarka nie potrafi odtworzyć tego pliku.', null, true);
});

document.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  if ((tag === 'INPUT' && e.target.type !== 'range') || tag === 'TEXTAREA') return;
  if (!state.id || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === ' ') { e.preventDefault(); togglePlay(); }
  else if (k === 'arrowleft') { e.preventDefault(); seekTo(video.currentTime - 5); }
  else if (k === 'arrowright') { e.preventDefault(); seekTo(video.currentTime + 5); }
  else if (k === 'arrowup') { e.preventDefault(); setTempo(state.tempo + 5); }
  else if (k === 'arrowdown') { e.preventDefault(); setTempo(state.tempo - 5); }
  else if (k === 'a') setA(video.currentTime);
  else if (k === 'b') setB(video.currentTime);
  else if (k === 'l') els.loopBtn.click();
  else if (k === 'home') seekTo(0);
});

window.addEventListener('resize', resizeCanvas);

// ------------------------------------------------------------------ start

readColors();
const vol = store.get('tuneyt:volume');
if (typeof vol === 'number') { video.volume = vol; els.volume.value = vol; }
[els.tempo, els.pitch, els.seek, els.volume].forEach(setPct);
setTempo(100, false);
setPitch(0, false);
syncPlayUi();
loadLibrary();
const startId = new URL(location.href).searchParams.get('v');
if (startId && /^[A-Za-z0-9_-]{11}$/.test(startId)) loadUrl(`https://youtu.be/${startId}`);
requestAnimationFrame(frame);
