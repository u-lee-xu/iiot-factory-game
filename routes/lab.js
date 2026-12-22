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
  keyGenerator: (req) => (req.session && req.session.name) || rateLimit.ipKeyGenerator(req.ip),
  message: { ok: false, error: '进度同步过于频繁，请稍后再试' }
});
// 云端工程同样按学生计，避免机房 NAT 共用一个 IP 桶
const projectLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.session && req.session.name) || rateLimit.ipKeyGenerator(req.ip),
  message: { ok: false, error: '工程读写过于频繁，请稍后再试' }
});
router.use((req, res, next) => {
  if (req.path === '/progress' || req.path.indexOf('/progress/') === 0 ||
      req.path === '/project' ||
      req.path === '/exam-access' || req.path.indexOf('/exam-access/') === 0 ||
      req.path === '/exam-export.csv' || req.path === '/exam-export-checks.csv' ||
      req.path.indexOf('/assess-stats') === 0 || req.path.indexOf('/assess-check-stats') === 0) {
    return next();   // 进度、考试开放、工程与教师统计接口鉴权后再限流（机房 NAT 下避免共用 IP 桶）
  }
  return labLimiter(req, res, next);
});

// ── 沙盒步骤白名单：分母和步骤 id 以服务端配置为准，不信客户端传的 total ──
const LABS_DIR = path.join(__dirname, '..', 'public', 'textbook', 'labs');
const labCache = new Map();
// 校验 taskGroups：只保留字符串 id/label，checks 只保留当前步骤白名单内的 id
function normalizeTaskGroups(rawGroups, checks) {
  if (!Array.isArray(rawGroups)) return [];
  const allowed = new Set((checks || []).map((c) => String(c.id)));
  const out = [];
  const seen = new Set();
  rawGroups.forEach((g) => {
    if (!g || typeof g !== 'object') return;
    const id = typeof g.id === 'string' ? g.id.trim() : '';
    const label = typeof g.label === 'string' ? g.label.trim() : '';
    if (!id || !label || seen.has(id)) return;
    const ids = Array.isArray(g.checks)
      ? Array.from(new Set(g.checks.filter((x) => typeof x === 'string' && allowed.has(x))))
      : [];
    if (!ids.length) return;
    seen.add(id);
    out.push({ id, label, checks: ids });
  });
  return out;
}
// 期末考试开放控制：默认值（后台未保存过配置时回退到 all.json；all.json 缺失时用内置默认）
const DEFAULT_EXAM_STEPS = ['final-exam-lab', 'final-exam-lab-b'];
const DEFAULT_EXAM_ACCESS = {
  open: true,
  requireLogin: true,
  allowedStudents: ['张三', '徐雯'],
  allowedStudentIds: ['2025001', '2523161106'],
  steps: DEFAULT_EXAM_STEPS.slice()
};
const EXAM_ACCESS_EMPTY_BASE = {
  open: true,
  requireLogin: true,
  allowedStudents: [],
  allowedStudentIds: [],
  steps: DEFAULT_EXAM_STEPS.slice()
};
const EXAM_ACCESS_LIMITS = { maxList: 500, maxItemLen: 64, maxSteps: 20 };

