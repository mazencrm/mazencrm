/**
 * mazencrm-push — Web Push for the CRM Mazen app.
 *
 * Routes (all JSON, CORS limited to the GitHub Pages origin):
 *   POST /subscribe  {device, sub:{endpoint, keys:{p256dh, auth}}}  register/replace a device
 *   POST /sync       {device, followups:[{id, name, dueAt}]}        replace this device's follow-ups
 *   POST /test       {device}                                       send one test push now
 *   GET  /pending?k=<device>                                        what the service worker should show
 *   POST /unsubscribe{device}                                       forget a device
 *
 * A scheduled trigger runs every minute, sends a "tickle" push for anything due,
 * and the service worker fetches /pending to get the client names.
 */

const DEFAULT_APP_ORIGIN = 'https://mazencrm.github.io';
const ALERT_LEAD_MS = 60 * 60 * 1000; // notify one hour before the follow-up

/* المتغير APP_ORIGIN في wrangler.toml بيحدد مين مسموح له يكلم السيرفر ده.
   كل نسخة مكتب بتتحط على نفس الـorigin (مسار مختلف)، فالقيمة الافتراضية بتغطي الحالة العادية. */
let APP_ORIGIN = DEFAULT_APP_ORIGIN;
function applyEnv(env) {
  APP_ORIGIN = (env && env.APP_ORIGIN) ? String(env.APP_ORIGIN) : DEFAULT_APP_ORIGIN;
}
function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': APP_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Pin',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders() },
  });
}

function bad(msg, status) {
  return json({ ok: false, error: msg }, status || 400);
}

/* ---------- base64url ---------- */
function b64urlFromBytes(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlFromString(str) {
  return b64urlFromBytes(new TextEncoder().encode(str));
}
function bytesFromB64url(s) {
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

/* ---------- VAPID (ES256 JWT) ---------- */
async function vapidKey(env) {
  const pub = bytesFromB64url(env.VAPID_PUBLIC); // 65 bytes: 0x04 || X || Y
  const d = bytesFromB64url(env.VAPID_PRIVATE);  // 32 bytes
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    d: b64urlFromBytes(d),
    x: b64urlFromBytes(pub.slice(1, 33)),
    y: b64urlFromBytes(pub.slice(33, 65)),
    ext: true,
  };
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
}

async function vapidAuth(endpoint, env) {
  const aud = new URL(endpoint).origin;
  const header = b64urlFromString(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64urlFromString(JSON.stringify({
    aud,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: env.VAPID_SUBJECT,
  }));
  const signingInput = header + '.' + payload;
  const key = await vapidKey(env);
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    new TextEncoder().encode(signingInput)
  );
  return 'vapid t=' + signingInput + '.' + b64urlFromBytes(new Uint8Array(sig)) + ', k=' + env.VAPID_PUBLIC;
}

/* ---------- push send (no payload: the service worker fetches the details) ---------- */
async function sendPush(row, env) {
  const auth = await vapidAuth(row.endpoint, env);
  const res = await fetch(row.endpoint, {
    method: 'POST',
    headers: {
      'Authorization': auth,
      'TTL': '3600',
      'Urgency': 'high',
    },
  });
  return res;
}

/* ---------- helpers ---------- */
function isDeviceId(s) {
  return typeof s === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(s);
}

/* ---------- حماية: نطاقات خدمات الإشعارات المعروفة بس ---------- */
const PUSH_HOSTS = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  'web.push.apple.com',
  'notify.windows.com',
];
function isPushEndpoint(u) {
  try {
    const x = new URL(String(u));
    if (x.protocol !== 'https:') return false;
    const h = x.hostname.toLowerCase();
    return PUSH_HOSTS.some(function (d) { return h === d || h.endsWith('.' + d); });
  } catch (e) { return false; }
}

