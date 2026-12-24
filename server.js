'use strict';

const path = require('path');
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT) || 3000;
const CONTROL_PIN = (process.env.CONTROL_PIN || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const EULER_API_KEY = (process.env.EULER_API_KEY || '').trim();
const DEFAULT_TIKTOK_USERNAME = (
  process.env.DEFAULT_TIKTOK_USERNAME ||
  process.env.TIKTOK_USERNAME ||
  'mhamad.abo.hmied'
).replace(/^@/, '').trim();
const ALLOWED_ORIGIN = (process.env.ALLOWED_ORIGIN || '').trim();

if (!CONTROL_PIN) {
  console.warn('[Security] WARNING: CONTROL_PIN is empty! Control panel & Socket.io mutations are UNPROTECTED. Set CONTROL_PIN in Railway Variables.');
}

// tiktok-live-connector 2.x is an ES module, so it is loaded with dynamic import().
// The "/legacy" entry keeps the old WebcastPushConnection class and flat event objects
// (nickname, uniqueId, comment, giftName, diamondCount...), and supports the Euler Stream `signApiKey` option.
let WebcastPushConnection = null;
let connectorLoadPromise = null;
function loadTikTokConnector() {
  if (WebcastPushConnection) return Promise.resolve(WebcastPushConnection);
  if (!connectorLoadPromise) {
    connectorLoadPromise = import('tiktok-live-connector/legacy')
      .then(async (mod) => {
        WebcastPushConnection = mod.WebcastPushConnection || null;
        if (!EULER_API_KEY) {
          try {
            const cfgMod = mod.RoomIdRouteConfig ? mod : await import('tiktok-live-connector').catch(() => null);
            if (cfgMod && cfgMod.RoomIdRouteConfig) {
              cfgMod.RoomIdRouteConfig.skipFetchRoomIdFromEulerRoute = true;
            }
          } catch (_) {}
        }
        return WebcastPushConnection;
      })
      .catch((err) => {
        connectorLoadPromise = null;
        console.warn('[TikTok] tiktok-live-connector not available — Live connector unavailable:', err?.message || err);
        return null;
      });
  }
  return connectorLoadPromise;
}
loadTikTokConnector();

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: ALLOWED_ORIGIN ? ALLOWED_ORIGIN.split(',').map((s) => s.trim()) : false,
  },
  pingInterval: 15000,
  pingTimeout: 25000,
});

// ---------------------------------------------------------------------------
// Security: Constant-time PIN check, Rate Limiter & Session Tokens
// ---------------------------------------------------------------------------
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const MAX_TOKENS = 20;
const activeTokens = new Map(); // token -> expiresAt

