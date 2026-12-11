// Quick end-to-end test of the room protocol (no browser needed). Run: npm test
process.env.PORT = process.env.PORT || '3999';
await import('../server/index.js');
const { io } = await import('socket.io-client');

const url = `http://localhost:${process.env.PORT}`;
const connect = () => new Promise((res) => { const s = io(url, { transports: ['websocket'] }); s.on('connect', () => res(s)); });
const emit = (s, ev, d) => new Promise((res) => s.emit(ev, d, res));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (c, msg) => { console.log(c ? '  ✓' : '  ✗', msg); if (!c) fails++; };

const a = await connect(), b = await connect();
let sa, sb;
a.on('state', (s) => (sa = s));
b.on('state', (s) => (sb = s));
const sigB = [];
b.on('rtc:signal', (m) => sigB.push(m));

console.log('rooms');
const created = await emit(a, 'room:create', { name: 'Alice', cid: 'cid-alice-0001' });
ok(created.ok && created.code.length === 5, `create -> code ${created.code}`);
ok((await emit(b, 'room:join', { name: 'Bob', code: 'ZZZZZ', cid: 'cid-bob-00001' })).ok === false, 'bad code rejected');
const joined = await emit(b, 'room:join', { name: 'Bob', code: created.code.toLowerCase(), cid: 'cid-bob-00001' });
ok(joined.ok && joined.peers.length === 1, 'join by code (case-insensitive), sees 1 peer');
await wait(50);
ok(sa.members.length === 2 && sa.hostId === created.you, 'host is the creator');

console.log('queue + playback');
const song = (n) => ({ videoId: 'dQw4w9WgXcQ'.replace('Q', String(n)), title: `Song ${n}`, channel: 'Chan', seconds: 200 });
ok((await emit(b, 'queue:add', { videoId: 'bad', title: 'x' })).ok === false, 'invalid video id rejected');
await emit(b, 'queue:add', song(1));
await wait(30);
ok(sa.current?.title === 'Song 1' && sa.playback.status === 'playing', 'first song starts automatically');
ok(sa.playback.at > Date.now() - 100, 'new song has a scheduled start (lead-in)');
await emit(a, 'queue:add', song(2));
await emit(b, 'queue:add', song(3));
await wait(30);
ok(sa.queue.length === 2, 'next songs queue up');
ok((await emit(b, 'playback:pause')).ok === false, 'guest cannot pause');
await emit(a, 'playback:pause');
await wait(30);
ok(sb.playback.status === 'paused', 'host pause reaches guest');
await emit(a, 'playback:seek', { position: 90 });
await wait(30);
ok(Math.round(sb.playback.position) === 90 && sb.playback.status === 'paused', 'host seek keeps paused + sets position');
await emit(a, 'playback:play');
await wait(30);
ok(sb.playback.status === 'playing', 'resume');
await emit(a, 'playback:next');
await wait(30);
ok(sa.current.title === 'Song 2' && sa.queue.length === 1, 'skip advances in order');
await emit(a, 'playback:prev'); // position ~0 and history exists -> go back
await wait(30);
ok(sa.current.title === 'Song 1', 'previous goes back to the last song');
const mine = sa.queue.find((q) => q.by === created.you);
ok(mine && (await emit(b, 'queue:remove', { id: mine.id })).ok === false, 'guest cannot remove someone else’s song');
const theirs = sa.queue.find((q) => q.by === joined.you);
ok(theirs && (await emit(b, 'queue:remove', { id: theirs.id })).ok === true, 'guest can remove their own song');

console.log('song end handling');
const before = sa.current.id;
await emit(b, 'song:ended', { itemId: before }); // too early -> ignored
await wait(30);
ok(sa.current.id === before, 'early "ended" report is ignored');

console.log('people');
await emit(b, 'room:rename', { name: 'Bobby Tables <script>' });
await emit(b, 'mic:set', { on: true });
await wait(30);
const bm = sa.members.find((m) => m.name.startsWith('Bobby'));
ok(bm && !bm.name.includes('<') && bm.mic === true, 'rename sanitized, mic flag broadcast');
const bId = joined.you;
await emit(a, 'host:transfer', { to: bId });
await wait(30);
ok(sa.hostId === bId, 'host can be transferred');
await emit(b, 'host:transfer', { to: created.you });

console.log('signaling + reconnect');
await emit(a, 'rtc:signal', { to: bId, data: { type: 'offer', sdp: 'x' } });
await wait(30);
ok(sigB.length === 1 && sigB[0].from === created.you, 'voice signaling relayed peer-to-peer');
b.disconnect();
await wait(80);
ok(sa.members.find((m) => m.id === bId)?.online === false, 'dropped member kept as reconnecting');
const b2 = await connect();
const re = await emit(b2, 'room:join', { name: 'Bobby', code: created.code, cid: 'cid-bob-00001' });
ok(re.ok && re.you === bId, 'rejoin with same client id keeps identity');
await wait(30);
ok(sa.members.length === 2 && sa.members.every((m) => m.online), 'no duplicate member after rejoin');

console.log('host leaves');
await emit(a, 'room:leave');
await wait(50);
b2.on('state', (s) => (sb = s));
await emit(b2, 'mic:set', { on: false });
await wait(30);
ok(sb.hostId === bId, 'host role passes to remaining member');

console.log('http');
const cfg = await (await fetch(`${url}/api/config`)).json();
ok(Array.isArray(cfg.iceServers), '/api/config returns ICE servers');
const html = await (await fetch(url)).text();
ok(html.includes('Karaoke Rooms'), 'static site served');
const { parseTitle } = await import('../server/lyrics.js');
const p1 = parseTitle('Adele - Hello (Official Karaoke Version)', 'Sing King');
const p2 = parseTitle('Hello (In the Style of Adele) [Karaoke Version]', 'Karaoke Hits');
ok(p1.artist === 'Adele' && p1.track === 'Hello', `title parse A: ${p1.artist} / ${p1.track}`);
ok(p2.artist === 'Adele' && p2.track === 'Hello', `title parse B: ${p2.artist} / ${p2.track}`);

console.log(fails ? `\n${fails} FAILED` : '\nAll checks passed');
process.exit(fails ? 1 : 0);