/* ---------- حد الطلبات (rate limit) — جدول rate_limits ---------- */
async function rateLimit(env, bucket, limit, windowSec) {
  try {
    const now = Date.now();
    const win = Math.floor(now / (windowSec * 1000));
    const k = bucket + '|' + win;
    const resetAt = (win + 1) * windowSec * 1000;
    await env.DB.prepare(
      'INSERT INTO rate_limits (k, n, reset_at) VALUES (?1, 1, ?2) ' +
      'ON CONFLICT(k) DO UPDATE SET n = n + 1'
    ).bind(k, resetAt).run();
    const row = await env.DB.prepare('SELECT n FROM rate_limits WHERE k = ?1').bind(k).first();
    if (Math.random() < 0.02) {
      env.DB.prepare('DELETE FROM rate_limits WHERE reset_at < ?1').bind(now).run().catch(function () {});
    }
    return !row || Number(row.n) <= limit;
  } catch (e) {
    return true; // الجدول لسه مش موجود؟ ما نكسرش الخدمة
  }
}
function tooMany() {
  return new Response(JSON.stringify({ ok: false, error: 'rate_limited', message: 'طلبات كتير. جرب بعد شوية.' }), {
    status: 429,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '60', ...corsHeaders() },
  });
}

async function readJson(req) {
  try {
    const t = await req.text();
    if (!t) return null;
    return JSON.parse(t);
  } catch (e) {
    return null;
  }
}

/* ---------- أكواد التفعيل (جهاز واحد لكل مكتب) ---------- */
function licenseCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 8; i++) {
    if (i === 4) out += '-';
    out += abc[Math.floor(Math.random() * abc.length)];
  }
  return out;
}
function maskDevice(d) {
  const v = String(d || '');
  return v ? (v.slice(0, 6) + '…') : '';
}
async function handleLicenseActivate(request, env) {
  const body = await readJson(request);
  const key = String((body && body.key) || '').trim();
  const code = String((body && body.code) || '').trim().toUpperCase();
  const device = String((body && body.device) || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) return bad('key');
  if (!/^[A-Z0-9-]{6,20}$/.test(code)) return json({ ok: false, error: 'bad_code', message: 'الكود غلط' }, 401);
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(device)) return bad('device');

  const row = await env.DB.prepare('SELECT code, device_id, revoked FROM licenses WHERE key = ?1').bind(key).first();
  if (!row) return json({ ok: false, error: 'bad_code', message: 'الكود غلط' }, 401);
  if (String(row.code).toUpperCase() !== code) {
    return json({ ok: false, error: 'bad_code', message: 'الكود غلط' }, 401);
  }
  if (Number(row.revoked)) {
    return json({ ok: false, error: 'revoked', message: 'التفعيل ده ملغي. كلم مزوون.' }, 403);
  }
  const bound = row.device_id ? String(row.device_id) : '';
  const now = Date.now();
  if (!bound) {
    await env.DB.prepare(
      'UPDATE licenses SET device_id = ?1, activated_at = ?2, updated_at = ?2 WHERE key = ?3'
    ).bind(device, now, key).run();
    return json({ ok: true, state: 'activated', activatedAt: now });
  }
  if (bound === device) return json({ ok: true, state: 'activated' });
  return json({
    ok: false, error: 'device_taken',
    message: 'الكود ده متسجل على جهاز تاني. لو غيرت موبايلك كلم مزوون.',
  }, 409);
}
async function handleLicenseStatus(env, url) {
  const key = String(url.searchParams.get('k') || '').trim();
  const device = String(url.searchParams.get('d') || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) return bad('key');
  const row = await env.DB.prepare('SELECT code, device_id, activated_at, revoked FROM licenses WHERE key = ?1').bind(key).first();
  if (!row) return json({ ok: true, state: 'none' });
  if (Number(row.revoked)) return json({ ok: true, state: 'revoked' });
  const bound = row.device_id ? String(row.device_id) : '';
  if (!bound) return json({ ok: true, state: 'unbound' });
  if (device && bound === device) {
    return json({ ok: true, state: 'activated', activatedAt: Number(row.activated_at) || 0 });
  }
  return json({ ok: true, state: 'device_other' });
}
async function handleAdminLicense(request, env, url) {
  const gate = await adminGate(request, env, url);
  if (gate) return gate;
  const body = await readJson(request);
  const key = String((body && body.key) || '').trim();
  const action = String((body && body.action) || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) return bad('key');
  const now = Date.now();
  const row = await env.DB.prepare('SELECT code FROM licenses WHERE key = ?1').bind(key).first();
  if (action === 'new_code') {
    const code = licenseCode();
    await env.DB.prepare(
      'INSERT INTO licenses (key, code, device_id, activated_at, revoked, updated_at) VALUES (?1, ?2, NULL, 0, 0, ?3) ' +
      'ON CONFLICT(key) DO UPDATE SET code = ?2, device_id = NULL, activated_at = 0, revoked = 0, updated_at = ?3'
    ).bind(key, code, now).run();
    return json({ ok: true, key: key, code: code, state: 'unbound' });
  }
  if (!row) return json({ ok: false, error: 'no_license' }, 404);
  if (action === 'unbind') {
    await env.DB.prepare('UPDATE licenses SET device_id = NULL, updated_at = ?1 WHERE key = ?2').bind(now, key).run();
    return json({ ok: true, key: key, state: 'unbound' });
  }
  if (action === 'revoke') {
    await env.DB.prepare('UPDATE licenses SET revoked = 1, updated_at = ?1 WHERE key = ?2').bind(now, key).run();
    return json({ ok: true, key: key, state: 'revoked' });
  }
  if (action === 'reactivate') {
    await env.DB.prepare('UPDATE licenses SET revoked = 0, device_id = NULL, activated_at = 0, updated_at = ?1 WHERE key = ?2').bind(now, key).run();
    return json({ ok: true, key: key, state: 'unbound' });
  }
  if (action === 'clear') {
    await env.DB.prepare('DELETE FROM licenses WHERE key = ?1').bind(key).run();
    return json({ ok: true, key: key, state: 'none' });
  }
  return bad('action');
}

