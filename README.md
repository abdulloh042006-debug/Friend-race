# Friend Race

A lightweight browser racing game for friends. The web client is published with GitHub Pages; the real-time room server runs as a small Node.js WebSocket service on Render.

## Features

- Choose a car in the local garage; the selected car is saved to the player profile and shown in the race.
- Race solo against 1–7 server-controlled AI opponents, or add bots to a friends room.
- Choose Easy, Normal, or Hard bot difficulty; bot speed and movement are simulated on the server.
- Create public or private rooms with a short room code.
- Join by code, browse public rooms, or quick-join an open room.
- Host controls for track and lap count; players can ready up.
- Server-authoritative race simulation. Clients send only steering/throttle inputs, never positions or scores.
- Reconnect with a player session token and a grace period; host migration after a host disconnects.
- WebSocket heartbeat, latency display, exponential reconnect with jitter, and a health-check warm-up.
- Small static client with no external fonts, images, map tiles, trackers, or CDN dependencies.

## Local development

Requirements: Node.js 20+.

\`\`\`bash
npm install
npm test
npm start
\`\`\`

Open http://localhost:3000. The frontend automatically uses the local server.

## Deployment

### Render realtime server

Create a Render Web Service from this repository:

- Runtime: Node
- Branch: main
- Build command: npm install
- Start command: npm start
- Health check path: /api/health
- Region: Frankfurt
- Plan: Free for initial testing

The server serves the same \`public/\` directory, so the Render URL also opens the game. Free instances may sleep when idle; the client wakes the service with a health request and then retries the WebSocket connection.

### GitHub Pages website

The workflow at \`.github/workflows/pages.yml\` publishes \`public/\` whenever \`main\` is updated. In GitHub, open **Settings → Pages** and select **GitHub Actions** as the source once if Pages has not been enabled.

The browser client reads its realtime server from \`public/config.js\`. Set \`backendUrl\` to the Render service URL after the Render service has been created. Use the HTTPS origin without a trailing slash.

## Network design

- HTTP health + room directory requests are read-only and cache-busted.
- WebSocket uses WSS on hosted HTTPS pages.
- Server sends heartbeat pings; client tracks application-level RTT.
- Client reconnects with bounded exponential backoff and random jitter.
- Room sessions use a random resume token; the server stores only its hash.
- Room state is held in memory. A Render restart or deployment clears active rooms, so players should finish or leave rooms before deploying.

## Project layout

- \`public/\`: static browser game and UI.
- \`server/index.js\`: HTTP health/static routes, WebSocket rooms, server-side race simulation.
- \`tests/\`: automated server and HTTP smoke tests.
- \`.github/workflows/\`: tests and GitHub Pages deployment.
