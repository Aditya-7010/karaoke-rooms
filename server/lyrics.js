// Automatic lyrics lookup using LRCLIB (https://lrclib.net) - free, no API key, has time-synced (LRC) lyrics.
import { TTLCache } from './util.js';

const BASE = 'https://lrclib.net/api';
const HEADERS = { 'User-Agent': 'KaraokeRooms/1.0 (self-hosted)', 'Lrclib-Client': 'KaraokeRooms/1.0' };
const cache = new TTLCache(24 * 3600 * 1000, 600);

async function lr(path, params = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 7000);
  try {
    const r = await fetch(`${BASE}${path}?${new URLSearchParams(params)}`, { headers: HEADERS, signal: ctl.signal });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const STYLE_RE = /(?:in the style of|originally performed by|as made famous by|made famous by|originally by|as performed by)\s+/i;

/** Turn a messy YouTube title into {artist, track}. */
export function parseTitle(rawTitle = '', channel = '') {
  let t = String(rawTitle).normalize('NFKC');
  let artist = '';
  const style = t.match(new RegExp(STYLE_RE.source + '([^()\\[\\]|]+)', 'i'));
  if (style) artist = style[1].trim();
  t = t.replace(/[(\[【（].*?[)\]】）]/g, ' ');
  t = t.replace(new RegExp(STYLE_RE.source + '.*$', 'i'), ' ');
  t = t.replace(/[|｜].*$/, ' ');
  t = t.replace(/\b(ft|feat|featuring)\.?\s.*$/i, ' ');
  t = t.replace(
    /\b(official|music video|video|audio|lyric video|lyrics?|karaoke|instrumental|backing track|with lyrics|sing[- ]?along|no vocals|hd|hq|4k|remaster(?:ed)?(?: \d{4})?|version)\b/gi,
    ' '
  );
  t = t.replace(/\s+/g, ' ').trim().replace(/^[-–—:\s]+|[-–—:\s]+$/g, '');
  let track = t;
  const parts = t.split(/\s+[-–—]\s+/);
  if (parts.length >= 2) {
    if (!artist) artist = parts[0];
    track = parts.slice(1).join(' ');
  }
  if (!artist) {
    artist = String(channel)
      .replace(/\s*-\s*Topic$/i, '')
      .replace(/VEVO$/i, '')
      .replace(/\b(karaoke|official|music|channel|tv)\b/gi, '')
      .trim();
  }
  return { artist: artist.trim(), track: track.trim() };
}

const norm = (s = '') => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function score(r, { artist, track }, seconds) {
  let s = 0;
  const rt = norm(r.trackName), ra = norm(r.artistName);
  const t = norm(track), a = norm(artist);
  if (t && rt === t) s += 6;
  else if (t && (rt.includes(t) || t.includes(rt))) s += 3;
  if (a && (ra.includes(a) || a.includes(ra))) s += 4;
  if (seconds && r.duration) {
    const d = Math.abs(r.duration - seconds);
    s += d <= 3 ? 4 : d <= 10 ? 2 : d <= 25 ? 0 : -2;
  }
  if (r.syncedLyrics) s += 5;
  return s;
}

const slim = (r) => ({
  id: r.id,
  trackName: r.trackName,
  artistName: r.artistName,
  duration: r.duration,
  synced: r.syncedLyrics || null,
  plain: r.plainLyrics || null,
});

export async function findLyrics(title, channel, seconds) {
  const guess = parseTitle(title, channel);
  const key = `${guess.artist}|${guess.track}|${Math.round((seconds || 0) / 5)}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const attempts = [];
  if (guess.track) {
    if (guess.artist) attempts.push({ track_name: guess.track, artist_name: guess.artist });
    attempts.push({ q: `${guess.artist} ${guess.track}`.trim() });
    attempts.push({ q: guess.track });
  } else {
    attempts.push({ q: String(title).slice(0, 100) });
  }

  let best = null;
  for (const params of attempts) {
    const list = await lr('/search', params);
    if (!Array.isArray(list) || !list.length) continue;
    const usable = list.filter((r) => !r.instrumental && (r.syncedLyrics || r.plainLyrics));
    usable.sort((x, y) => score(y, guess, seconds) - score(x, guess, seconds));
    const top = usable[0];
    if (top && score(top, guess, seconds) >= 3 && (!best || (top.syncedLyrics && !best.syncedLyrics))) best = top;
    if (best?.syncedLyrics) break;
  }
  const out = { guess: `${guess.artist} ${guess.track}`.trim(), match: best ? slim(best) : null };
  if (best) cache.set(key, out);
  return out;
}

export async function searchLyrics(q) {
  const list = await lr('/search', { q: String(q).slice(0, 120) });
  if (!Array.isArray(list)) return [];
  return list
    .filter((r) => !r.instrumental && (r.syncedLyrics || r.plainLyrics))
    .slice(0, 12)
    .map((r) => ({ id: r.id, trackName: r.trackName, artistName: r.artistName, duration: r.duration, synced: !!r.syncedLyrics }));
}

export async function getLyricsById(id) {
  const r = await lr(`/get/${encodeURIComponent(String(id).replace(/\D/g, ''))}`);
  return r ? slim(r) : null;
}
