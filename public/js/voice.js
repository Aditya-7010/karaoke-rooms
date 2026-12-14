// Peer-to-peer voice chat (WebRTC mesh, Opus). The server only relays signaling messages.
// Every connection has one permanent audio transceiver; toggling the mic swaps the sender's track.
import { socket } from './net.js';

const peers = new Map(); // pid -> peer
const prefs = new Map(); // pid -> {vol, muted}
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
let ctx = null, master = null, voiceVol = 1;
let micTrack = null, micStream = null, localAnalyser = null, localSrc = null;
let fxDest = null, fxOutTrack = null, fxNodes = [], fxPreset = 'clean', fxReverb = 0;
let onSpeaking = () => {}, onMicEnded = () => {};

export function init(cfg) {
  if (cfg.iceServers?.length) iceServers = cfg.iceServers;
  onSpeaking = cfg.onSpeaking || onSpeaking;
  onMicEnded = cfg.onMicEnded || onMicEnded;
  socket.on('rtc:signal', handleSignal);
  setInterval(meter, 150);
}

/** Must be called from a user gesture (button click) so audio is allowed on iOS/Chrome. */
export async function unlock() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC({ latencyHint: 'interactive' });
    master = ctx.createGain();
    master.gain.value = voiceVol;
    master.connect(ctx.destination);
  }
  if (ctx.state !== 'running') {
    await ctx.resume().catch(() => {});
  }
}

const pref = (pid) => {
  if (!prefs.has(pid)) prefs.set(pid, { vol: 1, muted: false });
  return prefs.get(pid);
};
const effGain = (pid) => (pref(pid).muted ? 0 : pref(pid).vol);

function applyPeerOutput(pid, peer) {
  const g = effGain(pid);
  if (peer.gain) peer.gain.gain.value = g;
  if (peer.el && !peer.el.muted) {
    peer.el.volume = Math.min(1, Math.max(0, g * voiceVol));
  }
}

function createPeer(pid, isOfferer = false) {
  closePeer(pid);
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  const peer = { pc, pending: [], initiator: isOfferer, sender: null, speaking: false };
  peers.set(pid, peer);
  if (isOfferer) {
    const tr = pc.addTransceiver('audio', { direction: 'sendrecv' });
    peer.sender = tr.sender;
    if (micTrack) tr.sender.replaceTrack(micTrack).catch(() => {});
  }
  pc.onicecandidate = (e) => e.candidate && socket.emit('rtc:signal', { to: pid, data: { candidate: e.candidate.toJSON() } });
  pc.ontrack = (e) => attachRemote(pid, e.streams[0] || new MediaStream([e.track]));
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') tune(peer);
    if (pc.connectionState === 'failed' && peer.initiator) offer(pid, true).catch(() => {});
  };
  return peer;
}

