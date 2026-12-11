import express from 'express';
import compression from 'compression';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import { setupRooms } from './rooms.js';
import { searchVideos } from './youtube.js';
import { findLyrics, searchLyrics, getLyricsById } from './lyrics.js';
import { ipLimiter } from './util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => { res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin'); next(); }); // YouTube embeds need the referrer
app.use(compression());

const server = http.createServer(app);
const io = new Server(server, {
  transports: ['websocket', 'polling'],
  pingInterval: 10000,
  pingTimeout: 12000,
  maxHttpBufferSize: 1e5,
  perMessageDeflate: false, // lower latency for small realtime messages
});
setupRooms(io);

// ---- ICE servers for voice chat. Add a TURN server for the best reliability (see docs). ----
function iceServers() {
  if (process.env.ICE_SERVERS) {
    try { return JSON.parse(process.env.ICE_SERVERS); } catch { console.warn('ICE_SERVERS is not valid JSON, ignoring'); }
  }
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:global.stun.twilio.com:3478'] }];
  if (process.env.TURN_URL) {
    list.push({
      urls: process.env.TURN_URL.split(',').map((s) => s.trim()),
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || '',
    });
  }
  return list;
}

const api = express.Router();
api.use(ipLimiter({ windowMs: 60_000, max: 90 }));
api.get('/config', (req, res) => res.json({ iceServers: iceServers() }));

api.get('/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 150);
  if (!q) return res.json({ results: [] });
  try {
    res.json({ results: await searchVideos(q, req.query.karaoke === '1') });
  } catch (e) {
    console.warn('[search]', e.message);
    res.status(502).json({ error: 'YouTube search failed. Try again in a moment, or paste a YouTube link.' });
  }
});

api.get('/lyrics', async (req, res) => {
  const title = String(req.query.title || '').slice(0, 200);
  if (!title) return res.json({ match: null, guess: '' });
  res.json(await findLyrics(title, String(req.query.channel || '').slice(0, 100), parseInt(req.query.duration, 10) || 0));
});
api.get('/lyrics/search', async (req, res) => res.json({ results: await searchLyrics(req.query.q || '') }));
api.get('/lyrics/:id', async (req, res) => {
  const r = await getLyricsById(req.params.id);
  r ? res.json(r) : res.status(404).json({ error: 'Not found' });
});

app.use('/api', api);
app.get('/healthz', (req, res) => res.type('text').send('ok'));
app.use(
  express.static(path.join(__dirname, '..', 'public'), {
    // Always revalidate (ETag => cheap 304s). A blanket 1h cache kept serving stale/broken JS+CSS after updates.
    setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
  })
);

server.listen(PORT, () => console.log(`🎤 Karaoke Rooms running on http://localhost:${PORT}`));