function cloneExamAccess(cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  return {
    open: c.open !== false,
    requireLogin: c.requireLogin !== false,
    allowedStudents: Array.isArray(c.allowedStudents) ? c.allowedStudents.slice() : [],
    allowedStudentIds: Array.isArray(c.allowedStudentIds) ? c.allowedStudentIds.slice() : [],
    steps: Array.isArray(c.steps) ? c.steps.slice() : DEFAULT_EXAM_STEPS.slice()
  };
}
function normalizeStepList(v, fallback) {
  if (!Array.isArray(v)) return Array.isArray(fallback) ? fallback.slice() : DEFAULT_EXAM_STEPS.slice();
  const out = [];
  const seen = new Set();
  v.forEach((x) => {
    if (typeof x !== 'string' && typeof x !== 'number') return;
    const id = String(x).trim();
    if (!/^[a-z0-9_-]{1,32}$/.test(id) || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  });
  return out;
}
// 运行期解析（兼容 camelCase/snake_case，容错非数组/空项）
function normalizeExamAccess(raw, fallback) {
  const base = cloneExamAccess(fallback || EXAM_ACCESS_EMPTY_BASE);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const bool = (v, d) => typeof v === 'boolean' ? v : d;
  const toList = (v, d) => {
    if (v === undefined) return d.slice();
    if (!Array.isArray(v)) return [];
    return Array.from(new Set(v.filter((x) => (typeof x === 'string' || typeof x === 'number') && String(x).trim() !== '')
      .map((x) => String(x).trim())));
  };
  const openRaw = raw.open !== undefined ? raw.open : raw.isOpen;
  const requireLoginRaw = raw.requireLogin !== undefined ? raw.requireLogin : raw.require_login;
  const namesRaw = raw.allowedStudents !== undefined ? raw.allowedStudents : raw.allowed_students;
  const idsRaw = raw.allowedStudentIds !== undefined ? raw.allowedStudentIds : raw.allowed_student_ids;
  const stepsRaw = raw.steps !== undefined ? raw.steps : raw.allowed_steps;
  return {
    open: bool(openRaw, base.open),
    requireLogin: bool(requireLoginRaw, base.requireLogin),
    allowedStudents: toList(namesRaw, base.allowedStudents),
    allowedStudentIds: toList(idsRaw, base.allowedStudentIds),
    steps: stepsRaw === undefined ? base.steps : normalizeStepList(stepsRaw, base.steps)
  };
}
// 动态配置：DB 后台覆盖优先；未保存过则回退 all.json 顶层 examAccess（缺省内置默认）
function resolveExamAccess(labCfg) {
  let stored = null;
  try { stored = db.getLabExamAccess(); } catch (e) { stored = null; }
  if (stored && stored.config) {
    return {
      config: normalizeExamAccess(stored.config, EXAM_ACCESS_EMPTY_BASE),
      overridden: true,
      source: 'override',
      updatedAt: stored.updatedAt || ''
    };
  }
  const fallback = labCfg && labCfg.examAccess ? labCfg.examAccess : DEFAULT_EXAM_ACCESS;
  return {
    config: normalizeExamAccess(fallback, EXAM_ACCESS_EMPTY_BASE),
    overridden: false,
    source: 'default',
    updatedAt: ''
  };
}
// 已登录学生是否允许参加考试；student 为 null 表示未登录/无效 token
function isExamAccessAllowed(cfg, student) {
  if (!cfg || !cfg.open) return false;
  const hasLists = cfg.allowedStudents.length > 0 || cfg.allowedStudentIds.length > 0;
  if (!student) return cfg.requireLogin === false && !hasLists;
  if (hasLists) {
    const name = student.name || '';
    const sid = student.studentId ? String(student.studentId) : '';
    return (cfg.allowedStudents.length > 0 && cfg.allowedStudents.includes(name)) ||
      (cfg.allowedStudentIds.length > 0 && sid !== '' && cfg.allowedStudentIds.includes(sid));
  }
  return true; // 白名单为空：仅要求已登录（requireLogin=false 时未登录也放行，见上）
}
function getOptionalStudent(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  if (!token) return null;
  let session = null;
  try { session = db.validateSession(token); } catch (e) { session = null; }
  if (!session || session.role !== 'student') return null;
  const stu = db.findStudent(session.name);
  return {
    name: stu ? stu.name : session.name,
    studentId: stu && stu.student_id ? String(stu.student_id) : ''
  };
}
function examAccessConfigResponse(config, overridden, updatedAt) {
  const c = cloneExamAccess(config);
  return {
    open: c.open,
    requireLogin: c.requireLogin,
    allowedStudents: c.allowedStudents,
    allowedStudentIds: c.allowedStudentIds,
    steps: c.steps,
    source: overridden ? 'override' : 'default',
    overridden: !!overridden,
    updatedAt: updatedAt || ''
  };
}
function validateStrictStringList(raw, label) {
  if (!Array.isArray(raw)) return { error: label + ' 必须为数组' };
  if (raw.length > EXAM_ACCESS_LIMITS.maxList) {
    return { error: label + ' 最多 ' + EXAM_ACCESS_LIMITS.maxList + ' 项' };
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') return { error: label + ' 只能包含字符串' };
    const v = item.trim();
    if (!v) continue;
    if (v.length > EXAM_ACCESS_LIMITS.maxItemLen) {
      return { error: label + ' 单项不能超过 ' + EXAM_ACCESS_LIMITS.maxItemLen + ' 个字符' };
    }
    if (/[\x00-\x1f\x7f<>]/.test(v) || /^[=+\-@]/.test(v)) {
      return { error: label + ' 包含非法字符' };
    }
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
    if (out.length > EXAM_ACCESS_LIMITS.maxList) {
      return { error: label + ' 最多 ' + EXAM_ACCESS_LIMITS.maxList + ' 项' };
    }
  }
  return { value: out };
}
function validateStrictSteps(raw) {
  if (!Array.isArray(raw)) return { error: 'steps 必须为数组' };
  if (raw.length > EXAM_ACCESS_LIMITS.maxSteps) {
    return { error: 'steps 最多 ' + EXAM_ACCESS_LIMITS.maxSteps + ' 项' };
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') return { error: 'steps 只能包含字符串' };
    const v = item.trim();
    if (!/^[a-z0-9_-]{1,32}$/.test(v)) return { error: 'steps 包含非法步骤 id' };
    if (seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  return { value: out };
}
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
    const isPlc = lab === 'plc';
    const steps = (Array.isArray(cfg.steps) && cfg.steps.length)
      ? cfg.steps
      : (isPlc && Array.isArray(cfg.tasks) ? cfg.tasks : []);
    const assess = new Map();
    if (isPlc) {
      // PLC：评分配置从 tasks[] 派生；steps[] 只负责 id/total
      (Array.isArray(cfg.tasks) ? cfg.tasks : []).forEach((task) => {
        if (!task || !task.id || !Array.isArray(task.checks) || !task.checks.length) {
          if (task && task.id) console.warn('[lab] plc task skipped (no checks):', task.id);
          return;
        }
        const seen = new Set();
        const checks = [];
        task.checks.forEach((ck) => {
          if (!ck || !ck.id) return;
          const id = String(ck.id);
          if (seen.has(id)) return;
          seen.add(id);
          const weight = Number(ck.weight);
          if (!Number.isFinite(weight) || weight <= 0 || Math.round(weight) !== weight) return;
          checks.push({
            id,
            label: String(ck.label || ck.id),
            weight,
            critical: false
          });
        });
        const maxScore = checks.reduce((a, c) => a + c.weight, 0);
        if (!checks.length || checks.length > 10 || maxScore !== 100 || seen.size !== task.checks.length) {
          console.warn('[lab] plc task skipped (invalid checks/weights):', task.id,
            'checks=' + task.checks.length + ' sum=' + maxScore);
          return;
        }
        assess.set(String(task.id), {
          passScore: Number(task.passScore) || 100,
          maxScore,
          hintMax: Math.max(1, (task.hints || []).length || 1),
          label: String(task.title || task.id).slice(0, 12),
          title: String(task.title || ''),
          chapter: '',
          category: typeof task.category === 'string' ? task.category : '',
          taskGroups: normalizeTaskGroups(task.taskGroups, checks),
          checks
        });
      });
    } else {
      steps.forEach((s) => {
        if (!s || !s.assessment) return;
        const maxScore = (s.checks || []).reduce((a, c) => a + (Number(c.weight) || 0), 0) || 100;
        const chapter = String(s.chapter || '');
        // 分项显示用的短标签：章节号（1.9 / 2.9 / 5.7），没有章节号就用标题前几个字
        const short = (chapter.split(/\s+/)[0] || String(s.title || s.id)).slice(0, 12);
        const checks = (s.checks || []).map((ck) => ({
          id: String(ck.id || ''),
          label: String(ck.label || ck.id || ''),
          weight: Number(ck.weight) || 0,
          critical: !!ck.critical
        })).filter((ck) => ck.id);
        assess.set(String(s.id), {
          passScore: Number(s.passScore) || 60,
          maxScore,
          hintMax: Math.max(1, (s.hints || []).length || 1),
          label: short,
          title: String(s.title || ''),
          chapter,
          category: typeof s.category === 'string' ? s.category : '',
          taskGroups: normalizeTaskGroups(s.taskGroups, checks),
          checks
        });
      });
    }
    const rawExamAccess = cfg.examAccess !== undefined ? cfg.examAccess : cfg.exam_access;
    const hasStaticExamAccess = rawExamAccess && typeof rawExamAccess === 'object' && !Array.isArray(rawExamAccess);
    const examAccess = hasStaticExamAccess
      ? normalizeExamAccess(rawExamAccess, EXAM_ACCESS_EMPTY_BASE)
      : cloneExamAccess(DEFAULT_EXAM_ACCESS);
    // 所有 category=exam 的步骤 id（即使不是 assessment 也纳入访问控制）
    const examIds = new Set();
    const collectExam = (list) => {
      (Array.isArray(list) ? list : []).forEach((s) => {
        if (s && s.category === 'exam' && s.id) examIds.add(String(s.id));
      });
    };
    collectExam(steps);
    if (isPlc) collectExam(cfg.tasks);
    assess.forEach((ac, id) => { if (ac && ac.category === 'exam') examIds.add(String(id)); });
    const val = {
      ids: new Set(steps.map((s) => String(s.id))),
      total: steps.length,
      assess,
      plc: isPlc,
      examAccess,
      examIds
    };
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

// ── 云端工程：单工程覆盖式保存（当前只开放 plc）──
const PROJECT_FORMAT = 'textbook-plc-project';
const PROJECT_VERSION = 1;
const PROJECT_MAX_BYTES = 512 * 1024;

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function validateLabProject(project) {
  if (!isPlainObject(project)) return '工程数据格式不正确';
  if (project.format !== PROJECT_FORMAT) return '工程格式不正确';
  if (project.version !== PROJECT_VERSION) return '工程版本不支持';
  if (typeof project.code !== 'string') return '工程代码缺失';
  return null;
}

router.get('/project', requireAuth, projectLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.session.role !== 'student') {
    return res.status(403).json({ ok: false, error: '仅学生可读写自己的工程' });
  }
  const lab = normalizeLab(req.query.lab);
  if (!lab || lab !== 'plc' || !getLabConfig(lab)) {
    return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  }
  try {
    res.json({ ok: true, data: { project: db.getLabProject(req.session.name, lab) } });
  } catch (e) {
    res.status(500).json({ ok: false, error: '读取失败' });
  }
});

router.put('/project', requireAuth, projectLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.session.role !== 'student') {
    return res.status(403).json({ ok: false, error: '仅学生可读写自己的工程' });
  }
  const body = req.body || {};
  const lab = normalizeLab(body.lab);
  if (!lab || lab !== 'plc' || !getLabConfig(lab)) {
    return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  }
  const project = body.project;
  const invalid = validateLabProject(project);
  if (invalid) return res.status(400).json({ ok: false, error: invalid });

  // 原始请求体已由 server.js 单独放宽到 512KB；这里再兜一层存储体积
  const json = JSON.stringify(project);
  if (Buffer.byteLength(json, 'utf8') > PROJECT_MAX_BYTES) {
    return res.status(413).json({ ok: false, error: '工程文件过大' });
  }
  try {
    const saved = db.saveLabProject(req.session.name, lab, project);
    res.json({ ok: true, data: saved });
  } catch (e) {
    res.status(500).json({ ok: false, error: '保存失败' });
  }
});

