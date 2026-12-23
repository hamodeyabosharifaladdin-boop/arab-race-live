'use strict';
// Free server-side Arabic TTS (Microsoft Edge neural voices via msedge-tts).
// Lazy-loaded: if the package or the network is unavailable the route answers 503
// and the client falls back to the browser Web Speech API automatically.

const VOICES = {
  'ar-SA-HamedNeural': { label: 'حامد (سعودي)', gender: 'male' },
  'ar-EG-ShakirNeural': { label: 'شاكر (مصري)', gender: 'male' },
  'ar-SA-ZariyahNeural': { label: 'زارية (سعودية)', gender: 'female' },
  'ar-EG-SalmaNeural': { label: 'سلمى (مصرية)', gender: 'female' },
};
const DEFAULT_VOICE = 'ar-SA-HamedNeural';
const MAX_TEXT = 220;
const CACHE_MAX = 60;           // cached mp3 clips (LRU)
const CACHE_BYTES_MAX = 12e6;   // ~12MB total
const TIMEOUT_MS = 9000;
const PER_IP_PER_MIN = 40;
const MAX_CONCURRENT = 2;

const cache = new Map();        // key -> Buffer
let cacheBytes = 0;
const hits = new Map();         // ip -> [timestamps]
let active = 0;
let lib = null;
let libFailed = false;
let breakerUntil = 0;

function loadLib() {
  if (lib || libFailed) return lib;
  try { lib = require('msedge-tts'); } catch (_) { libFailed = true; }
  return lib;
}

function isValidVoice(v) { return Object.prototype.hasOwnProperty.call(VOICES, v); }

function cleanText(t) {
  return String(t || '').replace(/[<>&]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
}

function rateOf(r) {
  const n = Math.max(0.6, Math.min(1.6, Number(r) || 1));
  const pct = Math.round((n - 1) * 100);
  return `${pct >= 0 ? '+' : ''}${pct}%`;
}

function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
  if (arr.length >= PER_IP_PER_MIN) { hits.set(ip, arr); return true; }
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 500) for (const k of hits.keys()) { if (hits.size <= 250) break; hits.delete(k); }
  return false;
}

function remember(key, buf) {
  cache.set(key, buf);
  cacheBytes += buf.length;
  while (cache.size > CACHE_MAX || cacheBytes > CACHE_BYTES_MAX) {
    const first = cache.keys().next().value;
    cacheBytes -= cache.get(first).length;
    cache.delete(first);
  }
}

function synth(voice, text, rate) {
  return new Promise((resolve, reject) => {
    const L = loadLib();
    if (!L) return reject(new Error('lib-missing'));
    const tts = new L.MsEdgeTTS();
    const chunks = [];
    const timer = setTimeout(() => { try { tts.close(); } catch (_) {} reject(new Error('timeout')); }, TIMEOUT_MS);
    const done = (err, buf) => {
      clearTimeout(timer);
      try { tts.close(); } catch (_) {}
      err ? reject(err) : resolve(buf);
    };
    tts.setMetadata(voice, L.OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3)
      .then(() => {
        const { audioStream } = tts.toStream(text, { rate: rateOf(rate) });
        audioStream.on('data', (c) => chunks.push(c));
        audioStream.on('end', () => done(null, Buffer.concat(chunks)));
        audioStream.on('error', (e) => done(e));
        audioStream.on('close', () => { if (chunks.length) done(null, Buffer.concat(chunks)); });
      })
      .catch((e) => done(e));
  });
}

async function handle(req, res) {
  const voice = isValidVoice(req.query.voice) ? req.query.voice : DEFAULT_VOICE;
  const text = cleanText(req.query.text);
  const rate = req.query.rate;
  if (!text) return res.status(400).json({ ok: false, error: 'no-text' });
  if (Date.now() < breakerUntil) return res.status(503).json({ ok: false, error: 'tts-paused' });
  const key = `${voice}|${rateOf(rate)}|${text}`;
  let buf = cache.get(key);
  if (!buf) {
    if (rateLimited(req.ip || 'x')) return res.status(429).json({ ok: false, error: 'rate' });
    if (active >= MAX_CONCURRENT) return res.status(503).json({ ok: false, error: 'busy' });
    active += 1;
    try {
      buf = await synth(voice, text, rate);
      if (!buf || buf.length < 500) throw new Error('empty');
      remember(key, buf);
    } catch (e) {
      breakerUntil = Date.now() + (e.message === 'lib-missing' ? 3600e3 : 20e3);
      return res.status(503).json({ ok: false, error: 'tts-unavailable' });
    } finally { active -= 1; }
  }
  res.set({ 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=86400', 'Content-Length': buf.length });
  return res.end(buf);
}

module.exports = { VOICES, DEFAULT_VOICE, isValidVoice, handle };
