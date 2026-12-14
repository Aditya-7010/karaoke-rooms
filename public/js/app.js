import { $, $$, h, fmtTime, store, toast, thumb, avatarColor, initials, isIOS, randomName, cleanName } from './util.js';
import { icons } from './icons.js';
import { socket, emit, serverNow, startClockSync, syncClock } from './net.js';
import * as player from './player.js';
import * as voice from './voice.js';
import { LyricsView, fetchLyrics, searchLyrics, lyricsById } from './lyrics.js';

/* ------------------------------------------------------------------ state */
const cid = store.get('cid') || (() => {
  const v = crypto.randomUUID?.() || Math.random().toString(36).slice(2) + Date.now().toString(36) + Math.random().toString(36).slice(2);
  store.set('cid', v);
  return v;
})();
let S = null;            // latest room snapshot from the server
let myId = null, roomCode = null, joined = false, isHost = false;
let myName = store.get('name', '');
let tab = 'queue', dragging = false, tickN = 0, micBusy = false;
let lyricsFor = null, lyricsGuess = '', wake = null;
const offsets = new Map();       // per-song lyric timing offsets
const addedIds = new Set();      // videos this user already added (for button state)
const sigs = {};                 // render signatures to skip redundant DOM work
const rows = new Map();          // people rows by member id
const speaking = new Set();

/* ------------------------------------------------------------------ setup */
$$('[data-icon]').forEach((el) => (el.innerHTML = icons[el.dataset.icon]));
$('#btnPrev').innerHTML = icons.prev;
$('#btnNext').innerHTML = icons.next;
$('#nameInput').value = myName;
const urlRoom = (new URLSearchParams(location.search).get('room') || '').toUpperCase().slice(0, 8);
if (urlRoom) { $('#codeInput').value = urlRoom; $('#btnCreate').classList.remove('primary'); }
$('#musicVol').value = player.getVolume();
$('#musicVolOut').textContent = player.getVolume();
$('#voiceVol').value = store.get('voiceVol', 100);
$('#voiceVolOut').textContent = store.get('voiceVol', 100);
$('#hpToggle').checked = store.get('hp', false);
$('#wakeToggle').checked = store.get('wake', true);
$('#iosNote').hidden = !isIOS();
updateMicBtn();

fetch('/api/config').then((r) => r.json()).catch(() => ({})).then((cfg) =>
  voice.init({
    iceServers: cfg.iceServers,
    onSpeaking: (pid, sp) => {
      const id = pid === 'me' ? myId : pid;
      sp ? speaking.add(id) : speaking.delete(id);
      rows.get(id)?.el.classList.toggle('speaking', sp);
    },
    onMicEnded: () => { emit('mic:set', { on: false }); updateMicBtn(); toast('Your microphone was disconnected.'); },
  })
);
voice.setVoiceVolume(store.get('voiceVol', 100) / 100);

const lyricsView = new LyricsView($('#lyrics'), { onOffset: (o) => S?.current && offsets.set(S.current.videoId, o) });

/* ------------------------------------------------------------------ views */
function show(view) {
  $('#landing').hidden = view !== 'landing';
  $('#room').hidden = view !== 'room';
}

