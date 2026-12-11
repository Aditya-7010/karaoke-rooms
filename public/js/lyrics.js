import { h } from './util.js';

export async function fetchLyrics(item) {
  const q = new URLSearchParams({ title: item.title, channel: item.channel || '', duration: item.seconds || 0 });
  const r = await fetch('/api/lyrics?' + q);
  return r.ok ? r.json() : { match: null, guess: '' };
}
export async function searchLyrics(q) {
  const r = await fetch('/api/lyrics/search?q=' + encodeURIComponent(q));
  return r.ok ? (await r.json()).results : [];
}
export async function lyricsById(id) {
  const r = await fetch('/api/lyrics/' + id);
  return r.ok ? r.json() : null;
}

/** [mm:ss.xx] text  ->  [{t, text}] sorted by time */
export function parseLRC(text) {
  const out = [];
  const tag = /\[(\d+):(\d+(?:[.:]\d+)?)\]/g;
  for (const raw of text.split(/\r?\n/)) {
    const times = [...raw.matchAll(tag)].map((m) => +m[1] * 60 + parseFloat(m[2].replace(':', '.')));
    if (!times.length) continue;
    const line = raw.replace(tag, '').replace(/<\d+:\d+(?:[.:]\d+)?>/g, '').trim();
    for (const t of times) out.push({ t, text: line });
  }
  return out.sort((a, b) => a.t - b.t);
}

const LEAD = 0.15; // show a line slightly early so singers can read ahead

export class LyricsView {
  constructor(root, { onOffset }) {
    this.root = root;
    this.q = (s) => root.querySelector(s);
    this.scroll = this.q('.lyr-scroll');
    this.src = this.q('.lyr-src');
    this.offVal = this.q('.off-val');
    this.onOffset = onOffset;
    this.offset = 0;
    this.lines = [];
    this.els = [];
    this.idx = -1;
    this.activeEl = null;
    this.synced = false;
    this.q('.off-minus').onclick = () => this.setOffset(this.offset - 0.5);
    this.q('.off-plus').onclick = () => this.setOffset(this.offset + 0.5);
  }
  setOffset(v, silent) {
    this.offset = Math.round(v * 10) / 10;
    this.offVal.textContent = (this.offset > 0 ? '+' : '') + this.offset.toFixed(1) + 's';
    this.idx = -2; // force refresh
    if (!silent) this.onOffset?.(this.offset);
  }
  setMessage(msg) {
    this.lines = [];
    this.els = [];
    this.idx = -1;
    this.activeEl = null;
    this.synced = false;
    this.src.textContent = 'Lyrics';
    this.scroll.classList.remove('timed', 'plain');
    this.scroll.scrollTop = 0;
    this.scroll.replaceChildren(h('div', { class: 'lyr-msg' }, msg));
  }
  setData(d) {
    this.src.textContent = `${d.artistName} – ${d.trackName}${d.synced ? '' : ' (not timed)'}`;
    this.synced = !!d.synced;
    this.lines = d.synced ? parseLRC(d.synced) : (d.plain || '').split(/\r?\n/).map((text) => ({ t: 0, text }));
    this.els = this.lines.map((l) => h('div', { class: 'lyr-line' + (l.text ? '' : ' gap') }, l.text || '♪'));
    this.scroll.replaceChildren(...this.els);
    this.scroll.classList.toggle('plain', !this.synced);
    this.scroll.classList.toggle('timed', this.synced);
    this.activeEl = null;
    this.idx = -2;
    this.scroll.scrollTop = 0;
  }
  recenter() {
    const el = this.activeEl;
    if (el) this.scroll.scrollTo({ top: el.offsetTop - this.scroll.clientHeight * 0.36, behavior: 'auto' });
  }
  update(t, instant = false) {
    if (!this.synced || !this.lines.length) return;
    const time = t + this.offset + LEAD;
    let lo = 0, hi = this.lines.length - 1, idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.lines[mid].t <= time) { idx = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (idx === this.idx) return;
    this.activeEl?.classList.remove('active');
    this.activeEl = null;
    this.idx = idx;
    if (idx < 0) { this.scroll.scrollTo({ top: 0, behavior: instant ? 'auto' : 'smooth' }); return; }
    const el = (this.activeEl = this.els[idx]);
    el.classList.add('active');
    this.scroll.scrollTo({ top: el.offsetTop - this.scroll.clientHeight * 0.36, behavior: instant ? 'auto' : 'smooth' });
  }
}
