const app = document.getElementById('app');
const dialog = document.getElementById('room-dialog');
const dialogContent = document.getElementById('dialog-content');
const roomList = document.getElementById('room-list');
const MAX_PARTICIPANTS = 8;
const peers = new Map();
let activeRoom = null;
let refreshTimer;
let toastTimer;
let roomSocket;
let audioContext;
let mixer;
let localStream;
let localAnalyser;
let localMediaRecorder;
let localRecordingParts = [];
const meterFrames = new Map();
let savedRecordingUrl;
let currentUser = null;
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);

async function api(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || 'Something went wrong. Please try again.');
  return body;
}

function renderAuthActions() {
  const actions = document.getElementById('auth-actions');
  if (!actions) return;
  actions.innerHTML = currentUser
    ? `<span class="user-chip" title="${escapeHtml(currentUser.email)}">${escapeHtml(currentUser.username)}</span><button class="button button-small button-outline" data-action="logout">Log out</button>`
    : `<button class="button button-small button-outline" data-action="open-login">Log in</button><button class="button button-small button-primary" data-action="open-register">Sign up</button>`;
}

async function loadCurrentUser() {
  try {
    ({ user: currentUser } = await api('/api/auth/me'));
  } catch {
    currentUser = null;
  }
  renderAuthActions();
}

async function loadIceServers() {
  try {
    const config = await api('/api/config');
    if (Array.isArray(config.iceServers) && config.iceServers.length) iceServers = config.iceServers;
  } catch {
    // The public STUN fallback remains available if configuration cannot be loaded.
  }
}

function openLoginDialog() {
  dialogContent.innerHTML = `
    <div class="eyebrow">Welcome back</div>
    <h2>Log in to Global Sing</h2>
    <form id="login-form">
      <label class="field">Email or username<input name="account" maxlength="254" autocomplete="username" required></label>
      <label class="field">Password<input name="password" type="password" minlength="8" maxlength="128" autocomplete="current-password" required></label>
      <button class="button button-primary" type="submit">Log in</button>
    </form>
    <button class="auth-switch" type="button" data-action="open-register">New here? Create an account</button>`;
  dialog.showModal();
  dialog.querySelector('[name="account"]').focus();
}

function openRegisterDialog() {
  dialogContent.innerHTML = `
    <div class="eyebrow">Join the choir</div>
    <h2>Create your account</h2>
    <form id="register-form">
      <label class="field">Email<input name="email" type="email" maxlength="254" autocomplete="email" required></label>
      <label class="field">Username<input name="username" minlength="3" maxlength="24" autocomplete="username" required></label>
      <label class="field">Password<input name="password" type="password" minlength="8" maxlength="128" autocomplete="new-password" required></label>
      <button class="button button-primary" type="submit">Create account</button>
    </form>
    <button class="auth-switch" type="button" data-action="open-login">Already have an account? Log in</button>`;
  dialog.showModal();
  dialog.querySelector('[name="email"]').focus();
}

function notify(message) {
  document.querySelector('.toast')?.remove();
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  document.body.append(toast);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.remove(), 3500);
}

function openCreateDialog() {
  dialogContent.innerHTML = `
    <div class="eyebrow">Bring your voices together</div>
    <h2>Create a live room</h2>
    <p>Invite up to seven other people. Choose a song you have permission to perform.</p>
    <form id="create-form">
      <label class="field">Room name<input name="title" maxlength="60" placeholder="Sunday soul circle" required></label>
      <label class="field">Song or backing track<input name="song" maxlength="100" placeholder="Song title or your own original" required></label>
      <button class="button button-primary" type="submit">Continue to room <span aria-hidden="true">↗</span></button>
    </form>`;
  dialog.showModal();
}

