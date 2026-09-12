/* 星宇全能售后培训 - 练习与考核核心逻辑 */
(function () {
  'use strict';

  var DATA_URL = 'questions.json';
  var PRACTICE_KEY = 'xingyu-practice';
  var EXAM_HISTORY_KEY = 'xingyu-exam-history';
  var EXAM_CURRENT_KEY = 'xingyu-exam-current';

  var db = null;
  var state = {
    mode: 'practice',
    filterModule: 'all',
    questions: [],
    current: 0,
    answers: {},
    marked: [],
    name: '',
    examStart: null,
    timer: null,
    remaining: 0,
    submitted: false,
    pendingRender: false,
    warned300: false,
    warned60: false
  };

  var ui = {};

  /* ================= 加载题库 ================= */
  function shuffleArray(arr) {
    for (var i = arr.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }

  function randomizeBank() {
    shuffleArray(db.questions);
    db.questions.forEach(function (q) {
      if (q.type === 'single-choice' && q.options && q.options.length) shuffleArray(q.options);
      if (q.type === 'match') {
        if (q.left && q.left.length) shuffleArray(q.left);
        if (q.right && q.right.length) shuffleArray(q.right);
      }
    });
  }

  function buildQuestionsFromOrder(order, filterModule) {
    var byId = {};
    db.questions.forEach(function (q) { byId[q.id] = q; });
    var list = [];
    if (order && order.length) {
      order.forEach(function (id) { if (byId[id]) list.push(byId[id]); });
    }
    if (!list.length) {
      list = (filterModule && filterModule !== 'all')
        ? db.questions.filter(function (q) { return q.module === filterModule; })
        : db.questions.slice();
    }
    return list;
  }

  function loadDB(callback) {
    fetch(DATA_URL)
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) { db = d; randomizeBank(); callback(); })
      .catch(function (e) {
        console.error('题库加载失败', e);
        var box = document.getElementById('app');
        if (box) box.innerHTML = '<div class="empty-tip">题库加载失败：' + e.message + '，请确认 questions.json 存在。</div>';
      });
  }

  /* ================= 状态 ================= */
  function initState() {
    state.mode = document.body.getAttribute('data-mode') || 'practice';
    state.filterModule = 'all';
    state.current = 0;
    state.answers = {};
    state.marked = [];
    state.name = '';
    state.examStart = null;
    state.timer = null;
    state.remaining = 0;
    state.submitted = false;
    state.warned300 = false;
    state.warned60 = false;
    ui.questionWrap = document.getElementById('question-wrap');
    ui.navNumbers = document.getElementById('nav-numbers');
    ui.navStats = document.getElementById('nav-stats');
    ui.progressFill = document.getElementById('progress-fill');
    ui.questionCounter = document.getElementById('question-counter');
  }

  /* ================= 工具 ================= */
  function filteredQuestions() {
    if (state.filterModule === 'all') return db.questions.slice();
    return db.questions.filter(function (q) { return q.module === state.filterModule; });
  }

  function getModuleName(id) {
    var m = db.modules.filter(function (x) { return x.id === id; })[0];
    return m ? m.name : id;
  }

  function typeLabel(t) {
    if (t === 'single-choice') return '单选题';
    if (t === 'judge') return '判断题';
    if (t === 'match') return '连线题';
    return t;
  }

  function hasAnswer(id) {
    var a = state.answers[id];
    if (a === undefined || a === null || a === '') return false;
    if (typeof a === 'object') return Object.keys(a).length > 0;
    return true;
  }

  function getMatchAnswer(qid) {
    var a = state.answers[qid];
    if (a && typeof a === 'object') return a;
    if (typeof a === 'string') { try { return JSON.parse(a); } catch (e) { return null; } }
    return null;
  }

  function isMatchComplete(q) {
    var pairs = getMatchAnswer(q.id) || {};
    return Object.keys(pairs).length === q.left.length;
  }

  /* ================= 导航 ================= */
  function renderNav() {
    if (!ui.navNumbers) return;
    ui.navNumbers.innerHTML = '';
    state.questions.forEach(function (q, i) {
      var el = document.createElement('button');
      el.className = 'qnum';
      el.textContent = i + 1;
      el.title = '第' + (i + 1) + '题';
      if (hasAnswer(q.id)) el.classList.add('answered');
      if (i === state.current) el.classList.add('current');
      if (state.marked.indexOf(q.id) >= 0) el.classList.add('marked');
      el.addEventListener('click', function () { gotoQuestion(i); });
      ui.navNumbers.appendChild(el);
    });
    updateStats();
  }

  function updateStats() {
    var answered = state.questions.filter(function (q) { return hasAnswer(q.id); }).length;
    var total = state.questions.length;
    if (ui.navStats) {
      ui.navStats.innerHTML = '已答：<b>' + answered + '</b>题　未答：<b>' + (total - answered) + '</b>题　标记：<b>' + state.marked.length + '</b>题';
    }
    if (ui.progressFill) ui.progressFill.style.width = (total ? answered / total * 100 : 0) + '%';
    if (ui.questionCounter) ui.questionCounter.textContent = '第 ' + (state.current + 1) + ' / ' + total + ' 题';
  }

  function gotoQuestion(i) {
    if (i < 0 || i >= state.questions.length) return;
    state.current = i;
    renderQuestion();
    renderNav();
    saveState();
  }

  /* ================= 渲染题目 ================= */
  function renderQuestion() {
    var wrap = ui.questionWrap;
    if (!wrap) return;
    var q = state.questions[state.current];
    if (!q) { wrap.innerHTML = '<div class="empty-tip">该模块暂无题目。</div>'; return; }

    var html = '';
    html += '<div class="q-head">';
    html += '<span class="q-index">' + (state.current + 1) + '</span>';
    html += '<span class="q-type">' + typeLabel(q.type) + '</span>';
    html += '<span class="q-module">' + getModuleName(q.module) + '</span>';
    html += '<span class="q-score">' + q.score + '分</span>';
    html += '</div>';
    html += '<div class="q-text">' + q.question + '</div>';

    if (q.type === 'single-choice') html += renderOptions(q);
    else if (q.type === 'judge') html += renderJudge(q);
    else if (q.type === 'match') html += renderMatch(q);

    html += '<div class="feedback" id="feedback"></div>';
    html += renderActions(q);

    wrap.innerHTML = html;
    bindQuestionEvents(q);
    if (state.mode === 'practice' && hasAnswer(q.id)) showPracticeFeedback(q);
    renderNav();
  }

  function renderOptions(q) {
    var locked = state.mode === 'practice' && hasAnswer(q.id);
    var html = '<div class="options">';
    q.options.forEach(function (o) {
      var cls = 'option';
      var mark = '';
      if (state.mode === 'practice' && hasAnswer(q.id)) {
        if (o.key === q.answer) { cls += ' correct'; mark = '<span class="opt-mark" style="color:var(--ok)">✓</span>'; }
        else if (o.key === state.answers[q.id]) { cls += ' wrong'; mark = '<span class="opt-mark" style="color:var(--err)">✗</span>'; }
        else cls += ' disabled';
      } else {
        if (o.key === state.answers[q.id]) cls += ' selected';
      }
      html += '<div class="' + cls + '" data-key="' + o.key + '">';
      html += '<span class="opt-key">' + o.key + '</span>';
      html += '<span>' + o.text + '</span>';
      html += mark;
      html += '</div>';
    });
    html += '</div>';
    return html;
  }

  function renderJudge(q) {
    var locked = state.mode === 'practice' && hasAnswer(q.id);
    var html = '<div class="judge-btns">';
    [true, false].forEach(function (val) {
      var cls = 'judge-btn';
      if (state.mode === 'practice' && hasAnswer(q.id)) {
        if (val === q.answer) cls += ' correct';
        else if (val === state.answers[q.id]) cls += ' wrong';
        else cls += ' disabled';
      } else if (val === state.answers[q.id]) {
        cls += (val ? ' selected-true' : ' selected-false');
      }
      html += '<button class="' + cls + '" data-val="' + val + '">' + (val ? '√ 正确' : '× 错误') + '</button>';
    });
    html += '</div>';
    return html;
  }

  function renderMatch(q) {
    var pairs = getMatchAnswer(q.id) || {};
    var locked = state.mode === 'practice' && isMatchComplete(q);
    var html = '';

    html += '<div class="pair-status">操作提示：先点击左侧一项，再点击右侧对应项完成配对；点击已配对的左侧项可取消。';
    var pairText = [];
    q.left.forEach(function (l) {
      if (pairs[l.key] !== undefined) {
        var rt = q.right.filter(function (r) { return r.key === pairs[l.key]; })[0];
        if (rt) pairText.push('<b>' + l.text + ' → ' + rt.text + '</b>');
      }
    });
    html += '<br>当前配对：' + (pairText.length ? pairText.join('，') : '（尚未配对）');
    html += '</div>';

    html += '<div class="match-area">';
    html += '<div class="match-col"><h4>左（项目）</h4>';
    q.left.forEach(function (l) {
      var cls = 'match-item left-item';
      if (pairs[l.key] !== undefined) cls += ' paired';
      if (locked) {
        if (pairs[l.key] === q.answer[l.key]) cls += ' correct';
        else cls += ' wrong';
        cls += ' disabled';
      }
      var tag = '';
      if (pairs[l.key] !== undefined) {
        var rt2 = q.right.filter(function (r) { return r.key === pairs[l.key]; })[0];
        tag = '<span class="pair-tag">→ ' + (rt2 ? rt2.text : '') + '</span>';
      }
      html += '<div class="' + cls + '" data-key="' + l.key + '">';
      html += '<span>' + l.text + '</span>' + tag;
      html += '</div>';
    });
    html += '</div>';

    html += '<div class="match-col"><h4>右（选项）</h4>';
    q.right.forEach(function (r) {
      var cls = 'match-item right-item';
      if (locked) cls += ' disabled';
      var tag = '';
      var linked = null;
      q.left.forEach(function (l) { if (pairs[l.key] === r.key) linked = l; });
      if (linked) {
        cls += ' paired';
        if (locked) cls += (q.answer[linked.key] === r.key ? ' correct' : ' wrong');
        tag = '<span class="pair-tag">← ' + linked.text + '</span>';
      }
      html += '<div class="' + cls + '" data-key="' + r.key + '">';
      html += '<span>' + r.text + '</span>' + tag;
      html += '</div>';
    });
    html += '</div>';
    html += '</div>';
    return html;
  }

  function renderActions(q) {
    var html = '<div class="q-actions">';
    html += '<button class="btn btn-secondary" id="btn-prev"' + (state.current === 0 ? ' disabled' : '') + '>上一题</button>';
    html += '<button class="btn btn-secondary" id="btn-next"' + (state.current >= state.questions.length - 1 ? ' disabled' : '') + '>下一题</button>';
    var marked = state.marked.indexOf(q.id) >= 0;
    html += '<button class="btn btn-mark' + (marked ? ' marked' : '') + '" id="btn-mark">' + (marked ? '已标记 ★' : '标记') + '</button>';
    if (state.mode === 'exam') {
      html += '<button class="btn btn-danger" id="btn-submit" style="margin-left:auto">交卷</button>';
    } else {
      html += '<button class="btn btn-secondary" id="btn-reset" style="margin-left:auto">重新练习</button>';
    }
    html += '</div>';
    return html;
  }

  /* ================= 事件绑定 ================= */
  function bindQuestionEvents(q) {
    var wrap = ui.questionWrap;
    if (!wrap) return;

    if (q.type === 'single-choice') {
      wrap.querySelectorAll('.option').forEach(function (el) {
        el.addEventListener('click', function () {
          if (state.mode === 'practice' && hasAnswer(q.id)) return;
          if (state.pendingRender) return;
          state.answers[q.id] = el.dataset.key;
          saveState();
          if (state.mode === 'practice') {
            state.pendingRender = true;
            wrap.querySelectorAll('.option').forEach(function (o) { o.classList.remove('selected'); });
            el.classList.add('selected');
            setTimeout(function () { state.pendingRender = false; renderQuestion(); }, 350);
          } else {
            renderQuestion();
          }
        });
      });
    }

    if (q.type === 'judge') {
      wrap.querySelectorAll('.judge-btn').forEach(function (el) {
        el.addEventListener('click', function () {
          if (state.mode === 'practice' && hasAnswer(q.id)) return;
          if (state.pendingRender) return;
          state.answers[q.id] = el.dataset.val === 'true';
          saveState();
          if (state.mode === 'practice') {
            state.pendingRender = true;
            wrap.querySelectorAll('.judge-btn').forEach(function (b) { b.classList.remove('selected-true'); b.classList.remove('selected-false'); });
            el.classList.add(el.dataset.val === 'true' ? 'selected-true' : 'selected-false');
            setTimeout(function () { state.pendingRender = false; renderQuestion(); }, 350);
          } else {
            renderQuestion();
          }
        });
      });
    }

    if (q.type === 'match') bindMatchEvents(q);

    var prev = document.getElementById('btn-prev');
    if (prev) prev.addEventListener('click', function () { gotoQuestion(state.current - 1); });

    var next = document.getElementById('btn-next');
    if (next) next.addEventListener('click', function () { gotoQuestion(state.current + 1); });

    var mark = document.getElementById('btn-mark');
    if (mark) mark.addEventListener('click', function () {
      toggleMark(q.id);
      renderQuestion();
    });

    var submit = document.getElementById('btn-submit');
    if (submit) submit.addEventListener('click', confirmSubmit);

    var reset = document.getElementById('btn-reset');
    if (reset) reset.addEventListener('click', confirmReset);
  }

  function bindMatchEvents(q) {
    var wrap = ui.questionWrap;
    var selected = null;
    var locked = function () { return state.mode === 'practice' && isMatchComplete(q); };

    function refresh() {
      saveState();
      renderQuestion();
    }

    wrap.querySelectorAll('.left-item').forEach(function (el) {
      el.addEventListener('click', function () {
        var pairs = getMatchAnswer(q.id) || {};
        if (pairs[el.dataset.key] !== undefined && !selected) {
          delete pairs[el.dataset.key];
          state.answers[q.id] = pairs;
          refresh();
          return;
        }
        if (locked()) return;
        wrap.querySelectorAll('.left-item').forEach(function (x) { x.classList.remove('selected'); });
        selected = el.dataset.key;
        el.classList.add('selected');
      });
    });

    wrap.querySelectorAll('.right-item').forEach(function (el) {
      el.addEventListener('click', function () {
        if (locked()) return;
        if (!selected) return;
        var pairs = getMatchAnswer(q.id) || {};
        pairs[selected] = el.dataset.key;
        state.answers[q.id] = pairs;
        selected = null;
        refresh();
      });
    });
  }

  function toggleMark(qid) {
    var i = state.marked.indexOf(qid);
    if (i >= 0) state.marked.splice(i, 1);
    else state.marked.push(qid);
    saveState();
  }

  /* ================= 练习反馈 ================= */
  function showPracticeFeedback(q) {
    var fb = document.getElementById('feedback');
    if (!fb) return;

    if (q.type === 'match') {
      var pairs = getMatchAnswer(q.id) || {};
      var totalLines = Object.keys(q.answer).length;
      var pairedCount = Object.keys(pairs).length;
      if (pairedCount < totalLines) {
        fb.className = 'feedback show neutral';
        fb.innerHTML = '<div class="fb-title">已配对 ' + pairedCount + '/' + totalLines + ' 条</div><div>继续完成剩余配对，全部配对后自动判分；点击已配对的左侧项可取消该条。</div>';
        return;
      }
      var ok = 0;
      for (var k in q.answer) if (pairs[k] === q.answer[k]) ok++;
      var got = Math.round(ok * q.score / totalLines * 100) / 100;
      var allOk = ok === totalLines;
      fb.className = 'feedback show ' + (allOk ? 'correct' : 'wrong');
      var title = allOk ? '✓ 全部连对' : '✗ 已连对 ' + ok + '/' + totalLines + ' 条（得 ' + got + '/' + q.score + ' 分）';
      fb.innerHTML = '<div class="fb-title">' + title + '</div><div>正确答案：' + correctAnswerText(q) + '</div><div class="fb-expl">解析：' + q.explanation + '</div>';
      return;
    }

    var correct = isAnswerCorrect(q);
    fb.className = 'feedback show ' + (correct ? 'correct' : 'wrong');
    fb.innerHTML = '<div class="fb-title">' + (correct ? '✓ 回答正确' : '✗ 回答错误') + '</div>' +
      '<div>正确答案：' + correctAnswerText(q) + '（本题' + q.score + '分）</div>' +
      '<div class="fb-expl">解析：' + q.explanation + '</div>';
  }

  function isAnswerCorrect(q) {
    var a = state.answers[q.id];
    if (a === undefined || a === null) return false;
    if (q.type === 'match') {
      var pairs = a;
      var ok = 0;
      for (var k in q.answer) if (pairs[k] === q.answer[k]) ok++;
      return ok === Object.keys(q.answer).length;
    }
    return a === q.answer;
  }

  function correctAnswerText(q) {
    if (q.type === 'single-choice') {
      var o = q.options.filter(function (x) { return x.key === q.answer; })[0];
      return q.answer + '. ' + (o ? o.text : '');
    }
    if (q.type === 'judge') return q.answer === true ? '正确（√）' : '错误（×）';
    if (q.type === 'match') {
      var parts = [];
      q.left.forEach(function (l) {
        var r = q.right.filter(function (x) { return x.key === q.answer[l.key]; })[0];
        parts.push(l.text + '→' + (r ? r.text : ''));
      });
      return parts.join('，');
    }
    return '';
  }

  /* ================= 评分 ================= */
  function scoreQuestion(q, userAnswer) {
    if (userAnswer === undefined || userAnswer === null) return 0;
    switch (q.type) {
      case 'single-choice':
        return userAnswer === q.answer ? q.score : 0;
      case 'judge':
        return userAnswer === q.answer ? q.score : 0;
      case 'match': {
        var pairs = userAnswer;
        var totalLines = Object.keys(q.answer).length;
        var unit = q.score / totalLines;
        var s = 0;
        for (var k in q.answer) if (pairs && pairs[k] === q.answer[k]) s += unit;
        return s;
      }
      default:
        return 0;
    }
  }

  function calcTotal(questions, answers) {
    var total = 0;
    questions.forEach(function (q) { total += scoreQuestion(q, answers[q.id]); });
    return total;
  }

  function calcModuleScores(questions, answers) {
    var scores = {};
    questions.forEach(function (q) {
      scores[q.module] = (scores[q.module] || 0) + scoreQuestion(q, answers[q.id]);
    });
    return scores;
  }

  /* ================= 存储 ================= */
  function saveState() {
    if (state.mode === 'practice') {
      localStorage.setItem(PRACTICE_KEY, JSON.stringify({
        filterModule: state.filterModule,
        current: state.current,
        answers: state.answers,
        marked: state.marked,
        order: state.questions.map(function (q) { return q.id; }),
        savedAt: new Date().toISOString()
      }));
    } else if (!state.submitted) {
      localStorage.setItem(EXAM_CURRENT_KEY, JSON.stringify({
        examStart: state.examStart,
        name: state.name,
        current: state.current,
        answers: state.answers,
        marked: state.marked,
        remaining: state.remaining,
        order: state.questions.map(function (q) { return q.id; }),
        savedAt: new Date().toISOString()
      }));
    }
  }

  function loadPractice() {
    try {
      var d = JSON.parse(localStorage.getItem(PRACTICE_KEY) || 'null');
      if (d && d.answers) {
        state.filterModule = d.filterModule || 'all';
        state.answers = d.answers;
        state.marked = d.marked || [];
        state.questions = buildQuestionsFromOrder(d.order, state.filterModule);
        state.current = Math.min(d.current || 0, state.questions.length - 1);
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function loadExamProgress() {
    try {
      var d = JSON.parse(localStorage.getItem(EXAM_CURRENT_KEY) || 'null');
      if (d && d.examStart) {
        state.examStart = d.examStart;
        state.name = d.name || '';
        state.answers = d.answers;
        state.marked = d.marked || [];
        state.questions = buildQuestionsFromOrder(d.order, null);
        state.current = Math.min(d.current || 0, state.questions.length - 1);
        state.remaining = d.remaining;
        return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  /* ================= 练习模式 ================= */
  function initPractice() {
    // 校验练习是否开启
    fetch('/api/exam/status')
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.ok && d.data && !d.data.practiceOpen) {
          openPracticeClosed();
          return;
        }
        proceedInitPractice();
      })
      .catch(function () { proceedInitPractice(); });
  }

  function openPracticeClosed() {
    var wrap = ui.questionWrap;
    if (wrap) {
      wrap.innerHTML = '<div class="empty-tip">📖 练习尚未开启<br><br>当前练习模式还未开启，请等待培训管理员开启后再来学习。<br><br><a class="btn btn-primary" href="index.html" style="text-decoration:none">返回首页</a></div>';
    }
  }

  function proceedInitPractice() {
    if (!loadPractice()) state.questions = filteredQuestions();
    buildFilterBar();
    renderNav();
    renderQuestion();
  }

  function buildFilterBar() {
    var bar = document.getElementById('filter-bar');
    if (!bar) return;
    bar.innerHTML = '<span class="f-label">练习模块：</span>';
    var chips = [{ id: 'all', name: '全部' }].concat(db.modules.map(function (m) { return { id: m.id, name: m.name }; }));
    chips.forEach(function (c) {
      var btn = document.createElement('button');
      btn.className = 'filter-chip' + (state.filterModule === c.id ? ' active' : '');
      btn.textContent = c.name;
      btn.addEventListener('click', function () {
        state.filterModule = c.id;
        state.current = 0;
        state.questions = filteredQuestions();
        saveState();
        renderNav();
        renderQuestion();
        bar.querySelectorAll('.filter-chip').forEach(function (x) { x.classList.remove('active'); });
        btn.classList.add('active');
      });
      bar.appendChild(btn);
    });
  }

  function confirmReset() {
    openModal('重新练习', '将清除当前练习的全部答题记录与进度，重新开始。确定吗？', '确定清除', 'btn-danger', function () {
      hideModal();
      localStorage.removeItem(PRACTICE_KEY);
      state.answers = {};
      state.marked = [];
      state.current = 0;
      state.questions = filteredQuestions();
      renderNav();
      renderQuestion();
    });
  }

  /* ================= 考核模式 ================= */
  function initExam() {
    // 校验考核是否开启（防止直接输URL绕过入口）
    fetch('/api/exam/status')
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.ok && d.data && !d.data.open) {
          openExamClosed();
          return;
        }
        proceedInitExam();
      })
      .catch(function () { proceedInitExam(); });
  }

  function openExamClosed() {
    var wrap = ui.questionWrap;
    var timerEl = document.getElementById('timer');
    if (timerEl) timerEl.textContent = '⏱ 00:00';
    if (wrap) {
      wrap.innerHTML = '<div class="empty-tip">📝 考核尚未开启<br><br>本次考核还未开启，请等待培训管理员开启后再来参加。<br><br><a class="btn btn-primary" href="index.html" style="text-decoration:none">返回首页</a>　<a class="btn btn-secondary" href="practice.html" style="text-decoration:none;color:var(--text)">去练习</a></div>';
    }
  }

  function proceedInitExam() {
    var totalSec = db.meta.examTimeLimit * 60;
    var restored = loadExamProgress();
    if (restored && state.examStart) {
      var elapsed = Math.floor((Date.now() - new Date(state.examStart).getTime()) / 1000);
      state.remaining = Math.max(0, (state.remaining || totalSec) - elapsed);
      if (state.remaining <= 0) {
        submitExam(true);
        return;
      }
      if (state.name) showExamName(state.name);
      renderNav();
      renderQuestion();
      startTimer(state.remaining);
      return;
    }
    openNameModal();
  }

  function openNameModal() {
    var mask = document.getElementById('modal');
    if (!mask) return;
    document.getElementById('modal-title').textContent = '考核登记';
    document.getElementById('modal-text').innerHTML =
      '考核共 <b>' + db.meta.totalQuestions + '题（满分' + db.meta.totalScore + '分）</b>，限时 <b>' + db.meta.examTimeLimit + '分钟</b>，合格线 <b>' + db.meta.passScore + '分</b>。<br><br>请先登记姓名再开始考核；<b>每个姓名仅限考核一次</b>，交卷后不可重复作答。';
    var nameWrap = document.getElementById('modal-name-wrap');
    if (nameWrap) nameWrap.style.display = 'block';
    var input = document.getElementById('modal-name');
    if (input) {
      input.value = '';
      input.style.borderColor = '';
      setTimeout(function () { input.focus(); }, 100);
      input.onkeydown = function (e) {
        if (e.key === 'Enter') { e.preventDefault(); validateName(); }
      };
    }
    var okBtn = document.getElementById('modal-ok');
    okBtn.className = 'btn btn-primary';
    okBtn.textContent = '开始考核';
    okBtn.disabled = false;
    okBtn.onclick = validateName;
    var cancelBtn = document.getElementById('modal-cancel');
    cancelBtn.style.display = 'inline-flex';
    cancelBtn.textContent = '取消';
    cancelBtn.onclick = function () { hideModal(); window.location.href = 'index.html'; };
    mask.classList.add('show');
  }

  function validateName() {
    var input = document.getElementById('modal-name');
    var name = (input && input.value) ? input.value.trim() : '';
    if (!name) {
      if (input) {
        input.style.borderColor = 'var(--err)';
        input.focus();
      }
      return;
    }
    var okBtn = document.getElementById('modal-ok');
    if (okBtn) {
      okBtn.disabled = true;
      okBtn.textContent = '校验中…';
    }
    fetch('/api/exam/check?name=' + encodeURIComponent(name))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.ok && d.roster && d.roster.enabled && !d.roster.inList) {
          if (okBtn) { okBtn.disabled = false; okBtn.textContent = '开始考核'; }
          openRosterModal(name);
          return;
        }
        if (d.ok && d.exam) {
          if (okBtn) { okBtn.disabled = false; okBtn.textContent = '开始考核'; }
          openBlockedModal(name, d.exam);
          return;
        }
        hideModal();
        startNewExam(name);
      })
      .catch(function () {
        // 后端不可用时降级：仅本地校验
        var history = [];
        try { history = JSON.parse(localStorage.getItem(EXAM_HISTORY_KEY) || '[]'); } catch (e) { history = []; }
        var dup = null;
        history.forEach(function (h) { if (h.name === name && !dup) dup = h; });
        if (dup) {
          if (okBtn) { okBtn.disabled = false; okBtn.textContent = '开始考核'; }
          openBlockedModal(name, dup);
          return;
        }
        hideModal();
        startNewExam(name);
      });
  }

  function openRosterModal(name) {
    var mask = document.getElementById('modal');
    if (!mask) return;
    document.getElementById('modal-title').textContent = '不在学员名单中';
    document.getElementById('modal-text').innerHTML =
      '姓名 <b>' + name + '</b> 不在本次考核的学员名单中。<br><br>请确认姓名与名单一致，或联系培训管理员将您加入名单。';
    var nameWrap = document.getElementById('modal-name-wrap');
    if (nameWrap) nameWrap.style.display = 'none';
    var okBtn = document.getElementById('modal-ok');
    okBtn.className = 'btn btn-primary';
    okBtn.textContent = '重新输入';
    okBtn.onclick = function () { hideModal(); openNameModal(); };
    var cancelBtn = document.getElementById('modal-cancel');
    cancelBtn.style.display = 'inline-flex';
    cancelBtn.textContent = '返回首页';
    cancelBtn.onclick = function () { hideModal(); window.location.href = 'index.html'; };
    mask.classList.add('show');
  }

  function openBlockedModal(name, record) {
    var mask = document.getElementById('modal');
    if (!mask) return;
    var localRecord = null;
    try {
      var history = JSON.parse(localStorage.getItem(EXAM_HISTORY_KEY) || '[]');
      history.forEach(function (h) { if (h.name === name && h.examId && !localRecord) localRecord = h; });
    } catch (e) { /* ignore */ }
    document.getElementById('modal-title').textContent = '不能重复考核';
    document.getElementById('modal-text').innerHTML =
      '姓名 <b>' + name + '</b> 已完成考核（成绩 <b>' + (record && record.score !== undefined ? record.score : '') + '分</b>，' + (record && record.pass ? '合格' : '未合格') + '）。<br><br>每个姓名仅限考核一次，如需重考请联系培训管理员。';
    var nameWrap = document.getElementById('modal-name-wrap');
    if (nameWrap) nameWrap.style.display = 'none';
    var okBtn = document.getElementById('modal-ok');
    var cancelBtn = document.getElementById('modal-cancel');
    if (localRecord) {
      okBtn.className = 'btn btn-primary';
      okBtn.textContent = '查看成绩单';
      okBtn.onclick = function () { hideModal(); window.location.href = 'results.html?examId=' + encodeURIComponent(localRecord.examId); };
    } else {
      okBtn.className = 'btn btn-primary';
      okBtn.textContent = '返回首页';
      okBtn.onclick = function () { hideModal(); window.location.href = 'index.html'; };
    }
    cancelBtn.style.display = 'inline-flex';
    cancelBtn.textContent = '返回首页';
    cancelBtn.onclick = function () { hideModal(); window.location.href = 'index.html'; };
    mask.classList.add('show');
  }

  function startNewExam(name) {
    state.name = name;
    state.examStart = new Date().toISOString();
    state.remaining = db.meta.examTimeLimit * 60;
    state.current = 0;
    state.answers = {};
    state.marked = [];
    state.submitted = false;
    state.questions = db.questions.slice();
    showExamName(name);
    saveState();
    renderNav();
    renderQuestion();
    startTimer(state.remaining);
  }

  function showExamName(name) {
    var el = document.getElementById('exam-name');
    if (!el) return;
    el.textContent = '考生：' + name;
    el.style.display = 'inline-block';
  }

  function startTimer(seconds) {
    if (state.timer) clearInterval(state.timer);
    state.remaining = seconds;
    updateTimerDisplay();
    state.timer = setInterval(function () {
      state.remaining--;
      updateTimerDisplay();
      if (state.remaining === 300 && !state.warned300) {
        state.warned300 = true;
        openModal('时间提醒', '剩余 <b>5分钟</b>，请抓紧时间检查答题情况。', '知道了', 'btn-primary', hideModal, hideModal);
      }
      if (state.remaining === 60 && !state.warned60) {
        state.warned60 = true;
        openModal('时间提醒', '剩余 <b>1分钟</b>，即将自动交卷！', '知道了', 'btn-danger', hideModal, hideModal);
      }
      if (state.remaining <= 0) {
        clearInterval(state.timer);
        state.timer = null;
        submitExam(true);
      }
    }, 1000);
  }

  function updateTimerDisplay() {
    var el = document.getElementById('timer');
    if (!el) return;
    var mm = Math.floor(Math.max(0, state.remaining) / 60);
    var ss = Math.max(0, state.remaining) % 60;
    el.textContent = '⏱ ' + String(mm).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
    if (state.remaining <= 300) el.classList.add('warning');
    else el.classList.remove('warning');
  }

  function confirmSubmit() {
    var answered = state.questions.filter(function (q) { return hasAnswer(q.id); }).length;
    openModal('确认交卷',
      '已答 <b>' + answered + '/' + state.questions.length + '题</b>，未答 <b>' + (state.questions.length - answered) + '题</b>。<br>交卷后将自动评分并记录成绩，不可再修改。确定交卷吗？',
      '确认交卷', 'btn-danger', function () {
        hideModal();
        submitExam(false);
      }, hideModal);
  }

  function submitExam(auto) {
    if (state.submitted) return;
    state.submitted = true;
    if (state.timer) clearInterval(state.timer);

    var total = calcTotal(state.questions, state.answers);
    var moduleScores = calcModuleScores(state.questions, state.answers);
    var questionScores = {};
    state.questions.forEach(function (q) {
      questionScores[q.id] = scoreQuestion(q, state.answers[q.id]);
    });
    var wrongIds = state.questions.filter(function (q) { return scoreQuestion(q, state.answers[q.id]) < q.score; }).map(function (q) { return q.id; });

    var result = {
      examId: 'xingyu-' + Date.now(),
      name: state.name || '',
      examTime: new Date().toISOString(),
      score: Math.round(total * 100) / 100,
      pass: total >= db.meta.passScore,
      moduleScores: moduleScores,
      wrongIds: wrongIds,
      durationSec: Math.max(0, Math.round(db.meta.examTimeLimit * 60 - state.remaining)),
      autoSubmitted: auto,
      answers: state.answers
    };

    var history = [];
    try { history = JSON.parse(localStorage.getItem(EXAM_HISTORY_KEY) || '[]'); } catch (e) { history = []; }
    history.unshift(result);
    localStorage.setItem(EXAM_HISTORY_KEY, JSON.stringify(history.slice(0, 20)));
    localStorage.removeItem(EXAM_CURRENT_KEY);

    // 上传成绩到后台（失败不影响本地流程）
    try {
      fetch('/api/exam/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: result.name,
          score: result.score,
          pass: result.pass,
          moduleScores: result.moduleScores,
          questionScores: questionScores,
          wrongIds: result.wrongIds,
          answers: result.answers,
          durationSec: result.durationSec,
          examTime: result.examTime
        })
      }).catch(function () { /* 后台不可用时静默 */ });
    } catch (e) { /* ignore */ }

    window.location.href = 'results.html?examId=' + encodeURIComponent(result.examId);
  }

  /* ================= 模态框 ================= */
  function openModal(title, textHtml, okText, okCls, onOk, onCancel) {
    var mask = document.getElementById('modal');
    if (!mask) return;
    document.getElementById('modal-title').textContent = title;
    document.getElementById('modal-text').innerHTML = textHtml;
    var okBtn = document.getElementById('modal-ok');
    okBtn.className = 'btn ' + okCls;
    okBtn.textContent = okText;
    okBtn.disabled = false;
    okBtn.onclick = onOk;
    var cancelBtn = document.getElementById('modal-cancel');
    if (onCancel) {
      cancelBtn.style.display = 'inline-flex';
      cancelBtn.onclick = onCancel;
    } else {
      cancelBtn.style.display = 'none';
    }
    mask.classList.add('show');
  }

  function hideModal() {
    var mask = document.getElementById('modal');
    if (mask) mask.classList.remove('show');
  }

  /* ================= 入口页 ================= */
  function initIndex() {
    // 首页不展示考核记录，成绩由管理员在后台查看
    var examCard = document.getElementById('exam-card');
    if (examCard) {
      examCard.addEventListener('click', function (e) {
        e.preventDefault();
        fetch('/api/exam/status')
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d.ok && d.data && d.data.open) {
              window.location.href = examCard.getAttribute('href');
              return;
            }
            openIndexTip('考试尚未开启', '本次考核尚未开启，请等待培训管理员开启后再参加。<br><br>如需练习，可先进入练习模式。');
          })
          .catch(function () { window.location.href = examCard.getAttribute('href'); });
      });
    }
    var practiceCard = document.getElementById('practice-card');
    if (practiceCard) {
      practiceCard.addEventListener('click', function (e) {
        e.preventDefault();
        fetch('/api/exam/status')
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (d.ok && d.data && d.data.practiceOpen) {
              window.location.href = practiceCard.getAttribute('href');
              return;
            }
            openIndexTip('练习尚未开启', '当前练习模式尚未开启，请等待培训管理员开启后再使用。<br><br>如需参加考核，可在考核开启后进入。');
          })
          .catch(function () { window.location.href = practiceCard.getAttribute('href'); });
      });
    }
  }

  function openIndexTip(title, textHtml) {
    var mask = document.getElementById('modal');
    if (!mask) return;
    document.getElementById('modal-title').textContent = title;
    document.getElementById('modal-text').innerHTML = textHtml;
    var okBtn = document.getElementById('modal-ok');
    okBtn.className = 'btn btn-primary';
    okBtn.textContent = '知道了';
    okBtn.disabled = false;
    okBtn.onclick = hideModal;
    var cancelBtn = document.getElementById('modal-cancel');
    cancelBtn.style.display = 'none';
    mask.classList.add('show');
  }

  /* ================= 结果页 ================= */
  function initResults() {
    var history = [];
    try { history = JSON.parse(localStorage.getItem(EXAM_HISTORY_KEY) || '[]'); } catch (e) { history = []; }
    var params = new URLSearchParams(window.location.search);
    var examId = params.get('examId');
    var result = null;
    if (examId) history.forEach(function (h) { if (h.examId === examId) result = h; });
    if (!result && history.length) result = history[0];
    var app = document.getElementById('app');
    if (!result) {
      if (app) app.innerHTML = '<div class="empty-tip">暂无考核成绩。请先完成一次考核。</div>';
      return;
    }
    renderResult(result);
  }

  function renderResult(r) {
    var app = document.getElementById('app');
    if (!app) return;

    var html = '';
    html += '<div class="result-hero">';
    html += '<div class="rh-logos">';
    html += '<img class="rh-logo-img" src="assets/images/xingyu-logo.jpg" alt="星宇">';
    html += '<img class="rh-logo-img" src="assets/images/xuandes-logo.png" alt="迅德斯">';
    html += '</div>';
    html += '<div class="rh-icon">' + (r.pass ? '🎉' : '📝') + '</div>';
    html += '<div class="rh-score ' + (r.pass ? 'pass' : 'fail') + '">' + r.score + '</div>';
    html += '<div class="rh-verdict ' + (r.pass ? 'pass' : 'fail') + '">' + (r.pass ? '合格' : '未合格（合格线 ' + db.meta.passScore + ' 分）') + '</div>';
    html += '<div class="rh-meta">考生：<b>' + (r.name || '未登记姓名') + '</b>　满分 ' + db.meta.totalScore + ' 分　用时 ' + formatDuration(r.durationSec) + (r.autoSubmitted ? '　（时间到自动交卷）' : '') + '</div>';
    html += '</div>';

    html += '<div class="result-section"><h3>模块得分分析</h3><div class="module-scores">';
    db.modules.forEach(function (m) {
      var got = r.moduleScores[m.id] || 0;
      var max = 0;
      db.questions.forEach(function (q) { if (q.module === m.id) max += q.score; });
      var pct = max ? Math.round(got / max * 100) : 0;
      var barCls = pct >= 80 ? 'good' : (pct < 60 ? 'bad' : '');
      html += '<div class="module-row">';
      html += '<span class="m-name">' + m.name + '</span>';
      html += '<div class="m-bar"><div class="fill ' + barCls + '" style="width:' + pct + '%"></div></div>';
      html += '<span class="m-score">' + got + '/' + max + '</span>';
      html += '</div>';
    });
    html += '</div></div>';

    html += '<div class="result-section"><h3>错题回顾（' + r.wrongIds.length + '题）</h3><div class="wrong-list">';
    if (!r.wrongIds.length) {
      html += '<div class="history-empty">全部答对，非常棒！</div>';
    } else {
      r.wrongIds.forEach(function (qid) {
        var q = db.questions.filter(function (x) { return x.id === qid; })[0];
        if (!q) return;
        var yours = r.answers[qid];
        html += '<div class="wrong-item">';
        html += '<div class="wi-q">' + typeLabel(q.type) + '：' + q.question + '</div>';
        html += '<div class="wi-ans">你的答案：<b class="' + (scoreQuestion(q, yours) > 0 ? 'correct' : 'yours') + '">' + (answerText(q, yours) || '未作答') + '</b>　正确答案：<b class="correct">' + correctAnswerText(q) + '</b></div>';
        html += '<div class="wi-expl">解析：' + q.explanation + '</div>';
        html += '</div>';
      });
    }
    html += '</div></div>';

    html += '<div class="result-actions">';
    html += '<button class="btn btn-primary" onclick="window.print()">🖨 打印成绩单</button>';
    html += '<a class="btn btn-secondary" href="practice.html">去练习</a>';
    html += '<a class="btn btn-secondary" href="index.html">返回首页</a>';
    html += '</div>';

    app.innerHTML = html;
  }

  function answerText(q, ans) {
    if (ans === undefined || ans === null) return '';
    if (q.type === 'single-choice') {
      var o = q.options.filter(function (x) { return x.key === ans; })[0];
      return ans + '. ' + (o ? o.text : '');
    }
    if (q.type === 'judge') return ans === true ? '正确（√）' : '错误（×）';
    if (q.type === 'match') {
      var parts = [];
      q.left.forEach(function (l) {
        if (ans[l.key] !== undefined) {
          var r = q.right.filter(function (x) { return x.key === ans[l.key]; })[0];
          parts.push(l.text + '→' + (r ? r.text : ''));
        }
      });
      return parts.length ? parts.join('，') : '（未配对）';
    }
    return String(ans);
  }

  function formatDuration(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    return Math.floor(sec / 60) + '分' + (sec % 60) + '秒';
  }

  function formatTime(iso) {
    var d = new Date(iso);
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  /* ================= 启动 ================= */
  function boot() {
    initState();
    var page = document.body.getAttribute('data-page') || 'index';
    loadDB(function () {
      if (page === 'index') initIndex();
      else if (page === 'practice') initPractice();
      else if (page === 'exam') initExam();
      else if (page === 'results') initResults();
    });
  }

  document.addEventListener('DOMContentLoaded', boot);
})();