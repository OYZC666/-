'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 8000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const TMP_ROOT = path.join(process.env.TMPDIR || os.tmpdir(), 'file-assistant');
const RELAY_DIR = path.join(TMP_ROOT, 'relay');

const ROOM_IDLE_MS = 2 * 60 * 60 * 1000; // 空房间保留 2 小时
const RELAY_TTL_MS = 30 * 60 * 1000; // 中转文件保留 30 分钟
const MAX_RELAY_BYTES = 1024 * 1024 * 1024; // 单文件中转上限 1GiB
const MAX_JSON_BYTES = 96 * 1024;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

fs.mkdirSync(RELAY_DIR, { recursive: true });

/** @type {Map<string, {code: string, creatorPeerId: string, peers: Map<string, {res: import('node:http').ServerResponse, role: string, device: string}>, createdAt: number, lastActive: number}>} */
const rooms = new Map();
/** @type {Map<string, {room: string, id: string, filePath: string, size: number, name: string, mime: string, createdAt: number}>} */
const relayFiles = new Map();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_JSON_BYTES) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function randomCode() {
  let code = '';
  const bytes = crypto.randomBytes(6);
  for (let i = 0; i < 6; i += 1) {
    code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return code;
}

function newPeerId() {
  return crypto.randomBytes(12).toString('hex');
}

function normalizeCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

function createRoom() {
  let code = randomCode();
  while (rooms.has(code)) code = randomCode();
  const room = {
    code,
    creatorPeerId: newPeerId(),
    peers: new Map(),
    createdAt: Date.now(),
    lastActive: Date.now(),
  };
  rooms.set(code, room);
  return room;
}

function roomPayload(room) {
  return {
    code: room.code,
    peers: [...room.peers.entries()].map(([peerId, client]) => ({
      peerId,
      role: client.role,
      device: client.device,
    })),
  };
}

function sseWrite(res, event, data) {
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    /* client gone */
  }
}

function broadcast(room, event, data, exceptPeerId) {
  for (const [peerId, client] of room.peers) {
    if (peerId === exceptPeerId) continue;
    sseWrite(client.res, event, data);
    room.lastActive = Date.now();
  }
}

function deviceLabel(value) {
  return value === 'mobile' ? 'mobile' : 'desktop';
}

function handleCreateRoom(req, res) {
  const room = createRoom();
  sendJson(res, 200, {
    ok: true,
    code: room.code,
    peerId: room.creatorPeerId,
    role: 'host',
  });
}

async function handleJoinRoom(req, res) {
  let body;
  try {
    body = await readJson(req);
  } catch {
    return sendJson(res, 400, { ok: false, error: 'INVALID_REQUEST' });
  }
  const code = normalizeCode(body.code);
  const room = rooms.get(code);
  if (!room) {
    return sendJson(res, 404, { ok: false, error: 'ROOM_NOT_FOUND' });
  }
  const requested = typeof body.peerId === 'string' && /^[a-f0-9]{16,32}$/.test(body.peerId)
    ? body.peerId
    : null;

  let peerId = requested;
  let role = 'guest';
  if (peerId && peerId === room.creatorPeerId) {
    role = 'host';
  } else {
    const onlineOthers = [...room.peers.keys()].filter((id) => id !== peerId);
    if (onlineOthers.length >= 2) {
      return sendJson(res, 409, { ok: false, error: 'ROOM_FULL' });
    }
    if (!peerId) peerId = newPeerId();
  }
  room.lastActive = Date.now();
  sendJson(res, 200, { ok: true, code: room.code, peerId, role });
}

