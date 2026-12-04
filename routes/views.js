/**
 * /api/views —— 教材站页面浏览统计
 *
 * POST /        记录一次浏览（前端同一标签页同一页只发一次）
 * GET  /?path=  读某页计数和全站总数
 * GET  /stats   教师端：总浏览、今日、页面数、热门页面、近 14 天
 */
const express = require('express');
const db = require('../db');
const { requireAuth, requireTeacher } = require('../auth');

const router = express.Router();

function normalizePath(raw) {
  let p = String(raw || '').trim();
  if (!p) return null;
  p = p.split('?')[0].split('#')[0];
  if (p.indexOf('/textbook/') !== 0) return null;
  p = p.replace(/\/+/g, '/');
  if (p.indexOf('..') !== -1) return null;
  if (p.length > 200) return null;
  if (p.indexOf('/textbook/admin') === 0 || p.indexOf('/textbook/assessment') === 0) return null;

  // 页面地址统一成无扩展名 + 尾斜杠，避免 .html / 无扩展名各算一份
  if (/\.[a-z0-9]{1,6}$/i.test(p)) {
    if (/\/index\.html?$/i.test(p)) p = p.replace(/index\.html?$/i, '');
    else if (/\.html?$/i.test(p)) p = p.replace(/\.html?$/i, '');
    else return null;   // 静态资源
  }
  if (p === '/textbook') p = '/textbook/';
  if (p.charAt(p.length - 1) !== '/') p += '/';
  return p;
}

router.post('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const path = normalizePath((req.body || {}).path);
  if (!path) return res.status(400).json({ ok: false, error: '无效的页面路径' });
  const data = db.recordPageView(path);
  res.json({ ok: true, path: data.path, count: data.count, total: data.total });
});

router.get('/stats', requireAuth, requireTeacher, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const top = db.listPageViews(50);
  const daily = db.getPageViewDaily(14);
  const totalRow = db.queryAll('SELECT SUM(views) AS total FROM page_views')[0] || {};
  const pageRow = db.queryAll('SELECT COUNT(*) AS c FROM page_views')[0] || {};
  const today = db.localDateString();
  const todayRow = daily.find((d) => d.day === today);
  res.json({
    ok: true,
    data: {
      total: Number(totalRow.total) || 0,
      today: todayRow ? (Number(todayRow.views) || 0) : 0,
      pages: Number(pageRow.c) || 0,
      top,
      daily
    }
  });
});

router.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const path = normalizePath(req.query.path);
  if (!path) return res.status(400).json({ ok: false, error: '无效的页面路径' });
  const data = db.getPageView(path);
  res.json({ ok: true, path: data.path, count: data.count, total: data.total });
});

module.exports = router;
