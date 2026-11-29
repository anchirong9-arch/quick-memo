/* ===== 빠른 메모 (quick-memo) — 100% 브라우저 저장 · 서버 전송 없음 ===== */
(() => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

  /* ---------------- 저장소 (IndexedDB → LocalStorage 폴백) ---------------- */
  const DB_NAME = 'quick-memo';
  const DB_VER = 1;
  const LS_KEY = 'quick-memo.state.v1';
  const IMG_MAX = 1600;
  const UNDO_MS = 6000;
  const TRASH_DAYS = 30;
  const BACKUP_DAYS = 7;          // 이 기간 넘게 백업이 없으면 상단에 살짝 알림
  const BACKUP_SNOOZE = 86400000; // 알림을 ✕로 접으면 24시간 동안 안 보임

  // 기기(=브라우저)에만 두는 설정 — 메모 데이터와 분리해서 localStorage 에 넣는다
  const SET = {
    lastBackup: 'quick-memo.lastBackupAt',
    backupOff: 'quick-memo.backupOffUntil',
    enterNl: 'quick-memo.enterNewline',
    hideNl: 'quick-memo.hideNewline',
    ghToken: 'quick-memo.gh.token',
    ghGist: 'quick-memo.gh.gist',
    ghAuto: 'quick-memo.gh.auto',
    ghLastSync: 'quick-memo.gh.lastSync',
  };
  const lsGet = (k, d = '') => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch (e) { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, String(v)); } catch (e) { /* 저장 못 해도 앱은 계속 */ } };
  const lsDel = (k) => { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } };

  let db = null;
  let fallback = false;
  const imageCache = new Map();

  function openDB() {
    return new Promise((resolve) => {
      if (!('indexedDB' in window)) return resolve(null);
      let req;
      try { req = indexedDB.open(DB_NAME, DB_VER); } catch (e) { return resolve(null); }
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv', { keyPath: 'k' });
        if (!d.objectStoreNames.contains('img')) d.createObjectStore('img', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
  }
  const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

  async function idbGet(store, key) {
    return reqP(db.transaction(store).objectStore(store).get(key));
  }
  async function idbPut(store, val) {
    return reqP(db.transaction(store, 'readwrite').objectStore(store).put(val));
  }
  async function idbDel(store, key) {
    return reqP(db.transaction(store, 'readwrite').objectStore(store).delete(key));
  }
  async function idbAll(store) {
    return reqP(db.transaction(store).objectStore(store).getAll());
  }

  const Store = {
    async init() {
      db = await openDB();
      fallback = !db;
    },
    async load() {
      if (fallback) {
        try { return JSON.parse(localStorage.getItem(LS_KEY) || '') || null; } catch (e) { return null; }
      }
      try {
        const rec = await idbGet('kv', 'state');
        return rec ? rec.v : null;
      } catch (e) { return null; }
    },
    async save(state) {
      if (fallback) {
        try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (e) { console.warn('저장 실패', e); }
        return;
      }
      try { await idbPut('kv', { k: 'state', v: state, at: Date.now() }); } catch (e) { console.warn('저장 실패', e); }
    },
    async putImage(id, data) {
      imageCache.set(id, data);
      if (fallback) return;
      try { await idbPut('img', { id, data, at: Date.now() }); } catch (e) { console.warn('이미지 저장 실패', e); }
    },
    async getImage(id) {
      if (imageCache.has(id)) return imageCache.get(id);
      if (fallback) return null;
      try {
        const rec = await idbGet('img', id);
        if (rec) { imageCache.set(id, rec.data); return rec.data; }
      } catch (e) { /* ignore */ }
      return null;
    },
    async delImage(id) {
      imageCache.delete(id);
      if (fallback) return;
      try { await idbDel('img', id); } catch (e) { /* ignore */ }
    },
    async allImages() {
      if (fallback) {
        const out = {};
        notes.forEach((n) => { imagesOf(n).forEach((im) => { if (im.data) out[im.id] = im.data; }); });
        return out;
      }
      try {
        const rows = await idbAll('img');
        const out = {};
        rows.forEach((r) => { out[r.id] = r.data; });
        return out;
      } catch (e) { return {}; }
    },
  };

  let saveTimer = null;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      Store.save({ notes, prefs, savedAt: Date.now() });
    }, 220);
    // 자동 동기화를 켜 두었으면 잠시 뒤 클라우드와 맞춘다
    scheduleAutoSync();
  }

  /* ---------------- 상태 ---------------- */
  let notes = [];
  let prefs = { theme: 'dark' };
  let query = '';
  let filter = 'all';
  let activeTag = '';
  let room = 'memo';       // 'memo' | 'dday' — 방 전환
  let slotAddOpen = false;  // 디데이 방의 '새 디데이' 입력을 펼쳤는지
  let slotDraft = { text: '', date: '' };
  let trashView = false;
  let editId = null;
  let pendingImage = null; // {data,w,h}
  let undoStack = null;
  let selectMode = false;
  const selected = new Set();
  let pendingDday = '';    // 입력창에서 고른 디데이 날짜 'YYYY-MM-DD'
  let ddayTargetId = null; // 카드에서 날짜를 바꾸는 대상 메모 id

  const listEl = $('#list');
  const inputEl = $('#input');
  const qEl = $('#q');
  const chipsEl = $('#chips');
  const qcountEl = $('#qcount');

  /* ---------------- 유틸 ---------------- */
  const uid = () => 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const esc = (s) => String(s);
  // 고칠 때마다 수정 시각을 찍는다 — 기기끼리 맞출 때 어느 쪽이 새건지 가리는 기준
  const touch = (n) => { n.updatedAt = Date.now(); return n; };
  const revOf = (n) => Number(n.updatedAt) || Number(n.t) || 0;
  // 실제로 보이는 메모(삭제·보관 제외) — 디데이 방 전용 슬롯(ddayOnly)은 메모 방에 넣지 않는다
  const activeNotes = () => notes.filter((n) => !n.deleted && !n.archived && !n.ddayOnly);
  // 살아 있는 항목 전부(메모 + 디데이 슬롯)
  const liveNotes = () => notes.filter((n) => !n.deleted && !n.archived);
  const isSlot = (n) => !!n.ddayOnly;
  // 메모의 첨부 사진 목록 (여러 장 합치기 지원 — 예전 단일 img 형식도 읽음)
  const imagesOf = (n) => (Array.isArray(n.imgs) && n.imgs.length ? n.imgs : (n.img ? [n.img] : []));
  const imageIds = (n) => imagesOf(n).map((im) => im.id).filter(Boolean);

  function fmtTime(t) {
    const d = new Date(t);
    let h = d.getHours();
    const ap = h < 12 ? '오전' : '오후';
    h = h % 12 || 12;
    return `${ap} ${h}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  const WD = ['일', '월', '화', '수', '목', '금', '토'];
  function dayKey(t) {
    const d = new Date(t);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }
  function dayLabel(t) {
    const d = new Date(t);
    const now = new Date();
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(now) - day(d)) / 86400000);
    const wd = WD[d.getDay()];
    if (diff === 0) return `오늘 · ${d.getMonth() + 1}월 ${d.getDate()}일 (${wd})`;
    if (diff === 1) return `어제 · ${d.getMonth() + 1}월 ${d.getDate()}일 (${wd})`;
    if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}월 ${d.getDate()}일 (${wd})`;
    return `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 (${wd})`;
  }

  /* ---------------- 디데이 ---------------- */
  // 'YYYY-MM-DD' → 연·월·일. 없거나 이상한 값이면 null.
  function parseDday(s) {
    if (typeof s !== 'string') return null;
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    const utc = Date.UTC(y, mo - 1, d);
    const chk = new Date(utc);
    if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d) return null;
    return { y, mo, d, utc };
  }
  // 오늘 날짜의 자정을 UTC 기준 숫자로 — 양쪽 다 UTC로 재서 시간대·서머타임 때문에 하루 밀리지 않게 한다
  function todayStamp() {
    const now = new Date();
    return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  }
  function ddayInfo(s) {
    const p = parseDday(s);
    if (!p) return null;
    const diff = Math.round((p.utc - todayStamp()) / 86400000);
    return {
      y: p.y, mo: p.mo, d: p.d,
      diff,
      label: diff === 0 ? 'D-DAY' : (diff > 0 ? `D-${diff}` : `D+${-diff}`),
      short: `${p.mo}/${p.d}`,
    };
  }
  // '2026-12-03 (목)' 처럼 요일까지
  function weekdayOf(s) {
    const p = parseDday(s);
    return p ? WD[new Date(p.utc).getUTCDay()] : '';
  }
  function dateText(s) {
    const p = parseDday(s);
    if (!p) return '';
    return `${p.y}.${String(p.mo).padStart(2, '0')}.${String(p.d).padStart(2, '0')} (${weekdayOf(s)})`;
  }
  // 다가오는 일정 먼저(D-DAY → D-1 …), 지난 일정은 최근 것부터 뒤로
  function ddayOrder(a, b) {
    if (!a) return b ? 1 : 0;
    if (!b) return -1;
    if ((a.diff >= 0) !== (b.diff >= 0)) return a.diff >= 0 ? -1 : 1;
    return a.diff >= 0 ? a.diff - b.diff : b.diff - a.diff;
  }
  function ddayLive() {
    return notes.filter((n) => !n.deleted && !n.archived && ddayInfo(n.dday));
  }
  const ddayClass = (info) => {
    if (!info) return '';
    if (info.diff === 0) return 'today';
    if (info.diff > 0) return info.diff <= 3 ? 'soon' : 'future';
    return 'past';
  };
  // 배너에 쓸 가장 가까운 일정 (다가오는 게 없으면 가장 최근 지난 일정)
  function ddayBannerData() {
    const live = ddayLive();
    if (!live.length) return null;
    const rows = live.map((n) => ({ n, info: ddayInfo(n.dday) })).sort((a, b) => ddayOrder(a.info, b.info));
    return {
      note: rows[0].n,
      info: rows[0].info,
      extra: live.length - 1,
      sig: live.map((n) => `${n.id}:${n.dday}`).sort().join('|'),
    };
  }
  // 메모 본문 첫 줄을 배너·제목용 한 줄로
  function noteTitle(n) {
    const lines = String(n.text || '')
      .split('\n')
      .map((l) => l.replace(TODO_RE, '$2').replace(BULLET_RE, '').replace(URL_RE, '').replace(TAG_RE, '').trim())
      .filter(Boolean);
    let t = (lines[0] || '').replace(/\s+/g, ' ').trim();
    if (!t) t = imagesOf(n).length ? '사진 메모' : '메모';
    const chars = Array.from(t);
    if (chars.length > 20) t = chars.slice(0, 20).join('') + '…';
    return t;
  }

  const URL_RE = /https?:\/\/[^\s<>"'`]+|www\.[^\s<>"'`]+/gi;
  const TAG_RE = /#[0-9A-Za-z가-힣_]{1,30}/g;
  const TODO_RE = /^\s*(?:[-*]\s*)?\[( |x|X)\]\s?(.*)$/;
  const BULLET_RE = /^\s*(?:[-*•]|\d+[.)])\s+/;

  // 여러 줄 글을 '줄마다 네모'가 붙는 할일 목록으로 바꾼다.
  // 이미 할일인 줄은 체크 상태 그대로 두고, 빈 줄은 목록에서 뺀다.
  function toTodoText(text) {
    const out = [];
    String(text).replace(/\s+$/, '').split('\n').forEach((raw) => {
      const line = raw.replace(/\s+$/, '');
      if (!line.trim()) return;
      if (TODO_RE.test(line)) {
        const tm = line.match(TODO_RE);
        if (!tm[2].trim()) return; // 글자 없는 빈 네모는 버린다
        out.push(line.replace(/^\s+/, ''));
        return;
      }
      const body = line.replace(BULLET_RE, '').trim();
      out.push('- [ ] ' + (body || line.trim()));
    });
    return out.join('\n');
  }

  function tagsOf(text) {
    const out = [];
    (text.match(TAG_RE) || []).forEach((m) => {
      const t = m.slice(1);
      if (t && !out.includes(t)) out.push(t);
    });
    return out;
  }
  function urlsOf(text) { return text.match(URL_RE) || []; }
  function hasOpenTodo(text) {
    return text.split('\n').some((l) => { const m = l.match(TODO_RE); return m && m[1] === ' ' && m[2].trim(); });
  }
  function normalizeUrl(u) { return /^www\./i.test(u) ? 'https://' + u : u; }
  function hostOf(u) {
    try { return new URL(normalizeUrl(u)).hostname.replace(/^www\./, ''); } catch (e) { return 'link'; }
  }
  function iconOf(host) {
    const h = host.toLowerCase();
    if (h.includes('youtube') || h === 'youtu.be') return '▶️';
    if (h.includes('instagram')) return '📸';
    if (h.includes('threads')) return '🧵';
    if (h.includes('tiktok')) return '🎵';
    if (h.includes('coupang')) return '🛒';
    if (h.includes('github')) return '🐙';
    if (h.includes('notion')) return '📄';
    if (h.includes('naver')) return '🟢';
    if (h.includes('kakao')) return '💛';
    if (h.includes('google')) return '🔎';
    if (h.includes('open.kakao')) return '💬';
    return '🔗';
  }
  function linkLabel(u) {
    try {
      const url = new URL(normalizeUrl(u));
      const p = decodeURIComponent(url.pathname + url.search);
      return p === '/' ? url.hostname : p.slice(0, 80);
    } catch (e) { return u; }
  }

  /* ---------------- 디데이 방 (슬롯 카드) ---------------- */
  // 슬롯에 보여 줄 한 줄 제목
  const slotTitleText = (n) => {
    const first = String(n.text || '').split('\n').map((l) => l.trim()).filter(Boolean)[0] || '';
    const chars = Array.from(first);
    if (chars.length > 60) return chars.slice(0, 60).join('') + '…';
    return first || '디데이';
  };

  // 디데이 방에 세울 슬롯 — 검색어에 맞는 것만, 다가오는 순서
  function ddaySlots() {
    const ts = terms();
    return ddayLive()
      .filter((n) => !ts.length || ts.every((t) => String(n.text || '').toLowerCase().includes(t)))
      .map((n) => ({ n, info: ddayInfo(n.dday) }))
      .sort((a, b) => ddayOrder(a.info, b.info));
  }

  function slotHeadEl(group, count) {
    const h = document.createElement('div');
    h.className = 'slothead ' + group;
    const t = document.createElement('span');
    t.className = 'sh-t';
    t.textContent = group === 'up' ? '다가오는 디데이' : '지난 일정';
    const n = document.createElement('span');
    n.className = 'sh-n';
    n.textContent = count;
    const line = document.createElement('span');
    line.className = 'sh-line';
    h.append(t, n, line);
    return h;
  }

  function slotActEl(label, fn, cls, title) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'slot-act' + (cls ? ' ' + cls : '');
    b.textContent = label;
    if (title) b.title = title;
    b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
    return b;
  }

  // 슬롯 카드 한 장 — 왼쪽에 큰 D-day 숫자, 오른쪽에 이름·날짜·동작
  function slotEl(n, info, ts) {
    const card = document.createElement('div');
    card.className = 'slot ' + ddayClass(info);
    card.dataset.id = n.id;
    card.dataset.dday = n.dday;

    const left = document.createElement('button');
    left.type = 'button';
    left.className = 'slot-left';
    left.title = '날짜 바꾸기';
    left.setAttribute('aria-label', `${info.label} · 날짜 바꾸기`);
    const big = document.createElement('span');
    big.className = 'slot-d' + (info.label.length > 4 ? ' long' : '');
    big.textContent = info.label;
    const small = document.createElement('span');
    small.className = 'slot-md';
    small.textContent = `${String(info.mo).padStart(2, '0')}.${String(info.d).padStart(2, '0')}`;
    left.append(big, small);
    left.addEventListener('click', (e) => { e.stopPropagation(); openDdayPicker(n.id); });

    const body = document.createElement('div');
    body.className = 'slot-body';

    const title = document.createElement('button');
    title.type = 'button';
    title.className = 'slot-title';
    title.textContent = slotTitleText(n);
    highlight(title, ts);
    if (isSlot(n)) {
      title.title = '눌러서 이름 고치기';
      title.addEventListener('click', (e) => { e.stopPropagation(); startSlotRename(card, n); });
    } else {
      title.title = '눌러서 원본 메모 열기';
      title.addEventListener('click', (e) => { e.stopPropagation(); openMemo(n.id); });
    }

    const sub = document.createElement('div');
    sub.className = 'slot-date';
    const dt = document.createElement('span');
    dt.textContent = dateText(n.dday);
    sub.appendChild(dt);
    if (!isSlot(n)) {
      const src = document.createElement('span');
      src.className = 'src';
      src.textContent = '💬 메모';
      src.title = '메모에 디데이를 붙인 일정';
      sub.appendChild(src);
    }

    const acts = document.createElement('div');
    acts.className = 'slot-acts';
    acts.appendChild(slotActEl('📅 날짜', () => openDdayPicker(n.id)));
    if (isSlot(n)) {
      acts.append(
        slotActEl('✓ 완료', () => toggleArchive(n.id), null, '보관함으로 옮기기'),
        slotActEl('삭제', () => deleteNote(n.id), 'warn'),
      );
    } else {
      acts.append(
        slotActEl('메모 열기', () => openMemo(n.id), null, '원본 메모로 이동'),
        slotActEl('빼기', () => clearDday(n.id), null, '디데이만 떼기'),
      );
    }

    body.append(title, sub, acts);
    card.append(left, body);
    return card;
  }

  // 슬롯 이름을 그 자리에서 고친다 (디데이 방에서 만든 슬롯만)
  function startSlotRename(card, n) {
    if (card.querySelector('.slot-title-input')) return;
    const title = card.querySelector('.slot-title');
    if (!title) return;
    const inp = document.createElement('input');
    inp.className = 'slot-title-input';
    inp.type = 'text';
    inp.value = n.text || '';
    inp.maxLength = 200;
    inp.setAttribute('aria-label', '디데이 이름');
    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      const v = inp.value.trim();
      if (save && v && v !== n.text) {
        n.text = v;
        n.edited = true;
        touch(n);
        persist();
        showToast('이름을 고쳤어요');
      }
      render();
    };
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    inp.addEventListener('blur', () => finish(true));
    title.replaceWith(inp);
    inp.focus();
    inp.select();
  }

  // 디데이 방 위쪽의 '새 디데이 추가' 슬롯
  function adderEl() {
    const wrap = document.createElement('div');
    wrap.className = 'slotnew' + (slotAddOpen ? ' open' : '');

    if (!slotAddOpen) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'slotnew-btn';
      const plus = document.createElement('span');
      plus.className = 'plus';
      plus.textContent = '＋';
      const lb = document.createElement('span');
      lb.textContent = '새 디데이 추가';
      b.append(plus, lb);
      b.addEventListener('click', () => { slotAddOpen = true; render(); });
      wrap.appendChild(b);
      return wrap;
    }

    const inp = document.createElement('input');
    inp.className = 'slotnew-title';
    inp.type = 'text';
    inp.placeholder = '무슨 일인가요? (예: 치과 예약)';
    inp.maxLength = 120;
    inp.value = slotDraft.text;
    inp.setAttribute('aria-label', '디데이 이름');
    inp.addEventListener('input', () => { slotDraft.text = inp.value; });

    const dateRow = document.createElement('div');
    dateRow.className = 'slotnew-row';
    const date = document.createElement('input');
    date.type = 'date';
    date.className = 'slotnew-date';
    date.value = slotDraft.date || '';
    date.setAttribute('aria-label', '디데이 날짜');
    date.addEventListener('change', () => { slotDraft.date = date.value || ''; });
    dateRow.appendChild(date);

    const btns = document.createElement('div');
    btns.className = 'slotnew-row';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'slotnew-cancel';
    cancel.textContent = '취소';
    cancel.addEventListener('click', () => {
      slotAddOpen = false;
      slotDraft = { text: '', date: '' };
      render();
    });
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'slotnew-add';
    add.textContent = '슬롯 추가';
    add.addEventListener('click', () => {
      const text = String(slotDraft.text || inp.value || '').trim();
      const day = slotDraft.date || date.value || '';
      if (!text) { showToast('이름을 먼저 적어 주세요'); inp.focus(); return; }
      if (!ddayInfo(day)) {
        showToast('날짜를 골라 주세요');
        try { date.focus(); if (typeof date.showPicker === 'function') date.showPicker(); } catch (e) { /* ignore */ }
        return;
      }
      addDdaySlot(text, day);
    });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); add.click(); } });
    btns.append(cancel, add);
    wrap.append(inp, dateRow, btns);
    requestAnimationFrame(() => { try { inp.focus({ preventScroll: true }); } catch (e) { inp.focus(); } });
    return wrap;
  }

  // 디데이 방에서 바로 슬롯 하나 추가 — 메모 방에는 안 뜨고, 백업·동기화에는 함께 들어간다
  function addDdaySlot(text, date) {
    const info = ddayInfo(date);
    if (!info) return;
    const n = {
      id: uid(),
      t: Date.now(),
      text: String(text).replace(/\s+$/, ''),
      pinned: false,
      deleted: false,
      dday: date,
      ddayOnly: true,
    };
    n.updatedAt = n.t;
    notes.push(n);
    slotAddOpen = false;
    slotDraft = { text: '', date: '' };
    persist();
    render();
    focusSlot(n.id);
    showToast(`📅 ${info.label} · ${dateText(date)}`, '실행취소', () => {
      notes = notes.filter((x) => x.id !== n.id);
      persist();
      render();
    }, 6000);
  }

  function focusSlot(id) {
    requestAnimationFrame(() => {
      const el = listEl.querySelector(`.slot[data-id="${id}"]`);
      if (!el) return;
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 1900);
    });
  }

  // 원본 메모로 — 메모 방으로 돌아가 그 메모를 보여 준다
  function openMemo(id) {
    room = 'memo';
    prefs.room = 'memo';
    trashView = false;
    if (selectMode) { selectMode = false; selected.clear(); }
    query = '';
    qEl.value = '';
    $('#qclear').hidden = true;
    activeTag = '';
    filter = 'all';
    persist();
    render();
    focusNote(id);
  }

  // 디데이 방으로 — 필요하면 그 슬롯으로 스크롤
  function openDdayRoom(focusId) {
    room = 'dday';
    prefs.room = 'dday';
    trashView = false;
    if (editId) cancelEdit();
    if (selectMode) { selectMode = false; selected.clear(); }
    query = '';
    qEl.value = '';
    $('#qclear').hidden = true;
    activeTag = '';
    filter = 'all';
    persist();
    render();
    if (focusId) focusSlot(focusId);
    else listEl.scrollTop = 0;
  }

  function setRoom(next) {
    if (next === room) return;
    if (next === 'dday') { openDdayRoom(null); return; }
    room = 'memo';
    prefs.room = 'memo';
    slotAddOpen = false;
    slotDraft = { text: '', date: '' };
    if (editId) cancelEdit();
    if (selectMode) { selectMode = false; selected.clear(); }
    trashView = false;
    query = '';
    qEl.value = '';
    $('#qclear').hidden = true;
    activeTag = '';
    persist();
    render();
    listEl.scrollTop = 0;
  }

  function renderRoomTabs() {
    const memoN = activeNotes().length;
    const ddayN = ddayLive().length;
    $('#cntMemo').textContent = memoN;
    $('#cntDday').textContent = ddayN;
    $$('.roomtab').forEach((el) => {
      const on = el.dataset.room === room;
      el.classList.toggle('on', on);
      el.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $('#totalBadge').hidden = room === 'dday';
  }

  function renderDdayRoom() {
    listEl.appendChild(adderEl());
    const rows = ddaySlots();

    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      if (query.trim()) {
        empty.innerHTML =
          '<div class="big">🔍</div><b>찾는 디데이가 없어요</b>' +
          `<small>"${escapeHtml(query)}"에 맞는 슬롯이 없습니다.</small>`;
      } else {
        empty.innerHTML =
          '<div class="big">📅</div><b>아직 디데이가 없어요</b>' +
          '<small>위의 <b>＋ 새 디데이 추가</b>를 눌러<br>이름과 날짜만 고르면 슬롯이 생깁니다.</small>';
      }
      listEl.appendChild(empty);
      updateQcount(0, ddayLive().length);
      return;
    }

    let grp = null;
    let upN = 0, pastN = 0;
    rows.forEach((r) => { if (r.info.diff >= 0) upN++; else pastN++; });
    rows.forEach(({ n, info }) => {
      const g = info.diff >= 0 ? 'up' : 'past';
      if (g !== grp) {
        grp = g;
        listEl.appendChild(slotHeadEl(g, g === 'up' ? upN : pastN));
      }
      listEl.appendChild(slotEl(n, info, terms()));
    });
    updateQcount(rows.length, ddayLive().length);
  }

  /* ---------------- 검색 ---------------- */
  function terms() {
    return query.trim().toLowerCase().split(/\s+/).filter(Boolean).map((t) => t.replace(/^#/, ''));
  }
  function matches(n) {
    const ts = terms();
    if (!ts.length) return true;
    const hay = (n.text + ' ' + tagsOf(n.text).join(' ')).toLowerCase();
    return ts.every((t) => hay.includes(t));
  }
  function inFilter(n) {
    if (trashView) return !!n.deleted;
    if (n.deleted) return false;
    if (n.ddayOnly) return false; // 디데이 방 전용 슬롯은 메모 방에 넣지 않는다
    if (filter === 'archive') return !!n.archived;
    if (n.archived) return false;
    if (filter === 'pin') return !!n.pinned;
    if (filter === 'dday') return !!ddayInfo(n.dday);
    if (filter === 'link') return urlsOf(n.text).length > 0;
    if (filter === 'img') return imagesOf(n).length > 0;
    if (filter === 'todo') return hasOpenTodo(n.text);
    return true;
  }
  function pass(n) {
    if (!inFilter(n)) return false;
    if (activeTag && !tagsOf(n.text).some((t) => t.toLowerCase() === activeTag.toLowerCase())) return false;
    return matches(n);
  }

  /* ---------------- 렌더 ---------------- */
  function highlight(root, ts) {
    if (!ts.length) return;
    const pats = ts.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean);
    if (!pats.length) return;
    const scanRe = new RegExp('(' + pats.join('|') + ')', 'gi');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    const targets = [];
    let node;
    while ((node = walker.nextNode())) {
      if (node.parentElement && node.parentElement.closest('mark')) continue;
      scanRe.lastIndex = 0;
      if (scanRe.test(node.nodeValue)) targets.push(node);
    }
    targets.forEach((tn) => {
      const text = tn.nodeValue;
      const frag = document.createDocumentFragment();
      let last = 0, m;
      scanRe.lastIndex = 0;
      while ((m = scanRe.exec(text))) {
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        const low = m[0].toLowerCase();
        let idx = pats.findIndex((p) => p.toLowerCase() === low);
        if (idx < 0) idx = 0;
        const mark = document.createElement('mark');
        mark.className = 'hl' + (idx % 4);
        mark.textContent = m[0];
        frag.appendChild(mark);
        last = m.index + m[0].length;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      tn.replaceWith(frag);
    });
  }

  function inlineNodes(text) {
    const frag = document.createDocumentFragment();
    const re = new RegExp(`${URL_RE.source}|${TAG_RE.source}`, 'gi');
    let last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      const tok = m[0];
      if (tok[0] === '#') {
        const b = document.createElement('button');
        b.className = 'tagchip';
        b.type = 'button';
        b.textContent = tok;
        b.title = tok + ' 태그만 보기';
        b.addEventListener('click', (e) => { e.stopPropagation(); setTag(tok.slice(1)); });
        frag.appendChild(b);
      } else {
        const a = document.createElement('a');
        a.href = normalizeUrl(tok);
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = tok;
        frag.appendChild(a);
      }
      last = m.index + tok.length;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    return frag;
  }

  function bodyEl(n, ts) {
    const body = document.createElement('div');
    body.className = 'txt';
    const lines = n.text.split('\n');
    let buf = [];
    // 줄바꿈을 입력한 그대로 (빈 줄 포함) 보여 주기 위해 한 덩어리는 pre-wrap 으로 렌더
    const flush = () => {
      if (!buf.length) return;
      const p = document.createElement('p');
      p.appendChild(inlineNodes(buf.join('\n')));
      body.appendChild(p);
      buf = [];
    };
    lines.forEach((line, lineIdx) => {
      const tm = line.match(TODO_RE);
      if (tm) {
        // 글자 없는 빈 네모는 그리지 않는다 (예전에 밑에 덩그러니 남던 빈 체크박스)
        if (!tm[2].trim()) return;
        flush();
        const row = document.createElement('label');
        row.className = 'todo' + (tm[1] === ' ' ? '' : ' done');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = tm[1] !== ' ';
        cb.addEventListener('change', () => toggleTodo(n.id, lineIdx, cb.checked));
        const span = document.createElement('span');
        span.className = 'tlabel';
        span.appendChild(inlineNodes(tm[2]));
        row.appendChild(cb);
        row.appendChild(span);
        body.appendChild(row);
        return;
      }
      buf.push(line);
    });
    flush();
    if (!body.childNodes.length) body.appendChild(document.createElement('p'));
    highlight(body, ts);
    return body;
  }

  function thumbEl(im, noteId) {
    const wrap = document.createElement('div');
    wrap.className = 'thumb';
    const img = document.createElement('img');
    img.alt = '첨부 사진';
    img.loading = 'lazy';
    const cached = imageCache.get(im.id) || im.data;
    if (cached) img.src = cached;
    else {
      img.style.minHeight = '110px';
      img.style.background = 'var(--line)';
      Store.getImage(im.id).then((d) => { if (d) img.src = d; });
    }
    img.addEventListener('click', (e) => {
      e.stopPropagation();
      if (selectMode) { toggleSelect(noteId); return; }
      openLightbox(img.src);
    });
    wrap.appendChild(img);
    return wrap;
  }

  function linkCardEl(u) {
    const host = hostOf(u);
    const a = document.createElement('a');
    a.className = 'linkcard';
    a.href = normalizeUrl(u);
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.innerHTML = '';
    const ic = document.createElement('div');
    ic.className = 'ic';
    ic.textContent = iconOf(host);
    const info = document.createElement('div');
    info.className = 'lcinfo';
    const h = document.createElement('div');
    h.className = 'lchost';
    h.textContent = host;
    const p = document.createElement('div');
    p.className = 'lcpath';
    p.textContent = linkLabel(u);
    info.append(h, p);
    a.append(ic, info);
    return a;
  }

  function ddayBadgeEl(n) {
    const info = ddayInfo(n.dday);
    if (!info) return null;
    const canEdit = !trashView && !selectMode;
    const b = document.createElement(canEdit ? 'button' : 'span');
    b.className = 'ddaybadge ' + ddayClass(info);
    const d = document.createElement('span');
    d.className = 'db-d';
    d.textContent = `📅 ${info.label}`;
    const m = document.createElement('span');
    m.className = 'db-m';
    m.textContent = info.short;
    b.append(d, m);
    if (canEdit) {
      b.type = 'button';
      b.title = '디데이 날짜 바꾸기';
      b.addEventListener('click', (e) => { e.stopPropagation(); openDdayPicker(n.id); });
    }
    return b;
  }

  function toolsEl(n) {
    const tools = document.createElement('div');
    tools.className = 'tools';
    const mk = (label, fn, cls, title) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      if (cls) b.className = cls;
      if (title) b.title = title;
      b.addEventListener('click', (e) => { e.stopPropagation(); fn(); });
      return b;
    };
    if (trashView) {
      tools.append(
        mk('↩ 복원', () => restoreNote(n.id)),
        mk('🗑 완전삭제', () => purgeNote(n.id), 'danger'),
      );
      return tools;
    }
    const acts = document.createElement('div');
    acts.className = 'acts';
    const dd = ddayInfo(n.dday);
    const items = [
      mk(n.pinned ? '고정해제' : '📌 고정', () => togglePin(n.id)),
      mk(dd ? `📅 ${dd.label}` : '📅 디데이', () => openDdayPicker(n.id), null, dd ? '디데이 날짜 바꾸기' : '디데이 날짜 정하기'),
      dd ? mk('📅 빼기', () => clearDday(n.id), null, '디데이 빼기') : null,
      mk('☑️ 할일', () => convertNoteToTodo(n.id), null, '줄마다 체크박스로 바꾸기'),
      n.archived
        ? mk('📤 보관 해제', () => toggleArchive(n.id), null, '다시 메모 목록으로')
        : mk('📦 보관함으로', () => toggleArchive(n.id), null, '목록에서 치우기'),
      mk('수정', () => startEdit(n.id)),
      mk('삭제', () => deleteNote(n.id), 'danger'),
    ].filter(Boolean);
    acts.append(...items);
    tools.append(
      mk('복사', () => copyText(n.text), null, '한 번에 복사'),
      mk('⋯', () => tools.classList.toggle('open'), 'more', '고정·수정·삭제'),
      acts,
    );
    return tools;
  }

  function msgEl(n, ts) {
    const wrap = document.createElement('div');
    wrap.className = 'msg';
    wrap.dataset.id = n.id;

    if (selectMode) {
      wrap.classList.add('selmode');
      if (selected.has(n.id)) wrap.classList.add('selected');
      const box = document.createElement('button');
      box.type = 'button';
      box.className = 'selbox';
      box.textContent = selected.has(n.id) ? '✓' : '';
      box.setAttribute('aria-label', '이 메모 선택');
      box.addEventListener('click', (e) => { e.stopPropagation(); toggleSelect(n.id); });
      wrap.appendChild(box);
    }

    const bubbleWrap = document.createElement('div');
    bubbleWrap.className = 'bubblewrap';

    const bubble = document.createElement('div');
    bubble.className = 'bubble' + (n.pinned && !trashView ? ' pinned' : '');
    const badge = ddayBadgeEl(n);
    if (badge) bubble.appendChild(badge);
    bubble.appendChild(bodyEl(n, ts));
    const urls = urlsOf(n.text);
    if (urls.length) bubble.appendChild(linkCardEl(urls[0]));
    const imgs = imagesOf(n);
    if (imgs.length) {
      const gal = document.createElement('div');
      gal.className = 'imgrid' + (imgs.length > 1 ? ' multi' : '');
      imgs.forEach((im) => gal.appendChild(thumbEl(im, n.id)));
      bubble.appendChild(gal);
    }
    bubbleWrap.appendChild(bubble);
    if (!selectMode) bubbleWrap.appendChild(toolsEl(n));

    const time = document.createElement('div');
    time.className = 'time';
    const t1 = document.createElement('span');
    t1.textContent = fmtTime(n.t);
    time.appendChild(t1);
    const flags = document.createElement('span');
    flags.className = 'flags';
    const fl = [];
    if (n.pinned && !trashView) fl.push('📌');
    if (n.archived) fl.push('📦');
    if (n.merged) fl.push('🧩');
    if (n.edited) fl.push('수정됨');
    if (trashView) fl.push('🗑');
    flags.textContent = fl.join(' ');
    if (fl.length) time.appendChild(flags);

    wrap.append(time, bubbleWrap);
    wrap.addEventListener('click', (e) => {
      if (selectMode) {
        // 선택 모드에서는 카드 어디를 눌러도 선택 (사진·할일도 포함)
        if (e.target.closest('button,a')) return;
        toggleSelect(n.id);
        return;
      }
      if (e.target.closest('a,button,input,label,img')) return;
      const t = wrap.querySelector('.tools');
      if (t) t.classList.toggle('open');
    });
    return wrap;
  }

  function chipDefs() {
    const live = activeNotes();
    const filed = notes.filter((n) => !n.deleted && n.archived).length;
    const defs = [
      { id: 'all', label: '전체', n: live.length },
      { id: 'pin', label: '📌 고정', n: live.filter((x) => x.pinned).length },
      { id: 'link', label: '🔗 링크', n: live.filter((x) => urlsOf(x.text).length).length },
      { id: 'img', label: '🖼️ 사진', n: live.filter((x) => imagesOf(x).length).length },
      { id: 'todo', label: '☑️ 할일', n: live.filter((x) => hasOpenTodo(x.text)).length },
    ];
    // 보관한 메모가 있을 때만 (보고 있는 중이면 무조건) 칩을 보여 준다
    if (filed || filter === 'archive') defs.push({ id: 'archive', label: '📦 보관함', n: filed });
    return defs;
  }

  function renderChips() {
    chipsEl.innerHTML = '';
    if (trashView) {
      const c = document.createElement('button');
      c.className = 'chip on';
      c.textContent = '🗑 휴지통';
      c.addEventListener('click', () => { trashView = false; render(); });
      const back = document.createElement('button');
      back.className = 'chip';
      back.textContent = '← 메모로 돌아가기';
      back.addEventListener('click', () => { trashView = false; render(); });
      chipsEl.append(c, back);
      return;
    }
    chipDefs().forEach((d) => {
      const b = document.createElement('button');
      b.className = 'chip' + (filter === d.id ? ' on' : '');
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', filter === d.id ? 'true' : 'false');
      b.innerHTML = `${d.label} <span class="n">${d.n}</span>`;
      b.addEventListener('click', () => { filter = d.id; render(); listEl.scrollTop = 0; });
      chipsEl.appendChild(b);
    });
    if (activeTag) {
      const b = document.createElement('button');
      b.className = 'chip on';
      b.textContent = `#${activeTag} ✕`;
      b.addEventListener('click', () => setTag(''));
      chipsEl.appendChild(b);
    }
    if (notes.some((n) => n.deleted)) {
      const b = document.createElement('button');
      b.className = 'chip';
      b.textContent = `🗑 휴지통 ${notes.filter((n) => n.deleted).length}`;
      b.addEventListener('click', () => { trashView = true; editId = null; render(); });
      chipsEl.appendChild(b);
    }
  }

  function renderBanner() {
    const el = $('#ddayBanner');
    const data = (trashView || room === 'dday') ? null : ddayBannerData();
    if (!data || (prefs.ddayBannerOff && prefs.ddayBannerOff === data.sig)) { el.hidden = true; return; }
    el.className = 'ddaybanner ' + ddayClass(data.info);
    el.dataset.noteId = data.note.id;
    el.textContent = '';
    const d = document.createElement('b');
    d.className = 'db-dday';
    d.textContent = `📅 ${data.info.label}`;
    const t = document.createElement('span');
    t.className = 'db-title';
    t.textContent = noteTitle(data.note);
    const dt = document.createElement('span');
    dt.className = 'db-date';
    dt.textContent = data.info.short;
    el.append(d, t, dt);
    if (data.extra > 0) {
      const m = document.createElement('span');
      m.className = 'db-more';
      m.textContent = '+' + data.extra;
      el.append(m);
    }
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'dbx';
    x.textContent = '✕';
    x.setAttribute('aria-label', '디데이 배너 접기');
    x.addEventListener('click', (e) => {
      e.stopPropagation();
      prefs.ddayBannerOff = data.sig;
      persist();
      renderBanner();
      showToast('배너를 접었어요 · 디데이를 새로 넣으면 다시 떠요');
    });
    el.append(x);
    el.hidden = false;
  }

  function bannerStateText() {
    const data = ddayBannerData();
    if (!data) return '디데이 메모를 넣으면 여기에 떠요';
    return prefs.ddayBannerOff && prefs.ddayBannerOff === data.sig
      ? '접힘 — 눌러서 다시 표시'
      : '가장 가까운 디데이를 상단에 표시';
  }

  function render() {
    if (room === 'dday') trashView = false;
    if (trashView && selectMode) { selectMode = false; selected.clear(); }
    const isDday = room === 'dday';
    const ts = terms();
    const scroller = listEl;
    const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
    const keepTop = scroller.scrollTop;

    listEl.innerHTML = '';
    listEl.classList.toggle('slots', isDday);
    chipsEl.hidden = isDday;
    renderRoomTabs();
    if (!isDday) renderChips();
    renderBanner();
    renderBackupBanner();
    $('#totalBadge').textContent = activeNotes().length;
    $('#btnMerge').hidden = trashView || isDday;

    if (isDday) {
      composerVisible(false);
      $('#jumpBottom').hidden = true;
      renderDdayRoom();
      return;
    }

    composerVisible(!trashView);
    updateMergeBar();

    const shown = notes.filter(pass);

    if (!shown.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      if (!notes.some((n) => !n.deleted)) {
        empty.innerHTML =
          '<div class="big">💬</div><b>첫 메모를 남겨 보세요</b>' +
          '<small>아래 입력창에 톡 치고 전송 버튼 — 날짜·시간이 찍혀서 쌓입니다.</small>' +
          '<div class="tips"><span>#태그 로 묶고, 태그를 눌러 바로 필터</span>' +
          '<span>- [ ] 장보기 처럼 쓰면 체크리스트</span>' +
          '<span>폰은 Enter로 줄바꿈 · 전송은 보내기 버튼</span>' +
          '<span>링크는 자동으로 카드가 되고, 🖼️ 로 사진 첨부</span></div>';
      } else if (trashView) {
        empty.innerHTML = '<div class="big">🗑️</div><b>휴지통이 비어 있어요</b>';
      } else if (filter === 'archive') {
        empty.innerHTML =
          '<div class="big">📦</div><b>보관함이 비어 있어요</b>' +
          '<small>메모 카드의 ⋯ 를 누르고 「📦 보관함으로」를 고르면, 다 쓴 메모를 목록에서 치워 둘 수 있어요.</small>';
      } else if (filter === 'dday' && !query.trim() && !activeTag) {
        empty.innerHTML =
          '<div class="big">📅</div><b>디데이 메모가 없어요</b>' +
          '<small>위쪽 📅 디데이 방에서 슬롯을 바로 만들 수 있어요.</small>';
      } else if (filter === 'all' && !query.trim() && !activeTag) {
        // 디데이 방에서 만든 슬롯만 있으면 '모두 보관함에 치웠어요'라고 하지 않는다
        const slotsOnly = notes.some((n) => !n.deleted && !n.archived && n.ddayOnly);
        if (slotsOnly) {
          empty.innerHTML =
            '<div class="big">📅</div><b>메모 방은 비어 있어요</b>' +
            '<small>디데이는 <b>📅 디데이</b> 방에서 슬롯으로 보고 있어요.</small>';
          const go = document.createElement('button');
          go.className = 'chip on';
          go.style.marginTop = '8px';
          go.textContent = '📅 디데이 방 열기';
          go.addEventListener('click', () => openDdayRoom(null));
          empty.appendChild(go);
        } else {
          empty.innerHTML =
            '<div class="big">📦</div><b>메모를 모두 보관함에 치웠어요</b>' +
            '<small>위쪽 📦 보관함 칩에서 다시 꺼낼 수 있어요.</small>';
        }
      } else {
        empty.innerHTML =
          '<div class="big">🔍</div><b>검색 결과가 없어요</b>' +
          `<small>${query ? `"${escapeHtml(query)}"` : '이 필터'}에 맞는 메모가 없습니다.</small>`;
        const reset = document.createElement('button');
        reset.className = 'chip on';
        reset.style.marginTop = '8px';
        reset.textContent = '필터 초기화';
        reset.addEventListener('click', () => { query = ''; qEl.value = ''; filter = 'all'; activeTag = ''; render(); });
        empty.appendChild(reset);
      }
      listEl.appendChild(empty);
      updateQcount(0, shown.length);
      return;
    }

    if (trashView) {
      shown.sort((a, b) => (b.delAt || 0) - (a.delAt || 0));
      shown.forEach((n) => listEl.appendChild(msgEl(n, ts)));
      updateQcount(shown.length, shown.length);
      return;
    }

    if (filter === 'archive') {
      // 최근에 치운 것부터
      const rows = shown.slice().sort((a, b) => (b.archivedAt || b.t) - (a.archivedAt || a.t));
      const head = document.createElement('div');
      head.className = 'sectionhead';
      head.textContent = `📦 보관한 메모 ${rows.length}개`;
      listEl.appendChild(head);
      rows.forEach((n) => listEl.appendChild(msgEl(n, ts)));
      // 보관함에서는 검색할 때만 개수를 보여 준다 (필터 자체가 '보관함'이라 늘 1/1 이 되는 걸 막음)
      if (query.trim() || activeTag) updateQcount(shown.length, notes.filter((n) => !n.deleted && n.archived).length);
      else qcountEl.textContent = '';
      requestAnimationFrame(() => { scroller.scrollTop = keepTop; });
      return;
    }

    if (filter === 'dday' && !activeTag) {
      // 다가오는 순서로 한 줄로 — 다가오는 일정과 지난 일정을 머리말로 나눈다
      const rows = shown.map((n) => ({ n, info: ddayInfo(n.dday) })).sort((a, b) => ddayOrder(a.info, b.info));
      let grp = null;
      rows.forEach((row) => {
        const g = row.info && row.info.diff >= 0 ? 'up' : 'past';
        if (g !== grp) {
          grp = g;
          const head = document.createElement('div');
          head.className = 'sectionhead';
          head.textContent = g === 'up' ? '📅 다가오는' : '📅 지난 일정';
          listEl.appendChild(head);
        }
        listEl.appendChild(msgEl(row.n, ts));
      });
      updateQcount(shown.length, activeNotes().length);
      requestAnimationFrame(() => { scroller.scrollTop = keepTop; });
      return;
    }

    const pinned = shown.filter((n) => n.pinned).sort((a, b) => b.t - a.t);
    const rest = shown.filter((n) => !n.pinned).sort((a, b) => a.t - b.t);

    if (pinned.length) {
      const head = document.createElement('div');
      head.className = 'sectionhead';
      head.textContent = '📌 고정한 메모';
      listEl.appendChild(head);
      pinned.forEach((n) => listEl.appendChild(msgEl(n, ts)));
    }

    let lastDay = null;
    rest.forEach((n) => {
      const k = dayKey(n.t);
      if (k !== lastDay) {
        lastDay = k;
        const sep = document.createElement('div');
        sep.className = 'daysep';
        sep.textContent = dayLabel(n.t);
        listEl.appendChild(sep);
      }
      listEl.appendChild(msgEl(n, ts));
    });

    updateQcount(shown.length, activeNotes().length);

    if (atBottom || shown.length === 1) requestAnimationFrame(() => { scroller.scrollTop = scroller.scrollHeight; });
    else requestAnimationFrame(() => { scroller.scrollTop = keepTop; });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function updateQcount(shownN, total) {
    const active = query.trim() || filter !== 'all' || activeTag;
    if (!active) { qcountEl.textContent = ''; return; }
    qcountEl.textContent = filter === 'all' && query.trim() && !activeTag
      ? `${shownN}개 일치`
      : `${shownN}개 / ${total}`;
  }

  function composerVisible(v) {
    $('#composer').hidden = !v;
  }

  /* ---------------- 동작 ---------------- */
  function setTag(tag) {
    activeTag = activeTag === tag ? '' : tag;
    if (activeTag) { filter = 'all'; }
    render();
    listEl.scrollTop = 0;
  }

  /* ---------------- 선택 모드 · 메모 합치기 ---------------- */
  function updateMergeBar() {
    const bar = $('#mergebar');
    const btn = $('#btnMerge');
    if (!bar || !btn) return;
    bar.hidden = !selectMode;
    const n = selected.size;
    $('#mergeCount').textContent = n ? `${n}개 선택` : '0개 선택';
    const go = $('#mergeGo');
    go.disabled = n < 2;
    go.textContent = n ? `선택한 ${n}개 합치기` : '선택한 0개 합치기';
    btn.classList.toggle('on', selectMode);
    const label = selectMode ? '취소' : '합치기';
    btn.innerHTML = `<span class="mi">${selectMode ? '✕' : '⇅'}</span><span class="mlabel">${label}</span>`;
    btn.setAttribute('aria-label', selectMode ? '합치기 취소' : '메모 합치기');
    $('#composer').classList.toggle('selmode', selectMode && !trashView);
  }

  function enterSelect() {
    if (trashView) { showToast('휴지통에서는 합치기를 쓸 수 없어요'); return; }
    if (editId) cancelEdit();
    selectMode = true;
    selected.clear();
    render();
    showToast('메모 카드를 눌러 고르세요 · 시간순으로 합쳐요');
  }

  function exitSelect() {
    selectMode = false;
    selected.clear();
    render();
  }

  function toggleSelect(id) {
    if (selected.has(id)) selected.delete(id); else selected.add(id);
    const el = listEl.querySelector(`.msg[data-id="${id}"]`);
    if (el) {
      const on = selected.has(id);
      el.classList.toggle('selected', on);
      const box = el.querySelector('.selbox');
      if (box) box.textContent = on ? '✓' : '';
    }
    updateMergeBar();
  }

  function focusNote(id) {
    requestAnimationFrame(() => {
      const el = listEl.querySelector(`.msg[data-id="${id}"]`);
      if (!el) return;
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      el.classList.add('flash');
      setTimeout(() => el.classList.remove('flash'), 1900);
    });
  }

  function mergeSelected() {
    if (!selectMode) return;
    const ids = Array.from(selected);
    const picks = notes.filter((n) => ids.includes(n.id) && !n.deleted).sort((a, b) => a.t - b.t);
    if (picks.length < 2) { showToast('두 개 이상 골라 주세요'); return; }

    const delOrig = $('#mergeDelOrig').checked;
    // 전부 할일 메모면 빈 줄 없이 촘촘하게 이어 붙여 하나의 체크리스트로 만든다
    const allTodo = picks.every((n) => {
      const lines = n.text.split('\n').filter((l) => l.trim());
      return lines.length > 0 && lines.every((l) => TODO_RE.test(l));
    });
    const text = picks.map((n) => n.text.replace(/\s+$/, '')).filter((t) => t.length).join(allTodo ? '\n' : '\n\n');
    const imgs = [];
    picks.forEach((n) => imagesOf(n).forEach((im) => imgs.push({ id: im.id, w: im.w, h: im.h })));

    const merged = {
      id: uid(),
      t: Date.now(),
      text,
      pinned: picks.some((n) => n.pinned),
      deleted: false,
      merged: picks.length,
    };
    merged.updatedAt = merged.t;
    if (imgs.length) merged.imgs = imgs;
    // 고른 메모에 디데이가 있으면 가장 가까운 것을 새 메모에 따라가게 한다
    const picksDday = picks
      .map((n) => ({ n, info: ddayInfo(n.dday) }))
      .filter((x) => x.info)
      .sort((a, b) => ddayOrder(a.info, b.info));
    if (picksDday.length) merged.dday = picksDday[0].n.dday;
    const before = picks.map((n) => ({ id: n.id, deleted: !!n.deleted, delAt: n.delAt }));

    notes.push(merged);
    if (delOrig) picks.forEach((n) => { n.deleted = true; n.delAt = Date.now(); });

    selectMode = false;
    selected.clear();
    editId = null;
    query = '';
    qEl.value = '';
    $('#qclear').hidden = true;
    filter = 'all';
    activeTag = '';
    persist();
    render();
    focusNote(merged.id);

    showToast(
      `${picks.length}개 메모를 하나로 합쳤어요${delOrig ? ' · 원본은 휴지통' : ''}`,
      '실행취소',
      () => {
        notes = notes.filter((x) => x.id !== merged.id);
        before.forEach((b) => {
          const n = notes.find((x) => x.id === b.id);
          if (!n) return;
          n.deleted = b.deleted;
          if (b.delAt) n.delAt = b.delAt; else delete n.delAt;
        });
        persist();
        render();
        showToast('합치기를 취소했어요');
      },
      9000,
    );
  }

  function addNote(text, img, dday) {
    const clean = text.replace(/\s+$/, '');
    if (!clean && !img) return;
    const n = {
      id: uid(),
      t: Date.now(),
      text: clean,
      pinned: false,
      deleted: false,
    };
    n.updatedAt = n.t;
    if (dday && parseDday(dday)) n.dday = dday;
    if (img) {
      const id = 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const rec = { id, w: img.w, h: img.h };
      if (fallback) rec.data = img.data;
      n.imgs = [rec];
      Store.putImage(id, img.data);
    }
    notes.push(n);
    persist();
    room = 'memo';
    prefs.room = 'memo';
    filter = 'all';
    query = '';
    qEl.value = '';
    activeTag = '';
    render();
    requestAnimationFrame(() => { listEl.scrollTop = listEl.scrollHeight; });
  }

  // 메모 한 장을 줄마다 체크박스가 붙는 할일 목록으로 바꾼다 (합친 메모도 한 번에)
  function convertNoteToTodo(id) {
    const n = notes.find((x) => x.id === id);
    if (!n) return;
    const before = n.text;
    const next = toTodoText(before);
    if (!next) { showToast('바꿀 내용이 없어요'); return; }
    if (next === before) { showToast('이미 줄마다 할일이에요'); return; }
    n.text = next;
    n.edited = true;
    touch(n);
    persist();
    render();
    const count = next.split('\n').length;
    showToast(`할일 ${count}개로 바꿨어요`, '실행취소', () => {
      n.text = before;
      persist();
      render();
      showToast('할일로 바꾸기를 되돌렸어요');
    }, 9000);
  }

  function toggleTodo(id, lineIdx, checked) {
    const n = notes.find((x) => x.id === id);
    if (!n) return;
    const lines = n.text.split('\n');
    if (!lines[lineIdx] || !TODO_RE.test(lines[lineIdx])) return;
    lines[lineIdx] = lines[lineIdx].replace(/\[( |x|X)\]/, checked ? '[x]' : '[ ]');
    n.text = lines.join('\n');
    n.edited = true;
    touch(n);
    persist();
    render();
  }

  function togglePin(id) {
    const n = notes.find((x) => x.id === id);
    if (!n) return;
    n.pinned = !n.pinned;
    touch(n);
    persist();
    render();
    showToast(n.pinned ? '📌 위에 고정했어요' : '고정을 풀었어요');
  }

  // 다 쓴 메모를 목록에서 치워 보관함으로 — 검색도 되고 언제든 다시 꺼낼 수 있다
  function toggleArchive(id) {
    const n = notes.find((x) => x.id === id);
    if (!n) return;
    const was = !!n.archived;
    if (was) {
      delete n.archived;
      delete n.archivedAt;
    } else {
      n.archived = true;
      n.archivedAt = Date.now();
    }
    touch(n);
    persist();
    render();
    showToast(
      was ? '📤 보관함에서 꺼냈어요' : '📦 보관함으로 옮겼어요 · 더보기 › 보관함에서 볼 수 있어요',
      '되돌리기',
      () => {
        if (was) { n.archived = true; n.archivedAt = Date.now(); }
        else { delete n.archived; delete n.archivedAt; }
        touch(n);
        persist();
        render();
      },
      UNDO_MS,
    );
  }

  function deleteNote(id) {
    const n = notes.find((x) => x.id === id);
    if (!n) return;
    n.deleted = true;
    n.delAt = Date.now();
    touch(n);
    persist();
    render();
    showToast('휴지통으로 옮겼어요', '실행취소', () => {
      n.deleted = false;
      delete n.delAt;
      persist();
      render();
    }, UNDO_MS);
  }

  function restoreNote(id) {
    const n = notes.find((x) => x.id === id);
    if (!n) return;
    n.deleted = false;
    delete n.delAt;
    touch(n);
    persist();
    render();
    showToast('메모를 복원했어요');
  }

  function purgeNote(id) {
    const n = notes.find((x) => x.id === id);
    if (!n) return;
    const imgs = imageIds(n);
    notes = notes.filter((x) => x.id !== id);
    // 합친 메모가 같은 사진을 같이 쓰고 있으면 사진 데이터는 지우지 않는다
    imgs.forEach((imgId) => {
      if (!notes.some((o) => imageIds(o).includes(imgId))) Store.delImage(imgId);
    });
    persist();
    render();
    showToast('완전히 삭제했어요');
  }

  function startEdit(id) {
    const n = notes.find((x) => x.id === id);
    if (!n) return;
    editId = id;
    inputEl.value = n.text;
    pendingImage = null;
    pendingDday = parseDday(n.dday) ? n.dday : '';
    updateDdayChip();
    hideAttach();
    $('#editbar').hidden = false;
    autosize();
    inputEl.focus();
    inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
    listEl.scrollTop = listEl.scrollHeight;
  }

  function cancelEdit() {
    editId = null;
    inputEl.value = '';
    pendingDday = '';
    updateDdayChip();
    $('#ddayInput').value = '';
    $('#editbar').hidden = true;
    autosize();
  }

  function saveEdit() {
    const n = notes.find((x) => x.id === editId);
    if (!n) return cancelEdit();
    const text = inputEl.value.replace(/\s+$/, '');
    if (!text) return;
    n.text = text;
    n.edited = true;
    if (pendingDday && parseDday(pendingDday)) n.dday = pendingDday;
    else delete n.dday;
    touch(n);
    if (pendingImage) {
      const id = 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const rec = { id, w: pendingImage.w, h: pendingImage.h };
      if (fallback) rec.data = pendingImage.data;
      n.imgs = imagesOf(n).concat([rec]);
      delete n.img;
      Store.putImage(id, pendingImage.data);
      pendingImage = null;
      hideAttach();
    }
    persist();
    cancelEdit();
    render();
    showToast('수정했어요');
  }

  /* ---------------- 디데이 입력 (입력창·카드) ---------------- */
  function updateDdayChip() {
    const box = $('#ddayChip');
    if (!pendingDday) { box.hidden = true; return; }
    const info = ddayInfo(pendingDday);
    $('#ddayChipText').textContent = `📅 ${pendingDday}${info ? `  (${info.label})` : ''}`;
    box.className = 'ddaychip ' + ddayClass(info);
    box.hidden = false;
  }

  // noteId 없이 부르면 지금 입력창에 붙일 날짜를 고른다
  function openDdayPicker(noteId) {
    const el = $('#ddayInput');
    ddayTargetId = noteId || null;
    const n = noteId ? notes.find((x) => x.id === noteId) : null;
    el.value = n ? (parseDday(n.dday) ? n.dday : '') : pendingDday;
    try {
      if (typeof el.showPicker === 'function') { el.showPicker(); return; }
    } catch (e) { /* 아래 방식으로 */ }
    try { el.focus(); el.click(); } catch (e) { /* ignore */ }
  }

  function clearDday(id) {
    const n = notes.find((x) => x.id === id);
    if (!n) return;
    // 디데이 방에서 만든 슬롯은 날짜를 빼면 남길 내용이 없으니 지운다 (휴지통·실행취소)
    if (n.ddayOnly) { deleteNote(id); return; }
    delete n.dday;
    n.edited = true;
    touch(n);
    persist();
    render();
    showToast('디데이를 뺐어요');
  }

  function jumpToNote(id) {
    const n = notes.find((x) => x.id === id);
    if (!n) return;
    // 디데이 배너·알림은 디데이 방의 슬롯으로 데려간다
    if (ddayInfo(n.dday)) { openDdayRoom(id); return; }
    openMemo(id);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      showToast('복사했어요 ✓');
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); showToast('복사했어요 ✓'); }
      catch (err) { showToast('복사가 안 됐어요 — 길게 눌러 선택해 주세요'); }
      ta.remove();
    }
  }

  let toastTimer = null;
  function showToast(msg, actionLabel, actionFn, ms = 2600) {
    const t = $('#toast');
    $('#toastMsg').textContent = msg;
    const act = $('#toastAct');
    if (actionLabel && actionFn) {
      act.hidden = false;
      act.textContent = actionLabel;
      undoStack = actionFn;
    } else {
      act.hidden = true;
      undoStack = null;
    }
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; undoStack = null; }, ms);
  }

  /* ---------------- 사진 ---------------- */
  function hideAttach() {
    pendingImage = null;
    $('#attach').hidden = true;
    $('#attachImg').removeAttribute('src');
  }
  function showAttach(dataUrl) {
    $('#attachImg').src = dataUrl;
    $('#attach').hidden = false;
  }

  async function fileToImage(file) {
    if (!file || !file.type.startsWith('image/')) return null;
    let bmp;
    try {
      bmp = await createImageBitmap(file);
    } catch (e) {
      bmp = await new Promise((res, rej) => {
        const img = new Image();
        img.onload = () => res(img);
        img.onerror = rej;
        img.src = URL.createObjectURL(file);
      });
    }
    const w0 = bmp.width, h0 = bmp.height;
    const scale = Math.min(1, IMG_MAX / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * scale));
    const h = Math.max(1, Math.round(h0 * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bmp, 0, 0, w, h);
    const data = canvas.toDataURL('image/jpeg', 0.82);
    if (bmp.close) bmp.close();
    return { data, w, h };
  }

  /* ---------------- 백업 ---------------- */
  function markBackup() {
    lsSet(SET.lastBackup, Date.now());
    renderBackupBanner();
  }
  // 마지막 백업(내보내기·동기화) 이후 며칠 지났는지 — 0이면 알릴 때가 아님
  function backupOverdueDays() {
    const live = liveNotes();
    if (!live.length) return 0;
    const last = Number(lsGet(SET.lastBackup, '0')) || 0;
    const firstT = live.reduce((m, n) => Math.min(m, n.t || Date.now()), Infinity);
    const base = last || firstT;
    const diff = Date.now() - base;
    return diff > BACKUP_DAYS * 86400000 ? Math.floor(diff / 86400000) : 0;
  }
  function renderBackupBanner() {
    const el = $('#backupBanner');
    if (!el) return;
    const days = backupOverdueDays();
    const off = Number(lsGet(SET.backupOff, '0')) || 0;
    if (!days || off > Date.now()) { el.hidden = true; return; }
    const msg = $('#backupBannerMsg');
    if (msg) {
      msg.textContent = syncConf().token
        ? `${days}일째 백업이 없어요 · 탭해서 동기화`
        : `${days}일째 백업이 없어요 · 탭해서 백업`;
    }
    el.hidden = false;
  }

  // 백업 파일·동기화에서 받은 메모를 앱이 쓰는 모양으로 정리
  function normalizeNote(raw) {
    if (!raw || typeof raw.id !== 'string' || !raw.id) return null;
    const n = {
      id: raw.id,
      t: Number(raw.t) || Date.now(),
      text: typeof raw.text === 'string' ? raw.text : '',
      pinned: !!raw.pinned,
      deleted: !!raw.deleted,
    };
    if (n.deleted) n.delAt = Number(raw.delAt) || n.t;
    if (raw.edited) n.edited = true;
    if (raw.merged) n.merged = Number(raw.merged) || 1;
    if (raw.archived) { n.archived = true; n.archivedAt = Number(raw.archivedAt) || n.t; }
    if (raw.dday && parseDday(raw.dday)) n.dday = raw.dday;
    if (raw.ddayOnly && n.dday) n.ddayOnly = true; // 디데이 방에서 만든 슬롯
    const imgs = (Array.isArray(raw.imgs) && raw.imgs.length) ? raw.imgs : (raw.img && raw.img.id ? [raw.img] : []);
    if (imgs.length) {
      const list = imgs.filter((im) => im && im.id).map((im) => ({ id: im.id, w: im.w, h: im.h }));
      if (list.length) n.imgs = list;
    }
    n.updatedAt = revOf(raw);
    return n;
  }

  async function exportJson() {
    const images = await Store.allImages();
    const payload = {
      app: 'quick-memo',
      v: 1,
      exportedAt: new Date().toISOString(),
      notes: notes.filter((n) => !(n.deleted && !n.text)),
      images,
    };
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const d = new Date();
    const name = `quick-memo-backup-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}.json`;
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    markBackup();
    showToast(`백업 파일을 내려받았어요 (${payload.notes.length}개)`);
  }

  async function importJson(file) {
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      const incoming = Array.isArray(data) ? data : data.notes;
      if (!Array.isArray(incoming)) throw new Error('형식이 달라요');
      const have = new Set(notes.map((n) => n.id));
      let added = 0;
      for (const raw of incoming) {
        if (!raw || typeof raw.text !== 'string') continue;
        const n = normalizeNote(Object.assign({}, raw, { id: raw.id || uid() }));
        if (!n || have.has(n.id)) continue;
        have.add(n.id);
        notes.push(n);
        added++;
      }
      const imgs = data.images || {};
      for (const [id, dataUrl] of Object.entries(imgs)) {
        if (typeof dataUrl === 'string' && dataUrl.startsWith('data:')) await Store.putImage(id, dataUrl);
      }
      notes.sort((a, b) => a.t - b.t);
      persist();
      render();
      showToast(added ? `${added}개 메모를 가져왔어요` : '새로 가져올 메모가 없어요');
    } catch (e) {
      showToast('가져오기 실패 — quick-memo 백업 파일인지 확인해 주세요', null, null, 4000);
    }
  }

  /* ---------------- GitHub Gist 클라우드 동기화 ---------------- */
  const GIST_FILE = 'quick-memo-data.json';
  const GIST_DESC = 'quick-memo-sync';
  const GH_API = 'https://api.github.com';
  const SYNC_MAX_CHARS = 4200000; // Gist 파일이 너무 커지지 않게 (넘으면 이번 동기화만 사진 제외)
  let syncing = false;
  let autoTimer = null;

  function syncConf() {
    return {
      token: lsGet(SET.ghToken, ''),
      gist: lsGet(SET.ghGist, ''),
      auto: lsGet(SET.ghAuto, '') === '1',
    };
  }
  function fmtWhen(t) {
    const d = new Date(t);
    const now = new Date();
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const diff = Math.round((day(now) - day(d)) / 86400000);
    const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
    if (diff === 0) return `오늘 ${hm}`;
    if (diff === 1) return `어제 ${hm}`;
    return `${d.getMonth() + 1}월 ${d.getDate()}일 ${hm}`;
  }
  function syncStateText() {
    const conf = syncConf();
    if (!conf.token) return '토큰 한 번 넣으면 폰 ↔ PC가 맞춰져요';
    const last = Number(lsGet(SET.ghLastSync, '0')) || 0;
    return (conf.auto ? '자동 켜짐 · ' : '') + (last ? `마지막 ${fmtWhen(last)}` : '아직 동기화 전');
  }
  function syncErrorText(e) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return '오프라인이에요 — 인터넷에 연결되면 다시 해 주세요';
    if (e && e.status === 401) return '토큰이 올바르지 않아요 — 새 토큰으로 다시 저장해 주세요';
    if (e && e.status === 403) return 'gist 권한이 없는 토큰이에요 — 토큰 만들 때 gist를 체크해 주세요';
    if (e && e.status === 404) return 'Gist를 찾지 못했어요 — 다음 동기화에서 다시 만들게요';
    if (e && e.status === 422) return 'Gist 저장이 거부됐어요 — 파일이 너무 큰지 확인해 주세요';
    return '동기화 실패 — 잠시 뒤 다시 해 주세요' + (e && e.message ? ` (${e.message})` : '');
  }

  async function ghFetch(path, opts = {}, tokenOverride) {
    const token = tokenOverride || syncConf().token;
    const res = await fetch(GH_API + path, {
      method: opts.method || 'GET',
      headers: Object.assign(
        { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + token },
        opts.body ? { 'Content-Type': 'application/json' } : {},
        opts.headers || {},
      ),
      body: opts.body,
      cache: 'no-store',
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) {
      const err = new Error((data && data.message) || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function buildSyncPayload(withImages) {
    return {
      app: 'quick-memo',
      v: 2,
      savedAt: Date.now(),
      notes: notes.map((n) => {
        const c = Object.assign({}, n);
        if (Array.isArray(c.imgs)) c.imgs = c.imgs.map((im) => ({ id: im.id, w: im.w, h: im.h }));
        delete c.img;
        return c;
      }),
      images: withImages ? await Store.allImages() : {},
    };
  }

  // 같은 id 는 수정 시각이 더 새것으로, 없던 메모는 양쪽 것을 모아 둔다
  function mergeRemote(local, remoteNotes) {
    const byId = new Map();
    (remoteNotes || []).forEach((r) => { const n = normalizeNote(r); if (n) byId.set(n.id, n); });
    const out = [];
    const seen = new Set();
    let pulled = 0;
    let pushed = 0;
    local.forEach((n) => {
      seen.add(n.id);
      const r = byId.get(n.id);
      if (!r) { out.push(n); pushed++; return; }
      if (revOf(r) > revOf(n)) { out.push(r); pulled++; }
      else { out.push(n); if (revOf(n) > revOf(r)) pushed++; }
    });
    (remoteNotes || []).forEach((r) => {
      const n = normalizeNote(r);
      if (!n || seen.has(n.id)) return;
      seen.add(n.id);
      out.push(n);
      pulled++;
    });
    return { notes: out, pulled, pushed };
  }

  async function findGist() {
    for (let page = 1; page <= 3; page++) {
      const list = await ghFetch(`/gists?per_page=100&page=${page}`);
      if (!Array.isArray(list) || !list.length) break;
      const hit = list.find((g) => g && g.files && (g.files[GIST_FILE] || g.description === GIST_DESC));
      if (hit) return hit.id;
      if (list.length < 100) break;
    }
    return '';
  }

  async function readGist(id) {
    const g = await ghFetch(`/gists/${id}`);
    const f = g && g.files && g.files[GIST_FILE];
    if (!f) return { notes: [], images: {} };
    let content = '';
    if (f.raw_url) {
      try {
        const r = await fetch(f.raw_url, { cache: 'no-store' });
        if (r.ok) content = await r.text();
      } catch (e) { /* 아래 API 본문으로 대신 */ }
    }
    if (!content.trim()) content = f.content || '';
    if (!content.trim()) return { notes: [], images: {} };
    let data;
    try { data = JSON.parse(content); } catch (e) { throw new Error('Gist 내용을 읽지 못했어요'); }
    return { notes: Array.isArray(data.notes) ? data.notes : [], images: data.images || {} };
  }

  async function gistSync(opts = {}) {
    const silent = !!opts.silent;
    const conf = syncConf();
    if (!conf.token) { if (!silent) openSyncSheet(); return; }
    if (syncing) return;
    syncing = true;
    const nowBtn = $('#syncNow');
    if (nowBtn) nowBtn.disabled = true;
    if (!silent) syncSheetNote('동기화 중…');
    try {
      let gistId = conf.gist;
      if (!gistId) {
        gistId = await findGist();
        if (gistId) lsSet(SET.ghGist, gistId);
      }
      let remote = null;
      if (gistId) {
        try { remote = await readGist(gistId); }
        catch (e) {
          if (e.status === 404) { lsDel(SET.ghGist); gistId = ''; }
          else throw e;
        }
      }
      const merged = mergeRemote(notes, remote ? remote.notes : []);
      notes = merged.notes.sort((a, b) => a.t - b.t);
      if (remote && remote.images) {
        for (const [id, dataUrl] of Object.entries(remote.images)) {
          if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) continue;
          if (imageCache.has(id)) continue;
          const have = await Store.getImage(id);
          if (!have) await Store.putImage(id, dataUrl);
        }
      }
      await Store.save({ notes, prefs, savedAt: Date.now() });

      let payload = await buildSyncPayload(true);
      let json = JSON.stringify(payload);
      let noImages = false;
      if (json.length > SYNC_MAX_CHARS) {
        noImages = true;
        json = JSON.stringify(await buildSyncPayload(false));
      }
      if (!gistId) {
        const g = await ghFetch('/gists', {
          method: 'POST',
          body: JSON.stringify({ description: GIST_DESC, public: false, files: { [GIST_FILE]: { content: json } } }),
        });
        gistId = g.id;
        lsSet(SET.ghGist, gistId);
      } else {
        await ghFetch(`/gists/${gistId}`, {
          method: 'PATCH',
          body: JSON.stringify({ description: GIST_DESC, files: { [GIST_FILE]: { content: json } } }),
        });
      }
      lsSet(SET.ghLastSync, Date.now());
      markBackup();
      render();
      const bits = [];
      if (merged.pulled) bits.push(`가져옴 ${merged.pulled}`);
      if (merged.pushed) bits.push(`올림 ${merged.pushed}`);
      const tail = bits.length ? ` (${bits.join(' · ')})` : ' (변경 없음)';
      syncSheetNote('동기화 완료' + tail + (noImages ? ' · 사진은 용량 때문에 이번엔 뺐어요' : ''), 'ok');
      showToast('☁️ 동기화했어요' + tail);
    } catch (e) {
      syncSheetNote(syncErrorText(e), 'bad');
      if (!silent) showToast(syncErrorText(e), null, null, 4200);
      if (e.status === 401) {
        lsSet(SET.ghAuto, '0');
        const auto = $('#syncAuto');
        if (auto) auto.checked = false;
      }
    } finally {
      syncing = false;
      if (nowBtn) nowBtn.disabled = false;
      syncSheetState();
      if ($('#sheet') && !$('#sheet').hidden) $('#syncState').textContent = syncStateText();
    }
  }

  function scheduleAutoSync() {
    const conf = syncConf();
    if (!conf.auto || !conf.token) return;
    clearTimeout(autoTimer);
    autoTimer = setTimeout(() => { gistSync({ silent: true }); }, 8000);
  }

  function syncSheetNote(msg, cls) {
    const el = $('#syncResult');
    if (!el) return;
    el.textContent = msg || '';
    el.className = 'syncnote' + (cls ? ' ' + cls : '');
  }
  function syncSheetState() {
    const el = $('#syncStateLine');
    if (!el) return;
    const conf = syncConf();
    if (!conf.token) { el.textContent = '아직 연결하지 않았어요'; el.className = 'syncstate'; return; }
    const last = Number(lsGet(SET.ghLastSync, '0')) || 0;
    el.textContent = '연결됨'
      + (conf.gist ? ` · Gist ${conf.gist.slice(0, 8)}…` : ' · 첫 동기화에서 Gist를 만들어요')
      + (last ? ` · 마지막 ${fmtWhen(last)}` : '');
    el.className = 'syncstate ok';
  }
  function openSyncSheet() {
    closeSheet();
    $('#syncback').hidden = false;
    $('#syncSheet').hidden = false;
    $('#syncToken').value = '';
    $('#syncToken').placeholder = syncConf().token ? '토큰 저장됨 · 바꾸려면 새 토큰 입력' : 'ghp_… / github_pat_…';
    $('#syncAuto').checked = syncConf().auto;
    syncSheetNote('');
    syncSheetState();
  }
  function closeSyncSheet() {
    $('#syncback').hidden = true;
    $('#syncSheet').hidden = true;
  }
  async function saveSyncToken() {
    const v = $('#syncToken').value.trim();
    if (!v) {
      syncSheetNote(syncConf().token ? '이미 토큰이 저장돼 있어요 · 바꾸려면 새 토큰을 넣어 주세요' : '토큰을 먼저 넣어 주세요', syncConf().token ? '' : 'bad');
      return;
    }
    syncSheetNote('토큰 확인 중…');
    try {
      await ghFetch('/gists?per_page=1', {}, v);
      lsSet(SET.ghToken, v);
      $('#syncToken').value = '';
      $('#syncToken').placeholder = '토큰 저장됨 · 바꾸려면 새 토큰 입력';
      syncSheetState();
      syncSheetNote('토큰을 저장했어요 · 이제 「지금 동기화」를 눌러 주세요', 'ok');
      $('#syncState').textContent = syncStateText();
    } catch (e) {
      syncSheetNote(e.status === 403 ? 'gist 권한이 없는 토큰이에요 — 토큰 만들 때 gist를 체크해 주세요' : syncErrorText(e), 'bad');
    }
  }
  function resetSync() {
    lsDel(SET.ghToken); lsDel(SET.ghGist); lsDel(SET.ghAuto); lsDel(SET.ghLastSync);
    $('#syncAuto').checked = false;
    syncSheetState();
    syncSheetNote('연결을 해제했어요 · Gist에 올린 메모는 그대로 남아 있어요', 'ok');
    $('#syncState').textContent = syncStateText();
  }

  /* ---------------- 안드로이드 공유 → 빠른 메모 ---------------- */
  // 공유 시트에서 이 앱을 고르면 ?title=…&text=…&url=… 로 열린다 (manifest 의 share_target, GET)
  function handleShareTarget() {
    if (!location.search || location.search.length < 2) return false;
    let sp;
    try { sp = new URLSearchParams(location.search); } catch (e) { return false; }
    const clean = (v) => String(v || '').replace(/\s+/g, ' ').trim();
    const title = clean(sp.get('title'));
    const text = clean(sp.get('text'));
    const url = clean(sp.get('url'));
    if (!title && !text && !url) return false;
    const parts = [];
    if (title) parts.push(title);
    if (text && text !== title) {
      if (title && text.includes(title)) parts.splice(0, parts.length, text);
      else parts.push(text);
    }
    if (url) {
      const norm = (s) => s.toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
      const u = norm(url);
      const hit = parts.some((p) => norm(p).includes(u));
      if (!hit && !(parts.length === 1 && parts[0].toLowerCase() === url.toLowerCase())) parts.push(url);
    }
    if (!parts.length) return false;
    addNote(parts.join('\n'), null, '');
    // 새로고침할 때 같은 내용이 또 들어가지 않게 주소창의 공유 파라미터를 지운다
    try { history.replaceState(null, '', location.pathname + (location.hash || '')); } catch (e) { /* ignore */ }
    showToast('공유한 내용을 메모로 저장했어요 ✓');
    return true;
  }

  /* ---------------- 입력 설정 (엔터키·버튼) ---------------- */
  const isTouchUI = () => {
    try { return window.matchMedia('(hover: none), (pointer: coarse)').matches; } catch (e) { return false; }
  };
  // 저장된 값이 있으면 그대로, 없으면 기기 기본값 — 폰은 Enter=줄바꿈, PC는 Enter=전송
  function enterIsNewline() {
    const v = lsGet(SET.enterNl, '');
    if (v === '1') return true;
    if (v === '0') return false;
    return isTouchUI();
  }
  // ↵ 버튼·힌트는 기본으로 가려 입력칸을 넓게 쓴다
  function nlHidden() {
    const v = lsGet(SET.hideNl, '');
    if (v === '1') return true;
    if (v === '0') return false;
    return true;
  }
  function applyInputPrefs() {
    const nl = enterIsNewline();
    inputEl.setAttribute('enterkeyhint', nl ? 'enter' : 'send');
    inputEl.placeholder = nl ? '메모 입력… (Enter = 줄바꿈)' : '메모 입력…';
    const hide = nlHidden();
    $('#btnNewline').hidden = hide;
    $('#inputhint').hidden = hide;
    $('#inputhint').innerHTML = nl
      ? 'Enter <b>줄바꿈</b> · 전송은 <b>보내기</b> 버튼'
      : 'Enter 전송 · <b>Shift+Enter</b> 줄바꿈';
  }

  /* ---------------- 시트 / 테마 / 라이트박스 ---------------- */
  function openSheet() {
    $('#sheetback').hidden = false;
    $('#sheet').hidden = false;
    $('#trashCount').textContent = `삭제한 메모 ${notes.filter((n) => n.deleted).length}개 · 30일 뒤 자동 정리`;
    const filed = notes.filter((n) => !n.deleted && n.archived).length;
    $('#archiveCount').textContent = filed ? `보관한 메모 ${filed}개 · 눌러서 보기` : '다 쓴 메모를 치워 두는 곳';
    $('#syncState').textContent = syncStateText();
    $('#enterKeyState').textContent = enterIsNewline() ? 'Enter = 줄바꿈 · 전송은 버튼' : 'Enter = 전송';
    $('#hideNlState').textContent = nlHidden() ? '가려 둠 · 입력칸이 넓어요' : '보이는 중';
    $('#bannerState').textContent = bannerStateText();
    $('#sheetInfo').textContent =
      `메모 ${activeNotes().length}개 · 디데이 ${ddayLive().length}개 · 보관 ${notes.filter((n) => !n.deleted && n.archived).length} · 저장 위치: 이 브라우저(${fallback ? 'LocalStorage' : 'IndexedDB'}) 안 · 서버 전송 없음`;
  }
  function closeSheet() {
    $('#sheetback').hidden = true;
    $('#sheet').hidden = true;
  }

  function applyTheme() {
    document.documentElement.dataset.theme = prefs.theme;
    $('#btnTheme').textContent = prefs.theme === 'dark' ? '🌙' : '☀️';
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', prefs.theme === 'dark' ? '#0e1013' : '#f4f5f8');
  }
  function toggleTheme() {
    prefs.theme = prefs.theme === 'dark' ? 'light' : 'dark';
    applyTheme();
    persist();
  }

  function openLightbox(src) {
    if (!src) return;
    $('#lightboxImg').src = src;
    $('#lightbox').hidden = false;
  }

  /* ---------------- 입력 ---------------- */
  function autosize() {
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(132, inputEl.scrollHeight) + 'px';
  }
  function submit() {
    if (editId) { saveEdit(); return; }
    const text = inputEl.value;
    if (!text.trim() && !pendingImage) return;
    const img = pendingImage;
    addNote(text, img, pendingDday);
    inputEl.value = '';
    pendingDday = '';
    updateDdayChip();
    $('#ddayInput').value = '';
    hideAttach();
    autosize();
    inputEl.focus();
  }

  // 닫힌 입력창에서도 커서 자리에 줄바꿈을 넣는다
  function insertNewline() {
    const el = inputEl;
    const start = el.selectionStart == null ? el.value.length : el.selectionStart;
    const end = el.selectionEnd == null ? start : el.selectionEnd;
    el.value = el.value.slice(0, start) + '\n' + el.value.slice(end);
    const pos = start + 1;
    el.focus();
    try { el.setSelectionRange(pos, pos); } catch (e) { /* ignore */ }
    autosize();
  }

  /* ---------------- 초기화 ---------------- */
  async function init() {
    await Store.init();
    const saved = await Store.load();
    if (saved) {
      notes = Array.isArray(saved.notes) ? saved.notes : [];
      prefs = Object.assign({ theme: 'dark', ddayBannerOff: '', room: 'memo' }, saved.prefs || {});
    }
    room = prefs.room === 'dday' ? 'dday' : 'memo';
    // 휴지통 자동 정리
    const cutoff = Date.now() - TRASH_DAYS * 86400000;
    notes = notes.filter((n) => !(n.deleted && n.delAt && n.delAt < cutoff));
    // 예전 단일 img 형식을 imgs 배열로 맞춰 둔다
    notes.forEach((n) => {
      if (!Array.isArray(n.imgs) || !n.imgs.length) {
        const list = imagesOf(n);
        if (list.length) n.imgs = list;
      }
      if (Array.isArray(n.imgs) && n.imgs.length && n.img) delete n.img;
    });
    applyTheme();
    applyInputPrefs();
    $('#mergeDelOrig').checked = prefs.mergeDelete !== false;
    render();
    handleShareTarget();
    requestAnimationFrame(() => {
      listEl.scrollTop = listEl.scrollHeight;
      if (window.matchMedia('(min-width: 720px)').matches) inputEl.focus();
    });
    // 자동 동기화를 켜 두었으면 앱을 열 때 한 번 맞춘다
    if (syncConf().auto && syncConf().token) setTimeout(() => gistSync({ silent: true }), 2600);
  }

  /* ---------------- 이벤트 ---------------- */
  inputEl.addEventListener('input', autosize);
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      // 설정이 'Enter = 줄바꿈'이면 기본 동작(줄바꿈)을 그대로 둔다
      if (enterIsNewline()) { autosize(); return; }
      e.preventDefault();
      submit();
    }
    if (e.key === 'Escape' && editId) cancelEdit();
  });
  inputEl.addEventListener('paste', async (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const it of items) {
      if (it.type && it.type.startsWith('image/')) {
        const file = it.getAsFile();
        if (!file) continue;
        e.preventDefault();
        const img = await fileToImage(file);
        if (img) { pendingImage = img; showAttach(img.data); showToast('사진을 붙여 넣을 준비를 했어요 — Enter로 전송'); }
        break;
      }
    }
  });

  $('#btnSend').addEventListener('click', submit);
  $('#btnNewline').addEventListener('click', insertNewline);
  $('#btnMerge').addEventListener('click', () => { if (selectMode) exitSelect(); else enterSelect(); });
  $('#mergeGo').addEventListener('click', mergeSelected);
  $('#mergeDelOrig').addEventListener('change', (e) => { prefs.mergeDelete = e.target.checked; persist(); });
  $('#btnPhoto').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    const img = await fileToImage(f);
    if (img) { pendingImage = img; showAttach(img.data); inputEl.focus(); }
  });
  $('#attachRemove').addEventListener('click', hideAttach);
  // ☑️ — 입력 중인 글을 '줄마다 네모' 할일로 바꾼다 (빈 칸이면 새 항목 시작)
  $('#btnTodo').addEventListener('click', () => {
    const v = inputEl.value;
    if (!v.trim()) {
      inputEl.value = '- [ ] ';
    } else {
      const before = v.replace(/\s+$/, '');
      const next = toTodoText(v) || v;
      inputEl.value = next;
      if (next !== before) {
        const count = next.split('\n').length;
        showToast(`${count}줄을 할일로 바꿨어요 — Enter로 저장`, '되돌리기', () => {
          inputEl.value = before;
          autosize();
          inputEl.focus();
          inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
        }, 6000);
      }
    }
    autosize();
    inputEl.focus();
    inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
  });
  $('#editCancel').addEventListener('click', cancelEdit);

  // 📅 — 입력창에 붙일 디데이 날짜 고르기
  $('#btnDday').addEventListener('click', () => openDdayPicker(null));
  $('#ddayChipClear').addEventListener('click', () => {
    pendingDday = '';
    $('#ddayInput').value = '';
    updateDdayChip();
    inputEl.focus();
  });
  $('#ddayInput').addEventListener('change', (e) => {
    const v = e.target.value || '';
    const valid = v && parseDday(v) ? v : '';
    const target = ddayTargetId;
    ddayTargetId = null;
    if (target) {
      const n = notes.find((x) => x.id === target);
      if (!n) return;
      if (!valid) { clearDday(target); return; }
      n.dday = valid;
      n.edited = true;
      touch(n);
      persist();
      render();
      const info = ddayInfo(valid);
      showToast(`📅 ${info.label} · ${valid} 로 정했어요`);
      return;
    }
    pendingDday = valid;
    updateDdayChip();
    if (valid) {
      const info = ddayInfo(valid);
      showToast(`📅 ${info.label} (${valid}) — Enter로 메모와 함께 저장`);
    }
    inputEl.focus();
  });

  // 상단 디데이 배너 — 누르면 그 메모로
  const bannerEl = $('#ddayBanner');
  bannerEl.addEventListener('click', () => {
    const id = bannerEl.dataset.noteId;
    if (id) jumpToNote(id);
  });
  bannerEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    const id = bannerEl.dataset.noteId;
    if (id) jumpToNote(id);
  });

  qEl.addEventListener('input', () => {
    query = qEl.value;
    $('#qclear').hidden = !query;
    render();
  });
  $('#qclear').addEventListener('click', () => {
    qEl.value = ''; query = ''; $('#qclear').hidden = true;
    render(); qEl.focus();
  });

  $('#btnTheme').addEventListener('click', toggleTheme);
  // 💬 메모 ↔ 📅 디데이 방 전환
  $$('.roomtab').forEach((b) => b.addEventListener('click', () => setRoom(b.dataset.room)));
  $('#btnMenu').addEventListener('click', openSheet);
  $('#sheetback').addEventListener('click', closeSheet);
  $('#sheetClose').addEventListener('click', closeSheet);

  // ☁️ 동기화 시트
  $('#syncback').addEventListener('click', closeSyncSheet);
  $('#syncClose').addEventListener('click', closeSyncSheet);
  $('#syncSave').addEventListener('click', saveSyncToken);
  $('#syncNow').addEventListener('click', () => gistSync());
  $('#syncReset').addEventListener('click', resetSync);
  $('#syncAuto').addEventListener('change', (e) => {
    const on = !!e.target.checked;
    lsSet(SET.ghAuto, on ? '1' : '0');
    $('#syncState').textContent = syncStateText();
    if (on) {
      if (!syncConf().token) { syncSheetNote('먼저 토큰을 저장해 주세요', 'bad'); }
      else { syncSheetNote('자동 동기화를 켰어요 — 메모를 고치면 잠시 뒤 맞춰요', 'ok'); gistSync({ silent: true }); }
    } else {
      syncSheetNote('자동 동기화를 껐어요');
    }
  });
  $('#syncToken').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveSyncToken(); }
  });

  // 7일 넘게 백업이 없으면 뜨는 한 줄 알림
  const bbEl = $('#backupBanner');
  bbEl.addEventListener('click', () => { openSheet(); });
  bbEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    openSheet();
  });
  bbEl.querySelector('#backupBannerX').addEventListener('click', (e) => {
    e.stopPropagation();
    lsSet(SET.backupOff, Date.now() + BACKUP_SNOOZE);
    renderBackupBanner();
    showToast('백업 알림을 하루 동안 접었어요');
  });
  $$('.sheetitem').forEach((b) => b.addEventListener('click', () => {
    const act = b.dataset.act;
    if (act === 'export') { closeSheet(); exportJson(); }
    if (act === 'import') { closeSheet(); $('#importInput').click(); }
    if (act === 'trash') {
      closeSheet();
      room = 'memo';
      prefs.room = 'memo';
      trashView = true;
      editId = null;
      render();
    }
    if (act === 'archive') {
      closeSheet();
      room = 'memo';
      prefs.room = 'memo';
      trashView = false;
      filter = 'archive';
      editId = null;
      if (selectMode) { selectMode = false; selected.clear(); }
      render();
      listEl.scrollTop = 0;
    }
    if (act === 'sync') { closeSheet(); openSyncSheet(); }
    if (act === 'enterkey') {
      const next = !enterIsNewline();
      lsSet(SET.enterNl, next ? '1' : '0');
      applyInputPrefs();
      $('#enterKeyState').textContent = next ? 'Enter = 줄바꿈 · 전송은 버튼' : 'Enter = 전송';
      showToast(next ? 'Enter = 줄바꿈 · 전송은 보내기 버튼' : 'Enter = 전송으로 바꿨어요');
    }
    if (act === 'hidenl') {
      const next = !nlHidden();
      lsSet(SET.hideNl, next ? '1' : '0');
      applyInputPrefs();
      $('#hideNlState').textContent = nlHidden() ? '가려 둠 · 입력칸이 넓어요' : '보이는 중';
      showToast(nlHidden() ? '↵ 버튼을 가렸어요 — 입력칸이 넓어졌어요' : '↵ 버튼을 다시 보여요');
    }
    if (act === 'banner') {
      const data = ddayBannerData();
      const folded = !!data && prefs.ddayBannerOff && prefs.ddayBannerOff === data.sig;
      if (folded) {
        prefs.ddayBannerOff = '';
        showToast('디데이 배너를 켰어요');
      } else if (data) {
        prefs.ddayBannerOff = data.sig;
        showToast('디데이 배너를 접었어요 · 디데이를 새로 넣으면 다시 떠요');
      } else {
        showToast('디데이 메모를 넣으면 배너가 떠요');
      }
      persist();
      render();
      $('#bannerState').textContent = bannerStateText();
    }
    if (act === 'theme') { toggleTheme(); }
  }));
  $('#importInput').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) importJson(f);
  });

  $('#toastAct').addEventListener('click', () => {
    if (undoStack) { const fn = undoStack; undoStack = null; fn(); }
    $('#toast').hidden = true;
  });

  $('#lightbox').addEventListener('click', () => { $('#lightbox').hidden = true; $('#lightboxImg').removeAttribute('src'); });

  listEl.addEventListener('scroll', () => {
    const far = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight > 420;
    $('#jumpBottom').hidden = room === 'dday' || !far;
  });
  $('#jumpBottom').addEventListener('click', () => {
    listEl.scrollTo({ top: listEl.scrollHeight, behavior: 'smooth' });
  });

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault(); qEl.focus(); qEl.select();
    }
    if (e.key === 'Escape') {
      if (!$('#lightbox').hidden) { $('#lightbox').hidden = true; return; }
      if (!$('#sheet').hidden) { closeSheet(); return; }
      if (selectMode) { exitSelect(); return; }
      if (document.activeElement === qEl && qEl.value) { qEl.value = ''; query = ''; $('#qclear').hidden = true; render(); }
      else if (editId) cancelEdit();
    }
  });

  // 창 최소화/복귀 시 저장 보장
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') Store.save({ notes, prefs, savedAt: Date.now() });
  });

  // 서비스 워커 (PWA 오프라인)
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    });
  }

  init();
})();
