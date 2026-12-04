/**
 * /api/survey —— 学生问卷 v2
 *
 * 学生侧：GET /schema 取题目；POST / 提交（可选登录，未登录记匿名号）
 * 教师侧：GET /stats 列表与分布；GET /export.csv 导出；POST /reset 重置单条
 *
 * 题目定义与校验只在 routes/survey-schema.js 里维护一份，前端从 /schema 取。
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('../db');
const { requireAuth, requireTeacher } = require('../auth');
const { VERSION, QUESTIONS, validate, publicSchema } = require('./survey-schema');

const router = express.Router();

// 未登录也允许提交；带了有效学生 token 就关联账号
function optionalStudent(req) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  if (!token) return null;
  const session = db.validateSession(token);
  return session && session.role === 'student' ? session : null;
}

function fmtTime(ms) {
  const n = Number(ms);
  if (!n) return '';
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// 综合任务满分：从沙盒配置读，按 mtime+size 失效；读不到就返回 0，不阻断问卷
let assessMaxCache = null;
let assessMaxStamp = '';
function getAssessMax() {
  try {
    const file = path.join(__dirname, '..', 'public', 'textbook', 'labs', 'all.json');
    const st = fs.statSync(file);
    const stamp = st.mtimeMs + ':' + st.size;
    if (assessMaxCache != null && stamp === assessMaxStamp) return assessMaxCache;
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const max = (cfg.steps || [])
      .filter((s) => s && s.assessment)
      .reduce((sum, s) => sum + (s.checks || []).reduce((a, c) => a + (Number(c.weight) || 0), 0), 0);
    assessMaxCache = max;
    assessMaxStamp = stamp;
    return max;
  } catch (e) {
    return assessMaxCache || 0;
  }
}

function labSnapshot(student) {
  const p = db.getLabProgress(student, 'all');
  if (!p) return { labDone: 0, labTotal: 0, assessSum: 0 };
  const scores = (p.meta && p.meta.scores && typeof p.meta.scores === 'object') ? p.meta.scores : {};
  const assessSum = Object.keys(scores).reduce((a, k) => a + (Number(scores[k]) || 0), 0);
  return { labDone: p.doneCount || 0, labTotal: p.total || 0, assessSum };
}

router.get('/schema', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, data: publicSchema() });
});

router.post('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const body = req.body || {};
  if (Number(body.v) !== VERSION) {
    return res.status(400).json({ ok: false, error: '问卷版本不匹配，请刷新页面后重试' });
  }

  const result = validate(body.answers);
  if (!result.ok) {
    return res.status(400).json({ ok: false, error: '问卷填写有误', errors: result.errors });
  }

  const session = optionalStudent(req);
  let student;
  let anonId = null;
  if (session) {
    student = session.name;
  } else {
    const given = String(body.anonId || '');
    // 匿名号由客户端生成并本地保存，后端只做格式校验；格式不对就发一个新的
    anonId = /^anon-[a-z0-9]{6,32}$/.test(given)
      ? given
      : 'anon-' + crypto.randomBytes(5).toString('hex');
    student = anonId;
  }

  const saved = db.saveSurvey(student, result.answers, {
    version: VERSION,
    ip: req.ip,
    ua: (req.headers['user-agent'] || '')
  });

  res.json({
    ok: true,
    anonymous: !session,
    anonId,
    firstAt: saved.firstAt,
    updatedAt: saved.updatedAt,
    submitCount: saved.submitCount
  });
});

router.get('/stats', requireAuth, requireTeacher, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const rows = db.listSurveys(VERSION).map((r) => {
    const anonymous = r.student.indexOf('anon-') === 0;
    const lab = anonymous ? { labDone: 0, labTotal: 0, assessSum: 0 } : labSnapshot(r.student);
    return {
      student: r.student,
      anonymous,
      submitCount: r.submitCount,
      firstAt: fmtTime(r.firstAt),
      updatedAt: fmtTime(r.updatedAt),
      resetAt: fmtTime(r.resetAt),
      answers: r.answers,
      labDone: lab.labDone,
      labTotal: lab.labTotal,
      assessSum: lab.assessSum
    };
  });

  const questions = Object.keys(QUESTIONS).map((key) => {
    const q = QUESTIONS[key];
    const distribution = {};
    if (q.type === 'scale') {
      for (let i = q.min; i <= q.max; i++) distribution[String(i)] = 0;
    } else if (Array.isArray(q.options)) {
      q.options.forEach((o) => { distribution[o] = 0; });
    }
    rows.forEach((r) => {
      const v = r.answers[key];
      if (v == null) return;
      if (q.type === 'multi' && Array.isArray(v)) {
        v.forEach((x) => { if (distribution[x] != null) distribution[x] += 1; });
      } else if (distribution[String(v)] != null) {
        distribution[String(v)] += 1;
      }
    });
    return {
      key,
      text: q.text,
      type: q.type,
      options: q.options || null,
      min: q.min || null,
      max: q.max || null,
      anchors: q.anchors || null,
      distribution
    };
  });

  res.json({
    ok: true,
    data: {
      total: rows.length,
      loggedIn: rows.filter((r) => !r.anonymous).length,
      anonymous: rows.filter((r) => r.anonymous).length,
      assessMax: getAssessMax(),
      questions,
      rows
    }
  });
});

function csvEsc(v) {
  let s = String(v == null ? '' : v);
  // 防 Excel 公式注入
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

function answerText(q, v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.join('|');
  return String(v);
}

router.get('/export.csv', requireAuth, requireTeacher, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const zh = String(req.query.header || '').toLowerCase() === 'zh';
  const rows = db.listSurveys(VERSION).map((r) => {
    const anonymous = r.student.indexOf('anon-') === 0;
    const lab = anonymous ? { labDone: 0, labTotal: 0, assessSum: 0 } : labSnapshot(r.student);
    return { row: r, anonymous, lab };
  });
  const keys = Object.keys(QUESTIONS);

  const head = zh
    ? ['学生/匿名号', '是否登录', '首次提交', '最近提交', '提交次数', '重置时间',
        '沙盒完成步数', '沙盒总步数', '综合任务得分', '综合任务满分']
      .concat(keys.map((k) => `${k} ${QUESTIONS[k].text}`))
    : ['student', 'logged_in', 'first_at', 'updated_at', 'submit_count', 'reset_at',
        'lab_done', 'lab_total', 'assess_sum', 'assess_max']
      .concat(keys);

  const max = getAssessMax();
  const lines = [head.map(csvEsc).join(',')];
  rows.forEach(({ row, anonymous, lab }) => {
    const base = zh
      ? [anonymous ? '匿名' : row.student, anonymous ? '否' : '是',
          fmtTime(row.firstAt), fmtTime(row.updatedAt), row.submitCount, fmtTime(row.resetAt),
          lab.labDone, lab.labTotal, lab.assessSum, max]
      : [row.student, anonymous ? 0 : 1,
          fmtTime(row.firstAt), fmtTime(row.updatedAt), row.submitCount, fmtTime(row.resetAt),
          lab.labDone, lab.labTotal, lab.assessSum, max];
    const answers = keys.map((k) => answerText(QUESTIONS[k], row.answers[k]));
    lines.push(base.concat(answers).map(csvEsc).join(','));
  });

  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="survey-v${VERSION}-${stamp}.csv"`);
  res.send('\ufeff' + lines.join('\r\n'));
});

router.post('/reset', requireAuth, requireTeacher, (req, res) => {
  const student = String((req.body || {}).student || '').trim();
  if (!student) return res.status(400).json({ ok: false, error: '缺少学生标识' });
  if (!db.resetSurvey(student, VERSION)) {
    return res.status(404).json({ ok: false, error: '没有找到这条问卷' });
  }
  res.json({ ok: true });
});

module.exports = router;
