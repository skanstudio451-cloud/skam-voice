// SKAM Voice - السيرفر (نسخة 3): كود دخول قصير + فصل سيرفرات روبلوكس + مكالمات + مدى الصوت
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');

const SECRET = process.env.SECRET || 'CHANGE_ME';
const PORT = process.env.PORT || 3000;

// مدى الصوت حسب وضع المتكلم: 1 همس، 2 عادي، 3 صراخ (بوحدة studs)
const RANGES = {
  1: { full: 2,  max: 15 },
  2: { full: +process.env.FULL_DIST || 8, max: +process.env.MAX_DIST || 60 },
  3: { full: 20, max: 120 },
};
const SPK = { full: 3, max: 25 }; // مدى سماع السبيكر حول صاحب الجوال

// أقصى عدد اتصالات صوتية لكل لاعب (يحمي الأجهزة الضعيفة لما يكون التجمّع كبير)
const MAX_LINKS = +process.env.MAX_LINKS || 14;
const LINK_MARGIN = 1.15;  // هامش بسيط فوق المدى عشان الاتصال يكون جاهز قبل ما يقرب

// اختياري: خادم TURN خاص فيك من إعدادات Render (TURN_URLS مفصولة بفاصلة + TURN_USER + TURN_PASS)
const TURN = process.env.TURN_URLS
  ? [{ urls: process.env.TURN_URLS.split(',').map(x => x.trim()), username: process.env.TURN_USER || '', credential: process.env.TURN_PASS || '' }]
  : [];

const players = new Map(); // token -> {userId,name,pos,muted,mode,ws,code,server}
const callsBy = new Map(); // serverId -> [{a,b,spkA,spkB}]
const listensBy = new Map(); // serverId -> [{listener,target}]  (مراقبة باتجاه واحد)

const send = (ws, o) => ws && ws.readyState === 1 && ws.send(JSON.stringify(o));
const byUserId = id => [...players.values()].find(p => p.userId === Number(id));
const connected = () => [...players.values()].filter(p => p.ws);
const mates = me => connected().filter(p => p !== me && p.server === me.server);
const dist = (a, b) => Math.hypot(a.pos[0]-b.pos[0], a.pos[1]-b.pos[1], a.pos[2]-b.pos[2]);
const fall = (d, r) => d <= r.full ? 1 : d >= r.max ? 0 : Math.pow(1 - (d - r.full) / (r.max - r.full), 2);

// مين يحتاج اتصال WebRTC مع مين: فقط القريبين (أو مكالمة/تنصت)، وبحد أقصى لكل لاعب.
// النتيجة متماثلة: لو A موصول بـ B فـ B موصول بـ A، عشان ما يصير فتح وقفل متكرر.
function computeLinks(list, calls, listens) {
  const links = new Map(list.map(p => [p.userId, []]));
  if (list.length < 2) return links;
  const byId = new Map(list.map(p => [p.userId, p]));

  const forced = new Set();
  const key = (x, y) => x < y ? x + ':' + y : y + ':' + x;
  for (const c of calls) {
    if (byId.has(c.a) && byId.has(c.b)) forced.add(key(c.a, c.b));
    for (const x of list) {   // السبيكر: اللي حول صاحب الجوال يحتاج يسمع الطرف الثاني
      if (x.userId === c.a || x.userId === c.b) continue;
      const A = byId.get(c.a), B = byId.get(c.b);
      if (c.spkA && A && B && dist(x, A) < SPK.max) forced.add(key(x.userId, B.userId));
      if (c.spkB && A && B && dist(x, B) < SPK.max) forced.add(key(x.userId, A.userId));
    }
  }
  for (const l of listens) if (byId.has(l.listener) && byId.has(l.target)) forced.add(key(l.listener, l.target));

  const pairs = [];
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const a = list[i], b = list[j];
    const d = dist(a, b);
    const reach = Math.max((RANGES[a.mode] || RANGES[2]).max, (RANGES[b.mode] || RANGES[2]).max) * LINK_MARGIN;
    const isForced = forced.has(key(a.userId, b.userId));
    if (isForced || d <= reach) pairs.push({ a, b, d: isForced ? -1 : d });
  }
  pairs.sort((x, y) => x.d - y.d);   // الأقرب أولاً

  const deg = new Map();
  for (const p of pairs) {
    const da = deg.get(p.a.userId) || 0, db = deg.get(p.b.userId) || 0;
    if (da >= MAX_LINKS || db >= MAX_LINKS) continue;
    deg.set(p.a.userId, da + 1); deg.set(p.b.userId, db + 1);
    links.get(p.a.userId).push(p.b.userId);
    links.get(p.b.userId).push(p.a.userId);
  }
  return links;
}

// ===== الصوت الاحتياطي عبر السيرفر =====
// لو الاتصال المباشر بين لاعبين ما ضبط (شبكة أحدهم تمنعه) يطلب المستمع الصوت من هنا.
// ما نمرر إلا اللي مسموح له يسمعه فعلاً (vols > 0)، فما يقدر أحد يتنصت على البعيدين.
const relayTargets = me => connected().filter(q =>
  q !== me && q.server === me.server && q.relay && q.relay.has(me.userId) && q.vols && q.vols[me.userId] > 0);