/* ------------------------------------------------------------------ join / leave */
let busy = false;
async function enterRoom(mode) {
  if (busy) return;
  const name = cleanName($('#nameInput').value) || randomName();
  const code = $('#codeInput').value.trim().toUpperCase();
  if (mode === 'join' && code.length < 4) { toast('Enter the room code your friend shared.'); $('#codeInput').focus(); return; }
  myName = name;
  store.set('name', name);
  busy = true;
  voice.unlock(); // inside the click => audio allowed
  const res = await emit(mode === 'create' ? 'room:create' : 'room:join', { name, code, cid });
  busy = false;
  if (!res.ok) { toast(res.error || 'Could not join the room.'); return; }
  myId = res.you; roomCode = res.code; joined = true;
  $('#roomCode').textContent = roomCode;
  history.replaceState(null, '', '?room=' + roomCode);
  show('room');
  player.init('yt', {
    onEnded: (id) => emit('song:ended', { itemId: id }),
    onError: (id, code) => {
      if (!id) return;
      if ([2, 100, 101, 150].includes(code)) emit('song:error', { itemId: id, code });
      else toast(`YouTube reported a playback problem (code ${code}). Try skipping to the next song.`, 6000);
    },
    onNeedGesture: (v) => ($('#gestureBtn').hidden = !v),
    onLoadError: () => toast('The YouTube player failed to load. Turn off ad-blockers for this site or check your connection, then refresh.', 9000),
  });
  voice.reset();
  voice.connectAll(res.peers);
  placeLyrics();
  setTab(matchMedia('(min-width: 900px)').matches ? 'queue' : 'lyrics');
  lockScreen();
  if (S) renderAll();
}
$('#btnCreate').onclick = () => enterRoom('create');
$('#joinForm').onsubmit = (e) => { e.preventDefault(); enterRoom('join'); };
$('#codeInput').addEventListener('input', (e) => (e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '')));

function leaveLocal() {
  joined = false;
  voice.setMic(false).catch(() => {});
  voice.reset();
  player.stop();
  wake?.release?.().catch(() => {});
  S = null; myId = null; roomCode = null; lastItemId = null; lyricsFor = null;
  rows.clear();
  Object.keys(sigs).forEach((k) => delete sigs[k]);
  $('#peopleList').replaceChildren();
  $('#queueList').replaceChildren();
  $('#chatList').replaceChildren();
  lastChatBy = null;
  lastChatName = null;
  unreadChat = 0;
  $('#cCount').hidden = true;
  show('landing');
  history.replaceState(null, '', '/');
  updateMicBtn();
}
$('#btnLeave').onclick = async () => { await emit('room:leave'); leaveLocal(); };

/* ------------------------------------------------------------------ socket events */
socket.on('connect', async () => {
  startClockSync();
  if (!joined || !roomCode) return;
  const res = await emit('room:join', { name: myName, code: roomCode, cid });
  if (!res.ok) { toast('That room has closed.'); leaveLocal(); return; }
  myId = res.you;
  voice.reset();
  voice.connectAll(res.peers);
  if (voice.isMicOn()) emit('mic:set', { on: true });
  toast('Reconnected');
});
socket.on('disconnect', () => joined && toast('Connection lost. Reconnecting…'));
socket.on('state', (s) => { S = s; if (joined && myId) renderAll(); });
socket.on('toast', ({ msg }) => toast(msg));
socket.on('peer:joined', ({ id }) => voice.peerJoined(id));
socket.on('peer:left', ({ id }) => voice.peerLeft(id));
socket.on('replaced', () => { toast('You opened this room in another tab, so this one disconnected.'); leaveLocal(); });
socket.on('chat:msg', appendChat);

/* ------------------------------------------------------------------ rendering */
let lastItemId = null;
function renderAll() {
  if (!S || !myId) return;
  isHost = S.hostId === myId;
  const me = S.members.find((m) => m.id === myId);
  if (me) { $('#meName').textContent = me.name; myName = me.name; }
  renderNowPlaying();
  renderTransport();
  renderQueue();
  renderPeople();
  player.applyState(S);
}

function renderNowPlaying() {
  const c = S.current;
  $('#npTitle').textContent = c ? c.title : 'Nothing playing';
  $('#npMeta').textContent = c ? `Added by ${c.byName}` : 'Add a song to get started';
  $('#idleCover').hidden = !!c;
  if ((c?.id ?? null) !== lastItemId) {
    lastItemId = c?.id ?? null;
    $('#tCur').textContent = '0:00';
    $('#tDur').textContent = c?.seconds ? fmtTime(c.seconds) : '--:--';
    $('#seek').value = 0;
    if (c) loadLyrics(c); else { lyricsFor = null; lyricsView.setMessage('Lyrics appear here when a song plays.'); }
    setMediaSession(c);
  }
}

