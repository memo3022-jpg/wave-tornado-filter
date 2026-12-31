'use strict';
/* فلتر مطور إعصار الموجة — نسخة مستقلة للاستضافة الخارجية
   Node.js >= 18، بدون أي مكتبات خارجية. الإشارات من الشموع المغلقة فقط. */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
const SCAN_LIMIT = parseInt(process.env.SCAN_LIMIT || '0', 10); // للاختبار المحلي فقط

let SYMBOLS = [], ALL_SYMBOLS = [];
try { ALL_SYMBOLS = JSON.parse(fs.readFileSync(path.join(ROOT, 'symbols.json'), 'utf8')); SYMBOLS = ALL_SYMBOLS; } catch (e) { console.error('symbols.json:', e.message); }
if (SCAN_LIMIT > 0) {
  const us = SYMBOLS.filter(s => s.market === 'US').slice(0, SCAN_LIMIT);
  const sa = SYMBOLS.filter(s => s.market === 'SA').slice(0, SCAN_LIMIT);
  SYMBOLS = us.concat(sa);
}

/* ---------- حالة محفوظة ---------- */
let state = { usage: { totalOpens: 0, users: {}, days: {} }, dashboard: null, gamma: null };
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) {}
try { state = Object.assign(state, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); } catch (e) {}
/* بذرة: آخر مسح مكتمل مضمّن مع المشروع، تظهر فورًا عند أول فتح/بعد نوم الاستضافة
   بدل قائمة فارغة حتى ينتهي أول مسح كامل، والمسح الجديد يعمل بالخلفية ويستبدلها. */
