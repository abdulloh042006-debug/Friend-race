import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 3000;
export const TRACK_LENGTH = 2100;
const RECONNECT_GRACE_MS = 30_000;
const ROOM_IDLE_MS = 2 * 60 * 60 * 1000;
const MAX_PLAYERS = 8;
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TRACKS = new Set(['night', 'coast', 'desert']);
const CAR_IDS = new Set(['matiz', 'tico', 'nexia', 'cobalt', 'gentra', 'malibu', 'rally', 'supra']);
const BOT_DIFFICULTIES = new Set(['easy', 'normal', 'hard']);
const BOT_NAMES = ['Turbo Bot', 'Drift Bot', 'Racer Bot', 'Nitro Bot', 'Shadow Bot', 'Apex Bot', 'Road Bot'];
const BOT_COLORS = ['#ff5577', '#a78bfa', '#fbbf24', '#4ade80', '#fb923c', '#f472b6', '#94a3b8'];
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

const now = () => Date.now();
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const randomId = () => crypto.randomBytes(12).toString('hex');
const makeToken = () => crypto.randomBytes(32).toString('base64url');
const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest();
const safeEqual = (a, b) => {
  const left = Buffer.isBuffer(a) ? a : Buffer.from(String(a));
  const right = Buffer.isBuffer(b) ? b : Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};
const json = (res, status, value) => {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(JSON.stringify(value));
};

export function sanitizeNickname(value) {
  const nick = String(value || '')
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 16);
  return nick || 'Poygachi';
}

function safeColor(value) {
  const color = String(value || '').toLowerCase();
  return /^#[0-9a-f]{6}$/.test(color) ? color : '#29d8ff';
}

function safeCarId(value) {
  const id = String(value || 'matiz').toLowerCase();
  return CAR_IDS.has(id) ? id : 'matiz';
}

function sanitizeRoomName(value) {
  const name = String(value || "Do'stlar poygasi")
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 28);
  return name || "Do'stlar poygasi";
}

function createRoomCode(rooms) {
  for (let attempt = 0; attempt < 100; attempt++) {
    let code = '';
    for (let i = 0; i < 5; i++) {
      code += ROOM_ALPHABET[crypto.randomInt(ROOM_ALPHABET.length)];
    }
    if (!rooms.has(code)) return code;
  }
  throw new Error('Room code space is temporarily full.');
}

function pinDigest(pin) {
  const clean = String(pin || '').replace(/\D/g, '').slice(0, 4);
  if (!/^\d{4}$/.test(clean)) return null;
  const salt = crypto.randomBytes(16);
  const digest = crypto.scryptSync(clean, salt, 32);
  return { salt: salt.toString('hex'), digest: digest.toString('hex') };
}

function verifyPin(pin, stored) {
  if (!stored) return true;
  const clean = String(pin || '').replace(/\D/g, '').slice(0, 4);
  if (!/^\d{4}$/.test(clean)) return false;
  const calculated = crypto.scryptSync(clean, Buffer.from(stored.salt, 'hex'), 32);
  return safeEqual(calculated, Buffer.from(stored.digest, 'hex'));
}

function activeCount(room) {
  return room.players.filter((player) => player.connected || player.reconnectUntil > now()).length;
}

function uniqueNickname(room, desired) {
  const base = sanitizeNickname(desired);
  const taken = new Set(room.players.map((p) => p.nickname.toLocaleLowerCase()));
  if (!taken.has(base.toLocaleLowerCase())) return base;
  for (let i = 2; i < 100; i++) {
    const suffix = ' ' + i;
    const candidate = base.slice(0, 16 - suffix.length) + suffix;
    if (!taken.has(candidate.toLocaleLowerCase())) return candidate;
  }
  return base.slice(0, 12) + '-' + crypto.randomBytes(2).toString('hex');
}