function renderTransport() {
  $('#hostControls').hidden = !isHost;
  $('#guestNote').hidden = isHost;
  const host = S.members.find((m) => m.id === S.hostId);
  $('#guestNote').textContent = host ? `${host.name} controls the music` : 'Host controls the music';
  $('#btnPlay').innerHTML = S.playback.status === 'playing' ? icons.pause : icons.play;
  $('#seek').disabled = !isHost || !S.current;
  $('#seek').title = isHost ? 'Drag to seek' : 'Only the host can seek';
}

const iconBtn = (icon, label, fn) => {
  const b = h('button', { class: 'icon-btn sm', title: label, 'aria-label': label, onclick: fn });
  b.innerHTML = icons[icon];
  return b;
};

function songRow(item, { now = false, index = 0 } = {}) {
  const acts = [];
  if (!now) {
    if (isHost) {
      acts.push(iconBtn('playNow', 'Play now', () => emit('queue:playnow', { id: item.id })));
      if (index > 0) acts.push(iconBtn('top', 'Play next', () => emit('queue:next', { id: item.id })));
    }
    if (isHost || item.by === myId) acts.push(iconBtn('trash', 'Remove', () => emit('queue:remove', { id: item.id })));
  }
  return h('div', { class: 'song' + (now ? ' now' : '') },
    h('img', { src: thumb(item.videoId), alt: '', loading: 'lazy', decoding: 'async', width: 96, height: 54 }),
    h('div', { class: 's-main' },
      h('div', { class: 's-title' }, item.title),
      h('div', { class: 's-meta' }, item.seconds ? h('span', { class: 'dur' }, fmtTime(item.seconds)) : null, h('span', {}, `Added by ${item.byName}`))),
    acts.length ? h('div', { class: 's-acts' }, acts) : null);
}

function renderQueue() {
  const sig = S.queue.map((q) => q.id).join(',') + '|' + S.current?.id + '|' + isHost + '|' + myId;
  const n = S.queue.length;
  $('#qCount').hidden = !n;
  $('#qCount').textContent = n;
  if (sig === sigs.queue) return;
  sigs.queue = sig;
  const box = $('#queueList');
  const kids = [];
  if (S.current) kids.push(h('div', { class: 'sec' }, 'Now playing'), songRow(S.current, { now: true }));
  kids.push(h('div', { class: 'sec' }, n ? `Up next (${n})` : 'Up next'));
  if (n) S.queue.forEach((q, i) => kids.push(songRow(q, { index: i })));
  else kids.push(h('div', { class: 'empty' }, 'The queue is empty. ', h('button', { class: 'link', onclick: () => setTab('add') }, 'Add a song'), ' and it will play in order.'));
  box.replaceChildren(...kids);
}