function openJoinDialog(id) {
  const query = id ? `?room=${encodeURIComponent(id)}` : '';
  dialogContent.innerHTML = `
    <div class="eyebrow">Step into the room</div>
    <h2>Join a live room</h2>
    <p>Choose whether you want to sing or listen. Microphone access is only requested when you join as a singer.</p>
    <form id="join-form">
      <label class="field">Your name<input name="name" maxlength="32" value="${escapeHtml(currentUser?.username || '')}" placeholder="How should we call you?" required></label>
      <label class="field">Room code<input name="room" maxlength="8" value="${escapeHtml(id || '')}" placeholder="Ask your host for the room code" required></label>
      <div class="choice-row">
        <label><input type="radio" name="mode" value="singer" checked> Sing live</label>
        <label><input type="radio" name="mode" value="audience"> Listen only</label>
      </div>
      <button class="button button-primary" type="submit">Join the room <span aria-hidden="true">↗</span></button>
    </form>`;
  dialog.showModal();
  if (!id && query) dialog.querySelector('[name="room"]').focus();
  else dialog.querySelector('[name="name"]').focus();
}

function renderRoomCards(rooms) {
  roomList.innerHTML = rooms.length ? rooms.map(room => `
    <article class="room-card">
      <div>
        <div class="room-card-top"><span class="live-tag">● LIVE NOW</span><span class="room-count">${room.participants}/${room.maxParticipants} people</span></div>
        <h3>${escapeHtml(room.title)}</h3>
        <div class="room-song">♫ ${escapeHtml(room.song)} · ${room.singers} singing</div>
      </div>
      <div class="room-footer"><span class="host-label">Open collaboration</span><button class="join-button" data-join="${escapeHtml(room.id)}">Join room ↗</button></div>
    </article>`).join('') : '<div class="empty-state">No live rooms just yet. Start one and invite your people in.</div>';
}

async function loadRooms() {
  try {
    renderRoomCards(await api('/api/rooms'));
  } catch (error) {
    roomList.innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
  }
}

function renderHome() {
  clearTimeout(refreshTimer);
  activeRoom = null;
  document.body.classList.remove('in-room');
  app.hidden = false;
  loadRooms();
  refreshTimer = setInterval(loadRooms, 12_000);
}

function send(event, data = {}) {
  if (roomSocket?.readyState === WebSocket.OPEN) {
    roomSocket.send(JSON.stringify({ event, ...data }));
  }
}

function connectRoom({ id, name, mode, room }) {
  if (mode === 'singer' && !navigator.mediaDevices?.getUserMedia) {
    notify('This browser does not support microphone access.');
    return;
  }
  const begin = async () => {
    try {
      if (mode === 'singer') {
        localStream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false }
        });
      }
      audioContext = new (window.AudioContext || window.webkitAudioContext)();
      await audioContext.resume();
      mixer = audioContext.createMediaStreamDestination();
      if (localStream) connectAudioStream(localStream, true);
      activeRoom = { id, name, mode, room, participants: [], isHost: false, recording: false, muted: false };
      renderRoom();
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      roomSocket = new WebSocket(`${protocol}//${location.host}/ws?room=${encodeURIComponent(id)}&name=${encodeURIComponent(name)}&mode=${mode}`);
      roomSocket.addEventListener('message', onRoomMessage);
      roomSocket.addEventListener('close', () => {
        if (activeRoom) notify('Connection to the room was lost.');
      });
      roomSocket.addEventListener('error', () => notify('Could not connect to the room.'));
    } catch (error) {
      cleanupMedia();
      notify(error.name === 'NotAllowedError' ? 'Microphone access is needed to join as a singer.' : error.message);
    }
  };
  begin();
}

function connectAudioStream(stream, isLocal, participantId) {
  const source = audioContext.createMediaStreamSource(stream);
  const gain = audioContext.createGain();
  const analyser = audioContext.createAnalyser();
  analyser.fftSize = 128;
  source.connect(analyser);
  source.connect(gain);
  gain.connect(mixer);
  if (!isLocal) gain.connect(audioContext.destination);
  if (isLocal) {
    localAnalyser = analyser;
  } else {
    const peer = peers.get(participantId);
    if (peer) {
      peer.stream = stream;
      peer.analyser = analyser;
      startMeter(analyser, participantId);
    }
  }
}

function startMeter(analyser, participantId) {
  cancelAnimationFrame(meterFrames.get(participantId));
  const buffer = new Uint8Array(analyser.frequencyBinCount);
  const update = () => {
    const meter = document.querySelector(`[data-meter="${CSS.escape(participantId)}"] i`);
    if (!meter) {
      meterFrames.delete(participantId);
      return;
    }
    analyser.getByteFrequencyData(buffer);
    const level = Math.min(100, Math.round(buffer.reduce((total, value) => total + value, 0) / buffer.length * 1.65));
    meter.style.width = `${Math.max(4, level)}%`;
    meterFrames.set(participantId, requestAnimationFrame(update));
  };
  meterFrames.set(participantId, requestAnimationFrame(update));
}