if (!state.dashboard) {
  try { state.dashboard = JSON.parse(fs.readFileSync(path.join(ROOT, 'seed.json'), 'utf8')); } catch (e) {}
}
let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(STATE_FILE, JSON.stringify(state)); } catch (e) { console.error('save:', e.message); }
  }, 500);
}
function riyadhNow() { return new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Riyadh' })); }
function todayKey() {
  const d = riyadhNow();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function usageView() {
  const day = state.usage.days[todayKey()] || { opens: 0, users: {} };
  return { totalOpens: state.usage.totalOpens, users: Object.keys(state.usage.users).length, todayOpens: day.opens, todayUsers: Object.keys(day.users).length };
}
function recordVisit(deviceId) {
  const id = String(deviceId || 'anonymous').slice(0, 80);
  const t = todayKey();
  if (!state.usage.days[t]) state.usage.days[t] = { opens: 0, users: {} };
  state.usage.totalOpens++; state.usage.users[id] = true;
  state.usage.days[t].opens++; state.usage.days[t].users[id] = true;
  const keys = Object.keys(state.usage.days).sort();
  while (keys.length > 60) delete state.usage.days[keys.shift()];
  saveState();
  return usageView();
}

/* ---------- جلب ---------- */
async function fetchText(url, ms, headers) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 15000);
  try {
    const r = await fetch(url, { headers: Object.assign({ 'User-Agent': UA }, headers || {}), signal: ctrl.signal, redirect: 'follow' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally { clearTimeout(t); }
}
async function fetchJson(url, ms, headers) { return JSON.parse(await fetchText(url, ms, headers)); }

const TF = {
  '1wk': { label: 'أسبوعي', range: '5y', interval: '1wk', durSec: 604800 },
  '1d': { label: 'يومي', range: '1y', interval: '1d', durSec: 86400 },
  '60m': { label: 'ساعة', range: '2mo', interval: '60m', durSec: 3600 },
  '15m': { label: '15 دقيقة', range: '15d', interval: '15m', durSec: 900 }
};
const PINNED = ['SPX', 'SPX500', 'QQQ', 'SPY'];
function yahooSymbol(s) { return s.yahoo || (s.market === 'SA' ? s.symbol + '.SR' : s.symbol); }

async function fetchBars(sym, tfKey) {
  const tf = TF[tfKey];
  const range = (sym.market === 'SA' && tf.rangeSA) ? tf.rangeSA : tf.range;
  const pre = sym.market === 'US' && (tfKey === '60m' || tfKey === '15m') ? '&includePrePost=true' : '';
  const pathQ = '/v8/finance/chart/' + encodeURIComponent(yahooSymbol(sym)) +
    '?range=' + range + '&interval=' + tf.interval + pre;
  let j;
  try {
    j = await fetchJson('https://query1.finance.yahoo.com' + pathQ, 12000);
  } catch (e) {
    // Yahoo يحظر أحيانًا عناوين الاستضافات (429): محاولة ثانية من المضيف البديل بعد انتظار قصير
    await new Promise(r => setTimeout(r, 700 + Math.random() * 800));
    j = await fetchJson('https://query2.finance.yahoo.com' + pathQ, 12000);
  }
  const res = j && j.chart && j.chart.result && j.chart.result[0];
  if (!res || !res.timestamp) return null;
  const q = res.indicators.quote[0];
  const rows = [];
  for (let i = 0; i < res.timestamp.length; i++) {
    const o = q.open[i], h = q.high[i], l = q.low[i], c = q.close[i], v = q.volume[i];
    if (o == null || h == null || l == null || c == null) continue;
    if (h === l && o === c && (v || 0) === 0 && sym.symbol !== 'SPX' && sym.symbol !== 'TASI' && !PINNED.includes(sym.symbol)) continue; // شمعة مسطحة شاذة
    rows.push({ t: res.timestamp[i], o, h, l, c, v: v || 0 });
  }
  // الشموع المغلقة فقط: حذف الشمعة الجارية
  const nowSec = Math.floor(Date.now() / 1000);
  while (rows.length && (tfKey === '60m' || tfKey === '15m') && rows[rows.length - 1].t + tf.durSec > nowSec) rows.pop();
  if (tfKey === '1wk' && rows.length) {
    // حذف شمعة الأسبوع الجاري: لا تظهر إشاراتها إلا بعد إغلاق جلسة الجمعة
    const tz = sym.market === 'US' ? 'America/New_York' : 'Asia/Riyadh';
    const closeHour = sym.market === 'US' ? 16 : 15;
    const last = rows[rows.length - 1];
    const weekKey = ts => {
      const d = new Date(new Date(ts * 1000).toLocaleString('en-US', { timeZone: tz }));
      const day = (d.getDay() + 6) % 7; // الاثنين=0
      d.setDate(d.getDate() - day);
      return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
    };
    const nowLocal = new Date(new Date().toLocaleString('en-US', { timeZone: tz }));
    const weekClosed = nowLocal.getDay() === 6 || nowLocal.getDay() === 0 ||
      (nowLocal.getDay() === 5 && nowLocal.getHours() >= closeHour) ||
      (sym.market === 'SA' && nowLocal.getDay() === 4 && nowLocal.getHours() >= closeHour);
    if (weekKey(last.t) === weekKey(nowSec) && !weekClosed) rows.pop();
  }
  if (tfKey === '1d' && rows.length) {
    // حذف شمعة اليوم إذا الجلسة لم تغلق بعد
    const tz = sym.market === 'US' ? 'America/New_York' : 'Asia/Riyadh';
    const closeHour = sym.market === 'US' ? 16 : 15;
    const last = rows[rows.length - 1];
    const barDay = new Date(last.t * 1000).toLocaleDateString('en-CA', { timeZone: tz });
    const today = new Date().toLocaleDateString('en-CA', { timeZone: tz });
    const hourNow = parseInt(new Date().toLocaleString('en-US', { timeZone: tz, hour: 'numeric', hour12: false }), 10);
    if (barDay === today && hourNow < closeHour) rows.pop();
  }
  const meta = res.meta || {};
  return { rows, price: meta.regularMarketPrice || (rows.length ? rows[rows.length - 1].c : null) };
}

/* ---------- حسابات المؤشر ---------- */
function emaSeries(xs, n) {
  const a = 2 / (n + 1), out = [];
  let e = null;
  for (const x of xs) { e = e === null ? x : a * x + (1 - a) * e; out.push(e); }
  return out;
}
function smaAt(xs, n, i) {
  if (i + 1 < n) return null;
  let s = 0; for (let k = i - n + 1; k <= i; k++) s += xs[k];
  return s / n;
}
function stdevAt(xs, n, i) {
  const m = smaAt(xs, n, i); if (m === null) return null;
  let s = 0; for (let k = i - n + 1; k <= i; k++) s += (xs[k] - m) * (xs[k] - m);
  return Math.sqrt(s / n);
}
function rsi14(closes) {
  if (closes.length < 15) return null;
  let gain = 0, loss = 0;
  for (let i = closes.length - 14; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + (gain / 14) / (loss / 14));
}
const r2 = x => x == null ? null : Math.round(x * 100) / 100;

function analyze(rows, tfKey, market) {
  const n = rows.length;
  if (n < 80) return null;
  const O = rows.map(r => r.o), H = rows.map(r => r.h), L = rows.map(r => r.l),
        C = rows.map(r => r.c), V = rows.map(r => r.v), T = rows.map(r => r.t);
  const last = n - 1;
  const signals = [];

  /* Heikin Ashi + ATR */
  const haC = rows.map(r => (r.o + r.h + r.l + r.c) / 4);
  const haO = [ (O[0] + C[0]) / 2 ];
  for (let i = 1; i < n; i++) haO.push((haO[i - 1] + haC[i - 1]) / 2);
  const haH = rows.map((r, i) => Math.max(r.h, haO[i], haC[i]));
  const haL = rows.map((r, i) => Math.min(r.l, haO[i], haC[i]));
  const atr = new Array(n).fill(null);
  let a = null;
  for (let i = 0; i < n; i++) {
    const tr = i === 0 ? haH[0] - haL[0]
      : Math.max(haH[i] - haL[i], Math.abs(haH[i] - haC[i - 1]), Math.abs(haL[i] - haC[i - 1]));
    a = a === null ? tr : (a * 19 + tr) / 20;
    if (i >= 19) atr[i] = a;
  }
  /* شمعة الإعصار */
  const drLen = 20, weights = Array.from({ length: drLen }, (_, i) => i + 1);
  const wsum = weights.reduce((x, y) => x + y, 0);
  const bbw = new Array(n).fill(null), sqz = new Array(n).fill(false);
  for (let i = drLen - 1; i < n; i++) {
    let basis = 0;
    for (let k = 0; k < drLen; k++) basis += haC[i - drLen + 1 + k] * weights[k];
    basis /= wsum;
    const dev = 2.5 * (stdevAt(haC, drLen, i) || 0);
    const up = basis + dev, lo = basis - dev;
    bbw[i] = basis ? (up - lo) / basis : 0;
    if (atr[i] !== null) sqz[i] = up < basis + 0.5 * atr[i] && lo > basis - 0.5 * atr[i];
  }
  const expan = new Array(n).fill(false), contra = new Array(n).fill(false);
  let runMax = -1;
  const deque = []; // أصغر bbw في آخر 200 شمعة، دون نسخ/مسح النافذة كل مرة
  let bbwCount = 0;
  for (let i = 0; i < n; i++) {
    if (bbw[i] === null) continue;
    bbwCount++;
    runMax = Math.max(runMax, bbw[i]);
    expan[i] = bbw[i] >= runMax;
    while (deque.length && bbw[deque[deque.length - 1]] >= bbw[i]) deque.pop();
    deque.push(i);
    while (deque.length && deque[0] <= i - 200) deque.shift();
    contra[i] = bbwCount >= 200 && bbw[i] <= bbw[deque[0]];
  }
  const tornadoAt = i => i > 0 && ((expan[i - 1] && !expan[i]) || (contra[i - 1] && !contra[i]) || (sqz[i - 1] && !sqz[i]));
  if (tornadoAt(last)) signals.push({ type: 'tornado' });

  /* الشمعة البيضاء (تظهر للسعودي) */
  if (market === 'SA' && (tfKey === '1d' || tfKey === '60m') && last >= 12) {
    const i = last;
    const support = Math.min.apply(null, L.slice(i - 11, i - 1));
    if (O[i] < L[i - 1] && C[i] > O[i] && C[i] >= L[i - 1] && L[i] <= support && C[i] > support) {
      signals.push({ type: 'white' });
    }
  }

  /* منطقة الدخول */
  const ma = emaSeries(C, 40);
  const fast = emaSeries(C, 12), slow = emaSeries(C, 26);
  const macd = fast.map((f, i) => f - slow[i]);
  const sig = emaSeries(macd, 9);
  const pct = (tfKey === '1d' || tfKey === '1wk') ? [1.05, 1.10, 1.18] : [1.01, 1.019, 1.033];
  let trade = false, targetsHit = 0, waitingMa = false, maBroken = false,
      zoneBroken = false, stopTrig = false, waitingMacd = false, pend = null, active = null;
  function swingLow(i) {
    for (let k = 1; k < 16; k++) {
      const j = i - k;
      if (j - 1 < 0) break;
      if (L[j] < L[j + 1] && L[j] < L[j - 1] && L[j] < L[i]) return L[j];
    }
    return null;
  }
  for (let i = 45; i < n; i++) {
    const maBreak = H[i] > ma[i] && L[i] <= ma[i];
    const macdBull = macd[i] > sig[i];
    const macdCross = macd[i] > sig[i] && macd[i - 1] <= sig[i - 1];
    if (trade && active && i > active.bar) {
      if (H[i] >= active.t3) targetsHit = 3;
      else if (H[i] >= active.t2) targetsHit = Math.max(targetsHit, 2);
      else if (H[i] >= active.t1) targetsHit = Math.max(targetsHit, 1);
      if (C[i] < active.stop) {
        trade = false; targetsHit = 0; waitingMa = maBroken = zoneBroken = waitingMacd = false;
        stopTrig = true; active = null; pend = null;
      } else {
        if (targetsHit >= 2 && C[i] < ma[i]) { waitingMa = true; maBroken = true; }
        if (C[i] < active.boxBottom) zoneBroken = true;
      }
    }
    const base = maBreak && ((!trade && !waitingMa && !zoneBroken && !stopTrig) || (waitingMa && maBroken) || zoneBroken || stopTrig);
    if (base && !macdBull && !waitingMacd) {
      pend = { bar: i, boxTop: ma[i], boxBottom: L[i], swing: swingLow(i) };
      waitingMacd = true;
    }
    const direct = base && macdBull;
    const delayed = waitingMacd && macdCross;
    if (direct || delayed) {
      const useP = delayed && !direct && pend;
      const boxTop = useP ? pend.boxTop : ma[i];
      const boxBot = useP ? pend.boxBottom : L[i];
      const swing = useP ? pend.swing : swingLow(i);
      let ref = boxBot;
      if (swing && swing < boxBot && (boxBot - swing) / boxBot * 100 <= 5.0) ref = swing;
      const stop = Math.min(ref, boxBot) * (1 - 0.002);
      active = { bar: useP ? pend.bar : i, stop, boxTop, boxBottom: boxBot,
                 t1: boxTop * pct[0], t2: boxTop * pct[1], t3: boxTop * pct[2] };
      trade = true; targetsHit = 0;
      waitingMa = maBroken = zoneBroken = stopTrig = waitingMacd = false;
      pend = null;
    }
  }
  let entry = null;
  if (trade && active && targetsHit === 0) {
    entry = { zoneTop: r2(active.boxTop), zoneBottom: r2(active.boxBottom), stop: r2(active.stop),
              targets: [r2(active.t1), r2(active.t2), r2(active.t3)], barTime: T[active.bar] };
    // تظهر فقط إذا السعر الحالي داخل المنطقة وفوق الوقف ودون الهدف الأول
    if (C[last] <= active.boxTop && C[last] >= active.boxBottom && C[last] > active.stop && C[last] < active.t1) {
      signals.push({ type: 'entry' });
    }
  }

  /* اختراق ترند القمم */
  const peaks = [];
  for (let i = 3; i < last - 2; i++) {
    if (H[i] >= H[i - 1] && H[i] >= H[i - 2] && H[i] >= H[i - 3] &&
        H[i] > H[i + 1] && H[i] > H[i + 2] && H[i] > H[i + 3]) peaks.push(i);
  }
  let trend = null;
  if (peaks.length >= 2) {
    const p2 = peaks[peaks.length - 1];
    let p1 = null;
    for (let k = peaks.length - 2; k >= 0; k--) { if (p2 - peaks[k] >= 5) { p1 = peaks[k]; break; } }
    if (p1 !== null) {
      const slope = (H[p2] - H[p1]) / (p2 - p1);
      const lineAt = i => H[p1] + slope * (i - p1);
      trend = { p1: { t: T[p1], price: r2(H[p1]) }, p2: { t: T[p2], price: r2(H[p2]) }, lineNow: r2(lineAt(last)) };
      const gapAbove = L[last] > lineAt(last);
      const dailyGuard = tfKey === '1d' && slope < 0 && lineAt(last) < H[p2] * 0.98;
      if (!gapAbove && !dailyGuard && C[last - 1] <= lineAt(last - 1) && C[last] > lineAt(last)) {
        signals.push({ type: 'breakout' });
      }
    }
  }

  /* سحب السيولة = الكسر الوهمي عند القاع: ذيل يرتد ويغلق فوق القاع السابق،
     أو شمعة حمراء تغلق تحته ثم ارتداد؛ التأكيد إغلاق الشمعة التالية فوق
     أعلى شمعة الكسر وفوق القاع السابق، والوقف تحت آخر قاع. يومي/ساعة فقط. */
  if (tfKey === '1d' || tfKey === '60m') {
    const i = last, b = last - 1; // b شمعة الكسر، i شمعة التأكيد (آخر مغلقة)
    if (b >= 21) {
      const support = Math.min.apply(null, L.slice(b - 20, b));
      const wickForm = L[b] < support && C[b] > support;
      const redForm = C[b] < support && C[b] < O[b];
      if ((wickForm || redForm) && C[i] > H[b] && C[i] > support) {
        const stop = Math.min(L[b], L[i]) * (1 - 0.002);
        signals.push({ type: 'sweep', sweptSupport: r2(support), sweepStop: r2(stop) });
      }
    }
  }

  /* فيبو الكول */
  const win = Math.min(80, last);
  let loIdx = last - win;
  for (let i = last - win; i <= last; i++) if (L[i] < L[loIdx]) loIdx = i;
  let hiIdx = loIdx;
  for (let i = loIdx; i <= last; i++) if (H[i] > H[hiIdx]) hiIdx = i;
  let fib = null;
  if (hiIdx > loIdx && H[hiIdx] > L[loIdx]) {
    const lo = L[loIdx], hi = H[hiIdx], range = hi - lo;
    const lvl = r => lo + r * range;
    fib = { low: r2(lo), high: r2(hi), level382: r2(lvl(0.382)),
            targets: [r2(lvl(0.786)), r2(lvl(1.0)), r2(lvl(1.272)), r2(lvl(1.618))], stop: r2(lo) };
    if (C[last - 1] <= lvl(0.382) && C[last] > lvl(0.382) && H[last] < lvl(0.786)) {
      const ema20 = emaSeries(C, 20)[last];
      const volAvg = smaAt(V, 20, last) || 0;
      let score = 0;
      const rsi = rsi14(C);
      if (rsi !== null && rsi > 50) score++;
      if (volAvg > 0 && V[last] > volAvg) score++;
      if (C[last] > ema20) score++;
      if (macd[last] > sig[last]) score++;
      signals.push({ type: 'fib', momentum: score });
    }
  }

  /* دايفر الماكد إيجابي/سلبي: قاعان/قمتان على السعر مقابل خط الماكد،
     الإشارة عند تأكيد القاع/القمة الثاني (3 شموع يمين) وبآخر شمعة مغلقة. */
  {
    const piv = last - 3;
    const isPivotLow = i => i >= 5 && L[i] <= Math.min.apply(null, L.slice(i - 5, i)) && L[i] < Math.min.apply(null, L.slice(i + 1, i + 4));
    const isPivotHigh = i => i >= 5 && H[i] >= Math.max.apply(null, H.slice(i - 5, i)) && H[i] > Math.max.apply(null, H.slice(i + 1, i + 4));
    if (isPivotLow(piv)) {
      for (let j = piv - 5; j >= Math.max(5, piv - 60); j--) {
        if (!isPivotLow(j)) continue;
        if (L[piv] < L[j] && macd[piv] > macd[j]) signals.push({ type: 'divBull', divKind: 'عادي' });
        else if (L[piv] > L[j] && macd[piv] < macd[j]) signals.push({ type: 'divBull', divKind: 'مخفي' });
        break;
      }
    }
    if (isPivotHigh(piv)) {
      for (let j = piv - 5; j >= Math.max(5, piv - 60); j--) {
        if (!isPivotHigh(j)) continue;
        if (H[piv] > H[j] && macd[piv] < macd[j]) signals.push({ type: 'divBear', divKind: 'عادي' });
        else if (H[piv] < H[j] && macd[piv] > macd[j]) signals.push({ type: 'divBear', divKind: 'مخفي' });
        break;
      }
    }
  }

  return { signals, entry, trend, fib, close: C[last], prevClose: C[last - 1], barTime: T[last] };
}

/* ---------- نبض السوق والجاما ---------- */
async function fetchPulse() {
  const items = [
    { key: 'SPX500', yahoo: '^GSPC' }, { key: 'QQQ', yahoo: 'QQQ' },
    { key: 'NAS100', yahoo: '^NDX' }, { key: 'BTC', yahoo: 'BTC-USD' },
    { key: 'TASI', yahoo: '^TASI.SR' }
  ];
  const out = {};
  await Promise.all(items.map(async it => {
    try {
      const j = await fetchJson('https://query1.finance.yahoo.com/v8/finance/chart/' +
        encodeURIComponent(it.yahoo) + '?range=5d&interval=1d', 15000);
      const res = j.chart.result[0];
      const closes = (res.indicators.quote[0].close || []).filter(v => v != null);
      const meta = res.meta || {};
      const price = meta.regularMarketPrice || closes[closes.length - 1];
      const prev = closes.length > 1 ? closes[closes.length - 2] : (meta.chartPreviousClose || meta.previousClose);
      out[it.key] = { price: r2(price), changePct: prev ? r2((price - prev) / prev * 100) : null };
    } catch (e) { out[it.key] = null; }
  }));
  return out;
}

let gammaAt = 0;
async function fetchGamma(force) {
  if (!force && state.gamma && Date.now() - gammaAt < 15 * 60 * 1000) return state.gamma;
  try {
    const j = await fetchJson('https://cdn.cboe.com/api/global/delayed_quotes/options/_SPX.json', 60000,
      { Referer: 'https://www.cboe.com/' });
    const spot = j.data.current_price;
    const today = new Date();
    const byStrike = {};
    let nearest = null;
    for (const o of j.data.options) {
      const m = o.option.match(/^SPXW?(\d{6})([CP])(\d{8})$/);
      if (!m) continue;
      const exp = '20' + m[1].slice(0, 2) + '-' + m[1].slice(2, 4) + '-' + m[1].slice(4, 6);
      if (new Date(exp + 'T23:59:59') < today) continue;
      if (!nearest || exp < nearest) nearest = exp;
    }
    for (const o of j.data.options) {
      const m = o.option.match(/^SPXW?(\d{6})([CP])(\d{8})$/);
      if (!m) continue;
      const exp = '20' + m[1].slice(0, 2) + '-' + m[1].slice(2, 4) + '-' + m[1].slice(4, 6);
      if (exp !== nearest) continue;
      const strike = parseInt(m[3], 10) / 1000;
      if (Math.abs(strike - spot) / spot > 0.12) continue;
      const gex = (o.gamma || 0) * (o.open_interest || 0) * 100 * spot * spot * 0.01;
      byStrike[strike] = (byStrike[strike] || 0) + (m[2] === 'C' ? gex : -gex);
    }
    const strikes = Object.keys(byStrike).map(Number).sort((x, y) => x - y);
    if (!strikes.length) throw new Error('no gamma strikes');
    let magnet = strikes[0];
    for (const s of strikes) if (Math.abs(byStrike[s]) > Math.abs(byStrike[magnet])) magnet = s;
    let cum = 0, flip = null;
    for (const s of strikes) {
      const before = cum; cum += byStrike[s];
      if (before !== 0 && Math.sign(before) !== Math.sign(cum)) { flip = s; break; }
    }
    const above = strikes.filter(s => s > spot).sort((x, y) => Math.abs(byStrike[y]) - Math.abs(byStrike[x]))[0] || null;
    const below = strikes.filter(s => s < spot).sort((x, y) => Math.abs(byStrike[y]) - Math.abs(byStrike[x]))[0] || null;
    const top = strikes.slice().sort((x, y) => Math.abs(byStrike[y]) - Math.abs(byStrike[x])).slice(0, 8)
      .map(s => ({ strike: s, gex: Math.round(byStrike[s] / 1e6) }));
    state.gamma = { spot: r2(spot), expiry: nearest, magnet, flip, targetAbove: above, targetBelow: below,
                    top, source: 'CBOE (متأخر)', readingAt: new Date().toISOString() };
    gammaAt = Date.now();
    saveState();
  } catch (e) { console.error('gamma failed:', e.message); }
  return state.gamma;
}

/* ---------- المسح ---------- */
let scanning = false, lastScanStartAt = 0, scanProgress = null, lastScanStats = null;
async function pool(items, workers, fn) {
  let idx = 0, done = 0;
  async function worker() {
    while (idx < items.length) {
      const it = items[idx++];
      try { await fn(it); } catch (e) { /* رمز واحد فاشل لا يوقف المسح */ }
      done++;
      if (scanProgress) scanProgress.done = done;
    }
  }
  await Promise.all(Array.from({ length: workers }, worker));
}

/* كاش نتيجة كل رمز/فريم لفترة الشمعة الحالية: الشموع المغلقة لا تتغير داخل
   الشمعة الجارية، فلا داعي لإعادة جلب 2289 طلبًا كل 5 دقائق. يتجدد الكاش
   بعد إغلاق شمعة جديدة بدقيقتين (مهلة لوصول الشمعة المغلقة لمصدر البيانات). */
const jobCache = new Map();
function bucketOf(sym, tfKey) {
  const nowSec = Math.floor(Date.now() / 1000) - 120;
  if (tfKey === '15m') return 'q' + Math.floor(nowSec / 900);
  if (tfKey === '1wk') return 'w' + Math.floor(nowSec / 604800);
  if (tfKey === '60m') return 'h' + Math.floor(nowSec / 3600);
  const tz = sym.market === 'US' ? 'America/New_York' : 'Asia/Riyadh';
  const closeHour = sym.market === 'US' ? 16 : 15;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const g = t => parts.find(x => x.type === t).value;
  const mins = parseInt(g('hour'), 10) * 60 + parseInt(g('minute'), 10);
  return 'd' + g('year') + g('month') + g('day') + (mins >= closeHour * 60 + 2 ? 'c' : 'o');
}

async function scan(force, bypassCache) {
  if (scanning) return state.dashboard;
  if (!force && Date.now() - lastScanStartAt < 5 * 60 * 1000) return state.dashboard;
  scanning = true;
  lastScanStartAt = Date.now();
  const started = Date.now();
  const prev = state.dashboard || {};
  try {
    const jobs = [];
    for (const s of SYMBOLS) {
      jobs.push({ sym: s, tf: '1wk' });
      jobs.push({ sym: s, tf: '1d' });
      jobs.push({ sym: s, tf: '60m' });
      jobs.push({ sym: s, tf: '15m' });
    }
    scanProgress = { total: jobs.length, done: 0 };
    const signals = [];
    const pinned = [];
    const counts = {};
    const stats = { ok: 0, failed: 0, cached: 0 };
    // نبض السوق والجاما بالتوازي مع المسح، ولا يحجبان نشر الإشارات
    const pulseP = fetchPulse().catch(() => prev.pulse || null);
    const gammaP = fetchGamma(false).catch(() => state.gamma);
    let lastPublish = 0;
    const publish = (partial, pulse, gamma) => {
      // لا تستبدل آخر مسح مكتمل/البذرة بقائمة جزئية أصغر منها أثناء المسح
      if (partial && prev.signals && signals.length < prev.signals.length) return;
      const sorted = signals.slice().sort((x, y) => y.barTime - x.barTime);
      state.dashboard = {
        lastRefresh: partial ? (prev.lastRefresh || null) : new Date().toISOString(),
        seeded: partial ? !!prev.seeded : false,
        partial: !!partial,
        scanSeconds: Math.round((Date.now() - started) / 1000),
        symbolsCount: SYMBOLS.length,
        usCount: SYMBOLS.filter(s => s.market === 'US').length,
        saCount: SYMBOLS.filter(s => s.market === 'SA').length,
        signals: sorted, counts: Object.assign({}, counts),
        pinned: pinned.slice().sort((x, y) => PINNED.indexOf(x.symbol) - PINNED.indexOf(y.symbol) || ['1wk','1d','60m','15m'].indexOf(x.tf) - ['1wk','1d','60m','15m'].indexOf(y.tf)),
        pulse: pulse || prev.pulse || null,
        gamma: gamma || state.gamma || prev.gamma || null,
        stats: Object.assign({}, stats)
      };
    };
    const addSignals = list => {
      for (const sigObj of list) {
        const key = sigObj.market + '|' + sigObj.tf + '|' + sigObj.type;
        counts[key] = (counts[key] || 0) + 1;
        signals.push(sigObj);
      }
      // نشر تدريجي: الشركات تظهر تباعًا أثناء المسح بدل انتظار اكتماله كله
      if (Date.now() - lastPublish > 3000) { lastPublish = Date.now(); publish(true); }
    };
    await pool(jobs, 32, async job => {
      const cacheKey = job.sym.market + '|' + job.sym.symbol + '|' + job.tf;
      const bucket = bucketOf(job.sym, job.tf);
      if (!bypassCache) {
        const hit = jobCache.get(cacheKey);
        if (hit && hit.bucket === bucket) { stats.cached++; if (hit.pinnedCard) pinned.push(hit.pinnedCard); addSignals(hit.list); return; }
      }
      let data;
      try { data = await fetchBars(job.sym, job.tf); }
      catch (e) { stats.failed++; return; }
      stats.ok++;
      const list = [];
      let pinnedCard = null;
      if (data && data.rows.length >= 80) {
        const res = analyze(data.rows, job.tf, job.sym.market);
        if (res) {
          if (PINNED.includes(job.sym.symbol)) {
            pinnedCard = {
              market: job.sym.market, symbol: job.sym.symbol, name: job.sym.name,
              tf: job.tf, tfLabel: TF[job.tf].label, type: 'pinned', pinned: true,
              price: r2(data.price || res.close),
              changePct: res.prevClose ? r2((res.close - res.prevClose) / res.prevClose * 100) : null,
              barTime: res.barTime,
              closeTime: new Date((res.barTime + TF[job.tf].durSec) * 1000).toISOString(),
              entry: res.entry, trend: res.trend, fib: res.fib, compliance: null
            };
          }
          for (const sig of res.signals) {
            // قواعد العرض بالفريم والسوق
            const isDiv = sig.type === 'divBull' || sig.type === 'divBear';
            if (job.tf === '1wk' && !isDiv) continue; // الأسبوعي للدايفر فقط
            if (job.sym.market === 'SA' && job.tf === '15m' && !isDiv) continue; // السعودي 15 دقيقة للدايفر بالموقع فقط
            if (sig.type === 'sweep' && job.tf !== '1d' && job.tf !== '60m') continue;
            if (sig.type === 'white' && (job.sym.market !== 'SA' || (job.tf !== '1d' && job.tf !== '60m'))) continue;
            list.push({
              market: job.sym.market, symbol: job.sym.symbol, name: job.sym.name,
              tf: job.tf, tfLabel: TF[job.tf].label, type: sig.type,
              price: r2(data.price || res.close),
              changePct: res.prevClose ? r2((res.close - res.prevClose) / res.prevClose * 100) : null,
              barTime: res.barTime,
              closeTime: new Date((res.barTime + TF[job.tf].durSec) * 1000).toISOString(),
              entry: res.entry, trend: res.trend, fib: res.fib,
              momentum: sig.momentum != null ? sig.momentum : null,
              sweptSupport: sig.sweptSupport != null ? sig.sweptSupport : null,
              sweepStop: sig.sweepStop != null ? sig.sweepStop : null,
              divKind: sig.divKind || null,
              compliance: (PINNED.includes(job.sym.symbol) || job.sym.symbol === 'TASI') ? null : 'غير مؤكدة'
            });
          }
        }
      }
      jobCache.set(cacheKey, { bucket, list, pinnedCard });
      if (pinnedCard) pinned.push(pinnedCard);
      addSignals(list);
    });
    // لا ننتظر الجاما أكثر من 25 ثانية؛ إن تأخرت تصل بالطلب التالي من state.gamma
    const [pulse, gamma] = await Promise.all([
      pulseP,
      Promise.race([gammaP, new Promise(r => setTimeout(() => r(state.gamma), 25000))])
    ]);
    lastScanStats = Object.assign({}, stats);
    if (signals.length || !prev.signals || !prev.signals.length) {
      publish(false, pulse, gamma);
      saveState();
    } else {
      // مسح فشل كليًا (حظر مصدر البيانات مثلًا): أبقِ آخر إشارات معروفة ولا تفرّغ الموقع
      console.error('scan produced no signals, keeping previous dashboard. stats:', JSON.stringify(stats));
      state.dashboard = prev;
    }
    console.log('scan done:', signals.length, 'signals,', SYMBOLS.length, 'symbols,',
      state.dashboard.scanSeconds + 's', JSON.stringify(stats));
    return state.dashboard;
  } catch (e) {
    console.error('scan failed:', e.message);
    if (prev.signals) state.dashboard = prev;
    return state.dashboard;
  } finally { scanning = false; scanProgress = null; }
}
setInterval(() => { scan(false); }, 60 * 1000);
scan(true);

/* ---------- شارت الشركة ---------- */
async function chartData(market, symbol, tfKey) {
  const sym = ALL_SYMBOLS.find(s => s.market === market && s.symbol === symbol);
  if (!sym || !TF[tfKey]) return null;
  const data = await fetchBars(sym, tfKey);
  if (!data) return null;
  const rows = data.rows.slice(-60);
  const res = analyze(data.rows, tfKey, market);
  const gamma = state.gamma;
  let gammaLines = null;
  if (gamma && market === 'US' && gamma.spot && data.price) {
    const ratio = data.price / gamma.spot;
    gammaLines = {
      magnet: r2(gamma.magnet * ratio),
      above: gamma.targetAbove ? r2(gamma.targetAbove * ratio) : null,
      below: gamma.targetBelow ? r2(gamma.targetBelow * ratio) : null
    };
  }
  return {
    market, symbol, name: sym.name, tf: tfKey, tfLabel: TF[tfKey].label,
    price: r2(data.price), bars: rows, entry: res ? res.entry : null,
    trend: res ? res.trend : null, fib: res ? res.fib : null, gammaLines
  };
}

/* ---------- خادم الويب ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(resolve => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 100000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
let lastManualRefresh = 0;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/health') return sendJson(res, 200, { ok: true, scanning, progress: scanProgress, stats: lastScanStats, signals: state.dashboard && state.dashboard.signals ? state.dashboard.signals.length : 0, lastRefresh: state.dashboard && state.dashboard.lastRefresh });
    if (p === '/api/dashboard' && req.method === 'GET') {
      if (!scanning && Date.now() - lastScanStartAt >= 5 * 60 * 1000) scan(false);
      return sendJson(res, 200, Object.assign({}, state.dashboard || { signals: [], counts: {} },
        { gamma: state.gamma || (state.dashboard && state.dashboard.gamma) || null,
          usage: usageView(), scanning, progress: scanProgress }));
    }
    if (p === '/api/visit' && req.method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, { usage: recordVisit(body.deviceId) });
    }
    if (p === '/api/refresh' && req.method === 'POST') {
      if (Date.now() - lastManualRefresh < 60 * 1000) return sendJson(res, 429, { error: 'انتظر دقيقة بين كل تحديث يدوي' });
      lastManualRefresh = Date.now();
      scan(true, true); // تحديث يدوي: جلب جديد متجاوزًا الكاش
      return sendJson(res, 200, { ok: true, scanning: true });
    }
    if (p === '/api/chart' && req.method === 'GET') {
      const data = await chartData(url.searchParams.get('market'), url.searchParams.get('symbol'), url.searchParams.get('tf') || '60m');
      if (!data) return sendJson(res, 404, { error: 'غير موجود' });
      return sendJson(res, 200, data);
    }
    const file = p === '/' ? '/index.html' : p;
    const full = path.join(ROOT, 'public', path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
    if (!full.startsWith(path.join(ROOT, 'public'))) { res.writeHead(403); return res.end('Forbidden'); }
    fs.readFile(full, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('غير موجود'); }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
      res.end(data);
    });
  } catch (e) {
    console.error(e);
    sendJson(res, 500, { error: 'خطأ داخلي' });
  }
});
server.listen(PORT, () => console.log('فلتر مطور إعصار الموجة يعمل على المنفذ', PORT, '— رموز:', SYMBOLS.length));
