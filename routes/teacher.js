const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAuth, requireTeacher } = require('../auth');

router.use(requireAuth, requireTeacher);

const MAX_BATCH = 200;
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

// RFC4180 风格 CSV：支持引号包裹的逗号、换行、双引号转义
function parseCsvRows(text) {
  const s = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      if (field.length === 0) inQuotes = true;
      else field += ch;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
    } else if (ch === '\r') {
      // CRLF：忽略 \r，由 \n 收行
    } else {
      field += ch;
    }
  }
  if (inQuotes) return { error: 'CSV 引号未闭合' };
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return { rows };
}

// CSV/Excel 公式注入中和：危险前缀加单引号
function csvCell(v) {
  let s = String(v == null ? '' : v);
  if (FORMULA_PREFIX_RE.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

// ===== 学生管理 =====
router.get('/students', async (req, res) => {
  const { getContent } = require('./game');
  const contentRes = getContent();
  const content = contentRes.ok ? contentRes.data : null;
  function taskXP(t){ if(t.hidden) return 300; if(t.type==='quiz'&&t.xp<=50) return 50; if(t.xp===0) return 0; return t.xp||100; }
  const students = [];
  for (const s of db.listStudents()) {
    const w = db.getWallet(s.name);
    const check = JSON.parse(s.check_data || '{}');
    let xp = 0, done = 0, total = 0;
    if (content) {
      content.levels.forEach(lv => {
        (lv.tasks || []).forEach(t => {
          if (t.auto) return;
          total++;
          const c = check['' + t.id];
          if (c) { done++; xp += (c && c.half) ? Math.floor(taskXP(t) / 2) : taskXP(t); }
        });
      });
    }
    const completion = total ? Math.round(done / total * 100) : 0;
    const rawPw = String(s.password || '');
    // 快判：默认明文/空密码、从未改过密码（password_changed_at 为空）均视为初始密码；
    // 设置自定义密码时 updateStudentPassword 会写入 password_changed_at，重置默认时清空。
    // 避免学生列表逐个 bcrypt 比对导致首屏慢。
    const hasPassword = !!rawPw && rawPw !== db.DEFAULT_PASSWORD && !!s.password_changed_at;
    students.push({
      name: s.name, studentId: s.student_id || '', className: s.class_name || '',
      userRole: ['user', 'super', 'admin'].includes(String(s.user_role || '')) ? s.user_role : 'user',
      xp, completion, check, stars: JSON.parse(s.stars_data || '{}'),
      hasPassword,
      created_at: s.created_at,
      loginCount: s.login_count || 0,
      lastLoginDate: s.last_login_date || '',
      loginStreak: s.login_streak || 0,
      coins: w ? w.coins : 0,
      inventory: w ? w.inventory : {},
      monthSalaryTotal: w ? w.monthSalaryTotal : 0,
      passwordChangedAt: s.password_changed_at,
      mustChangePassword: s.must_change_password === 1
    });
  }
  res.json({ ok: true, data: students });
});

// ===== 学生批量新增/导入（统一走这里） =====
const STUDENT_ID_RE = /^\d{6,20}$/;
function emptyStudentResults() {
  return { added: [], updated: [], exists: [], errors: [] };
}
function validateStudentItem(raw) {
  const name = String((raw && raw.name) || '').trim();
  const studentId = raw && raw.studentId != null ? String(raw.studentId).trim() : '';
  const className = raw && raw.className != null ? String(raw.className).trim() : '';
  const rowLabel = raw && raw._row ? `第 ${raw._row} 行` : (name || '未知');
  if (!name) return { error: `${rowLabel}：姓名为空` };
  if (name.length > 20) return { error: `${rowLabel}：${name} 姓名过长（最多 20 字）` };
  if (FORMULA_PREFIX_RE.test(name)) return { error: `${rowLabel}：${name} 姓名不能以 = + - @ 等公式字符开头` };
  if (studentId && !STUDENT_ID_RE.test(studentId)) return { error: `${rowLabel}：${name} 学号需为 6–20 位数字` };
  if (className.length > 32) return { error: `${rowLabel}：${name} 班级过长（最多 32 字）` };
  if (FORMULA_PREFIX_RE.test(className)) return { error: `${rowLabel}：${name} 班级不能以 = + - @ 等公式字符开头` };
  return { name, studentId, className, rowLabel };
}
async function upsertStudentItems(items, results) {
  const seenIds = new Set();
  for (const raw of items) {
    const v = validateStudentItem(raw);
    if (v.error) { results.errors.push(v.error); continue; }
    if (v.studentId) {
      if (seenIds.has(v.studentId)) {
        results.errors.push(`${v.rowLabel}：${v.name} 学号在本次请求中重复`);
        continue;
      }
      seenIds.add(v.studentId);
    }
    try {
      const existing = db.findStudent(v.name);
      if (existing) {
        if (!v.studentId && !v.className) { results.exists.push(v.name); continue; }
        const patch = {};
        if (v.studentId) patch.studentId = v.studentId;
        if (v.className) patch.className = v.className;
        const r = db.updateStudentRoster(v.name, patch);
        if (!r.ok) {
          const reasons = r.conflicts && r.conflicts.length ? r.conflicts : [r.error || '更新失败'];
          results.errors.push(`${v.rowLabel}：${v.name} ${reasons.join('；')}`);
          continue;
        }
        if (r.changed) results.updated.push(v.name);
        else results.exists.push(v.name);
        continue;
      }
      if (v.studentId) {
        const owner = db.findStudentByStudentId(v.studentId);
        if (owner && owner.name !== v.name) {
          results.errors.push(`${v.rowLabel}：${v.name} 学号已被 ${owner.name} 占用`);
          continue;
        }
      }
      const created = await db.createStudent(v.name, {
        studentId: v.studentId || null,
        className: v.className || null,
        mustChangePassword: false
      });
      if (created) results.added.push(v.name);
      else results.exists.push(v.name);
    } catch (e) {
      results.errors.push(`${v.rowLabel}：${v.name} ${e.message}`);
    }
  }
}

// 批量添加：兼容旧 names、students:[{name,studentId,className}] 及单条顶层 {name,studentId,className}
router.post('/students', async (req, res) => {
  const body = req.body || {};
  let items = null;
  if (Array.isArray(body.students)) items = body.students;
  else if (Array.isArray(body.names)) items = body.names.map((name) => ({ name }));
  else if (typeof body.name === 'string' && body.name.trim()) {
    items = [{ name: body.name, studentId: body.studentId, className: body.className }];
  }
  if (!items || !items.length) {
    return res.status(400).json({ ok: false, error: '请提供学生姓名列表' });
  }
  if (items.length > MAX_BATCH) {
    return res.status(400).json({ ok: false, error: `单次最多 ${MAX_BATCH} 条` });
  }
  const results = emptyStudentResults();
  await upsertStudentItems(items, results);
  res.json({ ok: true, ...results });
});

// CSV 批量导入：支持 姓名/学号/班级 三列；旧的两列仍可用
router.post('/students/import', async (req, res) => {
  const { csv } = req.body || {};
  if (!csv || typeof csv !== 'string') {
    return res.status(400).json({ ok: false, error: '请提供 CSV 内容' });
  }

  const parsed = parseCsvRows(csv);
  if (parsed.error) {
    return res.status(400).json({ ok: false, error: parsed.error });
  }
  const rows = parsed.rows || [];
  if (rows.length < 2) {
    return res.status(400).json({ ok: false, error: 'CSV 至少需要表头 + 1 行数据' });
  }

  const headers = rows[0].map(h => String(h || '').trim().toLowerCase());
  const findIdx = (...keys) => headers.findIndex(h => keys.includes(h));
  const nameIdx = findIdx('姓名', 'name');
  const studentIdIdx = findIdx('学号', 'student_id', 'studentid');
  const classNameIdx = findIdx('班级', 'class_name', 'classname');
  if (nameIdx < 0) {
    return res.status(400).json({ ok: false, error: 'CSV 表头需要“姓名”或“name”列' });
  }

  const dataRows = rows.slice(1)
    .map((cols, i) => ({ cols, line: i + 2 }))
    .filter(({ cols }) => cols.some(c => String(c || '').trim() !== ''));
  if (!dataRows.length) {
    return res.status(400).json({ ok: false, error: 'CSV 至少需要表头 + 1 行数据' });
  }
  if (dataRows.length > MAX_BATCH) {
    return res.status(400).json({ ok: false, error: `单次最多 ${MAX_BATCH} 条` });
  }
  const items = dataRows.map(({ cols, line }) => ({
    _row: line,
    name: cols[nameIdx] || '',
    studentId: studentIdIdx >= 0 ? (cols[studentIdIdx] || '') : '',
    className: classNameIdx >= 0 ? (cols[classNameIdx] || '') : ''
  }));
  const results = emptyStudentResults();
  await upsertStudentItems(items, results);
  res.json({ ok: true, ...results });
});

// 获取单个学生详情
router.get('/student/:name', async (req, res) => {
  const s = db.findStudent(req.params.name);
  if (!s) return res.status(404).json({ ok: false, error: '学生不存在' });

  const [contentRes, w] = await Promise.all([
    (async () => { const { getContent } = require('./game'); return getContent(); })(),
    db.getWallet(s.name)
  ]);

  const userRole = ['user', 'super', 'admin'].includes(String(s.user_role || '')) ? s.user_role : 'user';
  res.json({ ok: true, data: {
    name: s.name,
    studentId: s.student_id || '',
    className: s.class_name || '',
    userRole,
    isSuper: userRole === 'super' || userRole === 'admin',
    isAdmin: userRole === 'admin',
    hasPassword: !(await db.isDefaultPassword(s.password)),
    isDefaultPassword: await db.isDefaultPassword(s.password),
    check: JSON.parse(s.check_data || '{}'),
    stars: JSON.parse(s.stars_data || '{}'),
    achievements: JSON.parse(s.achievements || '{}'),
    teacherAwards: JSON.parse(s.teacher_awards || '{}'),
    levelFinishTimes: JSON.parse(s.level_finish_times || '{}'),
    created_at: s.created_at,
    loginCount: s.login_count || 0,
    lastLoginDate: s.last_login_date || '',
    loginStreak: s.login_streak || 0,
    coins: w ? w.coins : 0,
    inventory: w ? w.inventory : {},
    monthSalaryTotal: w ? w.monthSalaryTotal : 0,
    passwordChangedAt: s.password_changed_at,
    mustChangePassword: s.must_change_password === 1,
    content: contentRes.ok ? contentRes.data : null
  }});
});

// 后台编辑学生资料：学号/班级/身份可改，姓名不可改
router.put('/student/:name/profile', (req, res) => {
  const name = req.params.name;
  const s = db.findStudent(name);
  if (!s) return res.status(404).json({ ok: false, error: '学生不存在' });
  const body = req.body || {};
  if (body.name !== undefined && String(body.name).trim() !== name) {
    return res.status(400).json({ ok: false, error: '姓名不可修改' });
  }
  const patch = {};
  ['studentId', 'className', 'userRole'].forEach((k) => {
    if (Object.prototype.hasOwnProperty.call(body, k)) patch[k] = body[k];
  });
  if (!Object.keys(patch).length) {
    return res.status(400).json({ ok: false, error: '请提供 studentId、className 或 userRole' });
  }
  const r = db.updateStudentProfile(name, patch);
  if (!r.ok) {
    const status = r.conflicts && r.conflicts.length ? 409 : 400;
    return res.status(status).json({ ok: false, error: r.error || (r.conflicts || []).join('；') || '保存失败' });
  }
  const updated = r.student || db.findStudent(name);
  const userRole = ['user', 'super', 'admin'].includes(String(updated.user_role || '')) ? updated.user_role : 'user';
  res.json({
    ok: true,
    data: {
      name: updated.name,
      studentId: updated.student_id || '',
      className: updated.class_name || '',
      userRole,
      isSuper: userRole === 'super' || userRole === 'admin',
      isAdmin: userRole === 'admin'
    }
  });
});

router.delete('/student/:name', (req, res) => {
  const ok = db.deleteStudent(req.params.name);
  if (!ok) return res.status(404).json({ ok: false, error: '学生不存在' });
  res.json({ ok: true });
});

// 师评打分
router.put('/student/:name/grade', (req, res) => {
  const { levelId, teacherStars } = req.body || {};
  if (levelId == null || teacherStars == null) {
    return res.status(400).json({ ok: false, error: '缺少 levelId 或 teacherStars' });
  }
  if (teacherStars < 0 || teacherStars > 5) {
    return res.status(400).json({ ok: false, error: '师评分数需在 0-5 之间' });
  }
  const result = db.updateStudentStars(req.params.name, String(levelId), teacherStars);
  if (!result) return res.status(404).json({ ok: false, error: '学生不存在' });
  res.json({ ok: true, data: { stars: result } });
});

// 设置/重置学生密码：空串/缺省/'123456' = 重置为初始密码；其它走自定义密码强度校验
router.put('/student/:name/password', async (req, res) => {
  const body = req.body || {};
  const pw = body.password == null ? '' : String(body.password).trim();
  if (pw === '' || pw === db.DEFAULT_PASSWORD) {
    try {
      const ok = await db.resetStudentPassword(req.params.name);
      if (!ok) return res.status(404).json({ ok: false, error: '学生不存在' });
    } catch (e) {
      return res.status(400).json({ ok: false, error: e.message });
    }
    return res.json({ ok: true, data: { password: '', hasPassword: false } });
  }
  if (pw.length < 8) {
    return res.status(400).json({ ok: false, error: '密码至少 8 位，且需包含大写字母、小写字母和数字' });
  }
  try {
    const ok = await db.updateStudentPassword(req.params.name, pw);
    if (!ok) return res.status(404).json({ ok: false, error: '学生不存在' });
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }
  res.json({ ok: true, data: { password: pw, hasPassword: true } });
});

// 发放成就
router.post('/student/:name/achievements', (req, res) => {
  const { achievementIds } = req.body || {};
  if (!Array.isArray(achievementIds) || achievementIds.length === 0) {
    return res.status(400).json({ ok: false, error: '请选择要发放的成就' });
  }
  const ids = achievementIds.map(String).filter(Boolean);
  const result = db.awardTeacherAchievements(req.params.name, ids);
  if (!result) return res.status(404).json({ ok: false, error: '学生不存在' });
  res.json({ ok: true, data: result });
});

// 发放金币
router.post('/student/:name/coins', (req, res) => {
  const { amount } = req.body || {};
  const n = parseInt(amount, 10);
  if (!n || isNaN(n)) return res.status(400).json({ ok: false, error: '请输入金币数量' });
  const s = db.findStudent(req.params.name);
  if (!s) return res.status(404).json({ ok: false, error: '学生不存在' });
  const cur = db.getWallet(req.params.name);
  db.setCoins(req.params.name, (cur ? cur.coins : 0) + n);
  res.json({ ok: true, data: { coins: db.getWallet(req.params.name).coins } });
});

// 重置学生进度
router.post('/student/:name/reset', (req, res) => {
  const ok = db.resetStudent(req.params.name);
  if (!ok) return res.status(404).json({ ok: false, error: '学生不存在' });
  res.json({ ok: true });
});

// ===== Bug 反馈 =====
router.get('/bug-reports', (req, res) => {
  res.json({ ok: true, data: db.listBugReports() });
});
router.delete('/bug-reports/:id', (req, res) => {
  db.deleteBugReport(Number(req.params.id));
  res.json({ ok: true });
});

// ===== 班级仪表盘 =====
router.get('/dashboard', async (req, res) => {
  const { getContent } = require('./game');
  const contentRes = getContent();
  if (!contentRes.ok) return res.status(500).json(contentRes);
  const content = contentRes.data;

  const students = db.listStudents();

  // 基础统计
  const totalStudents = students.length;
  const activeToday = students.filter(s => s.last_login_date === db.localDateString()).length;
  const activeThisWeek = students.filter(s => {
    const last = s.last_login_date;
    if (!last) return false;
    const diff = (new Date(db.localDateString()) - new Date(last)) / (1000 * 60 * 60 * 24);
    return diff <= 7;
  }).length;

  // XP/完成度统计
  function taskXP(t) {
    if (t.hidden) return 300;
    if (t.type === 'quiz' && t.xp <= 50) return 50;
    if (t.xp === 0) return 0;
    return t.xp || 100;
  }

  function levelCompleted(check, level) {
    let done = 0, total = 0;
    (level.tasks || []).forEach(t => {
      if (t.auto) return;
      total++;
      if (check['' + t.id]) done++;
    });
    return total > 0 && done >= total;
  }

  let totalXP = 0, totalTasks = 0, totalDone = 0;
  const levelStats = {};
  const xpDistribution = { '0-100': 0, '101-500': 0, '501-1000': 0, '1001-2000': 0, '2000+': 0 };

  students.forEach(s => {
    const check = JSON.parse(s.check_data || '{}');
    let xp = 0, done = 0, total = 0;
    content.levels.forEach(lv => {
      (lv.tasks || []).forEach(t => {
        if (t.auto) return;
        total++; totalTasks++;
        const c = check['' + t.id];
        if (c) { done++; totalDone++; xp += (c && c.half) ? Math.floor(taskXP(t) / 2) : taskXP(t); }
      });
    });
    totalXP += xp;

    if (xp <= 100) xpDistribution['0-100']++;
    else if (xp <= 500) xpDistribution['101-500']++;
    else if (xp <= 1000) xpDistribution['501-1000']++;
    else if (xp <= 2000) xpDistribution['1001-2000']++;
    else xpDistribution['2000+']++;

    // 关卡完成情况
    content.levels.forEach(lv => {
      if (!levelStats[lv.id]) levelStats[lv.id] = { name: lv.name, completed: 0, total: 0 };
      levelStats[lv.id].total++;
      if (levelCompleted(check, lv)) levelStats[lv.id].completed++;
    });
  });

  // 登录审计统计（最近 7 天）
  const audit = db.queryAll(
    "SELECT date(created_at) as day, role, success, count(*) as cnt FROM login_audit WHERE created_at >= date('now', '-7 days') GROUP BY day, role, success ORDER BY day DESC"
  );
  const loginStats = {};
  audit.forEach(r => {
    if (!loginStats[r.day]) loginStats[r.day] = { student: { success: 0, fail: 0 }, teacher: { success: 0, fail: 0 } };
    loginStats[r.day][r.role][r.success ? 'success' : 'fail'] = r.cnt;
  });

  res.json({ ok: true, data: {
    summary: {
      totalStudents,
      activeToday,
      activeThisWeek,
      avgXP: totalStudents ? Math.round(totalXP / totalStudents) : 0,
      avgCompletion: totalTasks ? Math.round(totalDone / totalTasks * 100) : 0
    },
    xpDistribution,
    levelStats: Object.entries(levelStats).map(([id, v]) => ({ id: Number(id), ...v, rate: v.total ? Math.round(v.completed / v.total * 100) : 0 })),
    loginStats,
    students: students.map(s => {
      const check = JSON.parse(s.check_data || '{}');
      let xp = 0, done = 0, total = 0;
      content.levels.forEach(lv => {
        (lv.tasks || []).forEach(t => {
          if (t.auto) return;
          total++;
          if (check['' + t.id]) { done++; xp += taskXP(t); }
        });
      });
      return {
        name: s.name,
        xp,
        completion: total ? Math.round(done / total * 100) : 0,
        lastLogin: s.last_login_date,
        loginStreak: s.login_streak || 0,
        loginCount: s.login_count || 0
      };
    })
  }});
});

// ===== 进度导出（CSV） =====
router.get('/export/progress', async (req, res) => {
  const { getContent } = require('./game');
  const contentRes = getContent();
  if (!contentRes.ok) return res.status(500).json(contentRes);
  const content = contentRes.data;

  const students = db.listStudents();

  function taskXP(t) {
    if (t.hidden) return 300;
    if (t.type === 'quiz' && t.xp <= 50) return 50;
    if (t.xp === 0) return 0;
    return t.xp || 100;
  }

  // 表头
  const headers = ['姓名', 'XP', '总完成度%', '创建时间', '最后登录', '连续登录天数', '登录次数'];
  content.levels.forEach(lv => {
    headers.push(`${lv.name}_完成度%`);
    headers.push(`${lv.name}_完成时间`);
  });

  const rows = [headers.join(',')];

  students.forEach(s => {
    const check = JSON.parse(s.check_data || '{}');
    const stars = JSON.parse(s.stars_data || '{}');
    const finishTimes = JSON.parse(s.level_finish_times || '{}');
    let xp = 0, done = 0, total = 0;
    const levelData = [];

    content.levels.forEach(lv => {
      let ld = 0, lt = 0;
      (lv.tasks || []).forEach(t => {
        if (t.auto) return;
        lt++; total++;
        const c = check['' + t.id];
        if (c) { ld++; done++; xp += (c && c.half) ? Math.floor(taskXP(t) / 2) : taskXP(t); }
      });
      const pct = lt ? Math.round(ld / lt * 100) : 0;
      levelData.push(pct, finishTimes[lv.id] || '');
    });

    const row = [
      s.name,
      xp,
      total ? Math.round(done / total * 100) : 0,
      s.created_at || '',
      s.last_login_date || '',
      s.login_streak || 0,
      s.login_count || 0,
      ...levelData
    ];
    rows.push(row.map(csvCell).join(','));
  });

  const csv = rows.join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="progress_export_${db.localDateString()}.csv"`);
  res.send('\uFEFF' + csv); // BOM for Excel
});

// ===== 登录审计导出 =====
router.get('/export/audit', (req, res) => {
  const { days = 30 } = req.query;
  const audit = db.queryAll(
    `SELECT id, name, role, ip, user_agent, success, created_at FROM login_audit WHERE created_at >= date('now', '-${parseInt(days)} days') ORDER BY id DESC`
  );

  const headers = ['ID', '姓名', '角色', 'IP', 'User-Agent', '成功', '时间'];
  const rows = [headers.join(',')];
  audit.forEach(r => {
    rows.push([r.id, r.name, r.role, r.ip || '', r.user_agent || '', r.success ? '是' : '否', r.created_at].map(csvCell).join(','));
  });

  const csv = rows.join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="login_audit_${db.localDateString()}.csv"`);
  res.send('\uFEFF' + csv);
});

module.exports = router;