const MAX_FAILED_PIN = 10;
const LOCKOUT_MS = 10 * 60 * 1000; // 10 minutes
const pinAttempts = new Map(); // ip -> { count, lockedUntil }

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getClientIp(req) {
  // 'trust proxy' is set to 1, so Express already derives the real client IP safely.
  // Reading X-Forwarded-For manually would let an attacker spoof it to bypass the PIN lockout.
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function isIpLocked(ip) {
  const rec = pinAttempts.get(ip);
  if (!rec) return false;
  if (rec.lockedUntil && Date.now() < rec.lockedUntil) return true;
  if (rec.lockedUntil && Date.now() >= rec.lockedUntil) {
    pinAttempts.delete(ip);
    return false;
  }
  return false;
}

function recordFailedPin(ip) {
  if (pinAttempts.size > 2000) pinAttempts.clear();
  const rec = pinAttempts.get(ip) || { count: 0, lockedUntil: 0 };
  rec.count += 1;
  if (rec.count >= MAX_FAILED_PIN) {
    rec.lockedUntil = Date.now() + LOCKOUT_MS;
    rec.count = 0;
  }
  pinAttempts.set(ip, rec);
  return rec;
}

function clearFailedPin(ip) {
  pinAttempts.delete(ip);
}

function issueSessionToken() {
  const now = Date.now();
  for (const [tok, exp] of activeTokens.entries()) {
    if (exp <= now) activeTokens.delete(tok);
  }
  while (activeTokens.size >= MAX_TOKENS) {
    const oldest = activeTokens.keys().next().value;
    activeTokens.delete(oldest);
  }
  const token = crypto.randomBytes(24).toString('hex');
  activeTokens.set(token, now + TOKEN_TTL_MS);
  return token;
}

function isValidToken(token) {
  if (!CONTROL_PIN) return true;
  if (!token || typeof token !== 'string') return false;
  const exp = activeTokens.get(token);
  if (!exp) return false;
  if (Date.now() > exp) {
    activeTokens.delete(token);
    return false;
  }
  return true;
}

function extractAuthToken(req) {
  const hdrToken = req.headers['x-control-token'];
  if (hdrToken) return String(hdrToken).trim();
  const authHdr = req.headers.authorization;
  if (typeof authHdr === 'string' && authHdr.startsWith('Bearer ')) {
    return authHdr.slice(7).trim();
  }
  return '';
}

function verifyControlAuth(req, res, next) {
  if (!CONTROL_PIN) return next();
  const token = extractAuthToken(req);
  if (isValidToken(token)) return next();

  const ip = getClientIp(req);
  if (isIpLocked(ip)) {
    return res.status(429).json({ ok: false, error: 'محاولات خاطئة كثيرة — حاول بعد 10 دقائق' });
  }
  const providedPin = String(req.headers['x-control-pin'] || req.body?.pin || '').trim();
  if (providedPin && safeEqual(providedPin, CONTROL_PIN)) {
    clearFailedPin(ip);
    return next();
  }
  if (providedPin) recordFailedPin(ip);
  return res.status(401).json({ ok: false, error: 'غير مصرح — يرجى إدخال رمز الدخول (PIN)' });
}

// ---------------------------------------------------------------------------
// Temporary In-Memory Media Relay (A10 -> Server -> iPad 9, capped at 25 MB)
// ---------------------------------------------------------------------------
const MAX_MEDIA_FILE_BYTES = 25 * 1024 * 1024;
const MAX_MEDIA_TOTAL_BYTES = 60 * 1024 * 1024;
const mediaRelay = new Map();
let mediaRelayBytes = 0;

function evictOldestMediaIfNeeded(neededBytes) {
  while (mediaRelayBytes + neededBytes > MAX_MEDIA_TOTAL_BYTES && mediaRelay.size > 0) {
    const oldestKey = mediaRelay.keys().next().value;
    const oldItem = mediaRelay.get(oldestKey);
    if (oldItem) {
      mediaRelayBytes -= oldItem.size;
      mediaRelay.delete(oldestKey);
    }
  }
}

function safeMimeType(raw) {
  const allowedPrefixes = ['image/', 'audio/', 'video/'];
  const clean = String(raw || '').toLowerCase().split(';')[0].trim();
  if (clean === 'image/svg+xml') return 'image/svg+xml';
  if (allowedPrefixes.some((p) => clean.startsWith(p))) return clean;
  return 'application/octet-stream';
}

function triggerRelayMediaByEvent(triggerType) {
  for (const item of mediaRelay.values()) {
    if (item.trigger === triggerType) {
      io.emit('media:play', {
        id: item.id,
        name: item.name,
        type: item.type,
        url: `/api/media/${encodeURIComponent(item.id)}`,
        durationSec: item.durationSec,
        trigger: item.trigger,
      });
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// 22 Arab Countries Definitions
// ---------------------------------------------------------------------------
const COUNTRIES = [
  { code: 'IRQ', name: 'العراق', flag: '🇮🇶', color: '#E53935', aliases: ['عراق', 'العراق', 'بغداد', 'بصرة', 'البصرة', 'iraq', 'irq', '🇮🇶'] },
  { code: 'KSA', name: 'السعودية', flag: '🇸🇦', color: '#48A828', aliases: ['سعودية', 'السعودية', 'الرياض', 'جدة', 'ksa', 'saudi', '🇸🇦'] },
  { code: 'EGY', name: 'مصر', flag: '🇪🇬', color: '#F5C342', aliases: ['مصر', 'القاهرة', 'الاسكندرية', 'egypt', 'egy', '🇪🇬'] },
  { code: 'UAE', name: 'الإمارات', flag: '🇦🇪', color: '#26A9D2', aliases: ['امارات', 'الإمارات', 'دبي', 'ابوظبي', 'uae', '🇦🇪'] },
  { code: 'QAT', name: 'قطر', flag: '🇶🇦', color: '#8E24AA', aliases: ['قطر', 'الدوحة', 'qatar', 'qat', '🇶🇦'] },
  { code: 'KWT', name: 'الكويت', flag: '🇰🇼', color: '#00897B', aliases: ['كويت', 'الكويت', 'kuwait', 'kwt', '🇰🇼'] },
  { code: 'BHR', name: 'البحرين', flag: '🇧🇭', color: '#D81B60', aliases: ['بحرين', 'البحرين', 'المنامة', 'bahrain', 'bhr', '🇧🇭'] },
  { code: 'OMN', name: 'عمان', flag: '🇴🇲', color: '#EF6C00', aliases: ['سلطنة عمان', 'مسقط', 'عمان', 'oman', 'omn', '🇴🇲'] },
  { code: 'JOR', name: 'الأردن', flag: '🇯🇴', color: '#43A047', aliases: ['اردن', 'الأردن', 'jordan', 'jor', '🇯🇴'] },
  { code: 'PLE', name: 'فلسطين', flag: '🇵🇸', color: '#2E7D32', aliases: ['فلسطين', 'القدس', 'غزة', 'palestine', 'ple', 'ps', '🇵🇸'] },
  { code: 'SYR', name: 'سوريا', flag: '🇸🇾', color: '#C62828', aliases: ['سوريا', 'دمشق', 'حلب', 'syria', 'syr', '🇸🇾'] },
  { code: 'LBN', name: 'لبنان', flag: '🇱🇧', color: '#E91E63', aliases: ['لبنان', 'بيروت', 'lebanon', 'lbn', '🇱🇧'] },
  { code: 'YEM', name: 'اليمن', flag: '🇾🇪', color: '#F4511E', aliases: ['يمن', 'اليمن', 'صنعاء', 'عدن', 'yemen', 'yem', '🇾🇪'] },
  { code: 'MAR', name: 'المغرب', flag: '🇲🇦', color: '#B71C1C', aliases: ['مغرب', 'المغرب', 'الرباط', 'كازا', 'morocco', 'mar', '🇲🇦'] },
  { code: 'DZA', name: 'الجزائر', flag: '🇩🇿', color: '#1B5E20', aliases: ['جزائر', 'الجزائر', 'algeria', 'alg', 'dza', '🇩🇿'] },
  { code: 'TUN', name: 'تونس', flag: '🇹🇳', color: '#D32F2F', aliases: ['تونس', 'tunisia', 'tun', '🇹🇳'] },
  { code: 'LBY', name: 'ليبيا', flag: '🇱🇾', color: '#3949AB', aliases: ['ليبيا', 'طرابلس', 'libya', 'lby', '🇱🇾'] },
  { code: 'SDN', name: 'السودان', flag: '🇸🇩', color: '#00ACC1', aliases: ['سودان', 'السودان', 'الخرطوم', 'sudan', 'sdn', 'SD', '🇸🇩'] },
  { code: 'SOM', name: 'الصومال', flag: '🇸🇴', color: '#1E88E5', aliases: ['صومال', 'الصومال', 'somalia', 'som', '🇸🇴'] },
  { code: 'MRT', name: 'موريتانيا', flag: '🇲🇷', color: '#7CB342', aliases: ['موريتانيا', 'mauritania', 'mrt', '🇲🇷'] },
  { code: 'DJI', name: 'جيبوتي', flag: '🇩🇯', color: '#039BE5', aliases: ['جيبوتي', 'djibouti', 'dji', '🇩🇯'] },
  { code: 'COM', name: 'جزر القمر', flag: '🇰🇲', color: '#FDD835', aliases: ['جزر القمر', 'القمر', 'comoros', 'com', '🇰🇲'] },
];

function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[^\p{L}\p{N}\p{Emoji_Presentation}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const NORMALIZED_COUNTRY_ALIASES = COUNTRIES.map((c) => {
  const aliases = c.aliases.map((a) => normalizeText(a)).filter(Boolean);
  aliases.push(normalizeText(c.code));
  return { country: c, aliases: Array.from(new Set(aliases)) };
});

// Links and domains ("example.com", "www.x.net") must not match country codes such as "com"
const URL_OR_DOMAIN_RE = /(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\b/gi;

function matchCountry(text) {
  if (!text) return null;
  const raw = String(text).replace(URL_OR_DOMAIN_RE, ' ');
  const clean = normalizeText(raw);
  if (!clean) return null;

  for (const c of COUNTRIES) {
    if (c.flag && raw.includes(c.flag)) return c;
  }

  const tokens = clean.split(' ');
  const tokenSet = new Set(tokens);

  for (const { country, aliases } of NORMALIZED_COUNTRY_ALIASES) {
    for (const a of aliases) {
      if (a.includes(' ')) {
        if (` ${clean} `.includes(` ${a} `)) return country;
      } else if (tokenSet.has(a)) {
        return country;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Input validation helpers (settings:update comes from the network)
// ---------------------------------------------------------------------------
function clampNum(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function cleanStr(value, maxLen, fallback = '') {
  if (typeof value !== 'string') return fallback;
  return value.trim().slice(0, maxLen);
}

const ALLOWED_THEMES = ['classic', 'hourglass', 'meadow', 'castle', 'ice'];
const GIFT_EFFECTS = ['boost', 'shield', 'slow_rivals', 'turbo2', 'sound', 'media'];
const GIFT_SFX = ['cheer', 'horn', 'boom', 'coin', 'whoosh'];
const DIST_MIN = 500;
const DIST_MAX = 10000;
const DIST_DEFAULT = 2000;

// Arabic counting noun for countries: 3-10 → دول, 11+ → دولة  (e.g. «22 دولة»)
function countriesPhrase(n) {
  const k = Math.max(0, Math.round(Number(n) || 0));
  if (k === 1) return 'دولة واحدة';
  if (k === 2) return 'دولتان';
  if (k >= 3 && k <= 10) return `${k} دول`;
  return `${k} دولة`;
}
const ALLOWED_LABEL_FORMATS = ['both', 'ar', 'code', 'flag'];
const ALLOWED_PERMISSION_VALUES = ['always', 'once', 'deny'];

function sanitizeAudioPatch(patch) {
  const out = {};
  for (const k of ['sfxEnabled', 'welcomeEnabled', 'musicEnabled', 'ttsEnabled', 'ducking']) {
    if (patch[k] !== undefined) out[k] = Boolean(patch[k]);
  }
  if (patch.volume !== undefined) out.volume = clampNum(patch.volume, 0, 1, 0.85);
  if (patch.sfxMasterOn !== undefined) out.sfxMasterOn = Boolean(patch.sfxMasterOn);
  if (patch.sfxMasterVol !== undefined) out.sfxMasterVol = clampNum(patch.sfxMasterVol, 0, 1, 0.7);
  if (patch.ttsRate !== undefined) out.ttsRate = clampNum(patch.ttsRate, 0.5, 2, 1.05);
  if (patch.ttsPitch !== undefined) out.ttsPitch = clampNum(patch.ttsPitch, 0, 2, 1);
  if (patch.ttsMaxSec !== undefined) out.ttsMaxSec = clampNum(patch.ttsMaxSec, 1, 15, 6);
  if (typeof patch.welcomeTemplate === 'string') out.welcomeTemplate = cleanStr(patch.welcomeTemplate, 120) || 'أهلاً بك يا {name}!';
  if (typeof patch.aiStyle === 'string') out.aiStyle = cleanStr(patch.aiStyle, 20, 'hype');
  if (typeof patch.voiceId === 'string' && ttsLib.isValidVoice(patch.voiceId)) out.voiceId = patch.voiceId;
  if (patch.ttsEngine === 'auto' || patch.ttsEngine === 'server' || patch.ttsEngine === 'browser') out.ttsEngine = patch.ttsEngine;
  if (patch.aiCommentary !== undefined) out.aiCommentary = Boolean(patch.aiCommentary);
  return out;
}

function sanitizeGiftRules(list) {
  return list.slice(0, 40).map((g, i) => ({
    id: cleanStr(g?.id, 40, `g_${i}`) || `g_${i}`,
    name: cleanStr(g?.name, 50, 'هدية') || 'هدية',
    coins: clampNum(g?.coins, 1, 100000, 1),
    boost: clampNum(g?.boost, 1, 500, 5),
    tag: cleanStr(g?.tag, 20),
    icon: cleanStr(g?.icon, 8, '🎁') || '🎁',
    durationSec: clampNum(g?.durationSec, 3, 60, 8),
    match: cleanStr(g?.match, 80),
    effects: Array.isArray(g?.effects)
      ? Array.from(new Set(g.effects.filter((e) => GIFT_EFFECTS.includes(e)))).slice(0, 6)
      : ['boost'],
    sfx: GIFT_SFX.includes(g?.sfx) ? g.sfx : 'cheer',
    mediaId: cleanStr(g?.mediaId, 60),
    modId: /^[a-z0-9_-]{0,40}$/.test(String(g?.modId || '')) ? String(g?.modId || '') : '',
  }));
}

function sanitizeKeywordRules(list) {
  return list.slice(0, 40)
    .map((k) => ({
      word: cleanStr(k?.word, 60),
      reply: cleanStr(k?.reply, 200),
      active: k?.active !== false,
    }))
    .filter((k) => k.word && k.reply);
}

// ---------------------------------------------------------------------------
// Memory-bounded Map helper
// ---------------------------------------------------------------------------
const MAX_TRACKED_USERS = 5000;
function boundedSet(obj, key, value, maxKeys = MAX_TRACKED_USERS) {
  if (!(key in obj)) {
    const keys = Object.keys(obj);
    if (keys.length >= maxKeys) {
      const toRemove = Math.max(1, Math.floor(maxKeys * 0.1));
      for (let i = 0; i < toRemove; i++) delete obj[keys[i]];
    }
  }
  obj[key] = value;
}

// ---------------------------------------------------------------------------
// Application State
// ---------------------------------------------------------------------------
function makeInitialProgress() {
  const progress = {};
  const boosts = {};
  const points = {};
  const topSupporters = {};
  for (const c of COUNTRIES) {
    progress[c.code] = 0;
    boosts[c.code] = 0;
    points[c.code] = 0;
    topSupporters[c.code] = null;
  }
  return { progress, boosts, points, topSupporters };
}

const { createAI } = require('./lib/ai');
const ttsLib = require('./lib/tts');
const aiHelper = createAI({ getApiKey: () => GEMINI_API_KEY });

const initial = makeInitialProgress();

const state = {
  mode: 'idle',
  raceDistanceM: DIST_DEFAULT,
  fxTimers: { shield: {}, turbo2: {}, slow: {} },
  lastSummary: null,
  themeMod: '',
  modFx: { stormUntil: 0, stormFactor: 1, hit: {} },
  roundNumber: 1,
  durationSec: 30,
  elapsedSec: 0,
  autoRestartSec: 10,
  autoRestartAt: null,
  autoRestartEnabled: true,
  archiveEmptyRounds: false,
  turboFinaleSec: 8,
  speedMultiplier: 1.5,
  happyHourActive: false,
  happyHourMultiplier: 2,
  tieBreaker: 'gifts',
  activeCountries: COUNTRIES.map((c) => c.code),
  theme: 'classic',
  carStyle: 'sport',
  labelFormat: 'both',
  showEffects: true,
  cleanFullscreen: false,
  audio: {
    sfxEnabled: true,
    sfxMasterOn: true,
    sfxMasterVol: 0.7,
    welcomeEnabled: true,
    musicEnabled: false,
    ttsEnabled: true,
    volume: 0.85,
    ducking: true,
    ttsRate: 1.05,
    ttsPitch: 1.0,
    ttsMaxSec: 6,
    welcomeTemplate: 'أهلاً بك يا {name} في سباق الدول العربية!',
    aiStyle: 'hype',
    voiceId: 'ar-SA-HamedNeural',
    ttsEngine: 'auto',
    aiCommentary: true,
  },
  goal: {
    title: 'هدف 1000 لايك للجولة الذهبية',
    current: 0,
    target: 1000,
  },
  cooldownSec: 1.0,
  progress: initial.progress,
  boosts: initial.boosts,
  points: initial.points,
  topSupporters: initial.topSupporters,
  championship: {},
  // Null-prototype objects: nicknames like "constructor" or "__proto__" must not hit Object.prototype
  supporters: Object.create(null),
  userTeams: Object.create(null),
  userLastCommentAt: Object.create(null),
  combos: Object.create(null),
  lastWinner: null,
  podium: [],
  hotTicker: 'بانتظار بداية السباق... اكتب اسم دولتك في التعليقات!',
  killSwitch: false,
  permissions: {
    audio: 'always',
    raceRules: 'once',
    resetAll: 'deny',
    aiCommands: 'once',
    modsList: [],
  },
  giftRules: [
    { id: 'rose', name: 'وردة', coins: 1, boost: 4, tag: 'شائع', icon: '🌹', durationSec: 5 },
    { id: 'ice_cream', name: 'آيس كريم', coins: 1, boost: 4, tag: 'شائع', icon: '🍦', durationSec: 5 },
    { id: 'gg', name: 'GG', coins: 1, boost: 4, tag: 'شائع', icon: '🎮', durationSec: 5 },
    { id: 'finger_heart', name: 'قلب باليد', coins: 5, boost: 10, tag: 'متوسط', icon: '🫰', durationSec: 8 },
    { id: 'heart_me', name: 'قلب البث', coins: 10, boost: 14, tag: 'متوسط', icon: '💖', durationSec: 10 },
    { id: 'rosa', name: 'روزا', coins: 10, boost: 14, tag: 'متوسط', icon: '🌷', durationSec: 10 },
    { id: 'doughnut', name: 'دونات', coins: 30, boost: 22, tag: 'قوي', icon: '🍩', durationSec: 15 },
    { id: 'confetti', name: 'قصاصات', coins: 50, boost: 30, tag: 'قوي', icon: '🎉', durationSec: 15 },
    { id: 'sports_car', name: 'سيارة رياضية', coins: 100, boost: 45, tag: 'ناري', icon: '🏎️', durationSec: 20 },
    { id: 'crown', name: 'تاج ملكي', coins: 199, boost: 60, tag: 'ناري', icon: '👑', durationSec: 30 },
    { id: 'lion', name: 'أسد', coins: 500, boost: 90, tag: 'أسطوري', icon: '🦁', durationSec: 45 },
    { id: 'universe', name: 'الكون', coins: 1000, boost: 100, tag: 'أسطوري', icon: '🌌', durationSec: 60 },
  ],
  bannedWords: ['سبام', 'http://', 'https://'],
  vipEntries: [],
  likesMode: 'last_team',
  commentCounts: {},
  lastCommentTextByUser: {},
  chaosConfig: { autoBirdSec: 20, saboteurTop3Only: true, autoModSec: 7 },
  likesPerBoost: 10,
  keywordRules: [
    { word: 'السلام عليكم', reply: 'وعليكم السلام وأهلاً بك في البث!', active: true },
    { word: 'مبروك', reply: 'مبروك للفائز وشكراً لكل من شارك!', active: true },
  ],
  tiktok: {
    username: DEFAULT_TIKTOK_USERNAME,
    status: 'disconnected',
    lastError: '',
    lastCheckedAt: null,
    autoCheck: true,
    viewers: 0,
  },
  devices: {
    ipadCount: 0,
    controlCount: 0,
    ipadConnected: false,
    controlConnected: false,
  },
  liveLog: [],
  auditLog: [],
  sessionArchive: [],
  stats: {
    totalComments: 0,
    totalLikes: 0,
    totalGifts: 0,
    totalCoins: 0,
    totalJoins: 0,
  },
};

let tiktokClient = null;
let raceTimer = null;
let autoRestartTimer = null;
let autoCheckTimer = null;
let autoBurstTimer = null;
let lastTikTokAttemptAt = 0;
let tiktokConsecutiveFails = 0;
let tiktokBackoffMs = 60000;
let tiktokRetryAfterAt = 0;
let lastDecodeWarnAt = 0;
let suppressedDecodeWarns = 0;

function nowTimeStr() {
  return new Date().toLocaleTimeString('ar-IQ', { hour12: false });
}

function isTikTokClientAlive() {
  if (!tiktokClient) return false;
  if (typeof tiktokClient.isConnected === 'boolean') return tiktokClient.isConnected;
  if (typeof tiktokClient.getState === 'function') {
    const st = tiktokClient.getState();
    if (st && typeof st.isConnected === 'boolean') return st.isConnected;
  }
  return state.tiktok.status === 'connected';
}

function pushLog(type, text, meta = {}) {
  const entry = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    type,
    text,
    time: nowTimeStr(),
    meta,
  };
  state.liveLog.unshift(entry);
  if (state.liveLog.length > 30) state.liveLog.pop();
  io.emit('log:event', entry);
}

function pushAudit(actor, action, status = 'allowed') {
  const entry = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    actor,
    action,
    status,
    time: nowTimeStr(),
  };
  state.auditLog.unshift(entry);
  if (state.auditLog.length > 60) state.auditLog.pop();
  io.emit('audit:event', entry);
}

function emitState() {
  io.emit('state:sync', getPublicState());
}

function updateDevicesCount() {
  let ipadCount = 0;
  let controlCount = 0;
  for (const s of io.sockets.sockets.values()) {
    if (s.data?.role === 'ipad') ipadCount++;
    else if (s.data?.role === 'control') controlCount++;
  }
  state.devices = {
    ipadCount,
    controlCount,
    ipadConnected: ipadCount > 0,
    controlConnected: controlCount > 0,
  };
  emitState();
}

function getRelayList() {
  return Array.from(mediaRelay.values()).map((m) => ({
    id: m.id,
    name: m.name,
    type: m.type,
    size: m.size,
    trigger: m.trigger,
    durationSec: m.durationSec,
    url: `/api/media/${encodeURIComponent(m.id)}`,
  }));
}

let carSpritesCache = null;
function getCarSprites() {
  if (carSpritesCache) return carSpritesCache;
  const dir = path.join(__dirname, 'public', 'assets', 'cars');
  try {
    carSpritesCache = fs.readdirSync(dir)
      .filter((f) => /\.(png|webp|gif)$/i.test(f))
      .sort()
      .map((f) => `/assets/cars/${encodeURIComponent(f)}`);
    return carSpritesCache;
  } catch (_) {
    return [];
  }
}

function getPublicState() {
  // The per-user dictionaries can hold thousands of entries and no screen uses them,
  // so they are not sent on every state:sync (keeps the iPad / Galaxy A10 fast).
  const { supporters, userTeams, userLastCommentAt, combos, ...publicState } = state;
  return {
    ...publicState,
    hasPin: Boolean(CONTROL_PIN),
    hasGeminiKey: Boolean(GEMINI_API_KEY),
    hasEulerKey: Boolean(EULER_API_KEY),
    ai: aiHelper.status(),
    ttsVoices: ttsLib.VOICES,
    carSprites: getCarSprites(),
    tiktokConnectorReady: Boolean(WebcastPushConnection),
    countries: COUNTRIES,
    relayMedia: getRelayList(),
  };
}

function fxOn(kind, code) {
  const t = state.fxTimers?.[kind]?.[code];
  return Boolean(t && t > Date.now());
}
function slowedByRival(code) {
  const slow = state.fxTimers?.slow || {};
  const now = Date.now();
  return Object.keys(slow).some((owner) => owner !== code && slow[owner] > now);
}
let lastLeader = null;
let last10Said = false;

async function commentate(kind, ctx = {}, force = false) {
  if (!state.audio.aiCommentary || state.killSwitch) return;
  try {
    const r = await aiHelper.commentary(kind, ctx, { force, style: state.audio.aiStyle });
    if (!r.text) return;
    io.emit('ai:commentary', { text: r.text, kind, source: r.source });
    if (state.audio.ttsEnabled) io.emit('tts:speak', { text: r.text, source: 'commentary' });
  } catch (_) { /* commentary is best-effort */ }
}

function leaderInfo() {
  let best = null;
  for (const code of state.activeCountries) {
    const p = Number(state.progress[code]) || 0;
    if (!best || p > best.p) best = { code, p };
  }
  return best;
}

function advanceCountry(code, baseAmount, actorName = 'متفاعل', source = 'comment', coins = 0) {
  if (!state.activeCountries.includes(code)) return;
  if (state.mode !== 'running') return;

  const isTurboFinale = state.durationSec - state.elapsedSec <= state.turboFinaleSec;
  let multiplier = state.speedMultiplier;
  if (isTurboFinale) multiplier *= 1.8;
  if (state.happyHourActive) multiplier *= state.happyHourMultiplier;

  const now = Date.now();
  const combo = state.combos[code];
  if (combo && combo.expiresAt > now) {
    combo.count = Math.min(5, combo.count + 1);
    combo.expiresAt = now + 5000;
  } else {
    state.combos[code] = { count: 1, expiresAt: now + 5000 };
  }
  const comboBoost = 1 + (state.combos[code].count - 1) * 0.15;

  if (fxOn('turbo2', code)) multiplier *= 2;
  {
    const nowT = Date.now();
    const mf = state.modFx;
    if (mf && mf.stormUntil > nowT) multiplier *= mf.stormFactor;
    const h = mf && mf.hit[code];
    if (h && h.until > nowT) multiplier *= h.factor;
  }
  if (!fxOn('shield', code) && slowedByRival(code)) multiplier *= 0.5;

  // Progress is a 0-100 % of the track. The base tuning is for a 2000 m track, so the
  // gain is scaled by 2000/distance: longer track = slower relative progress.
  const distScale = DIST_DEFAULT / clampNum(state.raceDistanceM, DIST_MIN, DIST_MAX, DIST_DEFAULT);
  const delta = Math.max(distScale, baseAmount * multiplier * comboBoost * distScale);
  state.progress[code] = Math.min(100, Number((state.progress[code] + delta).toFixed(2)));
  state.points[code] = (state.points[code] || 0) + Math.round(delta * 10);
  state.boosts[code] = now + 900;

  const lead = leaderInfo();
  if (lead && lead.p >= 6) {
    if (lastLeader && lastLeader !== lead.code) {
      const lc = COUNTRIES.find((c) => c.code === lead.code);
      commentate('lead', { name: lc?.name });
    }
    lastLeader = lead.code;
  }

  if (actorName) {
    const existing = state.supporters[actorName] || { name: actorName, totalCoins: 0, totalLikes: 0, team: code };
    existing.totalCoins += coins;
    existing.team = code;
    boundedSet(state.supporters, actorName, existing);
    const prevTop = state.topSupporters[code];
    if (!prevTop || prevTop.name === actorName || existing.totalCoins > prevTop.coins) {
      state.topSupporters[code] = { name: actorName, coins: existing.totalCoins };
    }
  }

  const cObj = COUNTRIES.find((c) => c.code === code);
  if (cObj) {
    if (source === 'gift' && coins >= 100) {
      state.hotTicker = `🔥 هدية نارية من ${actorName}! سيارة ${cObj.name} تنطلق بسرعة مضاعفة!`;
    } else if (state.progress[code] >= 80 && state.progress[code] < 100) {
      state.hotTicker = `⚡ ${cObj.name} تقترب من خط النهاية! (${Math.round(state.progress[code])}%)`;
    }
  }

  io.emit('race:boost', {
    code,
    progress: state.progress[code],
    delta,
    actorName,
    source,
    coins,
    combo: state.combos[code].count,
    hotTicker: state.hotTicker,
  });

  if (state.progress[code] >= 100) {
    finishRace(code);
  }
}

function finishRace(forcedWinnerCode = null) {
  if (state.mode === 'finished') return;
  stopTimers();
  state.mode = 'finished';

  const ranked = state.activeCountries
    .map((code) => ({
      code,
      country: COUNTRIES.find((c) => c.code === code),
      progress: Number(state.progress[code]) || 0,
      points: Number(state.points[code]) || 0,
      topSupporter: state.topSupporters[code] || null,
      _tieKey: Math.random(),
    }))
    .sort((a, b) => b.progress - a.progress || b.points - a.points || a._tieKey - b._tieKey)
    .map(({ _tieKey, ...entry }) => entry);

  const maxProgress = ranked.length > 0 ? ranked[0].progress : 0;
  let winnerCode = null;
  let winnerObj = null;
  let isDraw = false;
  let noWinner = false;
  let tiedCodes = [];

  if (forcedWinnerCode) {
    winnerCode = forcedWinnerCode;
    winnerObj = COUNTRIES.find((c) => c.code === winnerCode);
  } else if (maxProgress <= 0) {
    isDraw = true;
    noWinner = true;
  } else {
    const topByProgress = ranked.filter((r) => Math.abs(r.progress - maxProgress) < 1e-6);
    const maxPoints = Math.max(...topByProgress.map((r) => r.points));
    const tiedLeaders = topByProgress.filter((r) => r.points === maxPoints);
    if (tiedLeaders.length > 1) {
      isDraw = true;
      tiedCodes = tiedLeaders.map((r) => r.code);
    } else {
      winnerCode = tiedLeaders[0].code;
      winnerObj = COUNTRIES.find((c) => c.code === winnerCode);
    }
  }

  if (winnerCode) {
    state.championship[winnerCode] = (state.championship[winnerCode] || 0) + 1;
    state.lastWinner = {
      code: winnerCode,
      name: winnerObj ? winnerObj.name : winnerCode,
      flag: winnerObj ? winnerObj.flag : '🏁',
      topSupporter: state.topSupporters[winnerCode] || null,
      isDraw: false,
      noWinner: false,
      round: state.roundNumber,
      time: nowTimeStr(),
    };
    state.podium = ranked.slice(0, 3);
    state.hotTicker = `🏆 فازت ${state.lastWinner.name} بالجولة #${state.roundNumber}!`;
    pushLog('system', `انتهت الجولة #${state.roundNumber} — الفائز: ${state.lastWinner.flag} ${state.lastWinner.name}`);
  } else if (noWinner) {
    state.lastWinner = {
      code: null,
      name: 'تعادل — لا يوجد فائز',
      flag: '🤝',
      topSupporter: null,
      isDraw: true,
      noWinner: true,
      round: state.roundNumber,
      time: nowTimeStr(),
    };
    state.podium = [];
    state.hotTicker = `🤝 الجولة #${state.roundNumber}: تعادل — لا يوجد فائز (لا يوجد تفاعل)`;
    pushLog('system', `انتهت الجولة #${state.roundNumber} — تعادل — لا يوجد فائز`);
  } else {
    const tiedNames = ranked
      .filter((r) => tiedCodes.includes(r.code))
      .map((r) => `${r.country?.flag || ''} ${r.country?.name || r.code}`.trim());
    const drawLabel = tiedNames.length <= 3
      ? `تعادل مشترك: ${tiedNames.join('، ')}`
      : `تعادل مشترك (${countriesPhrase(tiedNames.length)})`;
    state.lastWinner = {
      code: null,
      name: drawLabel,
      flag: '🤝',
      topSupporter: null,
      isDraw: true,
      noWinner: false,
      tiedCodes,
      round: state.roundNumber,
      time: nowTimeStr(),
    };
    state.podium = ranked.slice(0, 3);
    state.hotTicker = `🤝 الجولة #${state.roundNumber}: ${drawLabel}!`;
    pushLog('system', `انتهت الجولة #${state.roundNumber} — ${drawLabel}`);
  }

  if (!noWinner || state.archiveEmptyRounds) {
    state.sessionArchive.unshift({
      round: state.roundNumber,
      winner: state.lastWinner.name,
      winnerCode,
      isDraw,
      noWinner,
      ...(tiedCodes.length ? { tiedCodes } : {}),
      time: state.lastWinner.time,
      podium: state.podium.map((p) => ({ code: p.code, name: p.country?.name, progress: p.progress })),
      stats: { ...state.stats },
    });
    if (state.sessionArchive.length > 25) state.sessionArchive.pop();
  }

  io.emit('race:finished', {
    winner: state.lastWinner,
    podium: state.podium,
    championship: state.championship,
    isDraw,
    noWinner,
    ...(tiedCodes.length ? { tiedCodes } : {}),
  });
  if (winnerCode) {
    triggerRelayMediaByEvent('win');
  }
  emitState();
  announceRoundEnd(ranked, winnerCode, isDraw);

  if (autoRestartTimer) {
    clearTimeout(autoRestartTimer);
    autoRestartTimer = null;
  }
  state.autoRestartAt = null;

  if (state.autoRestartEnabled && !state.killSwitch) {
    const delaySec = Math.max(1, Math.min(10, Number(state.autoRestartSec) || 8));
    state.autoRestartAt = Date.now() + delaySec * 1000;
    state.hotTicker = noWinner
      ? `🤝 تعادل — لا يوجد فائز — إعادة ضبط الجولة خلال ${delaySec} ثوانٍ...`
      : `جولة جديدة تلقائياً خلال ${delaySec} ثوانٍ...`;
    emitState();
    autoRestartTimer = setTimeout(() => {
      autoRestartTimer = null;
      state.autoRestartAt = null;
      if (state.killSwitch) return;
      try {
        const advanceRound = !state.lastWinner?.noWinner || state.archiveEmptyRounds;
        resetRace(advanceRound);
        startRace();
      } catch (err) {
        console.error('[autoRestart] error:', err);
      }
    }, delaySec * 1000);
  }
}

function announceRoundEnd(ranked, winnerCode, isDraw) {
  const w = state.lastWinner || {};
  const second = ranked[1]?.country?.name || '';
  const info = {
    round: state.roundNumber,
    winner: winnerCode ? w.name : '',
    second,
    topSupporter: winnerCode ? (state.topSupporters[winnerCode]?.name || '') : '',
    gifts: state.stats.totalGifts,
    distanceM: state.raceDistanceM,
  };
  commentate(isDraw ? 'draw' : 'win', { name: w.name, round: state.roundNumber }, true);
  aiHelper.summary(info).then((r) => {
    state.lastSummary = { text: r.text, source: r.source, round: state.roundNumber };
    io.emit('ai:summary', state.lastSummary);
    emitState();
  }).catch(() => {});
}

function stopTimers() {
  if (raceTimer) {
    clearInterval(raceTimer);
    raceTimer = null;
  }
  if (autoRestartTimer) {
    clearTimeout(autoRestartTimer);
    autoRestartTimer = null;
  }
  state.autoRestartAt = null;
}


// Fail-safe watchdog: guarantees round transition never stalls past autoRestartAt (max 10s)
const autoRestartWatchdog = setInterval(() => {
  if (
    state.mode === 'finished' &&
    state.autoRestartEnabled &&
    !state.killSwitch &&
    state.autoRestartAt &&
    Date.now() >= state.autoRestartAt
  ) {
    if (autoRestartTimer) {
      clearTimeout(autoRestartTimer);
      autoRestartTimer = null;
    }
    state.autoRestartAt = null;
    const advanceRound = !state.lastWinner?.noWinner || state.archiveEmptyRounds;
    resetRace(advanceRound);
    startRace();
  }
}, 1000);
if (typeof autoRestartWatchdog.unref === 'function') autoRestartWatchdog.unref();

function startRace() {
  if (state.killSwitch) return;
  if (state.mode === 'finished') {
    const advanceRound = !state.lastWinner?.noWinner || state.archiveEmptyRounds;
    resetRace(advanceRound);
  }
  if (state.mode === 'running') return;
  state.mode = 'running';
  lastLeader = null;
  last10Said = false;
  commentate('start', { round: state.roundNumber, name: `${countriesPhrase(state.activeCountries.length)}` }, true);
  pushLog('system', `بدأ السباق! الجولة #${state.roundNumber}`);
  state.hotTicker = `🏁 انطلقت الجولة #${state.roundNumber}! اكتب اسم دولتك لتسريع سيارتك!`;

  raceTimer = setInterval(() => {
    if (state.mode !== 'running') return;
    state.elapsedSec = Number((state.elapsedSec + 0.5).toFixed(1));
    io.emit('race:tick', { elapsedSec: state.elapsedSec, durationSec: state.durationSec, mode: state.mode });
    if (!last10Said && state.durationSec > 14 && state.durationSec - state.elapsedSec <= 10) {
      last10Said = true;
      const l = leaderInfo();
      commentate('last10', { name: COUNTRIES.find((c) => c.code === l?.code)?.name || '' }, true);
    }
    if (state.elapsedSec >= state.durationSec) {
      finishRace();
    }
  }, 500);

  io.emit('race:started', { roundNumber: state.roundNumber });
  emitState();
}

function pauseRace() {
  if (state.mode !== 'running') return;
  state.mode = 'paused';
  stopTimers();
  pushLog('system', 'تم إيقاف السباق مؤقتاً');
  emitState();
}

function resetRace(nextRound = false) {
  stopTimers();
  const fresh = makeInitialProgress();
  state.progress = fresh.progress;
  state.boosts = fresh.boosts;
  state.points = fresh.points;
  state.topSupporters = fresh.topSupporters;
  state.combos = Object.create(null);
  state.fxTimers = { shield: {}, turbo2: {}, slow: {} };
  state.modFx = { stormUntil: 0, stormFactor: 1, hit: {} };
  lastLeader = null;
  state.elapsedSec = 0;
  state.mode = 'idle';
  state.podium = [];
  if (nextRound) state.roundNumber += 1;
  state.hotTicker = `جاهزون للجولة #${state.roundNumber}!`;
  emitState();
}

function resetFullSession() {
  stopTimers();
  const fresh = makeInitialProgress();
  state.progress = fresh.progress;
  state.boosts = fresh.boosts;
  state.points = fresh.points;
  state.topSupporters = fresh.topSupporters;
  state.combos = Object.create(null);
  state.supporters = Object.create(null);
  state.userTeams = Object.create(null);
  state.userLastCommentAt = Object.create(null);
  state.championship = {};
  state.sessionArchive = [];
  state.stats = { totalComments: 0, totalLikes: 0, totalGifts: 0, totalCoins: 0, totalJoins: 0 };
  state.elapsedSec = 0;
  state.roundNumber = 1;
  state.mode = 'idle';
  state.lastWinner = null;
  state.podium = [];
  state.goal.current = 0;
  state.hotTicker = 'تم التصفير الكامل — جاهزون للجولة #1!';
  pushLog('system', 'تم تصفير الجلسة والعودة إلى الجولة #1');
  emitState();
}

// ---------------------------------------------------------------------------
// TikTok Live Event Handling
// ---------------------------------------------------------------------------
function handleIncomingJoin(name) {
  const safeName = String(name || 'متابع').slice(0, 40);
  state.stats.totalJoins += 1;
  const welcomeText = state.audio.welcomeTemplate.replace('{name}', safeName);
  pushLog('join', `دخل ${safeName} إلى البث`, { name: safeName });
  io.emit('live:welcome', { name: safeName, text: welcomeText });
  triggerRelayMediaByEvent('join');
}

function getTop3CodesServer() {
  return [...state.activeCountries]
    .sort((a, b) => Number(state.progress[b] || 0) - Number(state.progress[a] || 0))
    .slice(0, 3);
}

function handleIncomingComment(name, text) {
  const safeName = String(name || 'متابع').slice(0, 40);
  const safeText = String(text || '').trim().slice(0, 200);
  if (!safeText) return;
  // Light spam & banned words filter
  const lowTxt = safeText.toLowerCase();
  if ((state.bannedWords || []).some((w) => w && lowTxt.includes(String(w).toLowerCase()))) return;
  if (state.lastCommentTextByUser && state.lastCommentTextByUser[safeName] === safeText) return;
  if (state.lastCommentTextByUser) boundedSet(state.lastCommentTextByUser, safeName, safeText);

  state.stats.totalComments += 1;
  const now = Date.now();
  const last = state.userLastCommentAt[safeName] || 0;
  if (now - last < Math.max(1, Number(state.cooldownSec) || 5) * 1000) return;
  boundedSet(state.userLastCommentAt, safeName, now);

  // Track Top Commenter MVP
  if (!state.commentCounts) state.commentCounts = {};
  state.commentCounts[safeName] = (state.commentCounts[safeName] || 0) + 1;

  for (const kr of state.keywordRules) {
    if (kr.active && safeText.includes(kr.word)) {
      io.emit('tts:speak', { text: kr.reply, source: 'keyword', word: kr.word });
      break;
    }
  }

  // Round-length-aware dynamic comment boost
  const boostFactor = Math.max(1, Math.min(2.2, (Number(state.durationSec) || 30) / 30));
  const matched = matchCountry(safeText);
  // Keep user team locked once chosen (#16)
  if (matched && !state.userTeams[safeName]) {
    boundedSet(state.userTeams, safeName, matched.code);
  }
  const targetCode = matched ? matched.code : state.userTeams[safeName];

  // Chaos Mod command by comment requires country name/code + command word (#15)
  if (matched) {
    const cmdMap = [
      { words: ['بوكس', 'لكمة'], fx: 'punch_fwd' },
      { words: ['طائر', 'طير'], fx: 'bird_carry' },
      { words: ['درع', 'حماية', 'تيربو'], fx: 'shield' },
      { words: ['قنبلة', 'انفجار'], fx: 'bomb' },
      { words: ['موز', 'موزة'], fx: 'banana' },
      { words: ['فخ', 'حفرة', 'ثلج', 'تجميد'], fx: 'trap' },
      { words: ['يد', 'إرجاع'], fx: 'punch_back' },
    ];
    for (const entry of cmdMap) {
      if (entry.words.some((w) => safeText.includes(w))) {
        io.emit('chaos:trigger', { fxKey: entry.fx, code: matched.code, actor: safeName, source: 'comment' });
        break;
      }
    }
    pushLog('comment', `${safeName}: "${safeText}" → ${matched.flag} ${matched.name}`, { code: matched.code });
    advanceCountry(matched.code, Number((3.2 * boostFactor).toFixed(1)), safeName, 'comment', 0);
  } else {
    pushLog('comment', `${safeName}: "${safeText}"`);
    if (targetCode) advanceCountry(targetCode, Number((1.5 * boostFactor).toFixed(1)), safeName, 'comment', 0);
  }
  io.emit('stats:counters', {
    likes: state.stats.totalLikes || 0,
    comments: state.stats.totalComments || 0,
    shares: state.stats.totalShares || 0,
    follows: state.stats.totalFollows || 0,
    reposts: state.stats.totalReposts || 0,
  });
}

function handleIncomingLike(name, likeCount = 1) {
  const safeName = String(name || 'متابع').slice(0, 40);
  const count = Math.max(1, Math.min(500, Number(likeCount) || 1));
  state.stats.totalLikes += count;
  state.goal.current = Math.min(state.goal.target, state.goal.current + count);
  if (state.goal.current >= state.goal.target) {
    state.goal.current = 0;
    state.hotTicker = '🎉 اكتمل هدف اللايكات! جولة ذهبية + تبديل البيئة + قصاصات + تيربو للكل!';
    state.happyHourActive = true;
    io.emit('goal:celebrate', { reason: 'likes_goal', switchTheme: true });
    for (const code of state.activeCountries) advanceCountry(code, 5, 'هدف الجمهور', 'like', 0);
  }
  // #19: Every 10 likes boosts last/user team or random when likesMode === 'random'
  if (state.likesMode === 'random') {
    const rnd = state.activeCountries[Math.floor(Math.random() * state.activeCountries.length)];
    if (rnd && count >= state.likesPerBoost) advanceCountry(rnd, 1.8, safeName, 'like', 0);
  } else {
    const team = state.userTeams[safeName] || state.activeCountries[state.activeCountries.length - 1];
    if (team && count >= 1) {
      const boosts = Math.max(1, Math.floor(count / Math.max(1, state.likesPerBoost)));
      advanceCountry(team, boosts * 1.4, safeName, 'like', 0);
    }
  }
  io.emit('goal:update', state.goal);
  io.emit('stats:counters', {
    likes: state.stats.totalLikes || 0,
    comments: state.stats.totalComments || 0,
    shares: state.stats.totalShares || 0,
    follows: state.stats.totalFollows || 0,
    reposts: state.stats.totalReposts || 0,
  });
}

function handleIncomingShare(name) {
  const safeName = String(name || 'متابع').slice(0, 40);
  state.stats.totalShares = (state.stats.totalShares || 0) + 1;
  const team = state.userTeams[safeName] || state.activeCountries[Math.floor(Math.random() * state.activeCountries.length)];
  // #21: 10s Shield + bonus every 10 shares
  io.emit('chaos:trigger', { fxKey: 'shield', code: team, actor: safeName, source: 'share', durationSec: 10 });
  if (state.stats.totalShares % 10 === 0) {
    advanceCountry(team, 10, safeName, 'share', 0);
    io.emit('tts:speak', { text: `شكراً ${safeName} على 10 مشاركات! دفعة قوية!`, source: 'share' });
  }
  pushLog('join', `🔁 ${safeName} شارك البث — درع حماية 10ث`, { code: team });
  io.emit('stats:counters', {
    likes: state.stats.totalLikes || 0,
    comments: state.stats.totalComments || 0,
    shares: state.stats.totalShares || 0,
    follows: state.stats.totalFollows || 0,
    reposts: state.stats.totalReposts || 0,
  });
}

function handleIncomingFollow(name) {
  const safeName = String(name || 'متابع').slice(0, 40);
  state.stats.totalFollows = (state.stats.totalFollows || 0) + 1;
  const txt = `أهلاً بمتابعنا الجديد ${safeName}!`;
  io.emit('live:welcome', { name: safeName, text: txt, source: 'follow' });
  io.emit('tts:speak', { text: txt, source: 'follow' });
  pushLog('join', `⭐ متابعة جديدة من ${safeName}`);
  io.emit('stats:counters', {
    likes: state.stats.totalLikes || 0,
    comments: state.stats.totalComments || 0,
    shares: state.stats.totalShares || 0,
    follows: state.stats.totalFollows || 0,
    reposts: state.stats.totalReposts || 0,
  });
}

function handleIncomingRepost(name) {
  const safeName = String(name || 'متابع').slice(0, 40);
  state.stats.totalReposts = (state.stats.totalReposts || 0) + 1;
  const gifts = state.giftRules || [];
  if (gifts.length) {
    const rndGift = gifts[Math.floor(Math.random() * Math.min(6, gifts.length))];
    handleIncomingGift(safeName, rndGift.name, rndGift.coins || 1);
    pushLog('gift', `🔄 إعادة نشر من ${safeName} → هدية مجانية: ${rndGift.name}`);
  }
}

// ---- JSON chaos mods (public/assets/mods/events.json) ------------------------------
const MOD_TYPES = ['team_turbo', 'sandstorm', 'hit_leader', 'shuffle', 'fireworks'];
const modLastRun = new Map();
function loadModEvents() {
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'public', 'assets', 'mods', 'events.json'), 'utf8');
    const j = JSON.parse(raw);
    return Array.isArray(j.events) ? j.events : [];
  } catch (_) { return []; }
}
function runMod(id, actor) {
  const ev = loadModEvents().find((e) => e && e.id === id && MOD_TYPES.includes(e.type));
  if (!ev) return false;
  const now = Date.now();
  if (now - (modLastRun.get(id) || 0) < 2500) return false;   // anti-spam
  modLastRun.set(id, now);
  const dur = clampNum(ev.durationSec, 2, 30, 8);
  const running = state.mode === 'running';
  const info = { id: ev.id, name: cleanStr(ev.name, 40), icon: cleanStr(ev.icon, 8), type: ev.type, durationSec: dur, sfx: cleanStr(ev.sfx, 20), actor: cleanStr(actor, 40) };
  if (ev.type === 'team_turbo' && running) {
    state.activeCountries.forEach((c) => { state.fxTimers.turbo2[c] = now + dur * 1000; });
  } else if (ev.type === 'sandstorm' && running) {
    state.modFx.stormUntil = now + dur * 1000;
    state.modFx.stormFactor = clampNum(ev.factor, 0.3, 1, 0.6);
  } else if (ev.type === 'hit_leader' && running) {
    const l = leaderInfo();
    if (l) { state.modFx.hit[l.code] = { until: now + dur * 1000, factor: clampNum(ev.factor, 0.1, 1, 0.35) }; info.code = l.code; }
  } else if (ev.type === 'shuffle' && running) {
    const maxP = clampNum(ev.maxProgress, 20, 95, 85);
    const pool = state.activeCountries.filter((c) => (Number(state.progress[c]) || 0) < maxP);
    if (pool.length >= 2) {
      const a = pool[Math.floor(Math.random() * pool.length)];
      let b = a;
      while (b === a) b = pool[Math.floor(Math.random() * pool.length)];
      const t = state.progress[a]; state.progress[a] = state.progress[b]; state.progress[b] = t;
      info.codes = [a, b];
    }
  }
  io.emit('mod:fx', info);
  pushLog('system', `${info.icon} مود: ${info.name}${info.actor ? ' — ' + info.actor : ''}`);
  emitState();
  return true;
}

function findGiftRule(giftName) {
  const g = String(giftName || '');
  const low = g.toLowerCase();
  const rules = state.giftRules || [];
  return rules.find((r) => r.name === g || r.id === g)
    || rules.find((r) => String(r.name).toLowerCase() === low || String(r.id).toLowerCase() === low)
    || rules.find((r) => r.match && r.match.split(/[,،|]/).map((x) => x.trim().toLowerCase()).filter(Boolean).includes(low));
}

function applyGiftEffects(rule, team, actor, durSec) {
  const now = Date.now();
  const ms = Math.max(3, Math.min(60, durSec)) * 1000;
  const fx = rule.effects || [];
  if (fx.includes('shield')) {
    state.fxTimers.shield[team] = now + ms;
    io.emit('chaos:trigger', { fxKey: 'shield', code: team, actor, source: 'gift_rule', durationSec: ms / 1000 });
  }
  if (fx.includes('turbo2')) {
    state.fxTimers.turbo2[team] = now + ms;
    io.emit('fx:status', { kind: 'turbo2', code: team, durationSec: ms / 1000, actor });
  }
  if (fx.includes('slow_rivals')) {
    state.fxTimers.slow[team] = now + ms;
    io.emit('fx:status', { kind: 'slow_rivals', code: team, durationSec: ms / 1000, actor });
  }
  if (rule.modId) runMod(rule.modId, actor);
  if (fx.includes('sound')) io.emit('fx:sound', { sfx: rule.sfx || 'cheer', actor });
  if (fx.includes('media') && rule.mediaId) {
    const relay = mediaRelay.get(rule.mediaId);
    if (relay) {
      io.emit('media:play', {
        id: relay.id, name: relay.name, type: relay.type,
        url: `/api/media/${encodeURIComponent(relay.id)}`, durationSec: relay.durationSec, trigger: 'gift',
      });
    }
  }
}

function handleIncomingGift(name, giftName, coins = 1) {
  const safeName = String(name || 'داعم').slice(0, 40);
  const safeGift = String(giftName || 'هدية').slice(0, 50);
  const safeCoins = Math.max(1, Number(coins) || 1);

  state.stats.totalGifts += 1;
  state.stats.totalCoins += safeCoins;

  const rule = findGiftRule(safeGift);
  const ruleFx = Array.isArray(rule?.effects) ? rule.effects : ['boost'];
  const boostPower = rule ? (ruleFx.includes('boost') || !ruleFx.length ? rule.boost : 0) : Math.min(80, Math.max(4, Math.sqrt(safeCoins) * 5));
  const autoDurSec = rule?.durationSec
    ? Math.max(3, Math.min(60, Number(rule.durationSec)))
    : Math.max(5, Math.min(60, Math.round(safeCoins * 0.15 + 5)));
  const team = state.userTeams[safeName] || state.activeCountries[Math.floor(Math.random() * state.activeCountries.length)];
  const cObj = COUNTRIES.find((c) => c.code === team);

  // Special gift automations (#5, #6, #7, #9, #10)
  const customFx = ruleFx.some((e) => e !== 'boost') || Boolean(rule?.modId);
  if (customFx) {
    applyGiftEffects(rule, team, safeName, autoDurSec);
  } else if (safeCoins >= 500 || rule?.id === 'lion' || rule?.id === 'universe') {
    const others = state.activeCountries.filter((c) => c !== team);
    others.slice(0, 6).forEach((oc) => {
      io.emit('chaos:trigger', { fxKey: 'trap', code: oc, actor: safeName, source: 'gift_lion' });
    });
    io.emit('chaos:trigger', { fxKey: 'shield', code: team, actor: safeName, source: 'gift_lion', durationSec: 10 });
  } else if (safeCoins >= 100 || rule?.id === 'sports_car' || rule?.id === 'crown') {
    io.emit('chaos:trigger', { fxKey: 'shield', code: team, actor: safeName, source: 'gift_car', durationSec: 10 });
    io.emit('chaos:trigger', { fxKey: 'bomb', code: getTop3CodesServer().find((x) => x !== team) || team, actor: safeName, source: 'gift_car' });
  } else if (safeCoins <= 5) {
    const pool = ['punch_fwd', 'shield', 'bomb', 'banana', 'trap', 'punch_back'];
    const fxKey = pool[Math.floor(Math.random() * pool.length)];
    const top3 = getTop3CodesServer();
    const target = (['bomb', 'banana', 'trap', 'punch_back'].includes(fxKey) && state.chaosConfig?.saboteurTop3Only && top3.length)
      ? top3[Math.floor(Math.random() * top3.length)]
      : team;
    io.emit('chaos:trigger', { fxKey, code: target, actor: safeName, source: 'gift_small' });
  }

  pushLog('gift', `${safeName} أرسل ${safeGift} (${safeCoins} عملة) → ${cObj ? cObj.flag + ' ' + cObj.name : team}`, { coins: safeCoins, giftName: safeGift, code: team });
  io.emit('live:gift', {
    name: safeName,
    giftName: safeGift,
    coins: safeCoins,
    code: team,
    countryName: cObj?.name,
    flag: cObj?.flag,
    icon: rule?.icon || '🎁',
    durationSec: autoDurSec,
    cardDurationSec: 3,
  });
  io.emit('tts:speak', { text: `شكراً يا ${safeName} على ${safeGift} لـ ${cObj?.name || 'فريقك'}`, source: 'gift' });
  triggerRelayMediaByEvent('gift');
  if (safeCoins >= 100) commentate('gift', { actor: safeName, name: cObj?.name, coins: safeCoins });
  if (boostPower > 0) advanceCountry(team, boostPower, safeName, 'gift', safeCoins);
}

function translateTikTokError(raw) {
  const msg = String(raw || '').trim();
  const low = msg.toLowerCase();
  if (!msg) return 'البث مغلق حالياً أو تعذّر الوصول للحساب';
  if (low.includes("isn't online") || low.includes('not online') || low.includes('live has ended')) {
    return 'الحساب غير فاتح بثاً مباشراً الآن';
  }
  if (low.includes('timeout') || low.includes('انتهت مهلة')) {
    return 'انتهت مهلة الاتصال بتيك توك — جاري إعادة المحاولة';
  }
  if (low.includes('rate limit') || low.includes('429')) {
    return 'تجاوز حد الطلبات مؤقتاً — انتظر قليلاً';
  }
  if (low.includes('401') || low.includes('403') || low.includes('invalid api key') || low.includes('signapi')) {
    return 'تحقق من مفتاح EULER_API_KEY على Railway';
  }
  if (low.includes('enotfound') || low.includes('network') || low.includes('econnreset')) {
    return 'مشكلة مؤقتة في الشبكة — جاري إعادة المحاولة';
  }
  return msg.slice(0, 220);
}

async function connectTikTok(rawUsername, forceReconnect = false) {
  const username = String(rawUsername || state.tiktok.username || '').replace(/^@/, '').trim();
  if (!username) {
    state.tiktok.status = 'error';
    state.tiktok.lastError = 'يرجى إدخال اسم مستخدم تيك توك أولاً';
    emitState();
    return;
  }

  if (state.tiktok.status === 'connecting') return;
  if (!forceReconnect && isTikTokClientAlive() && state.tiktok.username === username) {
    state.tiktok.status = 'connected';
    state.tiktok.lastCheckedAt = nowTimeStr();
    io.emit('tiktok:status', state.tiktok);
    return;
  }

  if (forceReconnect) {
    tiktokConsecutiveFails = 0;
    tiktokBackoffMs = 60000;
    tiktokRetryAfterAt = 0;
  }
  state.tiktok.username = username;
  state.tiktok.lastCheckedAt = nowTimeStr();
  lastTikTokAttemptAt = Date.now();

  await loadTikTokConnector();
  if (!WebcastPushConnection) {
    state.tiktok.status = 'error';
    state.tiktok.lastError = 'حزمة tiktok-live-connector غير مثبتة أو لا تعمل — استخدم وضع التجربة مؤقتاً';
    emitState();
    return;
  }

  disconnectTikTok();
  state.tiktok.status = 'connecting';
  state.tiktok.lastError = '';
  emitState();

  try {
    const tiktokOpts = { enableExtendedGiftInfo: Boolean(EULER_API_KEY) };
    if (EULER_API_KEY) tiktokOpts.signApiKey = EULER_API_KEY;
    const client = new WebcastPushConnection(username, tiktokOpts);
    tiktokClient = client;

    client.on('member', (d) => {
      const nm = d.nickname || d.uniqueId || 'متابع';
      handleIncomingJoin(nm);
      const vip = (state.vipEntries || []).find((v) => v && v.username && nm.toLowerCase().includes(String(v.username).replace(/^@/, '').toLowerCase()));
      if (vip) io.emit('vip:enter', { name: nm, mediaUrl: vip.mediaUrl || '', durationSec: Math.min(60, Math.max(2, Number(vip.durationSec) || 5)) });
    });
    client.on('chat', (d) => handleIncomingComment(d.nickname || d.uniqueId || 'متابع', d.comment || ''));
    client.on('share', (d) => handleIncomingShare(d.nickname || d.uniqueId || 'متابع'));
    client.on('follow', (d) => handleIncomingFollow(d.nickname || d.uniqueId || 'متابع'));
    client.on('social', (d) => {
      const dt = String(d?.displayType || '').toLowerCase();
      if (dt.includes('share')) handleIncomingShare(d.nickname || d.uniqueId || 'متابع');
      else if (dt.includes('follow')) handleIncomingFollow(d.nickname || d.uniqueId || 'متابع');
      else if (dt.includes('repost')) handleIncomingRepost(d.nickname || d.uniqueId || 'متابع');
    });
    client.on('like', (d) => handleIncomingLike(d.nickname || d.uniqueId || 'متابع', d.likeCount || 1));
    client.on('gift', (d) => {
      if (d.giftType === 1 && !d.repeatEnd) return;
      const count = d.repeatCount || 1;
      const coins = (d.diamondCount || 1) * count;
      handleIncomingGift(d.nickname || d.uniqueId || 'داعم', d.giftName || 'هدية', coins);
    });
    client.on('roomUser', (d) => {
      state.tiktok.viewers = d.viewerCount || 0;
      io.emit('tiktok:viewers', state.tiktok.viewers);
    });
    client.on('error', (err) => {
      // Without an 'error' listener an EventEmitter error crashes the whole Node process.
      // In 2.x the payload is { info, exception }; in 1.x it was a plain Error.
      const msg = String(err?.info || err?.exception?.message || err?.message || err);
      if (msg.includes('Failed to process decoded data')) {
        const now = Date.now();
        if (now - lastDecodeWarnAt >= 30000) {
          console.warn(`[TikTok] connector error: ${msg}${suppressedDecodeWarns ? ` (+${suppressedDecodeWarns} suppressed)` : ''}`);
          lastDecodeWarnAt = now;
          suppressedDecodeWarns = 0;
        } else {
          suppressedDecodeWarns += 1;
        }
        return;
      }
      console.warn('[TikTok] connector error:', msg);
    });
    client.on('streamEnd', () => {
      if (tiktokClient !== client) return;
      tiktokClient = null;
      state.tiktok.status = 'disconnected';
      state.tiktok.lastCheckedAt = nowTimeStr();
      pushLog('system', 'انتهى بث تيك توك المباشر');
      emitState();
    });
    client.on('disconnected', () => {
      if (tiktokClient !== client) return;
      tiktokClient = null;
      if (state.tiktok.status === 'connected') {
        state.tiktok.status = 'disconnected';
        state.tiktok.lastCheckedAt = nowTimeStr();
        pushLog('system', 'انقطع الاتصال ببث تيك توك — جاري إعادة المحاولة تلقائياً');
        emitState();
      }
    });

    // If connect() hangs forever, status would stay 'connecting' and block every retry
    let timeoutId;
    const timeout = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error('انتهت مهلة الاتصال بتيك توك (25 ثانية)')), 25000);
    });
    try {
      await Promise.race([client.connect(), timeout]);
    } catch (e) {
      try { client.disconnect(); } catch (_) {}
      throw e;
    } finally {
      clearTimeout(timeoutId);
    }
    if (tiktokClient !== client) return;
    tiktokConsecutiveFails = 0;
    tiktokBackoffMs = 60000;
    tiktokRetryAfterAt = 0;
    state.tiktok.status = 'connected';
    state.tiktok.lastError = '';
    state.tiktok.lastCheckedAt = nowTimeStr();
    pushLog('system', `تم الاتصال ببث @${username} بنجاح`);
    emitState();
  } catch (err) {
    tiktokClient = null;
    state.tiktok.status = 'error';
    const rawMsg = String(err?.message || err || '');
    const isBlocked = rawMsg.includes('DEVICE_BLOCKED');
    tiktokConsecutiveFails += 1;
    if (isBlocked) {
      tiktokBackoffMs = 5 * 60 * 1000;
      tiktokRetryAfterAt = Date.now() + tiktokBackoffMs;
      state.tiktok.lastError = 'حظر مؤقت من تيك توك (DEVICE_BLOCKED) — سيتم الانتظار 5 دقائق قبل إعادة المحاولة';
    } else {
      tiktokBackoffMs = Math.min(180000, 60000 * tiktokConsecutiveFails);
      tiktokRetryAfterAt = Date.now() + tiktokBackoffMs;
      // 2.x errors can be long composite messages (one line per source) — keep the panel readable
      state.tiktok.lastError = translateTikTokError(err?.message);
    }
    console.warn(`[TikTok] connect failed (retry in ${Math.round(tiktokBackoffMs / 1000)}s):`, rawMsg);
    state.tiktok.lastCheckedAt = nowTimeStr();
    pushLog('system', `تعذر الاتصال بـ @${username}: ${state.tiktok.lastError}`);
    emitState();
  }
}

function disconnectTikTok() {
  const oldClient = tiktokClient;
  tiktokClient = null;
  if (oldClient) {
    try { oldClient.disconnect(); } catch (_) {}
  }
  if (autoRestartTimer) {
    clearTimeout(autoRestartTimer);
    autoRestartTimer = null;
  }
  state.tiktok.status = 'disconnected';
}

// فحص أوتوماتيكي كل 12 ثانية بدون قطع الاتصال النشط
autoCheckTimer = setInterval(() => {
  state.tiktok.lastCheckedAt = nowTimeStr();

  if (isTikTokClientAlive()) {
    if (state.tiktok.status !== 'connected') {
      state.tiktok.status = 'connected';
      state.tiktok.lastError = '';
      emitState();
    } else {
      io.emit('tiktok:status', state.tiktok);
    }
    return;
  }

  if (state.tiktok.autoCheck && state.tiktok.username && state.tiktok.status !== 'connecting' && Date.now() >= tiktokRetryAfterAt) {
    connectTikTok(state.tiktok.username, false);
  } else {
    io.emit('tiktok:status', state.tiktok);
  }
}, 12000);

// ---------------------------------------------------------------------------
// Routes & API
// ---------------------------------------------------------------------------
app.use(express.static(path.join(__dirname, 'public')));

app.get('/game', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'game.html')));
app.get('/control', (_req, res) => res.redirect(302, '/game'));

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    mode: state.mode,
    tiktokStatus: state.tiktok.status,
    devices: state.devices,
    pinEnabled: Boolean(CONTROL_PIN),
    relayFiles: mediaRelay.size,
  });
});