function handleEvents(req, res, url) {
  const code = normalizeCode(url.searchParams.get('room'));
  const peerId = String(url.searchParams.get('peer') || '');
  const device = deviceLabel(url.searchParams.get('device'));
  const room = rooms.get(code);
  if (!room) {
    return sendJson(res, 404, { ok: false, error: 'ROOM_NOT_FOUND' });
  }
  if (!/^[a-f0-9]{16,32}$/.test(peerId)) {
    return sendJson(res, 400, { ok: false, error: 'INVALID_PEER' });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  res.write('retry: 2500\n\n');

  const previous = room.peers.get(peerId);
  if (previous) {
    try {
      previous.res.end();
    } catch {
      /* ignore */
    }
  }
  const role = peerId === room.creatorPeerId ? 'host' : 'guest';
  const client = { res, role, device };
  room.peers.set(peerId, client);
  room.lastActive = Date.now();

  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      /* ignore */
    }
  }, 15000);

  sseWrite(res, 'hello', {
    role,
    device,
    ...roomPayload(room),
  });
  broadcast(room, 'peer-joined', { peerId, role, device }, peerId);

  req.on('close', () => {
    clearInterval(heartbeat);
    const current = room.peers.get(peerId);
    if (current && current.res === res) {
      room.peers.delete(peerId);
      broadcast(room, 'peer-left', { peerId }, peerId);
    }
    room.lastActive = Date.now();
    if (room.peers.size === 0) {
      setTimeout(() => {
        const latest = rooms.get(room.code);
        if (latest && latest.peers.size === 0 && Date.now() - latest.lastActive > ROOM_IDLE_MS) {
          rooms.delete(room.code);
        }
      }, ROOM_IDLE_MS + 1000);
    }
  });
}

async function handleSignal(req, res) {
  let body;
  try {
    body = await readJson(req);
  } catch {
    return sendJson(res, 400, { ok: false, error: 'INVALID_REQUEST' });
  }
  const room = rooms.get(normalizeCode(body.room));
  if (!room) return sendJson(res, 404, { ok: false, error: 'ROOM_NOT_FOUND' });
  const from = typeof body.from === 'string' ? body.from : '';
  let delivered = 0;
  for (const [peerId, client] of room.peers) {
    if (peerId === from) continue;
    sseWrite(client.res, 'signal', { from, data: body.data });
    delivered += 1;
  }
  room.lastActive = Date.now();
  sendJson(res, 200, { ok: true, delivered });
}

async function handleNotify(req, res) {
  let body;
  try {
    body = await readJson(req);
  } catch {
    return sendJson(res, 400, { ok: false, error: 'INVALID_REQUEST' });
  }
  const room = rooms.get(normalizeCode(body.room));
  if (!room) return sendJson(res, 404, { ok: false, error: 'ROOM_NOT_FOUND' });
  const from = typeof body.from === 'string' ? body.from : '';
  let delivered = 0;
  for (const [peerId, client] of room.peers) {
    if (peerId === from) continue;
    sseWrite(client.res, 'notify', { from, data: body.data });
    delivered += 1;
  }
  room.lastActive = Date.now();
  sendJson(res, 200, { ok: true, delivered });
}

function safeFileName(name) {
  const clean = String(name || 'file')
    .replace(/[\u0000-\u001f\u007f/\\]/g, '_')
    .trim()
    .slice(0, 180);
  return clean || 'file';
}

function handleRelayUpload(req, res, url, code, id) {
  const room = rooms.get(normalizeCode(code));
  if (!room) return sendJson(res, 404, { ok: false, error: 'ROOM_NOT_FOUND' });
  const from = String(url.searchParams.get('from') || '');
  const peersOnline = [...room.peers.keys()].filter((pid) => pid !== from).length;
  if (peersOnline === 0) {
    return sendJson(res, 409, { ok: false, error: 'PEER_OFFLINE' });
  }
  if (!/^[a-zA-Z0-9-]{8,64}$/.test(id)) {
    return sendJson(res, 400, { ok: false, error: 'INVALID_ID' });
  }
  const declared = Number(req.headers['content-length'] || 0);
  if (declared && declared > MAX_RELAY_BYTES) {
    return sendJson(res, 413, { ok: false, error: 'FILE_TOO_LARGE', max: MAX_RELAY_BYTES });
  }

  const meta = {
    room: normalizeCode(code),
    id,
    filePath: path.join(RELAY_DIR, `${normalizeCode(code)}-${id}.bin`),
    size: 0,
    name: safeFileName(url.searchParams.get('name')),
    mime: String(url.searchParams.get('mime') || 'application/octet-stream').slice(0, 120),
    createdAt: Date.now(),
  };

  const out = fs.createWriteStream(meta.filePath);
  let received = 0;
  let aborted = false;

  const cleanup = () => {
    out.destroy();
    fs.rm(meta.filePath, { force: true }, () => {});
  };

  req.on('data', (chunk) => {
    if (aborted) return;
    received += chunk.length;
    if (received > MAX_RELAY_BYTES) {
      aborted = true;
      cleanup();
      sendJson(res, 413, { ok: false, error: 'FILE_TOO_LARGE', max: MAX_RELAY_BYTES });
      req.destroy();
    }
  });
  req.on('error', () => {
    aborted = true;
    cleanup();
  });
  req.pipe(out);

  out.on('error', () => {
    aborted = true;
    cleanup();
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'WRITE_FAILED' });
  });
  out.on('finish', () => {
    if (aborted) return;
    meta.size = received;
    const key = `${meta.room}/${meta.id}`;
    relayFiles.set(key, meta);
    broadcast(room, 'relay-file', {
      id: meta.id,
      name: meta.name,
      size: meta.size,
      mime: meta.mime,
      from,
      url: `/api/relay/${meta.room}/${meta.id}?name=${encodeURIComponent(meta.name)}`,
    }, from);
    sendJson(res, 200, { ok: true, id: meta.id, size: meta.size });
  });
}