// 沙盒前端：获取当前考试开放状态（公开；带有效学生 token 时按白名单计算，不泄露名单）
router.get('/exam-access', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const resolved = resolveExamAccess(getLabConfig('all'));
  const cfg = resolved.config;
  const student = getOptionalStudent(req);
  const allowed = isExamAccessAllowed(cfg, student);
  res.json({
    ok: true,
    data: {
      open: cfg.open,
      requireLogin: cfg.requireLogin,
      allowed,
      steps: allowed ? cfg.steps.slice() : []
    }
  });
});

// 教师后台：读取完整考试开放配置
router.get('/exam-access/config', requireAuth, requireTeacher, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const resolved = resolveExamAccess(getLabConfig('all'));
  res.json({
    ok: true,
    data: examAccessConfigResponse(resolved.config, resolved.overridden, resolved.updatedAt)
  });
});

// 教师后台：保存考试开放配置（即时生效，持久化到 DB）
router.put('/exam-access/config', requireAuth, requireTeacher, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ ok: false, error: '配置格式不正确' });
  }
  const current = resolveExamAccess(getLabConfig('all')).config;
  const next = cloneExamAccess(current);
  if (body.open !== undefined) {
    if (typeof body.open !== 'boolean') return res.status(400).json({ ok: false, error: 'open 必须为布尔值' });
    next.open = body.open;
  }
  if (body.requireLogin !== undefined) {
    if (typeof body.requireLogin !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'requireLogin 必须为布尔值' });
    }
    next.requireLogin = body.requireLogin;
  }
  if (body.allowedStudents !== undefined) {
    const r = validateStrictStringList(body.allowedStudents, 'allowedStudents');
    if (r.error) return res.status(400).json({ ok: false, error: r.error });
    next.allowedStudents = r.value;
  }
  if (body.allowedStudentIds !== undefined) {
    const r = validateStrictStringList(body.allowedStudentIds, 'allowedStudentIds');
    if (r.error) return res.status(400).json({ ok: false, error: r.error });
    next.allowedStudentIds = r.value;
  }
  if (body.steps !== undefined) {
    const r = validateStrictSteps(body.steps);
    if (r.error) return res.status(400).json({ ok: false, error: r.error });
    next.steps = r.value;
  }
  try {
    const saved = db.setLabExamAccess(next);
    const cfg = normalizeExamAccess(saved && saved.config ? saved.config : next, EXAM_ACCESS_EMPTY_BASE);
    res.json({
      ok: true,
      data: examAccessConfigResponse(cfg, true, saved && saved.updatedAt ? saved.updatedAt : '')
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: '保存失败' });
  }
});

