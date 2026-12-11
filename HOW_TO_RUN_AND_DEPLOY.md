# How to run and deploy Karaoke Rooms

Everything here uses free tools. No build step, no database, no API keys required.

## 1. How it works (30-second version)

| Part | What does it | Cost |
|---|---|---|
| Rooms, queue, host controls, shared clock | One small Node.js server (Express + Socket.IO) | free to host (see §3) |
| Music | The official **YouTube player** runs inside each person's browser. The server tells everyone "song X is at 1:12 right now" and every player seeks itself back into line if it drifts more than ~0.45 s. | free |
| Song search | Server-side YouTube search (no API key). Pasting a YouTube link also works. | free |
| Lyrics | [LRCLIB](https://lrclib.net), a free community lyrics database with time-synced lyrics | free |
| Voice | WebRTC, directly between people (the server only helps them find each other) | free |

Music is never streamed through your server, so even the smallest free host is fine.

---

## 2. Run it locally

**Requirements:** [Node.js](https://nodejs.org) 18 or newer.

```bash
cd karaoke-rooms
npm install
npm start
```

Open **http://localhost:3000**.

### Test it with yourself
1. Open the site in one browser window → **Start a new room** → note the code.
2. Open a **second window (or a private/incognito window)** → type the code → **Join**.
3. In either window: **Add** tab → search a song → **Add**. It starts for both windows at the same moment.
4. Only the host window can play/pause/seek/skip. Use the **People** tab → crown button to hand over the host role.
5. Turn the mic on in one window. Use **headphones**, or you'll get feedback loops between two windows on one computer.

Run the automated protocol checks any time with `npm test`.

### Test it on your phone
Browsers only allow microphone access on **https://** pages (or `localhost`). A plain `http://192.168.x.x:3000` address will work for listening and the queue, but the mic button will be refused. Two easy ways around that:

- **Quick HTTPS tunnel (free, no account):** install [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/), then run in a second terminal
  ```bash
  cloudflared tunnel --url http://localhost:3000
  ```
  It prints a `https://something.trycloudflare.com` address. Open that on your phone and your computer.
- **Or just deploy it** (next section), which gives you https automatically.

---

## 3. Deploy it for free (Render, about 5 minutes)

Render's free web service supports WebSockets, which this app needs.

1. Put the project on GitHub: create a new repository and push the contents of this folder to it (`node_modules` is already git-ignored).
2. Go to [render.com](https://render.com) and sign in with GitHub.
3. Click **New → Blueprint**, pick your repository. Render reads `render.yaml` and sets everything up on the **Free** plan.
   *(Prefer clicking through? **New → Web Service** → pick the repo → Runtime `Node` → Build command `npm install` → Start command `npm start` → Instance type `Free`.)*
4. Wait for the first deploy to finish, then open the `https://your-name.onrender.com` address. That's your karaoke site. Share it with friends.

**Free-tier behaviour to know about** (as of Dec 2026, check Render's docs for changes):
- A free service goes to sleep after **15 minutes with no HTTP request or WebSocket message**, and takes about a minute to wake on the next visit. While people are in a room, the app is constantly sending messages, so it stays awake during a party. The first person to open it after a quiet spell just waits a minute.
- Free instances get 750 hours per month, which covers one always-on service.
- Rooms live in memory. If the server restarts or sleeps with nobody in it, rooms disappear (they're meant to be disposable).

### Other free options
The project also includes a `Dockerfile`, so it runs on any host that can run a container or Node app with WebSocket support. Free plans change often, so check current terms before choosing:
- **Oracle Cloud "Always Free" VM** – truly always-on, more setup (install Docker or Node, open port 3000, put Caddy or Cloudflare Tunnel in front for https).
- **Koyeb, Railway, Fly.io, Hugging Face Spaces (Docker)** – set the start command to `npm start` and make sure the port matches the `PORT` environment variable the host provides (the server reads it automatically).

---

## 4. Making voice chat reliable (optional, recommended for public use)

Voice goes directly between browsers. The built-in free STUN servers are enough for most home Wi-Fi connections. On some mobile carriers and strict office/school networks a direct path is impossible and a **TURN relay** is needed. If someone "can't hear anyone" even though the mic icons look right, that's usually why.

Free TURN options exist (for example the free tiers at **metered.ca** or **Cloudflare Calls TURN** — check their current free allowance). Once you have credentials, set these environment variables on your host (Render: *Environment* tab):

```
TURN_URL=turn:your-turn-host:443?transport=tcp
TURN_USERNAME=your-username
TURN_CREDENTIAL=your-password
```

Or provide a complete list as JSON in `ICE_SERVERS`. See `.env.example`.

---

## 5. Optional: a backup for song search

Search works by reading YouTube's public search page, with no key. If YouTube ever blocks your host's IP address (it can happen with cloud servers) searches will fail with "YouTube search failed", but **pasting a YouTube link still works**. For a backup, create a free YouTube Data API key and set `YOUTUBE_API_KEY`. The server then falls back to the official API automatically (about 100 searches/day on the free quota, and it only returns videos that are allowed to be embedded).

If search breaks after a long time, update the scraper: `npm update yt-search`.

---

## 6. Settings

| Environment variable | Purpose | Default |
|---|---|---|
| `PORT` | Port to listen on (hosts usually set this for you) | `3000` |
| `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL` | TURN relay for voice | none |
| `ICE_SERVERS` | Full ICE server list as JSON (overrides the above) | Google/Twilio STUN |
| `YOUTUBE_API_KEY` | Backup search through the official API | none |

---

## 7. Things worth knowing (honest limits)

- **Phones and background play.** YouTube only allows its player to run while the page is visible, and phone browsers pause it when the screen locks or you switch apps. The app asks the phone to keep the **screen awake** (Mix tab → on by default) so music keeps going while the room is open. Desktop browsers keep playing in a background tab. If a phone does pause, the app re-syncs the moment you come back.
- **Autoplay rules.** Browsers sometimes block sound until you touch the page. If that happens you'll see a **"Tap to start the music"** button on the video.
- **Volume on iPhone/iPad.** Apple doesn't let web pages change YouTube's volume, so the *Music volume* slider has no effect there. Use the device volume buttons. Voice volume works everywhere. iOS may also lower the music while the mic is on; headphones help.
- **Keeping voices in time with the music.** Everyone's music follows one shared clock and is corrected back into line whenever it drifts. Voices travel over the internet, so a singer is always a fraction of a second behind in other people's ears (that's physics, not a bug). **Headphones are strongly recommended** so the mic doesn't pick up the music and echo back. The Mix tab's *"I'm wearing headphones"* option turns off the browser's echo/noise processing, which gives a fuller singing voice.
- **Room size.** Voice is peer-to-peer, so it's comfortable up to about 6 to 8 people. The hard cap is 12 per room.
- **Some videos can't be played in other sites.** Uploaders can disable embedding. If that happens the song is skipped automatically and everyone sees a message. Searching with "Prefer karaoke versions" on (default) mostly avoids this.
- **Lyrics.** Matched automatically from the video title. Karaoke uploads often have a different intro length than the studio track, so use the **−/+** buttons above the lyrics to nudge timing. If the match is wrong, tap **Wrong lyrics?** and search by name. Timing is remembered per song for the rest of the session. If a song isn't in LRCLIB, you'll see a "no lyrics found" message.
- **Privacy.** Names are not saved on the server. Rooms are in memory only. The only thing stored in your browser is your name, volume settings and an anonymous id that lets you rejoin after a connection drop.

---

## 8. Project layout

```
server/
  index.js     Express + Socket.IO bootstrap, /api/search, /api/lyrics, /api/config
  rooms.js     Rooms, host, queue, shared playback clock, voice signaling relay
  youtube.js   Search without an API key (+ optional API fallback)
  lyrics.js    Title cleaning + LRCLIB lookup
public/
  index.html   Single-page UI (landing + room)
  css/style.css
  js/app.js    UI, state, tabs, queue/people/search rendering
  js/player.js YouTube player + drift correction
  js/voice.js  WebRTC voice chat, mic toggle, per-person volume
  js/lyrics.js LRC parsing and synced scrolling
  js/net.js    Socket + server clock estimation
scripts/smoke-test.js   `npm test`
Dockerfile, render.yaml, .env.example
```