function updateRelayNeed(o) {
  const on = !o.muted && relayTargets(o).length > 0;
  if (o.relayOn !== on) { o.relayOn = on; send(o.ws, { type: 'relay-need', on }); }
}
function relayAudio(me, buf) {
  if (me.muted || buf.length < 5 || buf.length > 400) return;
  const sec = Math.floor(Date.now() / 1000);
  if (me.rSec !== sec) { me.rSec = sec; me.rN = 0; }
  if (++me.rN > 50) return;                       // 25 حزمة بالثانية هو الطبيعي
  const head = Buffer.alloc(8); head.writeDoubleLE(me.userId, 0);
  const pkt = Buffer.concat([head, buf]);
  for (const q of relayTargets(me)) if (q.ws.readyState === 1 && q.ws.bufferedAmount < 32768) q.ws.send(pkt);
}

function pushVolumes(sid) {
  const list = connected().filter(p => p.server === sid);
  const calls = callsBy.get(sid) || [];
  const listens = listensBy.get(sid) || [];
  const byId = new Map(list.map(p => [p.userId, p]));
  const links = computeLinks(list, calls, listens);

  // نحسب الجدول كامل أول: كم يسمع كل لاعب كل لاعب
  const all = new Map();
  for (const a of list) {
    const vols = {};
    for (const b of list) {
      if (a === b) continue;
      // المدى يتبع مدى صوت المتكلم (همس / عادي / صياح)
      vols[b.userId] = +fall(dist(a, b), RANGES[b.mode] || RANGES[2]).toFixed(3);
    }
    for (const c of calls) {
      const A = byId.get(c.a), B = byId.get(c.b);
      if (a === A && B) vols[B.userId] = 1;            // طرفا المكالمة يسمعون بعض بأي مسافة
      else if (a === B && A) vols[A.userId] = 1;
      else if (a !== A && a !== B && A && B) {         // السبيكر: اللي حول الجوال يسمعون الطرف الثاني
        if (c.spkA) vols[B.userId] = Math.max(vols[B.userId] || 0, 0.8 * fall(dist(a, A), SPK));
        if (c.spkB) vols[A.userId] = Math.max(vols[A.userId] || 0, 0.8 * fall(dist(a, B), SPK));
      }
    }
    for (const l of listens) {                         // المراقب يسمع هدفه بصوت كامل (اتجاه واحد)
      if (l.listener === a.userId && byId.get(l.target)) vols[l.target] = 1;
    }
    // ما نسمع إلا اللي عندنا معه اتصال فعلاً (عشان القائمة ما تكذب على اللاعب)
    const set = new Set(links.get(a.userId) || []);
    for (const k of Object.keys(vols)) if (!set.has(+k)) delete vols[k];
    all.set(a.userId, vols);
  }

  for (const a of list) {
    const vols = all.get(a.userId) || {};
    a.vols = vols;
    // heard = كم يسمعك هو. يخلي اللاعب يعرف إذا الطرف الثاني ما يسمعه وليش
    const heard = {};
    for (const b of (links.get(a.userId) || [])) {
      const other = all.get(b) || {};
      heard[b] = other[a.userId] || 0;
    }
    send(a.ws, { type: 'vol', vols, heard, mode: a.mode || 2, links: links.get(a.userId) || [] });
  }
  for (const a of list) updateRelayNeed(a);
}

function setMute(o, v) {
  o.muted = v;
  send(o.ws, { type: 'muted', muted: v });
  updateRelayNeed(o);
  for (const q of mates(o)) send(q.ws, { type: 'peer-mute', userId: o.userId, muted: v });
}

function readBody(req) {
  return new Promise(res => {
    let s = ''; req.on('data', c => { s += c; if (s.length > 1e6) req.destroy(); });
    req.on('end', () => { try { res(JSON.parse(s)); } catch { res(null); } });
  });
}

// حماية كود الدخول: 8 محاولات فاشلة كل 10 دقايق لكل جهاز
const fails = new Map();
const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
function blocked(ip) {
  const e = fails.get(ip);
  if (!e) return false;
  if (Date.now() > e.reset) { fails.delete(ip); return false; }
  return e.n >= 8;
}
function addFail(ip) {
  const e = fails.get(ip);
  if (!e || Date.now() > e.reset) fails.set(ip, { n: 1, reset: Date.now() + 10 * 60 * 1000 });
  else e.n++;
}
setInterval(() => { for (const [ip, e] of fails) if (Date.now() > e.reset) fails.delete(ip); }, 60 * 1000);

const VERSION = 'v7-relay';   // افتح /api/version عشان تتأكد أن آخر نسخة منشورة

