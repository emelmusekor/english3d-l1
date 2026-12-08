/* 영어 3D · 딴짓 살피기 (선생님 현황 화면용)
 * 학생 화면에는 아무것도 보이지 않아요. 지금 상태를 정해서, 30초마다 서버에 가는 '접속 상태 알림(presence)'의 status 끝에 붙여요.
 *   z + 종류 + 분     (분: a=0분 · b=1분 … z=25분 이상)
 *   i  💤 손 놓고 가만히   : 키보드·마우스·터치 입력이 60초 넘게 없음 (다른 창을 보고 있을 때도 여기에 들어가요)
 *   s  😜 친구에게 장난    : 2분 동안 미션 진행 없이 친구에게 가위바위보·스티커·사진·짝꿍 신호를 6번 넘게 보냄
 *   p  🎈 놀이만          : 3분 동안 미션 진행(대답·미션 시작·끝·복습)이 없고, 그동안 놀이기구·놀이 관문에 45초 넘게 있음
 *   w  🚶 진행 없이 돌아다님: 5분 동안 미션 진행 없이 움직이기만 함 (길을 잃은 경우일 수도 있어요)
 * 단원을 다 끝낸 뒤의 놀이·돌아다니기(p·w)는 표시하지 않아요.
 * 함께 하기가 꺼진 단원(롯데월드)처럼 multi.js 가 알림을 보내지 않으면 이 파일이 직접 보내요(상태가 있을 때와 막 풀렸을 때만).
 * 서버(Code.gs)는 그대로예요: presence 의 status 는 영어 소문자 8자까지 받아서 선생님 현황 화면에 그대로 돌려줘요.
 */
(function () {
  if (window.WATCH) return;
  var qs; try { qs = new URLSearchParams(location.search); } catch (e) { return; }
  if (qs.has('autotest')) return;

  var IDLE_MS = 60000, PLAY_MS = 180000, PLAY_SEC = 45, WANDER_MS = 300000, SOC_MS = 120000, SOC_N = 6, MAX_STAGE = 6;
  var t0 = Date.now(), lastInput = t0, lastLearn = t0, stage = 0, finished = false, wasStarted = false;
  var playLog = [], soc = [];
  var forced = qs.get('watch'); // 개발용: ?watch=i 처럼 상태를 억지로 정해요

  function G() { return window.__mp || {}; }
  function started() { try { return !!G().started; } catch (e) { return false; } }
  function touch() { lastInput = Date.now(); }
  ['keydown', 'pointerdown', 'touchstart', 'wheel'].forEach(function (t) { addEventListener(t, touch, { capture: true, passive: true }); });
  var moveT = 0;
  addEventListener('pointermove', function () { var n = Date.now(); if (n - moveT > 2000) { moveT = n; touch(); } }, { capture: true, passive: true });
  addEventListener('mousemove', function () { var n = Date.now(); if (n - moveT > 2000) { moveT = n; touch(); } }, { capture: true, passive: true }); // 시점 고정(pointer lock) 중에도 와요

  // 미션 진행: 게임이 서버에 남기는 기록(NET.track)을 옆에서 봐요
  function learned(type, data) {
    if (!/^(start|answer|stage_done|finish|review|wrapup)$/.test(String(type))) return;
    lastLearn = Date.now();
    var s = data && data.stage != null ? +data.stage : NaN;
    if (type === 'stage_done' && s >= 0) s += 1;
    if (s >= 0) stage = Math.max(type === 'start' ? 0 : stage, s);
    if (type === 'finish' || type === 'wrapup' || stage >= MAX_STAGE) finished = true;
  }
  try {
    var N = window.NET;
    if (N && N.track && !N.track.__w) {
      var orig = N.track;
      N.track = function (type, data) { try { learned(type, data); } catch (e) {} return orig.apply(this, arguments); };
      N.track.__w = 1;
    }
  } catch (e) {}

  setInterval(function () {
    var n = Date.now(), on = started();
    if (on && !wasStarted) { lastLearn = n; lastInput = n; } // 시작 화면에 있던 시간은 빼요
    wasStarted = on;
    if (!on) return;
    try { var P = window.PLAY; if (P && (P.riding || P.gate)) playLog.push(n); } catch (e) {}
    while (playLog.length && n - playLog[0] > PLAY_MS) playLog.shift();
    while (soc.length && n - soc[0] > SOC_MS) soc.shift();
  }, 1000);

  function letter(ms) { return String.fromCharCode(97 + Math.max(0, Math.min(25, Math.floor(ms / 60000)))); }
  function code() {
    if (!started()) return '';
    if (forced && /^[ispw]$/.test(forced)) return 'z' + forced + 'c';
    var n = Date.now(), noLearn = n - lastLearn;
    if (n - lastInput >= IDLE_MS) return 'zi' + letter(n - lastInput);
    if (soc.length >= SOC_N && noLearn >= SOC_MS) return 'zs' + letter(noLearn);
    if (!finished && noLearn >= PLAY_MS && playLog.length >= PLAY_SEC) return 'zp' + letter(noLearn);
    if (!finished && noLearn >= WANDER_MS) return 'zw' + letter(noLearn);
    return '';
  }

  // multi.js 가 없거나 꺼진 단원이면 직접 알려요
  var lastSent = '', sentAt = 0, busy = false;
  function selfBeat() {
    try {
      var g = G(), n = Date.now();
      var mpOn = window.MULTI && !(g.L && g.L.noMulti);
      if (mpOn) return;
      var N = window.NET, prof = N && N.joined && N.joined() && N.profile && N.profile();
      var ep = window.NET_CONFIG && window.NET_CONFIG.endpoint;
      if (!prof || !ep || busy || !started()) return;
      var c = code();
      if (!c && !lastSent) return;
      if (c === lastSent && n - sentAt < 30000) return;
      var lessonId = /^L\d{1,2}$/.test(String(g.L && g.L.id)) ? g.L.id : 'L1';
      var body = { action: 'presence', grade: N.grade ? N.grade() : undefined, code: prof.code, num: prof.num, nick: prof.nick, lesson: lessonId, strat: 0, peers: 0, fail: 0, status: ('off' + c).slice(0, 8) };
      busy = true;
      fetch(ep, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body), redirect: 'follow' })
        .then(function (r) { return r.json(); })
        .then(function (res) { busy = false; if (res && res.ok) { lastSent = c; sentAt = n; } })
        .catch(function () { busy = false; });
    } catch (e) { busy = false; }
  }
  setInterval(selfBeat, 5000);

  window.WATCH = {
    code: code,
    mark: function (kind) { if (kind === 's') soc.push(Date.now()); },
    debug: function () { var n = Date.now(); return { code: code(), idle: Math.round((n - lastInput) / 1000), noLearn: Math.round((n - lastLearn) / 1000), play: playLog.length, soc: soc.length, stage: stage, finished: finished }; },
    _set: function (o) { o = o || {}; var n = Date.now(); if (o.idle != null) lastInput = n - o.idle * 1000; if (o.noLearn != null) lastLearn = n - o.noLearn * 1000; if (o.play != null) { playLog = []; for (var i = 0; i < o.play; i++) playLog.push(n); } if (o.soc != null) { soc = []; for (var j = 0; j < o.soc; j++) soc.push(n); } }
  };
})();
