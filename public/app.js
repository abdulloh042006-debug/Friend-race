(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const CONFIG = window.FRIEND_RACE_CONFIG || {};
  const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  const isRenderHost = location.hostname.endsWith('.onrender.com');
  const BACKEND = (isLocal || isRenderHost ? location.origin : (CONFIG.backendUrl || ''))
    .replace(/\/+$/, '');
  const WS_URL = BACKEND.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') + '/ws';
  const HTTP_URL = BACKEND;
  const TRACK_LENGTH = 2100;
  const ROOM_LINK = 'https://abdulloh042006-debug.github.io/Friend-race/';
  const palette = ['#29d8ff', '#ff5577', '#a78bfa', '#fbbf24', '#4ade80'];

  const state = {
    ws: null,
    connectPromise: null,
    session: loadSession(),
    room: null,
    myId: null,
    screen: 'home',
    connected: false,
    ping: null,
    reconnectAttempts: 0,
    reconnectTimer: null,
    pingTimer: null,
    roomPollTimer: null,
    inputTimer: null,
    lastInputSent: '',
    lastInputSentAt: 0,
    input: { throttle: false, brake: false, steer: 0, nitro: false },
    snapshots: new Map(),
    countdownTimer: null,
    toastTimer: null,
    color: loadColor(),
    carId: loadCarId(),
    nickname: loadNickname(),
    latestHealth: null
  };

  function loadSession() {
    try {
      const value = JSON.parse(localStorage.getItem('friend-race-session') || 'null');
      return value && value.playerId && value.resumeToken ? value : null;
    } catch (_) { return null; }
  }

  function saveSession(session) {
    state.session = session;
    try {
      if (session) localStorage.setItem('friend-race-session', JSON.stringify(session));
      else localStorage.removeItem('friend-race-session');
    } catch (_) {}
  }

  function loadNickname() {
    try { return localStorage.getItem('friend-race-nickname') || 'Poygachi'; } catch (_) { return 'Poygachi'; }
  }

  function loadColor() {
    try { return localStorage.getItem('friend-race-color') || palette[0]; } catch (_) { return palette[0]; }
  }

  function loadCarId() {
    try { return localStorage.getItem('friend-race-car') || 'matiz'; } catch (_) { return 'matiz'; }
  }

  function getCars() { return window.FRIEND_RACE_CARS || []; }
  function selectedCar() { return getCars().find((car) => car.id === state.carId) || getCars()[0] || { id: 'matiz', name: 'Matiz' }; }

  function saveProfile() {
    state.nickname = String($('nickname').value || '').trim().slice(0, 16) || 'Poygachi';
    $('nickname').value = state.nickname;
    try {
      localStorage.setItem('friend-race-nickname', state.nickname);
      localStorage.setItem('friend-race-color', state.color);
      localStorage.setItem('friend-race-car', state.carId);
    } catch (_) {}
    $('profile-avatar').textContent = state.nickname.charAt(0).toUpperCase();
    const selectedName = $('selected-car-name');
    if (selectedName) selectedName.textContent = selectedCar().name.toUpperCase();
  }

  function setNetwork(status, label) {
    const dot = $('connection-dot');
    dot.className = 'status-dot ' + status;
    $('connection-label').textContent = label;
    $('ping-label').textContent = state.ping === null ? '-- ms' : Math.round(state.ping) + ' ms';
    $('race-ping').textContent = state.ping === null ? '-- ms' : Math.round(state.ping) + ' ms';
  }

  function toast(message, kind) {
    const el = $('toast');
    el.textContent = message;
    el.className = 'toast show' + (kind ? ' ' + kind : '');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { el.className = 'toast'; }, 2800);
  }

  function showScreen(name) {
    state.screen = name;
    document.querySelectorAll('.screen').forEach((screen) => screen.classList.remove('active'));
    const target = $(name + '-screen');
    if (target) target.classList.add('active');
    if (name !== 'race') neutralInput();
    if (name === 'lobby') renderLobby();
    if (name === 'garage') renderGarage();
    if (name === 'race') startRaceRendering();
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function fetchWithTimeout(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || 9000);
    try {
      return await fetch(url, { cache: 'no-store', signal: controller.signal, headers: { Accept: 'application/json' } });
    } finally {
      clearTimeout(timer);
    }
  }

  async function wakeBackend() {
    if (!HTTP_URL) {
      setNetwork('offline', 'Server manzili sozlanmagan');
      return false;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        setNetwork('connecting', attempt ? 'Server qayta uyg\'otilmoqda' : 'Serverga ulanmoqda');
        const response = await fetchWithTimeout(HTTP_URL + '/api/health?t=' + Date.now(), 16000);
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const health = await response.json();
        state.latestHealth = health;
        setNetwork('online', 'Server faol');
        return true;
      } catch (_) {
        if (attempt < 2) await delay(850 + attempt * 1100);
      }
    }
    setNetwork('offline', 'Server javob bermadi');
    return false;
  }

  function send(message) {
    const socket = state.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch (_) {
      return false;
    }
  }

  function scheduleReconnect() {
    if (state.reconnectTimer) return;
    const maxMs = Number(CONFIG.reconnectMaxMs) || 25000;
    const base = Math.min(maxMs, 900 * Math.pow(2, state.reconnectAttempts));
    const jitter = Math.random() * Math.min(1200, base * 0.25);
    const wait = Math.min(maxMs, base + jitter);
    state.reconnectAttempts = Math.min(8, state.reconnectAttempts + 1);
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      ensureConnected().catch(() => {});
    }, wait);
  }

  function ensureConnected() {
    if (!WS_URL || WS_URL === '/ws') return Promise.resolve(false);
    if (state.ws && state.ws.readyState === WebSocket.OPEN) return Promise.resolve(true);
    if (state.connectPromise) return state.connectPromise;

    setNetwork('connecting', 'Ulanish ochilmoqda');
    const socket = new WebSocket(WS_URL);
    state.ws = socket;
    let finish;
    let settled = false;
    const promise = new Promise((resolve) => { finish = resolve; });
    state.connectPromise = promise;
    const timeoutMs = Number(CONFIG.connectTimeoutMs) || 12000;
    const timeout = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { socket.close(); } catch (_) {}
        finish(false);
      }
    }, timeoutMs);

    socket.addEventListener('open', () => {
      clearTimeout(timeout);
      state.connected = true;
      state.reconnectAttempts = 0;
      if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
      setNetwork('online', 'Ulangan');
      if (state.session) send({ type: 'resume', playerId: state.session.playerId, resumeToken: state.session.resumeToken });
      else send({ type: 'list_rooms' });
      startPing();
      if (!settled) { settled = true; finish(true); }
      if (state.screen === 'home') refreshRooms();
    });

    socket.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(event.data); } catch (_) { return; }
      handleMessage(message);
    });

    socket.addEventListener('close', () => {
      clearTimeout(timeout);
      if (state.ws === socket) state.ws = null;
      state.connected = false;
      stopPing();
      setNetwork('offline', state.session ? 'Qayta ulanmoqda' : 'Aloqa uzildi');
      if (!settled) { settled = true; finish(false); }
      if (state.screen === 'race') neutralInput();
      scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timeout);
        finish(false);
      }
    });

    return promise.then((connected) => {
      if (state.connectPromise === promise) state.connectPromise = null;
      return connected;
    });
  }

  function startPing() {
    stopPing();
    const ping = () => {
      if (!send({ type: 'ping', clientTime: Date.now() })) return;
    };
    ping();
    state.pingTimer = setInterval(ping, 9000);
  }

  function stopPing() {
    if (state.pingTimer) clearInterval(state.pingTimer);
    state.pingTimer = null;
  }

  async function ensureRealtime() {
    if (!state.connected) await wakeBackend();
    const connected = await ensureConnected();
    if (!connected) throw new Error("Serverga ulanib bo'lmadi. Internetni tekshiring.");
  }

  async function refreshRooms() {
    if (!HTTP_URL) return;
    try {
      const response = await fetchWithTimeout(HTTP_URL + '/api/rooms?t=' + Date.now(), 8500);
      if (!response.ok) throw new Error('rooms unavailable');
      const data = await response.json();
      renderRooms(Array.isArray(data.rooms) ? data.rooms : []);
      if (state.screen === 'home') setNetwork('online', 'Server faol');
    } catch (_) {
      if (state.screen === 'home' && !state.latestHealth) {
        $('room-list').innerHTML = '<div class="empty-state">Server hozir javob bermayapti. Qayta urinilmoqda...</div>';
      }
    }
  }

  function renderRooms(rooms) {
    const list = $('room-list');
    if (!rooms.length) {
      list.innerHTML = '<div class="empty-state">Hozircha ochiq xona yo\'q. Birinchi bo\'lib xona yarating.</div>';
      return;
    }
    list.innerHTML = rooms.map((room) => {
      const full = Number(room.players) >= Number(room.maxPlayers);
      const lock = room.hasPin ? ' · 🔒 PIN' : '';
      return '<div class="room-row">' +
        '<div class="room-emblem">🏁</div>' +
        '<div class="room-meta"><b>' + escapeHtml(room.name) + '</b><small>' + escapeHtml(room.code) + ' · ' +
        escapeHtml(room.track) + ' · ' + Number(room.laps) + ' aylanish' + lock + '</small></div>' +
        '<div class="room-count">' + Number(room.players) + '/' + Number(room.maxPlayers) + '</div>' +
        '<button class="button button-ghost room-join" data-join="' + escapeHtml(room.code) + '"' + (full ? ' disabled' : '') + '>KIRISH</button>' +
        '</div>';
    }).join('');
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
  }

  function handleMessage(message) {
    if (message.type === 'connected') {
      setNetwork('online', 'Ulangan');
      return;
    }
    if (message.type === 'pong') {
      if (message.clientTime) state.ping = Math.max(0, Date.now() - Number(message.clientTime));
      setNetwork('online', 'Ulangan');
      return;
    }
    if (message.type === 'rooms') {
      renderRooms(message.rooms || []);
      return;
    }
    if (message.type === 'resume_failed') {
      saveSession(null);
      return;
    }
    if (message.type === 'room_joined') {
      state.room = message.room;
      state.myId = message.session && message.session.playerId ? message.session.playerId : (state.session && state.session.playerId);
      if (message.session && message.session.resumeToken) {
        saveSession({ playerId: message.session.playerId, resumeToken: message.session.resumeToken });
      }
      if (state.room.status === 'lobby') showScreen('lobby');
      else {
        showScreen('race');
        if (state.room.status === 'racing') startInputLoop();
      }
      toast(message.reconnected ? 'Xonaga qayta ulandingiz.' : 'Xonaga muvaffaqiyatli qo\'shildingiz.');
      renderLobby();
      if (state.room.status === 'finished') showFinish(message.room.results || []);
      return;
    }
    if (message.type === 'lobby_update') {
      if (!state.room || message.room.code !== state.room.code) return;
      state.room = message.room;
      if (state.room.status === 'lobby' && state.screen !== 'lobby') showScreen('lobby');
      renderLobby();
      return;
    }
    if (message.type === 'player_joined') {
      toast(message.nickname + ' xonaga qo\'shildi.');
      return;
    }
    if (message.type === 'player_disconnected') {
      toast(message.nickname + ' uzildi. 30 soniya ichida qaytishi mumkin.');
      return;
    }
    if (message.type === 'player_reconnected') {
      toast(message.nickname + ' qayta ulandi.');
      return;
    }
    if (message.type === 'host_migrated') {
      toast('Yangi host: ' + message.hostName);
      return;
    }
    if (message.type === 'race_countdown') {
      if (state.room) state.room.status = 'countdown';
      showScreen('race');
      startCountdown(Number(message.startsAt) || Date.now() + 3000);
      return;
    }
    if (message.type === 'race_started') {
      if (state.room) state.room.status = 'racing';
      $('countdown-overlay').hidden = true;
      state.snapshots.clear();
      state.lastInputSent = '';
      state.lastInputSentAt = 0;
      startInputLoop();
      return;
    }
    if (message.type === 'race_update') {
      if (!state.room) return;
      state.room.status = 'racing';
      applyRaceSnapshot(message.players || []);
      return;
    }
    if (message.type === 'player_finished') {
      toast(message.nickname + ' marraga yetdi · #' + message.rank);
      return;
    }
    if (message.type === 'race_finished') {
      if (state.room) {
        state.room.status = 'finished';
        state.room.results = message.results || [];
        if (message.room) state.room = message.room;
      }
      neutralInput();
      showFinish(message.results || []);
      return;
    }
    if (message.type === 'left_room') {
      state.room = null;
      state.myId = null;
      saveSession(null);
      showScreen('home');
      refreshRooms();
      return;
    }
    if (message.type === 'session_replaced') {
      toast('Bu profilingiz boshqa oynada qayta ulandi.');
      return;
    }
    if (message.type === 'error') {
      const messages = {
        NO_ROOM: "Mos ochiq xona yo'q. Yangi xona yarating.",
        NOT_FOUND: 'Xona topilmadi. Kodni tekshiring.',
        ROOM_FULL: "Xona to'lgan.",
        BAD_PIN: "PIN kodi noto'g'ri.",
        IN_PROGRESS: 'Bu xonada poyga boshlangan.',
        NEED_PLAYERS: "Kamida 2 o'yinchi kerak.",
        NOT_READY: 'Hamma o‘yinchi tayyor bo‘lsin.'
      };
      toast(messages[message.code] || message.message || 'Xatolik yuz berdi.');
    }
  }

  function startCountdown(startsAt) {
    const overlay = $('countdown-overlay');
    overlay.hidden = false;
    clearInterval(state.countdownTimer);
    const update = () => {
      const remaining = Math.max(0, Math.ceil((startsAt - Date.now()) / 1000));
      overlay.textContent = remaining > 0 ? String(remaining) : 'GO!';
      if (remaining <= 0) {
        clearInterval(state.countdownTimer);
        state.countdownTimer = null;
        setTimeout(() => { overlay.hidden = true; }, 650);
      }
    };
    update();
    state.countdownTimer = setInterval(update, 100);
  }

  function getMe() {
    if (!state.room) return null;
    return state.room.players.find((player) => player.id === state.myId) || null;
  }

  function isHost() {
    const me = getMe();
    return Boolean(me && me.host);
  }

  function renderLobby() {
    if (!state.room) return;
    const room = state.room;
    $('lobby-code').textContent = room.code;
    $('share-link').textContent = 'Do‘stlaringga ' + room.code + ' kodini yubor.';
    $('player-count').textContent = room.players.length + ' / ' + room.maxPlayers;
    const me = getMe();
    $('ready-button').textContent = me && me.ready ? '✓ TAYYOR' : '✓ TAYYORMAN';
    $('ready-button').classList.toggle('ready-active', Boolean(me && me.ready));
    $('track-select').value = room.settings.track;
    $('laps-select').value = String(room.settings.laps);
    $('bot-count').value = String(room.settings.botCount || 0);
    $('bot-difficulty').value = room.settings.botDifficulty || 'normal';
    $('track-select').disabled = !isHost();
    $('laps-select').disabled = !isHost();
    $('bot-count').disabled = !isHost();
    $('bot-difficulty').disabled = !isHost();
    $('start-race').disabled = !isHost() || room.players.filter((p) => p.connected).length < 2 ||
      room.players.some((p) => p.connected && !p.ready);
    $('ready-button').disabled = !me;
    const botCount = room.players.filter((p) => p.isBot).length;
    $('lobby-hint').textContent = isHost()
      ? (botCount ? 'Siz va ' + botCount + ' bot tayyor. Do‘stlaringiz ham qo‘shilishi mumkin.' : 'Yakka poyga uchun botlar sonini tanlang yoki do‘stlaringizni taklif qiling.')
      : 'Host sozlamalarni tanlaydi. Tayyor bo‘lsangiz tugmani bosing.';
    $('lobby-players').innerHTML = room.players.map((player) => {
      let badge = player.isBot ? 'BOT · AI' : (player.host ? 'HOST' : (player.ready ? 'TAYYOR' : 'KUTMOQDA'));
      if (!player.connected) badge = 'QAYTA ULANMOQDA';
      return '<div class="player-row">' +
        '<span class="player-swatch" style="background:' + escapeHtml(player.color) + ';color:' + escapeHtml(player.color) + '"></span>' +
        '<span class="player-name">' + escapeHtml(player.nickname) + (player.id === state.myId ? ' <small>(SIZ)</small>' : '') + '</span>' +
        '<span class="player-badge ' + (player.ready ? 'ready' : '') + ' ' + (player.host ? 'host' : '') + '">' + badge + '</span>' +
        '</div>';
    }).join('');
  }

  function getProfile() {
    saveProfile();
    return { nickname: state.nickname, color: state.color, carId: state.carId };
  }

  function renderGarage() {
    const grid = $('garage-grid');
    if (!grid) return;
    grid.innerHTML = getCars().map((car) => {
      const selected = car.id === state.carId;
      const body = car.shape === 'sport' ? 'M26 62 L42 42 L75 34 L95 20 L145 20 L169 37 L194 45 L202 62 L194 77 L26 77 Z' :
        car.shape === 'sedan' ? 'M22 60 L39 43 L70 39 L89 25 L145 25 L164 40 L188 45 L199 61 L194 77 L27 77 Z' :
        car.shape === 'suv' ? 'M22 54 L35 35 L65 30 L155 30 L180 43 L198 52 L202 76 L22 76 Z' :
        'M25 58 L42 39 L72 34 L91 24 L145 24 L169 40 L193 48 L200 75 L25 75 Z';
      return '<button class="garage-card ' + (selected ? 'selected' : '') + '" data-car="' + escapeHtml(car.id) + '" aria-pressed="' + selected + '">' +
        '<div class="garage-card-top"><span>' + escapeHtml(car.className) + '</span><b>' + (selected ? 'TANLANGAN' : 'TANLASH') + '</b></div>' +
        '<svg class="garage-car-art" viewBox="0 0 220 105" role="img" aria-label="' + escapeHtml(car.name) + '"><ellipse cx="110" cy="83" rx="82" ry="9" fill="#000" opacity=".3"/><path d="' + body + '" fill="' + escapeHtml(car.paint) + '" stroke="#dcecff" stroke-opacity=".38" stroke-width="2"/><path d="M78 39 L94 27 L143 27 L158 42 Z" fill="#14283d"/><path d="M103 30 L103 41 M145 30 L158 42" stroke="#8eeaff" stroke-opacity=".45" stroke-width="2"/><rect x="36" y="69" width="27" height="15" rx="6" fill="#080d18"/><rect x="158" y="69" width="27" height="15" rx="6" fill="#080d18"/><rect x="40" y="72" width="18" height="9" rx="4" fill="#8795a8"/><rect x="162" y="72" width="18" height="9" rx="4" fill="#8795a8"/><path d="M27 61 L38 57 L43 66 L29 68 Z M190 57 L201 61 L199 68 L186 66 Z" fill="#f7fbff"/></svg>' +
        '<div class="garage-card-name">' + escapeHtml(car.name) + '</div><p>' + escapeHtml(car.description) + '</p>' +
        '<div class="garage-stats"><span>CLASS <b>' + escapeHtml(car.className) + '</b></span><span>BALANCE <b>FAIR</b></span></div></button>';
    }).join('');
  }

  function selectCar(id) {
    const car = getCars().find((item) => item.id === id);
    if (!car) return;
    state.carId = car.id;
    saveProfile();
    renderGarage();
    toast(car.name + ' tanlandi.');
  }

  async function createRoom() {
    const profile = getProfile();
    const isPrivate = $('private-room').checked;
    const pin = String($('room-pin').value || '').replace(/\D/g, '').slice(0, 4);
    if (isPrivate && pin.length !== 4) {
      toast('Yopiq xona uchun 4 xonali PIN kiriting.');
      return;
    }
    try {
      await ensureRealtime();
      send({
        type: 'create_room',
        name: $('room-name').value,
        visibility: isPrivate ? 'private' : 'public',
        pin,
        track: 'night',
        laps: 2,
        maxPlayers: 8,
        nickname: profile.nickname,
        color: profile.color,
        carId: profile.carId
      });
    } catch (error) { toast(error.message); }
  }

  async function joinRoom(code, pin) {
    const profile = getProfile();
    const cleanCode = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
    if (cleanCode.length !== 5) {
      toast('Xona kodi 5 ta belgidan iborat bo‘lishi kerak.');
      return;
    }
    try {
      await ensureRealtime();
      send({ type: 'join_room', code: cleanCode, pin: String(pin || ''), nickname: profile.nickname, color: profile.color, carId: profile.carId });
    } catch (error) { toast(error.message); }
  }

  async function quickJoin() {
    const profile = getProfile();
    try {
      await ensureRealtime();
      send({ type: 'quick_join', nickname: profile.nickname, color: profile.color, carId: profile.carId });
    } catch (error) { toast(error.message); }
  }

  function leaveRoom() {
    neutralInput();
    if (!send({ type: 'leave_room' })) {
      state.room = null;
      state.myId = null;
      saveSession(null);
      showScreen('home');
    }
  }

  function setReady() {
    const me = getMe();
    if (me) send({ type: 'ready', ready: !me.ready });
  }

  function updateRoomSettings() {
    if (!isHost()) return;
    send({
      type: 'settings',
      track: $('track-select').value,
      laps: Number($('laps-select').value)
    });
  }

  function updateBotSettings() {
    if (!isHost()) return;
    send({ type: 'set_bots', count: Number($('bot-count').value), difficulty: $('bot-difficulty').value });
  }

  function startRace() {
    if (isHost()) send({ type: 'start_race' });
  }

  function returnLobby() {
    if (isHost()) send({ type: 'return_lobby' });
    else toast('Lobbyga faqat host qaytara oladi.');
  }

  function copyText(value) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(value).then(() => toast('Nusxalandi.')).catch(() => fallbackCopy(value));
    } else fallbackCopy(value);
  }

  function fallbackCopy(value) {
    const input = document.createElement('textarea');
    input.value = value;
    input.style.position = 'fixed';
    input.style.opacity = '0';
    document.body.appendChild(input);
    input.select();
    try { document.execCommand('copy'); toast('Nusxalandi.'); } catch (_) { toast('Nusxalash ishlamadi.'); }
    input.remove();
  }

  function shareRoom() {
    if (!state.room) return;
    const link = ROOM_LINK + '?room=' + encodeURIComponent(state.room.code);
    const message = 'Friend Race xonasi: ' + state.room.code + ' · ' + link;
    if (navigator.share) {
      navigator.share({ title: 'Friend Race', text: message, url: link }).catch(() => {});
    } else copyText(message);
  }

  function showFinish(results) {
    $('finish-panel').hidden = false;
    showScreen('race');
    const sorted = (results || []).slice().sort((a, b) => Number(a.rank) - Number(b.rank));
    const me = sorted.find((result) => result.playerId === state.myId);
    $('finish-title').textContent = me ? (me.rank === 1 ? 'G‘ALABA!' : 'MARRA!') : 'POYGA TUGADI';
    $('finish-results').innerHTML = sorted.map((result) => {
      const time = result.finishTime == null ? 'Ulanish uzildi' : Number(result.finishTime).toFixed(2) + ' s';
      return '<div class="finish-row"><span>#' + Number(result.rank) + ' · ' + escapeHtml(result.nickname) +
        (result.playerId === state.myId ? ' (SIZ)' : '') + '</span><b>' + time + '</b></div>';
    }).join('');
    $('return-lobby').disabled = !isHost();
  }

  function applyRaceSnapshot(players) {
    const room = state.room;
    if (!room) return;
    room.players = players;
    for (const player of players) {
      const old = state.snapshots.get(player.id);
      if (!old) {
        state.snapshots.set(player.id, { distance: player.distance, lane: player.lane, speed: player.speedKmh, target: player, initialized: true });
      } else {
        old.distanceTarget = player.distance;
        old.laneTarget = player.lane;
        old.speedTarget = player.speedKmh;
        old.target = player;
      }
    }
    renderRaceHud();
  }

  function renderRaceHud() {
    const room = state.room;
    if (!room) return;
    const me = getMe();
    if (me) {
      const total = TRACK_LENGTH * room.settings.laps;
      const progress = Math.min(100, (me.distance / total) * 100);
      $('speed-value').textContent = String(Math.round(me.speedKmh || 0));
      $('progress-value').textContent = Math.round(progress) + '%';
      $('progress-bar').style.width = progress + '%';
      $('race-lap').textContent = 'LAP ' + Math.min(room.settings.laps, Math.floor(me.distance / TRACK_LENGTH) + 1) + ' / ' + room.settings.laps;
      const ranking = room.players.slice().sort((a, b) => {
        if (a.finished && b.finished) return a.finishRank - b.finishRank;
        if (a.finished) return -1;
        if (b.finished) return 1;
        return b.distance - a.distance;
      });
      $('race-rank').textContent = '#' + (ranking.findIndex((player) => player.id === state.myId) + 1);
      $('race-standings').innerHTML = ranking.map((player, index) => {
        return '<div class="stand-row"><span class="stand-rank">' + (index + 1) + '</span>' +
          '<span class="stand-swatch" style="background:' + escapeHtml(player.color) + '"></span>' +
          '<span class="stand-name">' + escapeHtml(player.nickname) + '</span>' +
          '<span class="stand-speed">' + (player.finished ? 'FINISH' : Math.round(player.speedKmh || 0) + ' km/h') + '</span></div>';
      }).join('');
    }
  }

  function neutralInput() {
    state.input = { throttle: false, brake: false, steer: 0, nitro: false };
    state.lastInputSent = '';
    if (state.room && (state.room.status === 'racing' || state.room.status === 'countdown')) {
      send({ type: 'input', throttle: false, brake: false, steer: 0, nitro: false });
    }
  }

  function currentInput() {
    const keys = state.heldKeys || new Set();
    const controls = state.heldControls || new Set();
    return {
      throttle: keys.has('ArrowUp') || keys.has('KeyW') || controls.has('throttle'),
      brake: keys.has('ArrowDown') || keys.has('KeyS') || controls.has('brake'),
      steer: (keys.has('ArrowRight') || keys.has('KeyD') || controls.has('right') ? 1 : 0) -
        (keys.has('ArrowLeft') || keys.has('KeyA') || controls.has('left') ? 1 : 0),
      nitro: keys.has('Space') || controls.has('nitro')
    };
  }

  function startInputLoop() {
    if (state.inputTimer) clearInterval(state.inputTimer);
    state.inputTimer = setInterval(() => {
      if (state.screen !== 'race' || !state.room || state.room.status !== 'racing') return;
      state.input = currentInput();
      const packed = JSON.stringify(state.input);
      if (packed !== state.lastInputSent || Date.now() - state.lastInputSentAt >= 100) {
        send({ type: 'input', ...state.input });
        state.lastInputSent = packed;
        state.lastInputSentAt = Date.now();
      }
    }, 50);
  }

  function setupControls() {
    state.heldKeys = new Set();
    state.heldControls = new Set();
    window.addEventListener('keydown', (event) => {
      if (event.code === 'ArrowUp' || event.code === 'ArrowDown' || event.code === 'ArrowLeft' ||
          event.code === 'ArrowRight' || event.code === 'Space') event.preventDefault();
      state.heldKeys.add(event.code);
      if (state.screen === 'race' && !state.inputTimer) startInputLoop();
    }, { passive: false });
    window.addEventListener('keyup', (event) => {
      state.heldKeys.delete(event.code);
    });
    window.addEventListener('blur', () => {
      state.heldKeys.clear();
      state.heldControls.clear();
      neutralInput();
    });
    document.querySelectorAll('[data-control]').forEach((button) => {
      const control = button.getAttribute('data-control');
      const down = (event) => {
        event.preventDefault();
        state.heldControls.add(control);
        try { button.setPointerCapture(event.pointerId); } catch (_) {}
      };
      const up = (event) => {
        event.preventDefault();
        state.heldControls.delete(control);
      };
      button.addEventListener('pointerdown', down);
      button.addEventListener('pointerup', up);
      button.addEventListener('pointercancel', up);
      button.addEventListener('lostpointercapture', up);
      button.addEventListener('contextmenu', (event) => event.preventDefault());
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        state.heldKeys.clear();
        state.heldControls.clear();
        neutralInput();
      }
    });
  }

  let raceRenderActive = false;

  function startRaceRendering() {
    if (raceRenderActive) return;
    raceRenderActive = true;
    requestAnimationFrame(drawRace);
  }

  function trackTheme() {
    const room = state.room;
    return room ? room.settings.track : 'night';
  }

  function drawRace() {
    if (state.screen !== 'race') {
      raceRenderActive = false;
      return;
    }
    const canvas = $('race-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const width = 1200, height = 720;
    const theme = trackTheme();
    const themes = {
      night: { top: '#071523', bottom: '#122b3d', road: '#263a4b', line: '#54dfff', grass: '#102a2d', glow: '#00d8ff' },
      coast: { top: '#062338', bottom: '#134052', road: '#394956', line: '#9df1e7', grass: '#0d514b', glow: '#58e3cf' },
      desert: { top: '#352219', bottom: '#624026', road: '#504746', line: '#ffd38a', grass: '#67512d', glow: '#ffad55' }
    };
    const colors = themes[theme] || themes.night;
    const bg = ctx.createLinearGradient(0, 0, 0, height);
    bg.addColorStop(0, colors.top);
    bg.addColorStop(1, colors.bottom);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    ctx.save();
    ctx.globalAlpha = 0.16;
    ctx.strokeStyle = '#a8d9e8';
    ctx.lineWidth = 1;
    for (let x = 25; x < width; x += 42) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, height); ctx.stroke();
    }
    for (let y = 20; y < height; y += 42) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(width, y); ctx.stroke();
    }
    ctx.restore();

    ctx.fillStyle = colors.grass;
    ctx.beginPath(); ctx.ellipse(600, 350, 495, 292, 0, 0, Math.PI * 2); ctx.fill();
    ctx.shadowColor = colors.glow;
    ctx.shadowBlur = 22;
    ctx.strokeStyle = colors.road;
    ctx.lineWidth = 142;
    ctx.lineCap = 'round';
    ctx.beginPath(); ctx.ellipse(600, 350, 420, 236, 0, 0, Math.PI * 2); ctx.stroke();
    ctx.shadowBlur = 0;

    ctx.strokeStyle = 'rgba(235,244,255,.85)';
    ctx.lineWidth = 5;
    ctx.setLineDash([18, 15]);
    ctx.beginPath(); ctx.ellipse(600, 350, 420, 236, 0, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([]);

    ctx.strokeStyle = 'rgba(255,255,255,.2)';
    ctx.lineWidth = 3;
    ctx.beginPath(); ctx.ellipse(600, 350, 348, 164, 0, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = 'rgba(4,14,22,.28)';
    ctx.beginPath(); ctx.ellipse(600, 350, 345, 161, 0, 0, Math.PI * 2); ctx.fill();

    ctx.fillStyle = 'rgba(235,244,255,.9)';
    ctx.fillRect(585, 108, 30, 4);
    ctx.fillRect(585, 588, 30, 4);
    ctx.save();
    ctx.translate(600, 350);
    ctx.fillStyle = 'rgba(255,255,255,.1)';
    ctx.font = '900 37px system-ui';
    ctx.textAlign = 'center';
    ctx.fillText('FRIEND RACE', 0, -6);
    ctx.fillStyle = 'rgba(255,255,255,.32)';
    ctx.font = '800 12px system-ui';
    ctx.fillText('STAY ON TRACK  •  FINISH FIRST', 0, 20);
    ctx.restore();

    const players = state.room ? state.room.players : [];
    const localPlayer = getMe();
    const total = TRACK_LENGTH * (state.room ? state.room.settings.laps : 2);
    for (const player of players) {
      const snap = state.snapshots.get(player.id);
      let distance = Number(player.distance) || 0;
      let lane = Number(player.lane) || 0;
      if (snap) {
        const targetDistance = snap.distanceTarget === undefined ? snap.distance : snap.distanceTarget;
        const targetLane = snap.laneTarget === undefined ? snap.lane : snap.laneTarget;
        snap.distance += (targetDistance - snap.distance) * 0.22;
        snap.lane += (targetLane - snap.lane) * 0.2;
        distance = snap.distance;
        lane = snap.lane;
      }
      const progress = Math.max(0, Math.min(1, distance / total));
      const angle = progress * Math.PI * 2 - Math.PI / 2;
      const rx = 420, ry = 236;
      const normalLength = Math.hypot(ry * Math.cos(angle), rx * Math.sin(angle)) || 1;
      const nx = (ry * Math.cos(angle)) / normalLength;
      const ny = (rx * Math.sin(angle)) / normalLength;
      const x = 600 + rx * Math.cos(angle) + nx * lane * 25;
      const y = 350 + ry * Math.sin(angle) + ny * lane * 25;
      const tangentX = -rx * Math.sin(angle);
      const tangentY = ry * Math.cos(angle);
      const rotation = Math.atan2(tangentY, tangentX);
      const carMeta = getCars().find((car) => car.id === player.carId);
      const carWidth = carMeta && carMeta.shape === 'sport' ? 46 : carMeta && carMeta.shape === 'suv' ? 43 : 40;
      const carHeight = carMeta && carMeta.shape === 'suv' ? 25 : 22;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(rotation);
      ctx.shadowColor = player.color;
      ctx.shadowBlur = 14;
      ctx.fillStyle = 'rgba(0,0,0,.35)';
      roundRect(ctx, -carWidth / 2 + 1, -carHeight / 2 + 1, carWidth, carHeight, 7);
      ctx.fill();
      ctx.fillStyle = player.color;
      roundRect(ctx, -carWidth / 2, -carHeight / 2, carWidth, carHeight, carMeta && carMeta.shape === 'sport' ? 5 : 7);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = 'rgba(8,15,24,.88)';
      roundRect(ctx, -6, -carHeight / 2 + 3, 17, carHeight - 6, 4);
      ctx.fill();
      ctx.fillStyle = '#eafaff';
      ctx.fillRect(carWidth / 2 - 6, -7, 3, 4);
      ctx.fillRect(carWidth / 2 - 6, 3, 3, 4);
      ctx.fillStyle = '#ff5b66';
      ctx.fillRect(-carWidth / 2, -7, 3, 4);
      ctx.fillRect(-carWidth / 2, 3, 3, 4);
      ctx.restore();
      ctx.save();
      ctx.font = '800 13px system-ui';
      ctx.textAlign = 'center';
      ctx.fillStyle = '#f6fbff';
      ctx.shadowColor = '#07111c';
      ctx.shadowBlur = 5;
      ctx.fillText(player.nickname + (player.id === state.myId ? ' · SIZ' : player.isBot ? ' · BOT' : ''), x, y - 20);
      ctx.restore();
      if (localPlayer && localPlayer.id === player.id) {
        $('speed-value').textContent = String(Math.round(player.speedKmh || 0));
      }
    }
    requestAnimationFrame(drawRace);
  }

  function roundRect(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  function bindEvents() {
    $('nickname').value = state.nickname;
    $('profile-avatar').textContent = state.nickname.charAt(0).toUpperCase();
    document.querySelectorAll('.color-dot').forEach((button) => {
      button.classList.toggle('selected', button.dataset.color === state.color);
      button.addEventListener('click', () => {
        state.color = button.dataset.color;
        document.querySelectorAll('.color-dot').forEach((dot) => dot.classList.toggle('selected', dot === button));
        saveProfile();
      });
    });
    $('nickname').addEventListener('change', saveProfile);
    $('open-garage').addEventListener('click', () => showScreen('garage'));
    $('garage-back').addEventListener('click', () => showScreen('home'));
    $('garage-grid').addEventListener('click', (event) => {
      const card = event.target.closest('[data-car]');
      if (card) selectCar(card.dataset.car);
    });
    $('nickname').addEventListener('input', () => {
      $('profile-avatar').textContent = ($('nickname').value || 'P').charAt(0).toUpperCase();
    });
    $('private-room').addEventListener('change', () => {
      $('pin-wrap').hidden = !$('private-room').checked;
    });
    $('create-room').addEventListener('click', createRoom);
    $('join-room').addEventListener('click', () => joinRoom($('join-code').value, $('join-pin').value));
    $('join-code').addEventListener('input', () => { $('join-code').value = $('join-code').value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5); });
    $('join-code').addEventListener('keydown', (event) => { if (event.key === 'Enter') joinRoom($('join-code').value, $('join-pin').value); });
    $('join-pin').addEventListener('keydown', (event) => { if (event.key === 'Enter') joinRoom($('join-code').value, $('join-pin').value); });
    $('quick-join').addEventListener('click', quickJoin);
    $('refresh-rooms').addEventListener('click', refreshRooms);
    $('room-list').addEventListener('click', (event) => {
      const button = event.target.closest('[data-join]');
      if (button) joinRoom(button.dataset.join, '');
    });
    $('leave-lobby').addEventListener('click', leaveRoom);
    $('ready-button').addEventListener('click', setReady);
    $('start-race').addEventListener('click', startRace);
    $('track-select').addEventListener('change', updateRoomSettings);
    $('laps-select').addEventListener('change', updateRoomSettings);
    $('bot-count').addEventListener('change', updateBotSettings);
    $('bot-difficulty').addEventListener('change', updateBotSettings);
    $('copy-room-code').addEventListener('click', () => { if (state.room) copyText(state.room.code); });
    $('share-room').addEventListener('click', shareRoom);
    $('return-lobby').addEventListener('click', returnLobby);
    $('pause-race').addEventListener('click', () => {
      neutralInput();
      toast('Boshqaruv vaqtincha to‘xtatildi. Davom etish uchun gazni bosing.');
    });
    setupControls();
  }

  async function start() {
    bindEvents();
    saveProfile();
    const url = new URL(location.href);
    const invite = url.searchParams.get('room');
    if (invite) $('join-code').value = invite.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
    if (BACKEND) {
      wakeBackend().then((ready) => {
        if (ready) ensureConnected().catch(() => {});
        refreshRooms();
      });
    } else {
      setNetwork('offline', 'Server manzili sozlanmagan');
      $('room-list').innerHTML = '<div class="empty-state">public/config.js ichida backendUrl sozlanmagan.</div>';
    }
    state.roomPollTimer = setInterval(() => {
      if (state.screen === 'home') refreshRooms();
      if (state.connected) send({ type: 'list_rooms' });
    }, 12000);
    if (invite) {
      setTimeout(() => toast('Xona kodi tayyor. Nickingizni tekshirib, qo‘shiling.'), 500);
    }
  }

  start();
})();
