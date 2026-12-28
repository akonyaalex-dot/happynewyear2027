const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
// Әдепкі құпия сөз (хостингте ADMIN_PASSWORD орта өзгерішімен ауыстыруға болады)
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'qwerty2027@';
const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_DRAWS = 10; // рандомайзерді барлығы 10 рет қана өткізуге болады
const DATA_FILE = path.join(__dirname, 'data.json');
const INDEX = path.join(__dirname, 'index.html');

function genToken() {
  return crypto.randomBytes(24).toString('hex');
}

function loadData() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const students = Array.isArray(d.students) ? d.students : [];
    let winners = Array.isArray(d.winners) ? d.winners : [];
    // Ескі пішімнен көшіру: бір ғана pick болған болса — оны бірінші жеңімпаз етеміз
    if (!winners.length && d.pick && d.pick.name) {
      winners = [{
        studentId: (d.pick.id !== undefined ? d.pick.id : null),
        name: d.pick.name,
        pickedAt: d.pick.pickedAt || Date.now(),
        round: 1
      }];
    }
    return { students, winners, seq: Number(d.seq) || (students.length + 1) };
  } catch (e) { /* ignore */ }
  return { students: [], winners: [], seq: 1 };
}

let data = loadData();
let migrated = false;
for (const s of data.students) {
  if (!s.token) { s.token = genToken(); migrated = true; }
}

function saveData() {
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) {
    try { fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2)); }
    catch (e2) { console.error('save failed:', e2.message); }
  }
}
if (migrated) saveData();

// ---- admin session (бір белсенді токен) ----
let adminToken = null;
let adminTokenExpires = 0;

function isAdminToken(t) {
  return !!t && t === adminToken && Date.now() < adminTokenExpires;
}
function isAdmin(req) {
  return isAdminToken(req.headers['x-admin-token']);
}

// ---- students ----
function findStudentByToken(token) {
  if (!token || typeof token !== 'string') return null;
  return data.students.find((s) => s.token === token) || null;
}
function findStudentById(id) {
  return data.students.find((s) => s.id === id) || null;
}
function winnerIds() {
  return new Set(data.winners.map((w) => w.studentId));
}
function onlineStudentIds() {
  const ids = new Set();
  for (const c of clients) {
    if (c.studentId !== null && c.studentId !== undefined && findStudentById(c.studentId)) {
      ids.add(c.studentId);
    }
  }
  return ids;
}
function ownStudent(s) {
  return { id: s.id, name: s.name, createdAt: s.createdAt };
}
function publicStudent(s, onlineIds, wIds) {
  return {
    id: s.id,
    name: s.name,
    createdAt: s.createdAt,
    online: onlineIds.has(s.id),
    winner: wIds.has(s.id)
  };
}

// ---- state payload ----
// Қоғамдық нұсқада есімдер тізімі берілмейді (тек саны мен жеңімпаздар).
// Толық тізім тек студент (жеке кабинет) немесе админ токеніне беріледі.
function statePayload(student, admin) {
  const done = data.winners.length;
  const payload = {
    count: data.students.length,
    onlineCount: onlineStudentIds().size,
    drawsDone: done,
    maxDraws: MAX_DRAWS,
    remaining: Math.max(0, MAX_DRAWS - done),
    winners: data.winners,
    latestPick: done ? data.winners[done - 1] : null,
    meId: student ? student.id : null,
    isAdmin: !!admin
  };
  if (student || admin) {
    const onlineIds = onlineStudentIds();
    const wIds = winnerIds();
    payload.students = data.students.map((s) => publicStudent(s, onlineIds, wIds));
  }
  return payload;
}

// ---- real-time clients (SSE) ----
const clients = new Set();

