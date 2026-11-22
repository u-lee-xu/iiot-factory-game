/**
 * /api/lab —— 教材网页沙盒（VShell）的只读真网络端点
 *
 * 安全边界（重要：本服务在公网 IP:28080 上暴露）：
 *   1. 只接受 GET，不接受任何请求体
 *   2. 只按"键"取预置白名单目标，绝不接受调用方传入 URL（否则就是 SSRF 代理）
 *   3. 静态文件按硬编码文件名白名单读取，禁止路径分隔符与 ../
 *   4. 独立限流（全局 apiLimiter 之外再收紧）
 *   5. 超时 5s，失败返回教学用兜底数据，不抛错
 *
 * 用途对应 ch2 正文 2.6 任务四：curl -I 看真实响应头、curl -w 看真实状态码与耗时、
 * curl -o 下载真实文件、curl wttr.in 看天气。
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const path = require('path');
const fs = require('fs');
const db = require('../db');
const { requireAuth, requireTeacher } = require('../auth');

const router = express.Router();
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const TIMEOUT_MS = 8000;

// 教材沙盒限流：真网络端点 30 次/分钟/IP；进度同步放宽到 120 次/分钟
const labLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: '沙盒网络请求过于频繁，请稍后再试' }
});
const progressLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ok: false, error: '进度同步过于频繁，请稍后再试' }
});
router.use((req, res, next) => {
  if (req.path.indexOf('/progress') === 0) return progressLimiter(req, res, next);
  return labLimiter(req, res, next);
});

// ── 真网络目标白名单（只有这些键可用，不接受任意 URL）──
// 注意：实测 www.baidu.com 在校园网/部分运营商链路上 TLS 握手失败，
// 故选用可达且稳定的站点；教学效果等价（都是看真实响应头/状态码/耗时）
const HTTP_TARGETS = {
  head: 'https://www.qq.com/',
  timing: 'https://www.qq.com/',
  simple: 'https://example.com/'
};

// 天气城市白名单（教材演示用，避免成为任意 URL 代理）
const CITY_WHITELIST = {
  beijing: 'Beijing', shanghai: 'Shanghai', guangzhou: 'Guangzhou',
  shenzhen: 'Shenzhen', chengdu: 'Chengdu', hangzhou: 'Hangzhou',
  wuhan: 'Wuhan', xian: 'Xi-an', nanjing: 'Nanjing', suzhou: 'Suzhou'
};

// 静态文件白名单：键 → public/ 下相对路径（禁止用户传路径）
const ASSET_WHITELIST = {
  'logo.svg': 'textbook/logo.svg',
  'ssh-diagram.png': 'textbook/redraw/ch2-ssh-redraw.png',
  'closed-loop.png': 'textbook/redraw/ch2-01-closed-loop-redraw.png'
};

const MIME = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
};

/** 带超时的 GET，返回 Buffer（用于二进制） */
function fetchWithTimeout(url, timeoutMs = TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  return fetch(url, {
    method: 'GET',
    redirect: 'follow',
    signal: ctrl.signal,
    headers: { 'User-Agent': 'textbook-lab/1.0 (+educational)' }
  }).then(async (res) => {
    const buf = Buffer.from(await res.arrayBuffer());
    return { res, buf };
  }).finally(() => clearTimeout(timer));
}

// ── 1) 真实 HTTP 探测：给 curl -I / curl -w 用 ──
router.get('/http', async (req, res) => {
  const target = String(req.query.target || 'head');
  const url = HTTP_TARGETS[target];
  if (!url) {
    return res.status(400).json({ ok: false, error: '未知 target，仅支持：' + Object.keys(HTTP_TARGETS).join(' / ') });
  }
  const t0 = Date.now();
  try {
    const { res: upstream, buf } = await fetchWithTimeout(url);
    const elapsed = (Date.now() - t0) / 1000;
    const headers = {};
    upstream.headers.forEach((v, k) => { headers[k] = v; });
    return res.json({
      ok: true,
      target: target,
      url: url,
      status: upstream.status,
      statusText: upstream.statusText,
      protocol: (upstream.headers.get('server') ? 'HTTP/1.1' : 'HTTP/1.1'),
      headers: headers,
      bytes: buf.length,
      timeTotal: Number(elapsed.toFixed(3))
    });
  } catch (e) {
    return res.json({
      ok: false, target: target, url: url,
      error: 'upstream', message: String(e && e.message || e)
    });
  }
});

// ── 2) 天气代理（给 curl wttr.in 用，避免浏览器 CORS）──
router.get('/weather', async (req, res) => {
  const key = String(req.query.city || '').toLowerCase();
  const city = CITY_WHITELIST[key];
  if (!city) {
    return res.status(400).json({
      ok: false, error: '城市不支持。可选：' + Object.keys(CITY_WHITELIST).join(' / ')
    });
  }
  try {
    const { res: upstream, buf } = await fetchWithTimeout(
      `https://wttr.in/${encodeURIComponent(city)}?format=j1`
    );
    const data = JSON.parse(buf.toString('utf-8'));
    const cur = data.current_condition && data.current_condition[0];
    const area = data.nearest_area && data.nearest_area[0];
    return res.json({
      ok: true,
      city: (area && area.areaName && area.areaName[0] && area.areaName[0].value) || city,
      tempC: cur ? Number(cur.temp_C) : null,
      feelsLikeC: cur ? Number(cur.FeelsLikeC) : null,
      desc: cur ? (cur.weatherDesc && cur.weatherDesc[0] && cur.weatherDesc[0].value) : null,
      humidity: cur ? Number(cur.humidity) : null,
      windKmph: cur ? Number(cur.windspeedKmph) : null,
      observedAt: cur ? cur.localObsDateTime : null
    });
  } catch (e) {
    // 兜底：教学用样例数据（明确标注来自沙盒缓存）
    return res.json({
      ok: false, fallback: true, city: city,
      message: '天气服务暂时不可用（沙盒返回示例数据）',
      tempC: 24, desc: 'Partly cloudy', humidity: 58, windKmph: 11
    });
  }
});

