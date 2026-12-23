'use strict';
// AI helper: Gemini with strict consumption limits + local fallbacks.
// Every public method ALWAYS returns something usable (local fallback), never throws.

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

function envInt(name, def, min, max) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def;
}

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const fill = (tpl, ctx) => tpl.replace(/\{(\w+)\}/g, (_, k) => (ctx[k] != null ? String(ctx[k]) : ''));

// ---- local fallback templates -------------------------------------------------
const LOCAL = {
  start: [
    'انطلق السباق! {name} تحت الأنظار، اكتبوا اسم دولتكم الآن!',
    'الإشارة خضراء والجميع انطلق! من سيصل أولاً؟',
    'بداية نارية للجولة {round}! ادعموا دولكم!',
  ],
  lead: [
    'مفاجأة! {name} تتصدر الآن!',
    'تغيّر الصدارة! {name} تنطلق إلى الأمام!',
    'يا للإثارة! {name} تخطف المركز الأول!',
  ],
  gift: [
    'هدية قوية من {actor}! {name} تنفجر سرعة!',
    'شكراً {actor}! دعم ضخم لفريق {name}!',
  ],
  last10: [
    'آخر عشر ثوانٍ! كل شيء ممكن، {name} في الصدارة الآن!',
    'الثواني الأخيرة! ادعموا دولكم بكل ما لديكم!',
  ],
  win: [
    'مبروك! {name} تفوز بالجولة {round}!',
    'الفوز لـ {name}! ما أروع هذا السباق!',
  ],
  draw: ['تعادل مثير في هذه الجولة! لا أحد حسمها.'],
};

function localCommentary(kind, ctx) {
  const list = LOCAL[kind] || LOCAL.lead;
  return fill(pick(list), { name: '', actor: 'داعم', round: '', ...ctx }).replace(/\s{2,}/g, ' ').trim();
}

function localSummary(r) {
  const parts = [];
  if (r.winner) parts.push(`فازت ${r.winner} بالجولة ${r.round || ''}.`);
  else parts.push('انتهت الجولة بالتعادل.');
  if (r.winner && r.second) parts.push(`وجاءت ${r.second} ثانية.`);
  if (r.topSupporter) parts.push(`أفضل داعم: ${r.topSupporter}.`);
  if (r.gifts) parts.push(`وصل ${r.gifts} هدية خلال هذه الجولة.`);
  parts.push('استعدوا للجولة القادمة!');
  return parts.join(' ');
}

const GIFT_PRESETS = [
  { name: 'وردة', match: 'Rose', coins: 1, boost: 4, icon: '🌹', effects: ['boost'] },
  { name: 'قلب باليد', match: 'Finger Heart', coins: 5, boost: 10, icon: '🫰', effects: ['boost', 'sound'] },
  { name: 'دونات', match: 'Doughnut', coins: 30, boost: 20, icon: '🍩', effects: ['boost', 'shield'] },
  { name: 'سيارة رياضية', match: 'Sports Car', coins: 100, boost: 40, icon: '🏎️', effects: ['boost', 'turbo2'] },
  { name: 'تاج', match: 'Crown', coins: 199, boost: 55, icon: '👑', effects: ['boost', 'slow_rivals'] },
  { name: 'أسد', match: 'Lion', coins: 500, boost: 85, icon: '🦁', effects: ['boost', 'turbo2', 'slow_rivals', 'shield'] },
];
const ROUND_IDEAS = [
  { title: 'سباق الصاروخ', idea: 'مسافة 5000م مع الساعة السعيدة في آخر دقيقة.' },
  { title: 'جولة الحماية', idea: 'كل هدية تمنح درعاً لـ 10 ثوانٍ — اللعب الدفاعي هو المفتاح.' },
  { title: 'سباق الماراثون', idea: 'مسافة 8000م ومدة 120 ثانية لتحدٍّ طويل.' },
  { title: 'سباق السرعة', idea: 'مسافة 500م خاطفة، المتصدر يتغيّر كل ثانيتين.' },
];