function tune(peer) {
  try {
    const p = peer.sender.getParameters();
    if (!p.encodings?.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = 64000;
    peer.sender.setParameters(p).catch(() => {});
  } catch {}
}

async function attachRemote(pid, stream) {
  const peer = peers.get(pid);
  if (!peer) return;
  await unlock();

  const el = new Audio();
  el.autoplay = true;
  el.playsInline = true;
  el.srcObject = stream;

  if (ctx && ctx.state === 'running') {
    // Chrome requires the stream to be attached to a media element for Web Audio to receive remote WebRTC audio.
    el.muted = true;
    el.play?.().catch(() => {});
    const src = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    gain.gain.value = effGain(pid);
    const an = ctx.createAnalyser();
    an.fftSize = 256;
    src.connect(gain);
    gain.connect(master);
    src.connect(an);
    an.buf = new Uint8Array(an.fftSize);
    Object.assign(peer, { el, src, gain, analyser: an });
  } else {
    // Fallback if AudioContext is still suspended: play directly through the Audio element.
    el.muted = false;
    el.volume = Math.min(1, Math.max(0, effGain(pid) * voiceVol));
    el.play?.().catch(() => {});
    Object.assign(peer, { el });
  }
}

function closePeer(pid) {
  const p = peers.get(pid);
  if (!p) return;
  peers.delete(pid);
  try { p.src?.disconnect(); p.gain?.disconnect(); } catch {}
  if (p.el) { p.el.srcObject = null; }
  try { p.pc.close(); } catch {}
  if (p.speaking) onSpeaking(pid, false);
}

async function offer(pid, iceRestart = false) {
  const peer = peers.get(pid) || createPeer(pid, true);
  peer.initiator = true;
  const o = await peer.pc.createOffer({ iceRestart });
  await peer.pc.setLocalDescription(o);
  socket.emit('rtc:signal', { to: pid, data: { type: 'offer', sdp: o.sdp } });
}

async function handleSignal({ from, data }) {
  try {
    if (data?.type === 'offer') {
      const peer = peers.get(from) || createPeer(from, false);
      await peer.pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
      const tr = peer.pc.getTransceivers().find((t) => t.receiver?.track?.kind === 'audio');
      if (tr) {
        tr.direction = 'sendrecv';
        peer.sender = tr.sender;
        const activeTrack = fxOutTrack || micTrack;
        if (activeTrack) tr.sender.replaceTrack(activeTrack).catch(() => {});
      }
      await flush(peer);
      const a = await peer.pc.createAnswer();
      await peer.pc.setLocalDescription(a);
      socket.emit('rtc:signal', { to: from, data: { type: 'answer', sdp: a.sdp } });
    } else if (data?.type === 'answer') {
      const peer = peers.get(from);
      if (!peer) return;
      await peer.pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
      await flush(peer);
    } else if (data?.candidate) {
      const peer = peers.get(from);
      if (!peer) return;
      if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.candidate).catch(() => {});
      else peer.pending.push(data.candidate);
    }
  } catch (e) {
    console.warn('signal error', e);
  }
}

async function flush(peer) {
  for (const c of peer.pending.splice(0)) await peer.pc.addIceCandidate(c).catch(() => {});
}

// ---- public API ----
export function reset() {
  for (const pid of [...peers.keys()]) closePeer(pid);
}
export function connectAll(pids) {
  for (const pid of pids) offer(pid).catch((e) => console.warn('offer failed', e));
}
export function peerJoined(pid) {
  createPeer(pid);
}
export const peerLeft = closePeer;