function sendTo(client, type, payload) {
  try {
    client.res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`);
  } catch (e) {
    clients.delete(client);
  }
}

function revalidateClient(client) {
  const stu = client.studentTokenVal ? findStudentByToken(client.studentTokenVal) : null;
  client.studentId = stu ? stu.id : null;
  client.isAdmin = isAdminToken(client.adminTokenVal);
  return stu;
}

function broadcastState() {
  for (const client of Array.from(clients)) {
    const stu = revalidateClient(client);
    sendTo(client, 'state', statePayload(stu, client.isAdmin));
  }
}

function broadcastPick(winner) {
  for (const client of Array.from(clients)) {
    sendTo(client, 'pick', winner);
  }
}

function invalidateStudentClients(studentId) {
  for (const client of clients) {
    if (client.studentId === studentId) {
      client.studentId = null;
      client.studentTokenVal = null;
    }
  }
}

// ---- helpers ----
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > 100000) { tooLarge = true; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return resolve({ body: null, error: 'Сұраныс тым үлкен' });
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({ body: {}, error: null });
      try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return resolve({ body: null, error: 'Қате JSON пішімі' });
        }
        resolve({ body: parsed, error: null });
      } catch (e) {
        resolve({ body: null, error: 'Қате JSON пішімі' });
      }
    });
    req.on('error', () => resolve({ body: null, error: 'Қате сұраныс' }));
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function validateName(raw) {
  if (typeof raw !== 'string') return { error: 'Аты-жөнін енгізіңіз' };
  const name = raw.replace(/\s+/g, ' ').trim();
  if (name.length < 2) return { error: 'Аты-жөнін толық енгізіңіз' };
  if (name.length > 80) return { error: 'Аты-жөні тым ұзын (80 таңбадан аспуы керек)' };
  if (!/\p{L}/u.test(name)) return { error: 'Аты-жөнінде әріптер болуы керек' };
  return { name };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-token, x-student-token');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    if (p === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }

    // Main page
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      try {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(INDEX));
      } catch (e) {
        res.writeHead(500);
        return res.end('index not found');
      }
    }

    // State: қоғамдық қысқаша нұсқа немесе авторизацияланған толық тізім
    if (req.method === 'GET' && p === '/api/state') {
      const stu = findStudentByToken(req.headers['x-student-token']);
      return json(res, 200, statePayload(stu, isAdmin(req)));
    }

    // SSE stream — real-time updates
    if (req.method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*'
      });
      res.write('retry: 3000\n\n');
      const client = {
        res,
        studentTokenVal: url.searchParams.get('studentToken') || null,
        adminTokenVal: url.searchParams.get('adminToken') || null,
        studentId: null,
        isAdmin: false,
        hb: null
      };
      const stu = revalidateClient(client);
      clients.add(client);
      sendTo(client, 'state', statePayload(stu, client.isAdmin));
      if (client.studentId !== null) broadcastState(); // presence өзгерді
      client.hb = setInterval(() => {
        try { res.write(': hb\n\n'); } catch (e) { /* closed */ }
      }, 25000);
      req.on('close', () => {
        clearInterval(client.hb);
        const wasStudent = client.studentId !== null;
        clients.delete(client);
        if (wasStudent) broadcastState();
      });
      return;
    }

    // ---- student registration / cabinet entry ----
    // Аты-жөні бұрын тіркелген болса — сол студенттің кабинеті қайта ашылады (дубль жасалмайды).
    if (req.method === 'POST' && p === '/api/students') {
      const { body, error } = await readBody(req);
      if (error) return json(res, 400, { error });
      const v = validateName(body.name);
      if (v.error) return json(res, 400, { error: v.error });
      const key = v.name.toLowerCase();
      const existing = data.students.find((s) => s.name.toLowerCase() === key);
      if (existing) {
        existing.token = genToken(); // жаңа токен (кабинетке қайта кіру)
        saveData();
        broadcastState();
        return json(res, 200, { student: ownStudent(existing), token: existing.token, existing: true });
      }
      const st = { id: data.seq++, name: v.name, createdAt: Date.now(), token: genToken() };
      data.students.push(st);
      saveData();
      broadcastState();
      return json(res, 201, { student: ownStudent(st), token: st.token, existing: false });
    }

    // Current student (жеке кабинет сессиясын тексеру)
    if (req.method === 'GET' && p === '/api/me') {
      const stu = findStudentByToken(req.headers['x-student-token']);
      if (stu) return json(res, 200, { student: ownStudent(stu) });
      return json(res, 401, { error: 'Сессия табылмады' });
    }

    // ---- admin auth ----
    if (req.method === 'POST' && p === '/api/admin/login') {
      const { body, error } = await readBody(req);
      if (error) return json(res, 400, { error });
      if (typeof body.password === 'string' && body.password === ADMIN_PASSWORD) {
        adminToken = genToken();
        adminTokenExpires = Date.now() + ADMIN_SESSION_MS;
        console.log('admin logged in');
        return json(res, 200, { token: adminToken });
      }
      return json(res, 401, { error: 'Қате құпия сөз' });
    }

    if (req.method === 'POST' && p === '/api/admin/logout') {
      if (isAdmin(req)) {
        adminToken = null;
        adminTokenExpires = 0;
        broadcastState();
      }
      return json(res, 200, { ok: true });
    }

    if (req.method === 'GET' && p === '/api/admin/me') {
      if (isAdmin(req)) return json(res, 200, { admin: true });
      return json(res, 401, { admin: false });
    }

    // ---- admin-only: delete student ----
    if (req.method === 'DELETE' && p.startsWith('/api/students/')) {
      if (!isAdmin(req)) return json(res, 403, { error: 'Тек админге рұқсат етілген' });
      const id = Number(p.split('/').pop());
      if (!Number.isInteger(id)) return json(res, 400, { error: 'Қате id' });
      const before = data.students.length;
      data.students = data.students.filter((s) => s.id !== id);
      if (data.students.length === before) {
        return json(res, 404, { error: 'Студент табылмады' });
      }
      saveData();
      invalidateStudentClients(id);
      broadcastState();
      return json(res, 200, { ok: true });
    }

    // ---- admin-only: randomizer draw ----
    // Ережелер: ең көбі 10 таңдау; бір студент қайта таңдалмайды;
    // таңдау тек сол сәтте кіріп отырған (online) студенттер арасынан.
    if (req.method === 'POST' && p === '/api/pick') {
      if (!isAdmin(req)) return json(res, 403, { error: 'Тек админге рұқсат етілген' });
      await readBody(req); // body бос болуы мүмкін — дренаж
      if (data.winners.length >= MAX_DRAWS) {
        return json(res, 409, { error: 'Рандомайзер аяқталды: барлығы 10 таңдау жасалып қойды.' });
      }
      const onlineIds = onlineStudentIds();
      const wIds = winnerIds();
      const eligible = data.students.filter((s) => onlineIds.has(s.id) && !wIds.has(s.id));
      if (!eligible.length) {
        return json(res, 400, { error: 'Таңдау үшін кіріп отырған студент жоқ, немесе олардың бәрі бұрын таңдалып қойған.' });
      }
      const s = eligible[Math.floor(Math.random() * eligible.length)];
      const winner = {
        studentId: s.id,
        name: s.name,
        pickedAt: Date.now(),
        round: data.winners.length + 1
      };
      data.winners.push(winner);
      saveData();
      broadcastPick(winner);
      broadcastState();
      return json(res, 200, Object.assign({}, winner, {
        drawsDone: data.winners.length,
        remaining: MAX_DRAWS - data.winners.length
      }));
    }

    // ---- admin-only: clear everything (студенттер + жеңімпаздар + санауыш) ----
    if (req.method === 'POST' && p === '/api/clear') {
      if (!isAdmin(req)) return json(res, 403, { error: 'Тек админге рұқсат етілген' });
      await readBody(req);
      data.students = [];
      data.winners = [];
      saveData();
      for (const client of clients) {
        client.studentId = null;
        client.studentTokenVal = null;
      }
      broadcastState();
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('handler error:', e && e.message);
    if (!res.headersSent) json(res, 500, { error: 'Сервер қатесі' });
    else { try { res.end(); } catch (e2) { /* ignore */ } }
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`happynewyear2027 server running at http://0.0.0.0:${PORT}`);
});
