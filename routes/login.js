const express = require('express');
const router = express.Router();
const db = require('../db');

// 学生登录密码开关（可通过环境变量 PASSWORD_ENABLED=false 关闭，默认开启）
const PASSWORD_ENABLED = process.env.PASSWORD_ENABLED !== 'false';

const USER_ROLES = new Set(['user', 'super', 'admin']);
function userRoleOf(student) {
  const r = student && student.user_role ? String(student.user_role) : 'user';
  return USER_ROLES.has(r) ? r : 'user';
}
function userRoleFlags(student) {
  const userRole = userRoleOf(student);
  return { userRole, isSuper: userRole === 'super' || userRole === 'admin', isAdmin: userRole === 'admin' };
}

router.post('/login', async (req, res) => {
  const { name, password } = req.body || {};
  if (!name || !name.trim()) {
    return res.status(400).json({ ok: false, error: '请输入姓名' });
  }

  const trimmed = name.trim();
  const ip = req.ip || req.connection.remoteAddress;
  const userAgent = req.get('User-Agent') || '';

  // 教师登录
  if (trimmed === 'teacher') {
    const teacherPw = await db.getTeacherPassword();
    const ok = await db.verifyPassword(teacherPw, password);
    if (!ok) {
      db.recordLoginAudit('teacher', 'teacher', ip, userAgent, false);
      return res.status(401).json({ ok: false, error: '教师密码错误' });
    }

    // 检查是否必须修改密码
    const mustChange = await db.checkTeacherMustChangePassword();

    db.invalidateStudentSessions('teacher'); // 兼容旧逻辑
    const token = await db.createSession('teacher', 'teacher');
    db.recordLoginAudit('teacher', 'teacher', ip, userAgent, true);

    return res.json({ ok: true, role: 'teacher', name: 'teacher', token, mustChangePassword: mustChange });
  }

  // 学生登录：支持姓名或学号（重名学生用学号区分）
  const looksLikeStudentId = /^\d{6,20}$/.test(trimmed);
  let student = null;
  if (looksLikeStudentId) {
    const byId = db.queryAll('SELECT * FROM students WHERE student_id = ? LIMIT 1', [trimmed]);
    student = byId.length ? byId[0] : null;
  }
  if (!student) student = db.findStudent(trimmed);
  if (!student) {
    db.recordLoginAudit(trimmed, 'student', ip, userAgent, false);
    return res.status(404).json({
      ok: false,
      error: looksLikeStudentId ? '该学号不存在，请联系老师添加' : '该姓名不存在，请联系老师添加'
    });
  }
  const loginName = student.name;

  let passwordOk = true;
  if (PASSWORD_ENABLED) {
    passwordOk = await db.verifyPassword(student.password, password);
    if (!passwordOk) {
      const msg = await db.isDefaultPassword(student.password)
        ? '密码错误，初始密码为 123456'
        : '密码错误';
      db.recordLoginAudit(loginName, 'student', ip, userAgent, false);
      return res.status(401).json({ ok: false, error: msg });
    }
  }

  db.recordLoginAudit(loginName, 'student', ip, userAgent, true);
  db.incrementLoginCount(loginName);
  // 记录登录日期/连续天数，并按连续天数发放登录签到成就（幂等）
  const loginRec = db.recordLogin(loginName);
  if (loginRec && !loginRec.alreadyToday) {
    const achIds = db.loginAchievementIds(loginRec.streak, loginRec.firstTime);
    if (achIds.length) db.awardAchievements(loginName, achIds);
  }
  await db.invalidateStudentSessions(loginName);   // 单点登录：同一账号旧会话作废
  const token = await db.createSession('student', loginName);

  // 检查学生是否必须修改密码
  const mustChange = student.must_change_password === 1;

  const flags = userRoleFlags(student);
  res.json({
    ok: true,
    role: 'student',
    token,
    passwordEnabled: PASSWORD_ENABLED,
    mustChangePassword: mustChange,
    data: {
      name: loginName,
      studentId: student.student_id || '',
      className: student.class_name || '',
      ...flags,
      check: JSON.parse(student.check_data || '{}'),
      stars: JSON.parse(student.stars_data || '{}')
    }
  });
});