function createPeer(person, shouldOffer) {
  if (!activeRoom || peers.has(person.id)) return;
  const connection = new RTCPeerConnection({
    iceServers
  });
  const peer = { connection, name: person.name, mode: person.mode, stream: null, analyser: null, pendingIce: [] };
  peers.set(person.id, peer);
  if (localStream) {
    for (const track of localStream.getAudioTracks()) connection.addTrack(track, localStream);
  } else {
    connection.addTransceiver('audio', { direction: 'recvonly' });
  }
  connection.onicecandidate = event => {
    if (event.candidate) send('signal', { to: person.id, kind: 'ice', payload: event.candidate });
  };
  connection.ontrack = event => {
    const stream = event.streams[0] || new MediaStream([event.track]);
    if (audioContext?.state === 'suspended') audioContext.resume();
    connectAudioStream(stream, false, person.id);
  };
  connection.onconnectionstatechange = () => {
    const line = document.querySelector(`[data-connection="${CSS.escape(person.id)}"]`);
    if (!line) return;
    line.textContent = connection.connectionState === 'connected' ? 'Connected' : connection.connectionState;
    line.style.color = connection.connectionState === 'connected' ? 'var(--green)' : 'var(--muted)';
  };
  if (shouldOffer) {
    connection.createOffer()
      .then(offer => connection.setLocalDescription(offer))
      .then(() => send('signal', { to: person.id, kind: 'offer', payload: connection.localDescription }))
      .catch(error => notify(`Could not connect to ${person.name}: ${error.message}`));
  }
}

async function onRoomMessage(event) {
  const message = JSON.parse(event.data);
  if (message.event === 'error') {
    notify(message.message);
    if (message.message.includes('full') || message.message.includes('invalid')) {
      leaveRoom();
    }
    return;
  }
  if (message.event === 'room-state') {
    activeRoom.room = message.room;
    activeRoom.selfId = message.selfId;
    activeRoom.hostId = message.hostId;
    activeRoom.isHost = message.hostId === message.selfId;
    activeRoom.participants = message.participants;
    activeRoom.recording = message.recording;
    renderRoom();
    for (const peer of message.peers) createPeer(peer, true);
    return;
  }
  if (message.event === 'participant-joined') {
    activeRoom.participants.push(message.participant);
    renderRoom();
    createPeer(message.participant, false);
    return;
  }
  if (message.event === 'participants') {
    activeRoom.participants = message.participants;
    renderRoom();
    return;
  }
  if (message.event === 'participant-left') {
    peers.get(message.id)?.connection.close();
    peers.delete(message.id);
    activeRoom.hostId = message.hostId;
    activeRoom.isHost = message.hostId === activeRoom.selfId;
    activeRoom.participants = message.participants;
    renderRoom();
    return;
  }
  if (message.event === 'signal') {
    await receiveSignal(message);
    return;
  }
  if (message.event === 'chat') {
    addChatMessage(message.from, message.text);
    return;
  }
  if (message.event === 'recording-start') {
    activeRoom.recording = true;
    renderRecordingStatus();
    if (activeRoom.isHost) {
      const delay = Math.max(0, message.startedAt - Date.now());
      setTimeout(startLocalRecording, delay);
    }
    return;
  }
  if (message.event === 'recording-stop') {
    activeRoom.recording = false;
    renderRecordingStatus();
    if (localMediaRecorder?.state === 'recording') localMediaRecorder.stop();
  }
}

async function receiveSignal(message) {
  const peer = peers.get(message.from);
  if (!peer) return;
  try {
    if (message.kind === 'offer') {
      await peer.connection.setRemoteDescription(message.payload);
      for (const candidate of peer.pendingIce.splice(0)) await peer.connection.addIceCandidate(candidate);
      const answer = await peer.connection.createAnswer();
      await peer.connection.setLocalDescription(answer);
      send('signal', { to: message.from, kind: 'answer', payload: peer.connection.localDescription });
    } else if (message.kind === 'answer') {
      await peer.connection.setRemoteDescription(message.payload);
      for (const candidate of peer.pendingIce.splice(0)) await peer.connection.addIceCandidate(candidate);
    } else if (message.kind === 'ice' && message.payload) {
      if (peer.connection.remoteDescription) await peer.connection.addIceCandidate(message.payload);
      else peer.pendingIce.push(message.payload);
    }
  } catch (error) {
    notify(`A connection could not be completed: ${error.message}`);
  }
}

