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
// 进度接口按学生计（鉴权后 keyGenerator 能拿到 session.name），避免机房 NAT 共用一个 IP 桶
const progressLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.session && req.session.name) || req.ip,
  message: { ok: false, error: '进度同步过于频繁，请稍后再试' }
});
router.use((req, res, next) => {
  if (req.path === '/progress' || req.path.indexOf('/progress/') === 0) return next();   // 进度接口鉴权后再限流
  return labLimiter(req, res, next);
});

// ── 沙盒步骤白名单：分母和步骤 id 以服务端配置为准，不信客户端传的 total ──
const LABS_DIR = path.join(__dirname, '..', 'public', 'textbook', 'labs');
const labCache = new Map();
function getLabConfig(lab) {
  if (!/^[a-z0-9_-]{1,32}$/.test(lab)) return null;
  const file = path.join(LABS_DIR, lab + '.json');
  if (!file.startsWith(LABS_DIR + path.sep)) return null;
  try {
    // 按 mtime+size 失效：教师改完 json 不重启也能生效
    const st = fs.statSync(file);
    const stamp = st.mtimeMs + ':' + st.size;
    const hit = labCache.get(lab);
    if (hit && hit.stamp === stamp) return hit.val;
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const steps = Array.isArray(cfg.steps) ? cfg.steps : [];
    const val = { ids: new Set(steps.map((s) => String(s.id))), total: steps.length };
    labCache.set(lab, { stamp, val });
    return val;
  } catch (e) {
    return null;
  }
}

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
  return /^[a-z0-9_-]{1,32}$/.test(lab) ? lab : null;
}

router.get('/progress', requireAuth, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.session.role !== 'student') {
    return res.status(403).json({ ok: false, error: '仅学生可读取自己的沙盒进度' });
  }
  const lab = normalizeLab(req.query.lab);
  if (!lab || !getLabConfig(lab)) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  res.json({ ok: true, data: db.getLabProgress(req.session.name, lab) });
});

router.put('/progress', requireAuth, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.session.role !== 'student') {
    return res.status(403).json({ ok: false, error: '仅学生可保存沙盒进度' });
  }
  const body = req.body || {};
  const lab = normalizeLab(body.lab);
  const labCfg = lab ? getLabConfig(lab) : null;
  if (!labCfg) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });

  // 只认服务端配置里的步骤 id；分母也用服务端步数，不信客户端 total
  const done = body.done && typeof body.done === 'object' && !Array.isArray(body.done) ? body.done : {};
  const cleanDone = {};
  Object.keys(done).forEach((k) => { if (labCfg.ids.has(k) && done[k]) cleanDone[k] = 1; });
  const doneAt = body.doneAt && typeof body.doneAt === 'object' && !Array.isArray(body.doneAt) ? body.doneAt : {};
  const cleanDoneAt = {};
  Object.keys(doneAt).forEach((k) => {
    if (!labCfg.ids.has(k)) return;
    const v = Number(doneAt[k]);
    if (v > 0) cleanDoneAt[k] = v;
  });
  const total = labCfg.total;
  const startedNum = Number(body.startedAt);
  const startedAt = startedNum > 0 ? String(Math.floor(startedNum)) : null;
  // meta 只留白名单键，且限制序列化长度，避免被当成任意存储
  const rawMeta = body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta) ? body.meta : {};
  const meta = {};
  if (rawMeta.hints && typeof rawMeta.hints === 'object' && !Array.isArray(rawMeta.hints)) {
    meta.hints = {};
    Object.keys(rawMeta.hints).slice(0, 100).forEach((k) => {
      if (labCfg.ids.has(k) && rawMeta.hints[k]) meta.hints[k] = 1;
    });
  }
  const elapsed = Number(rawMeta.elapsedMs);
  if (elapsed > 0) meta.elapsedMs = Math.min(elapsed, 365 * 24 * 3600 * 1000);
  if (JSON.stringify(meta).length > 2000) {
    return res.status(400).json({ ok: false, error: '附加信息过大' });
  }
  const saved = db.saveLabProgress(req.session.name, lab, {
    done: cleanDone, doneAt: cleanDoneAt, total, startedAt, meta,
    reset: !!body.reset, resetAt: Number(body.resetAt) || 0
  }, { ip: req.ip, ua: req.get('User-Agent') || '' });
  res.json({ ok: true, data: saved });
});

router.get('/progress/all', requireAuth, requireTeacher, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const lab = normalizeLab(req.query.lab);
  const cfg = lab ? getLabConfig(lab) : null;
  if (!cfg) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  const rows = db.listLabProgress(lab).map((r) => Object.assign({}, r, { total: r.total || cfg.total }));
  res.json({ ok: true, data: rows });
});

router.get('/progress.csv', requireAuth, requireTeacher, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const lab = normalizeLab(req.query.lab);
  if (!lab || !getLabConfig(lab)) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  const cfg = getLabConfig(lab);
  const rows = db.listLabProgress(lab).map((r) => Object.assign({}, r, { total: r.total || cfg.total }));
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