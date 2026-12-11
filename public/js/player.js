// YouTube IFrame player kept in sync with the room's shared clock.
// Room playback = {status, position, at}. target(now) = position + (serverNow - at) while playing.
import { serverNow } from './net.js';
import { store } from './util.js';

const ST = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 };
const DRIFT = 0.45;
const SEEK_COOLDOWN = 3000;

let player = null, ready = false, hooks = {};
let room = null, lastPbRev = -1, loadedItem = null, loadedVideo = null;
let startTimer = null, lastSeek = 0, stalledSince = 0, volume = store.get('musicVol', 80);

let inited = false;
export function init(elId, h) {
  hooks = h;
  if (inited) return;
  inited = true;

  const createPlayer = () => {
    player = new YT.Player(elId, {
      width: '100%',
      height: '100%',
      playerVars: {
        playsinline: 1,
        controls: 0,
        disablekb: 1,
        rel: 0,
        fs: 0,
        iv_load_policy: 3,
        modestbranding: 1,
        ...(location.protocol === 'https:' ? { origin: location.origin } : {}),
      },
      events: {
        onReady: () => {
          ready = true;
          player.setVolume(volume);
          if (room) apply();
        },
        onStateChange: onState,
        onError: (e) => hooks.onError?.(room?.current?.id, e.data),
      },
    });
  };

  if (window.YT?.Player) {
    createPlayer();
  } else {
    window.onYouTubeIframeApiReady = createPlayer;
    const poll = setInterval(() => {
      if (window.YT?.Player) { clearInterval(poll); if (!player) createPlayer(); }
    }, 200);
    setTimeout(() => clearInterval(poll), 15000);
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.async = true;
    s.onerror = () => hooks.onLoadError?.();
    document.head.append(s);
  }

  setTimeout(() => { if (!ready) hooks.onLoadError?.(); }, 15000);
  setInterval(tick, 1000);
}

const target = () => {
  const pb = room.playback;
  return pb.status === 'playing' ? pb.position + (serverNow() - pb.at) / 1000 : pb.position;
};
const state = () => (ready ? player.getPlayerState() : ST.UNSTARTED);

function seek(sec) {
  lastSeek = performance.now();
  player.seekTo(Math.max(0, sec), true);
}

function playFrom(t) {
  const st = state();
  if (st === ST.UNSTARTED || st === ST.ENDED) {
    lastSeek = performance.now();
    player.loadVideoById({ videoId: loadedVideo, startSeconds: Math.max(0, t) });
  } else {
    if (Math.abs(player.getCurrentTime() - t) > 0.35) seek(t);
    if (st !== ST.PLAYING && st !== ST.BUFFERING) player.playVideo();
  }
}

function holdAt(sec) {
  const st = state();
  if (st === ST.CUED || st === ST.UNSTARTED || st === ST.ENDED) {
    if (Math.abs(player.getCurrentTime() - sec) > 0.5) player.cueVideoById({ videoId: loadedVideo, startSeconds: sec });
  } else {
    player.pauseVideo();
    if (Math.abs(player.getCurrentTime() - sec) > 0.35) seek(sec);
  }
}

export function applyState(s) {
  room = s;
  if (s.pbRev === lastPbRev) return;
  lastPbRev = s.pbRev;
  apply();
}

export function resync() {
  if (ready && room) apply();
}

function apply() {
  if (!ready || !room) return;
  clearTimeout(startTimer);
  const cur = room.current;
  if (!cur) {
    if (loadedItem) { player.stopVideo(); loadedItem = loadedVideo = null; }
    hooks.onNeedGesture?.(false);
    return;
  }
  const pb = room.playback, playing = pb.status === 'playing', t = target();
  stalledSince = 0;
  if (loadedItem !== cur.id) {
    loadedItem = cur.id;
    loadedVideo = cur.videoId;
    lastSeek = performance.now();
    if (playing && t >= 0) player.loadVideoById({ videoId: cur.videoId, startSeconds: t });
    else player.cueVideoById({ videoId: cur.videoId, startSeconds: playing ? 0 : pb.position });
  } else if (!playing) holdAt(pb.position);
  else if (t < 0) holdAt(0);
  else playFrom(t);
  if (playing && t < 0) startTimer = setTimeout(apply, -t * 1000 + 25);
}

function onState(e) {
  if (e.data === ST.ENDED && room?.current) hooks.onEnded?.(room.current.id);
  if (e.data === ST.PLAYING) {
    hooks.onNeedGesture?.(false);
    stalledSince = 0;
  }
}

function tick() {
  if (!ready || !room?.current || loadedItem !== room.current.id) return;
  const pb = room.playback, st = state();
  if (pb.status === 'paused') {
    if (st === ST.PLAYING) player.pauseVideo();
    return;
  }
  if (pb.status !== 'playing') return;
  const t = target();
  if (t < 0) return;
  if (st === ST.PLAYING) {
    if (stalledSince) hooks.onNeedGesture?.(false);
    stalledSince = 0;
    const cur = player.getCurrentTime();
    if (Math.abs(cur - t) > DRIFT && performance.now() - lastSeek > SEEK_COOLDOWN) seek(t);
  } else if (st === ST.BUFFERING) {
    /* wait; drift gets corrected once it plays */
  } else if (st === ST.ENDED) {
    const d = player.getDuration();
    if (d && t < d - 2) playFrom(t);
  } else {
    if (!stalledSince) stalledSince = performance.now();
    player.playVideo();
    if (performance.now() - stalledSince > 1800) hooks.onNeedGesture?.(true);
  }
}

export const getTime = () => (ready && loadedItem ? player.getCurrentTime() || 0 : 0);
export const getDuration = () => (ready && loadedItem ? player.getDuration() || 0 : 0);
export function setVolume(v) {
  volume = v;
  store.set('musicVol', v);
  if (ready) player.setVolume(v);
}
export const getVolume = () => volume;
export function userStart() {
  if (!ready) return;
  player.unMute();
  player.setVolume(volume);
  player.playVideo();
  setTimeout(resync, 150);
}
export function stop() {
  clearTimeout(startTimer);
  if (ready) player.stopVideo();
  loadedItem = loadedVideo = null;
  room = null;
  lastPbRev = -1;
}