/* ---- people (keyed updates so a slider being dragged is never rebuilt) ---- */
function buildRow(m) {
  const vol = h('input', { type: 'range', min: 0, max: 200, value: Math.round(voice.getPeerPrefs(m.id).vol * 100), class: 'p-vol', 'aria-label': 'Their volume' });
  vol.addEventListener('input', () => voice.setPeerVolume(m.id, vol.value / 100));
  const muteBtn = iconBtn('vol', 'Mute for me', () => {
    const p = voice.getPeerPrefs(m.id);
    voice.setPeerMuted(m.id, !p.muted);
    muteBtn.innerHTML = p.muted ? icons.volOff : icons.vol;
    muteBtn.classList.toggle('on', p.muted);
  });
  const hostBtn = iconBtn('crown', 'Make host', () => emit('host:transfer', { to: m.id }));
  const r = {
    avatar: h('div', { class: 'avatar' }),
    name: h('span', { class: 'p-name' }),
    badges: h('span', { class: 'p-badges' }),
    mic: h('span', { class: 'p-mic' }),
    vol, muteBtn, hostBtn,
  };
  r.el = h('div', { class: 'person', dataset: { pid: m.id } },
    r.avatar,
    h('div', { class: 'p-main' }, h('div', { class: 'p-line' }, r.name, r.badges), vol),
    r.mic, muteBtn, hostBtn);
  return r;
}
function updateRow(r, m) {
  const me = m.id === myId;
  r.name.textContent = m.name;
  r.avatar.textContent = initials(m.name);
  r.avatar.style.background = avatarColor(m.id);
  const badges = [];
  if (me) badges.push(h('em', {}, 'You'));
  if (m.id === S.hostId) badges.push(h('em', { class: 'host' }, 'Host'));
  if (!m.online) badges.push(h('em', { class: 'off' }, 'Reconnecting'));
  r.badges.replaceChildren(...badges);
  r.mic.innerHTML = m.mic ? icons.mic : icons.micOff;
  r.mic.classList.toggle('live', m.mic);
  r.el.classList.toggle('offline', !m.online);
  r.el.classList.toggle('speaking', speaking.has(m.id));
  r.vol.hidden = me;
  r.muteBtn.hidden = me;
  r.hostBtn.hidden = !isHost || me;
}
function renderPeople() {
  const list = $('#peopleList');
  $('#pCount').hidden = S.members.length < 2;
  $('#pCount').textContent = S.members.length;
  const seen = new Set();
  S.members.forEach((m, i) => {
    seen.add(m.id);
    let r = rows.get(m.id);
    if (!r) { r = buildRow(m); rows.set(m.id, r); }
    updateRow(r, m);
    if (list.children[i] !== r.el) list.insertBefore(r.el, list.children[i] || null);
  });
  for (const [id, r] of rows) if (!seen.has(id)) { r.el.remove(); rows.delete(id); }
}

/* ------------------------------------------------------------------ lyrics */
async function loadLyrics(item) {
  lyricsFor = item.id;
  lyricsView.setOffset(offsets.get(item.videoId) || 0, true);
  lyricsView.setMessage('Finding lyrics…');
  let data;
  try { data = await fetchLyrics(item); } catch { data = null; }
  if (lyricsFor !== item.id) return;
  lyricsGuess = data?.guess || item.title;
  if (data?.match) lyricsView.setData(data.match);
  else lyricsView.setMessage('No lyrics found for this one. Use “Wrong lyrics?” to search by name.');
}
$('#lyrics .lyr-find').onclick = () => {
  const p = $('#lyrics .lyr-search');
  p.hidden = !p.hidden;
  if (!p.hidden) { $('#lyrics .lyr-q').value = lyricsGuess || S?.current?.title || ''; $('#lyrics .lyr-q').focus(); }
};
$('#lyrics .lyr-close').onclick = () => ($('#lyrics .lyr-search').hidden = true);
$('#lyrics .lyr-form').onsubmit = async (e) => {
  e.preventDefault();
  const box = $('#lyrics .lyr-results');
  box.replaceChildren(h('div', { class: 'empty' }, 'Searching…'));
  const list = await searchLyrics($('#lyrics .lyr-q').value.trim()).catch(() => []);
  if (!list.length) { box.replaceChildren(h('div', { class: 'empty' }, 'Nothing found. Try just the song title.')); return; }
  box.replaceChildren(...list.map((r) =>
    h('button', {
      class: 'lyr-hit',
      onclick: async () => {
        const d = await lyricsById(r.id);
        if (d) { lyricsView.setData(d); $('#lyrics .lyr-search').hidden = true; }
      },
    }, h('b', {}, r.trackName), h('span', {}, `${r.artistName}${r.synced ? '' : '  (not timed)'}`))));
};