app.post('/api/auth/verify', (req, res) => {
  if (!CONTROL_PIN) return res.json({ ok: true, required: false, token: '' });

  const token = extractAuthToken(req);
  if (isValidToken(token)) return res.json({ ok: true, required: true, token });

  const ip = getClientIp(req);
  if (isIpLocked(ip)) {
    return res.status(429).json({ ok: false, error: 'محاولات خاطئة كثيرة — حاول بعد 10 دقائق' });
  }

  const pin = String(req.body?.pin || '').trim();
  if (!pin) return res.status(401).json({ ok: false, required: true, error: 'يرجى إدخال رمز الدخول' });
  if (safeEqual(pin, CONTROL_PIN)) {
    clearFailedPin(ip);
    return res.json({ ok: true, required: true, token: issueSessionToken() });
  }
  const rec = recordFailedPin(ip);
  const left = rec.lockedUntil ? 0 : Math.max(0, MAX_FAILED_PIN - rec.count);
  return res.status(401).json({
    ok: false,
    required: true,
    error: left === 0 ? 'تم قفل المحاولات لمدة 10 دقائق' : `رمز الدخول غير صحيح (متبقي ${left} محاولات)`,
  });
});

app.post('/api/auth/logout', (req, res) => {
  const token = extractAuthToken(req);
  if (token) activeTokens.delete(token);
  res.json({ ok: true });
});

