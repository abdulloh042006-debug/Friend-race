import test from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createFriendRaceServer, sanitizeNickname } from '../server/index.js';
import { TRACK_LENGTH } from '../server/index.js';

async function startServer() {
  const app = createFriendRaceServer({ port: 0 });
  const address = await app.start();
  const base = 'http://127.0.0.1:' + address.port;
  const wsUrl = 'ws://127.0.0.1:' + address.port + '/ws';
  return { app, base, wsUrl, close: () => app.stop() };
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Origin: 'http://127.0.0.1' } });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function nextMessage(ws, predicate, timeout = 2500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', listener);
      reject(new Error('Timed out waiting for server message.'));
    }, timeout);
    const listener = (raw) => {
      let data;
      try { data = JSON.parse(raw.toString()); } catch (_) { return; }
      if (!predicate(data)) return;
      clearTimeout(timer);
      ws.off('message', listener);
      resolve(data);
    };
    ws.on('message', listener);
  });
}

function send(ws, data) {
  ws.send(JSON.stringify(data));
}

test('nickname sanitizer removes markup and control characters', () => {
  assert.equal(sanitizeNickname('  <script>Ali</script>\n '), 'scriptAli/script');
  assert.equal(sanitizeNickname(''), 'Poygachi');
});

test('health endpoint and static frontend are served', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const health = await fetch(server.base + '/api/health').then((response) => response.json());
  assert.equal(health.ok, true);
  assert.equal(health.service, 'friend-race');
  const page = await fetch(server.base + '/').then((response) => response.text());
  assert.match(page, /FRIEND/);
  const cars = await fetch(server.base + '/cars.js').then((response) => response.text());
  assert.match(cars, /FRIEND_RACE_CARS/);
  const styles = await fetch(server.base + '/styles.css').then((response) => response.text());
  assert.match(styles, /garage-grid/);
  const rooms = await fetch(server.base + '/api/rooms').then((response) => response.json());
  assert.deepEqual(rooms.rooms, []);
});

test('players can create a room, join by code and toggle ready', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const host = await connect(server.wsUrl);
  const guest = await connect(server.wsUrl);
  t.after(() => { try { host.close(); guest.close(); } catch (_) {} });

  send(host, { type: 'create_room', name: 'Test room', nickname: 'Host', color: '#29d8ff' });
  const created = await nextMessage(host, (message) => message.type === 'room_joined');
  assert.match(created.room.code, /^[A-HJ-NP-Z2-9]{5}$/);
  assert.equal(created.room.players.length, 1);
  assert.ok(created.session.resumeToken);

  send(guest, { type: 'join_room', code: created.room.code, nickname: 'Guest', color: '#ff5577' });
  const joined = await nextMessage(guest, (message) => message.type === 'room_joined');
  assert.equal(joined.room.players.length, 2);
  assert.equal(joined.room.players[1].nickname, 'Guest');

  send(guest, { type: 'ready', ready: true });
  const updated = await nextMessage(host, (message) => message.type === 'lobby_update' && message.room.players.length === 2 && message.room.players[1].ready);
  assert.equal(updated.room.players[1].ready, true);
});

test('resume token restores the same disconnected player', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const host = await connect(server.wsUrl);
  t.after(() => { try { host.close(); } catch (_) {} });
  send(host, { type: 'create_room', nickname: 'Reconnect Host' });
  const created = await nextMessage(host, (message) => message.type === 'room_joined');
  const oldId = created.session.playerId;
  const token = created.session.resumeToken;
  host.close();
  await new Promise((resolve) => setTimeout(resolve, 60));

  const reconnect = await connect(server.wsUrl);
  t.after(() => { try { reconnect.close(); } catch (_) {} });
  send(reconnect, { type: 'resume', playerId: oldId, resumeToken: token });
  const resumed = await nextMessage(reconnect, (message) => message.type === 'room_joined');
  assert.equal(resumed.reconnected, true);
  assert.equal(resumed.room.players[0].id, oldId);
  assert.equal(resumed.room.players[0].connected, true);
});