function renderRoom() {
  if (!activeRoom) return;
  clearInterval(refreshTimer);
  document.body.classList.add('in-room');
  app.hidden = false;
  const room = activeRoom.room;
  const participants = activeRoom.participants || [];
  const inviteUrl = `${location.origin}/#room=${encodeURIComponent(room.id)}`;
  app.innerHTML = `
    <section class="room-view">
      <div class="room-topline"><button class="back-link" data-action="leave-room">← Leave room</button><span class="room-status">● ${activeRoom.mode === 'singer' ? 'You joined as a singer' : 'You joined as a listener'}</span></div>
      <div class="room-heading"><div class="eyebrow">LIVE SINGING ROOM · ${participants.length}/${MAX_PARTICIPANTS} PEOPLE</div><h1>${escapeHtml(room.title)}</h1><p>♫ ${escapeHtml(room.song)} &nbsp;·&nbsp; ${participants.filter(person => person.mode === 'singer').length} singing</p></div>
      <div class="room-layout">
        <div class="room-main">
          <div class="recording-status" id="recording-status"></div>
          <div class="room-toolbar"><strong>Voices in the room</strong><span>Direct peer-to-peer audio</span><span class="room-status">${activeRoom.isHost ? 'You are the host' : 'Connected live'}</span></div>
          <div class="people-grid">${participants.map(person => `
            <div class="person-card">
              <span class="person-consent">${person.consent ? '✓ Consented' : '◷ Consent needed'}</span>
              ${person.host ? '<span class="host-badge">HOST</span>' : ''}
              <div class="person-avatar">${escapeHtml(person.name.slice(0, 1).toUpperCase())}</div>
              <span class="person-name">${escapeHtml(person.name)}${person.id === activeRoom.selfId ? ' (you)' : ''}</span>
              <span class="person-role">${person.mode === 'singer' ? 'Singing' : 'Listening'}</span>
              <span class="meter" data-meter="${person.id === activeRoom.selfId ? 'self' : escapeHtml(person.id)}"><i></i></span>
            </div>`).join('')}</div>
          <div class="room-controls">
            ${activeRoom.mode === 'singer' ? `<button class="control-button" data-action="toggle-mic" data-muted="${activeRoom.muted}">${activeRoom.muted ? 'Unmute microphone' : 'Mute microphone'}</button>` : ''}
            ${activeRoom.isHost ? `<button class="control-button record-button" data-action="${activeRoom.recording ? 'stop-recording' : 'start-recording'}" ${activeRoom.recording ? '' : 'disabled'}>${activeRoom.recording ? '■ Stop recording' : '● Record group mix'}</button>` : ''}
            ${savedRecordingUrl ? `<a class="control-button" href="${savedRecordingUrl}" download="global-sing-${escapeHtml(room.id)}.webm">↓ Save recording</a>` : ''}
          </div>
          ${activeRoom.mode === 'singer' ? `<label class="consent-row"><input id="record-consent" type="checkbox" ${participants.find(person => person.id === activeRoom.selfId)?.consent ? 'checked' : ''}><span>I consent to this room being recorded. Recording is blocked until everyone agrees, and anyone can withdraw consent to stop it.</span></label>` : '<p class="consent-note">You are listening only. You can consent to the room recording below.</p><label class="consent-row"><input id="record-consent" type="checkbox" '+(participants.find(person => person.id === activeRoom.selfId)?.consent ? 'checked' : '')+'><span>I consent to this room being recorded. I can withdraw consent at any time.</span></label>'}
          <p class="consent-note">The host records a live mix in their browser. The recording is not uploaded; save it to keep a copy. Ask each other before sharing it.</p>
        </div>
        <aside class="room-sidebar">
          <div class="sidebar-section"><h3>Invite people</h3><div class="invite-row"><input id="invite-link" readonly value="${escapeHtml(inviteUrl)}"><button class="copy-button" data-action="copy-invite">Copy</button></div><p class="consent-note">Up to ${MAX_PARTICIPANTS} people can join this room. Share the link privately.</p></div>
          <div class="sidebar-section"><h3>Connections</h3><div class="connection-list">${participants.filter(person => person.id !== activeRoom.selfId).map(person => `<div class="connection-line"><span>${escapeHtml(person.name)}</span><span data-connection="${escapeHtml(person.id)}">${peers.get(person.id)?.connection.connectionState || 'Connecting…'}</span></div>`).join('') || '<span class="muted-status">Waiting for more voices…</span>'}</div></div>
          <div class="sidebar-section"><h3>Room chat</h3><div id="chat-log" class="chat-log" aria-live="polite"></div><form id="chat-form" class="chat-form"><input name="text" maxlength="300" placeholder="Say hello…" required><button aria-label="Send message">↗</button></form></div>
        </aside>
      </div>
    </section>`;
  renderRecordingStatus();
  if (activeRoom.mode === 'singer' && localAnalyser) startMeter(localAnalyser, 'self');
  for (const [id, peer] of peers) if (peer.analyser) startMeter(peer.analyser, id);
}