app.get('/api/state', (_req, res) => res.json(getPublicState()));

// Media Relay API
app.post(
  '/api/media/upload',
  verifyControlAuth,
  express.raw({ type: '*/*', limit: `${MAX_MEDIA_FILE_BYTES}` }),
  (req, res) => {
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return res.status(400).json({ ok: false, error: 'ملف فارغ أو غير صالح' });
    }
    if (buf.length > MAX_MEDIA_FILE_BYTES) {
      return res.status(413).json({ ok: false, error: `حجم الملف يتجاوز حد المزامنة الفورية (${Math.round(MAX_MEDIA_FILE_BYTES / (1024 * 1024))} MB)` });
    }
    const id = String(req.headers['x-media-id'] || `m_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`).replace(/[^a-zA-Z0-9_-]/g, '');
    let name = 'media';
    try {
      name = decodeURIComponent(String(req.headers['x-media-name'] || 'media')).slice(0, 80);
    } catch (_) { /* malformed percent-encoding: keep the default name */ }
    const type = safeMimeType(req.headers['x-media-type'] || req.headers['content-type']);
    const trigger = String(req.headers['x-media-trigger'] || 'manual').slice(0, 20);
    const durationSec = Math.max(1, Math.min(30, Number(req.headers['x-media-duration']) || 5));

    if (mediaRelay.has(id)) {
      mediaRelayBytes -= mediaRelay.get(id).size;
      mediaRelay.delete(id);
    }
    evictOldestMediaIfNeeded(buf.length);
    mediaRelay.set(id, { id, name, type, size: buf.length, trigger, durationSec, buffer: buf, createdAt: Date.now() });
    mediaRelayBytes += buf.length;

    emitState();
    return res.json({
      ok: true,
      item: { id, name, type, size: buf.length, trigger, durationSec, url: `/api/media/${encodeURIComponent(id)}` },
    });
  }
);

