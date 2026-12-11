// YouTube search WITHOUT an API key (scrapes the public search page via `yt-search`).
// If you set YOUTUBE_API_KEY, the official Data API is used as an automatic fallback
// (free quota: ~100 searches/day) and it also filters out videos that can't be embedded.
import yts from 'yt-search';
import { TTLCache, clean } from './util.js';

const cache = new TTLCache(10 * 60 * 1000, 300);
const ID = /^[\w-]{11}$/;

export function extractVideoId(input) {
  const s = String(input).trim();
  if (ID.test(s)) return s;
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/^www\.|^m\./, '');
    if (host === 'youtu.be') {
      const id = u.pathname.slice(1, 12);
      return ID.test(id) ? id : null;
    }
    if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
      const v = u.searchParams.get('v');
      if (v && ID.test(v.slice(0, 11))) return v.slice(0, 11);
      const m = u.pathname.match(/\/(?:embed|shorts|live|v)\/([\w-]{11})/);
      if (m) return m[1];
    }
  } catch {}
  return null;
}

const mapVideo = (v, id = v.videoId) => ({
  videoId: id,
  title: clean(v.title, 200),
  channel: clean(v.author?.name ?? v.channel ?? '', 100),
  seconds: Math.max(0, Math.floor(Number(v.seconds ?? v.duration?.seconds ?? 0)) || 0),
});

async function scrapeSearch(query) {
  const r = await yts({ query, hl: 'en', gl: 'US' });
  return (r.videos || []).map((v) => mapVideo(v));
}

function isoToSeconds(iso = '') {
  const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
}

async function apiSearch(query) {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) throw new Error('no api key');
  const q = new URLSearchParams({ part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '15', q: query, key });
  const s = await (await fetch(`https://www.googleapis.com/youtube/v3/search?${q}`)).json();
  const items = s.items || [];
  if (!items.length) return [];
  const ids = items.map((i) => i.id.videoId).join(',');
  const d = await (await fetch(`https://www.googleapis.com/youtube/v3/videos?part=contentDetails&id=${ids}&key=${key}`)).json();
  const dur = new Map((d.items || []).map((i) => [i.id, isoToSeconds(i.contentDetails?.duration)]));
  return items.map((i) => ({
    videoId: i.id.videoId,
    title: clean(i.snippet.title, 200),
    channel: clean(i.snippet.channelTitle, 100),
    seconds: dur.get(i.id.videoId) || 0,
  }));
}

async function resolveId(id) {
  try {
    const v = await yts({ videoId: id });
    if (v?.title) return mapVideo(v, id);
  } catch {}
  try {
    const r = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${id}&format=json`);
    if (r.ok) {
      const j = await r.json();
      return { videoId: id, title: clean(j.title, 200), channel: clean(j.author_name, 100), seconds: 0 };
    }
  } catch {}
  return null;
}

export async function searchVideos(q, karaoke = false) {
  const key = `${karaoke ? 1 : 0}|${q.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit) return hit;

  let results = [];
  const id = extractVideoId(q);
  if (id) {
    const v = await resolveId(id);
    results = v ? [v] : [];
  } else {
    const query = karaoke && !/karaoke|instrumental/i.test(q) ? `${q} karaoke` : q;
    let err;
    try {
      results = await scrapeSearch(query);
    } catch (e) {
      err = e;
      console.warn('[search] scrape failed:', e.message);
    }
    if (!results.length && process.env.YOUTUBE_API_KEY) {
      try {
        results = await apiSearch(query);
        err = null;
      } catch (e) {
        console.warn('[search] api failed:', e.message);
      }
    }
    if (!results.length && err) throw err;
    results = results.filter((v) => ID.test(v.videoId) && v.seconds > 0 && v.seconds <= 1800).slice(0, 15);
  }
  if (results.length) cache.set(key, results);
  return results;
}
