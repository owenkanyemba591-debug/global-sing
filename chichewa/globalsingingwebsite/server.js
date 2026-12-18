const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { WebSocket, WebSocketServer } = require('ws');
const { db } = require('./database');

const PORT = Number(process.env.PORT || 3000);
const MAX_PARTICIPANTS = 8;
const ROOM_TTL = 5 * 60 * 1000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const rooms = new Map();
function parseIceServers() {
  if (process.env.ICE_SERVERS) {
    try {
      const servers = JSON.parse(process.env.ICE_SERVERS);
      if (Array.isArray(servers) && servers.length) return servers;
    } catch {
      console.error('ICE_SERVERS must be valid JSON.');
    }
  }
  const servers = [{ urls: process.env.STUN_URLS ? process.env.STUN_URLS.split(',').map(value => value.trim()).filter(Boolean) : ['stun:stun.l.google.com:19302'] }];
  if (process.env.TURN_URLS) {
    servers.push({
      urls: process.env.TURN_URLS.split(',').map(value => value.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || ''
    });
  }
  return servers;
}
const ICE_SERVERS = parseIceServers();
const mimeTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function send(socket, event, data = {}) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ event, ...data }));
  }
}

function roster(room) {
  return [...room.participants.values()].map(({ id, name, mode, consent }) => ({
    id,
    name,
    mode,
    consent,
    host: id === room.hostId
  }));
}

function publishRoom(room, event, data = {}) {
  const message = { event, ...data };
  for (const participant of room.participants.values()) {
    if (participant.socket.readyState === WebSocket.OPEN) {
      participant.socket.send(JSON.stringify(message));
    }
  }
}

function roomSummary(room) {
  return {
    id: room.id,
    title: room.title,
    song: room.song,
    participants: room.participants.size,
    singers: [...room.participants.values()].filter(person => person.mode === 'singer').length,
    maxParticipants: MAX_PARTICIPANTS
  };
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = '';
    let tooLarge = false;
    request.on('data', chunk => {
      if (tooLarge) return;
      if (body.length + chunk.length > 4096) {
        tooLarge = true;
        body = '';
        return;
      }
      body += chunk;
    });
    request.on('end', () => {
      if (tooLarge) {
        reject(new Error('Request is too large.'));
        return;
      }
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('Request must contain valid JSON.'));
      }
    });
    request.on('error', reject);
  });
}

function reply(response, status, data) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()'
  });
  response.end(JSON.stringify(data));
}

const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 24 * 60 * 60 * 1000;

function parseCookies(request) {
  const cookies = {};
  for (const part of String(request.headers.cookie || '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name) {
      try {
        cookies[name.trim()] = decodeURIComponent(rest.join('='));
      } catch {
        cookies[name.trim()] = '';
      }
    }
  }
  return cookies;
}

const authAttempts = new Map();

function authRateLimit(request, response) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const key = request.socket.remoteAddress || 'unknown';
  const attempts = authAttempts.get(key);
  const recent = attempts?.filter(timestamp => now - timestamp < windowMs) || [];
  if (recent.length >= 20) {
    reply(response, 429, { error: 'Too many account attempts. Try again in 15 minutes.' });
    return false;
  }
  recent.push(now);
  authAttempts.set(key, recent);
  return true;
}