/* ---------- لوحة متابعة التجارب ---------- */
const TRIAL_OFFICES = [
  ['hamza', 'حمزة للعقارات'],
  ['aayan', 'أعيان للاستثمار والتسويق العقاري'],
  ['badr-elite', 'بدر إيليت للتسويق العقاري'],
  ['jasan', 'جاسان العقارية'],
  ['mediazoone', 'ميديا زون للاستثمار العقاري'],
  ['elfady', 'الفادى للعقارات'],
  ['walkthrough', 'نسخة تجربة (مزوون)'],
  ['benaya', 'بناية للتسويق العقاري'],
  ['alyabania', 'اليابانية للعقارات'],
  ['roots', 'Roots Real Estate'],
  ['lanner', 'Lanner العقارية'],
  ['b2c', 'B2C للاستثمار العقاري'],
  ['ofok', 'أفق للعقارات'],
  ['almasa', 'الماسة للتسويق العقاري'],
  ['alsamar', 'السمر للتسويق العقاري'],
  ['housepoint', 'هاوس بوينت ايجيبت'],
  ['pixel', 'بكسل للتسويق العقاري'],
  ['cochnir', 'كوتشنير للتسويق العقاري'],
  ['homefinder', 'Home Finder'],
  ['ildoro', 'Il Doro العقارية'],
  ['vanguard', 'Vanguard Properties'],
  ['theqa', 'الثقة للعقارات'],
  ['tantawy', 'سمسار طلبك - طنطاوي'],
  ['estatestreet', 'ايستيت ستريت'],
  ['gpr', 'جي بي آر العقارية'],
  ['fourc', '4C Real Estate'],
  ['jiran', 'جيران العقارية'],
];
const TRIAL_KEYS = TRIAL_OFFICES.map(function (o) { return o[0]; });
const ACTIVITY_KEYS = TRIAL_KEYS.concat(['mazen']);