app.get('/api/media/:id', (req, res) => {
  const item = mediaRelay.get(String(req.params.id || ''));
  if (!item) return res.status(404).end();
  res.setHeader('Content-Type', item.type);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(item.buffer);
});

app.delete('/api/media/:id', verifyControlAuth, (req, res) => {
  const id = String(req.params.id || '');
  const item = mediaRelay.get(id);
  if (item) {
    mediaRelayBytes -= item.size;
    mediaRelay.delete(id);
    emitState();
  }
  res.json({ ok: true });
});

// AI Helper / Search endpoint
app.get('/api/tts', (req, res) => ttsLib.handle(req, res));
app.get('/api/tts/voices', (_req, res) => res.json({ ok: true, voices: ttsLib.VOICES, default: ttsLib.DEFAULT_VOICE }));
app.get('/api/ai/status', verifyControlAuth, (_req, res) => res.json({ ok: true, ...aiHelper.status() }));
app.post('/api/ai/suggest', verifyControlAuth, async (req, res) => {
  const kind = req.body?.kind === 'rounds' ? 'rounds' : 'gifts';
  res.json({ ok: true, kind, ...(await aiHelper.suggest(kind, {})) });
});
app.post('/api/ai/summary', verifyControlAuth, (_req, res) => {
  res.json({ ok: true, summary: state.lastSummary });
});

