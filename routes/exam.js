const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAuth, requireTeacher } = require('../auth');

// ===== 星宇培训考核成绩 =====

// 保存考核成绩（学员端提交，无需登录）
router.post('/result', (req, res) => {
  const { name, score, pass, moduleScores, wrongIds, durationSec, examTime } = req.body || {};
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ ok: false, error: '缺少姓名' });
  }
  if (typeof score !== 'number' || isNaN(score)) {
    return res.status(400).json({ ok: false, error: '缺少成绩' });
  }
  if (db.findExamResultByName(name.trim())) {
    return res.status(409).json({ ok: false, error: '该姓名已完成考核，不能重复提交' });
  }
  db.addExamResult({
    name: name.trim(),
    score,
    pass: !!pass,
    moduleScores: moduleScores || {},
    wrongIds: wrongIds || [],
    durationSec: durationSec || 0,
    examTime: examTime || new Date().toISOString()
  });
  res.json({ ok: true });
});

// 按姓名查询是否已考核（学员端开始考试前校验）
router.get('/check', (req, res) => {
  const name = String(req.query.name || '').trim();
  if (!name) return res.json({ ok: true, exam: null });
  const r = db.findExamResultByName(name);
  if (!r) return res.json({ ok: true, exam: null });
  res.json({ ok: true, exam: { name: r.name, score: r.score, pass: r.pass, examTime: r.exam_time } });
});

// 管理员查询成绩列表
router.get('/results', requireAuth, requireTeacher, (req, res) => {
  res.json({ ok: true, data: db.listExamResults() });
});

module.exports = router;