/* يوم القاهرة بصيغة YYYY-MM-DD */
function cairoDay(ms) {
  try {
    return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Africa/Cairo' });
  } catch (e) {
    return new Date(ms).toISOString().slice(0, 10);
  }
}
const TRIAL_HOURS = 48;

function adminPinOf(request, url) {
  /* الرقم السري ييجي في الهيدر بس — ممنوع في الـURL عشان ما يتسجلش في اللوجز */
  const h = (request && request.headers && request.headers.get('X-Admin-Pin')) || '';
  return String(h).trim();
}
function adminOk(request, url, env) {
  const real = String(env.ADMIN_PIN || '');
  const pin = adminPinOf(request, url);
  return !!real && pin.length > 0 && pin === real;
}
/* حد للمحاولات: 5 غلط => قفل 15 دقيقة لنفس الـIP */
function clientIpOf(request) {
  const h = (request && request.headers) ? request.headers : null;
  const raw = (h && (h.get('CF-Connecting-IP') || h.get('X-Forwarded-For'))) || 'unknown';
  return String(raw).split(',')[0].trim().slice(0, 64) || 'unknown';
}
async function adminGate(request, env, url) {
  const ip = clientIpOf(request);
  const now = Date.now();
  const row = await env.DB.prepare('SELECT fails, blocked_until FROM admin_attempts WHERE ip = ?1').bind(ip).first();
  const blockedUntil = row ? Number(row.blocked_until) || 0 : 0;
  if (blockedUntil > now) {
    const mins = Math.max(1, Math.ceil((blockedUntil - now) / 60000));
    return json({ ok: false, error: 'locked', retryAfterMin: mins }, 429);
  }
  if (adminOk(request, url, env)) {
    if (row) await env.DB.prepare('DELETE FROM admin_attempts WHERE ip = ?1').bind(ip).run();
    return null;
  }
  const fails = (row ? Number(row.fails) || 0 : 0) + 1;
  if (fails > 5) {
    await env.DB.prepare(
      'INSERT INTO admin_attempts (ip, fails, blocked_until) VALUES (?1, 0, ?2) ' +
      'ON CONFLICT(ip) DO UPDATE SET fails = 0, blocked_until = ?2'
    ).bind(ip, now + 15 * 60000).run();
    return json({ ok: false, error: 'locked', retryAfterMin: 15 }, 429);
  }
  await env.DB.prepare(
    'INSERT INTO admin_attempts (ip, fails, blocked_until) VALUES (?1, ?2, 0) ' +
    'ON CONFLICT(ip) DO UPDATE SET fails = ?2'
  ).bind(ip, fails).run();
  return bad('unauthorized', 401);
}

/* ---------- نبضة النشاط: المكتب فتح التطبيق ---------- */
async function handleActivity(request, env) {
  const body = await readJson(request);
  const key = String((body && body.key) || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) return bad('key');
  if (ACTIVITY_KEYS.indexOf(key) === -1) return bad('key');
  const now = Date.now();
  const day = cairoDay(now);
  const row = await env.DB.prepare('SELECT day, day_n FROM activity WHERE key = ?1').bind(key).first();
  let n = 1;
  if (!row) {
    await env.DB.prepare('INSERT INTO activity (key, last_at, day, day_n) VALUES (?1, ?2, ?3, 1)').bind(key, now, day).run();
  } else {
    n = (row.day === day) ? Number(row.day_n) + 1 : 1;
    await env.DB.prepare('UPDATE activity SET last_at = ?1, day = ?2, day_n = ?3 WHERE key = ?4')
      .bind(now, day, n, key).run();
  }
  return json({ ok: true, key: key, day: day, opensToday: n });
}