router.get('/progress', requireAuth, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.session.role !== 'student') {
    return res.status(403).json({ ok: false, error: '仅学生可读取自己的沙盒进度' });
  }
  const lab = normalizeLab(req.query.lab);
  if (!lab || !getLabConfig(lab)) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  res.json({ ok: true, data: db.getLabProgress(req.session.name, lab), serverNow: Date.now() });
});

router.put('/progress', requireAuth, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.session.role !== 'student') {
    return res.status(403).json({ ok: false, error: '仅学生可保存沙盒进度' });
  }
  let body = req.body || {};
  const lab = normalizeLab(body.lab);
  const labCfg = lab ? getLabConfig(lab) : null;
  if (!labCfg) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  const assessCfg = labCfg.assess || new Map();
  const isPlc = lab === 'plc';

  // 考试访问控制：按后台动态配置（DB 覆盖或 all.json 默认）过滤未授权学生的 exam step
  let filteredSteps = new Set();
  const accessCfg = resolveExamAccess(labCfg).config;
  const stu = db.findStudent(req.session.name);
  const studentInfo = {
    name: stu ? stu.name : req.session.name,
    studentId: stu && stu.student_id ? String(stu.student_id) : ''
  };
  const examAllowed = isExamAccessAllowed(accessCfg, studentInfo);
  if (!examAllowed) {
    // 只拦截配置 steps 中存在的步骤（默认仅期末 A/B 两卷），不要误伤综合项目一/二
    const blocked = new Set(
      (accessCfg.steps || []).filter((id) => labCfg.ids && labCfg.ids.has(String(id)))
    );
    if (blocked.size) {
      const filterMap = (obj) => {
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { out: obj, dropped: 0 };
        const out = {};
        let dropped = 0;
        Object.keys(obj).forEach((k) => {
          if (blocked.has(String(k))) { filteredSteps.add(String(k)); dropped += 1; return; }
          out[k] = obj[k];
        });
        return { out, dropped };
      };
      const clone = Object.assign({}, body);
      if (body.done && typeof body.done === 'object' && !Array.isArray(body.done)) clone.done = filterMap(body.done).out;
      if (body.doneAt && typeof body.doneAt === 'object' && !Array.isArray(body.doneAt)) clone.doneAt = filterMap(body.doneAt).out;
      if (body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta)) {
        const m = Object.assign({}, body.meta);
        ['scores', 'hintsUsed', 'assessMs', 'assessItems', 'hints', 'assessTouch'].forEach((key) => {
          if (body.meta[key] && typeof body.meta[key] === 'object' && !Array.isArray(body.meta[key])) {
            const r = filterMap(body.meta[key]);
            // 只含被过滤的考试键时不要用空对象覆盖已有普通步骤 meta
            if (r.dropped && !Object.keys(r.out).length) delete m[key];
            else m[key] = r.out;
          }
        });
        clone.meta = m;
      }
      body = clone;
    }
  }

  // 只认服务端配置里的步骤 id；分母也用服务端步数，不信客户端 total
  const rawMeta = body.meta && typeof body.meta === 'object' && !Array.isArray(body.meta) ? body.meta : {};
  const rawScores = rawMeta.scores && typeof rawMeta.scores === 'object' && !Array.isArray(rawMeta.scores) ? rawMeta.scores : {};

  // PLC 成绩：只信 assessItems，按配置权重重算；客户端 scores 仅作兼容输入
  let plcRecomputed = null;
  if (isPlc) {
    const rawItemsObj = rawMeta.assessItems && typeof rawMeta.assessItems === 'object' && !Array.isArray(rawMeta.assessItems) ? rawMeta.assessItems : null;
    plcRecomputed = new Map();
    if (rawItemsObj) {
      Object.keys(rawItemsObj).slice(0, 30).forEach((id) => {
        const ac = assessCfg.get(id);
        if (!ac) return;
        const rec = rawItemsObj[id];
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return;
        const provided = new Map();
        if (Array.isArray(rec.items)) {
          rec.items.slice(0, 50).forEach((it) => {
            if (!it || typeof it.id !== 'string' || provided.has(it.id)) return;
            provided.set(it.id, it.ok === true);
          });
        }
        // 覆盖该任务全部检查项；未提供的按失败计算
        const items = ac.checks.map((ck) => ({ id: ck.id, ok: provided.get(ck.id) === true }));
        const score = items.reduce((sum, it, idx) => sum + (it.ok ? ac.checks[idx].weight : 0), 0);
        plcRecomputed.set(id, {
          at: Number(rec.at) > 0 ? Number(rec.at) : Date.now(),
          score: Math.min(ac.maxScore, Math.max(0, Math.round(score))),
          items
        });
      });
    }
    const hasClientScores = Object.keys(rawScores).some((id) => assessCfg.has(id));
    if (hasClientScores && !plcRecomputed.size) {
      return res.status(400).json({ ok: false, error: 'PLC 成绩必须附带分项结果' });
    }
  }

  // done 必须达到 passScore：PLC 用重算分，all 保持原有客户端分数规则
  const done = body.done && typeof body.done === 'object' && !Array.isArray(body.done) ? body.done : {};
  const cleanDone = {};
  Object.keys(done).forEach((k) => {
    if (!labCfg.ids.has(k) || !done[k]) return;
    const ac = assessCfg.get(k);
    if (isPlc) {
      if (!ac) return;
      const rec = plcRecomputed.get(k);
      if (!rec || rec.score < ac.passScore) return;
    } else if (ac) {
      const sc = Number(rawScores[k]);
      if (!isFinite(sc) || sc < ac.passScore) return;
    }
    cleanDone[k] = 1;
  });
  const doneAt = body.doneAt && typeof body.doneAt === 'object' && !Array.isArray(body.doneAt) ? body.doneAt : {};
  const cleanDoneAt = {};
  Object.keys(doneAt).forEach((k) => {
    if (!labCfg.ids.has(k)) return;
    if (isPlc && !cleanDone[k]) return;
    const v = Number(doneAt[k]);
    if (v > 0) cleanDoneAt[k] = v;
  });
  const total = labCfg.total;
  const startedNum = Number(body.startedAt);
  const startedAt = startedNum > 0 ? String(Math.floor(startedNum)) : null;
  // meta 只留白名单键，且限制序列化长度，避免被当成任意存储
  const meta = {};
  if (rawMeta.hints && typeof rawMeta.hints === 'object' && !Array.isArray(rawMeta.hints)) {
    meta.hints = {};
    Object.keys(rawMeta.hints).slice(0, 100).forEach((k) => {
      if (labCfg.ids.has(k) && rawMeta.hints[k]) meta.hints[k] = 1;
    });
  }
  const elapsed = Number(rawMeta.elapsedMs);
  if (elapsed > 0) meta.elapsedMs = Math.min(elapsed, 365 * 24 * 3600 * 1000);
  // 提示档位、用时：只认配置里的步骤 id，数值一律夹紧。
  ['hintsUsed', 'assessMs'].forEach((key) => {
    const src = rawMeta[key];
    if (!src || typeof src !== 'object' || Array.isArray(src)) return;
    meta[key] = {};
    Object.keys(src).slice(0, 100).forEach((id) => {
      if (!labCfg.ids.has(id)) return;
      const v = Number(src[id]);
      if (!isFinite(v) || v <= 0) return;
      const ac = assessCfg.get(id);
      if (!ac) return;
      if (key === 'hintsUsed') meta[key][id] = Math.min(ac.hintMax, Math.round(v));
      else meta[key][id] = Math.min(v, 7 * 24 * 3600 * 1000);
    });
  });
  if (isPlc) {
    meta.scores = {};
    meta.assessItems = {};
    plcRecomputed.forEach((rec, id) => {
      meta.scores[id] = rec.score;
      meta.assessItems[id] = rec;
    });
  } else {
    // all：保持原有 scores 规则（0 不写入）
    const allScores = rawMeta.scores;
    if (allScores && typeof allScores === 'object' && !Array.isArray(allScores)) {
      meta.scores = {};
      Object.keys(allScores).slice(0, 100).forEach((id) => {
        if (!labCfg.ids.has(id)) return;
        const v = Number(allScores[id]);
        if (!isFinite(v) || v <= 0) return;
        const ac = assessCfg.get(id);
        if (!ac) return;
        meta.scores[id] = Math.min(ac.maxScore, Math.round(v));
      });
    }
  }
  const rawTouch = rawMeta.assessTouch;
  if (rawTouch && typeof rawTouch === 'object' && !Array.isArray(rawTouch)) {
    meta.assessTouch = {};
    Object.keys(rawTouch).slice(0, 50).forEach((id) => {
      if (!assessCfg.has(id)) return;
      const v = Number(rawTouch[id]);
      if (isFinite(v) && v > 0) meta.assessTouch[id] = Math.min(v, Date.now() + 86400000);
    });
  }
  if (!isPlc) {
    const rawItems = rawMeta.assessItems;
    if (rawItems && typeof rawItems === 'object' && !Array.isArray(rawItems)) {
      meta.assessItems = {};
      Object.keys(rawItems).slice(0, 50).forEach((id) => {
        const ac = assessCfg.get(id);
        if (!ac || !Array.isArray(ac.checks) || !ac.checks.length) return;
        const rec = rawItems[id];
        if (!rec || !Array.isArray(rec.items)) return;
        const byId = new Map(ac.checks.map((ck) => [ck.id, ck]));
        const seen = {};
        const items = [];
        rec.items.slice(0, ac.checks.length).forEach((it) => {
          if (!it || typeof it.id !== 'string') return;
          const ck = byId.get(it.id);
          if (!ck || seen[ck.id]) return;
          seen[ck.id] = 1;
          items.push({ id: ck.id, ok: !!it.ok });
        });
        if (items.length) {
          const rawScore = Number(rawScores[id]) || 0;
          meta.assessItems[id] = {
            at: Number(rec.at) || Date.now(),
            score: Math.min(ac.maxScore, Math.max(0, Math.round(rawScore))),
            items
          };
        }
      });
    }
  }
  if (JSON.stringify(meta).length > 30000) {
    return res.status(400).json({ ok: false, error: '附加信息过大' });
  }
  const saved = db.saveLabProgress(req.session.name, lab, {
    done: cleanDone, doneAt: cleanDoneAt, total, startedAt, meta,
    reset: !!body.reset, resetAt: Number(body.resetAt) || 0
  }, { ip: req.ip, ua: req.get('User-Agent') || '' });
  const resp = { ok: true, data: saved };
  if (filteredSteps.size) resp.filtered = Array.from(filteredSteps);
  res.json(resp);
});