/* ------------------------------------------------------------------ transport / progress loop */
$('#btnPlay').onclick = () => emit(S?.playback.status === 'playing' ? 'playback:pause' : 'playback:play');
$('#btnNext').onclick = () => emit('playback:next');
$('#btnPrev').onclick = () => emit('playback:prev');
const seekEl = $('#seek');
const curDur = () => player.getDuration() || S?.current?.seconds || 0;
seekEl.addEventListener('input', () => { dragging = true; $('#tCur').textContent = fmtTime((seekEl.value / 1000) * curDur()); });
seekEl.addEventListener('change', () => {
  dragging = false;
  if (isHost && S?.current) emit('playback:seek', { position: (seekEl.value / 1000) * curDur() });
});

setInterval(() => {
  if (document.hidden || !S || !joined) return;
  const cur = S.current ? player.getTime() : 0;
  lyricsView.update(cur);
  if (++tickN % 3) return;
  const dur = curDur();
  $('#tDur').textContent = dur ? fmtTime(dur) : '--:--';
  if (!dragging) {
    $('#tCur').textContent = fmtTime(cur);
    seekEl.value = dur ? Math.min(1000, (cur / dur) * 1000) : 0;
  }
}, 100);

$('#gestureBtn').onclick = () => { voice.unlock(); player.userStart(); $('#gestureBtn').hidden = true; };

/* ------------------------------------------------------------------ mic */
function updateMicBtn() {
  const on = voice.isMicOn();
  const b = $('#btnMic');
  b.classList.toggle('on', on);
  b.setAttribute('aria-pressed', on);
  b.querySelector('.mic-ico').innerHTML = on ? icons.mic : icons.micOff;
  b.querySelector('.mic-label').textContent = on ? 'Mic on' : 'Mic off';
}
async function toggleMic() {
  if (micBusy || !joined) return;
  micBusy = true;
  try {
    if (voice.isMicOn()) { await voice.setMic(false); emit('mic:set', { on: false }); }
    else { await voice.setMic(true, { headphones: store.get('hp', false) }); emit('mic:set', { on: true }); }
  } catch (e) {
    toast(e.name === 'NotAllowedError' ? 'Microphone is blocked. Allow it in your browser’s site settings, then try again.'
      : e.name === 'NotFoundError' ? 'No microphone found on this device.'
      : e.name === 'InsecureContext' ? 'The mic needs a secure (https) connection.'
      : 'Couldn’t start the microphone.');
  } finally { micBusy = false; updateMicBtn(); }
}
$('#btnMic').onclick = toggleMic;
document.addEventListener('keydown', (e) => {
  if (!joined || e.target.closest('input, textarea, dialog') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'm' || e.key === 'M') toggleMic();
  // Space = play/pause, but never hijack it from a focused button/tab (there it must activate that control)
  else if (e.code === 'Space' && isHost && !e.repeat && !e.target.closest('button, a, [role=tab]')) { e.preventDefault(); $('#btnPlay').click(); }
});

/* ------------------------------------------------------------------ add songs */
$('#searchForm').onsubmit = async (e) => {
  e.preventDefault();
  const q = $('#searchInput').value.trim();
  if (!q) return;
  const box = $('#results');
  box.replaceChildren(h('div', { class: 'empty' }, 'Searching…'));
  try {
    const r = await fetch(`/api/search?q=${encodeURIComponent(q)}&karaoke=${$('#karaokeToggle').checked ? 1 : 0}`);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    if (!j.results.length) { box.replaceChildren(h('div', { class: 'empty' }, 'No results. Try different words or paste a YouTube link.')); return; }
    box.replaceChildren(...j.results.map(resultRow));
  } catch (err) {
    box.replaceChildren(h('div', { class: 'empty' }, err.message || 'Search failed. Try again.'));
  }
  document.activeElement?.blur?.();
};
function resultRow(v) {
  const btn = h('button', { class: 'btn small' + (addedIds.has(v.videoId) ? ' done' : '') }, addedIds.has(v.videoId) ? 'Added' : 'Add');
  btn.onclick = async () => {
    btn.disabled = true;
    const res = await emit('queue:add', v);
    if (res.ok) {
      addedIds.add(v.videoId);
      btn.textContent = 'Added';
      btn.classList.add('done');
      setTimeout(() => { btn.disabled = false; }, 1500);
    } else { toast(res.error || 'Couldn’t add that song.'); btn.disabled = false; }
  };
  return h('div', { class: 'song' },
    h('img', { src: thumb(v.videoId), alt: '', loading: 'lazy', decoding: 'async', width: 96, height: 54 }),
    h('div', { class: 's-main' }, h('div', { class: 's-title' }, v.title),
      h('div', { class: 's-meta' }, v.seconds ? h('span', { class: 'dur' }, fmtTime(v.seconds)) : null, h('span', {}, v.channel))),
    h('div', { class: 's-acts' }, btn));
}
$('#btnAddQuick').onclick = () => { setTab('add'); if (matchMedia('(min-width: 900px)').matches) $('#searchInput').focus(); };