// ---- action whitelist ----------------------------------------------------------
const THEMES = ['classic', 'hourglass', 'meadow', 'castle', 'ice'];
const THEME_AR = { classic: 'الملعب', hourglass: 'الصحراء', meadow: 'الساحل', castle: 'القلعة', ice: 'الجليد' };

function sanitizeActions(list) {
  const out = [];
  for (const a of Array.isArray(list) ? list.slice(0, 5) : []) {
    if (!a || typeof a.type !== 'string') continue;
    if (['race:start', 'race:pause', 'race:reset', 'audio:toggleWelcome'].includes(a.type)) {
      out.push({ type: a.type, label: String(a.label || a.type).slice(0, 60) });
    } else if (a.type === 'speed:set') {
      const v = Math.max(0.4, Math.min(5, Number(a.value)));
      if (Number.isFinite(v)) out.push({ type: a.type, value: v, label: `السرعة ${v}x` });
    } else if (a.type === 'distance:set') {
      const v = Math.max(500, Math.min(10000, Math.round(Number(a.value))));
      if (Number.isFinite(v)) out.push({ type: a.type, value: v, label: `المسافة ${v} م` });
    } else if (a.type === 'theme:set' && THEMES.includes(a.value)) {
      out.push({ type: a.type, value: a.value, label: `البيئة: ${THEME_AR[a.value]}` });
    }
  }
  return out;
}

function localActions(prompt) {
  const p = String(prompt || '');
  const actions = [];
  if (/ابد[أا]\s*السباق|شغ[ّ]?ل\s*السباق|انطلق/.test(p)) actions.push({ type: 'race:start', label: 'بدء السباق' });
  if (/اوقف|توقف|إيقاف\s*مؤقت/.test(p)) actions.push({ type: 'race:pause', label: 'إيقاف مؤقت' });
  if (/صفر|إعادة\s*السباق|جولة\s*جديدة/.test(p)) actions.push({ type: 'race:reset', label: 'إعادة ضبط السباق' });
  if (/بطي|خفف\s*السرعة|هاد[ئء]/.test(p)) actions.push({ type: 'speed:set', value: 0.9, label: 'خفض السرعة إلى 0.9x' });
  else if (/سريع|سرعة|مضاعف|حماس/.test(p)) actions.push({ type: 'speed:set', value: 2.2, label: 'رفع السرعة إلى 2.2x' });
  if (/مؤثر|كتم|صوت/.test(p)) actions.push({ type: 'audio:toggleWelcome', label: 'تبديل صوت الترحيب' });
  const m = p.match(/(\d{3,5})\s*(م|متر|متر[اً]?)/);
  if (m) actions.push({ type: 'distance:set', value: Number(m[1]), label: `المسافة ${m[1]} م` });
  else if (/ماراثون|طويل/.test(p)) actions.push({ type: 'distance:set', value: 6000, label: 'المسافة 6000 م' });
  else if (/قصير|خاطف/.test(p)) actions.push({ type: 'distance:set', value: 800, label: 'المسافة 800 م' });
  const th = [['ملعب', 'classic'], ['صحراء', 'hourglass'], ['ساحل', 'meadow'], ['قلعة', 'castle'], ['جليد', 'ice'], ['ثلج', 'ice']].find(([w]) => p.includes(w));
  if (th) actions.push({ type: 'theme:set', value: th[1], label: `البيئة: ${THEME_AR[th[1]]}` });
  return sanitizeActions(actions);
}