// 综合任务分项：把 scores 按配置展开成 [ {label, score, max, passed, done} ]
function decorateAssess(rows, cfg) {
  const entries = Array.from((cfg.assess || new Map()).entries());
  const allowZero = !!cfg.plc;
  return rows.map((r) => {
    const items = entries.map(([id, ac]) => {
      const raw = Number(r.scores && r.scores[id]);
      const has = isFinite(raw) && (allowZero ? raw >= 0 : raw > 0);
      const shown = has ? Math.min(ac.maxScore, Math.max(0, raw)) : null;
      return {
        id,
        label: ac.label,
        title: ac.title,
        score: shown,
        max: ac.maxScore,
        passScore: ac.passScore,
        passed: shown != null && shown >= ac.passScore,
        done: !!(r.done && r.done[id])
      };
    });
    const scored = items.filter((i) => i.score != null);
    return Object.assign({}, r, {
      assessItems: items,
      assessPassed: items.filter((i) => i.passed).length,
      assessTotal: items.length,
      assessSum: scored.reduce((a, i) => a + i.score, 0),
      assessMax: items.reduce((a, i) => a + i.max, 0)
    });
  });
}

// 重置单个综合任务：清掉这一题的完成标记、分数、提示档位、用时
router.post('/progress/assess-reset', requireAuth, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.session.role !== 'student') {
    return res.status(403).json({ ok: false, error: '仅学生可重置自己的任务' });
  }
  const body = req.body || {};
  const lab = normalizeLab(body.lab);
  const cfg = lab ? getLabConfig(lab) : null;
  if (!cfg) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  const stepId = String(body.stepId || '');
  if (!cfg.assess || !cfg.assess.has(stepId)) {
    return res.status(400).json({ ok: false, error: '不是可重置的综合任务' });
  }
  const saved = db.resetLabAssessment(req.session.name, lab, stepId);
  res.json({ ok: true, data: saved });
});

