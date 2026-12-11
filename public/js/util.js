export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];

/** Safe DOM builder: text is always set via text nodes (no innerHTML => no XSS). */
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export const fmtTime = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem('kr:' + k);
      return v == null ? d : JSON.parse(v);
    } catch { return d; }
  },
  set(k, v) {
    try { localStorage.setItem('kr:' + k, JSON.stringify(v)); } catch {}
  },
};

export const thumb = (id) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;

export function avatarColor(id = '') {
  let n = 0;
  for (const c of id) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${n % 360} 70% 62%)`;
}
export const initials = (name = '?') => {
  const p = name.trim().split(/\s+/);
  return ((p[0]?.[0] || '?') + (p.length > 1 ? p[p.length - 1][0] : '')).toUpperCase();
};

export function toast(msg, ms = 3200) {
  const box = document.getElementById('toasts');
  const el = h('div', { class: 'toast', role: 'status' }, msg);
  box.append(el);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => el.remove(), ms);
}

export const isIOS = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

const ADJ = ['Disco', 'Velvet', 'Neon', 'Golden', 'Lucky', 'Groovy', 'Electric', 'Cosmic', 'Sunny', 'Funky'];
const NOUN = ['Diva', 'Crooner', 'Rocker', 'Banshee', 'Bard', 'Mic', 'Falsetto', 'Soprano', 'Tenor', 'Star'];
export const randomName = () => `${ADJ[Math.random() * ADJ.length | 0]} ${NOUN[Math.random() * NOUN.length | 0]}`;
export const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
