'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 8000;
const BIND_HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const TMP_ROOT = path.join(process.env.TMPDIR || os.tmpdir(), 'file-assistant');
const RELAY_DIR = path.join(TMP_ROOT, 'relay');

const ROOM_IDLE_MS = 2 * 60 * 60 * 1000;
const RELAY_TTL_MS = 30 * 60 * 1000;
const MAX_RELAY_BYTES = 1024 * 1024 * 1024;
const MAX_JSON_BYTES = 96 * 1024;
const HEARTBEAT_MS = 15000;
const MAX_CHUNK_BYTES = 32 * 1024 * 1024;

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const CODE_RE = /^[A-Z0-9]{6}$/;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

/** @type {Map<string, Room>} */
const rooms = new Map();

const EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.zip': 'application/zip',
};

function normalizeMime(mime, name) {
  const value = String(mime || '');
  if (value && value !== 'application/octet-stream') return value;
  const ext = path.extname(String(name || '')).toLowerCase();
  return EXT_MIME[ext] || 'application/octet-stream';
}

function now() {
  return Date.now();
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
  return crypto.randomUUID();
}

function createRoom() {
  let code = randomCode();
  let guard = 0;
  while (rooms.has(code) && guard < 50) {
    code = randomCode();
    guard += 1;
  }
  const room = {
    code,
    createdAt: now(),
    lastActivity: now(),
    peers: new Map(),
    relay: new Map(),
  };
  rooms.set(code, room);
  return room;
}

function touch(room) {
  room.lastActivity = now();
}

const MAX_PEERS = 8;
const PEER_TIMEOUT_MS = 120 * 1000;

function isPeerOnline(peer, t) {
  if (!peer || !peer.res || peer.res.writableEnded) return false;
  return t - peer.lastSeen <= PEER_TIMEOUT_MS;
}

function onlinePeers(room) {
  const t = now();
  const list = [];
  for (const peer of room.peers.values()) {
    if (isPeerOnline(peer, t)) list.push(peer);
  }
  return list;
}

// 清理僵尸连接：微信/手机切后台后连接常被冻结，靠心跳超时判定离线并释放名额
function pruneOffline(room) {
  const t = now();
  const removed = [];
  for (const [id, peer] of room.peers) {
    if (isPeerOnline(peer, t)) continue;
    const idleFor = t - peer.lastSeen;
    const stale = peer.res ? idleFor > PEER_TIMEOUT_MS : idleFor > 30 * 1000;
    if (!stale) continue;
    if (peer.res && !peer.res.writableEnded) {
      try {
        peer.res.end();
      } catch {
        /* ignore */
      }
    }
    room.peers.delete(id);
    removed.push(id);
  }
  if (removed.length) {
    touch(room);
    for (const id of removed) broadcast(room, 'peer-left', { peerId: id });
  }
  return removed;
}

function roomPeers(room) {
  return onlinePeers(room).map((p) => ({ peerId: p.id, device: p.device, role: p.role }));
}