async function handleAdminTrials(request, env, url) {
  const gate = await adminGate(request, env, url);
  if (gate) return gate;
  const { results } = await env.DB.prepare('SELECT key, start_at FROM trials').all();
  const map = {};
  for (const r of (results || [])) map[r.key] = Number(r.start_at);
  const lic = {};
  const lr = await env.DB.prepare('SELECT key, code, device_id, activated_at, revoked FROM licenses').all();
  for (const r of (lr.results || [])) lic[r.key] = r;
  const act = {};
  const ar = await env.DB.prepare('SELECT key, last_at, day, day_n FROM activity').all();
  for (const r of (ar.results || [])) act[r.key] = r;
  const now = Date.now();
  const today = cairoDay(now);
  const offices = TRIAL_OFFICES.map(function (o) {
    const st = map[o[0]];
    const L = lic[o[0]] || null;
    const left = st ? st + TRIAL_HOURS * 3600000 - now : null;
    let state = 'not_started';
    if (st) state = left <= 0 ? 'expired' : (left < 12 * 3600000 ? 'soon' : 'active');
    let licState = 'none';
    if (L) {
      if (Number(L.revoked)) licState = 'revoked';
      else if (L.device_id) licState = 'activated';
      else licState = 'unbound';
    }
    const A = act[o[0]] || null;
    return {
      key: o[0], name: o[1], startedAt: st || null, leftMs: left, state: state,
      activity: {
        lastAt: A ? Number(A.last_at) : null,
        day: A ? String(A.day) : null,
        opensToday: (A && String(A.day) === today) ? Number(A.day_n) : 0,
        today: today,
      },
      license: {
        state: licState,
        code: L ? String(L.code) : '',
        device: L ? maskDevice(L.device_id) : '',
        activatedAt: L ? (Number(L.activated_at) || 0) : 0,
      },
    };
  });
  return json({ ok: true, now: now, hours: TRIAL_HOURS, offices: offices });
}
async function handleAdminExtend(request, env, url) {
  const gate = await adminGate(request, env, url);
  if (gate) return gate;
  const body = await readJson(request);
  const key = String((body && body.key) || '');
  const hours = Number(body && body.hours);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) return bad('key');
  if (!isFinite(hours) || hours <= 0 || hours > 720) return bad('hours');
  const now = Date.now();
  const add = Math.round(hours * 3600000);
  const row = await env.DB.prepare('SELECT start_at FROM trials WHERE key = ?1').bind(key).first();
  if (row) {
    await env.DB.prepare('UPDATE trials SET start_at = start_at + ?1, updated_at = ?2 WHERE key = ?3')
      .bind(add, now, key).run();
  } else {
    await env.DB.prepare('INSERT INTO trials (key, start_at, updated_at) VALUES (?1, ?2, ?3)')
      .bind(key, now + add, now).run();
  }
  const after = await env.DB.prepare('SELECT start_at FROM trials WHERE key = ?1').bind(key).first();
  const startAt = after ? Number(after.start_at) : now + add;
  return json({ ok: true, key: key, startAt: startAt, leftMs: startAt + TRIAL_HOURS * 3600000 - now, now: now });
}

/* ---------- النسخ التجريبية: أول وقت بداية لكل مكتب ---------- */
async function handleTrialStart(request, env, url) {
  let key = '';
  if (request && request.method === 'POST') {
    const body = await readJson(request);
    key = String((body && body.key) || '');
  } else if (url) {
    key = String(url.searchParams.get('k') || '');
  }
  key = key.trim().slice(0, 64);
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(key)) return bad('key');
  /* مفتاح مكتب معروف بس — يمنع أي حد يملأ قاعدة البيانات بصفوف وهمية */
  if (TRIAL_KEYS.indexOf(key) === -1) return bad('key');

  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO trials (key, start_at, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO NOTHING'
  ).bind(key, now, now).run();
  const row = await env.DB.prepare('SELECT start_at FROM trials WHERE key = ?1').bind(key).first();
  return json({ ok: true, key: key, startAt: row ? Number(row.start_at) : now, now: now });
}