function renderRecordingStatus() {
  const status = document.getElementById('recording-status');
  if (!status || !activeRoom) return;
  status.classList.toggle('active', activeRoom.recording);
  status.textContent = activeRoom.recording ? '● Recording is live. Everyone in the room has consented.' : '';
  const recordButton = document.querySelector('[data-action="start-recording"]');
  if (recordButton) {
    recordButton.disabled = !activeRoom.participants.length || activeRoom.participants.some(person => !person.consent);
    recordButton.title = recordButton.disabled ? 'Everyone in the room must consent first.' : '';
  }
}

function startLocalRecording() {
  if (!activeRoom?.isHost || !mixer?.stream.getAudioTracks().length || typeof MediaRecorder === 'undefined') {
    notify('No room audio is available to record yet.');
    send('record-stop');
    return;
  }
  const mimeType = ['audio/webm;codecs=opus', 'audio/webm'].find(type => MediaRecorder.isTypeSupported(type));
  try {
    localRecordingParts = [];
    localMediaRecorder = new MediaRecorder(mixer.stream, mimeType ? { mimeType } : {});
    localMediaRecorder.ondataavailable = event => {
      if (event.data.size) localRecordingParts.push(event.data);
    };
    localMediaRecorder.onstop = () => {
      if (savedRecordingUrl) URL.revokeObjectURL(savedRecordingUrl);
      const blob = new Blob(localRecordingParts, { type: localMediaRecorder.mimeType || 'audio/webm' });
      savedRecordingUrl = URL.createObjectURL(blob);
      notify('Recording ready. Use Save recording to download it.');
      renderRoom();
    };
    localMediaRecorder.start(1000);
  } catch (error) {
    notify(`Recording could not start: ${error.message}`);
    send('record-stop');
  }
}

function addChatMessage(name, text) {
  const log = document.getElementById('chat-log');
  if (!log) return;
  const message = document.createElement('div');
  message.className = 'chat-message';
  const author = document.createElement('strong');
  author.textContent = `${name}: `;
  message.append(author, document.createTextNode(text));
  log.append(message);
  log.scrollTop = log.scrollHeight;
}

function cleanupMedia() {
  clearInterval(refreshTimer);
  for (const frame of meterFrames.values()) cancelAnimationFrame(frame);
  meterFrames.clear();
  for (const peer of peers.values()) peer.connection.close();
  peers.clear();
  if (localMediaRecorder?.state === 'recording') localMediaRecorder.stop();
  localStream?.getTracks().forEach(track => track.stop());
  audioContext?.close();
  localStream = null;
  mixer = null;
  localAnalyser = null;
  audioContext = null;
  localMediaRecorder = null;
}

function leaveRoom() {
  if (roomSocket && roomSocket.readyState !== WebSocket.CLOSED) roomSocket.close();
  roomSocket = null;
  cleanupMedia();
  activeRoom = null;
  if (savedRecordingUrl) URL.revokeObjectURL(savedRecordingUrl);
  savedRecordingUrl = null;
  location.hash = '';
  loadCurrentUser();
  loadIceServers();
  renderHome();
}

