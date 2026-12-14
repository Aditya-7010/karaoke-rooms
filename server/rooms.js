// Room state + realtime protocol (Socket.IO).
// The server is the single source of truth for: members, host, queue, and the playback "clock".
// Playback is described as {status, position, at}: "at server time `at`, the song was at `position` seconds".
// Every client derives the target position from that + its estimated server-clock offset, so all players converge.
import crypto from 'node:crypto';
import { clean } from './util.js';

const YT_ID = /^[\w-]{11}$/;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_MEMBERS = 12;
const MAX_QUEUE = 100;
const MAX_PER_USER = 15;
const NEW_SONG_LEAD_MS = 2000; // everyone gets time to load before a new song starts
const GRACE_MS = 15000; // keep a dropped member's seat (phones lose sockets often)

export function setupRooms(io) {
  const ROOMS = new Map();

  const newCode = () => {
    for (;;) {
      let c = '';
      for (const b of crypto.randomBytes(5)) c += ALPHABET[b % ALPHABET.length];
      if (!ROOMS.has(c)) return c;
    }
  };

  const makeRoom = (code) => ({
    code,
    members: new Map(), // pid -> member
    hostId: null,
    queue: [],
    current: null,
    history: [],
    playback: { status: 'idle', position: 0, at: Date.now() },
    pbRev: 0,
    rev: 0,
    timer: null,
    lastAdvance: 0,
  });

  const curPos = (room) => {
    const pb = room.playback;
    let p = pb.status === 'playing' ? pb.position + (Date.now() - pb.at) / 1000 : pb.position;
    if (room.current?.seconds) p = Math.min(p, room.current.seconds);
    return Math.max(0, p);
  };

  const snapshot = (room) => ({
    code: room.code,
    hostId: room.hostId,
    rev: room.rev,
    pbRev: room.pbRev,
    serverNow: Date.now(),
    members: [...room.members.values()].map((m) => ({ id: m.pid, name: m.name, mic: m.mic, online: m.online })),
    queue: room.queue,
    current: room.current,
    playback: room.playback,
    hasHistory: room.history.length > 0,
  });

  const broadcast = (room) => {
    room.rev++;
    io.to(room.code).emit('state', snapshot(room));
  };

  const toast = (room, msg, exceptSocket) => {
    (exceptSocket ? exceptSocket.to(room.code) : io.to(room.code)).emit('toast', { msg });
  };

  // Fallback auto-advance in case no client reports "ended" (e.g. everyone's tab was throttled).
  function schedule(room) {
    clearTimeout(room.timer);
    room.timer = null;
    const cur = room.current, pb = room.playback;
    if (!cur || pb.status !== 'playing' || !cur.seconds) return;
    const endAt = pb.at + (cur.seconds - pb.position) * 1000 + 3500;
    room.timer = setTimeout(() => {
      if (room.current?.id === cur.id) advance(room);
    }, Math.max(500, endAt - Date.now()));
  }

  const startItem = (room, item, lead = NEW_SONG_LEAD_MS) => {
    room.current = item;
    room.playback = { status: 'playing', position: 0, at: Date.now() + lead };
  };

  const commit = (room) => {
    room.pbRev++;
    schedule(room);
    broadcast(room);
  };

  function advance(room) {
    room.lastAdvance = Date.now();
    if (room.current) {
      room.history.push(room.current);
      if (room.history.length > 30) room.history.shift();
    }
    const next = room.queue.shift();
    if (next) startItem(room, next);
    else {
      room.current = null;
      room.playback = { status: 'idle', position: 0, at: Date.now() };
    }
    commit(room);
  }

  function prev(room) {
    const restart = room.current && (curPos(room) > 4 || !room.history.length);
    if (restart) {
      room.playback = { status: 'playing', position: 0, at: Date.now() + 300 };
    } else if (room.history.length) {
      const p = room.history.pop();
      if (room.current) room.queue.unshift(room.current);
      startItem(room, p);
    } else return;
    commit(room);
  }

  function destroy(room) {
    clearTimeout(room.timer);
    for (const m of room.members.values()) clearTimeout(m.graceTimer);
    ROOMS.delete(room.code);
  }

  function removeMember(room, pid) {
    const m = room.members.get(pid);
    if (!m) return;
    clearTimeout(m.graceTimer);
    room.members.delete(pid);
    const sock = io.sockets.sockets.get(m.socketId);
    if (sock && sock.data.pid === pid) {
      sock.leave(room.code);
      sock.data.code = null;
      sock.data.pid = null;
    }
    if (!room.members.size) return destroy(room);
    io.to(room.code).emit('peer:left', { id: pid });
    toast(room, `${m.name} left`);
    if (room.hostId === pid) {
      const all = [...room.members.values()];
      const next = all.find((x) => x.online) || all[0];
      room.hostId = next.pid;
      toast(room, `${next.name} is now the host`);
    }
    broadcast(room);
  }

  io.on('connection', (socket) => {
    socket.data = { code: null, pid: null, tokens: 300, last: Date.now() };

    const ctx = () => {
      const room = ROOMS.get(socket.data.code);
      const me = room?.members.get(socket.data.pid);
      return room && me ? { room, me } : null;
    };

    // Tiny token bucket so a misbehaving client can't flood the server.
    const allow = () => {
      const s = socket.data, now = Date.now();
      s.tokens = Math.min(300, s.tokens + ((now - s.last) / 1000) * 100);
      s.last = now;
      return s.tokens-- > 0;
    };

    const on = (ev, handler) =>
      socket.on(ev, (payload, cb) => {
        if (typeof payload === 'function') [cb, payload] = [payload, undefined];
        const reply = typeof cb === 'function' ? cb : () => {};
        if (!allow()) return reply({ ok: false, error: 'Slow down a little.' });
        try {
          reply(handler(payload || {}) ?? { ok: true });
        } catch (e) {
          console.error(`[${ev}]`, e);
          reply({ ok: false, error: 'Server error' });
        }
      });

    const hostOnly = (fn) => (p) => {
      const c = ctx();
      if (!c) return { ok: false, error: 'Not in a room' };
      if (c.room.hostId !== c.me.pid) return { ok: false, error: 'Only the host can do that' };
      return fn(c.room, c.me, p);
    };
    const inRoom = (fn) => (p) => {
      const c = ctx();
      return c ? fn(c.room, c.me, p) : { ok: false, error: 'Not in a room' };
    };

    socket.on('time', (cb) => typeof cb === 'function' && cb(Date.now()));

    function join(p, create) {
      const cid = clean(p.cid, 64);
      if (cid.length < 8) return { ok: false, error: 'Bad client id' };
      const name = clean(p.name, 24) || 'Singer';
      let room;
      if (create) {
        room = makeRoom(newCode());
        ROOMS.set(room.code, room);
      } else {
        room = ROOMS.get(clean(p.code, 8).toUpperCase());
        if (!room) return { ok: false, error: 'Room not found. Check the code and try again.' };
      }
      // moving between rooms
      const old = ctx();
      if (old && old.room !== room) removeMember(old.room, old.me.pid);

      let m = [...room.members.values()].find((x) => x.cid === cid);
      const rejoin = !!m;
      if (m) {
        clearTimeout(m.graceTimer);
        if (m.socketId !== socket.id) {
          const prevSock = io.sockets.sockets.get(m.socketId);
          if (prevSock && prevSock.data.pid === m.pid) {
            prevSock.data.pid = null;
            prevSock.data.code = null;
            prevSock.leave(room.code);
            prevSock.emit('replaced');
          }
        }
        m.socketId = socket.id;
        m.online = true;
        m.mic = false;
        m.name = name;
      } else {
        if (room.members.size >= MAX_MEMBERS) return { ok: false, error: `Room is full (${MAX_MEMBERS} people max).` };
        m = { pid: crypto.randomBytes(6).toString('hex'), cid, name, mic: false, socketId: socket.id, online: true, graceTimer: null };
        room.members.set(m.pid, m);
        if (!room.hostId || !room.members.has(room.hostId)) room.hostId = m.pid;
      }
      socket.join(room.code);
      socket.data.code = room.code;
      socket.data.pid = m.pid;

      const peers = [...room.members.values()].filter((x) => x.pid !== m.pid && x.online).map((x) => x.pid);
      socket.to(room.code).emit('peer:joined', { id: m.pid, name: m.name });
      if (!rejoin) toast(room, `${m.name} joined`, socket);
      broadcast(room);
      return { ok: true, code: room.code, you: m.pid, peers };
    }

    on('room:create', (p) => join(p, true));
    on('room:join', (p) => join(p, false));
    on('room:leave', inRoom((room, me) => removeMember(room, me.pid)));

    on('room:rename', inRoom((room, me, p) => {
      const name = clean(p.name, 24);
      if (!name) return { ok: false, error: 'Name can’t be empty' };
      me.name = name;
      broadcast(room);
    }));

    on('mic:set', inRoom((room, me, p) => {
      me.mic = !!p.on;
      broadcast(room);
    }));

    on('chat:send', inRoom((room, me, p) => {
      const text = String(p?.text || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 300);
      if (!text) return { ok: false, error: 'Empty message.' };
      io.to(room.code).emit('chat:msg', { by: me.id, name: me.name, text, at: Date.now() });
      return { ok: true };
    }));

    // ----- queue -----
    on('queue:add', inRoom((room, me, p) => {
      const videoId = clean(p.videoId, 11);
      if (!YT_ID.test(videoId)) return { ok: false, error: 'Invalid video' };
      if (room.queue.length >= MAX_QUEUE) return { ok: false, error: 'Queue is full' };
      if (room.queue.filter((q) => q.by === me.pid).length >= MAX_PER_USER)
        return { ok: false, error: `You already have ${MAX_PER_USER} songs queued` };
      const item = {
        id: crypto.randomBytes(5).toString('hex'),
        videoId,
        title: clean(p.title, 200) || 'Untitled',
        channel: clean(p.channel, 100),
        seconds: Math.min(14400, Math.max(0, parseInt(p.seconds, 10) || 0)),
        by: me.pid,
        byName: me.name,
      };
      if (!room.current) {
        startItem(room, item);
        commit(room);
      } else {
        room.queue.push(item);
        broadcast(room);
      }
    }));

    on('queue:remove', inRoom((room, me, p) => {
      const i = room.queue.findIndex((q) => q.id === p.id);
      if (i < 0) return { ok: false, error: 'Already gone' };
      if (room.hostId !== me.pid && room.queue[i].by !== me.pid) return { ok: false, error: 'You can only remove your own songs' };
      room.queue.splice(i, 1);
      broadcast(room);
    }));

    on('queue:playnow', hostOnly((room, me, p) => {
      const i = room.queue.findIndex((q) => q.id === p.id);
      if (i < 0) return { ok: false, error: 'Already gone' };
      const [item] = room.queue.splice(i, 1);
      if (room.current) {
        room.history.push(room.current);
        if (room.history.length > 30) room.history.shift();
      }
      startItem(room, item);
      commit(room);
    }));

    on('queue:next', hostOnly((room, me, p) => {
      const i = room.queue.findIndex((q) => q.id === p.id);
      if (i <= 0) return { ok: false, error: 'Nothing to move' };
      room.queue.unshift(...room.queue.splice(i, 1));
      broadcast(room);
    }));

    // ----- playback (host only) -----
    on('playback:play', hostOnly((room) => {
      if (!room.current || room.playback.status === 'playing') return;
      room.playback = { status: 'playing', position: room.playback.position, at: Date.now() };
      commit(room);
    }));
    on('playback:pause', hostOnly((room) => {
      if (!room.current || room.playback.status !== 'playing') return;
      room.playback = { status: 'paused', position: curPos(room), at: Date.now() };
      commit(room);
    }));
    on('playback:seek', hostOnly((room, me, p) => {
      if (!room.current) return;
      let pos = Math.max(0, Number(p.position) || 0);
      if (room.current.seconds) pos = Math.min(pos, Math.max(0, room.current.seconds - 1));
      room.playback = { status: room.playback.status === 'paused' ? 'paused' : 'playing', position: pos, at: Date.now() };
      commit(room);
    }));
    on('playback:next', hostOnly((room) => advance(room)));
    on('playback:prev', hostOnly((room) => prev(room)));

    // Clients report natural end / unplayable video. Deduped by item id.
    on('song:ended', inRoom((room, me, p) => {
      const cur = room.current;
      if (!cur || cur.id !== p.itemId || Date.now() - room.lastAdvance < 1500) return;
      if (cur.seconds && curPos(room) < cur.seconds - 8) return; // ignore bogus/early reports
      advance(room);
    }));
    on('song:error', inRoom((room, me, p) => {
      const cur = room.current;
      if (!cur || cur.id !== p.itemId) return;
      toast(room, `Can’t play “${cur.title.slice(0, 40)}” (embedding blocked). Skipping.`);
      advance(room);
    }));

    on('host:transfer', hostOnly((room, me, p) => {
      const t = room.members.get(String(p.to));
      if (!t || t.pid === me.pid) return { ok: false, error: 'Unknown member' };
      room.hostId = t.pid;
      toast(room, `${t.name} is now the host`);
      broadcast(room);
    }));

    // ----- WebRTC signaling relay (voice itself is peer-to-peer) -----
    on('rtc:signal', inRoom((room, me, p) => {
      const target = room.members.get(String(p.to));
      if (!target || !target.online) return;
      if (JSON.stringify(p.data ?? '').length > 20000) return;
      io.to(target.socketId).emit('rtc:signal', { from: me.pid, data: p.data });
    }));

    socket.on('disconnect', () => {
      const c = ctx();
      if (!c || c.me.socketId !== socket.id) return;
      const { room, me } = c;
      me.online = false;
      me.mic = false;
      me.graceTimer = setTimeout(() => removeMember(room, me.pid), GRACE_MS);
      io.to(room.code).emit('peer:left', { id: me.pid }); // tear down voice link right away
      broadcast(room);
    });
  });

  return { rooms: ROOMS };
}