app.post('/api/ai/command', verifyControlAuth, async (req, res) => {
  const prompt = String(req.body?.prompt || '').trim().slice(0, 500);
  if (!prompt) return res.status(400).json({ ok: false, error: 'اكتب أمراً أو سؤالاً أولاً' });

  if (state.killSwitch) {
    pushAudit('AI', prompt, 'denied');
    return res.json({ ok: false, error: 'إيقاف الطوارئ مفعّل — ألغِ التفعيل أولاً' });
  }

  const ai = await aiHelper.analyzeCommand(prompt, {
    mode: state.mode, round: state.roundNumber, speed: state.speedMultiplier,
    distanceM: state.raceDistanceM, theme: state.theme,
  });
  const reply = ai.reply;
  const actions = ai.actions;

  const perm = state.permissions.aiCommands || 'once';
  if (perm === 'deny') {
    pushAudit('AI', prompt, 'denied');
    return res.json({ ok: false, reply, error: 'صلاحية أوامر AI مضبوطة على (رفض)' });
  }

  if (perm === 'always' && actions.length) {
    for (const act of actions) applyQuickAction(act);
    pushAudit('AI', `${prompt} → ${actions.map((a) => a.label).join(', ')}`, 'allowed');
    return res.json({ ok: true, executed: true, reply, actions });
  }

  pushAudit('AI', prompt, 'pending');
  return res.json({ ok: true, executed: false, needsApproval: actions.length > 0, reply, actions });
});