function makeImpulse(ac, seconds = 1.6, decay = 2.4) {
  const len = Math.floor(ac.sampleRate * seconds);
  const buf = ac.createBuffer(1, len, ac.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  return buf;
}

function buildFxChain() {
  for (const n of fxNodes) { try { n.disconnect(); n.stop?.(); } catch {} }
  fxNodes = [];
  if (!ctx || !localSrc || !fxDest) return;

  const dry = ctx.createGain();
  const wet = ctx.createGain();
  wet.gain.value = fxPreset === 'reverb' ? Math.max(0.45, fxReverb) : fxReverb;
  dry.gain.value = 1;
  fxNodes.push(dry, wet);

  let head = localSrc;
  const chain = (node) => { head.connect(node); head = node; fxNodes.push(node); return node; };

  if (fxPreset === 'autotune') {
    const comp = chain(ctx.createDynamicsCompressor());
    comp.threshold.value = -24; comp.ratio.value = 8;
    const eq = chain(ctx.createBiquadFilter());
    eq.type = 'highshelf'; eq.frequency.value = 2800; eq.gain.value = 6;
    const delay = ctx.createDelay();
    delay.delayTime.value = 0.012;
    const lfo = ctx.createOscillator();
    const lfoGain = ctx.createGain();
    lfo.frequency.value = 5.5;
    lfoGain.gain.value = 0.0025;
    lfo.connect(lfoGain); lfoGain.connect(delay.delayTime);
    lfo.start();
    const mix = ctx.createGain(); mix.gain.value = 0.45;
    head.connect(delay); delay.connect(mix); mix.connect(dry);
    fxNodes.push(delay, lfo, lfoGain, mix);
  } else if (fxPreset === 'robot') {
    const bp = chain(ctx.createBiquadFilter());
    bp.type = 'bandpass'; bp.frequency.value = 1100; bp.Q.value = 1.8;
    const osc = ctx.createOscillator();
    osc.type = 'sawtooth'; osc.frequency.value = 55;
    const mod = ctx.createGain();
    mod.gain.value = 0.8;
    osc.connect(mod.gain);
    osc.start();
    head.connect(mod);
    head = mod;
    fxNodes.push(osc, mod);
  } else if (fxPreset === 'high') {
    const eq = chain(ctx.createBiquadFilter());
    eq.type = 'highshelf'; eq.frequency.value = 1600; eq.gain.value = 12;
    const hp = chain(ctx.createBiquadFilter());
    hp.type = 'highpass'; hp.frequency.value = 320;
  } else if (fxPreset === 'deep') {
    const eq = chain(ctx.createBiquadFilter());
    eq.type = 'lowshelf'; eq.frequency.value = 240; eq.gain.value = 12;
    const lp = chain(ctx.createBiquadFilter());
    lp.type = 'lowpass'; lp.frequency.value = 1800;
  }

  head.connect(dry);
  dry.connect(fxDest);

  if (wet.gain.value > 0.01) {
    const conv = ctx.createConvolver();
    conv.buffer = makeImpulse(ctx);
    head.connect(conv); conv.connect(wet); wet.connect(fxDest);
    fxNodes.push(conv);
  }
}

export function setVoiceEffect(preset) {
  fxPreset = preset || 'clean';
  buildFxChain();
}
export function setReverbMix(v) {
  fxReverb = Math.max(0, Math.min(1, v));
  buildFxChain();
}

export async function setMic(on, { headphones = false } = {}) {
  if (on) {
    if (micTrack) return;
    if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('insecure'), { name: 'InsecureContext' });
    await unlock();
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: !headphones,
        noiseSuppression: !headphones,
        autoGainControl: !headphones,
      },
    });
    micTrack = micStream.getAudioTracks()[0];
    micTrack.onended = () => { setMic(false); onMicEnded(); };
    if (ctx) {
      localSrc = ctx.createMediaStreamSource(micStream);
      localAnalyser = ctx.createAnalyser();
      localAnalyser.fftSize = 256;
      localSrc.connect(localAnalyser);
      localAnalyser.buf = new Uint8Array(256);
      fxDest = ctx.createMediaStreamDestination();
      buildFxChain();
      fxOutTrack = fxDest.stream.getAudioTracks()[0] || micTrack;
    } else {
      fxOutTrack = micTrack;
    }
    for (const p of peers.values()) p.sender?.replaceTrack(fxOutTrack).catch(() => {});
  } else {
    for (const p of peers.values()) p.sender?.replaceTrack(null).catch(() => {});
    for (const n of fxNodes) { try { n.disconnect(); n.stop?.(); } catch {} }
    fxNodes = [];
    try { localSrc?.disconnect(); } catch {}
    micStream?.getTracks().forEach((t) => t.stop());
    micTrack = micStream = localSrc = localAnalyser = fxDest = fxOutTrack = null;
    onSpeaking('me', false);
  }
}
export const isMicOn = () => !!micTrack;

export function setVoiceVolume(v) {
  voiceVol = v;
  if (master) master.gain.value = v;
  for (const [pid, peer] of peers) applyPeerOutput(pid, peer);
}
export function setPeerVolume(pid, v) {
  pref(pid).vol = v;
  const p = peers.get(pid);
  if (p) applyPeerOutput(pid, p);
}
export function setPeerMuted(pid, m) {
  pref(pid).muted = m;
  const p = peers.get(pid);
  if (p) applyPeerOutput(pid, p);
}
export const getPeerPrefs = pref;

// ---- "who is singing" indicator ----
let localSpeaking = false;
const level = (an) => {
  an.getByteTimeDomainData(an.buf);
  let s = 0;
  for (let i = 0; i < an.buf.length; i += 2) { const v = (an.buf[i] - 128) / 128; s += v * v; }
  return Math.sqrt(s / (an.buf.length / 2));
};
function meter() {
  if (document.hidden) return;
  for (const [pid, p] of peers) {
    if (!p.analyser) continue;
    const sp = level(p.analyser) > 0.02;
    if (sp !== p.speaking) { p.speaking = sp; onSpeaking(pid, sp); }
  }
  if (localAnalyser) {
    const sp = level(localAnalyser) > 0.03;
    if (sp !== localSpeaking) { localSpeaking = sp; onSpeaking('me', sp); }
  }
}
