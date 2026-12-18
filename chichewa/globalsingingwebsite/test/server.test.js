const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { after, before, test } = require('node:test');
const { WebSocket } = require('ws');
const { createServer, MAX_PARTICIPANTS } = require('../server');

let server;
let origin;
const clients = [];

before(async () => {
  server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const client of clients) client.socket.terminate();
  await new Promise(resolve => server.webSockets.close(resolve));
  await new Promise(resolve => server.close(resolve));
});

class TestClient {
  constructor(socket) {
    this.socket = socket;
    this.messages = [];
    this.waiters = [];
    socket.on('message', raw => {
      const message = JSON.parse(raw.toString());
      const index = this.waiters.findIndex(waiter => waiter.event === message.event);
      if (index >= 0) this.waiters.splice(index, 1)[0].resolve(message);
      else this.messages.push(message);
    });
  }

  send(event, data = {}) {
    this.socket.send(JSON.stringify({ event, ...data }));
  }

  wait(event) {
    const index = this.messages.findIndex(message => message.event === event);
    if (index >= 0) return Promise.resolve(this.messages.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.waiters = this.waiters.filter(waiter => waiter.resolve !== resolve);
        reject(new Error(`Timed out waiting for ${event}`));
      }, 3000);
      this.waiters.push({
        event,
        resolve: message => {
          clearTimeout(timeout);
          resolve(message);
        }
      });
    });
  }
}

async function createRoom() {
  const response = await fetch(`${origin}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Voices together', song: 'Original song' })
  });
  assert.equal(response.status, 201);
  return response.json();
}

async function connect(room, name, mode = 'singer') {
  const url = new URL('/ws', origin);
  url.protocol = 'ws:';
  url.searchParams.set('room', room.id);
  url.searchParams.set('name', name);
  url.searchParams.set('mode', mode);
  const socket = new WebSocket(url);
  const client = new TestClient(socket);
  clients.push(client);
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return client;
}

test('allows eight people in a room and rejects the ninth', async () => {
  assert.equal(MAX_PARTICIPANTS, 8);
  const room = await createRoom();
  const members = [];
  for (let index = 0; index < MAX_PARTICIPANTS; index++) {
    const member = await connect(room, `Singer ${index + 1}`);
    members.push(member);
    const state = await member.wait('room-state');
    assert.equal(state.participants.length, index + 1);
  }
  const ninth = await connect(room, 'Singer nine');
  assert.match((await ninth.wait('error')).message, /maximum 8/);
});

test('requires everyone’s consent to record and stops when consent is withdrawn', async () => {
  const room = await createRoom();
  const host = await connect(room, 'Host');
  await host.wait('room-state');
  const guest = await connect(room, 'Guest');
  await guest.wait('room-state');
  await host.wait('participant-joined');

  host.send('record-start');
  assert.match((await host.wait('error')).message, /everyone.*consent/i);

  host.send('consent', { consented: true });
  await host.wait('participants');
  guest.send('consent', { consented: true });
  await host.wait('participants');

  guest.send('record-start');
  assert.match((await guest.wait('error')).message, /only the singing room host/i);
  host.send('record-start');
  await host.wait('recording-start');
  await guest.wait('recording-start');

  guest.send('consent', { consented: false });
  await host.wait('recording-stop');
});

test('blocks late arrivals during recording and stops if someone leaves', async () => {
  const room = await createRoom();
  const host = await connect(room, 'Host');
  await host.wait('room-state');
  const guest = await connect(room, 'Guest');
  await guest.wait('room-state');
  await host.wait('participant-joined');

  host.send('consent', { consented: true });
  await host.wait('participants');
  guest.send('consent', { consented: true });
  await host.wait('participants');
  host.send('record-start');
  await host.wait('recording-start');

  const lateArrival = await connect(room, 'Late singer');
  assert.match((await lateArrival.wait('error')).message, /recording/);
  guest.socket.close();
  await host.wait('recording-stop');
});

test('serves the homepage and rejects invalid room details', async () => {
  const home = await fetch(origin);
  assert.equal(home.status, 200);
  assert.match(await home.text(), /Your voice/);

  const invalid = await fetch(`${origin}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '', song: '' })
  });
  assert.equal(invalid.status, 400);
});

test('serves health and WebRTC configuration endpoints', async () => {
  const health = await fetch(`${origin}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, 'ok');

  const config = await fetch(`${origin}/api/config`);
  assert.equal(config.status, 200);
  const body = await config.json();
  assert.ok(Array.isArray(body.iceServers));
  assert.ok(body.iceServers.length);
});

test('registers, restores, and logs out a user session', async () => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const register = await fetch(`${origin}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `singer-${suffix}@example.com`,
      username: `singer_${suffix}`,
      password: 'test-password'
    })
  });
  assert.equal(register.status, 201);
  const cookie = register.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  const registered = await register.json();
  assert.equal(registered.user.username, `singer_${suffix}`);

  const restored = await fetch(`${origin}/api/auth/me`, { headers: { Cookie: cookie } });
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).user.username, `singer_${suffix}`);

  const logout = await fetch(`${origin}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: cookie }
  });
  assert.equal(logout.status, 200);

  const loggedOut = await fetch(`${origin}/api/auth/me`, { headers: { Cookie: cookie } });
  assert.equal((await loggedOut.json()).user, null);
});

test('rejects duplicate accounts and incorrect login passwords', async () => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const email = `login-${suffix}@example.com`;
  const username = `login_${suffix}`;
  const register = await fetch(`${origin}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, username, password: 'correct-password' })
  });
  assert.equal(register.status, 201);

  const duplicate = await fetch(`${origin}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, username: `other_${suffix}`, password: 'other-password' })
  });
  assert.equal(duplicate.status, 409);

  const wrong = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: username, password: 'wrong-password' })
  });
  assert.equal(wrong.status, 401);
  assert.match((await wrong.json()).error, /incorrect/i);

  const correct = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: username, password: 'correct-password' })
  });
  assert.equal(correct.status, 200);
  assert.equal((await correct.json()).user.username, username);
});

test('handles malformed cookies and rejects oversized account requests', async () => {
  const malformed = await fetch(`${origin}/api/auth/me`, {
    headers: { Cookie: 'gs_session=%ZZ' }
  });
  assert.equal(malformed.status, 200);
  assert.equal((await malformed.json()).user, null);

  const oversized = await fetch(`${origin}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ account: 'x'.repeat(5000), password: 'password' })
  });
  assert.equal(oversized.status, 400);
});