function applyQuickAction(act) {
  if (!act || typeof act !== 'object') return;
  if (act.type === 'race:start') startRace();
  else if (act.type === 'race:pause') pauseRace();
  else if (act.type === 'race:reset') {
    if (state.permissions.resetAll === 'deny') {
      pushAudit('AI', 'تصفير السباق (مرفوض حسب الصلاحيات)', 'denied');
      return;
    }
    resetRace(false);
  } else if (act.type === 'speed:set') {
    if (state.permissions.raceRules === 'deny') {
      pushAudit('AI', 'تغيير السرعة (مرفوض حسب الصلاحيات)', 'denied');
      return;
    }
    state.speedMultiplier = clampNum(act.value, 0.4, 5, 1.5);
    emitState();
  } else if (act.type === 'distance:set') {
    if (state.permissions.raceRules === 'deny') {
      pushAudit('AI', 'تغيير المسافة (مرفوض حسب الصلاحيات)', 'denied');
      return;
    }
    state.raceDistanceM = Math.round(clampNum(act.value, DIST_MIN, DIST_MAX, state.raceDistanceM));
    emitState();
  } else if (act.type === 'theme:set') {
    if (ALLOWED_THEMES.includes(act.value)) { state.theme = act.value; emitState(); }
  } else if (act.type === 'audio:toggleWelcome') {
    state.audio.welcomeEnabled = !state.audio.welcomeEnabled;
    emitState();
  }
}

