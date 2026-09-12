const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const router = express.Router();
const db = require('../db');

// 管理员登录限流：每 IP 10 次/分钟，防暴力破解
const adminLoginLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: '登录尝试过于频繁，请 1 分钟后再试' }
});

// ===== 星宇培训考核系统（独立于闯关游戏）=====

// 管理员会话（内存态，重启失效需重新登录）
const adminSessions = new Map();
const SESSION_TTL = 12 * 60 * 60 * 1000; // 12小时

function requireAdmin(req, res, next) {
  const token = String((req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
  if (!token || !adminSessions.has(token)) {
    return res.status(401).json({ ok: false, error: '未登录或登录已过期' });
  }
  const sess = adminSessions.get(token);
  if (Date.now() - sess.createdAt > SESSION_TTL) {
    adminSessions.delete(token);
    return res.status(401).json({ ok: false, error: '登录已过期' });
  }
  req.adminToken = token;
  next();
}

// 考核开关状态（公开，学员端/入口页查询）
router.get('/status', (req, res) => {
  res.json({ ok: true, data: { open: db.getExamOpen(), rosterEnabled: db.getRosterEnabled(), practiceOpen: db.getPracticeOpen() } });
});

// 管理员开启考试
router.post('/admin/open', requireAdmin, (req, res) => {
  db.setExamOpen(true);
  res.json({ ok: true, data: { open: true } });
});

// 管理员关闭考试
router.post('/admin/close', requireAdmin, (req, res) => {
  db.setExamOpen(false);
  res.json({ ok: true, data: { open: false } });
});

// 管理员切换名单校验开关
router.post('/admin/roster', requireAdmin, (req, res) => {
  const enabled = !!(req.body && req.body.enabled);
  db.setRosterEnabled(enabled);
  res.json({ ok: true, data: { rosterEnabled: enabled } });
});

// 管理员切换练习开关
router.post('/admin/practice', requireAdmin, (req, res) => {
  const open = !!(req.body && req.body.open);
  db.setPracticeOpen(open);
  res.json({ ok: true, data: { practiceOpen: open } });
});

// 管理员登录
router.post('/admin/login', adminLoginLimiter, async (req, res) => {
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ ok: false, error: '请输入密码' });
  const ok = await db.verifyPassword(db.getExamAdminPassword(), String(password));
  if (!ok) return res.status(401).json({ ok: false, error: '密码错误' });
  const token = crypto.randomBytes(24).toString('hex');
  adminSessions.set(token, { createdAt: Date.now() });
  res.json({ ok: true, token });
});

// 修改管理员密码
router.post('/admin/password', requireAdmin, async (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  if (!oldPassword || !newPassword) return res.status(400).json({ ok: false, error: '参数不完整' });
  const ok = await db.verifyPassword(db.getExamAdminPassword(), String(oldPassword));
  if (!ok) return res.status(401).json({ ok: false, error: '原密码错误' });
  if (String(newPassword).length < 4) return res.status(400).json({ ok: false, error: '新密码至少4位' });
  const hashed = await db.hashPassword(String(newPassword));
  db.setExamAdminPassword(hashed);
  res.json({ ok: true });
});

// 保存考核成绩（学员端提交，无需登录）
router.post('/result', (req, res) => {
  const { name, score, pass, moduleScores, questionScores, wrongIds, answers, durationSec, examTime } = req.body || {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ ok: false, error: '缺少姓名' });
  }
  if (typeof score !== 'number' || isNaN(score)) {
    return res.status(400).json({ ok: false, error: '缺少成绩' });
  }
  if (score < 0 || score > 100) {
    return res.status(400).json({ ok: false, error: '成绩超出范围' });
  }
  const rosterEnabled = db.getRosterEnabled();
  if (rosterEnabled && !db.findExamStudent(name.trim())) {
    return res.status(403).json({ ok: false, error: '该姓名不在学员名单中' });
  }
  if (db.findExamResultByName(name.trim())) {
    return res.status(409).json({ ok: false, error: '该姓名已完成考核，不能重复提交' });
  }
  db.addExamResult({
    name: name.trim(),
    score,
    pass: !!pass,
    moduleScores: moduleScores || {},
    questionScores: questionScores || {},
    wrongIds: wrongIds || [],
    answers: answers || {},
    durationSec: durationSec || 0,
    examTime: examTime || new Date().toISOString()
  });
  res.json({ ok: true });
});

// 按姓名查询是否已考核（学员端开始考试前校验，含名单校验）
router.get('/check', (req, res) => {
  const name = String(req.query.name || '').trim();
  const rosterEnabled = db.getRosterEnabled();
  let inRoster = false;
  if (name) inRoster = !!db.findExamStudent(name);
  if (!name) return res.json({ ok: true, exam: null, roster: { enabled: rosterEnabled, inList: inRoster } });
  const r = db.findExamResultByName(name);
  res.json({
    ok: true,
    exam: r ? { name: r.name, score: r.score, pass: r.pass, examTime: r.exam_time } : null,
    roster: { enabled: rosterEnabled, inList: inRoster }
  });
});

// ===== 学员名单管理（管理员）=====

// 名单列表
router.get('/students', requireAdmin, (req, res) => {
  res.json({ ok: true, data: db.listExamStudents() });
});

// 批量添加学员（逗号/空格/换行分隔）
router.post('/students', requireAdmin, (req, res) => {
  const { names } = req.body || {};
  if (!names || typeof names !== 'string') return res.status(400).json({ ok: false, error: '缺少姓名列表' });
  const list = names.split(/[\s,，、\n]+/).map(s => s.trim()).filter(Boolean);
  if (!list.length) return res.status(400).json({ ok: false, error: '没有可添加的姓名' });
  const added = [];
  const skipped = [];
  list.forEach(name => {
    if (db.addExamStudent(name)) added.push(name);
    else skipped.push(name);
  });
  res.json({ ok: true, data: { added, skipped } });
});

// 删除名单中的学员
router.delete('/students/:name', requireAdmin, (req, res) => {
  const name = String(req.params.name || '').trim();
  if (!name) return res.status(400).json({ ok: false, error: '缺少姓名' });
  db.deleteExamStudent(name);
  res.json({ ok: true });
});

// ===== 考试记录管理（管理员）=====

// 删除一条考试记录（删除后该姓名可重新考核）
router.delete('/result/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!id || isNaN(id)) return res.status(400).json({ ok: false, error: '参数错误' });
  if (!db.findExamResultById(id)) return res.status(404).json({ ok: false, error: '记录不存在' });
  db.deleteExamResult(id);
  res.json({ ok: true });
});

// 管理员查询成绩列表
router.get('/results', requireAdmin, (req, res) => {
  res.json({ ok: true, data: db.listExamResults() });
});

// 管理员统计
router.get('/stats', requireAdmin, (req, res) => {
  const list = db.listExamResults();
  const total = list.length;
  const passCount = list.filter(r => r.pass).length;
  const avg = total ? Math.round(list.reduce((s, r) => s + Number(r.score), 0) / total * 100) / 100 : 0;
  res.json({ ok: true, data: { total, passCount, passRate: total ? Math.round(passCount / total * 100) : 0, avg } });
});

module.exports = router;