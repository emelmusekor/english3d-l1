/* 영어 3D 학교 · 우리 반 기록 보내기 (선택 기능)
 * - net-config.js 의 endpoint 가 비어 있으면 아무것도 안 해요.
 * - 처음엔 반 코드 없이 바로 시작해요(기록은 이 기기에만). 시작 화면의 '반 코드' 단추로 참여하면 반 기록·함께 하기가 켜져요. (2026-12-16 바꿈, 전에는 참여해야 시작)
 * - 반 코드가 없으면 반 코드 칸에 AAAAA: 서버에 아무것도 보내지 않고 이 기기에서만 해요(PROFILE_KEY + '_free' 에 1).
 * - 어떤 경우에도 오류를 밖으로 던지지 않아요.
 * - 이어하기 저장: 반 코드 + 번호로 들어오면 진행 상황을 서버에 올리고, 다른 컴퓨터에서도 내려받아요. (학생 비밀번호는 없어요)
 *
 * 쓰는 법 (게임 쪽):
 *   NET.init({ lesson: 'L1' });                 // 시작 화면이 준비된 뒤 한 번
 *   NET.track('answer', { stage: 1, q: 'What grade are you in?', ok: true, first: true });
 */
(function () {
  'use strict';
  var PROFILE_KEY = 'english3d_class';
  var QUEUE_KEY = 'english3d_netq';
  var QUEUE_MAX = 300;
  var BATCH = 50;
  var FLUSH_MS = 10000;
  var MAX_BACKOFF_MS = 40000;
  var TIMEOUT_MS = 40000;    // 서버 잠금 기다림(28초)보다 길게: 서버가 처리했는데 우리만 실패로 알고 또 보내지 않게
  var UI_TIMEOUT_MS = 20000; // 참여·로그인 화면처럼 학생이 단추를 보고 기다리는 요청
  var BEACON_HOLD_MS = 20000; // 떠날 때(beacon) 보낸 기록은 이만큼 기다렸다가 다시 보내요 (서버가 받았다고 할 때까지 지우지 않아요)
  var GRADE = 6;        // 이 사이트의 학년: 반 코드의 학년과 다르면 서버가 막아요
  var NAME_MS = 300000; // 선생님이 바꾼 이름을 놓치지 않게 가끔 확인
  // 화면에 보이지 않는 개발·선생님 주소만 반 참여 없이 시작할 수 있어요
  var DEV = false, SOLO = false;
  try { DEV = /[?&](autotest|stage|review|wrap|wrapfast|solo|audit)\b/.test(location.search); SOLO = /[?&]solo\b/.test(location.search); } catch (e) {}
  // 반 코드가 없는 학생: 반 코드 칸에 AAAAA 를 넣으면 서버 없이 이 기기에서만 해요 (함께 하기는 없어요)
  var FREE_CODE = 'AAAAA', FREE_KEY = PROFILE_KEY + '_free', FREE = false;
  var DASH_URL = 'https://emelmusekor.github.io/english3d-l1/dashboard.html?g=' + GRADE; // 선생님: 반 코드 만들기

  var endpoint = '';
  try { endpoint = String((window.NET_CONFIG && window.NET_CONFIG.endpoint) || '').trim(); } catch (e) {}
  if (endpoint && !/^https?:\/\//i.test(endpoint)) endpoint = '';

  var lesson = 'L1';
  var profile = null;   // { code, num, nick, name }
  var queue = [];       // { c, n, k, l, e }
  var sending = false;
  var timer = null;
  var soon = null;
  var failCount = 0;
  var nextTry = 0;
  var lastState = '';
  var inited = false;
  var ui = null;
  var note = '';        // 참여 중 줄에 덧붙이는 안내
  var pageStart = Date.now(); // 이 페이지가 열린 때: 앞 페이지가 떠나며 보낸 기록은 기다리지 않고 바로 다시 보내요

  // ------------------------------------------------------------ 저장소
  function lsGet(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function lsSet(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }

  // 서버가 같은 기록 두 번 거르기(dd)를 하는지: 응답에 dd:1 이 오면 적어 둬요. 모르는 동안(옛 서버)에는 두 번 세어지는 기록(answer·review)은 다시 보내지 않아요.
  var DD_KEY = PROFILE_KEY + '_dd';
  var serverDD = lsGet(DD_KEY) === 1;
  function noteDD(res) { try { if (res && res.dd === 1 && !serverDD) { serverDD = true; lsSet(DD_KEY, 1); } } catch (e) {} }

  function loadProfile() {
    var p = lsGet(PROFILE_KEY);
    if (p && /^[A-Z0-9]{5}$/.test(p.code) && p.num >= 1 && p.num <= 99 && p.nick) { p.tok = typeof p.tok === 'string' && /^[0-9a-f]{40}$/.test(p.tok) ? p.tok : ''; return p; }
    return null;
  }
  // 넘치면 오래된 것부터 버리되, answer 부터 버리고(그다음 start·state·review) 미션 끝(stage_done·finish·wrapup)은 남겨요
  function trimQueue() {
    var order = [/^answer$/, /^(start|state|review)$/];
    for (var k = 0; k < order.length && queue.length > QUEUE_MAX; k++) {
      var over = queue.length - QUEUE_MAX, out = [];
      for (var i = 0; i < queue.length; i++) {
        if (over > 0 && order[k].test(queue[i].e && queue[i].e.type)) { over--; continue; }
        out.push(queue[i]);
      }
      queue = out;
    }
    if (queue.length > QUEUE_MAX) queue = queue.slice(queue.length - QUEUE_MAX);
  }
  function saveQueue() {
    try { trimQueue(); } catch (e) {}
    lsSet(QUEUE_KEY, queue.length ? queue : null);
  }

  // ------------------------------------------------------------ 값 다듬기
  function str(v, max) {
    var s;
    if (v == null) return '';
    if (typeof v === 'object') {
      try { s = Object.keys(v).map(function (k) { return v[k]; }).filter(function (x) { return x != null && x !== ''; }).join(' / '); } catch (e) { s = ''; }
    } else s = String(v);
    s = s.replace(/[<>]/g, '').trim();
    return s.length > max ? s.slice(0, max) : s;
  }
  function int(v) { var n = Math.round(Number(v)); return isFinite(n) && n >= 0 ? n : 0; }
  function cleanText(v, max) { return String(v == null ? '' : v).replace(/<[^>]*>/g, '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max); }

  function makeEvent(type, d) {
    d = d || {};
    var e = { type: type, t: Date.now() };
    if (d.stage != null) e.stage = Math.min(6, int(d.stage));
    ['stars', 'correct', 'tries', 'best'].forEach(function (k) { if (d[k] != null) e[k] = int(d[k]); });
    if (type === 'answer') { e.q = str(d.q, 80); e.ok = !!d.ok; e.first = !!d.first; }
    if (type === 'review' || type === 'wrapup') ['n', 'ok', 'rate', 'miss', 'fixed'].forEach(function (k) { if (d[k] != null) e[k] = Math.min(999, Math.max(0, int(d[k]))); });
    if ((type === 'finish' || type === 'state') && d.card != null && d.card !== '') e.card = str(d.card, 1000);
    return e;
  }

  // ------------------------------------------------------------ 보내기
  function post(body, ms) {
    if (body && typeof body === 'object' && !body.grade) body.grade = GRADE;
    var ctrl = null, to = null;
    try { ctrl = new AbortController(); to = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, ms || TIMEOUT_MS); } catch (e) {}
    return fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'follow',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) { return r.json(); }).then(function (j) {
      clearTimeout(to);
      noteDD(j);
      return j && typeof j === 'object' ? j : { ok: false, error: 'server' };
    }, function () {
      clearTimeout(to);
      return { ok: false, error: 'network' };
    });
  }

  // 서버가 바쁘거나(busy) 깨어나는 중(콜드 스타트)일 때를 위해 몇 번 더 시도해요 (반 전체가 한꺼번에 눌러도 흩어지게 쉬는 시간에 무작위를 섞어요)
  function postRetry(body, tries, onWait, ms) {
    var n = 0;
    function go() {
      return post(body, ms).then(function (res) {
        var soft = res && !res.ok && (res.error === 'network' || res.error === 'busy' || res.error === 'server');
        if (soft && ++n < tries) {
          try { if (onWait) onWait(n + 1, tries); } catch (e) {}
          var d = Math.min(9000, 1500 * Math.pow(1.7, n - 1)) + Math.random() * 2000;
          return new Promise(function (ok) { setTimeout(ok, d); }).then(go);
        }
        return res;
      });
    }
    return go();
  }

  // 이 페이지에서 방금(20초 안) 떠나며 보낸 기록은 잠깐 기다려요 (탭만 잠깐 가렸다 돌아온 경우 바로 두 번 보내지 않게)
  function held(q, now) { return !!(q.b && q.b >= pageStart && now - q.b < BEACON_HOLD_MS); }
  // 옛 서버(dd 모름)에는 떠나며 보낸 answer·review 를 다시 보내지 않아요 (두 번 세어지니까). 미션 끝·state·start 는 두 번 가도 값이 같아요.
  function dropBeaconed(now) {
    if (serverDD) return;
    var n = queue.length;
    queue = queue.filter(function (q) { return !(q.b && !held(q, now) && /^(answer|review)$/.test(q.e && q.e.type)); });
    if (queue.length !== n) saveQueue();
  }
  function nextBatch() {
    if (!queue.length) return null;
    var now = Date.now();
    dropBeaconed(now);
    var h = null, items = [];
    for (var i = 0; i < queue.length && items.length < BATCH; i++) {
      var q = queue[i];
      if (held(q, now)) continue;
      if (!h) h = q;
      if (q.c === h.c && q.n === h.n && q.l === h.l) items.push(q);
    }
    if (!h) return null;
    return {
      items: items,
      body: { action: 'events', grade: GRADE, code: h.c, num: h.n, nick: h.k, lesson: h.l, events: items.map(function (q) { return q.e; }) }
    };
  }
  function removeItems(items) {
    queue = queue.filter(function (q) { return items.indexOf(q) < 0; });
    saveQueue();
  }

  function flush(force) {
    try {
      if (!endpoint || FREE || sending || !queue.length) return;
      if (!force && Date.now() < nextTry) return;
      var b = nextBatch();
      if (!b) return;
      sending = true;
      post(b.body).then(function (res) {
        sending = false;
        if (res.ok) {
          failCount = 0; nextTry = 0;
          removeItems(b.items);
          fixName(b.body.code, b.body.num, res.fixed);
          if (queue.length) setTimeout(function () { flush(true); }, 300);
          return;
        }
        if (res.error === 'noclass' || res.error === 'closed' || res.error === 'bad' || res.error === 'full' || res.error === 'grade') { // full: 서버 기록장이 가득 참 → 더 보내지 않아요(게임은 그대로)
          // 다시 보내도 안 되는 기록은 버려요
          var dead = (res.error === 'bad' || res.error === 'full') ? b.items : queue.filter(function (q) { return q.c === b.body.code; });
          removeItems(dead);
          if (profile && profile.code === b.body.code) {
            if (res.error === 'noclass') { setProfile(null); note = '반이 없어졌어요. 선생님께 새 반 코드를 받아 다시 참여해 주세요.'; }
            if (res.error === 'grade') { setProfile(null); note = cleanText(res.msg, 80) || '다른 학년 반 코드예요.'; }
            if (res.error === 'closed') note = '반이 닫혀 있어서 기록은 보내지 않아요.';
            render();
          }
          return;
        }
        failCount++;
        // 반 전체가 한꺼번에 다시 보내지 않게 0~3초 무작위를 섞어요
        nextTry = Date.now() + Math.min(MAX_BACKOFF_MS, FLUSH_MS * Math.pow(2, failCount - 1)) + Math.random() * 3000;
      });
    } catch (e) { sending = false; }
  }

  // 탭을 가리거나 페이지를 떠날 때: sendBeacon 으로 보내되 지우지 않고 표시(b)만 해요. 서버가 받았다고(ok) 할 때만 지워요.
  // (서버가 바빠 못 받았으면 20초 뒤 이 페이지나, 다음에 열리는 페이지가 다시 보내요)
  function beaconFlush() {
    try {
      if (!endpoint || FREE || !queue.length || !navigator.sendBeacon) return;
      var marked = false;
      for (var guard = 0; guard < 6; guard++) {
        var b = nextBatch();
        if (!b) break;
        var blob = new Blob([JSON.stringify(b.body)], { type: 'text/plain;charset=UTF-8' });
        if (!navigator.sendBeacon(endpoint, blob)) break;
        var now = Date.now();
        b.items.forEach(function (q) { q.b = now; });
        marked = true;
      }
      if (marked) saveQueue();
    } catch (e) {}
  }

  function startTimer() {
    if (timer || !endpoint) return;
    timer = setInterval(function () { flush(false); }, FLUSH_MS);
  }

  // ------------------------------------------------------------ 기록하기
  function track(type, data) {
    try {
      if (!endpoint || !profile) return;
      if (!/^(start|answer|stage_done|finish|state|review|wrapup)$/.test(String(type))) return;
      var e = makeEvent(String(type), data);
      var item = { c: profile.code, n: profile.num, k: profile.nick, l: lesson, e: e };
      if (type === 'state') {
        var sig = JSON.stringify([item.c, item.n, item.l, e.stage, e.stars, e.correct, e.tries, e.best, e.card]);
        if (sig === lastState) return;
        lastState = sig;
        // 아직 못 보낸 이전 state 는 새 것으로 바꿔요
        queue = queue.filter(function (q) { return !(q.e.type === 'state' && q.c === item.c && q.n === item.n && q.l === item.l); });
      }
      queue.push(item);
      saveQueue();
      startTimer();
      if (type === 'finish' || type === 'stage_done' || type === 'wrapup') {
        clearTimeout(soon);
        soon = setTimeout(function () { flush(true); }, 1000);
        clearTimeout(saveSoon);
        saveSoon = setTimeout(function () { pushSave(false); }, 2500); // 미션을 끝내면 이어하기 저장도 바로
      }
    } catch (e) {}
  }

  // ------------------------------------------------------------ 참여하기
  function setProfile(p) {
    profile = p;
    if (p) { FREE = false; lsSet(FREE_KEY, null); }
    lsSet(PROFILE_KEY, p);
    lastState = '';
  }

  // 선생님이 현황 화면에서 바꾼 이름(fixed)을 받으면 이 컴퓨터의 이름도 바꿔요
  function fixName(code, num, name) {
    name = cleanText(name, 12);
    if (!name || !profile || profile.code !== code || profile.num !== num || profile.nick === name) return;
    profile.nick = name; lsSet(PROFILE_KEY, profile); render();
    try { window.dispatchEvent(new CustomEvent('e3d-name', { detail: { code: code, num: num, nick: name } })); } catch (e) {} // 함께 하기(multi.js)에서 친구에게 보이는 이름도 바뀌게
  }

  function join(code, num, nick, cb) {
    postRetry({ action: 'join', code: code, num: num, nick: nick, lesson: lesson }, 4, null, UI_TIMEOUT_MS).then(function (res) {
      try { cb(res); } catch (e) {}
    });
  }

  // ------------------------------------------------------------ 이어하기 저장 (반 코드 + 번호)
  // 들어오면 서버가 '표(tok)'를 줘요. 그 표로 진행 상황을 서버에 올리고, 다른 컴퓨터에서 들어오면 내려받아요.
  // 서버에는 언제나 "더 많이 한 쪽"을 남겨요(뒤로 가지 않아요). 이 컴퓨터의 기록이 누구 것인지(OWNER_KEY)도 적어 둬요.
  var OWNER_KEY = 'english3d_owner';
  var syncing = false;    // 시작할 때 서버 진도를 불러오는 중 (레슨 고르기가 기다려요)
  var SAVE_MS = 90000;
  var remote = null;      // 마지막으로 알고 있는 서버 저장
  var lastPushed = '';
  var lastBeacon = '';    // 떠날 때 beacon 으로 쏜 저장 (받았는지는 몰라요)
  var saveTimer = null, saveSoon = null, savePending = false;
  var saveRetry = 0, saveRetryTimer = null, SAVE_RETRY_MAX = 5;
  function lsRaw(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsRawSet(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, String(v)); } catch (e) {} }
  function deepClean(v, depth) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'number') return isFinite(v) ? v : 0;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') return v.replace(/[<>&"`]/g, '').slice(0, 200);
    if (depth >= 5) return null;
    if (Array.isArray(v)) return v.slice(0, 60).map(function (x) { return deepClean(x, depth + 1); });
    if (typeof v === 'object') { var o = {}; Object.keys(v).slice(0, 60).forEach(function (k) { if (/^[A-Za-z0-9_]{1,24}$/.test(k)) o[k] = deepClean(v[k], depth + 1); }); return o; }
    return null;
  }
  function cleanLesson(s) {
    s = deepClean(s, 0); if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
    s.v = 1; // 게임은 v === 1 인 저장만 읽어요
    s.stage = Math.max(0, Math.min(6, int(s.stage)));
    ['stars', 'correct', 'tries', 'best', 'gems'].forEach(function (k) { if (s[k] != null) s[k] = Math.min(99999, int(s[k])); });
    if (!Array.isArray(s.th)) s.th = []; s.th = s.th.filter(function (x) { return typeof x === 'string' && x; }).slice(0, 12);
    if (Array.isArray(s.medals)) s.medals = s.medals.slice(0, 7).map(function (m) { return Math.max(0, Math.min(3, int(m))); }); else delete s.medals;
    if (s.card != null && (typeof s.card !== 'object' || Array.isArray(s.card))) s.card = null;
    return s;
  }
  function collect() {
    var b = { v: 1, L: {} };
    for (var n = 1; n <= 13; n++) { var s = lsGet('english3d_l' + n + '_v1'); if (s && typeof s === 'object') { s = cleanLesson(s); if (s) b.L[n] = s; } }
    var f = lsGet('english3d_fun_v1'); if (f && typeof f === 'object') b.fun = deepClean(f, 0);
    var d = int(lsRaw('english3d_deco')); if (d >= 1 && d <= 9) b.deco = d;
    var a = lsRaw('english3d_avatar'); if (a && /^[A-Za-z]{2,12}$/.test(a)) b.avatar = a;
    return b;
  }
  function hasProgress(b) {
    if (!b) return false;
    for (var k in (b.L || {})) { var s = b.L[k]; if (s && (s.stage > 0 || s.stars > 0)) return true; }
    return false;
  }
  function better(a, b) { return a.stage > b.stage || (a.stage === b.stage && (a.stars || 0) >= (b.stars || 0)) ? a : b; }
  function mergeLesson(a, b) {
    a = a ? cleanLesson(a) : null; b = b ? cleanLesson(b) : null;
    if (!a) return b; if (!b) return a;
    var w = better(a, b), o = w === a ? b : a, out = JSON.parse(JSON.stringify(w));
    var ma = a.medals || [], mb = b.medals || [], m = [];
    for (var i = 0; i < Math.max(ma.length, mb.length); i++) m.push(Math.max(ma[i] || 0, mb[i] || 0));
    if (m.length) out.medals = m;
    o.th.forEach(function (x) { if (out.th.indexOf(x) < 0 && out.th.length < 12) out.th.push(x); });
    out.gems = Math.max(a.gems || 0, b.gems || 0); out.best = Math.max(a.best || 0, b.best || 0);
    if (!out.card && o.card) out.card = o.card;
    if (a.wrapDone || b.wrapDone) out.wrapDone = 1;
    return out;
  }
  function mergeBlob(a, b) {
    a = a || { L: {} }; b = b || { L: {} };
    var out = { v: 1, L: {} };
    for (var n = 1; n <= 13; n++) { var m = mergeLesson((a.L || {})[n], (b.L || {})[n]); if (m) out.L[n] = m; }
    var fa = a.fun && typeof a.fun === 'object' ? a.fun : null, fb = b.fun && typeof b.fun === 'object' ? b.fun : null;
    if (fa || fb) {
      var f = deepClean(fa || fb, 0), g = fa && fb ? fb : null;
      if (g) {
        ['gems', 'stars', 'decoMax'].forEach(function (k) { f[k] = Math.max(int(f[k]), int(g[k])); });
        f.badges = f.badges && typeof f.badges === 'object' ? f.badges : {};
        Object.keys(g.badges && typeof g.badges === 'object' ? g.badges : {}).forEach(function (k) { var t = int(g.badges[k]); if (!f.badges[k] || (t && t < f.badges[k])) f.badges[k] = t || 1; });
      }
      f.fresh = [];
      out.fun = f;
    }
    out.deco = a.deco || b.deco || 0; if (!out.deco) delete out.deco;
    out.avatar = a.avatar || b.avatar || ''; if (!out.avatar) delete out.avatar;
    return out;
  }
  function sigOf(b) { try { return JSON.stringify([b.L, b.fun ? [b.fun.gems, b.fun.badges, b.fun.decoMax] : 0, b.deco || 0, b.avatar || '']); } catch (e) { return ''; } }
  function applyBlob(b) {
    for (var n = 1; n <= 13; n++) { var s = b && b.L ? cleanLesson(b.L[n]) : null; lsSet('english3d_l' + n + '_v1', s); }
    lsSet('english3d_fun_v1', b && b.fun ? deepClean(b.fun, 0) : null);
    lsRawSet('english3d_deco', b && b.deco ? int(b.deco) : null);
    if (b && b.avatar && /^[A-Za-z]{2,12}$/.test(b.avatar)) lsRawSet('english3d_avatar', b.avatar);
  }
  function titleShowing() { try { var t = document.querySelector('#title'); return !!(t && t.classList.contains('show')); } catch (e) { return false; } }
  /** 서버 저장(save)을 받아 이 컴퓨터 기록과 맞춰요. mode: 'merge'(내 기록) / 'server'(서버 것으로) / 'local'(이 컴퓨터 것을 내 것으로) / 'fresh'(처음부터) */
  function syncWith(save, mode) {
    var local = collect(), fin;
    remote = save && typeof save === 'object' ? save : null;
    if (mode === 'merge') fin = mergeBlob(local, remote);
    else if (mode === 'server') fin = mergeBlob(remote, null);
    else if (mode === 'local') fin = local;
    else fin = { v: 1, L: {} };
    lsRawSet(OWNER_KEY, profile ? profile.code + '|' + profile.num : null);
    var changed = sigOf(local) !== sigOf(fin);
    if (changed) applyBlob(fin);
    if (sigOf(fin) !== sigOf(mergeBlob(remote, null))) pushSave(true);
    else lastPushed = sigOf(fin);
    return changed;
  }
  function pushSave(force) {
    try {
      if (!endpoint || !profile || !profile.tok || savePending) return;
      var b = mergeBlob(collect(), remote), sig = sigOf(b);
      if (!force && sig === lastPushed) return;
      if (!hasProgress(b) && !b.fun) { lastPushed = sig; return; }
      savePending = true; var p = profile;
      post({ action: 'save', code: p.code, num: p.num, token: p.tok, data: b }).then(function (res) {
        try {
          savePending = false;
          if (res.ok) { lastPushed = sig; remote = b; saveRetry = 0; if (note === NOTE_OFFLINE) { note = ''; render(); } }
          else if (res.error === 'auth') { if (profile === p) { p.tok = ''; lsSet(PROFILE_KEY, p); note = NOTE_REAUTH; render(); } }
          else if (res.error !== 'bad' && saveRetry < SAVE_RETRY_MAX) {
            // 실패하면 8~15초 뒤 다시 (연속 5번까지). 그 뒤는 90초 타이머가 이어서 해요
            saveRetry++;
            clearTimeout(saveRetryTimer);
            saveRetryTimer = setTimeout(function () { pushSave(false); }, 8000 + Math.random() * 7000);
          }
        } catch (e) { savePending = false; }
      });
    } catch (e) { savePending = false; }
  }
  // 떠날 때 저장: beacon 은 서버가 받았는지 알 수 없어서 lastPushed 는 건드리지 않아요 (같은 내용으로 연달아 쏘는 것만 막아요)
  function beaconSave() {
    try {
      if (!endpoint || !profile || !profile.tok || !navigator.sendBeacon) return;
      var b = mergeBlob(collect(), remote), sig = sigOf(b);
      if (sig === lastPushed || sig === lastBeacon || (!hasProgress(b) && !b.fun)) return;
      var blob = new Blob([JSON.stringify({ action: 'save', code: profile.code, num: profile.num, token: profile.tok, data: b })], { type: 'text/plain;charset=UTF-8' });
      if (navigator.sendBeacon(endpoint, blob)) lastBeacon = sig;
    } catch (e) {}
  }
  function startSaveTimer() { if (saveTimer || !endpoint) return; saveTimer = setInterval(function () { pushSave(false); }, SAVE_MS); }
  var NOTE_REAUTH = '저장을 다시 이어요…';
  var NOTE_NOPIN = '';
  var NOTE_OFFLINE = '';

  // ------------------------------------------------------------ 시작 화면 UI
  var CSS = [
    '.net-box{margin:14px auto 4px;max-width:520px;text-align:left;font-size:16px;color:var(--ink,#1d3557)}',
    '.net-open{display:block;width:100%;border:2px dashed var(--teal,#2a9d8f);background:#f0faf8;color:var(--ink,#1d3557);border-radius:14px;padding:10px 14px;font:inherit;font-size:17px;cursor:pointer}',
    '.net-open:hover{background:#e3f5f1}',
    '.net-form{background:#f0faf8;border:2px solid var(--teal,#2a9d8f);border-radius:14px;padding:12px 14px}',
    '.net-form .net-title{font-size:17px;margin-bottom:8px}',
    '.net-row{display:flex;gap:8px;flex-wrap:wrap}',
    '.net-row label{display:flex;flex-direction:column;gap:3px;font-size:14px;flex:1 1 90px}',
    '.net-row label.net-wide{flex:2 1 140px}',
    '.net-box input{font:inherit;font-size:18px;padding:7px 9px;border-radius:10px;border:2px solid #cbd5e1;color:var(--ink,#1d3557);width:100%;box-sizing:border-box;-webkit-user-select:text;user-select:text}',
    '.net-box input:focus{outline:none;border-color:var(--teal,#2a9d8f)}',
    '.net-code{text-transform:uppercase;letter-spacing:3px}',
    '.net-btns{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}',
    '.net-btns button{border:0;border-radius:12px;padding:9px 16px;font:inherit;font-size:17px;cursor:pointer;background:var(--teal,#2a9d8f);color:#fff}',
    '.net-btns button.net-ghost{background:#e2e8f0;color:var(--ink,#1d3557)}',
    '.net-btns button:disabled{opacity:.6;cursor:wait}',
    '.net-msg{min-height:1.2em;margin-top:6px;font-size:14.5px;color:#c92a2a}',
    '.net-msg.net-good{color:var(--teal,#2a9d8f)}',
    '.net-hint{font-size:13.5px;color:#5c677d;margin-top:6px}',
    '.net-joined{background:#f0faf8;border-radius:14px;padding:9px 14px;font-size:16px;text-align:center}',
    '.net-joined b{color:var(--teal,#2a9d8f)}',
    '.net-link{background:none;border:0;padding:0;color:var(--accent,#e76f51);text-decoration:underline;cursor:pointer;font:inherit}',
    '.net-note{font-size:14px;color:#5c677d;margin-top:3px}',
    '.net-ask{margin-top:8px;padding:9px 11px;border-radius:12px;background:#fff8e6;border:2px solid #f4d58d;font-size:15.5px;word-break:keep-all}',
    '.net-pin{letter-spacing:6px}',
    '.net-joined.net-joined-free{background:none!important;padding:0!important;text-align:right}',
    'body.game #title .net-pill{background:rgba(42,157,143,.16);border:1px solid rgba(99,211,196,.5);color:var(--cream,#f5ecd7)}',
    '.net-pill{border:0;border-radius:14px;padding:6px 14px;font:inherit;font-size:15px;cursor:pointer;background:#eef2f7;color:var(--ink,#1d3557)}',
    '.net-teach{display:block;margin-top:6px;text-align:right;font-size:12px;color:inherit;opacity:.55}'
  ].join('\n');

  // 받침에 따라 '로' / '으로'
  function josa(word) {
    var c = String(word).charCodeAt(String(word).length - 1) - 0xAC00;
    if (c < 0 || c > 11171) return '(으)로';
    var j = c % 28;
    return j === 0 || j === 8 ? '로' : '으로';
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function buildUI() {
    var panel = document.querySelector('#title .panel');
    if (!panel || document.querySelector('.net-box')) return;
    var st = el('style'); st.textContent = CSS + '\n.net-form.net-main{border-width:3px;padding:16px 18px}.net-form.net-main .net-title{font-size:22px;margin-bottom:10px}.net-form.net-main .net-btns button[type=submit]{font-size:20px;padding:11px 26px}'; document.head.appendChild(st);

    var box = el('div', 'net-box');
    var openBtn = el('button', 'net-open', '🏫 우리 반으로 참여하기 (미리보기용)');
    openBtn.type = 'button';

    var form = el('form', 'net-form net-main');
    form.setAttribute('autocomplete', 'off');
    form.appendChild(el('div', 'net-title', '🏫 우리 반으로 참여하기'));
    var row = el('div', 'net-row');
    function field(label, attrs, cls) {
      var l = el('label', cls || '', label);
      var i = el('input');
      Object.keys(attrs).forEach(function (k) { i.setAttribute(k, attrs[k]); });
      l.appendChild(i); row.appendChild(l);
      return i;
    }
    var inCode = field('반 코드', { maxlength: '5', placeholder: 'ABCDE', class: 'net-code', autocapitalize: 'characters', spellcheck: 'false' });
    var inNum = field('번호', { type: 'number', min: '1', max: '99', inputmode: 'numeric', placeholder: '3' });
    var inNick = field('이름', { maxlength: '12', placeholder: '예: 김민수', spellcheck: 'false' }, 'net-wide');
    var nickLabel = inNick.parentNode; nickLabel.style.display = 'none'; // 명단에 이름이 없을 때만 보여요
    form.appendChild(row);
    var btns = el('div', 'net-btns');
    var goBtn = el('button', '', '참여'); goBtn.type = 'submit';
    var closeBtn = el('button', 'net-ghost', '닫기'); closeBtn.type = 'button';
    btns.appendChild(goBtn); btns.appendChild(closeBtn);
    form.appendChild(btns);
    var ask = el('div', 'net-ask'); ask.style.display = 'none'; form.appendChild(ask);
    var noteEl = el('div', 'net-msg'); form.appendChild(noteEl);
    var msg = el('div', 'net-msg');
    form.appendChild(msg);
    form.appendChild(el('div', 'net-hint', '반 코드는 선생님께 받아요. 번호를 고르면 내 이름이 나와요. 같은 반 코드·번호로 들어오면 다른 컴퓨터에서도 이어서 할 수 있어요.'));
    var teach = el('a', 'net-teach', '선생님: 반 코드 만들기'); teach.href = DASH_URL; teach.target = '_blank'; teach.rel = 'noopener'; form.appendChild(teach);

    var joined = el('div', 'net-joined');

    box.appendChild(openBtn); box.appendChild(form); box.appendChild(joined);
    var links = panel.querySelector('.links');
    if (links) panel.insertBefore(box, links); else panel.appendChild(box);

    ui = { box: box, openBtn: openBtn, form: form, joined: joined, inCode: inCode, inNum: inNum, inNick: inNick, ask: ask, goBtn: goBtn, closeBtn: closeBtn, noteEl: noteEl, msg: msg, edit: false, editing: false, step: 0 };

    function resetStep() { ui.step = 0; ui.freeAsk = false; nickLabel.style.display = 'none'; ask.style.display = 'none'; msg.textContent = ''; }
    openBtn.onclick = function () { ui.edit = true; resetStep(); render(); try { inCode.focus(); } catch (e) {} };
    closeBtn.onclick = function () { ui.edit = false; resetStep(); render(); };
    inCode.addEventListener('input', function () {
      var v = inCode.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
      if (v !== inCode.value) inCode.value = v;
      resetStep(); freeLook();
    });
    // AAAAA 일 때는 번호 칸이 필요 없어요
    function freeLook() { var f = inCode.value === FREE_CODE; inNum.parentNode.style.display = f ? 'none' : ''; if (!goBtn.disabled) goBtn.textContent = f ? '시작' : '참여'; }
    function goFree() {
      FREE = true; lsSet(FREE_KEY, 1); profile = null; note = ''; ui.edit = false; resetStep();
      inCode.value = ''; freeLook(); render();
      setTimeout(function () { try { var sb = document.getElementById('btnStart'); if (sb && !sb.disabled && titleShowing()) sb.click(); } catch (e) {} }, 80);
    }
    // AAAAA 는 선생님께 기록이 가지 않아요: 먼저 확인받아요 (확인 상자가 떠 있는 동안 다시 제출하면 상자만 그대로)
    function askFree() {
      if (ui.freeAsk && ask.style.display !== 'none') return;
      ui.freeAsk = true; msg.textContent = '';
      ask.textContent = ''; ask.style.display = '';
      ask.appendChild(el('b', '', 'AAAAA로 하면 선생님께 활동 기록이 가지 않아요.'));
      ask.appendChild(el('div', '', '우리 반 수업이라면 선생님께 받은 반 코드를 넣어 주세요.'));
      var bs = el('div', 'net-btns');
      var y = el('button', '', '반 코드 넣을게요'); y.type = 'button';
      var n = el('button', 'net-ghost', '그래도 시작'); n.type = 'button';
      y.onclick = function () { ui.freeAsk = false; ask.style.display = 'none'; inCode.value = ''; freeLook(); try { inCode.focus(); } catch (e) {} };
      n.onclick = function () { ui.freeAsk = false; ask.style.display = 'none'; goFree(); };
      bs.appendChild(y); bs.appendChild(n); ask.appendChild(bs);
      try { y.focus(); } catch (e) {}
    }
    ui.freeLook = freeLook;
    inNum.addEventListener('input', resetStep);

    function needName(hint) {
      ui.step = 1; nickLabel.style.display = ''; msg.className = 'net-msg'; msg.textContent = hint || '이름을 적고 한 번 더 「참여」를 눌러요.';
      try { inNick.focus(); } catch (e) {}
    }

    // 반 코드·번호로 들어가요 (nick 은 명단의 이름이거나 직접 적은 이름)
    function startLogin(code, num, nick) {
      goBtn.disabled = true; goBtn.textContent = '확인 중…'; msg.textContent = ''; ask.style.display = 'none';
      var done = function (res, mode) {
        setProfile({ code: code, num: num, nick: res.nick || nick, name: cleanText(res.name, 20), tok: typeof res.token === 'string' ? res.token : '' });
        note = ''; ui.edit = false; resetStep();
        startTimer(); flush(true); startSaveTimer(); startNameTimer();
        var changed = false;
        if (profile.tok) changed = syncWith(res.save || null, mode);
        if (changed && titleShowing()) { try { sessionStorage.setItem('english3d_synced', res.save ? '저장된 기록을 불러왔어요. 이어서 해요!' : '처음부터 시작해요!'); } catch (e) {} window.__e3dReloading = true; location.reload(); return; }
        if (profile.tok) note = '☁️ 자동으로 저장돼요.';
        render();
      };
      postRetry({ action: 'login', code: code, num: num, nick: nick, lesson: lesson }, 4, function (k, t) { goBtn.textContent = '연결 중… (' + k + '/' + t + ')'; msg.textContent = '서버가 바빠요. 자동으로 다시 해 보는 중이에요…'; }, UI_TIMEOUT_MS).then(function (res) {
        goBtn.disabled = false; goBtn.textContent = '참여'; msg.textContent = '';
        if (res.ok) {
          var me = code + '|' + num, owner = lsRaw(OWNER_KEY), local = collect();
          if (res.save) { done(res, owner === me ? 'merge' : 'server'); return; }
          if (owner === me || !hasProgress(local)) { done(res, 'local'); return; }
          if (owner && owner !== me) { done(res, 'fresh'); return; }
          // 이 컴퓨터에 주인 없는 기록이 있어요: 내 것인지 물어봐요 (같이 쓰는 컴퓨터에서 남의 기록을 이어받지 않게)
          ask.textContent = ''; ask.style.display = '';
          ask.appendChild(el('div', '', '이 컴퓨터에 하던 기록이 남아 있어요. 내가 하던 건가요?'));
          var bs = el('div', 'net-btns');
          var y = el('button', '', '네, 이어서 할게요'); y.type = 'button';
          var n = el('button', 'net-ghost', '아니요, 처음부터 할게요'); n.type = 'button';
          y.onclick = function () { ask.style.display = 'none'; done(res, 'local'); };
          n.onclick = function () { ask.style.display = 'none'; done(res, 'fresh'); };
          bs.appendChild(y); bs.appendChild(n); ask.appendChild(bs);
        } else if (res.error === 'network') {
          goBtn.textContent = '다시 눌러 참여'; msg.textContent = '연결이 안 돼요. 「다시 눌러 참여」를 눌러 보세요. 계속 안 되면 선생님께 말해요.';
        } else if ((res.error === 'bad' && /알 수 없는|비밀번호/.test(String(res.msg || ''))) || res.error === 'pin' || res.error === 'locked') {
          // 서버가 아직 예전 판이면 저장 없이 참여만 해요
          join(code, num, nick, function (r2) {
            if (r2.ok) { setProfile({ code: code, num: num, nick: r2.nick || nick, name: cleanText(r2.name, 20), tok: '' }); note = '저장 기능은 아직 준비 중이에요. 기록은 이 컴퓨터에 남아요.'; ui.edit = false; resetStep(); startTimer(); flush(true); startNameTimer(); render(); }
            else msg.textContent = r2.msg || '참여하지 못했어요. 반 코드를 다시 확인해 주세요.';
          });
        } else {
          if (res.error === 'busy' || res.error === 'server') { goBtn.textContent = '다시 눌러 참여'; msg.textContent = (res.msg || '서버가 바빠요.') + ' 계속 안 되면 선생님께 말해요.'; }
          else msg.textContent = res.msg || '참여하지 못했어요. 반 코드를 다시 확인해 주세요.';
        }
      });
    }

    form.onsubmit = function (ev) {
      try { ev.preventDefault(); } catch (e) {}
      var code = inCode.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
      var num = parseInt(inNum.value, 10);
      msg.className = 'net-msg';
      if (code === FREE_CODE) { askFree(); return false; }
      if (code.length !== 5) { msg.textContent = '반 코드 5글자를 적어 주세요.'; return false; }
      if (!(num >= 1 && num <= 99)) { msg.textContent = '번호를 1~99 숫자로 적어 주세요.'; return false; }
      if (ui.step === 1) {
        var nick = cleanText(inNick.value, 12);
        if (!nick) { msg.textContent = '이름을 적어 주세요.'; return false; }
        startLogin(code, num, nick);
        return false;
      }
      // 먼저 선생님 명단에서 이 번호의 이름을 찾아요
      goBtn.disabled = true; goBtn.textContent = '확인 중…'; msg.textContent = ''; ask.style.display = 'none';
      postRetry({ action: 'rosterGet', code: code, num: num }, 3, function () { msg.textContent = '서버가 바빠요. 자동으로 다시 해 보는 중이에요…'; }, UI_TIMEOUT_MS).then(function (res) {
        goBtn.disabled = false; goBtn.textContent = '참여'; msg.textContent = '';
        if (res.ok && res.nick) {
          ask.textContent = ''; ask.style.display = '';
          var q = el('div', '', ''); q.appendChild(el('b', '', num + '번 ' + res.nick)); q.appendChild(document.createTextNode(' 맞아요?'));
          q.style.fontSize = '19px'; ask.appendChild(q);
          var bs = el('div', 'net-btns');
          var y = el('button', '', '네, 맞아요'); y.type = 'button';
          var n = el('button', 'net-ghost', '아니에요'); n.type = 'button';
          y.onclick = function () { ask.style.display = 'none'; startLogin(code, num, res.nick); };
          n.onclick = function () { ask.style.display = 'none'; msg.textContent = '번호를 다시 확인해 주세요.'; try { inNum.focus(); inNum.select(); } catch (e) {} };
          bs.appendChild(y); bs.appendChild(n); ask.appendChild(bs);
        } else if (res.ok) {
          needName(res.has ? '명단에 없는 번호예요. 번호가 맞으면 이름을 적고 한 번 더 「참여」를 눌러요.' : '');
        } else if (res.error === 'bad') {
          needName(''); // 서버가 아직 예전 판이면 이름을 직접 적어요
        } else if (res.error === 'network') {
          msg.textContent = '연결이 안 돼요. 다시 눌러 보세요. 계속 안 되면 선생님께 말해요.';
        } else {
          msg.textContent = res.msg || '참여하지 못했어요. 반 코드를 다시 확인해 주세요.';
        }
      });
      return false;
    };

    // 주소에 ?class=ABCDE 가 있으면 반 코드를 미리 넣어 줘요
    try {
      var m = /[?&]class=([A-Za-z0-9]{5})(?:&|$)/.exec(location.search);
      if (m) {
        var c = m[1].toUpperCase();
        if (!profile || profile.code !== c) { inCode.value = c; ui.edit = true; }
      }
    } catch (e) {}
    render();
    if (!profile && !DEV && !FREE) setTimeout(function () { try { if (titleShowing() && !ui.joinedScrolled) { ui.joinedScrolled = 1; form.scrollIntoView({ block: 'center' }); } } catch (e) {} }, 700); // 참여 칸이 바로 보이게
  }

  // 반에 참여하기 전에는 '시작하기'가 눌리지 않아요 (참여 칸을 바꾸는 중에도 막아요)
  function gateStart() {
    var sb = document.getElementById('btnStart'); if (!sb || !ui) return;
    var must = !profile && !DEV && !FREE;
    var lock = !!ui.editing || must;
    ui.locked = lock;
    sb.disabled = lock; sb.classList.toggle('net-locked', lock);
    var h = document.getElementById('netStartHint');
    if (lock && !h) {
      h = el('div', 'net-starthint', '');
      h.id = 'netStartHint'; sb.parentNode.insertBefore(h, sb.nextSibling);
    }
    if (h) {
      h.textContent = must ? '⬆ 먼저 반 코드와 번호로 참여해 주세요. 그러면 시작할 수 있어요.' : "⚠️ 먼저 '참여' 단추를 눌러 주세요. (안 바꾸려면 '닫기')";
      h.style.display = lock ? '' : 'none';
    }
  }
  // 시작 화면에서 Enter 로 시작되는 길도 막아요
  addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && ui && ui.locked && titleShowing() && !(e.target && /^(INPUT|BUTTON|A|SELECT|TEXTAREA)$/.test(e.target.tagName))) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);

  function render() {
    if (!ui) return;
    var on = !!profile;
    var showF = on ? ui.edit : (DEV || FREE ? ui.edit : true);
    ui.editing = showF;
    gateStart();
    ui.openBtn.style.display = !on && DEV && !showF ? '' : 'none';
    ui.form.style.display = showF ? '' : 'none';
    ui.joined.style.display = (on || FREE) && !showF ? '' : 'none';
    ui.closeBtn.style.display = on || DEV || FREE ? '' : 'none';
    ui.noteEl.textContent = !on && note ? note : '';
    ui.joined.textContent = '';
    ui.joined.className = !on && FREE ? 'net-joined net-joined-free' : 'net-joined';
    if (on) {
      ui.joined.appendChild(document.createTextNode('🏫 '));
      var b = el('b', '', (profile.name ? profile.name + ' ' : '') + profile.num + '번 ' + profile.nick);
      ui.joined.appendChild(b);
      ui.joined.appendChild(document.createTextNode(josa(profile.nick) + ' 참여 중 · '));
      var ch = el('button', 'net-link', '다른 반/번호로 바꾸기'); ch.type = 'button';
      ch.onclick = function () {
        ui.edit = true; ui.step = 0; ui.msg.textContent = '';
        ui.inCode.value = profile.code; ui.inNum.value = profile.num; ui.inNick.value = '';
        render(); try { ui.inNum.focus(); ui.inNum.select(); } catch (e) {}
      };
      ui.joined.appendChild(ch);
      if (note) ui.joined.appendChild(el('div', 'net-note', note));
      else if (profile.tok) ui.joined.appendChild(el('div', 'net-note', '☁️ 자동으로 저장돼요.'));
    } else if (FREE) {
      var jc = el('button', 'net-pill', '🏫 반 코드'); jc.type = 'button'; jc.id = 'netOpen';
      jc.onclick = function () { ui.edit = true; ui.step = 0; ui.msg.textContent = ''; ui.inCode.value = ''; if (ui.freeLook) ui.freeLook(); render(); try { ui.inCode.focus(); } catch (e) {} };
      ui.joined.appendChild(jc);
    } else if (note && !showF) {
      ui.openBtn.textContent = '🏫 우리 반으로 참여하기 (미리보기용) · ' + note;
    } else {
      ui.openBtn.textContent = '🏫 우리 반으로 참여하기 (미리보기용)';
    }
  }

  // 선생님이 바꾼 이름을 가끔 확인해요 (참여·로그인·기록 보내기·함께 하기 확인 때도 받지만, 가만히 있는 학생을 위해)
  var nameTimer = null;
  function startNameTimer() {
    if (nameTimer || !endpoint) return;
    nameTimer = setInterval(function () {
      if (!profile || document.visibilityState !== 'visible') return;
      var p = profile;
      post({ action: 'join', code: p.code, num: p.num, nick: p.nick, lesson: lesson }).then(function (res) { if (res.ok && profile === p) fixName(p.code, p.num, res.fixed); });
    }, NAME_MS);
  }

  // 저장용 표(token)를 조용히 받아 와요: 비밀번호가 없어져서 반 코드 + 번호만으로 돼요
  function relogin(p) {
    try {
      postRetry({ action: 'login', code: p.code, num: p.num, nick: p.nick, lesson: lesson }, 4, null, UI_TIMEOUT_MS).then(function (res) {
        syncing = false;
        if (profile === p && res.ok) fixName(p.code, p.num, res.fixed);
        if (profile !== p || !res.ok || typeof res.token !== 'string' || !res.token) return;
        p.tok = res.token; lsSet(PROFILE_KEY, p);
        var owner = lsRaw(OWNER_KEY), me = p.code + '|' + p.num;
        var changed = syncWith(res.save || null, owner && owner !== me ? 'server' : 'merge');
        startSaveTimer();
        var once = false; try { once = !sessionStorage.getItem('english3d_reloaded'); } catch (e) {}
        if (changed && titleShowing() && once) { try { sessionStorage.setItem('english3d_reloaded', '1'); sessionStorage.setItem('english3d_synced', '다른 곳에서 하던 기록을 불러왔어요!'); } catch (e) {} window.__e3dReloading = true; location.reload(); return; }
        if (note === NOTE_REAUTH) note = '';
        render();
      });
    } catch (e) {}
  }

  // ------------------------------------------------------------ 시작
  function init(opts) {
    try {
      if (inited) return;
      inited = true;
      if (opts && /^L\d{1,2}$/i.test(String(opts.lesson || ''))) lesson = String(opts.lesson).toUpperCase();
      if (!endpoint) return;
      try { FREE = !SOLO && lsGet(FREE_KEY) === 1; } catch (e) {}
      profile = SOLO || FREE ? null : loadProfile();
      if (!profile && !SOLO && !DEV) FREE = true; // 참여 전: 반 코드 없이 바로 시작(기록은 이 기기에만, 함께 하기는 반 코드로)
      if (!profile && !DEV && !FREE) { try { if (/[?&](go|portal|skip)\b/.test(location.search)) { location.replace(location.pathname); return; } } catch (e) {} } // 참여 없이 단원 안으로 바로 들어오는 주소도 시작 화면으로
      var q = lsGet(QUEUE_KEY);
      queue = Array.isArray(q) ? q.filter(function (x) { return x && x.e && x.c && x.l; }) : [];

      var ready = function () { try { buildUI(); } catch (e) {} };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ready); else ready();

      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden') { beaconFlush(); beaconSave(); }
        else { flush(true); lastBeacon = ''; pushSave(false); } // 다시 보이면 떠날 때 쏜 저장도 서버에 확인받아요
      });
      window.addEventListener('pagehide', function () { beaconFlush(); beaconSave(); });
      window.addEventListener('online', function () { flush(true); });

      if (profile) {
        // 반이 아직 있는지 조용히 확인해요 (이 단원 참여도 같이 알려요)
        var p = profile;
        join(p.code, p.num, p.nick, function (res) {
          if (res.ok) {
            fixName(p.code, p.num, res.fixed);
            if (res.name && profile === p) { p.name = cleanText(res.name, 20); lsSet(PROFILE_KEY, p); render(); }
            if (note && note.indexOf('☁️') !== 0 && note !== NOTE_REAUTH) { note = ''; render(); }
          } else if (res.error === 'noclass' && profile === p) {
            setProfile(null); note = '반이 없어졌어요. 선생님께 새 반 코드를 받아 다시 참여해 주세요.'; render();
          } else if (res.error === 'grade' && profile === p) {
            setProfile(null); note = cleanText(res.msg, 80) || '다른 학년 반 코드예요.'; render();
          } else if (res.error === 'closed' && profile === p) {
            note = '반이 닫혀 있어서 기록은 보내지 않아요.'; render();
          }
        });
      }
      if (profile) syncing = true;
      if (profile && profile.tok) {
        var p2 = profile;
        postRetry({ action: 'load', code: p2.code, num: p2.num, token: p2.tok }, 4, null, UI_TIMEOUT_MS).then(function (res) {
          if (res.error !== 'auth' || profile !== p2) syncing = false;
          if (profile !== p2) return;
          if (res.ok) {
            var owner = lsRaw(OWNER_KEY), me = p2.code + '|' + p2.num;
            var changed = syncWith(res.save || null, owner && owner !== me ? 'server' : 'merge');
            var once = false; try { once = !sessionStorage.getItem('english3d_reloaded'); } catch (e) {}
            if (changed && titleShowing() && once) { try { sessionStorage.setItem('english3d_reloaded', '1'); sessionStorage.setItem('english3d_synced', '다른 곳에서 하던 기록을 불러왔어요!'); } catch (e) {} window.__e3dReloading = true; location.reload(); }
          } else if (res.error === 'auth') { p2.tok = ''; lsSet(PROFILE_KEY, p2); relogin(p2); }
        });
        startSaveTimer();
      } else if (profile) relogin(profile);
      try { var sm = sessionStorage.getItem('english3d_synced'); if (sm) { sessionStorage.removeItem('english3d_synced'); note = '☁️ ' + sm; setTimeout(render, 0); } } catch (e) {}
      if (!FREE && (queue.length || profile)) { startTimer(); setTimeout(function () { flush(true); }, 1500); }
      if (profile) startNameTimer();
    } catch (e) {}
  }

  window.NET = {
    init: init,
    track: track,
    flush: function () { flush(true); },
    enabled: function () { return !!endpoint; },
    joined: function () { return !!(endpoint && profile); },
    profile: function () { return profile ? { code: profile.code, num: profile.num, nick: profile.nick, name: profile.name || '' } : null; },
    fixName: fixName,
    grade: function () { return GRADE; },
    solo: function () { return DEV; },
    free: function () { return FREE; },
    syncing: function () { return syncing; },
    pending: function () { return queue.length; },
    saving: function () { return !!(endpoint && profile && profile.tok); },
    saveNow: function () { pushSave(true); },
    /** 이 단원 기록만 지워요(다른 단원·보석·꾸미기는 그대로). 서버 저장에서도 이 단원을 빼서 올리고, 끝나면 cb */
    resetLesson: function (n, cb) {
      var done = false, fin = function () { if (!done) { done = true; try { cb && cb(); } catch (e) {} } };
      setTimeout(fin, 9000);
      try {
        lsSet('english3d_l' + n + '_v1', null); lsSet('english3d_l' + n + '_v1_rv', null);
        if (remote && remote.L) { remote = JSON.parse(JSON.stringify(remote)); delete remote.L[n]; }
        if (!endpoint || !profile) { fin(); return; }
        var left = 1;
        var one = function () { if (--left <= 0) fin(); };
        // 선생님 화면의 이 학생 기록도 0으로 맞춰요 (서버가 reset 종류는 받지 않아서 state 로 보내요)
        var p = profile, ev = makeEvent('state', { stage: 0, stars: 0, correct: 0, tries: 0, best: 0 });
        left++; post({ action: 'events', code: p.code, num: p.num, nick: p.nick, lesson: lesson, events: [ev] }).then(one, one);
        if (p.tok) {
          var b = mergeBlob(collect(), remote); lastPushed = sigOf(b);
          left++; post({ action: 'save', code: p.code, num: p.num, token: p.tok, data: b }).then(function (res) { if (res.ok) remote = b; one(); }, one);
        }
        one();
      } catch (e) { fin(); }
    }
  };
})();
// 딴짓 살피기(watch.js): 선생님 현황 화면에 '가만히·놀이만·장난' 표시. net.js 와 같은 폴더에서 불러와요.
try { (function () { var n = document.querySelector('script[src$="net.js"]'); if (n && !new URLSearchParams(location.search).has('autotest')) { var s = document.createElement('script'); s.src = n.getAttribute('src').replace(/net\.js$/, 'watch.js'); document.head.appendChild(s); } })(); } catch (e) {}