test('invalid room join returns a clear error instead of closing socket', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const client = await connect(server.wsUrl);
  t.after(() => { try { client.close(); } catch (_) {} });
  send(client, { type: 'join_room', code: 'XXXXX' });
  const error = await nextMessage(client, (message) => message.type === 'error');
  assert.equal(error.code, 'NOT_FOUND');
});


test('browser scripts parse and required app assets are present', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');
  const config = fs.readFileSync(path.join(root, 'public/config.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(app));
  assert.doesNotThrow(() => new vm.Script(config));
  const cars = fs.readFileSync(path.join(root, 'public/cars.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(cars));
  assert.match(cars, /Daewoo Matiz/);
  assert.equal((cars.match(/\{ id: '/g) || []).length, 8);
  for (const id of ['home-screen', 'garage-screen', 'lobby-screen', 'race-screen', 'race-canvas', 'create-room', 'join-room', 'open-garage', 'garage-grid', 'bot-count']) {
    assert.match(html, new RegExp('id="' + id + '"'));
  }
});

test('private room stays hidden and checks its PIN', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const host = await connect(server.wsUrl);
  const guest = await connect(server.wsUrl);
  t.after(() => { try { host.close(); guest.close(); } catch (_) {} });

  send(host, {
    type: 'create_room', name: 'Private room', visibility: 'private',
    pin: '4729', nickname: 'Host'
  });
  const created = await nextMessage(host, (message) => message.type === 'room_joined');
  const directory = await fetch(server.base + '/api/rooms').then((response) => response.json());
  assert.deepEqual(directory.rooms, []);

  send(guest, { type: 'join_room', code: created.room.code, pin: '1111', nickname: 'Guest' });
  const rejected = await nextMessage(guest, (message) => message.type === 'error');
  assert.equal(rejected.code, 'BAD_PIN');

  send(guest, { type: 'join_room', code: created.room.code, pin: '4729', nickname: 'Guest' });
  const joined = await nextMessage(guest, (message) => message.type === 'room_joined');
  assert.equal(joined.room.players.length, 2);
});

test('ready players start a server countdown and receive authoritative race snapshots', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const host = await connect(server.wsUrl);
  const guest = await connect(server.wsUrl);
  t.after(() => { try { host.close(); guest.close(); } catch (_) {} });

  send(host, { type: 'create_room', nickname: 'Host' });
  const created = await nextMessage(host, (message) => message.type === 'room_joined');
  send(guest, { type: 'join_room', code: created.room.code, nickname: 'Guest' });
  await nextMessage(guest, (message) => message.type === 'room_joined');

  send(guest, { type: 'ready', ready: true });
  await nextMessage(host, (message) => message.type === 'lobby_update' && message.room.players.length === 2 && message.room.players[1].ready);

  send(host, { type: 'start_race' });
  const countdown = await nextMessage(host, (message) => message.type === 'race_countdown');
  assert.equal(countdown.settings.laps, 2);
  await nextMessage(host, (message) => message.type === 'race_started', 5000);

  send(host, { type: 'input', throttle: true, brake: false, steer: 0, nitro: false });
  const snapshot = await nextMessage(host, (message) => message.type === 'race_update', 2500);
  assert.equal(snapshot.players.length, 2);
  assert.ok(snapshot.players.every((player) => Number.isFinite(player.distance)));
  assert.ok(snapshot.players.every((player) => !Object.hasOwn(player, 'x')));
});


test('stale client inputs expire and cannot keep a car accelerating', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const host = await connect(server.wsUrl);
  const guest = await connect(server.wsUrl);
  t.after(() => { try { host.close(); guest.close(); } catch (_) {} });

  send(host, { type: 'create_room', nickname: 'Host' });
  const created = await nextMessage(host, (message) => message.type === 'room_joined');
  send(guest, { type: 'join_room', code: created.room.code, nickname: 'Guest' });
  await nextMessage(guest, (message) => message.type === 'room_joined');
  send(guest, { type: 'ready', ready: true });
  await nextMessage(host, (message) => message.type === 'lobby_update' && message.room.players.length === 2 && message.room.players[1].ready);
  send(host, { type: 'start_race' });
  await nextMessage(host, (message) => message.type === 'race_countdown');
  await nextMessage(host, (message) => message.type === 'race_started', 5000);

  send(host, { type: 'input', throttle: true, steer: 0, nitro: false });
  await new Promise((resolve) => setTimeout(resolve, 430));
  const player = server.app.rooms.get(created.room.code).players.find((member) => member.nickname === 'Host');
  assert.equal(player.input.throttle, false);
  assert.equal(player.input.nitro, false);
});


test('private rooms require a four-digit PIN at the server boundary', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const host = await connect(server.wsUrl);
  t.after(() => { try { host.close(); } catch (_) {} });
  send(host, { type: 'create_room', visibility: 'private', pin: '12', nickname: 'Host' });
  const error = await nextMessage(host, (message) => message.type === 'error');
  assert.equal(error.code, 'BAD_PIN');
  assert.equal(server.app.rooms.size, 0);
});

test('host can add server-controlled bots and solo race against them', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const host = await connect(server.wsUrl);
  t.after(() => { try { host.close(); } catch (_) {} });
  send(host, { type: 'create_room', nickname: 'Solo Driver', carId: 'supra' });
  const created = await nextMessage(host, (message) => message.type === 'room_joined');
  send(host, { type: 'set_bots', count: 3, difficulty: 'hard' });
  const lobby = await nextMessage(host, (message) => message.type === 'lobby_update' && message.room.players.length === 4);
  assert.equal(lobby.room.settings.botCount, 3);
  assert.equal(lobby.room.settings.botDifficulty, 'hard');
  assert.equal(lobby.room.players.filter((player) => player.isBot).length, 3);
  assert.equal(lobby.room.players.find((player) => player.id === created.session.playerId).carId, 'supra');
  send(host, { type: 'start_race' });
  await nextMessage(host, (message) => message.type === 'race_countdown');
  await nextMessage(host, (message) => message.type === 'race_started', 5000);
  await new Promise((resolve) => setTimeout(resolve, 700));
  const room = server.app.rooms.get(created.room.code);
  const bots = room.players.filter((player) => player.isBot);
  assert.equal(bots.length, 3);
  assert.ok(bots.every((bot) => bot.distance > 0 && bot.speed > 0));
  assert.ok(bots.every((bot) => bot.connected && bot.ready));
});

test('client-supplied speed, distance and finish fields are ignored', async (t) => {
  const server = await startServer();
  t.after(server.close);
  const host = await connect(server.wsUrl);
  const guest = await connect(server.wsUrl);
  t.after(() => { try { host.close(); guest.close(); } catch (_) {} });

  send(host, { type: 'create_room', nickname: 'Host' });
  const created = await nextMessage(host, (message) => message.type === 'room_joined');
  send(guest, { type: 'join_room', code: created.room.code, nickname: 'Guest' });
  await nextMessage(guest, (message) => message.type === 'room_joined');
  send(guest, { type: 'ready', ready: true });
  await nextMessage(host, (message) => message.type === 'lobby_update' && message.room.players.length === 2 && message.room.players[1].ready);
  send(host, { type: 'start_race' });
  await nextMessage(host, (message) => message.type === 'race_countdown');
  await nextMessage(host, (message) => message.type === 'race_started', 5000);

  send(host, {
    type: 'input', throttle: true, steer: 0, nitro: true,
    speed: 999999, distance: 999999999, finished: true, finishRank: 1
  });
  await new Promise((resolve) => setTimeout(resolve, 180));
  const room = server.app.rooms.get(created.room.code);
  const player = room.players.find((member) => member.nickname === 'Host');
  assert.ok(player.speed <= 91);
  assert.ok(player.distance < TRACK_LENGTH * room.settings.laps);
  assert.equal(player.finished, false);
});