function createAI({ getApiKey }) {
  const RPM = envInt('AI_MAX_PER_MIN', 8, 1, 60);
  const RPH = envInt('AI_MAX_PER_HOUR', 120, 5, 2000);
  const RPD = envInt('AI_MAX_PER_DAY', 600, 10, 20000);
  const GAP = envInt('AI_COMMENTARY_GAP_SEC', 9, 2, 120) * 1000;
  const BREAK = envInt('AI_BREAKER_SEC', 600, 30, 7200) * 1000;
  const calls = [];            // timestamps of real API calls
  const cache = new Map();     // key -> {t, v}
  let breakerUntil = 0;
  let lastError = '';
  let lastCommentaryAt = 0;
  let totalCalls = 0;
  let totalFallbacks = 0;

  const models = () => (process.env.GEMINI_MODEL
    ? [process.env.GEMINI_MODEL.trim(), 'gemini-3.5-flash-lite']
    : ['gemini-4-hydrogen', 'gemini-3.5-flash-lite']);

  function budget() {
    const now = Date.now();
    while (calls.length && now - calls[0] > 86400e3) calls.shift();
    const inMin = calls.filter((t) => now - t < 60e3).length;
    const inHour = calls.filter((t) => now - t < 3600e3).length;
    return { inMin, inHour, inDay: calls.length, ok: inMin < RPM && inHour < RPH && calls.length < RPD };
  }

  function status() {
    const b = budget();
    return {
      hasKey: Boolean(getApiKey()),
      active: Boolean(getApiKey()) && Date.now() >= breakerUntil && b.ok,
      breaker: Date.now() < breakerUntil ? Math.ceil((breakerUntil - Date.now()) / 1000) : 0,
      usedMin: b.inMin, limitMin: RPM,
      usedHour: b.inHour, limitHour: RPH,
      usedDay: b.inDay, limitDay: RPD,
      totalCalls, totalFallbacks, lastError,
    };
  }

  async function generate(prompt, { json = false, cacheKey = '', cacheSec = 0, maxTokens = 220 } = {}) {
    const key = getApiKey();
    if (!key) return null;
    const now = Date.now();
    if (cacheKey) {
      const c = cache.get(cacheKey);
      if (c && now - c.t < cacheSec * 1000) return c.v;
    }
    if (now < breakerUntil || !budget().ok) return null;
    calls.push(now);
    totalCalls += 1;
    for (const model of models()) {
      try {
        const res = await fetch(`${API_BASE}/${model}:generateContent`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          signal: AbortSignal.timeout(9000),
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: {
              maxOutputTokens: maxTokens,
              temperature: 0.9,
              ...(json ? { responseMimeType: 'application/json' } : {}),
            },
          }),
        });
        if (res.status === 429 || res.status === 403 || res.status === 401) {
          breakerUntil = Date.now() + BREAK;
          lastError = `HTTP ${res.status}`;
          return null;
        }
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (text) {
          lastError = '';
          if (cacheKey) { cache.set(cacheKey, { t: Date.now(), v: text }); if (cache.size > 80) cache.delete(cache.keys().next().value); }
          return text;
        }
      } catch (e) { lastError = String(e.message || e).slice(0, 80); }
    }
    return null;
  }

  const parseJSON = (t) => { try { return JSON.parse(String(t).replace(/^```json|```$/g, '').trim()); } catch (_) { return null; } };

  // Live commentary — rate-limited by a minimum gap; `force` bypasses it (start/win).
  async function commentary(kind, ctx = {}, { force = false, style = 'hype' } = {}) {
    const now = Date.now();
    const local = localCommentary(kind, ctx);
    if (!force && now - lastCommentaryAt < GAP) return { text: '', source: 'skipped' };
    lastCommentaryAt = now;
    const ai = await generate(
      `أنت معلّق رياضي حماسي على بث تيك توك لسباق سيارات بين دول عربية. اكتب جملة واحدة قصيرة جداً (أقل من 18 كلمة) بالعربية، بأسلوب ${style === 'calm' ? 'هادئ' : 'حماسي'}، بدون إيموجي وبدون علامات تنسيق.\nالحدث: ${kind}\nالتفاصيل: ${JSON.stringify(ctx).slice(0, 300)}`,
      { maxTokens: 60 },
    );
    if (ai) return { text: ai.replace(/[\n*#]/g, ' ').slice(0, 160), source: 'ai' };
    totalFallbacks += 1;
    return { text: local, source: 'local' };
  }

  async function analyzeCommand(prompt, ctx = {}) {
    const fallback = localActions(prompt);
    const raw = await generate(
      `أنت مساعد تحكم للعبة سباق سيارات عربية. حلّل طلب المستخدم وأعد JSON فقط بالشكل:\n{"reply":"رد قصير بالعربية","actions":[{"type":"...","value":...}]}\nالأنواع المسموحة فقط: race:start, race:pause, race:reset, speed:set (value 0.4-5), distance:set (value 500-10000), theme:set (value: classic|hourglass|meadow|castle|ice), audio:toggleWelcome. لا تضف أي نوع آخر. إن لم يطلب المستخدم أمراً فاترك actions فارغة وأجب على سؤاله.\nالحالة: ${JSON.stringify(ctx).slice(0, 300)}\nالطلب: ${String(prompt).slice(0, 400)}`,
      { json: true, maxTokens: 300 },
    );
    const j = raw ? parseJSON(raw) : null;
    if (j && typeof j === 'object') {
      const actions = sanitizeActions(j.actions);
      return { reply: String(j.reply || '').slice(0, 400) || (actions.length ? `تم فهم الأمر: ${actions.map((a) => a.label).join('، ')}.` : ''), actions: actions.length ? actions : fallback, source: 'ai' };
    }
    totalFallbacks += 1;
    return {
      reply: fallback.length
        ? `تم فهم الأمر: ${fallback.map((a) => a.label).join('، ')}.`
        : 'يمكنك قول: ابدأ السباق، اجعل المسافة 3000 متر، غيّر البيئة للجليد، ارفع السرعة… (الذكاء الكامل يحتاج GEMINI_API_KEY).',
      actions: fallback,
      source: 'local',
    };
  }

  async function suggest(kind, ctx = {}) {
    if (kind === 'gifts') {
      const raw = await generate(
        `اقترح 6 قواعد هدايا تيك توك للعبة سباق. أعد JSON فقط: {"items":[{"name":"اسم عربي","match":"الاسم الإنجليزي في تيك توك","coins":رقم,"boost":1-100,"icon":"إيموجي","effects":["boost","shield","slow_rivals","turbo2","sound"]}]}. استخدم هدايا تيك توك المعروفة وأسعارها التقريبية.`,
        { json: true, maxTokens: 500, cacheKey: 'sg', cacheSec: 300 },
      );
      const j = raw ? parseJSON(raw) : null;
      if (j && Array.isArray(j.items) && j.items.length) return { items: j.items.slice(0, 8), source: 'ai' };
      return { items: GIFT_PRESETS, source: 'local' };
    }
    const raw = await generate(
      `اقترح 4 أفكار جولات ممتعة لسباق سيارات عربية على بث تيك توك. المسافة بين 500 و10000 متر، والمدة بالثواني. أعد JSON فقط: {"items":[{"title":"...","idea":"جملة واحدة"}]}`,
      { json: true, maxTokens: 350, cacheKey: 'sr', cacheSec: 300 },
    );
    const j = raw ? parseJSON(raw) : null;
    if (j && Array.isArray(j.items) && j.items.length) return { items: j.items.slice(0, 6), source: 'ai' };
    return { items: ROUND_IDEAS, source: 'local' };
  }

  async function summary(r) {
    const ai = await generate(
      `لخّص جولة سباق السيارات العربية في 2-3 جمل حماسية بالعربية بدون تنسيق:\n${JSON.stringify(r).slice(0, 500)}`,
      { maxTokens: 140 },
    );
    if (ai) return { text: ai.replace(/[*#]/g, '').slice(0, 400), source: 'ai' };
    totalFallbacks += 1;
    return { text: localSummary(r), source: 'local' };
  }

  return { status, commentary, analyzeCommand, suggest, summary, sanitizeActions, localActions };
}

module.exports = { createAI, THEMES };