// 重置单个非综合任务步骤：清完成标记/分项并写墓碑
router.post('/progress/step-reset', requireAuth, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (req.session.role !== 'student') {
    return res.status(403).json({ ok: false, error: '仅学生可重置自己的任务' });
  }
  const body = req.body || {};
  if (!body.lab || typeof body.lab !== 'string' || !body.lab.trim()) {
    return res.status(400).json({ ok: false, error: '缺少 lab' });
  }
  const lab = normalizeLab(body.lab);
  const cfg = lab ? getLabConfig(lab) : null;
  if (!cfg) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  // PLC 任务全部是综合评分任务，没有“非综合步骤”，明确拒绝避免虚假能力
  if (lab === 'plc') {
    return res.status(400).json({ ok: false, error: '综合任务请用 assess-reset' });
  }
  const stepId = String(body.stepId || '');
  if (!cfg.ids || !cfg.ids.has(stepId)) {
    return res.status(400).json({ ok: false, error: '未知的任务步骤' });
  }
  if (cfg.assess && cfg.assess.has(stepId)) {
    return res.status(400).json({ ok: false, error: '综合任务请用 assess-reset' });
  }
  const saved = db.resetLabStep(req.session.name, lab, stepId);
  res.json({ ok: true, data: saved, serverNow: Date.now() });
});

// 综合项目按题统计：提交数、通过率、平均分、平均提示档、平均用时
router.get('/assess-stats', requireAuth, requireTeacher, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const lab = normalizeLab(req.query.lab);
  const cfg = lab ? getLabConfig(lab) : null;
  if (!cfg) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  const rows = db.listLabProgress(lab);
  const items = Array.from((cfg.assess || new Map()).entries()).map(([id, ac]) => {
    let submitted = 0, passed = 0, scoreSum = 0, hintSum = 0, msSum = 0, msN = 0;
    rows.forEach((r) => {
      const rec = r.assessItems && r.assessItems[id];
      const hasRec = !!(rec && Array.isArray(rec.items) && rec.items.length);
      const raw = Number(r.scores && r.scores[id]);
      const s = isFinite(raw) ? Math.min(ac.maxScore, Math.max(0, raw)) : 0;
      const tot = r.assessTotals && r.assessTotals[id];
      if (!hasRec && s <= 0 && !tot) return;
      submitted += 1;
      scoreSum += s;
      if (s >= ac.passScore) passed += 1;
      const h = Number(r.hintsUsed && r.hintsUsed[id]);
      if (isFinite(h) && h > 0) hintSum += h;
      const ms = Number(r.assessMs && r.assessMs[id]);
      if (isFinite(ms) && ms > 0) { msSum += ms; msN += 1; }
    });
    return {
      id,
      label: ac.label,
      title: ac.title,
      max: ac.maxScore,
      passScore: ac.passScore,
      submitted,
      passed,
      passRate: submitted ? Math.round(passed / submitted * 100) : 0,
      avgScore: submitted ? Math.round(scoreSum / submitted) : null,
      avgHints: submitted ? Math.round(hintSum / submitted * 10) / 10 : null,
      avgMs: msN ? Math.round(msSum / msN) : null
    };
  });
  res.json({ ok: true, data: { totalStudents: rows.length, items } });
});

// 综合项目按评分点统计：看全班最常卡在哪一项
router.get('/assess-check-stats', requireAuth, requireTeacher, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const lab = normalizeLab(req.query.lab);
  const cfg = lab ? getLabConfig(lab) : null;
  if (!cfg) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  const rows = db.listLabProgress(lab);
  const items = Array.from((cfg.assess || new Map()).entries()).map(([id, ac]) => {
    const stats = new Map((ac.checks || []).map((ck) => [ck.id, {
      id: ck.id, label: ck.label, weight: ck.weight, critical: ck.critical, attempts: 0, failed: 0
    }]));
    let submitted = 0;
    rows.forEach((r) => {
      const rec = r.assessItems && r.assessItems[id];
      const hasRec = !!(rec && Array.isArray(rec.items) && rec.items.length);
      const raw = Number(r.scores && r.scores[id]);
      const tot = r.assessTotals && r.assessTotals[id];
      if (!hasRec && !(isFinite(raw) && raw > 0) && !tot) return;
      submitted += 1;
      if (tot && typeof tot === 'object') {
        Object.keys(tot).forEach((cid) => {
          const st = stats.get(cid);
          if (!st) return;
          st.attempts += Number(tot[cid].a) || 0;
          st.failed += Number(tot[cid].f) || 0;
        });
      } else if (hasRec) {
        rec.items.forEach((it) => {
          const st = stats.get(it.id);
          if (!st) return;
          st.attempts += 1;
          if (!it.ok) st.failed += 1;
        });
      }
    });
    return {
      id,
      label: ac.label,
      title: ac.title,
      submitted,
      checks: Array.from(stats.values()).map((st) => Object.assign({}, st, {
        failRate: st.attempts ? Math.round(st.failed / st.attempts * 100) : 0
      }))
    };
  });
  res.json({ ok: true, data: { totalStudents: rows.length, items } });
});

router.get('/assess-check-stats.csv', requireAuth, requireTeacher, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const lab = normalizeLab(req.query.lab);
  const cfg = lab ? getLabConfig(lab) : null;
  if (!cfg) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  const rows = db.listLabProgress(lab);
  const csvEsc = (v) => {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const lines = [['项目', '评分点', '分值', '关键项', '作答数', '失败数', '失败率'].map(csvEsc).join(',')];
  Array.from((cfg.assess || new Map()).entries()).forEach(([id, ac]) => {
    const stats = new Map((ac.checks || []).map((ck) => [ck.id, { ck, attempts: 0, failed: 0 }]));
    rows.forEach((r) => {
      const rec = r.assessItems && r.assessItems[id];
      const hasRec = !!(rec && Array.isArray(rec.items) && rec.items.length);
      const tot = r.assessTotals && r.assessTotals[id];
      if (tot && typeof tot === 'object') {
        Object.keys(tot).forEach((cid) => {
          const st = stats.get(cid);
          if (!st) return;
          st.attempts += Number(tot[cid].a) || 0;
          st.failed += Number(tot[cid].f) || 0;
        });
      } else if (hasRec) {
        rec.items.forEach((it) => {
          const st = stats.get(it.id);
          if (!st) return;
          st.attempts += 1;
          if (!it.ok) st.failed += 1;
        });
      }
    });
    stats.forEach((st) => {
      lines.push([ac.label, st.ck.label, st.ck.weight, st.ck.critical ? '关键项' : '', st.attempts, st.failed,
        st.attempts ? Math.round(st.failed / st.attempts * 100) + '%' : ''].map(csvEsc).join(','));
    });
  });
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="assess-check-stats-' + stamp + '.csv"');
  res.send('\ufeff' + lines.join('\r\n'));
});