/* ------------------------------------------------------------------ voice FX */
$$('.fx-btn').forEach((b) => {
  b.onclick = () => {
    $$('.fx-btn').forEach((x) => x.classList.remove('on'));
    b.classList.add('on');
    voice.setVoiceEffect(b.dataset.fx);
  };
});
$('#reverbMix').oninput = (e) => {
  $('#reverbOut').textContent = e.target.value + '%';
  voice.setReverbMix(e.target.value / 100);
};

/* ------------------------------------------------------------------ mix settings */
$('#musicVol').oninput = (e) => { player.setVolume(+e.target.value); $('#musicVolOut').textContent = e.target.value; };
$('#voiceVol').oninput = (e) => { voice.setVoiceVolume(e.target.value / 100); store.set('voiceVol', +e.target.value); $('#voiceVolOut').textContent = e.target.value; };
$('#hpToggle').onchange = async (e) => {
  store.set('hp', e.target.checked);
  if (voice.isMicOn()) { await voice.setMic(false); await voice.setMic(true, { headphones: e.target.checked }).catch(() => {}); updateMicBtn(); }
};
$('#wakeToggle').onchange = (e) => { store.set('wake', e.target.checked); e.target.checked ? lockScreen() : wake?.release?.().catch(() => {}); };

/* ------------------------------------------------------------------ rename / invite */
const dlg = $('#renameDlg');
$('#btnMe').onclick = () => {
  $('#renameInput').value = myName;
  dlg.showModal ? dlg.showModal() : (() => { const n = prompt('Your name', myName); if (n) rename(n); })();
  $('#renameInput').select();
};
$('#renameCancel').onclick = () => dlg.close('cancel');
$('#renameForm').addEventListener('submit', (e) => { e.preventDefault(); rename($('#renameInput').value); dlg.close('ok'); });
function rename(v) {
  const n = cleanName(v);
  if (!n) return;
  myName = n;
  store.set('name', n);
  emit('room:rename', { name: n });
}
$('#codeChip').onclick = async () => {
  const url = `${location.origin}/?room=${roomCode}`;
  try {
    if (navigator.share && matchMedia('(pointer: coarse)').matches) { await navigator.share({ title: 'Join my karaoke room', text: `Room code ${roomCode}`, url }); return; }
  } catch { return; }
  try { await navigator.clipboard.writeText(url); toast('Invite link copied'); }
  catch { prompt('Copy this invite link', url); }
};