// 教师后台登录：teacher 最高权限 / 管理员学生账号（userRole=admin）→ session role='admin'
router.post('/login/admin', async (req, res) => {
  const body = req.body || {};
  const account = typeof body.name === 'string' ? body.name.trim() : '';
  const password = body.password == null ? '' : String(body.password);
  const ip = req.ip || req.connection.remoteAddress;
  const userAgent = req.get('User-Agent') || '';
  if (!account) return res.status(400).json({ ok: false, error: '请输入账号' });

  // 内置 teacher 账号
  if (account === 'teacher') {
    const teacherPw = await db.getTeacherPassword();
    const ok = await db.verifyPassword(teacherPw, password);
    if (!ok) {
      db.recordLoginAudit('teacher', 'teacher', ip, userAgent, false);
      return res.status(401).json({ ok: false, error: '教师密码错误' });
    }
    const mustChange = await db.checkTeacherMustChangePassword();
    db.invalidateStudentSessions('teacher');
    const token = await db.createSession('teacher', 'teacher');
    db.recordLoginAudit('teacher', 'teacher', ip, userAgent, true);
    return res.json({ ok: true, role: 'teacher', name: 'teacher', token, mustChangePassword: mustChange });
  }

  // 管理员学生账号：按学号或姓名查找
  const looksLikeStudentId = /^\d{6,20}$/.test(account);
  let student = looksLikeStudentId ? db.findStudentByStudentId(account) : null;
  if (!student) student = db.findStudent(account);
  if (!student) {
    db.recordLoginAudit(account, 'admin', ip, userAgent, false);
    return res.status(401).json({ ok: false, error: '账号或密码错误' });
  }
  const passwordOk = await db.verifyPassword(student.password, password);
  if (!passwordOk) {
    const msg = await db.isDefaultPassword(student.password)
      ? '密码错误，初始密码为 123456'
      : '密码错误';
    db.recordLoginAudit(student.name, 'admin', ip, userAgent, false);
    return res.status(401).json({ ok: false, error: msg });
  }
  const flags = userRoleFlags(student);
  if (!flags.isAdmin) {
    db.recordLoginAudit(student.name, 'admin', ip, userAgent, false);
    return res.status(403).json({ ok: false, error: '该账号不是管理员' });
  }
  await db.invalidateStudentSessions(student.name);
  const token = await db.createSession('admin', student.name);
  db.recordLoginAudit(student.name, 'admin', ip, userAgent, true);
  res.json({
    ok: true,
    role: 'admin',
    name: student.name,
    token,
    mustChangePassword: false,
    data: {
      name: student.name,
      studentId: student.student_id || '',
      className: student.class_name || '',
      userRole: 'admin',
      isSuper: true,
      isAdmin: true
    }
  });
});

// 获取当前用户信息（用于前端验证 token 有效性）
router.get('/me', async (req, res) => {
  const auth = req.headers.authorization || '';
  const token = auth.replace('Bearer ', '');
  if (!token) return res.status(401).json({ ok: false, error: '未登录' });

  const session = db.validateSession(token);
  if (!session) return res.status(401).json({ ok: false, error: '会话已过期，请重新登录' });

  // 更新最后活动时间
  db.updateSessionActivity(token);

  if (session.role === 'teacher') {
    const mustChange = await db.checkTeacherMustChangePassword();
    return res.json({ ok: true, role: 'teacher', name: 'teacher', passwordEnabled: PASSWORD_ENABLED, mustChangePassword: mustChange });
  }

  const student = db.findStudent(session.name);
  if (!student) return res.status(404).json({ ok: false, error: '账号不存在' });

  const flags = userRoleFlags(student);
  if (session.role === 'admin') {
    return res.json({
      ok: true,
      role: 'admin',
      name: session.name,
      passwordEnabled: PASSWORD_ENABLED,
      mustChangePassword: false,
      data: {
        name: session.name,
        studentId: student.student_id || '',
        className: student.class_name || '',
        ...flags,
        check: JSON.parse(student.check_data || '{}'),
        stars: JSON.parse(student.stars_data || '{}')
      }
    });
  }

  const mustChange = student.must_change_password === 1;
  res.json({
    ok: true,
    role: 'student',
    name: session.name,
    passwordEnabled: PASSWORD_ENABLED,
    mustChangePassword: mustChange,
    data: {
      name: session.name,
      studentId: student.student_id || '',
      className: student.class_name || '',
      ...flags,
      check: JSON.parse(student.check_data || '{}'),
      stars: JSON.parse(student.stars_data || '{}')
    }
  });
});

// 修改密码（学生/教师通用）
router.put('/password', async (req, res) => {
  const auth = req.headers.authorization || '';
  const token = auth.replace('Bearer ', '');
  if (!token) return res.status(401).json({ ok: false, error: '未登录' });

  const session = db.validateSession(token);
  if (!session) return res.status(401).json({ ok: false, error: '会话已过期，请重新登录' });

  const { oldPassword, newPassword } = req.body || {};
  if (!newPassword || typeof newPassword !== 'string' || newPassword.trim().length < 8) {
    return res.status(400).json({ ok: false, error: '新密码至少 8 位' });
  }

  if (session.role === 'teacher') {
    // 教师修改密码（需验证旧密码，除非是首次强制修改）
    const teacherPw = await db.getTeacherPassword();
    const mustChange = await db.checkTeacherMustChangePassword();

    if (!mustChange) {
      if (!oldPassword || !(await db.verifyPassword(teacherPw, oldPassword))) {
        return res.status(400).json({ ok: false, error: '原密码错误' });
      }
    }

    try {
      await db.setTeacherPassword(newPassword.trim());
    } catch (e) {
      return res.status(400).json({ ok: false, error: e.message });
    }
    return res.json({ ok: true, message: '教师密码已修改' });
  }

  // 学生修改密码
  const student = db.findStudent(session.name);
  if (!student) return res.status(404).json({ ok: false, error: '账号不存在' });

  const mustChange = student.must_change_password === 1;

  if (!mustChange) {
    if (!oldPassword || !(await db.verifyPassword(student.password, oldPassword))) {
      return res.status(400).json({ ok: false, error: '原密码错误' });
    }
  }

  try {
    await db.updateStudentPassword(session.name, newPassword.trim());
  } catch (e) {
    return res.status(400).json({ ok: false, error: e.message });
  }

  res.json({ ok: true, message: '密码已修改' });
});

module.exports = router;
module.exports.PASSWORD_ENABLED = PASSWORD_ENABLED;