/* ---------- handlers ---------- */
async function handleSubscribe(req, env) {
  const body = await readJson(req);
  if (!body || !isDeviceId(body.device)) return bad('device');
  const sub = body.sub || {};
  const endpoint = String(sub.endpoint || '');
  const p256dh = String((sub.keys && sub.keys.p256dh) || '');
  const auth = String((sub.keys && sub.keys.auth) || '');
  if (!isPushEndpoint(endpoint) || !p256dh || !auth) return bad('subscription');
  if (endpoint.length > 900 || p256dh.length > 200 || auth.length > 100) return bad('subscription too long');

  await env.DB.prepare(
    `INSERT INTO devices (device, endpoint, p256dh, auth, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(device) DO UPDATE SET endpoint = ?2, p256dh = ?3, auth = ?4, updated_at = ?5`
  ).bind(body.device, endpoint, p256dh, auth, Date.now()).run();

  return json({ ok: true });
}

async function handleUnsubscribe(req, env) {
  const body = await readJson(req);
  if (!body || !isDeviceId(body.device)) return bad('device');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM followups WHERE device = ?1').bind(body.device),
    env.DB.prepare('DELETE FROM devices WHERE device = ?1').bind(body.device),
  ]);
  return json({ ok: true });
}

async function handleSync(req, env) {
  const body = await readJson(req);
  if (!body || !isDeviceId(body.device)) return bad('device');
  const list = Array.isArray(body.followups) ? body.followups : [];
  if (list.length > 2000) return bad('too many');

  const now = Date.now();
  const stmts = [env.DB.prepare('DELETE FROM followups WHERE device = ?1').bind(body.device)];
  for (const item of list) {
    if (!item) continue;
    const id = String(item.id || '').slice(0, 64);
    const name = String(item.name || '').slice(0, 120);
    const dueAt = Number(item.dueAt);
    if (!id || !isFinite(dueAt) || dueAt <= 0) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO followups (id, device, name, due_at, notify_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET name = ?3, due_at = ?4, notify_at = ?5, updated_at = ?6
         WHERE followups.device = ?2`
      ).bind(id, body.device, name, dueAt, dueAt - ALERT_LEAD_MS, now)
    );
  }
  await env.DB.batch(stmts);
  return json({ ok: true, count: stmts.length - 1 });
}

async function handlePending(url, env) {
  const device = url.searchParams.get('k') || '';
  if (!isDeviceId(device)) return bad('device');
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `SELECT id, name, due_at FROM followups
     WHERE device = ?1 AND sent_at IS NOT NULL AND shown_at IS NULL
     ORDER BY due_at ASC LIMIT 20`
  ).bind(device).all();

  if (results && results.length) {
    const stmts = results.map((r) =>
      env.DB.prepare('UPDATE followups SET shown_at = ?1 WHERE id = ?2').bind(now, r.id)
    );
    await env.DB.batch(stmts);
  }
  return json({ ok: true, items: (results || []).map((r) => ({ name: r.name, dueAt: r.due_at })) });
}

async function handleTest(req, env) {
  const body = await readJson(req);
  if (!body || !isDeviceId(body.device)) return bad('device');
  const row = await env.DB.prepare(
    'SELECT endpoint, p256dh, auth FROM devices WHERE device = ?1'
  ).bind(body.device).first();
  if (!row) return bad('no device', 404);
  try {
    const res = await sendPush(row, env);
    return json({ ok: res.ok, status: res.status });
  } catch (e) {
    return json({ ok: false, error: String(e && e.message ? e.message : e) }, 502);
  }
}

/* ---------- scheduled: send the tickles ---------- */
async function runDue(env) {
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `SELECT f.id, f.name, f.due_at, d.device, d.endpoint, d.p256dh, d.auth
     FROM followups f JOIN devices d ON d.device = f.device
     WHERE f.notify_at <= ?1 AND f.sent_at IS NULL
     ORDER BY f.notify_at ASC LIMIT 50`
  ).bind(now).all();

  if (!results || !results.length) return { sent: 0 };

  const dead = [];
  let sent = 0;
  for (const row of results) {
    try {
      const res = await sendPush(row, env);
      if (res.status === 404 || res.status === 410) {
        dead.push(row.device);
        await env.DB.prepare('DELETE FROM followups WHERE device = ?1').bind(row.device).run();
        await env.DB.prepare('DELETE FROM devices WHERE device = ?1').bind(row.device).run();
      } else {
        sent++;
        await env.DB.prepare('UPDATE followups SET sent_at = ?1 WHERE id = ?2').bind(now, row.id).run();
      }
    } catch (e) {
      // leave it unsent; the next run retries
    }
  }
  return { sent, dead: dead.length };
}

/* ---------- entry ---------- */
export default {
  async fetch(request, env, ctx) {
    applyEnv(env);
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const ip = clientIpOf(request);
    const MIN = 60, HOUR = 3600;

    if (request.method === 'POST') {
      switch (url.pathname) {
        case '/subscribe':
          if (!await rateLimit(env, 'sub|' + ip, 30, MIN)) return tooMany();
          return handleSubscribe(request, env);
        case '/unsubscribe':
          if (!await rateLimit(env, 'unsub|' + ip, 30, MIN)) return tooMany();
          return handleUnsubscribe(request, env);
        case '/sync':
          if (!await rateLimit(env, 'sync|' + ip, 120, MIN)) return tooMany();
          return handleSync(request, env);
        case '/test':
          if (!await rateLimit(env, 'test|' + ip, 10, MIN)) return tooMany();
          return handleTest(request, env);
        case '/trial/start':
          if (!await rateLimit(env, 'trial|' + ip, 30, MIN)) return tooMany();
          return handleTrialStart(request, env, null);
        case '/admin/extend':
          if (!await rateLimit(env, 'adm|' + ip, 60, MIN)) return tooMany();
          return handleAdminExtend(request, env, null);
        case '/license/activate':
          if (!await rateLimit(env, 'act|' + ip, 10, HOUR)) return tooMany();
          return handleLicenseActivate(request, env);
        case '/activity':
          if (!await rateLimit(env, 'act2|' + ip, 120, MIN)) return tooMany();
          return handleActivity(request, env);
        case '/admin/license':
          if (!await rateLimit(env, 'adm|' + ip, 60, MIN)) return tooMany();
          return handleAdminLicense(request, env, null);
      }
    }

    if (request.method === 'GET') {
      if (url.pathname === '/pending') {
        const dev = String(url.searchParams.get('k') || '').slice(0, 64);
        if (!await rateLimit(env, 'pend|' + ip, 120, MIN)) return tooMany();
        if (dev && !await rateLimit(env, 'penddev|' + dev, 60, MIN)) return tooMany();
        return handlePending(url, env);
      }
      if (url.pathname === '/health') return json({ ok: true, service: 'crm-push', at: Date.now() });
      if (url.pathname === '/trial/start') {
        if (!await rateLimit(env, 'trial|' + ip, 30, MIN)) return tooMany();
        return handleTrialStart(null, env, url);
      }
      if (url.pathname === '/admin/trials') {
        if (!await rateLimit(env, 'adm|' + ip, 60, MIN)) return tooMany();
        return handleAdminTrials(request, env, url);
      }
      if (url.pathname === '/license/status') {
        if (!await rateLimit(env, 'stat|' + ip, 120, MIN)) return tooMany();
        return handleLicenseStatus(env, url);
      }
    }

    return bad('not found', 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runDue(env));
  },
};

// build trigger: initial Workers Builds deploy