function handleRelayDownload(req, res, url, code, id) {
  const key = `${normalizeCode(code)}/${id}`;
  const meta = relayFiles.get(key);
  if (!meta) return sendJson(res, 404, { ok: false, error: 'FILE_NOT_FOUND' });
  fs.stat(meta.filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      relayFiles.delete(key);
      return sendJson(res, 404, { ok: false, error: 'FILE_NOT_FOUND' });
    }
    const encodedName = encodeURIComponent(meta.name);
    res.writeHead(200, {
      'Content-Type': meta.mime || 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`,
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(meta.filePath).pipe(res);
  });
}

function serveStatic(req, res, url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendJson(res, 400, { ok: false, error: 'BAD_PATH' });
  }
  if (pathname === '/' || pathname === '') pathname = '/index.html';
  const target = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + path.sep)) {
    return sendJson(res, 403, { ok: false, error: 'FORBIDDEN' });
  }
  fs.stat(target, (err, stat) => {
    if (err || !stat.isFile()) {
      // 未知前端路由回退到首页
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (readErr, html) => {
        if (readErr) return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
        res.writeHead(200, {
          'Content-Type': MIME['.html'],
          'Content-Length': html.length,
          'Cache-Control': 'no-cache',
        });
        res.end(html);
      });
    }
    const ext = path.extname(target).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=600',
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(target).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(res, 400, { ok: false, error: 'BAD_REQUEST' });
  }
  const { pathname } = url;
  const method = req.method || 'GET';

  try {
    if (pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, service: 'file-assistant', rooms: rooms.size });
    }
    if (pathname === '/api/rooms' && method === 'POST') {
      return handleCreateRoom(req, res);
    }
    if (pathname === '/api/rooms/join' && method === 'POST') {
      return await handleJoinRoom(req, res);
    }
    if (pathname === '/api/events' && method === 'GET') {
      return handleEvents(req, res, url);
    }
    if (pathname === '/api/signal' && method === 'POST') {
      return await handleSignal(req, res);
    }
    if (pathname === '/api/notify' && method === 'POST') {
      return await handleNotify(req, res);
    }

    const relayMatch = pathname.match(/^\/api\/relay\/([A-Za-z0-9]+)\/([A-Za-z0-9-]+)$/);
    if (relayMatch) {
      const [, code, id] = relayMatch;
      if (method === 'POST' || method === 'PUT') return handleRelayUpload(req, res, url, code, id);
      if (method === 'GET' || method === 'HEAD') return handleRelayDownload(req, res, url, code, id);
      return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
    }
    if (method !== 'GET' && method !== 'HEAD') {
      return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
    }
    return serveStatic(req, res, url);
  } catch (err) {
    console.error('[request-error]', pathname, err && err.message);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'INTERNAL_ERROR' });
  }
});

setInterval(() => {
  const now = Date.now();
  for (const [key, meta] of relayFiles) {
    if (now - meta.createdAt > RELAY_TTL_MS) {
      relayFiles.delete(key);
      fs.rm(meta.filePath, { force: true }, () => {});
    }
  }
  for (const [code, room] of rooms) {
    if (room.peers.size === 0 && now - room.lastActive > ROOM_IDLE_MS) {
      rooms.delete(code);
    }
  }
}, 60 * 1000).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[file-assistant] listening on 0.0.0.0:${PORT}`);
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
process.on('SIGINT', () => {
  server.close(() => process.exit(0));
});
