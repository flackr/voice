# Voice

**Try it live at [https://voice.serializer.ca/](https://voice.serializer.ca/)**

A slick, peer-to-peer voice chat Progressive Web App (PWA) powered by [Lobby](https://lobby.serializer.ca).

## Features

- **P2P-only voice, video, screen share & text chat rooms** (`persistenceMode: 'p2p_only'`) powered by Lobby's `room.voice`, `room.video`, and `room.state`: WebRTC voice mesh, camera video tiles (with mobile camera flip), screen sharing (with optional tab/system audio, spotlight view, fullscreen, and Picture-in-Picture), and an unobtrusive slide-over text chat drawer with unread badge and auto-linked URLs.
- **Friends & Invites:** Add and remove Lobby friends directly from the app, create Friends-only / Invite-Only / Public rooms, and invite via room code, shareable `?room=CODE` link, or native Web Share.
- **Mobile & Desktop PWA:** Installable offline-ready app shell (`manifest.json`, PNG/SVG icons, `sw.js`) designed to scale cleanly down to compact phone screens with a thumb-friendly bottom voice dock.
- **Speaker Stage & Per-Peer Audio:** Visual speaking indicators on every speaker tile; tap any participant to adjust their volume (`0%–200%`), mute them locally, reconnect audio, or add them as a friend. Per-peer audio preferences persist in `localStorage`.
- **Settings & Mic Self-Test:** Choose between Voice Activity (VAD), Push-to-Talk (customizable desktop hotkey + on-screen mobile Hold-to-Talk button), and Open Mic. Includes a real-time microphone self-test meter with peak hold, threshold overlay, hold-time tuning, and optional gated loopback ("Hear Myself").

## Development

Requires Node.js >= 22.

```bash
npm install
npm run build   # Builds dist/ (app.min.js + HTML/CSS/PWA assets)
npm run serve   # Serves dist/ locally at http://localhost:4173
npm run dev     # Watch mode for Rollup builds
npm test        # Runs Jest unit tests
npm run lint    # Runs ESLint
```