function setSessionCookie(response, token, secure) {
  const attributes = [
    `gs_session=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    `Max-Age=${SESSION_DAYS * 24 * 60 * 60}`,
    'SameSite=Lax'
  ];
  if (secure) attributes.push('Secure');
  response.setHeader('Set-Cookie', attributes.join('; '));
}

function clearSessionCookie(response, secure) {
  const attributes = ['gs_session=', 'HttpOnly', 'Path=/', 'Max-Age=0', 'SameSite=Lax'];
  if (secure) attributes.push('Secure');
  response.setHeader('Set-Cookie', attributes.join('; '));
}

function passwordHash(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function validPasswordHash(password, salt, expected) {
  const actual = Buffer.from(passwordHash(password, salt), 'hex');
  const wanted = Buffer.from(expected, 'hex');
  return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
}

function publicUser(row) {
  return row ? {
    id: row.id,
    email: row.email,
    username: row.username,
    bio: row.bio,
    country: row.country,
    role: row.role,
    createdAt: row.created_at
  } : null;
}

function currentUser(request) {
  const token = parseCookies(request).gs_session;
  if (!token) return null;
  const session = db.prepare(`
    SELECT u.* FROM sessions s
    JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>?
  `).get(crypto.createHash('sha256').update(token).digest('hex'), Date.now());
  return publicUser(session);
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(Date.now());
  db.prepare('INSERT OR REPLACE INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)')
    .run(crypto.createHash('sha256').update(token).digest('hex'), userId, Date.now() + SESSION_MS);
  const oldSessions = db.prepare(`
    SELECT token_hash FROM sessions WHERE user_id=? ORDER BY expires_at DESC LIMIT -1 OFFSET 5
  `).all(userId);
  if (oldSessions.length) {
    const remove = db.prepare('DELETE FROM sessions WHERE token_hash=?');
    for (const session of oldSessions) remove.run(session.token_hash);
  }
  return token;
}

function createServer() {
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const secureCookie = request.socket.encrypted || request.headers['x-forwarded-proto'] === 'https';

    if (url.pathname === '/api/health' && request.method === 'GET') {
      return reply(response, 200, { status: 'ok', rooms: rooms.size, timestamp: Date.now() });
    }
    if (url.pathname === '/api/config' && request.method === 'GET') {
      return reply(response, 200, { iceServers: ICE_SERVERS });
    }

    if (url.pathname === '/api/auth/register' && request.method === 'POST') {
      if (!authRateLimit(request, response)) return;
      try {
        const body = await readJson(request);
        const email = String(body.email || '').trim().toLowerCase().slice(0, 254);
        const username = String(body.username || '').trim().slice(0, 24);
        const password = String(body.password || '');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return reply(response, 400, { error: 'Enter a valid email address.' });
        }
        if (!/^[A-Za-z0-9_.-]{3,24}$/.test(username)) {
          return reply(response, 400, { error: 'Username must be 3–24 characters: letters, numbers, dots, underscores or hyphen.' });
        }
        if (password.length < 8 || password.length > 128) {
          return reply(response, 400, { error: 'Password must be 8–128 characters.' });
        }
        if (db.prepare('SELECT id FROM users WHERE email=? OR username=? COLLATE NOCASE').get(email, username)) {
          return reply(response, 409, { error: 'That email or username is already in use.' });
        }
        const id = crypto.randomUUID();
        const salt = crypto.randomBytes(16).toString('hex');
        db.prepare('INSERT INTO users(id,email,username,password_salt,password_hash,created_at) VALUES(?,?,?,?,?,?)')
          .run(id, email, username, salt, passwordHash(password, salt), Date.now());
        const token = createSession(id);
        setSessionCookie(response, token, secureCookie);
        const user = db.prepare('SELECT * FROM users WHERE id=?').get(id);
        return reply(response, 201, { user: publicUser(user) });
      } catch (error) {
        return reply(response, 400, { error: error.message });
      }
    }

    if (url.pathname === '/api/auth/login' && request.method === 'POST') {
      if (!authRateLimit(request, response)) return;
      try {
        const body = await readJson(request);
        const account = String(body.account || '').trim().toLowerCase().slice(0, 254);
        const password = String(body.password || '');
        const user = db.prepare('SELECT * FROM users WHERE email=? OR username=? COLLATE NOCASE').get(account, account);
        if (!user || !validPasswordHash(password, user.password_salt, user.password_hash)) {
          return reply(response, 401, { error: 'Email/username or password is incorrect.' });
        }
        setSessionCookie(response, createSession(user.id), secureCookie);
        return reply(response, 200, { user: publicUser(user) });
      } catch (error) {
        return reply(response, 400, { error: error.message });
      }
    }

    if (url.pathname === '/api/auth/me' && request.method === 'GET') {
      return reply(response, 200, { user: currentUser(request) });
    }

    if (url.pathname === '/api/auth/logout' && request.method === 'POST') {
      const token = parseCookies(request).gs_session;
      if (token) {
        db.prepare('DELETE FROM sessions WHERE token_hash=?')
          .run(crypto.createHash('sha256').update(token).digest('hex'));
      }
      clearSessionCookie(response, secureCookie);
      return reply(response, 200, { ok: true });
    }

    if (url.pathname === '/api/rooms' && request.method === 'GET') {
      return reply(response, 200, [...rooms.values()]
        .filter(room => room.participants.size > 0)
        .map(roomSummary));
    }
    if (url.pathname === '/api/rooms' && request.method === 'POST') {
      try {
        const body = await readJson(request);
        const title = String(body.title || '').trim().slice(0, 60);
        const song = String(body.song || '').trim().slice(0, 100);
        if (!title || !song) {
          return reply(response, 400, { error: 'Enter a room name and song.' });
        }
        if (rooms.size >= 500) {
          return reply(response, 503, { error: 'The service is busy. Try creating a room again shortly.' });
        }
        let id;
        do {
          id = crypto.randomBytes(4).toString('hex');
        } while (rooms.has(id));
        const room = {
          id,
          title,
          song,
          createdAt: Date.now(),
          hostId: null,
          recording: false,
          participants: new Map()
        };
        rooms.set(id, room);
        return reply(response, 201, roomSummary(room));
      } catch (error) {
        return reply(response, 400, { error: error.message });
      }
    }
    if (url.pathname.startsWith('/api/rooms/') && request.method === 'GET') {
      const id = url.pathname.slice('/api/rooms/'.length).toLowerCase();
      const room = rooms.get(id);
      return room
        ? reply(response, 200, roomSummary(room))
        : reply(response, 404, { error: 'Room not found. Ask the host for a new invite.' });
    }
    if (url.pathname.startsWith('/api/')) {
      return reply(response, 404, { error: 'Not found.' });
    }

    const requestedPath = url.pathname === '/' ? '/index.html' : url.pathname;
    const filePath = path.resolve(PUBLIC_DIR, `.${requestedPath}`);
    if (!filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
      response.writeHead(404).end();
      return;
    }
    fs.readFile(filePath, (error, content) => {
      if (error) {
        response.writeHead(404).end('Not found.');
        return;
      }
      response.writeHead(200, {
        'Content-Type': mimeTypes[path.extname(filePath)] || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com 'unsafe-inline'; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' ws: wss:; media-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        'Cache-Control': 'no-cache'
      });
      response.end(content);
    });
  });

  const webSockets = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, 'http://localhost');
    const origin = request.headers.origin;
    let originMatches = true;
    if (origin) {
      try {
        originMatches = new URL(origin).host === request.headers.host;
      } catch {
        originMatches = false;
      }
    }
    if (url.pathname !== '/ws' || !originMatches) {
      socket.destroy();
      return;
    }
    webSockets.handleUpgrade(request, socket, head, client => {
      webSockets.emit('connection', client, request);
    });
  });

  webSockets.on('connection', (socket, request) => {
    const url = new URL(request.url, 'http://localhost');
    const id = (url.searchParams.get('room') || '').toLowerCase();
    const name = (url.searchParams.get('name') || '').trim().slice(0, 32);
    const mode = url.searchParams.get('mode');
    const room = rooms.get(id);
    if (!room || !name || !['singer', 'audience'].includes(mode)) {
      send(socket, 'error', { message: 'That room or participant information is invalid.' });
      socket.close(1008, 'Invalid room details');
      return;
    }
    if (room.participants.size >= MAX_PARTICIPANTS) {
      send(socket, 'error', { message: 'This room is full (maximum 8 people).' });
      socket.close(1008, 'Room is full');
      return;
    }
    if (room.recording) {
      send(socket, 'error', { message: 'This room is recording. Try again when the recording has stopped.' });
      socket.close(1008, 'Room is recording');
      return;
    }

    const idForPerson = crypto.randomUUID();
    const participant = { id: idForPerson, name, mode, consent: false, socket };
    if (!room.hostId && mode === 'singer') room.hostId = idForPerson;
    room.participants.set(idForPerson, participant);
    const peers = roster(room).filter(person => person.id !== idForPerson);
    send(socket, 'room-state', {
      room: roomSummary(room),
      selfId: idForPerson,
      hostId: room.hostId,
      recording: room.recording,
      participants: roster(room),
      peers
    });
    for (const peer of room.participants.values()) {
      if (peer.id !== idForPerson) {
        send(peer.socket, 'participant-joined', {
          participant: roster(room).find(person => person.id === idForPerson)
        });
      }
    }

    socket.on('message', raw => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        send(socket, 'error', { message: 'Invalid room message.' });
        return;
      }

      if (message.event === 'signal') {
        const recipient = room.participants.get(message.to);
        if (!recipient || !['offer', 'answer', 'ice'].includes(message.kind)) return;
        send(recipient.socket, 'signal', {
          from: idForPerson,
          kind: message.kind,
          payload: message.payload
        });
        return;
      }
      if (message.event === 'consent' && typeof message.consented === 'boolean') {
        participant.consent = message.consented;
        if (!message.consented && room.recording) {
          room.recording = false;
          publishRoom(room, 'recording-stop');
        }
        publishRoom(room, 'participants', { participants: roster(room) });
        return;
      }
      if (message.event === 'chat') {
        const text = String(message.text || '').trim().slice(0, 300);
        if (text) publishRoom(room, 'chat', { from: name, text, sentAt: Date.now() });
        return;
      }
      if (message.event === 'record-start') {
        if (room.hostId !== idForPerson || mode !== 'singer') {
          send(socket, 'error', { message: 'Only the singing room host can start a recording.' });
          return;
        }
        if (room.recording) return;
        if ([...room.participants.values()].some(person => !person.consent)) {
          send(socket, 'error', { message: 'Everyone in the room must consent before recording.' });
          return;
        }
        room.recording = true;
        publishRoom(room, 'recording-start', { startedAt: Date.now() + 500 });
        return;
      }
      if (message.event === 'record-stop') {
        if (room.hostId !== idForPerson) return;
        room.recording = false;
        publishRoom(room, 'recording-stop');
      }
    });

    socket.on('close', () => {
      room.participants.delete(idForPerson);
      if (room.recording) {
        room.recording = false;
        publishRoom(room, 'recording-stop');
      }
      if (room.hostId === idForPerson) {
        room.hostId = [...room.participants.values()].find(person => person.mode === 'singer')?.id || null;
      }
      publishRoom(room, 'participant-left', {
        id: idForPerson,
        hostId: room.hostId,
        participants: roster(room)
      });
      if (room.participants.size === 0) {
        room.emptyAt = Date.now();
      }
    });
  });

  server.webSockets = webSockets;
  return server;
}

setInterval(() => {
  const cutoff = Date.now() - ROOM_TTL;
  for (const [id, room] of rooms) {
    if (room.participants.size === 0 && (room.emptyAt || room.createdAt) < cutoff) {
      rooms.delete(id);
    }
  }
  db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(Date.now());
  const now = Date.now();
  for (const [ip, timestamps] of authAttempts) {
    if (!timestamps.some(timestamp => now - timestamp < 15 * 60 * 1000)) authAttempts.delete(ip);
  }
}, 60_000).unref();

if (require.main === module) {
  const server = createServer();
  server.listen(PORT, () => console.log(`Global Sing is ready at http://localhost:${PORT}`));
}

module.exports = { createServer, rooms, MAX_PARTICIPANTS };