/* ---------------- HTTP 小工具 ---------------- */

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('PAYLOAD_TOO_LARGE'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('INVALID_JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sseSend(peer, event, data) {
  if (!peer || !peer.res || peer.res.writableEnded) return;
  try {
    peer.res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
  } catch {
    /* 忽略写入失败，close 事件会清理 */
  }
}

function broadcast(room, event, data, exceptPeerId) {
  for (const peer of room.peers.values()) {
    if (exceptPeerId && peer.id === exceptPeerId) continue;
    sseSend(peer, event, data);
  }
}

function otherPeer(room, peerId) {
  for (const peer of room.peers.values()) {
    if (peer.id !== peerId) return peer;
  }
  return null;
}

function hasOtherOnline(room, peerId) {
  return onlinePeers(room).some((p) => p.id !== peerId);
}

function contentDisposition(name) {
  const safe = String(name || 'file').replace(/[\r\n"]/g, '_');
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_');
  return "attachment; filename=\"" + ascii + "\"; filename*=UTF-8''" + encodeURIComponent(safe);
}

/* ---------------- 路由 ---------------- */

const server = http.createServer(async (req, res) => {
  const started = now();
  let url;
  try {
    url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  } catch {
    sendJson(res, 400, { ok: false, error: 'BAD_REQUEST' });
    return;
  }
  const pathname = decodeURIComponent(url.pathname);

  try {
    if (pathname === '/api/health') {
      sendJson(res, 200, { ok: true, service: 'file-assistant', rooms: rooms.size });
      return;
    }

    if (pathname === '/api/rooms' && req.method === 'POST') {
      const room = createRoom();
      const peer = {
        id: newPeerId(),
        device: 'desktop',
        role: 'host',
        res: null,
        joinedAt: now(),
        lastSeen: now(),
      };
      room.peers.set(peer.id, peer);
      sendJson(res, 200, { ok: true, code: room.code, peerId: peer.id, role: 'host' });
      return;
    }

    if (pathname === '/api/rooms/join' && req.method === 'POST') {
      const body = await readJson(req, MAX_JSON_BYTES);
      const code = String(body.code || '').toUpperCase();
      if (!CODE_RE.test(code)) {
        sendJson(res, 400, { ok: false, error: 'INVALID_CODE' });
        return;
      }
      const room = rooms.get(code);
      if (!room) {
        sendJson(res, 404, { ok: false, error: 'ROOM_NOT_FOUND' });
        return;
      }
      touch(room);
      pruneOffline(room);

      const wanted = String(body.peerId || '');
      const existing = wanted && ID_RE.test(wanted) ? room.peers.get(wanted) : null;
      if (existing) {
        if (existing.res && !existing.res.writableEnded) {
          try {
            existing.res.end();
          } catch {
            /* ignore */
          }
        }
        existing.res = null;
        existing.lastSeen = now();
        sendJson(res, 200, { ok: true, code: room.code, peerId: existing.id, role: existing.role });
        return;
      }

      // 一个房间允许多台设备；名额只统计在线设备
      if (onlinePeers(room).length >= MAX_PEERS) {
        sendJson(res, 409, { ok: false, error: 'ROOM_FULL', limit: MAX_PEERS });
        return;
      }

      const hasHost = Array.from(room.peers.values()).some((p) => p.role === 'host');
      const wantHost = body.role === 'host';
      const peer = {
        id: newPeerId(),
        device: body.device === 'mobile' ? 'mobile' : 'desktop',
        role: wantHost && !hasHost ? 'host' : 'guest',
        res: null,
        joinedAt: now(),
        lastSeen: now(),
      };
      room.peers.set(peer.id, peer);
      sendJson(res, 200, { ok: true, code: room.code, peerId: peer.id, role: peer.role });
      return;
    }

    if (pathname === '/api/alive' && req.method === 'POST') {
      const body = await readJson(req, MAX_JSON_BYTES);
      const room = rooms.get(String(body.room || '').toUpperCase());
      const peer = room ? room.peers.get(String(body.peer || '')) : null;
      if (!room || !peer) {
        sendJson(res, 404, { ok: false, error: 'PEER_GONE' });
        return;
      }
      peer.lastSeen = now();
      touch(room);
      sendJson(res, 200, { ok: true, online: onlinePeers(room).length });
      return;
    }

    if (pathname === '/api/events' && req.method === 'GET') {
      handleEvents(req, res, url);
      return;
    }

    if (pathname === '/api/signal' && req.method === 'POST') {
      const body = await readJson(req, MAX_JSON_BYTES);
      const room = rooms.get(String(body.room || '').toUpperCase());
      if (!room) {
        sendJson(res, 404, { ok: false, error: 'ROOM_NOT_FOUND' });
        return;
      }
      touch(room);
      const sender = room.peers.get(String(body.from || ''));
      if (sender) sender.lastSeen = now();
      broadcast(room, 'signal', { from: body.from, data: body.data }, body.from);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/api/notify' && req.method === 'POST') {
      const body = await readJson(req, MAX_JSON_BYTES);
      const room = rooms.get(String(body.room || '').toUpperCase());
      if (!room) {
        sendJson(res, 404, { ok: false, error: 'ROOM_NOT_FOUND' });
        return;
      }
      touch(room);
      const sender = room.peers.get(String(body.from || ''));
      if (sender) sender.lastSeen = now();
      broadcast(room, 'notify', { from: body.from, data: body.data }, body.from);
      sendJson(res, 200, { ok: true });
      return;
    }

    const relayMatch = pathname.match(/^\/api\/relay\/([A-Za-z0-9]+)\/([A-Za-z0-9_-]+)$/);
    if (relayMatch) {
      const code = relayMatch[1].toUpperCase();
      const id = relayMatch[2];
      if (req.method === 'POST' || req.method === 'PUT') {
        await handleRelayUpload(req, res, url, code, id);
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        handleRelayDownload(req, res, code, id, url);
        return;
      }
      sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
      return;
    }

    serveStatic(req, res, pathname);
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    if (!res.headersSent) {
      sendJson(res, status, { ok: false, error: (err && err.message) || 'SERVER_ERROR' });
    } else {
      res.end();
    }
  } finally {
    void started;
  }
});

/* ---------------- SSE ---------------- */

function handleEvents(req, res, url) {
  const code = String(url.searchParams.get('room') || '').toUpperCase();
  const peerId = String(url.searchParams.get('peer') || '');
  const device = url.searchParams.get('device') === 'mobile' ? 'mobile' : 'desktop';
  const room = rooms.get(code);
  const peer = room ? room.peers.get(peerId) : null;

  if (!room || !peer) {
    sendJson(res, 404, { ok: false, error: 'ROOM_NOT_FOUND' });
    return;
  }

  peer.device = device;
  peer.res = res;
  peer.lastSeen = now();
  touch(room);

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  sseSend(peer, 'hello', { role: peer.role, peers: roomPeers(room), limit: MAX_PEERS });
  broadcast(room, 'peer-joined', { peerId: peer.id, device, role: peer.role }, peer.id);

  const timer = setInterval(() => {
    if (res.writableEnded) return;
    try {
      res.write(': ping\n\n');
    } catch {
      /* ignore */
    }
  }, HEARTBEAT_MS);
  timer.unref?.();

  const cleanup = () => {
    clearInterval(timer);
    if (peer.res === res) {
      peer.res = null;
      peer.lastSeen = now();
    }
    broadcast(room, 'peer-left', { peerId: peer.id }, peer.id);
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('close', cleanup);
}

/* ---------------- 中转上传（支持分片） ---------------- */

async function handleRelayUpload(req, res, url, code, id) {
  const room = rooms.get(code);
  if (!room) {
    sendJson(res, 404, { ok: false, error: 'ROOM_NOT_FOUND' });
    return;
  }
  if (!ID_RE.test(id)) {
    sendJson(res, 400, { ok: false, error: 'INVALID_ID' });
    return;
  }
  touch(room);

  const from = String(url.searchParams.get('from') || '');
  const senderPeer = room.peers.get(from);
  if (senderPeer) senderPeer.lastSeen = now();
  const name = String(url.searchParams.get('name') || 'file').slice(0, 200);
  const mime = String(url.searchParams.get('mime') || 'application/octet-stream').slice(0, 120);
  const partRaw = url.searchParams.get('part');
  const totalPartsRaw = url.searchParams.get('total');
  const sizeRaw = url.searchParams.get('size');

  const chunked = partRaw !== null;
  const part = chunked ? Number(partRaw) : 0;
  const totalParts = totalPartsRaw !== null ? Number(totalPartsRaw) : 1;
  const declaredSize = sizeRaw !== null ? Number(sizeRaw) : null;

  if (chunked && (!Number.isInteger(part) || part < 0 || !Number.isInteger(totalParts) || totalParts <= 0 || part >= totalParts)) {
    sendJson(res, 400, { ok: false, error: 'INVALID_PART' });
    return;
  }
  if (declaredSize !== null && (!Number.isFinite(declaredSize) || declaredSize < 0)) {
    sendJson(res, 400, { ok: false, error: 'INVALID_SIZE' });
    return;
  }
  if (declaredSize !== null && declaredSize > MAX_RELAY_BYTES) {
    sendJson(res, 413, { ok: false, error: 'FILE_TOO_LARGE' });
    return;
  }

  if (!room.peers.has(from)) {
    sendJson(res, 403, { ok: false, error: 'UNKNOWN_PEER' });
    return;
  }
  if (!hasOtherOnline(room, from)) {
    sendJson(res, 409, { ok: false, error: 'PEER_OFFLINE' });
    return;
  }

  let entry = room.relay.get(id);
  if (!entry) {
    fs.mkdirSync(RELAY_DIR, { recursive: true });
    const file = path.join(RELAY_DIR, code + '-' + id + '.bin');
    entry = {
      id,
      code,
      name,
      mime,
      file,
      size: declaredSize,
      received: 0,
      nextPart: 0,
      from,
      createdAt: now(),
      done: false,
    };
    room.relay.set(id, entry);
  } else {
    entry.name = name || entry.name;
    entry.mime = mime || entry.mime;
    if (declaredSize !== null) entry.size = declaredSize;
  }

  if (chunked && part !== entry.nextPart) {
    sendJson(res, 409, { ok: false, error: 'OUT_OF_ORDER', expectedPart: entry.nextPart });
    return;
  }

  const flags = part === 0 ? 'w' : 'a';
  if (part === 0) entry.received = 0;

  const out = fs.createWriteStream(entry.file, { flags });
  let aborted = false;

  const fail = (status, error) => {
    if (res.writableEnded) return;
    out.destroy();
    sendJson(res, status, { ok: false, error });
  };

  req.on('aborted', () => {
    aborted = true;
    out.destroy();
    room.relay.delete(id);
    try {
      fs.unlinkSync(entry.file);
    } catch {
      /* ignore */
    }
  });

  out.on('error', () => fail(500, 'WRITE_FAILED'));

  let chunkBytes = 0;
  req.on('data', (chunk) => {
    chunkBytes += chunk.length;
    if (entry.received + chunkBytes > MAX_RELAY_BYTES) {
      aborted = true;
      req.destroy();
      fail(413, 'FILE_TOO_LARGE');
    }
  });

  req.pipe(out);

  req.on('end', () => {
    if (aborted) return;
    entry.received += chunkBytes;
    entry.nextPart = part + 1;

    const finished = !chunked || part === totalParts - 1;
    if (!finished) {
      sendJson(res, 200, { ok: true, part, received: entry.received, done: false });
      return;
    }

    if (entry.size !== null && entry.received !== entry.size) {
      room.relay.delete(id);
      try {
        fs.unlinkSync(entry.file);
      } catch {
        /* ignore */
      }
      sendJson(res, 400, { ok: false, error: 'SIZE_MISMATCH', received: entry.received, expected: entry.size });
      return;
    }
    entry.size = entry.received;
    entry.mime = normalizeMime(entry.mime, entry.name);
    entry.done = true;
    entry.finishedAt = now();

    broadcast(
      room,
      'relay-file',
      {
        id: entry.id,
        name: entry.name,
        size: entry.size,
        mime: entry.mime,
        url: '/api/relay/' + encodeURIComponent(code) + '/' + encodeURIComponent(id),
        from: entry.from,
      },
      entry.from
    );
    sendJson(res, 200, { ok: true, id: entry.id, size: entry.size, done: true });
  });
}

/* ---------------- 中转下载 ---------------- */

function handleRelayDownload(req, res, code, id, url) {
  const room = rooms.get(code);
  const entry = room ? room.relay.get(id) : null;
  if (!room || !entry) {
    sendJson(res, 404, { ok: false, error: 'FILE_NOT_FOUND' });
    return;
  }
  let stat;
  try {
    stat = fs.statSync(entry.file);
  } catch {
    sendJson(res, 404, { ok: false, error: 'FILE_NOT_FOUND' });
    return;
  }
  touch(room);

  // inline=1 供页面内直接展示（图片可长按保存），否则作为附件下载
  const inline = url && url.searchParams.get('inline') === '1';
  const headers = {
    'content-type': entry.mime || 'application/octet-stream',
    'content-length': stat.size,
    'cache-control': 'private, max-age=0, no-store',
  };
  if (inline) {
    headers['content-disposition'] = 'inline';
  } else {
    headers['content-disposition'] = contentDisposition(entry.name);
  }

  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(entry.file);
  stream.on('error', () => res.end());
  stream.pipe(res);
}

/* ---------------- 静态资源 ---------------- */

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
    return;
  }
  let target = pathname === '/' ? '/index.html' : pathname;
  let filePath = path.join(PUBLIC_DIR, path.normalize(target).replace(/^(\.\.[\\/])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { ok: false, error: 'FORBIDDEN' });
    return;
  }
  let stat = null;
  try {
    stat = fs.statSync(filePath);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    filePath = path.join(PUBLIC_DIR, 'index.html');
    try {
      stat = fs.statSync(filePath);
    } catch {
      sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
      return;
    }
  }
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME_TYPES[ext] || 'application/octet-stream';
  const isHtml = ext === '.html';
  res.writeHead(200, {
    'content-type': type,
    'content-length': stat.size,
    'cache-control': isHtml ? 'no-cache' : 'public, max-age=300',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => res.end());
  stream.pipe(res);
}

/* ---------------- 定时清理 ---------------- */

function cleanup() {
  const t = now();
  for (const room of rooms.values()) {
    for (const [id, entry] of room.relay) {
      if (t - entry.createdAt > RELAY_TTL_MS) {
        room.relay.delete(id);
        try {
          fs.unlinkSync(entry.file);
        } catch {
          /* ignore */
        }
      }
    }
    pruneOffline(room);
    const online = onlinePeers(room).length > 0;
    if (!online && t - room.lastActivity > ROOM_IDLE_MS) {
      for (const entry of room.relay.values()) {
        try {
          fs.unlinkSync(entry.file);
        } catch {
          /* ignore */
        }
      }
      rooms.delete(room.code);
    }
  }
}

const cleanupTimer = setInterval(cleanup, 20 * 1000);
cleanupTimer.unref?.();

server.on('error', (err) => {
  console.error('server error', err && err.message);
});

server.listen(PORT, BIND_HOST, () => {
  console.log('file-assistant listening on ' + BIND_HOST + ':' + PORT);
});

module.exports = { server, rooms };
