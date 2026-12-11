# 🎤 Karaoke Rooms

Create a room, share the 5-letter code, queue songs from YouTube, and sing together.

- **Rooms with codes** – anyone can join with the code or an invite link (`/?room=ABCDE`).
- **Host controls the music** – play, pause, seek, previous, skip, play-now, reorder. The host role can be handed to someone else, and passes on automatically if the host leaves.
- **Shared queue** – everyone can add songs (search by name or paste a YouTube link); they play automatically in order.
- **Voice chat** – peer-to-peer WebRTC. Mic is off by default; one tap toggles it (shortcut: `M`).
- **Auto lyrics** – found via LRCLIB and scrolled in time with the song; timing can be nudged ±0.5 s, and "Wrong lyrics?" lets you search for a better match.
- **Personal mixer** – your own music volume, your own volume for everyone's voices, and a slider/mute per person. Rename yourself any time.
- **Phone + desktop** – responsive layout, lightweight DOM updates, no frontend build step.

**Start here → [`HOW_TO_RUN_AND_DEPLOY.md`](HOW_TO_RUN_AND_DEPLOY.md)**

```bash
npm install
npm start        # http://localhost:3000
npm test         # protocol smoke test (no browser needed)
```
