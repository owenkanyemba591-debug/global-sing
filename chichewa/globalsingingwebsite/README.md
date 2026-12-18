# Global Sing

A small-group live singing starter. A room supports up to eight people, with live audio over WebRTC, a participant list, room chat, microphone mute, and a consent-gated group recording.

## Run locally

Requirements: Node.js 20 or newer.

```powershell
npm install
npm test
npm start
```

Open `http://localhost:3000` in a modern browser. To test a room, open the site in separate browser windows or devices, create a room, and share its invite link. Each singer must allow microphone access. Listeners can join without granting microphone access.

## Accounts

Global Sing includes email-and-password registration and login. Passwords are salted and hashed with Node's `scrypt` implementation, and authenticated sessions are stored in an HttpOnly cookie. Account data and sessions are saved in `data/globalsing.db`.

## Configuration and deployment

- `PORT` (optional): HTTP and WebSocket listen port. Defaults to `3000`.
- Set `DATA_DIR` to an existing writable directory for account and database storage. It defaults to `./data`.
- Serve the app behind HTTPS in production; browsers only permit microphone access on secure origins (localhost is allowed for development). Configure the reverse proxy to support WebSocket upgrades.
- The app uses a public STUN server for direct WebRTC connections. Some networks require a TURN relay; configure and operate a TURN service before relying on connections across restrictive networks. The current setup does not include TURN credentials or an SFU.

### Docker deployment

Copy `.env.example` to `.env`, set `SITE_ADDRESS` to a DNS name pointing to the server, and optionally configure TURN:

```powershell
docker compose up -d --build
docker compose ps
```

Caddy provides automatic HTTPS and reverse-proxies HTTP and WebSocket traffic. The account database is stored in the `globalsing-data` Docker volume.

- Health endpoint: `/api/health`
- ICE/WebRTC configuration endpoint: `/api/config`
- Set `TURN_URLS`, `TURN_USERNAME`, and `TURN_CREDENTIAL` for a TURN relay.
- Set `ICE_SERVERS` to a JSON array for complete custom ICE configuration.

### Free public preview on Render

The repository includes a Render Blueprint at `render.yaml`. In Render, create a new Blueprint from this GitHub repository to deploy the Node.js service and receive a public `onrender.com` URL.

Render's free web services sleep after 15 minutes without traffic and can take about a minute to wake up. Their filesystem is temporary, so accounts, SQLite data, and uploads are lost when the service restarts, redeploys, or sleeps. Use this free setup for testing only, not for persistent user data.

## Recording and room limits

The eight-person limit is enforced by the server, not just the interface. Audio uses a peer-to-peer mesh, which is suitable only for small rooms; larger rooms need an SFU media server.

Recording is disabled until every connected participant opts in. A new participant cannot enter while recording is active, and withdrawing consent or leaving stops the recording. The host's browser records the live audio mix locally; it is not uploaded or saved on the server. Participants should agree before sharing a downloaded recording.

The room song field is descriptive only: this starter does not provide backing tracks or lyrics. Use music you have permission to perform.