router.get('/assess-stats.csv', requireAuth, requireTeacher, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const lab = normalizeLab(req.query.lab);
  const cfg = lab ? getLabConfig(lab) : null;
  if (!cfg) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  const rows = db.listLabProgress(lab);
  const csvEsc = (v) => {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const lines = [['项目', '满分', '及格线', '提交数', '通过数', '通过率', '平均分', '平均提示档', '平均用时(分)'].map(csvEsc).join(',')];
  Array.from((cfg.assess || new Map()).entries()).forEach(([id, ac]) => {
    let submitted = 0, passed = 0, scoreSum = 0, hintSum = 0, msSum = 0, msN = 0;
    rows.forEach((r) => {
      const rec = r.assessItems && r.assessItems[id];
      const hasRec = !!(rec && Array.isArray(rec.items) && rec.items.length);
      const raw = Number(r.scores && r.scores[id]);
      const s = isFinite(raw) ? Math.min(ac.maxScore, Math.max(0, raw)) : 0;
      const tot = r.assessTotals && r.assessTotals[id];
      if (!hasRec && s <= 0 && !tot) return;
      submitted += 1; scoreSum += s;
      if (s >= ac.passScore) passed += 1;
      const h = Number(r.hintsUsed && r.hintsUsed[id]);
      if (isFinite(h) && h > 0) hintSum += h;
      const ms = Number(r.assessMs && r.assessMs[id]);
      if (isFinite(ms) && ms > 0) { msSum += ms; msN += 1; }
    });
    lines.push([ac.label, ac.maxScore, ac.passScore, submitted, passed,
      submitted ? Math.round(passed / submitted * 100) + '%' : '0%',
      submitted ? Math.round(scoreSum / submitted) : '',
      submitted ? Math.round(hintSum / submitted * 10) / 10 : '',
      msN ? Math.round(msSum / msN / 60000 * 10) / 10 : ''].map(csvEsc).join(','));
  });
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="assess-stats-' + stamp + '.csv"');
  res.send('\ufeff' + lines.join('\r\n'));
});

router.get('/progress/all', requireAuth, requireTeacher, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const lab = normalizeLab(req.query.lab);
  const cfg = lab ? getLabConfig(lab) : null;
  if (!cfg) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  const rows = decorateAssess(
    db.listLabProgress(lab).map((r) => Object.assign({}, r, { total: r.total || cfg.total })),
    cfg
  );
  res.json({ ok: true, data: rows });
});

router.get('/progress.csv', requireAuth, requireTeacher, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const lab = normalizeLab(req.query.lab);
  if (!lab || !getLabConfig(lab)) return res.status(400).json({ ok: false, error: '未知的沙盒配置' });
  const cfg = getLabConfig(lab);
  const isPlc = lab === 'plc';
  const taskWord = isPlc ? '任务' : '综合任务';
  const rows = decorateAssess(
    db.listLabProgress(lab).map((r) => Object.assign({}, r, { total: r.total || cfg.total })),
    cfg
  );
  const assessCols = Array.from((cfg.assess || new Map()).entries())
    .map(([id, ac]) => ({ id, label: isPlc ? (ac.title || ac.label) : ac.label }));
  const csvEsc = (v) => {
    let s = String(v == null ? '' : v);
    // 防 Excel 公式注入：= + - @ 开头加前导单引号
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const head = ['姓名', '学号', '班级', '完成数', '总数', '完成率', taskWord + '通过数', taskWord + '总数']
    .concat(assessCols.map((c) => taskWord + '-' + c.label))
    .concat([taskWord + '得分合计', taskWord + '满分', '开始时间', '最近更新']);
  const lines = [head.map(csvEsc).join(',')];
  rows.forEach((r) => {
    const pct = r.total ? Math.round(r.doneCount / r.total * 100) + '%' : '0%';
    const byId = {};
    (r.assessItems || []).forEach((i) => { byId[i.id] = i.score == null ? '' : i.score; });
    lines.push([r.name, r.studentId || '', r.className || '', r.doneCount, r.total, pct, r.assessPassed, r.assessTotal]
      .concat(assessCols.map((c) => byId[c.id]))
      .concat([r.assessSum, r.assessMax, r.startedAt || '', r.updatedAt || '']).map(csvEsc).join(','));
  });
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="lab-progress-' + stamp + '.csv"');
  res.send('\ufeff' + lines.join('\r\n'));
});

// ── 期末实操成绩单独导出（只读，仅教师）──
function csvEsc(v) {
  let s = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}
