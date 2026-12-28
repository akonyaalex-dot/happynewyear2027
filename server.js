const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000;
const DATA_FILE = path.join(__dirname, 'data.json');
const INDEX = path.join(__dirname, 'index.html');

function loadData() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (Array.isArray(d.students)) {
      return { students: d.students, pick: d.pick || null, seq: d.seq || 1 };
    }
  } catch (e) { /* ignore */ }
  return { students: [], pick: null, seq: 1 };
}

let data = loadData();

function saveData() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('save failed:', e.message);
  }
}

// ---- admin session (single active token) ----
let adminToken = null;
let adminTokenExpires = 0;

function isAdmin(req) {
  const t = req.headers['x-admin-token'];
  return !!t && t === adminToken && Date.now() < adminTokenExpires;
}

// ---- real-time clients (SSE) ----
const clients = new Set();

function broadcast(type, payload) {
  const raw = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(raw);
    } catch (e) {
      clients.delete(res);
    }
  }
}

function broadcastState() {
  broadcast('state', { students: data.students, pick: data.pick });
}

function broadcastPresence() {
  broadcast('presence', { online: clients.size });
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => {
      b += c;
      if (b.length > 100000) req.destroy();
    });
    req.on('end', () => {
      try { resolve(JSON.parse(b || '{}')); } catch (e) { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-admin-token');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  if (req.method === 'OPTIONS') {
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

  // Full state
  if (req.method === 'GET' && p === '/api/state') {
    return json(res, 200, { students: data.students, pick: data.pick });
  }

  // SSE stream — real-time updates for everyone watching
  if (req.method === 'GET' && p === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*'
    });
    res.write('retry: 3000\n\n');
    clients.add(res);
    broadcastPresence();
    res.write(`event: state\ndata: ${JSON.stringify({ students: data.students, pick: data.pick })}\n\n`);
    const hb = setInterval(() => {
      try { res.write(': hb\n\n'); } catch (e) { /* closed */ }
    }, 25000);
    req.on('close', () => {
      clearInterval(hb);
      clients.delete(res);
      broadcastPresence();
    });
    return;
  }

  // ---- admin auth ----
  if (req.method === 'POST' && p === '/api/admin/login') {
    const body = await readBody(req);
    if (body.password && body.password === ADMIN_PASSWORD) {
      adminToken = crypto.randomBytes(24).toString('hex');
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
    }
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && p === '/api/admin/me') {
    if (isAdmin(req)) return json(res, 200, { admin: true });
    return json(res, 401, { admin: false });
  }

  // ---- public: registration only ----
  if (req.method === 'POST' && p === '/api/students') {
    const body = await readBody(req);
    const name = String(body.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!name) {
      return json(res, 400, { error: 'Аты-жөні қажет' });
    }
    const st = { id: data.seq++, name, createdAt: Date.now() };
    data.students.push(st);
    saveData();
    broadcastState();
    return json(res, 201, st);
  }

  // ---- everything below is admin-only ----
  if (!isAdmin(req)) {
    return json(res, 403, { error: 'Тек админге рұқсат етілген' });
  }

  if (req.method === 'DELETE' && p.startsWith('/api/students/')) {
    const id = Number(p.split('/').pop());
    const before = data.students.length;
    data.students = data.students.filter((s) => s.id !== id);
    if (data.students.length !== before) {
      saveData();
      broadcastState();
    }
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && p === '/api/pick') {
    if (!data.students.length) {
      return json(res, 400, { error: 'Тіркелген студент жоқ' });
    }
    const s = data.students[Math.floor(Math.random() * data.students.length)];
    data.pick = { name: s.name, id: s.id, pickedAt: Date.now() };
    saveData();
    broadcast('pick', data.pick);
    return json(res, 200, data.pick);
  }

  if (req.method === 'POST' && p === '/api/reset-pick') {
    data.pick = null;
    saveData();
    broadcastState();
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && p === '/api/clear') {
    data.students = [];
    data.pick = null;
    saveData();
    broadcastState();
    return json(res, 200, { ok: true });
  }

  if (p === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }

  json(res, 404, { error: 'not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Giveaway server running at http://0.0.0.0:${PORT}`);
  console.log(`Admin password: ${ADMIN_PASSWORD}`);
});