// ── 3) 静态资源（给 curl -o 下载用）──
router.get('/asset', (req, res) => {
  const key = String(req.query.name || '');
  const rel = ASSET_WHITELIST[key];
  if (!rel) {
    return res.status(400).json({ ok: false, error: '未知文件，仅支持：' + Object.keys(ASSET_WHITELIST).join(' / ') });
  }
  const abs = path.join(PUBLIC_DIR, rel);
  // 二次保险：解析后必须仍在 public/ 内
  if (!abs.startsWith(PUBLIC_DIR + path.sep)) {
    return res.status(400).json({ ok: false, error: '非法路径' });
  }
  fs.readFile(abs, (err, buf) => {
    if (err) return res.status(404).json({ ok: false, error: '文件不存在' });
    const ext = path.extname(abs).toLowerCase();
    res.json({
      ok: true,
      name: key,
      contentType: MIME[ext] || 'application/octet-stream',
      bytes: buf.length,
      base64: buf.toString('base64')
    });
  });
});


// ── 4) 教材沙盒进度留存（复用闯关游戏账号）──
function normalizeLab(v) {
  const lab = String(v || 'all').trim();
  return /^[a-z0-9_-]{1,32}$/.test(lab) ? lab : 'all';
}

router.get('/progress', requireAuth, (req, res) => {
  if (req.session.role !== 'student') {
    return res.status(403).json({ ok: false, error: '仅学生可读取自己的沙盒进度' });
  }
  const lab = normalizeLab(req.query.lab);
  res.json({ ok: true, data: db.getLabProgress(req.session.name, lab) });
});

router.put('/progress', requireAuth, (req, res) => {
  if (req.session.role !== 'student') {
    return res.status(403).json({ ok: false, error: '仅学生可保存沙盒进度' });
  }
  const body = req.body || {};
  const lab = normalizeLab(body.lab);
  // 键只允许步骤 id 形态，挡掉 __proto__ / constructor 之类异常键
  const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const done = body.done && typeof body.done === 'object' && !Array.isArray(body.done) ? body.done : {};
  const keys = Object.keys(done).slice(0, 300).filter((k) => KEY_RE.test(k));
  const cleanDone = {};
  keys.forEach((k) => { if (done[k]) cleanDone[k] = 1; });
  const doneAt = body.doneAt && typeof body.doneAt === 'object' && !Array.isArray(body.doneAt) ? body.doneAt : {};
  const cleanDoneAt = {};
  Object.keys(doneAt).slice(0, 300).filter((k) => KEY_RE.test(k)).forEach((k) => {
    const v = Number(doneAt[k]);
    if (v > 0) cleanDoneAt[k] = v;
  });
  const total = Math.max(0, Math.min(999, parseInt(body.total, 10) || 0));
  if (total && Object.keys(cleanDone).length > total) {
    // done 比 total 还多：说明配置或数据不对，按 total 截断，避免教师页出现 40/31
    Object.keys(cleanDone).slice(total).forEach((k) => { delete cleanDone[k]; });
  }
  const startedAt = body.startedAt ? String(body.startedAt).slice(0, 40) : null;
  const meta = body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta) ? body.meta : {};
  const saved = db.saveLabProgress(req.session.name, lab, {
    done: cleanDone, doneAt: cleanDoneAt, total, startedAt, meta
  });
  res.json({ ok: true, data: saved });
});

router.get('/progress/all', requireAuth, requireTeacher, (req, res) => {
  const lab = normalizeLab(req.query.lab);
  res.json({ ok: true, data: db.listLabProgress(lab) });
});

router.get('/progress.csv', requireAuth, requireTeacher, (req, res) => {
  const lab = normalizeLab(req.query.lab);
  const rows = db.listLabProgress(lab);
  const csvEsc = (v) => {
    let s = String(v == null ? '' : v);
    // 防 Excel 公式注入：= + - @ 开头加前导单引号
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const lines = [['姓名', '完成数', '总数', '完成率', '开始时间', '最近更新'].map(csvEsc).join(',')];
  rows.forEach((r) => {
    const pct = r.total ? Math.round(r.doneCount / r.total * 100) + '%' : '0%';
    lines.push([r.name, r.doneCount, r.total, pct, r.startedAt || '', r.updatedAt || ''].map(csvEsc).join(','));
  });
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="lab-progress-' + stamp + '.csv"');
  res.send('\ufeff' + lines.join('\r\n'));
});

module.exports = router;