function newPlayer(room, data, isHost) {
  const resumeToken = makeToken();
  const player = {
    id: randomId(),
    tokenHash: hashToken(resumeToken),
    nickname: uniqueNickname(room, data.nickname),
    color: safeColor(data.color),
    carId: safeCarId(data.carId),
    isBot: false,
    connected: true,
    reconnectUntil: 0,
    socket: null,
    ready: Boolean(isHost),
    input: { throttle: false, brake: false, steer: 0, nitro: false },
    inputExpiresAt: 0,
    lastInputAt: 0,
    distance: 0,
    speed: 0,
    lane: 0,
    boost: 1,
    finished: false,
    finishRank: 0,
    finishTime: 0,
    joinedAt: now()
  };
  return { player, resumeToken };
}

function serializePlayer(room, player) {
  const lap = Math.min(room.settings.laps, Math.floor(player.distance / TRACK_LENGTH) + 1);
  return {
    id: player.id,
    nickname: player.nickname,
    color: player.color,
    carId: player.carId || 'matiz',
    isBot: Boolean(player.isBot),
    connected: player.connected,
    ready: player.ready,
    host: player.id === room.hostId,
    distance: Math.round(player.distance * 10) / 10,
    speedKmh: Math.round(player.speed * 3.6),
    lane: Math.round(player.lane * 100) / 100,
    boost: Math.round(player.boost * 100) / 100,
    lap,
    finished: player.finished,
    finishRank: player.finishRank,
    finishTime: player.finishTime
  };
}

function serializeRoom(room) {
  return {
    code: room.code,
    name: room.name,
    visibility: room.visibility,
    status: room.status,
    hostId: room.hostId,
    maxPlayers: room.maxPlayers,
    settings: { ...room.settings },
    players: room.players.map((player) => serializePlayer(room, player)),
    results: room.status === 'finished' ? room.results : [],
    createdAt: room.createdAt
  };
}

function publicRoom(room) {
  return {
    code: room.code,
    name: room.name,
    players: activeCount(room),
    maxPlayers: room.maxPlayers,
    track: room.settings.track,
    laps: room.settings.laps,
    hasPin: Boolean(room.pin),
    status: room.status
  };
}