let lastChatBy = null, lastChatName = null, unreadChat = 0;
function appendChat(msg) {
  const list = $('#chatList');
  if (lastChatBy !== msg.by || lastChatName !== msg.name || !list.lastElementChild) {
    lastChatBy = msg.by;
    lastChatName = msg.name;
    const grp = h('div', { class: 'chat-group' + (msg.by === myId ? ' me' : '') },
      h('div', { class: 'chat-head' }, msg.by === myId ? 'You' : msg.name),
      h('div', { class: 'chat-msg' }, msg.text));
    list.append(grp);
  } else {
    list.lastElementChild.append(h('div', { class: 'chat-msg' }, msg.text));
  }
  list.scrollTop = list.scrollHeight;
  if (tab !== 'chat') {
    unreadChat++;
    $('#cCount').hidden = false;
    $('#cCount').textContent = unreadChat;
  }
}
$('#chatForm').onsubmit = async (e) => {
  e.preventDefault();
  const inp = $('#chatInput');
  const text = inp.value.trim();
  if (!text) return;
  inp.value = '';
  await emit('chat:send', { text });
};

/* ------------------------------------------------------------------ tabs + responsive lyrics placement */
const desk = matchMedia('(min-width: 900px)');
function setTab(name) {
  if (name === 'lyrics' && desk.matches) name = 'queue';
  tab = name;
  $$('.tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  $$('.pane').forEach((p) => p.classList.toggle('on', p.id === 'pane-' + name));
  if (name === 'chat') {
    unreadChat = 0;
    $('#cCount').hidden = true;
    const list = $('#chatList');
    list.scrollTop = list.scrollHeight;
  }
  if (name === 'lyrics') requestAnimationFrame(() => lyricsView.recenter());
}
$$('.tab').forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));
function placeLyrics() {
  const el = $('#lyrics');
  (desk.matches ? $('#lyricsDesk') : $('#pane-lyrics')).append(el);
  if (desk.matches && tab === 'lyrics') setTab('queue');
  else requestAnimationFrame(() => lyricsView.recenter());
}
desk.addEventListener('change', placeLyrics);
setTab('queue');

let pipWin = null;
$('#btnPip').onclick = async () => {
  if (pipWin) { pipWin.close(); return; }
  if (!('documentPictureInPicture' in window)) {
    toast('Floating window is supported in Chrome/Edge on desktop. Use the Android app for Home-button PiP.');
    return;
  }
  try {
    const wrap = $('.video-wrap');
    const stage = $('.stage');
    pipWin = await window.documentPictureInPicture.requestWindow({ width: 420, height: 250 });
    for (const ss of document.styleSheets) {
      try {
        const s = pipWin.document.createElement('style');
        s.textContent = [...ss.cssRules].map((r) => r.cssText).join('\n');
        pipWin.document.head.append(s);
      } catch {}
    }
    pipWin.document.body.style.cssText = 'margin:0;background:#000;display:grid;place-items:center;height:100vh;overflow:hidden;';
    wrap.style.width = '100%';
    pipWin.document.body.append(wrap);
    pipWin.addEventListener('pagehide', () => {
      wrap.style.width = '';
      stage.prepend(wrap);
      pipWin = null;
    });
  } catch {
    toast('Could not open floating window.');
  }
};

/* ------------------------------------------------------------------ keep playing / awake */
async function lockScreen() {
  if (!store.get('wake', true) || !joined) return;
  try {
    wake = await navigator.wakeLock?.request('screen');
    wake?.addEventListener('release', () => (wake = null));
  } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !joined) return;
  if (!wake) lockScreen();
  player.resync();
  syncClock(4);
});

function setMediaSession(c) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = c ? new MediaMetadata({ title: c.title, artist: c.channel || 'Karaoke Rooms', artwork: [{ src: thumb(c.videoId), sizes: '320x180', type: 'image/jpeg' }] }) : null;
    navigator.mediaSession.setActionHandler('play', () => (isHost ? emit('playback:play') : player.resync()));
    navigator.mediaSession.setActionHandler('pause', () => (isHost ? emit('playback:pause') : player.resync()));
    navigator.mediaSession.setActionHandler('nexttrack', () => isHost && emit('playback:next'));
    navigator.mediaSession.setActionHandler('previoustrack', () => isHost && emit('playback:prev'));
  } catch {}
}