const json = (res, code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/api/version') {
    return json(res, 200, { version: VERSION, players: players.size, online: connected().length, up: Math.round(process.uptime()) });
  }
  if (req.method === 'GET' && req.url.startsWith('/api/resolve')) {
    const ip = clientIp(req);
    if (blocked(ip)) return json(res, 429, { error: 'many' });
    const c = (new URL(req.url, 'http://x').searchParams.get('c') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const hit = c.length === 6 ? [...players.entries()].find(([, o]) => o.code === c && !o.ws) : null;
    if (!hit) { addFail(ip); return json(res, 404, { error: 'invalid' }); }
    return json(res, 200, { token: hit[0], name: hit[1].name });
  }
  if (req.method === 'POST' && req.url === '/api/sync') {
    const b = await readBody(req);
    if (!b || b.secret !== SECRET) { res.writeHead(403); return res.end(); }
    const sid = String(b.server || '0');
    const seen = new Set();
    for (const p of b.players || []) {
      seen.add(p.token);
      let o = players.get(p.token);
      if (!o) { o = { userId: p.userId, name: p.name, pos: [0,0,0], muted: false, mode: 2, ws: null, code: null, server: sid }; players.set(p.token, o); }
      o.server = sid; o.name = p.name; o.pos = [p.x, p.y, p.z];
      o.mode = [1, 2, 3].includes(p.mode) ? p.mode : 2;
      if (typeof p.code === 'string' && /^[A-Z0-9]{6}$/.test(p.code)) o.code = p.code;
    }
    callsBy.set(sid, (Array.isArray(b.calls) ? b.calls : []).slice(0, 100)
      .map(c => ({ a: +c.a, b: +c.b, spkA: !!c.spkA, spkB: !!c.spkB })));
    listensBy.set(sid, (Array.isArray(b.listens) ? b.listens : []).slice(0, 100)
      .map(l => ({ listener: +l.listener, target: +l.target })));
    for (const [t, o] of players) if (o.server === sid && !seen.has(t)) {   // نمسح لاعبين هذا السيرفر فقط
      if (o.ws) { send(o.ws, { type: 'kicked' }); o.ws.close(); }
      players.delete(t);
    }
    const states = {};
    for (const [t, o] of players) if (o.server === sid) states[t] = { connected: !!o.ws, muted: o.muted };
    try { pushVolumes(sid); } catch (e) { console.error('pushVolumes failed:', e && e.message); }
    return json(res, 200, { states });
  }
  if (req.method === 'POST' && (req.url === '/api/mute' || req.url === '/api/toggle')) {
    const b = await readBody(req);
    if (!b || b.secret !== SECRET) { res.writeHead(403); return res.end(); }
    const o = players.get(b.token);
    if (o && o.ws) setMute(o, typeof b.muted === 'boolean' ? b.muted : !o.muted);
    res.writeHead(200); return res.end('ok');
  }
  fs.readFile(path.join(__dirname, 'index.html'), (e, d) => {
    // بدون كاش: عشان اللاعبين ياخذون آخر نسخة من الصفحة مباشرة بعد أي تحديث
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Pragma': 'no-cache',
    });
    res.end(d);
  });
});

const wss = new WebSocketServer({ server, maxPayload: 65536 });
// نبضة: نتخلص من الاتصالات الميتة بدل ما تبقى لاعبين وهميين يحاول الباقي يتصل فيهم
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { try { ws.terminate(); } catch {} continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 25000);

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const token = new URL(req.url, 'http://x').searchParams.get('t');
  const me = players.get(token);
  if (!me) { send(ws, { type: 'error', msg: 'الرابط غير صالح أو انتهى. ادخل الماب وخذ رابط جديد.' }); return ws.close(); }
  if (me.ws) me.ws.close();
  me.ws = ws; me.muted = false; me.relay = new Set(); me.vols = {}; me.relayOn = false;
  const peers = mates(me).map(p => ({ userId: p.userId, name: p.name, muted: p.muted }));
  send(ws, { type: 'hello', me: { userId: me.userId, name: me.name }, peers, ice: TURN });
  for (const q of mates(me)) send(q.ws, { type: 'peer-join', peer: { userId: me.userId, name: me.name } });

  ws.on('error', () => {});
  ws.on('message', (raw, isBinary) => {
    if (me.ws !== ws) return;
    if (isBinary) return relayAudio(me, raw);
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m) return;
    if (m.type === 'signal') {
      const t = byUserId(m.to);
      if (t && t.server === me.server) send(t.ws, { type: 'signal', from: me.userId, data: m.data });
    } else if (m.type === 'mute') {
      setMute(me, !!m.muted);
    } else if (m.type === 'relay') {
      const from = Number(m.from);
      if (m.on && me.relay.size < 100) me.relay.add(from); else me.relay.delete(from);
      const t = byUserId(from);
      if (t && t.ws && t.server === me.server) updateRelayNeed(t);
    }
  });
  ws.on('close', () => {
    if (me.ws === ws) {
      me.ws = null;
      for (const q of mates(me)) send(q.ws, { type: 'peer-leave', userId: me.userId });
    }
  });
});

process.on('uncaughtException', e => console.error('uncaught:', e && e.stack || e));
process.on('unhandledRejection', e => console.error('unhandled:', e && e.stack || e));

server.listen(PORT, () => console.log('SKAM Voice ' + VERSION + ' running on :' + PORT));