export function createFriendRaceServer(options = {}) {
  const rooms = new Map();
  const peers = new Set();
  const startedAt = now();
  const port = Number.isInteger(options.port) ? options.port : PORT;
  const healthVersion = process.env.RENDER_GIT_COMMIT || 'local';
  let tickTimer = null;
  let cleanupTimer = null;
  let heartbeatTimer = null;

  function send(socket, message) {
    if (socket && socket.readyState === WebSocket.OPEN) {
      try { socket.send(JSON.stringify(message)); } catch (_) {}
    }
  }

  function broadcast(room, message, exceptId = null) {
    for (const player of room.players) {
      if (player.id !== exceptId && player.connected) send(player.socket, message);
    }
  }

  function sendRoom(room) {
    broadcast(room, { type: 'lobby_update', room: serializeRoom(room) });
  }

  function findPlayer(room, id) {
    return room.players.find((player) => player.id === id) || null;
  }

  function findSession(playerId) {
    for (const room of rooms.values()) {
      const player = findPlayer(room, playerId);
      if (player) return { room, player };
    }
    return null;
  }

  function detachClient(client) {
    if (!client.roomCode || !client.playerId) return;
    const room = rooms.get(client.roomCode);
    if (!room) return;
    const player = findPlayer(room, client.playerId);
    if (!player || player.socket !== client.socket) return;
    player.connected = false;
    player.socket = null;
    player.reconnectUntil = now() + RECONNECT_GRACE_MS;
    player.input = { throttle: false, brake: false, steer: 0, nitro: false };
    player.inputExpiresAt = 0;
    if (room.hostId === player.id) {
      const nextHost = room.players.find((member) => member.id !== player.id && member.connected && !member.isBot);
      room.hostId = nextHost ? nextHost.id : null;
      if (nextHost) broadcast(room, { type: 'host_migrated', hostId: nextHost.id, hostName: nextHost.nickname });
    }
    room.lastActivity = now();
    broadcast(room, {
      type: 'player_disconnected',
      playerId: player.id,
      nickname: player.nickname,
      graceMs: RECONNECT_GRACE_MS
    });
    sendRoom(room);
  }

  function assignToRoom(client, room, player, resumeToken, reconnected = false) {
    player.connected = true;
    if (!room.hostId) room.hostId = player.id;
    player.reconnectUntil = 0;
    player.socket = client.socket;
    client.playerId = player.id;
    client.roomCode = room.code;
    room.lastActivity = now();
    const payload = {
      type: 'room_joined',
      reconnected,
      session: resumeToken ? { playerId: player.id, resumeToken } : { playerId: player.id },
      room: serializeRoom(room)
    };
    send(client.socket, payload);
    broadcast(room, {
      type: reconnected ? 'player_reconnected' : 'player_joined',
      playerId: player.id,
      nickname: player.nickname
    }, player.id);
    sendRoom(room);
  }

  function removePlayer(room, playerId, explicit = false) {
    const index = room.players.findIndex((player) => player.id === playerId);
    if (index < 0) return;
    const [removed] = room.players.splice(index, 1);
    if (removed.socket) {
      const target = removed.socket;
      removed.socket = null;
      for (const peer of peers) {
        if (peer.socket === target) {
          peer.roomCode = null;
          peer.playerId = null;
        }
      }
    }
    if (room.hostId === playerId) {
      const nextHost = room.players.find((player) => player.connected && !player.isBot);
      room.hostId = nextHost ? nextHost.id : null;
      if (nextHost) {
        broadcast(room, {
          type: 'host_migrated',
          hostId: nextHost.id,
          hostName: nextHost.nickname
        });
      }
    }
    if (room.players.length === 0) {
      rooms.delete(room.code);
      return;
    }
    if (explicit) {
      broadcast(room, { type: 'player_left', playerId, nickname: removed.nickname });
    }
    sendRoom(room);
  }

  function createRoom(client, message) {
    if (client.roomCode) {
      send(client.socket, { type: 'error', code: 'ALREADY_IN_ROOM', message: "Siz allaqachon xonadasiz." });
      return;
    }
    const visibility = message.visibility === 'private' ? 'private' : 'public';
    const requestedPin = String(message.pin || '').replace(/\D/g, '').slice(0, 4);
    if (visibility === 'private' && !/^\d{4}$/.test(requestedPin)) {
      send(client.socket, { type: 'error', code: 'BAD_PIN', message: 'Yopiq xona uchun 4 xonali PIN kerak.' });
      return;
    }
    const room = {
      code: createRoomCode(rooms),
      name: sanitizeRoomName(message.name),
      visibility,
      pin: visibility === 'private' ? pinDigest(requestedPin) : null,
      maxPlayers: Math.floor(clamp(Number(message.maxPlayers) || MAX_PLAYERS, 2, MAX_PLAYERS)),
      hostId: null,
      status: 'lobby',
      settings: {
        track: TRACKS.has(message.track) ? message.track : 'night',
        laps: Math.floor(clamp(Number(message.laps) || 2, 1, 5)),
        botCount: 0,
        botDifficulty: 'normal'
      },
      players: [],
      results: [],
      createdAt: now(),
      lastActivity: now(),
      lastTick: now(),
      startedAt: 0,
      countdownEndsAt: 0,
      finishedAt: 0
    };
    const { player, resumeToken } = newPlayer(room, message, true);
    room.hostId = player.id;
    room.players.push(player);
    rooms.set(room.code, room);
    assignToRoom(client, room, player, resumeToken, false);
  }

  function joinRoom(client, message, quick = false) {
    if (client.roomCode) {
      send(client.socket, { type: 'error', code: 'ALREADY_IN_ROOM', message: "Avval joriy xonadan chiqing." });
      return;
    }
    let room = null;
    if (quick) {
      const candidates = Array.from(rooms.values())
        .filter((candidate) => candidate.visibility === 'public' &&
          candidate.status === 'lobby' && !candidate.pin && activeCount(candidate) < candidate.maxPlayers)
        .sort((a, b) => activeCount(a) - activeCount(b));
      room = candidates[0] || null;
      if (!room) {
        send(client.socket, { type: 'error', code: 'NO_ROOM', message: "Hozir ochiq xona yo'q. Yangi xona yarating." });
        return;
      }
    } else {
      const code = String(message.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
      room = rooms.get(code) || null;
    }
    if (!room) {
      send(client.socket, { type: 'error', code: 'NOT_FOUND', message: "Xona topilmadi. Kodni tekshiring." });
      return;
    }
    if (room.status !== 'lobby') {
      send(client.socket, { type: 'error', code: 'IN_PROGRESS', message: "Bu xonada poyga boshlangan." });
      return;
    }
    if (activeCount(room) >= room.maxPlayers) {
      send(client.socket, { type: 'error', code: 'ROOM_FULL', message: "Xona to'lgan." });
      return;
    }
    if (!verifyPin(message.pin, room.pin)) {
      send(client.socket, { type: 'error', code: 'BAD_PIN', message: "PIN kodi noto'g'ri." });
      return;
    }
    const { player, resumeToken } = newPlayer(room, message, false);
    room.players.push(player);
    assignToRoom(client, room, player, resumeToken, false);
  }

  function setRoomBots(room, requestedCount, requestedDifficulty) {
    const humans = room.players.filter((player) => !player.isBot);
    const maxBots = Math.max(0, room.maxPlayers - humans.length);
    const count = Math.floor(clamp(Number(requestedCount) || 0, 0, maxBots));
    const difficulty = BOT_DIFFICULTIES.has(requestedDifficulty) ? requestedDifficulty : room.settings.botDifficulty;
    const currentBots = room.players.filter((player) => player.isBot);
    while (currentBots.length > count) {
      const bot = currentBots.pop();
      room.players.splice(room.players.indexOf(bot), 1);
    }
    while (currentBots.length < count) {
      const index = currentBots.length;
      const bot = {
        id: 'bot-' + randomId(), tokenHash: null,
        nickname: uniqueNickname(room, BOT_NAMES[index % BOT_NAMES.length]),
        color: BOT_COLORS[index % BOT_COLORS.length],
        carId: ['nexia', 'cobalt', 'gentra', 'rally', 'supra', 'malibu', 'tico'][index % 7],
        isBot: true, botDifficulty: difficulty, aiPhase: index * 1.7,
        connected: true, reconnectUntil: 0, socket: null, ready: true,
        input: { throttle: true, brake: false, steer: 0, nitro: false },
        inputExpiresAt: now() + 1000, lastInputAt: 0,
        distance: 0, speed: 0, lane: 0, boost: 1,
        finished: false, finishRank: 0, finishTime: 0, joinedAt: now()
      };
      room.players.push(bot);
      currentBots.push(bot);
    }
    for (const bot of currentBots) bot.botDifficulty = difficulty;
    room.settings.botCount = count;
    room.settings.botDifficulty = difficulty;
    sendRoom(room);
  }

  function updateBotInput(bot, dt) {
    if (!bot.isBot || bot.finished) return;
    bot.aiPhase += dt;
    const difficulty = bot.botDifficulty || 'normal';
    const throttle = difficulty !== 'easy' || Math.sin(bot.aiPhase * 2.1) > -0.72;
    const laneTarget = Math.sin(bot.aiPhase * (difficulty === 'hard' ? 0.72 : 0.42) + bot.joinedAt % 11) *
      (difficulty === 'hard' ? 0.72 : 0.42);
    const steer = clamp((laneTarget - bot.lane) * (difficulty === 'hard' ? 2.1 : 1.5), -0.7, 0.7);
    const nitroThreshold = difficulty === 'hard' ? 0.12 : difficulty === 'normal' ? 0.32 : 0.58;
    bot.input = { throttle, brake: false, steer, nitro: bot.boost > nitroThreshold && (difficulty === 'hard' || bot.speed > 13) };
    bot.inputExpiresAt = now() + 1000;
  }

  function startRace(room) {
    const connected = room.players.filter((player) => player.connected);
    if (connected.length < 2) return { ok: false, code: 'NEED_PLAYERS', message: "Poyga uchun kamida 2 o'yinchi kerak." };
    if (connected.some((player) => !player.ready)) return { ok: false, code: 'NOT_READY', message: "Hamma o'yinchi tayyor bo'lishi kerak." };
    room.status = 'countdown';
    room.countdownEndsAt = now() + 3200;
    room.startedAt = room.countdownEndsAt;
    room.lastTick = room.countdownEndsAt;
    room.results = [];
    for (const player of room.players) {
      player.distance = 0;
      player.speed = 0;
      player.lane = 0;
      player.boost = 1;
      player.finished = false;
      player.finishRank = 0;
      player.finishTime = 0;
      player.input = { throttle: false, brake: false, steer: 0, nitro: false };
    }
    broadcast(room, {
      type: 'race_countdown',
      startsAt: room.countdownEndsAt,
      settings: { ...room.settings }
    });
    return { ok: true };
  }

  function updatePlayer(room, player, dt) {
    if (!player.connected || player.finished || now() > player.inputExpiresAt) {
      player.input = { throttle: false, brake: false, steer: 0, nitro: false };
      player.inputExpiresAt = 0;
      if (!player.connected || player.finished) return;
    }
    const input = player.input;
    const usingNitro = input.nitro && player.boost > 0.015 && !input.brake;
    const botCaps = { easy: [54, 68], normal: [72, 88], hard: [80, 98] };
    const caps = botCaps[player.botDifficulty || 'normal'] || botCaps.normal;
    const maxSpeed = player.isBot ? (usingNitro ? caps[1] : caps[0]) : (usingNitro ? 91 : 72);
    const throttleForce = input.throttle ? 13.5 : 0;
    const nitroForce = usingNitro ? 5.5 : 0;
    const airAndRolling = 0.045 * player.speed + 0.8;
    const brakingForce = input.brake ? 15.5 : 0;
    const acceleration = throttleForce + nitroForce - airAndRolling - brakingForce;
    player.speed = clamp(player.speed + acceleration * dt, 0, maxSpeed);
    if (usingNitro) player.boost = Math.max(0, player.boost - dt * 0.24);
    else player.boost = Math.min(1, player.boost + dt * 0.075);
    player.lane = clamp(player.lane + input.steer * dt * 0.95, -1, 1);
    player.distance += player.speed * dt;
    const totalDistance = TRACK_LENGTH * room.settings.laps;
    if (player.distance >= totalDistance) {
      player.distance = totalDistance;
      player.speed = 0;
      player.finished = true;
      player.finishRank = room.results.length + 1;
      player.finishTime = Math.max(0, (now() - room.startedAt) / 1000);
      room.results.push({
        playerId: player.id,
        nickname: player.nickname,
        color: player.color,
        rank: player.finishRank,
        finishTime: Number(player.finishTime.toFixed(2))
      });
      broadcast(room, {
        type: 'player_finished',
        playerId: player.id,
        nickname: player.nickname,
        rank: player.finishRank,
        finishTime: Number(player.finishTime.toFixed(2))
      });
    }
  }

  function sendRaceState(room) {
    const players = room.players.map((player) => serializePlayer(room, player));
    broadcast(room, {
      type: 'race_update',
      serverTime: now(),
      trackLength: TRACK_LENGTH,
      players
    });
  }

  function finishRace(room) {
    room.status = 'finished';
    room.finishedAt = now();
    room.results = room.results.slice().sort((a, b) => a.rank - b.rank);
    for (const player of room.players) {
      if (!player.finished) {
        room.results.push({
          playerId: player.id,
          nickname: player.nickname,
          color: player.color,
          rank: room.results.length + 1,
          finishTime: null,
          disconnected: !player.connected
        });
      }
    }
    broadcast(room, {
      type: 'race_finished',
      results: room.results,
      room: serializeRoom(room)
    });
  }

  function handleRoomMessage(client, message) {
    const room = client.roomCode ? rooms.get(client.roomCode) : null;
    const player = room ? findPlayer(room, client.playerId) : null;
    if (!room || !player || !player.connected || player.socket !== client.socket) return;
    room.lastActivity = now();

    if (message.type === 'ready') {
      if (room.status !== 'lobby') return;
      player.ready = Boolean(message.ready);
      sendRoom(room);
      return;
    }

    if (message.type === 'settings') {
      if (player.id !== room.hostId || room.status !== 'lobby') return;
      if (message.track !== undefined && TRACKS.has(message.track)) room.settings.track = message.track;
      if (message.laps !== undefined) room.settings.laps = Math.floor(clamp(Number(message.laps) || 2, 1, 5));
      sendRoom(room);
      return;
    }

    if (message.type === 'set_bots') {
      if (player.id !== room.hostId || room.status !== 'lobby') return;
      setRoomBots(room, message.count, message.difficulty);
      return;
    }

    if (message.type === 'start_race') {
      if (player.id !== room.hostId || room.status !== 'lobby') return;
      const result = startRace(room);
      if (!result.ok) send(client.socket, { type: 'error', code: result.code, message: result.message });
      return;
    }

    if (message.type === 'input') {
      if (room.status !== 'racing' || player.finished) return;
      const current = now();
      if (current - player.lastInputAt < 35) return;
      player.lastInputAt = current;
      player.input = {
        throttle: message.throttle === true,
        brake: message.brake === true,
        steer: clamp(Number.isFinite(message.steer) ? message.steer : 0, -1, 1),
        nitro: message.nitro === true
      };
      player.inputExpiresAt = current + 300;
      return;
    }

    if (message.type === 'return_lobby') {
      if (player.id !== room.hostId || room.status !== 'finished') return;
      room.status = 'lobby';
      room.results = [];
      room.finishedAt = 0;
      room.startedAt = 0;
      for (const member of room.players) {
        member.ready = member.isBot || member.id === room.hostId;
        member.distance = 0;
        member.speed = 0;
        member.lane = 0;
        member.boost = 1;
        member.finished = false;
        member.finishRank = 0;
        member.finishTime = 0;
        member.input = { throttle: false, brake: false, steer: 0, nitro: false };
        member.inputExpiresAt = 0;
      }
      sendRoom(room);
      return;
    }

    if (message.type === 'leave_room') {
      send(client.socket, { type: 'left_room' });
      client.roomCode = null;
      client.playerId = null;
      removePlayer(room, player.id, true);
    }
  }

  function handleMessage(client, raw) {
    if (raw.length > 16 * 1024) {
      send(client.socket, { type: 'error', code: 'TOO_LARGE', message: 'Xabar hajmi juda katta.' });
      return;
    }
    const time = now();
    if (time - client.rateWindow > 1000) {
      client.rateWindow = time;
      client.messageCount = 0;
    }
    client.messageCount++;
    if (client.messageCount > 45) {
      send(client.socket, { type: 'error', code: 'RATE_LIMIT', message: 'Juda ko\'p so\'rov yuborildi.' });
      return;
    }
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch (_) {
      send(client.socket, { type: 'error', code: 'BAD_JSON', message: 'Xabar formati noto\'g\'ri.' });
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return;
    if (typeof message.type !== 'string') return;

    if (message.type === 'ping') {
      send(client.socket, { type: 'pong', clientTime: Number(message.clientTime) || 0, serverTime: now() });
      return;
    }

    if (message.type === 'list_rooms') {
      const list = Array.from(rooms.values())
        .filter((room) => room.visibility === 'public' && room.status === 'lobby')
        .map(publicRoom);
      send(client.socket, { type: 'rooms', rooms: list, serverTime: now() });
      return;
    }

    if (message.type === 'resume') {
      const playerId = String(message.playerId || '').slice(0, 40);
      const session = findSession(playerId);
      if (!session || !message.resumeToken || !safeEqual(session.player.tokenHash, hashToken(message.resumeToken))) {
        send(client.socket, { type: 'resume_failed' });
        return;
      }
      const oldSocket = session.player.socket;
      if (oldSocket && oldSocket !== client.socket && oldSocket.readyState === WebSocket.OPEN) {
        send(oldSocket, { type: 'session_replaced' });
        try { oldSocket.close(4001, 'Session resumed elsewhere'); } catch (_) {}
      }
      assignToRoom(client, session.room, session.player, null, true);
      return;
    }

    if (message.type === 'create_room') {
      createRoom(client, message);
      return;
    }

    if (message.type === 'join_room') {
      joinRoom(client, message, false);
      return;
    }

    if (message.type === 'quick_join') {
      joinRoom(client, message, true);
      return;
    }

    handleRoomMessage(client, message);
  }

  function cleanupRooms() {
    const current = now();
    for (const room of rooms.values()) {
      for (const player of room.players.slice()) {
        if (!player.connected && player.reconnectUntil && player.reconnectUntil <= current) {
          removePlayer(room, player.id, true);
        }
      }
      const currentRoom = rooms.get(room.code);
      if (!currentRoom) continue;
      if (currentRoom.players.length === 0 || current - currentRoom.lastActivity > ROOM_IDLE_MS) {
        rooms.delete(currentRoom.code);
        continue;
      }
      if (!currentRoom.players.some((player) => player.id === currentRoom.hostId && player.connected)) {
        const nextHost = currentRoom.players.find((player) => player.connected);
        if (nextHost && currentRoom.hostId !== nextHost.id) {
          currentRoom.hostId = nextHost.id;
          broadcast(currentRoom, { type: 'host_migrated', hostId: nextHost.id, hostName: nextHost.nickname });
          sendRoom(currentRoom);
        }
      }
    }
  }

  function tick() {
    const current = now();
    for (const room of rooms.values()) {
      if (room.status === 'countdown' && current >= room.countdownEndsAt) {
        room.status = 'racing';
        room.startedAt = current;
        room.lastTick = current;
        broadcast(room, {
          type: 'race_started',
          startedAt: room.startedAt,
          settings: { ...room.settings }
        });
      }
      if (room.status !== 'racing') continue;
      const dt = clamp((current - room.lastTick) / 1000, 0, 0.1);
      room.lastTick = current;
      for (const player of room.players) {
        if (player.isBot) updateBotInput(player, dt);
        updatePlayer(room, player, dt);
      }
      const connected = room.players.filter((player) => player.connected);
      if (connected.length > 0 && connected.every((player) => player.finished)) {
        finishRace(room);
      } else {
        sendRaceState(room);
      }
    }
  }

  const server = http.createServer((req, res) => {
    const requestUrl = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'));
    const pathname = decodeURIComponent(requestUrl.pathname);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400'
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && (pathname === '/api/health' || pathname === '/healthz')) {
      json(res, 200, {
        ok: true,
        service: 'friend-race',
        version: healthVersion,
        uptimeSeconds: Math.round((now() - startedAt) / 1000),
        rooms: rooms.size,
        players: Array.from(rooms.values()).reduce((sum, room) => sum + room.players.filter((player) => player.connected).length, 0),
        serverTime: now()
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/ping') {
      json(res, 200, { ok: true, serverTime: now(), echo: requestUrl.searchParams.get('t') || null });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/rooms') {
      const list = Array.from(rooms.values())
        .filter((room) => room.visibility === 'public' && room.status === 'lobby')
        .map(publicRoom);
      json(res, 200, { rooms: list, serverTime: now() });
      return;
    }

    if (req.method !== 'GET' || pathname.startsWith('/api/')) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const requested = pathname === '/' ? '/index.html' : pathname;
    const filePath = path.resolve(PUBLIC_DIR, '.' + requested);
    if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== path.join(PUBLIC_DIR, 'index.html')) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    fs.readFile(filePath, (error, body) => {
      if (error) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': (ext === '.html' || path.basename(filePath) === 'config.js') ? 'no-cache' : 'public, max-age=3600, stale-while-revalidate=86400',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin'
      });
      res.end(body);
    });
  });

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16 * 1024,
    perMessageDeflate: false
  });

  function originAllowed(origin) {
    if (!origin) return process.env.NODE_ENV !== 'production';
    let parsed;
    try { parsed = new URL(origin); } catch (_) { return false; }
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') return true;
    const allowed = (process.env.ALLOWED_ORIGINS || 'https://abdulloh042006-debug.github.io')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    return allowed.includes(origin);
  }

  server.on('upgrade', (req, socket, head) => {
    const requestUrl = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'));
    if (requestUrl.pathname !== '/ws' || !originAllowed(req.headers.origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (socket) => {
    const client = {
      socket,
      playerId: null,
      roomCode: null,
      rateWindow: now(),
      messageCount: 0,
      alive: true
    };
    peers.add(client);
    socket.on('pong', () => { client.alive = true; });
    socket.on('message', (raw) => handleMessage(client, raw));
    socket.on('close', () => {
      peers.delete(client);
      detachClient(client);
    });
    socket.on('error', () => {
      peers.delete(client);
      detachClient(client);
    });
    send(socket, {
      type: 'connected',
      serverTime: now(),
      reconnectGraceMs: RECONNECT_GRACE_MS,
      playersOnline: Array.from(rooms.values()).reduce((sum, room) => sum + room.players.filter((player) => player.connected).length, 0)
    });
  });

  function start() {
    if (!tickTimer) tickTimer = setInterval(tick, 50);
    if (!cleanupTimer) cleanupTimer = setInterval(cleanupRooms, 5000);
    heartbeatTimer = setInterval(() => {
      for (const client of peers) {
        if (!client.alive) {
          try { client.socket.terminate(); } catch (_) {}
          continue;
        }
        client.alive = false;
        try { client.socket.ping(); } catch (_) {}
      }
    }, 25_000);
    heartbeatTimer.unref?.();
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '0.0.0.0', () => {
        server.removeListener('error', reject);
        resolve(server.address());
      });
    });
  }

  function stop() {
    if (tickTimer) clearInterval(tickTimer);
    if (cleanupTimer) clearInterval(cleanupTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    tickTimer = null;
    cleanupTimer = null;
    heartbeatTimer = null;
    for (const client of peers) {
      try { client.socket.close(1001, 'Server shutting down'); } catch (_) {}
    }
    peers.clear();
    return new Promise((resolve) => {
      wss.close(() => server.close(() => resolve()));
      if (!server.listening) resolve();
    });
  }

  return { server, wss, rooms, start, stop, tick, cleanupRooms };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createFriendRaceServer();
  app.start().then((address) => {
    console.log('Friend Race server ready on ' + address.port);
    console.log('HTTP health: http://localhost:' + address.port + '/api/health');
    console.log('WebSocket: ws://localhost:' + address.port + '/ws');
  }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