// ---------------------------------------------------------------------------
// Socket.IO Events
// ---------------------------------------------------------------------------
io.on('connection', (socket) => {
  const isController = !CONTROL_PIN || isValidToken(socket.handshake.auth?.token);
  socket.emit('state:sync', getPublicState());

  socket.on('device:register', (role) => {
    socket.data.role = role === 'ipad' ? 'ipad' : 'control';
    updateDevicesCount();
    if (socket.data.role === 'ipad' && !isTikTokClientAlive() && state.tiktok.username) {
      connectTikTok(state.tiktok.username, false);
    }
  });

  socket.on('disconnect', () => {
    updateDevicesCount();
  });

  socket.on('ping:check', (cb) => {
    if (typeof cb === 'function') cb({ ts: Date.now() });
  });

  function requireController(fn) {
    return (...args) => {
      if (!isController) {
        socket.emit('auth:required', { error: 'غير مصرح — يرجى تسجيل الدخول برمز PIN' });
        return;
      }
      fn(...args);
    };
  }

  socket.on('tiktok:connect', requireController((username) => {
    state.tiktok.autoCheck = true;
    connectTikTok(username, true);
  }));
  socket.on('tiktok:disconnect', requireController(() => {
    state.tiktok.autoCheck = false;
    disconnectTikTok();
    pushLog('system', 'تم قطع الاتصال ببث تيك توك يدوياً');
    emitState();
  }));
  socket.on('tiktok:check', requireController(() => {
    state.tiktok.autoCheck = true;
    if (!isTikTokClientAlive() && state.tiktok.username) {
      connectTikTok(state.tiktok.username, true);
    } else {
      state.tiktok.status = 'connected';
      state.tiktok.lastCheckedAt = nowTimeStr();
      io.emit('tiktok:status', state.tiktok);
    }
    pushLog('system', `فحص الحالة الحالية: ${state.tiktok.status}`);
  }));

  socket.on('race:start', requireController(() => startRace()));
  socket.on('race:pause', requireController(() => pauseRace()));
  socket.on('race:resetAll', requireController(() => {
    if (state.permissions.resetAll === 'deny') {
      pushAudit('المالك', 'محاولة التصفير الكامل للجولة #1 (مرفوضة حسب الصلاحيات)', 'denied');
      socket.emit('action:denied', { error: 'صلاحية التصفير الكامل مضبوطة على (رفض) من تبويب الأمان' });
      return;
    }
    resetFullSession();
    pushAudit('المالك', 'تصفير كامل والعودة للجولة #1', 'allowed');
  }));
  socket.on('race:reset', requireController((nextRound) => {
    if (state.permissions.resetAll === 'deny' && !nextRound) {
      pushAudit('المالك', 'محاولة تصفير السباق (مرفوضة حسب الصلاحيات)', 'denied');
      socket.emit('action:denied', { error: 'صلاحية التصفير الكامل مضبوطة على (رفض) من تبويب الأمان' });
      return;
    }
    resetRace(Boolean(nextRound));
  }));
  socket.on('race:boostAll', requireController(() => {
    if (state.killSwitch) return;
    for (const code of state.activeCountries) advanceCountry(code, 5, 'تحكم', 'manual', 0);
    pushLog('system', 'تعزيز يدوي لجميع السيارات');
  }));
  socket.on('race:forceWin', requireController((code) => {
    if (state.killSwitch) return;
    if (typeof code !== 'string' || !state.activeCountries.includes(code)) return;
    finishRace(code);
  }));

  socket.on('settings:update', requireController((rawPatch) => {
    const patch = rawPatch && typeof rawPatch === 'object' ? rawPatch : {};
    const touchesRaceRules =
      patch.durationSec !== undefined ||
      patch.raceDistanceM !== undefined ||
      patch.speedMultiplier !== undefined ||
      patch.autoRestartEnabled !== undefined ||
      patch.autoRestartSec !== undefined ||
      patch.archiveEmptyRounds !== undefined ||
      patch.happyHourActive !== undefined ||
      patch.tieBreaker !== undefined ||
      Array.isArray(patch.activeCountries);

    if (touchesRaceRules && state.permissions.raceRules === 'deny') {
      pushAudit('المالك', 'تعديل قواعد السباق (مرفوض حسب الصلاحيات)', 'denied');
      socket.emit('action:denied', { error: 'صلاحية تعديل قواعد السباق مضبوطة على (رفض) من تبويب الأمان' });
      return;
    }

    if (patch.durationSec !== undefined) state.durationSec = clampNum(patch.durationSec, 10, 300, state.durationSec);
    if (patch.raceDistanceM !== undefined) state.raceDistanceM = Math.round(clampNum(patch.raceDistanceM, DIST_MIN, DIST_MAX, state.raceDistanceM));
    if (patch.speedMultiplier !== undefined) state.speedMultiplier = clampNum(patch.speedMultiplier, 0.4, 5, state.speedMultiplier);
    if (patch.autoRestartEnabled !== undefined) state.autoRestartEnabled = Boolean(patch.autoRestartEnabled);
    if (patch.autoRestartSec !== undefined) state.autoRestartSec = clampNum(patch.autoRestartSec, 1, 10, state.autoRestartSec);
    if (patch.archiveEmptyRounds !== undefined) state.archiveEmptyRounds = Boolean(patch.archiveEmptyRounds);
    if (patch.happyHourActive !== undefined) state.happyHourActive = Boolean(patch.happyHourActive);
    if (ALLOWED_THEMES.includes(patch.theme)) state.theme = patch.theme;
    if (typeof patch.themeMod === 'string' && /^[a-z0-9_-]{0,30}$/.test(patch.themeMod)) state.themeMod = patch.themeMod;
    if (typeof patch.carStyle === 'string') state.carStyle = cleanStr(patch.carStyle, 20, state.carStyle);
    if (ALLOWED_LABEL_FORMATS.includes(patch.labelFormat)) state.labelFormat = patch.labelFormat;
    if (patch.showEffects !== undefined) state.showEffects = Boolean(patch.showEffects);
    if (patch.cleanFullscreen !== undefined) state.cleanFullscreen = Boolean(patch.cleanFullscreen);
    if (typeof patch.tieBreaker === 'string') state.tieBreaker = cleanStr(patch.tieBreaker, 20, state.tieBreaker);
    if (Array.isArray(patch.activeCountries)) {
      const valid = patch.activeCountries.filter((code) => COUNTRIES.some((c) => c.code === code));
      if (valid.length > 0) state.activeCountries = Array.from(new Set(valid));
    }
    if (patch.audio && typeof patch.audio === 'object') {
      state.audio = { ...state.audio, ...sanitizeAudioPatch(patch.audio) };
    }
    if (patch.goal && typeof patch.goal === 'object') {
      const g = patch.goal;
      if (typeof g.title === 'string') state.goal.title = cleanStr(g.title, 80, state.goal.title);
      if (g.target !== undefined) state.goal.target = Math.round(clampNum(g.target, 1, 1000000, state.goal.target));
      if (g.current !== undefined) state.goal.current = Math.round(clampNum(g.current, 0, state.goal.target, state.goal.current));
      state.goal.current = Math.min(state.goal.current, state.goal.target);
    }
    if (patch.cooldownSec !== undefined) state.cooldownSec = clampNum(patch.cooldownSec, 0, 10, state.cooldownSec);
    if (patch.permissions && typeof patch.permissions === 'object') {
      const nextPerms = { ...state.permissions };
      for (const key of ['audio', 'raceRules', 'resetAll', 'aiCommands']) {
        if (ALLOWED_PERMISSION_VALUES.includes(patch.permissions[key])) nextPerms[key] = patch.permissions[key];
      }
      state.permissions = nextPerms;
      pushAudit('المالك', 'تحديث صلاحيات التحكم والأمان', 'allowed');
    }
    if (Array.isArray(patch.giftRules)) state.giftRules = sanitizeGiftRules(patch.giftRules);
    if (patch.likesMode === 'random' || patch.likesMode === 'last_team') state.likesMode = patch.likesMode;
    if (Array.isArray(patch.vipEntries)) state.vipEntries = patch.vipEntries.slice(0, 100);
    if (Array.isArray(patch.bannedWords)) state.bannedWords = patch.bannedWords.slice(0, 80).map((w) => String(w || '').trim()).filter(Boolean);
    if (Array.isArray(patch.keywordRules)) state.keywordRules = sanitizeKeywordRules(patch.keywordRules);
    emitState();
  }));

  socket.on('security:killSwitch', requireController((enabled) => {
    state.killSwitch = Boolean(enabled);
    if (state.killSwitch) {
      stopTimers();
      if (autoBurstTimer) { clearInterval(autoBurstTimer); autoBurstTimer = null; }
      pushAudit('المالك', 'تفعيل إيقاف الطوارئ (Kill Switch)', 'denied');
    } else {
      pushAudit('المالك', 'إلغاء إيقاف الطوارئ', 'allowed');
    }
    emitState();
  }));

  socket.on('ai:approveActions', requireController((actions = []) => {
    if (state.killSwitch) return;
    const safeList = Array.isArray(actions) ? actions.slice(0, 5) : [];
    for (const act of safeList) applyQuickAction(act);
    pushAudit('المالك', `موافقة على تنفيذ: ${safeList.map((a) => a.label).join(', ')}`, 'allowed');
  }));

  // Simulation / Test Mode Events (protected + blocked by killSwitch)
  socket.on('simulate:join', requireController((name) => {
    if (state.killSwitch) return;
    handleIncomingJoin(name || 'أحمد العراقي');
  }));
  socket.on('simulate:comment', requireController((payload) => {
    if (state.killSwitch) return;
    const { name, text } = payload && typeof payload === 'object' ? payload : {};
    const pick = COUNTRIES[Math.floor(Math.random() * COUNTRIES.length)];
    handleIncomingComment(name || 'متفاعل تجريبي', text || pick.name);
  }));
  socket.on('simulate:gift', requireController((payload) => {
    if (state.killSwitch) return;
    const { name, giftName, coins } = payload && typeof payload === 'object' ? payload : {};
    const rules = state.giftRules || [];
    const g = rules.length ? rules[Math.floor(Math.random() * rules.length)] : { name: 'وردة', coins: 1 };
    handleIncomingGift(name || 'داعم تجريبي', giftName || g.name, Number(coins) || g.coins);
  }));
  socket.on('simulate:autoburst', requireController((enabled) => {
    if (autoBurstTimer) {
      clearInterval(autoBurstTimer);
      autoBurstTimer = null;
    }
    if (enabled && !state.killSwitch) {
      if (state.mode !== 'running') startRace();
      autoBurstTimer = setInterval(() => {
        if (state.mode !== 'running' || state.killSwitch) return;
        const r = Math.random();
        if (r < 0.25) handleIncomingJoin(`ضيف_${Math.floor(Math.random() * 999)}`);
        else if (r < 0.7) {
          const c = COUNTRIES[Math.floor(Math.random() * COUNTRIES.length)];
          handleIncomingComment(`متابع_${Math.floor(Math.random() * 99)}`, c.name);
        } else {
          const rules = state.giftRules || [];
          const g = rules.length ? rules[Math.floor(Math.random() * rules.length)] : { name: 'وردة', coins: 1 };
          handleIncomingGift(`داعم_${Math.floor(Math.random() * 99)}`, g.name, g.coins);
        }
      }, 650);
      pushLog('system', 'تشغيل البث الوهمي التلقائي لاختبار الضغط');
    } else {
      pushLog('system', 'إيقاف البث الوهمي التلقائي');
    }
  }));

  socket.on('gifts:resetDefault', requireController(() => {
    state.giftRules = [
      { id: 'rose', name: 'وردة', coins: 1, boost: 4, tag: 'شائع', icon: '🌹', durationSec: 5 },
      { id: 'ice_cream', name: 'آيس كريم', coins: 1, boost: 4, tag: 'شائع', icon: '🍦', durationSec: 5 },
      { id: 'gg', name: 'GG', coins: 1, boost: 4, tag: 'شائع', icon: '🎮', durationSec: 5 },
      { id: 'finger_heart', name: 'قلب باليد', coins: 5, boost: 10, tag: 'متوسط', icon: '🫰', durationSec: 8 },
      { id: 'heart_me', name: 'قلب البث', coins: 10, boost: 14, tag: 'متوسط', icon: '💖', durationSec: 10 },
      { id: 'rosa', name: 'روزا', coins: 10, boost: 14, tag: 'متوسط', icon: '🌷', durationSec: 10 },
      { id: 'doughnut', name: 'دونات', coins: 30, boost: 22, tag: 'قوي', icon: '🍩', durationSec: 15 },
      { id: 'confetti', name: 'قصاصات', coins: 50, boost: 30, tag: 'قوي', icon: '🎉', durationSec: 15 },
      { id: 'sports_car', name: 'سيارة رياضية', coins: 100, boost: 45, tag: 'ناري', icon: '🏎️', durationSec: 20 },
      { id: 'crown', name: 'تاج ملكي', coins: 199, boost: 60, tag: 'ناري', icon: '👑', durationSec: 30 },
      { id: 'lion', name: 'أسد', coins: 500, boost: 90, tag: 'أسطوري', icon: '🦁', durationSec: 45 },
      { id: 'universe', name: 'الكون', coins: 1000, boost: 100, tag: 'أسطوري', icon: '🌌', durationSec: 60 },
    ];
    emitState();
  }));
  socket.on('mod:run', requireController((payload = {}) => {
    runMod(String(payload?.id || '').slice(0, 40), 'التحكم');
  }));
  socket.on('chaos:manual', requireController(({ fxKey, code } = {}) => {
    if (fxKey) io.emit('chaos:trigger', { fxKey, code: code || null, actor: 'التحكم', source: 'manual' });
  }));
  socket.on('media:trigger', requireController((payload = {}) => {
    const id = String(payload?.id || '');
    const relay = mediaRelay.get(id);
    if (relay) {
      io.emit('media:play', {
        id: relay.id,
        name: relay.name,
        type: relay.type,
        url: `/api/media/${encodeURIComponent(relay.id)}`,
        durationSec: relay.durationSec,
        trigger: relay.trigger,
      });
      pushLog('system', `تشغيل وسيط على الآيباد: ${relay.name}`);
    } else {
      io.emit('media:play', { id, name: String(payload?.name || 'ملف مخصص').slice(0, 80) });
      pushLog('system', `معاينة وسيط (غير مرفوع للخادم بعد): ${payload?.name || 'ملف مخصص'}`);
    }
  }));
});

// Return JSON (not an HTML page) for body-parser errors such as an upload that is too large
app.use((err, _req, res, _next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ ok: false, error: 'حجم الملف يتجاوز الحد المسموح' });
  }
  console.error('[Server] unexpected error:', err?.message || err);
  return res.status(err?.status || 500).json({ ok: false, error: 'خطأ داخلي في الخادم' });
});

process.on('unhandledRejection', (reason) => {
  console.warn('[Process] unhandled rejection:', reason?.message || reason);
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Arab Race Live server listening on http://localhost:${PORT}`);
    console.log(`- iPad 9 Game Screen:     http://localhost:${PORT}/game`);
    console.log(`- Control redirects to:   http://localhost:${PORT}/game (Unified iPad mode)`);
    if (state.tiktok.username) {
      connectTikTok(state.tiktok.username, false);
    }
  });
}

module.exports = { app, server, io, matchCountry, normalizeText };