document.addEventListener('click', async event => {
  const target = event.target.closest('[data-action], [data-join]');
  if (!target) return;
  if (target.dataset.action === 'open-login') openLoginDialog();
  if (target.dataset.action === 'open-register') openRegisterDialog();
  if (target.dataset.action === 'logout') {
    try {
      await api('/api/auth/logout', { method: 'POST' });
      currentUser = null;
      renderAuthActions();
      notify('You have been logged out.');
    } catch (error) {
      notify(error.message);
    }
  }
  if (target.dataset.action === 'create-room') openCreateDialog();
  if (target.dataset.action === 'close-dialog') dialog.close();
  if (target.dataset.action === 'refresh-rooms') loadRooms();
  if (target.dataset.action === 'leave-room') leaveRoom();
  if (target.dataset.action === 'toggle-mic') {
    const muted = !activeRoom.muted;
    activeRoom.muted = muted;
    target.dataset.muted = String(muted);
    localStream?.getAudioTracks().forEach(track => { track.enabled = !muted; });
    target.textContent = muted ? 'Unmute microphone' : 'Mute microphone';
  }
  if (target.dataset.action === 'start-recording') send('record-start');
  if (target.dataset.action === 'stop-recording') send('record-stop');
  if (target.dataset.action === 'copy-invite') {
    try {
      await navigator.clipboard.writeText(document.getElementById('invite-link').value);
      notify('Invite link copied.');
    } catch {
      notify('Copy the invite link from the field.');
    }
  }
  if (target.dataset.join) openJoinDialog(target.dataset.join);
});

document.addEventListener('change', event => {
  if (event.target.id === 'record-consent') send('consent', { consented: event.target.checked });
});

document.addEventListener('submit', async event => {
  if (event.target.id === 'login-form') {
    event.preventDefault();
    const button = event.target.querySelector('button');
    button.disabled = true;
    try {
      const data = Object.fromEntries(new FormData(event.target));
      const result = await api('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
      });
      currentUser = result.user;
      renderAuthActions();
      dialog.close();
      notify(`Welcome back, ${currentUser.username}.`);
    } catch (error) {
      notify(error.message);
      button.disabled = false;
    }
  }
  if (event.target.id === 'register-form') {
    event.preventDefault();
    const button = event.target.querySelector('button');
    button.disabled = true;
    try {
      const data = Object.fromEntries(new FormData(event.target));
      const result = await api('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data)
      });
      currentUser = result.user;
      renderAuthActions();
      dialog.close();
      notify(`Account created. Welcome, ${currentUser.username}.`);
    } catch (error) {
      notify(error.message);
      button.disabled = false;
    }
  }
  if (event.target.id === 'create-form') {
    event.preventDefault();
    const button = event.target.querySelector('button');
    button.disabled = true;
    try {
      const room = await api('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(new FormData(event.target)))
      });
      dialog.close();
      openJoinDialog(room.id);
    } catch (error) {
      notify(error.message);
      button.disabled = false;
    }
  }
  if (event.target.id === 'join-form') {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.target));
    const name = String(data.name || '').trim().slice(0, 32);
    const id = String(data.room || '').trim().toLowerCase();
    if (!name || !/^[a-f0-9]{8}$/.test(id)) {
      notify('Enter your name and an 8-character room code.');
      return;
    }
    try {
      const room = await api(`/api/rooms/${encodeURIComponent(id)}`);
      dialog.close();
      connectRoom({ id, name, mode: data.mode, room });
      location.hash = `room=${encodeURIComponent(id)}`;
    } catch (error) {
      notify(error.message);
    }
  }
  if (event.target.id === 'chat-form') {
    event.preventDefault();
    const input = event.target.elements.text;
    const text = input.value.trim();
    if (text) send('chat', { text });
    input.value = '';
  }
});

dialog.addEventListener('click', event => {
  if (event.target === dialog) dialog.close();
});

window.addEventListener('hashchange', () => {
  if (!location.hash.startsWith('#room=')) renderHome();
});

renderHome();
if (/^#room=[a-f0-9]{8}$/i.test(location.hash)) {
  openJoinDialog(decodeURIComponent(location.hash.slice('#room='.length)));
}