function formatExamTime(ms) {
  const d = new Date(Number(ms));
  if (!Number.isFinite(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function buildExamGroups(ac) {
  const checksById = new Map((ac.checks || []).map((c) => [String(c.id), c]));
  return (ac.taskGroups || []).map((g) => {
    const checks = (g.checks || []).map((id) => checksById.get(String(id))).filter(Boolean);
    return {
      id: g.id,
      label: g.label,
      checks,
      max: checks.reduce((a, c) => a + (Number(c.weight) || 0), 0)
    };
  });
}
function buildExamRecord(r, step, ac, groups) {
  const scores = r.scores && typeof r.scores === 'object' ? r.scores : {};
  const itemsMap = r.assessItems && typeof r.assessItems === 'object' ? r.assessItems : {};
  const rec = itemsMap[step];
  const hasScore = Object.prototype.hasOwnProperty.call(scores, step);
  const hasItems = !!(rec && typeof rec === 'object');
  const submitted = hasScore || hasItems;
  const rawScore = hasScore ? Number(scores[step]) : 0;
  const total = submitted
    ? Math.round(Math.max(0, Math.min(Number(ac.maxScore) || 0, Number.isFinite(rawScore) ? rawScore : 0)))
    : '';
  const itemOk = new Map();
  if (hasItems && Array.isArray(rec.items)) {
    rec.items.forEach((it) => {
      if (it && it.id) itemOk.set(String(it.id), it.ok === true);
    });
  }
  const groupScores = groups.map((g) => {
    if (!hasItems) return '';
    let sum = 0;
    g.checks.forEach((ck) => {
      if (itemOk.get(String(ck.id)) === true) sum += Number(ck.weight) || 0;
    });
    return Math.min(g.max, sum);
  });
  const submitTime = submitted
    ? (hasItems && Number(rec.at) > 0 ? formatExamTime(rec.at) : (r.updatedAt || ''))
    : '';
  const updated = r.updatedAt || '';
  const ms = Number(r.assessMs && r.assessMs[step]);
  const duration = submitted && Number.isFinite(ms) && ms > 0 ? (ms / 60000).toFixed(1) : '';
  return {
    submitted,
    hasItems,
    itemOk,
    total,
    groupScores,
    submitTime,
    updated,
    duration
  };
}
function resolveExamExport(req, res, defaultScope) {
  const rawLab = req.query.lab == null || req.query.lab === '' ? 'all' : String(req.query.lab);
  const lab = normalizeLab(rawLab);
  if (!lab || lab !== 'all') {
    res.status(400).json({ ok: false, error: '仅支持 all 沙盒' });
    return null;
  }
  const cfg = getLabConfig(lab);
  if (!cfg) {
    res.status(400).json({ ok: false, error: '未知的沙盒配置' });
    return null;
  }
  const step = String(req.query.step || '');
  if (!/^[a-z0-9_-]{1,32}$/.test(step)) {
    res.status(400).json({ ok: false, error: '缺少或非法的 step' });
    return null;
  }
  const ac = cfg.assess && cfg.assess.get(step);
  if (!ac) {
    res.status(400).json({ ok: false, error: '未知的考试步骤' });
    return null;
  }
  const hasGroups = Array.isArray(ac.taskGroups) && ac.taskGroups.length > 0;
  if (!(ac.category === 'exam' || hasGroups)) {
    res.status(400).json({ ok: false, error: '该步骤不是考试步骤' });
    return null;
  }
  const scope = req.query.scope == null || req.query.scope === '' ? defaultScope : String(req.query.scope);
  if (scope !== 'all' && scope !== 'submitted') {
    res.status(400).json({ ok: false, error: 'scope 仅支持 all 或 submitted' });
    return null;
  }
  const classFilter = req.query.class != null ? String(req.query.class) : '';
  const targetClass = classFilter === '未分班' ? '' : classFilter;
  let rows = db.listLabProgress('all');
  if (classFilter !== '') rows = rows.filter((r) => String(r.className || '') === targetClass);
  const groups = buildExamGroups(ac);
  const prepared = rows.map((r) => ({ r, rec: buildExamRecord(r, step, ac, groups) }));
  const filtered = scope === 'submitted' ? prepared.filter((x) => x.rec.submitted) : prepared;
  return { step, ac, groups, rows: filtered };
}
function sendExamCsv(res, lines, filename) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
  res.send('\ufeff' + lines.join('\r\n'));
}

router.get('/exam-export.csv', requireAuth, requireTeacher, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ctx = resolveExamExport(req, res, 'all');
  if (!ctx) return;
  const { step, ac, groups, rows } = ctx;
  const head = ['姓名', '学号', '班级', '是否提交', '总分（满分' + ac.maxScore + '）']
    .concat(groups.map((g) => g.label + '得分（' + g.max + '）'))
    .concat(['提交时间', '最近更新', '用时（分钟）']);
  const lines = [head.map(csvEsc).join(',')];
  rows.forEach(({ r, rec }) => {
    const row = [r.name, r.studentId || '', r.className || '', rec.submitted ? '是' : '否', rec.total];
    rec.groupScores.forEach((s) => row.push(s));
    row.push(rec.submitTime, rec.updated, rec.duration);
    lines.push(row.map(csvEsc).join(','));
  });
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  sendExamCsv(res, lines, 'final-exam-' + step + '-' + stamp + '.csv');
});

router.get('/exam-export-checks.csv', requireAuth, requireTeacher, progressLimiter, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ctx = resolveExamExport(req, res, 'submitted');
  if (!ctx) return;
  const { step, ac, groups, rows } = ctx;
  const ordered = [];
  const seen = new Set();
  groups.forEach((g) => {
    g.checks.forEach((ck) => {
      if (seen.has(ck.id)) return;
      seen.add(ck.id);
      ordered.push({ ck, group: g.label });
    });
  });
  (ac.checks || []).forEach((ck) => {
    if (seen.has(ck.id)) return;
    seen.add(ck.id);
    ordered.push({ ck, group: '' });
  });
  const head = ['姓名', '学号', '班级', '任务分组', '评分点ID', '评分点', '分值', '是否达成', '得分', '提交时间', '总分（满分' + ac.maxScore + '）'];
  const lines = [head.map(csvEsc).join(',')];
  rows.forEach(({ r, rec }) => {
    ordered.forEach(({ ck, group }) => {
      let achieved = '';
      let got = '';
      if (rec.submitted && rec.hasItems) {
        const ok = rec.itemOk.get(String(ck.id)) === true;
        achieved = ok ? '是' : '否';
        got = ok ? (Number(ck.weight) || 0) : 0;
      }
      lines.push([
        r.name, r.studentId || '', r.className || '', group,
        ck.id, ck.label || ck.id, Number(ck.weight) || 0,
        achieved, got, rec.submitTime, rec.total
      ].map(csvEsc).join(','));
    });
  });
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  sendExamCsv(res, lines, 'final-exam-' + step + '-checks-' + stamp + '.csv');
});

module.exports = router;