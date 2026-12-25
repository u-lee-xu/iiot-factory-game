const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const DATA_DIR = path.join(__dirname, 'data');
const DB_PATH = path.join(DATA_DIR, 'game.db');
const EXAM_DB_PATH = path.join(DATA_DIR, 'exam.db');
const DEFAULT_PASSWORD = '123456';
const TEACHER_DEFAULT_PASSWORD = 'admin123';
const BCRYPT_ROUNDS = 12;

// 密码策略常量
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_REQUIRE_UPPER = true;
const PASSWORD_REQUIRE_LOWER = true;
const PASSWORD_REQUIRE_NUMBER = true;
const PASSWORD_REQUIRE_SPECIAL = false;

// 密码哈希（bcrypt）
async function hashPassword(pw) {
  return await bcrypt.hash(String(pw), BCRYPT_ROUNDS);
}

// 验证密码（bcrypt 优先，兼容旧 SHA256 与明文）
async function verifyPassword(stored, input) {
  if (!stored) return input === DEFAULT_PASSWORD;
  // 是 bcrypt 哈希（$2a/$2b/$2y$ 开头）才用 bcrypt 验证
  if (/^\$2[aby]\$/.test(String(stored))) {
    try { return await bcrypt.compare(String(input), stored); } catch (e) { return false; }
  }
  // 旧 SHA256 哈希
  if (isHashed(stored)) return crypto.createHash('sha256').update(String(input)).digest('hex') === stored;
  // 明文（旧库 / teacher 默认密码 admin123）
  return stored === input;
}

// 判断是否为旧版 SHA256 哈希
function isHashed(pw) {
  return typeof pw === 'string' && pw.length === 64 && /^[0-9a-f]{64}$/.test(pw);
}

// 判断是否为默认密码
const _defaultPwCache = new Map();
async function isDefaultPassword(pw) {
  if (!pw) return true;
  if (String(pw) === DEFAULT_PASSWORD) return true;
  if (_defaultPwCache.has(pw)) return _defaultPwCache.get(pw);
  const _res = await _isDefaultPasswordUncached(pw);
  if (_defaultPwCache.size > 500) _defaultPwCache.clear();
  _defaultPwCache.set(pw, _res);
  return _res;
}
async function _isDefaultPasswordUncached(pw) {
  if (!pw) return true;
  try {
    return await bcrypt.compare(DEFAULT_PASSWORD, pw);
  } catch {
    return isHashed(pw) && crypto.createHash('sha256').update(DEFAULT_PASSWORD).digest('hex') === pw;
  }
}

// 密码强度校验
function validatePasswordStrength(pw) {
  const errors = [];
  if (!pw || pw.length < PASSWORD_MIN_LENGTH) {
    errors.push(`密码长度至少 ${PASSWORD_MIN_LENGTH} 位`);
  }
  if (PASSWORD_REQUIRE_UPPER && !/[A-Z]/.test(pw)) {
    errors.push('必须包含大写字母');
  }
  if (PASSWORD_REQUIRE_LOWER && !/[a-z]/.test(pw)) {
    errors.push('必须包含小写字母');
  }
  if (PASSWORD_REQUIRE_NUMBER && !/[0-9]/.test(pw)) {
    errors.push('必须包含数字');
  }
  if (PASSWORD_REQUIRE_SPECIAL && !/[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/.test(pw)) {
    errors.push('必须包含特殊字符');
  }
  return { valid: errors.length === 0, errors };
}

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

let db;
let examDb;

// 高频写入合并：页面浏览 5s、沙盒进度/工程 500ms；低频率关键写入仍立即落盘
const SAVE_DEBOUNCE_MS = { labProgress: 500, labProject: 500, pageView: 5000 };
let saveTimer = null;
let saveDueAt = 0;
let gameDbDirty = false;

function clearSaveTimer() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  saveDueAt = 0;
}
function writeGameDbNow() {
  if (!db) return;
  const tmp = DB_PATH + '.tmp';
  fs.writeFileSync(tmp, Buffer.from(db.export()));
  fs.renameSync(tmp, DB_PATH);   // 原子替换，避免中途被杀损坏库
  try { fs.chmodSync(DB_PATH, 0o600); } catch (e) {}
}
// 立即落盘（账号/密码/权限/考试等关键写入，并顺带 flush 已 dirty 的高频写入）
function save() {
  if (!db) return;
  clearSaveTimer();
  writeGameDbNow();
  gameDbDirty = false;
}
// 合并落盘：dirty 标记内存已变更，按最早到期时间安排一次全量写盘
function scheduleSave(delayMs) {
  if (!db) return;
  const delay = Math.max(0, Number(delayMs) || 0);
  if (delay === 0) { save(); return; }
  gameDbDirty = true;
  const due = Date.now() + delay;
  if (saveTimer && saveDueAt <= due) return; // 已有更早的 flush 安排
  if (saveTimer) clearTimeout(saveTimer);
  saveDueAt = due;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveDueAt = 0;
    if (!db || !gameDbDirty) return;
    try { writeGameDbNow(); gameDbDirty = false; }
    catch (e) { console.error('[db] 延迟落盘失败:', e.message); }
  }, delay);
  if (saveTimer.unref) saveTimer.unref(); // 不阻塞测试/短生命周期进程自然退出
}
// 同步 flush 所有 dirty 数据（测试/退出时调用）
function flush() {
  clearSaveTimer();
  if (!db || !gameDbDirty) return false;
  writeGameDbNow();
  gameDbDirty = false;
  return true;
}
let exitHooksInstalled = false;
function installExitHooks() {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  process.on('exit', () => { try { flush(); } catch (e) {} });
  process.on('SIGINT', () => { try { flush(); } catch (e) {} process.exit(130); });
  process.on('SIGTERM', () => { try { flush(); } catch (e) {} process.exit(143); });
}
installExitHooks();

function saveExam() {
  if (!examDb) return;
  const tmp = EXAM_DB_PATH + '.tmp';
  fs.writeFileSync(tmp, Buffer.from(examDb.export()));
  fs.renameSync(tmp, EXAM_DB_PATH);
  try { fs.chmodSync(EXAM_DB_PATH, 0o600); } catch (e) {}
}

function exec(sql, params) {
  const stmt = db.prepare(sql);
  if (params) stmt.bind(params);
  try { stmt.step(); } finally { stmt.free(); }
}

function examExec(sql, params) {
  const stmt = examDb.prepare(sql);
  if (params) stmt.bind(params);
  try { stmt.step(); } finally { stmt.free(); }
}

function examQueryAll(sql, params) {
  const stmt = examDb.prepare(sql);
  if (params) stmt.bind(params);
  const rows = [];
  try { while (stmt.step()) rows.push(stmt.getAsObject()); } finally { stmt.free(); }
  return rows;
}

function queryOne(sql, params) {
  const stmt = db.prepare(sql);
  if (params) stmt.bind(params);
  try {
    if (stmt.step()) return stmt.getAsObject();
    return null;
  } finally { stmt.free(); }
}

function queryAll(sql, params) {
  const stmt = db.prepare(sql);
  if (params) stmt.bind(params);
  const rows = [];
  try { while (stmt.step()) rows.push(stmt.getAsObject()); } finally { stmt.free(); }
  return rows;
}

async function init() {
  clearSaveTimer();
  gameDbDirty = false;
  const initSqlJs = require('sql.js');
  const SQL = await initSqlJs();

  if (fs.existsSync(DB_PATH)) {
    db = new SQL.Database(fs.readFileSync(DB_PATH));
  } else {
    db = new SQL.Database();
  }

  // 星宇培训考核独立库（与闯关游戏 game.db 完全隔离）
  if (fs.existsSync(EXAM_DB_PATH)) {
    examDb = new SQL.Database(fs.readFileSync(EXAM_DB_PATH));
  } else {
    examDb = new SQL.Database();
  }
  examDb.exec(`CREATE TABLE IF NOT EXISTS exam_results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    score REAL NOT NULL,
    pass INTEGER NOT NULL,
    module_scores TEXT DEFAULT '{}',
    question_scores TEXT DEFAULT '{}',
    wrong_ids TEXT DEFAULT '[]',
    answers TEXT DEFAULT '{}',
    duration_sec INTEGER DEFAULT 0,
    exam_time TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now', 'localtime'))
  )`);
  examDb.exec(`CREATE TABLE IF NOT EXISTS exam_admin (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password TEXT NOT NULL DEFAULT '',
    password_changed_at TEXT,
    exam_open INTEGER NOT NULL DEFAULT 0,
    roster_enabled INTEGER NOT NULL DEFAULT 0,
    practice_open INTEGER NOT NULL DEFAULT 1,
    created_at TEXT DEFAULT (datetime('now', 'localtime'))
  )`);
  examDb.exec(`CREATE TABLE IF NOT EXISTS exam_students (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    created_at TEXT DEFAULT (datetime('now', 'localtime'))
  )`);
  const examAdminRow = examDb.exec("SELECT * FROM exam_admin WHERE id = 1");
  if (!examAdminRow.length || !examAdminRow[0].values.length) {
    const hashed = await hashPassword('admin123');
    examDb.exec(`INSERT INTO exam_admin (id, password) VALUES (1, ?)`, [hashed]);
  }
  const hasQuestionScoresCol = examQueryAll('PRAGMA table_info(exam_results)').some(c => c.name === 'question_scores');
  if (!hasQuestionScoresCol) examDb.exec("ALTER TABLE exam_results ADD COLUMN question_scores TEXT DEFAULT '{}'");
  const hasAnswersCol = examQueryAll('PRAGMA table_info(exam_results)').some(c => c.name === 'answers');
  if (!hasAnswersCol) examDb.exec("ALTER TABLE exam_results ADD COLUMN answers TEXT DEFAULT '{}'");
  const hasPracticeOpenCol = examQueryAll('PRAGMA table_info(exam_admin)').some(c => c.name === 'practice_open');
  if (!hasPracticeOpenCol) examDb.exec('ALTER TABLE exam_admin ADD COLUMN practice_open INTEGER NOT NULL DEFAULT 1');
  saveExam();
  const examAdminCols = examDb.exec('PRAGMA table_info(exam_admin)');
  const hasExamOpenCol = examAdminCols.length && examAdminCols[0].values.some(c => c[1] === 'exam_open');
  if (!hasExamOpenCol) examDb.exec('ALTER TABLE exam_admin ADD COLUMN exam_open INTEGER NOT NULL DEFAULT 0');
  const hasRosterEnabledCol = examAdminCols.length && examAdminCols[0].values.some(c => c[1] === 'roster_enabled');
  if (!hasRosterEnabledCol) examDb.exec('ALTER TABLE exam_admin ADD COLUMN roster_enabled INTEGER NOT NULL DEFAULT 0');
  saveExam();

  db.exec(`CREATE TABLE IF NOT EXISTS students (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    student_id TEXT,
    class_name TEXT,
    user_role TEXT NOT NULL DEFAULT 'user',
    password TEXT DEFAULT '',
    check_data TEXT DEFAULT '{}',
    stars_data TEXT DEFAULT '{}',
    created_at TEXT DEFAULT (datetime('now'))
  )`);
  // 教材网页沙盒进度：按学生 + 沙盒 id 存，和游戏进度分开
  db.exec(`CREATE TABLE IF NOT EXISTS lab_progress (
    student TEXT NOT NULL,
    lab TEXT NOT NULL DEFAULT 'all',
    done_json TEXT DEFAULT '{}',
    done_at_json TEXT DEFAULT '{}',
    done_count INTEGER DEFAULT 0,
    total INTEGER DEFAULT 0,
    started_at TEXT,
    updated_at TEXT,
    meta_json TEXT DEFAULT '{}',
    PRIMARY KEY (student, lab)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS lab_progress_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student TEXT NOT NULL,
    lab TEXT,
    done_count INTEGER,
    total INTEGER,
    ip TEXT,
    ua TEXT,
    created_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
  // 教材沙盒云端工程：每学生 + 沙盒只保留一份，再次保存覆盖
  db.exec(`CREATE TABLE IF NOT EXISTS lab_project (
    student TEXT NOT NULL,
    lab TEXT NOT NULL DEFAULT 'plc',
    project_json TEXT NOT NULL,
    updated_at TEXT,
    PRIMARY KEY (student, lab)
  )`);
  // 期末实操考试开放控制：后台动态覆盖配置（单行 id='all'）
  db.exec(`CREATE TABLE IF NOT EXISTS lab_exam_access (
    id TEXT PRIMARY KEY,
    config_json TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT DEFAULT (datetime('now','localtime'))
  )`);
  // 独立期末实操考试：每题每生仅一次 attempt（服务端 90 分钟计时/防重考）
  db.exec(`CREATE TABLE IF NOT EXISTS lab_exam_attempts (
    student TEXT NOT NULL,
    step TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    submitted_at INTEGER,
    submit_reason TEXT,
    score REAL,
    result_json TEXT,
    teacher_remark TEXT,
    teacher_modified_at INTEGER,
    updated_at INTEGER,
    PRIMARY KEY (student, step)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS lab_exam_attempt_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student TEXT NOT NULL,
    step TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT,
    detail_json TEXT,
    created_at INTEGER NOT NULL
  )`);
  // 学生问卷（v2）：同一学生/匿名号 + 版本只保留一行，重填覆盖并累加提交次数
  db.exec(`CREATE TABLE IF NOT EXISTS survey_v2 (
    student TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 2,
    answers TEXT NOT NULL,
    first_at INTEGER,
    updated_at INTEGER,
    submit_count INTEGER DEFAULT 1,
    ip TEXT,
    ua TEXT,
    reset_at INTEGER,
    PRIMARY KEY (student, version)
  )`);
  // 教材站页面浏览：总计数 + 按天分路径计数（前端同一标签页同一页只计一次）
  db.exec(`CREATE TABLE IF NOT EXISTS page_views (
    path TEXT PRIMARY KEY,
    views INTEGER DEFAULT 0,
    updated_at TEXT
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS page_views_daily (
    day TEXT NOT NULL,
    path TEXT NOT NULL,
    views INTEGER DEFAULT 0,
    PRIMARY KEY (day, path)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS teacher (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password TEXT NOT NULL DEFAULT '',
    password_changed_at TEXT,
    must_change_password INTEGER DEFAULT 1
  )`);
  // 初始化教师账号（密码为空，首次登录强制修改）
  const teacherRow = db.exec("SELECT * FROM teacher WHERE id = 1");
  if (!teacherRow.length || !teacherRow[0].values.length) {
    const hashed = await hashPassword(TEACHER_DEFAULT_PASSWORD);
    db.exec(`INSERT INTO teacher (id, password, must_change_password) VALUES (1, ?, 1)`, [hashed]);
  }
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    name TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    last_activity_at TEXT DEFAULT (datetime('now'))
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS bug_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    location TEXT DEFAULT '',
    content TEXT NOT NULL,
    status TEXT DEFAULT 'new',
    created_at TEXT DEFAULT (datetime('now', 'localtime'))
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS login_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    ip TEXT,
    user_agent TEXT,
    success INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now', 'localtime'))
  )`);

  // 迁移：旧库补充列
  const info = db.exec('PRAGMA table_info(students)');
  const cols = info.length ? info[0].values : [];
  const hasCol = name => cols.some(c => c[1] === name);
  if (!hasCol('achievements')) db.exec("ALTER TABLE students ADD COLUMN achievements TEXT DEFAULT '{}'");
  if (!hasCol('level_finish_times')) db.exec("ALTER TABLE students ADD COLUMN level_finish_times TEXT DEFAULT '{}'");
  if (!hasCol('teacher_awards')) db.exec("ALTER TABLE students ADD COLUMN teacher_awards TEXT DEFAULT '{}'");
  if (!hasCol('last_login_date')) db.exec("ALTER TABLE students ADD COLUMN last_login_date TEXT");
  if (!hasCol('login_streak')) db.exec("ALTER TABLE students ADD COLUMN login_streak INTEGER DEFAULT 0");
  if (!hasCol('login_count')) db.exec("ALTER TABLE students ADD COLUMN login_count INTEGER DEFAULT 0");
  if (!hasCol('coins')) db.exec("ALTER TABLE students ADD COLUMN coins INTEGER DEFAULT 0");
  if (!hasCol('inventory')) db.exec("ALTER TABLE students ADD COLUMN inventory TEXT DEFAULT '{}'");
  if (!hasCol('last_salary_date')) db.exec("ALTER TABLE students ADD COLUMN last_salary_date TEXT");
  if (!hasCol('month_salary_total')) db.exec("ALTER TABLE students ADD COLUMN month_salary_total INTEGER DEFAULT 0");
  if (!hasCol('login_ach_notified')) db.exec("ALTER TABLE students ADD COLUMN login_ach_notified TEXT DEFAULT '{}'");
  if (!hasCol('password_changed_at')) db.exec("ALTER TABLE students ADD COLUMN password_changed_at TEXT");
  if (!hasCol('must_change_password')) db.exec("ALTER TABLE students ADD COLUMN must_change_password INTEGER DEFAULT 1");
  if (!hasCol('student_id')) db.exec("ALTER TABLE students ADD COLUMN student_id TEXT");
  if (!hasCol('class_name')) db.exec("ALTER TABLE students ADD COLUMN class_name TEXT");
  if (!hasCol('user_role')) db.exec("ALTER TABLE students ADD COLUMN user_role TEXT NOT NULL DEFAULT 'user'");
  db.exec("UPDATE students SET user_role = 'user' WHERE user_role IS NULL OR user_role NOT IN ('user','super','admin')");
  // 空串学号归一为 NULL；重复非空学号先给出明确错误，不让 UNIQUE 直接抛
  db.exec("UPDATE students SET student_id = NULL WHERE student_id IS NOT NULL AND TRIM(student_id) = ''");
  const dupIdRes = db.exec("SELECT student_id FROM students WHERE student_id IS NOT NULL GROUP BY student_id HAVING COUNT(*) > 1");
  const dupIds = dupIdRes.length ? dupIdRes[0].values.map(v => String(v[0])) : [];
  if (dupIds.length) {
    const shown = dupIds.slice(0, 20).join('、') + (dupIds.length > 20 ? ' 等' : '');
    throw new Error('students.student_id 存在重复值：' + shown + '；请先清理后再启动');
  }
  // 学号唯一（NULL 不参与，老账号不受影响）
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_students_student_id ON students(student_id) WHERE student_id IS NOT NULL");

  // 迁移教师表
  const teacherInfo = db.exec('PRAGMA table_info(teacher)');
  const teacherCols = teacherInfo.length ? teacherInfo[0].values : [];
  const hasTeacherCol = name => teacherCols.some(c => c[1] === name);
  if (!hasTeacherCol('password_changed_at')) db.exec("ALTER TABLE teacher ADD COLUMN password_changed_at TEXT");
  if (!hasTeacherCol('must_change_password')) db.exec("ALTER TABLE teacher ADD COLUMN must_change_password INTEGER DEFAULT 1");

  // 迁移 sessions 表（旧库缺 created_at/last_activity_at）
  const sessInfo = db.exec('PRAGMA table_info(sessions)');
  const sessCols = sessInfo.length ? sessInfo[0].values : [];
  const hasSessCol = name => sessCols.some(c => c[1] === name);
  if (!hasSessCol('created_at')) db.exec("ALTER TABLE sessions ADD COLUMN created_at TEXT");
  if (!hasSessCol('last_activity_at')) db.exec("ALTER TABLE sessions ADD COLUMN last_activity_at TEXT");

  save();
}

function findStudent(name) {
  return queryOne('SELECT * FROM students WHERE name = ?', [name]);
}

function findStudentByStudentId(studentId) {
  return queryOne('SELECT * FROM students WHERE student_id = ?', [studentId]);
}

async function createStudent(name, opts) {
  const o = opts || {};
  const studentId = o.studentId ? String(o.studentId).trim() : null;
  const className = o.className ? String(o.className).trim() : null;
  const userRole = ['user', 'super', 'admin'].includes(String(o.userRole || '')) ? String(o.userRole) : 'user';
  // 新账号默认密码 123456，默认不强制改密（教师分组功能的约定）
  const mustChange = o.mustChangePassword ? 1 : 0;
  try {
    const hashed = await hashPassword(DEFAULT_PASSWORD);
    exec('INSERT INTO students (name, password, student_id, class_name, must_change_password, user_role) VALUES (?, ?, ?, ?, ?, ?)',
      [name, hashed, studentId, className, mustChange, userRole]);
    save();
    return findStudent(name);
  } catch (e) {
    if (e.message && e.message.includes('UNIQUE')) {
      if (/students\.student_id/.test(e.message)) {
        const err = new Error('学号已被其他学生占用');
        err.code = 'STUDENT_ID_TAKEN';
        throw err;
      }
      if (/students\.name/.test(e.message)) return null;
    }
    throw e;
  }
}

// 补学号/班级：已存在且原值为空时填写；非空且不同则返回冲突，不静默覆盖
function updateStudentRoster(name, patch) {
  const s = findStudent(name);
  if (!s) return { ok: false, error: '学生不存在' };
  const p = patch || {};
  const hasSid = Object.prototype.hasOwnProperty.call(p, 'studentId');
  const hasCls = Object.prototype.hasOwnProperty.call(p, 'className');
  const studentId = hasSid ? String(p.studentId || '').trim() : '';
  const className = hasCls ? String(p.className || '').trim() : '';
  const conflicts = [];

  if (studentId) {
    if (s.student_id && s.student_id !== studentId) conflicts.push('学号已存在且与当前值不同');
    const other = findStudentByStudentId(studentId);
    if (other && other.name !== name) conflicts.push('学号已被其他学生占用');
  }
  if (className) {
    if (s.class_name && s.class_name !== className) conflicts.push('班级已存在且与当前值不同');
  }
  if (conflicts.length) return { ok: false, conflicts };

  const fields = [];
  const params = [];
  if (studentId && studentId !== s.student_id) {
    fields.push('student_id = ?');
    params.push(studentId);
  }
  if (className && className !== s.class_name) {
    fields.push('class_name = ?');
    params.push(className);
  }
  if (!fields.length) return { ok: true, changed: false, student: s };
  params.push(name);
  exec(`UPDATE students SET ${fields.join(', ')} WHERE name = ?`, params);
  save();
  return { ok: true, changed: true, student: findStudent(name) };
}

// 后台编辑学生资料：可修改学号/班级/userRole（可置空学号/班级），姓名不可改
function updateStudentProfile(name, patch) {
  const s = findStudent(name);
  if (!s) return { ok: false, error: '学生不存在' };
  const p = patch || {};
  const hasSid = Object.prototype.hasOwnProperty.call(p, 'studentId');
  const hasCls = Object.prototype.hasOwnProperty.call(p, 'className');
  const hasRole = Object.prototype.hasOwnProperty.call(p, 'userRole');
  const fields = [];
  const params = [];
  if (hasSid) {
    const studentId = p.studentId == null ? '' : String(p.studentId).trim();
    if (studentId && !/^\d{6,20}$/.test(studentId)) {
      return { ok: false, error: '学号需为 6–20 位数字' };
    }
    if (studentId) {
      const other = findStudentByStudentId(studentId);
      if (other && other.name !== name) {
        return { ok: false, conflicts: ['学号已被其他学生占用'], error: '学号已被其他学生占用' };
      }
    }
    fields.push('student_id = ?');
    params.push(studentId || null);
  }
  if (hasCls) {
    const className = p.className == null ? '' : String(p.className).trim();
    if (className.length > 32) return { ok: false, error: '班级过长（最多 32 字）' };
    if (/^[=+\-@\t\r]/.test(className)) {
      return { ok: false, error: '班级不能以 = + - @ 等公式字符开头' };
    }
    fields.push('class_name = ?');
    params.push(className || null);
  }
  if (hasRole) {
    const role = String(p.userRole || '').trim();
    if (!['user', 'super', 'admin'].includes(role)) {
      return { ok: false, error: 'userRole 仅支持 user、super、admin' };
    }
    fields.push('user_role = ?');
    params.push(role);
  }
  if (!fields.length) return { ok: true, changed: false, student: s };
  params.push(name);
  exec(`UPDATE students SET ${fields.join(', ')} WHERE name = ?`, params);
  save();
  return { ok: true, changed: true, student: findStudent(name) };
}

function deleteStudent(name) {
  if (!findStudent(name)) return false;
  exec('DELETE FROM students WHERE name = ?', [name]);
  exec("DELETE FROM sessions WHERE role IN ('student','admin') AND name = ?", [name]);
  exec('DELETE FROM lab_progress WHERE student = ?', [name]);
  exec('DELETE FROM lab_progress_log WHERE student = ?', [name]);
  exec('DELETE FROM lab_project WHERE student = ?', [name]);
  save();
  return true;
}

function listStudents() {
  return queryAll('SELECT id, name, student_id, class_name, user_role, password, check_data, stars_data, achievements, level_finish_times, created_at, login_count, last_login_date, login_streak, password_changed_at, must_change_password FROM students ORDER BY name');
}

function updateStudentData(name, checkData, starsData) {
  const validLevels = new Set();
  const { getContent } = require('./routes/game');
  const contentRes = getContent();
  if (contentRes.ok && contentRes.data && contentRes.data.levels) {
    contentRes.data.levels.forEach(lv => validLevels.add(String(lv.id)));
  }

  let currentCheck = checkData || {};
  if (typeof currentCheck === 'object' && !Array.isArray(currentCheck)) {
    const filtered = {};
    Object.keys(currentCheck).forEach(k => {
      if (validLevels.has(String(k))) {
        const v = currentCheck[k];
        filtered[k] = (v && v.half) ? { half: true } : true;
      }
    });
    if (Object.keys(filtered).length > 0 || Object.keys(currentCheck).length === 0) {
      currentCheck = filtered;
    }
  }

  let currentStars = {};
  if (starsData && typeof starsData === 'object' && !Array.isArray(starsData)) {
    Object.keys(starsData).forEach(k => {
      if (validLevels.has(String(k))) {
        const s2 = starsData[k] || {};
        currentStars[k] = {
          self: Math.max(0, Number(s2.self) || 0),
          peer: Math.max(0, Number(s2.peer) || 0),
          teacher: Math.max(0, Number(s2.teacher) || 0)
        };
      }
    });
  }

  exec('UPDATE students SET check_data = ?, stars_data = ? WHERE name = ?',
    [JSON.stringify(currentCheck), JSON.stringify(currentStars), name]);
  save();
}

function updateStudentStars(name, levelId, teacherStars) {
  const student = findStudent(name);
  if (!student) return null;
  const stars = JSON.parse(student.stars_data || '{}');
  const cur = stars[levelId] || { self: 0, peer: 0, teacher: 0 };
  cur.teacher = Math.max(0, Math.min(5, Math.floor(teacherStars)));
  stars[levelId] = cur;
  exec('UPDATE students SET stars_data = ? WHERE name = ?', [JSON.stringify(stars), name]);
  save();
  return stars;
}

function updateStudentMeta(name, patch) {
  const student = findStudent(name);
  if (!student) return null;
  const fields = [];
  const params = [];
  if (patch.achievements !== undefined) { fields.push('achievements = ?'); params.push(JSON.stringify(patch.achievements)); }
  if (patch.levelFinishTimes !== undefined) { fields.push('level_finish_times = ?'); params.push(JSON.stringify(patch.levelFinishTimes)); }
  if (patch.teacherAwards !== undefined) { fields.push('teacher_awards = ?'); params.push(JSON.stringify(patch.teacherAwards)); }
  if (patch.loginAchNotified !== undefined) { fields.push('login_ach_notified = ?'); params.push(JSON.stringify(patch.loginAchNotified)); }
  if (!fields.length) return;
  params.push(name);
  exec(`UPDATE students SET ${fields.join(', ')} WHERE name = ?`, params);
  save();
}

async function updateStudentPassword(name, password) {
  const student = findStudent(name);
  if (!student) return false;

  const validation = validatePasswordStrength(password);
  if (!validation.valid) {
    throw new Error(validation.errors.join('，'));
  }

  const hashed = await hashPassword(password);
  exec('UPDATE students SET password = ?, password_changed_at = datetime(\'now\'), must_change_password = 0 WHERE name = ?',
    [hashed, name]);
  save();
  return true;
}

// 重置为初始密码 123456（bcrypt hash；清除已修改密码标记）
async function resetStudentPassword(name) {
  const student = findStudent(name);
  if (!student) return false;
  const hashed = await hashPassword(DEFAULT_PASSWORD);
  exec('UPDATE students SET password = ?, password_changed_at = NULL, must_change_password = 0 WHERE name = ?',
    [hashed, name]);
  save();
  return true;
}

function resetStudent(name) {
  exec("UPDATE students SET check_data = '{}', stars_data = '{}', achievements = '{}', level_finish_times = '{}', teacher_awards = '{}' WHERE name = ?", [name]);
  exec('DELETE FROM lab_progress WHERE student = ?', [name]);
  exec('DELETE FROM lab_progress_log WHERE student = ?', [name]);
  exec('DELETE FROM lab_project WHERE student = ?', [name]);
  save();
  return true;
}

async function getTeacherPassword() {
  const row = queryOne('SELECT password FROM teacher WHERE id = 1');
  return row ? row.password : '';
}

async function checkTeacherMustChangePassword() {
  const row = queryOne('SELECT must_change_password FROM teacher WHERE id = 1');
  return row ? Boolean(row.must_change_password) : true;
}

async function setTeacherPassword(password) {
  const validation = validatePasswordStrength(password);
  if (!validation.valid) {
    throw new Error(validation.errors.join('，'));
  }
  const hashed = await hashPassword(password);
  exec('UPDATE teacher SET password = ?, password_changed_at = datetime(\'now\'), must_change_password = 0 WHERE id = 1', [hashed]);
  save();
  return true;
}

async function createSession(role, name) {
  const token = crypto.randomBytes(32).toString('hex');
  // 存 SQLite datetime 格式，避免 ISO 的 T 与空格比较导致会话多活约 24h
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  exec('INSERT INTO sessions (token, role, name, expires_at, created_at, last_activity_at) VALUES (?, ?, ?, ?, datetime(\'now\'), datetime(\'now\'))',
    [token, role, name, expiresAt]);
  save();
  return token;
}

// 单点登录：同一账号（学生）重新登录时，作废其所有旧会话（旧 token 立即失效）
function invalidateStudentSessions(name) {
  exec("DELETE FROM sessions WHERE role IN ('student','admin') AND name=?", [name]);
  save();
}

function validateSession(token) {
  return queryOne("SELECT role, name FROM sessions WHERE token = ? AND expires_at > datetime('now')", [token]);
}

// 更新会话最后活动时间
function updateSessionActivity(token) {
  exec("UPDATE sessions SET last_activity_at = datetime('now') WHERE token = ?", [token]);
  // 不 save()，避免高频写盘，由 cleanupExpiredSessions 批量处理
}

// 记录登录审计
function recordLoginAudit(name, role, ip, userAgent, success) {
  exec('INSERT INTO login_audit (name, role, ip, user_agent, success) VALUES (?, ?, ?, ?, ?)',
    [name, role, ip || '', userAgent || '', success ? 1 : 0]);
  save();
}

// 登录计数
function incrementLoginCount(name) {
  exec('UPDATE students SET login_count = login_count + 1 WHERE name = ?', [name]);
  save();
  return true;
}

// 记录登录（初次登录 / 连续天数），幂等：同一天只算一次
function recordLogin(name) {
  const student = findStudent(name);
  if (!student) return null;
  const today = localDateString();
  const last = student.last_login_date || '';
  const yest = localDateString(new Date(Date.now() - 86400000));
  let firstTime = false, alreadyToday = false;
  let streak = parseInt(student.login_streak || 0, 10);
  if (!last) { firstTime = true; streak = 1; }
  else if (last === today) { alreadyToday = true; }
  else if (last === yest) { streak += 1; }
  else { streak = 1; }
  if (!alreadyToday) {
    exec('UPDATE students SET last_login_date = ?, login_streak = ? WHERE name = ?', [today, streak, name]);
    save();
  }
  return { firstTime, streak, alreadyToday, lastLoginDate: today };
}

// ===== 登录签到成就（与前端 achievements-meta.js 的 login_* 对应） =====
const LOGIN_ACH_MILESTONES = [
  { id: 'login_first', min: 1, firstOnly: true },
  { id: 'login_3', min: 3 },
  { id: 'login_7', min: 7 },
  { id: 'login_14', min: 14 },
  { id: 'login_30', min: 30 }
];

// 按连续登录天数算出应发放的登录成就 id（发放本身走 awardAchievements，幂等）
function loginAchievementIds(streak, firstTime) {
  const ids = [];
  LOGIN_ACH_MILESTONES.forEach(m => {
    if (m.firstOnly) { if (firstTime) ids.push(m.id); }
    else if (streak >= m.min) ids.push(m.id);
  });
  return ids;
}

// 已发放但尚未提示过（login_ach_notified 中无记录）的登录成就
// 前端弹完签到成就后会调 POST /api/student/notify-login-ach 标记，避免换设备/清缓存重复弹
function newlyAwardedLoginIds(student) {
  if (!student) return [];
  let ach = {}, notified = {};
  try { ach = JSON.parse(student.achievements || '{}'); } catch (e) {}
  try { notified = JSON.parse(student.login_ach_notified || '{}'); } catch (e) {}
  return Object.keys(ach).filter(id => id.indexOf('login_') === 0 && !notified[id]);
}

// ===== 工资 & 商城（钱包） =====
const SALARY_TABLE = [
  { min: 0,    rate: 100 },
  { min: 1000, rate: 200 },
  { min: 2500, rate: 350 },
  { min: 4500, rate: 500 },
  { min: 7000, rate: 800 }
];

function localDateString(d) { d = d || new Date(); const y=d.getFullYear(), m=String(d.getMonth()+1).padStart(2,'0'), dd=String(d.getDate()).padStart(2,'0'); return y+'-'+m+'-'+dd; }

function salaryRate(xp) {
  let r = SALARY_TABLE[0];
  for (const row of SALARY_TABLE) if (xp >= row.min) r = row;
  return r.rate;
}

// 与前端 calcTotalXP 一致
function calcStudentXP(student, content) {
  let xp = 0;
  const check = (() => { try { return JSON.parse(student.check_data || '{}'); } catch (e) { return {}; } })();
  (content.levels || []).forEach(lv => {
    (lv.tasks || []).forEach(t => {
      const c = check[t.id];
      if (!c) return;
      let full = t.xp || 100;
      if (t.hidden) full = 300;
      else if (t.type === 'quiz' && (t.xp || 0) <= 50) full = 50;
      else if (t.xp === 0) full = 0;
      xp += (c && c.half) ? Math.floor(full / 2) : full;
    });
  });
  return xp;
}

function getWallet(name) {
  const s = findStudent(name);
  if (!s) return null;
  let inv = {};
  try { inv = JSON.parse(s.inventory || '{}'); } catch (e) {}
  return {
    coins: parseInt(s.coins || 0, 10),
    inventory: inv,
    lastSalaryDate: s.last_salary_date || '',
    monthSalaryTotal: parseInt(s.month_salary_total || 0, 10)
  };
}

// 领取当日工资（一天一次），返回是否领到
function claimSalary(name, xp) {
  const s = findStudent(name);
  if (!s) return null;
  const today = localDateString();
  const last = s.last_salary_date || '';
  if (last === today) return getWallet(name);
  const amount = salaryRate(xp);
  let coins = parseInt(s.coins || 0, 10) + amount;
  let monthTotal = parseInt(s.month_salary_total || 0, 10);
  if (last && last.slice(0, 7) !== today.slice(0, 7)) monthTotal = 0;   // 跨月重置
  monthTotal += amount;
  exec('UPDATE students SET coins = ?, month_salary_total = ?, last_salary_date = ? WHERE name = ?',
    [coins, monthTotal, today, name]);
  save();
  return getWallet(name);
}

function addInventory(name, itemId, n) {
  const inv = getWallet(name).inventory;
  inv[itemId] = (inv[itemId] || 0) + (n || 1);
  exec('UPDATE students SET inventory = ? WHERE name = ?', [JSON.stringify(inv), name]);
  save();
  return inv;
}

function consumeInventory(name, itemId, n) {
  const inv = getWallet(name).inventory;
  if (!inv[itemId]) return null;
  inv[itemId] -= (n || 1);
  if (inv[itemId] <= 0) delete inv[itemId];
  exec('UPDATE students SET inventory = ? WHERE name = ?', [JSON.stringify(inv), name]);
  save();
  return inv;
}

function setCoins(name, coins) {
  exec('UPDATE students SET coins = ? WHERE name = ?', [Math.max(0, Math.floor(coins || 0)), name]);
  save();
  return true;
}

// 发放成就：已存在的不覆盖，返回新增/已存在
function awardAchievements(name, ids) {
  const student = findStudent(name);
  if (!student) return null;
  const ach = JSON.parse(student.achievements || '{}');
  const awarded = [], exists = [];
  (ids || []).forEach(id => {
    if (ach[id]) exists.push(id);
    else { ach[id] = new Date().toISOString(); awarded.push(id); }
  });
  if (awarded.length) {
    exec('UPDATE students SET achievements = ? WHERE name = ?', [JSON.stringify(ach), name]);
    save();
  }
  return { awarded, exists };
}

function markLoginAchNotified(name, ids) {
  const student = findStudent(name);
  if (!student) return null;
  let n = {};
  try { n = JSON.parse(student.login_ach_notified || '{}'); } catch(e){}
  (ids || []).forEach(id => { if (id.indexOf('login_') === 0) n[id] = 1; });
  exec('UPDATE students SET login_ach_notified = ? WHERE name = ?', [JSON.stringify(n), name]);
  save();
  return n;
}

// 教师手动发放成就：同时记入 achievements（展示已解锁）与 teacher_awards（来源标记，供学生端动画）
function awardTeacherAchievements(name, ids) {
  const student = findStudent(name);
  if (!student) return null;
  const ach = JSON.parse(student.achievements || '{}');
  const ta = JSON.parse(student.teacher_awards || '{}');
  const awarded = [], exists = [];
  (ids || []).forEach(id => {
    if (ach[id]) exists.push(id);
    else { const ts = new Date().toISOString(); ach[id] = ts; ta[id] = ts; awarded.push(id); }
  });
  if (awarded.length) {
    exec('UPDATE students SET achievements = ?, teacher_awards = ? WHERE name = ?', [JSON.stringify(ach), JSON.stringify(ta), name]);
    save();
  }
  return { awarded, exists };
}

// ===== Bug 反馈 =====
function addBugReport(name, location, content) {
  exec('INSERT INTO bug_reports (name, location, content) VALUES (?, ?, ?)', [name, location || '', content]);
  save();
  return true;
}

function listBugReports() {
  return queryAll('SELECT id, name, location, content, status, created_at FROM bug_reports ORDER BY id DESC');
}

function deleteBugReport(id) {
  exec('DELETE FROM bug_reports WHERE id = ?', [id]);
  save();
  return true;
}

let _lastCleanup = 0;
function cleanupExpiredSessions() {
  const now = Date.now();
  if (now - _lastCleanup < 60000) return;   // 最多每分钟清一次，避免每次请求全量写盘
  _lastCleanup = now;
  exec("DELETE FROM sessions WHERE expires_at < datetime('now')");
  if (db.getRowsModified && db.getRowsModified() > 0) save();
}

// ===== 星宇培训考核成绩（独立库 exam.db）=====
function addExamResult(r) {
  examExec(`INSERT INTO exam_results (name, score, pass, module_scores, question_scores, wrong_ids, answers, duration_sec, exam_time)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [r.name, r.score, r.pass ? 1 : 0, JSON.stringify(r.moduleScores || {}), JSON.stringify(r.questionScores || {}), JSON.stringify(r.wrongIds || []), JSON.stringify(r.answers || {}), r.durationSec || 0, r.examTime || new Date().toISOString()]);
  saveExam();
}

function findExamResultByName(name) {
  const rows = examQueryAll('SELECT * FROM exam_results WHERE name = ? ORDER BY id DESC LIMIT 1', [name]);
  return rows.length ? rowToExamResult(rows[0]) : null;
}

function findExamResultById(id) {
  const rows = examQueryAll('SELECT * FROM exam_results WHERE id = ?', [id]);
  return rows.length ? rowToExamResult(rows[0]) : null;
}

function listExamResults() {
  return examQueryAll('SELECT * FROM exam_results ORDER BY id DESC').map(rowToExamResult);
}

function deleteExamResult(id) {
  examExec('DELETE FROM exam_results WHERE id = ?', [id]);
  saveExam();
}

function rowToExamResult(row) {
  const obj = Object.assign({}, row);
  obj.pass = obj.pass === 1 || obj.pass === true;
  try { obj.module_scores = JSON.parse(obj.module_scores || '{}'); } catch (e) { obj.module_scores = {}; }
  try { obj.question_scores = JSON.parse(obj.question_scores || '{}'); } catch (e) { obj.question_scores = {}; }
  try { obj.wrong_ids = JSON.parse(obj.wrong_ids || '[]'); } catch (e) { obj.wrong_ids = []; }
  try { obj.answers = JSON.parse(obj.answers || '{}'); } catch (e) { obj.answers = {}; }
  return obj;
}

// ===== 星宇培训考核学员名单（独立库 exam.db）=====
function addExamStudent(name) {
  if (findExamStudent(name)) return false;
  examExec('INSERT INTO exam_students (name) VALUES (?)', [name]);
  saveExam();
  return true;
}

function findExamStudent(name) {
  const rows = examQueryAll('SELECT * FROM exam_students WHERE name = ?', [name]);
  return rows.length ? rows[0] : null;
}

function listExamStudents() {
  return examQueryAll('SELECT * FROM exam_students ORDER BY id ASC');
}

function deleteExamStudent(name) {
  examExec('DELETE FROM exam_students WHERE name = ?', [name]);
  saveExam();
}

// ===== 星宇培训考核管理员（独立库 exam.db）=====
function getExamAdminPassword() {
  const rows = examQueryAll('SELECT password FROM exam_admin WHERE id = 1');
  return rows.length ? rows[0].password : '';
}

function setExamAdminPassword(hashed) {
  examExec(`UPDATE exam_admin SET password = ?, password_changed_at = datetime('now', 'localtime') WHERE id = 1`, [hashed]);
  saveExam();
}

function getExamOpen() {
  const rows = examQueryAll('SELECT exam_open FROM exam_admin WHERE id = 1');
  return rows.length && rows[0].exam_open === 1;
}

function setExamOpen(open) {
  examExec(`UPDATE exam_admin SET exam_open = ? WHERE id = 1`, [open ? 1 : 0]);
  saveExam();
}

function getRosterEnabled() {
  const rows = examQueryAll('SELECT roster_enabled FROM exam_admin WHERE id = 1');
  return rows.length && rows[0].roster_enabled === 1;
}

function setRosterEnabled(enabled) {
  examExec(`UPDATE exam_admin SET roster_enabled = ? WHERE id = 1`, [enabled ? 1 : 0]);
  saveExam();
}

function getPracticeOpen() {
  const rows = examQueryAll('SELECT practice_open FROM exam_admin WHERE id = 1');
  return rows.length && rows[0].practice_open === 1;
}

function setPracticeOpen(open) {
  examExec(`UPDATE exam_admin SET practice_open = ? WHERE id = 1`, [open ? 1 : 0]);
  saveExam();
}


// ===== 教材网页沙盒进度 =====
function getLabProgress(student, lab) {
  const row = queryOne('SELECT * FROM lab_progress WHERE student = ? AND lab = ?', [student, lab || 'all']);
  if (!row) return null;
  const parse = (v, fallback) => {
    try { return JSON.parse(v || ''); } catch (e) { return fallback; }
  };
  return {
    student: row.student,
    lab: row.lab,
    done: parse(row.done_json, {}),
    doneAt: parse(row.done_at_json, {}),
    doneCount: row.done_count || 0,
    total: row.total || 0,
    startedAt: row.started_at || null,
    updatedAt: row.updated_at || null,
    meta: parse(row.meta_json, {})
  };
}

// 重置单个综合任务：只清这一题的完成标记、分数、提示档位和用时
function resetLabAssessment(student, lab, stepId) {
  const prev = getLabProgress(student, lab);
  if (!prev) return null;
  const done = Object.assign({}, prev.done);
  const doneAt = Object.assign({}, prev.doneAt);
  delete done[stepId];
  delete doneAt[stepId];
  const meta = JSON.parse(JSON.stringify(prev.meta || {}));
  ['scores', 'hintsUsed', 'assessMs', 'assessItems'].forEach((k) => {
    if (meta[k] && typeof meta[k] === 'object') delete meta[k][stepId];
  });
  // 记一个墓碑：重置后旧页面晚到的提交不能把分数/分项写回来；累计失败统计保留
  if (!meta.assessResetAt || typeof meta.assessResetAt !== 'object') meta.assessResetAt = {};
  meta.assessResetAt[stepId] = Date.now();
  exec(`UPDATE lab_progress SET done_json = ?, done_at_json = ?, done_count = ?,
        updated_at = datetime('now','localtime'), meta_json = ?
        WHERE student = ? AND lab = ?`,
    [JSON.stringify(done), JSON.stringify(doneAt), Object.keys(done).length, JSON.stringify(meta), student, lab]);
  save();
  return getLabProgress(student, lab);
}

// 重置单个步骤（非综合任务）：只清该步骤的完成标记和 meta 分项
function resetLabStep(student, lab, stepId) {
  const prev = getLabProgress(student, lab);
  if (!prev) {
    // 无进度记录也创建墓碑行，保证幂等和旧页面回写拦截
    const meta = { stepResetAt: { [stepId]: Date.now() } };
    exec(`INSERT INTO lab_progress (student, lab, done_json, done_at_json, done_count, total, started_at, updated_at, meta_json)
          VALUES (?, ?, '{}', '{}', 0, 0, NULL, datetime('now','localtime'), ?)`,
      [student, lab, JSON.stringify(meta)]);
    save();
    return getLabProgress(student, lab);
  }
  const done = Object.assign({}, prev.done);
  const doneAt = Object.assign({}, prev.doneAt);
  delete done[stepId];
  delete doneAt[stepId];
  const meta = JSON.parse(JSON.stringify(prev.meta || {}));
  ['scores', 'hintsUsed', 'assessMs', 'assessItems'].forEach((k) => {
    if (meta[k] && typeof meta[k] === 'object') delete meta[k][stepId];
  });
  if (meta.hints && typeof meta.hints === 'object') delete meta.hints[stepId];
  // 墓碑：旧页面晚到的 done/分数/分项不能把该步骤写回来
  if (!meta.stepResetAt || typeof meta.stepResetAt !== 'object') meta.stepResetAt = {};
  meta.stepResetAt[stepId] = Date.now();
  exec(`UPDATE lab_progress SET done_json = ?, done_at_json = ?, done_count = ?,
        updated_at = datetime('now','localtime'), meta_json = ?
        WHERE student = ? AND lab = ?`,
    [JSON.stringify(done), JSON.stringify(doneAt), Object.keys(done).length, JSON.stringify(meta), student, lab]);
  save();
  return getLabProgress(student, lab);
}

function saveLabProgress(student, lab, data, audit) {
  const prev = getLabProgress(student, lab);
  const prevDone = prev ? prev.done : {};
  const prevAt = prev ? prev.doneAt : {};
  const prevMeta = prev ? prev.meta : {};
  let resetAt = Number(prevMeta.resetAt) || 0;
  if (data.reset) resetAt = Number(data.resetAt) || Date.now();

  // 单题/综合任务重置墓碑：比墓碑旧的完成标记不能恢复
  const assessResetAt = data.reset ? {} : Object.assign({}, prevMeta.assessResetAt || {});
  const stepResetAt = data.reset ? {} : Object.assign({}, prevMeta.stepResetAt || {});
  const tombstoneAt = (k) => Math.max(Number(assessResetAt[k]) || 0, Number(stepResetAt[k]) || 0, resetAt);

  // 服务端做并集：多标签/旧页面用较少步骤覆盖时不会把成绩改小
  const done = {};
  const doneAt = {};
  if (!data.reset) {
    Object.keys(prevDone).forEach((k) => {
      const at = Number(prevAt[k]) || 0;
      const tomb = tombstoneAt(k);
      if (tomb && (!at || at <= tomb)) return;   // 已被重置的旧完成不携带
      done[k] = 1;
      if (at) doneAt[k] = at;
    });
  }
  Object.keys(data.done || {}).forEach((k) => { done[k] = 1; });
  Object.keys(data.doneAt || {}).forEach((k) => {
    const v = Number(data.doneAt[k]);
    if (!(v > 0)) return;
    const tomb = tombstoneAt(k);
    const prevV = Number(doneAt[k]) || 0;
    // 旧页面在重置后晚到：已有墓碑后的新完成时，保留新完成，忽略旧 doneAt
    if (tomb && v <= tomb) return;
    // 墓碑后的新完成：已有新完成取较早时间；否则直接采用
    doneAt[k] = (tomb && prevV <= tomb) ? v : (prevV ? Math.min(prevV, v) : v);
  });
  // 单题重置墓碑：比墓碑旧的完成标记也不能恢复
  Object.keys(done).forEach((k) => {
    const tomb = Math.max(Number(assessResetAt[k]) || 0, Number(stepResetAt[k]) || 0, resetAt);
    if (tomb && (Number(doneAt[k]) || 0) <= tomb) delete done[k];
  });
  Object.keys(doneAt).forEach((k) => { if (!done[k]) delete doneAt[k]; });

  const started = [];
  if (prev && Number(prev.startedAt) > 0) started.push(Number(prev.startedAt));
  if (Number(data.startedAt) > 0) started.push(Number(data.startedAt));
  const startedAt = started.length ? String(Math.min.apply(null, started)) : null;

  // 综合任务的分数、提示档位、用时按"取最高"合并：低分重提不会把成绩改小
  const inMeta = data.meta || {};
  const meta = data.reset
    ? Object.assign({}, inMeta, { resetAt })
    : Object.assign({}, prevMeta, inMeta);
  // 全局重置：历史评估数据整体作废，只留这次带上来的
  if (data.reset) {
    delete meta.scores; delete meta.hintsUsed; delete meta.assessMs;
    delete meta.assessItems; delete meta.assessTotals; delete meta.assessTotalsAt; delete meta.assessResetAt;
    delete meta.stepResetAt;
  }
  const submitAt = (id) => {
    const rec = inMeta.assessItems && inMeta.assessItems[id];
    const touch = Number((inMeta.assessTouch || {})[id]) || 0;
    return Math.max(touch, Number(rec && rec.at) || 0, Number((data.doneAt || {})[id]) || 0);
  };
  ['scores', 'hintsUsed', 'assessMs'].forEach((k) => {
    if (!inMeta[k] || typeof inMeta[k] !== 'object') return;
    const base = data.reset ? {} : Object.assign({}, prevMeta[k] || {});
    Object.keys(inMeta[k]).forEach((id) => {
      const floor = Math.max(Number(assessResetAt[id]) || 0, Number(stepResetAt[id]) || 0, resetAt);
      const at = submitAt(id);
      if (floor && (!at || at <= floor)) return;    // 重置前的旧提交不恢复
      base[id] = Math.max(Number(base[id]) || 0, Number(inMeta[k][id]) || 0);
    });
    meta[k] = base;
  });
  // 综合任务分项：跟随最高分那一次，另累计每个评分点的失败次数供教师端看卡点
  const itemsBase = data.reset ? {} : Object.assign({}, prevMeta.assessItems || {});
  const totalsBase = data.reset ? {} : JSON.parse(JSON.stringify(prevMeta.assessTotals || {}));
  const totalsAt = data.reset ? {} : Object.assign({}, prevMeta.assessTotalsAt || {});
  if (inMeta.assessItems && typeof inMeta.assessItems === 'object' && !Array.isArray(inMeta.assessItems)) {
    Object.keys(inMeta.assessItems).forEach((id) => {
      const nv = inMeta.assessItems[id];
      if (!nv || !Array.isArray(nv.items) || !nv.items.length) return;
      const at = Number(nv.at) || 0;
      const floor = Math.max(Number(assessResetAt[id]) || 0, Number(stepResetAt[id]) || 0, resetAt);
      if (floor && (!at || at <= floor)) return;    // 重置前的旧提交不恢复
      const old = itemsBase[id];
      const newScore = Number(nv.score) || 0;
      const oldScore = Number(old && old.score) || 0;
      // 累计失败统计按"每一次新提交"算，不要求这次比上次分高
      if (at > (Number(totalsAt[id]) || 0)) {
        const tmap = totalsBase[id] || {};
        nv.items.forEach((it) => {
          const one = tmap[it.id] || { a: 0, f: 0 };
          one.a += 1;
          if (!it.ok) one.f += 1;
          tmap[it.id] = one;
        });
        totalsBase[id] = tmap;
        totalsAt[id] = at;
      }
      // 最新分项只跟随最高分那一次，避免"通过了却显示失败项"
      const better = !old || newScore > oldScore || (newScore === oldScore && at >= (Number(old.at) || 0));
      if (!better) return;
      itemsBase[id] = nv;
    });
  }
  meta.assessItems = itemsBase;
  meta.assessTotals = totalsBase;
  meta.assessTotalsAt = totalsAt;
  meta.assessResetAt = assessResetAt;
  meta.stepResetAt = stepResetAt;
  if (data.reset) {
    meta.hints = inMeta.hints || {};
    meta.elapsedMs = inMeta.elapsedMs || 0;
    // 全局重置：服务端评估数据整体清零，不接受这包里的旧分数/分项
    meta.scores = {}; meta.hintsUsed = {}; meta.assessMs = {};
    meta.assessItems = {}; meta.assessTotals = {}; meta.assessTotalsAt = {}; meta.assessResetAt = {}; meta.stepResetAt = {};
  }
  const doneJson = JSON.stringify(done);
  const doneAtJson = JSON.stringify(doneAt);
  const metaJson = JSON.stringify(meta);
  const doneCount = Object.keys(done).length;
  const total = parseInt(data.total, 10) || 0;

  const existing = queryOne('SELECT student FROM lab_progress WHERE student = ? AND lab = ?', [student, lab]);
  if (existing) {
    exec(`UPDATE lab_progress SET done_json = ?, done_at_json = ?, done_count = ?, total = ?,
          started_at = ?, updated_at = datetime('now','localtime'), meta_json = ?
          WHERE student = ? AND lab = ?`,
      [doneJson, doneAtJson, doneCount, total, startedAt, metaJson, student, lab]);
  } else {
    exec(`INSERT INTO lab_progress (student, lab, done_json, done_at_json, done_count, total, started_at, updated_at, meta_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'), ?)`,
      [student, lab, doneJson, doneAtJson, doneCount, total, startedAt, metaJson]);
  }
  if (audit) {
    exec(`INSERT INTO lab_progress_log (student, lab, done_count, total, ip, ua)
          VALUES (?, ?, ?, ?, ?, ?)`,
      [student, lab, doneCount, total, String(audit.ip || '').slice(0, 64), String(audit.ua || '').slice(0, 200)]);
  }
  scheduleSave(SAVE_DEBOUNCE_MS.labProgress);
  return getLabProgress(student, lab);
}

function deleteLabProgress(student, lab) {
  exec('DELETE FROM lab_progress WHERE student = ? AND lab = ?', [student, lab || 'all']);
  save();
}

// ===== 教材沙盒云端工程（覆盖式单工程） =====
function getLabProject(student, lab) {
  const row = queryOne('SELECT project_json FROM lab_project WHERE student = ? AND lab = ?',
    [student, lab || 'plc']);
  if (!row) return null;
  try { return JSON.parse(row.project_json); } catch (e) { return null; }
}

function saveLabProject(student, lab, project) {
  const json = JSON.stringify(project);
  exec(`INSERT INTO lab_project (student, lab, project_json, updated_at)
        VALUES (?, ?, ?, datetime('now','localtime'))
        ON CONFLICT(student, lab) DO UPDATE SET
          project_json = excluded.project_json,
          updated_at = excluded.updated_at`,
    [student, lab || 'plc', json]);
  scheduleSave(SAVE_DEBOUNCE_MS.labProject);
  const row = queryOne('SELECT updated_at FROM lab_project WHERE student = ? AND lab = ?',
    [student, lab || 'plc']);
  return { updatedAt: row ? row.updated_at : null };
}

// ===== 期末实操考试开放控制（后台动态配置） =====
function getLabExamAccess() {
  const row = queryOne("SELECT config_json, updated_at FROM lab_exam_access WHERE id = 'all'");
  if (!row) return null;
  let config = null;
  try { config = JSON.parse(row.config_json || 'null'); } catch (e) { config = null; }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  return { config, updatedAt: row.updated_at || '' };
}

function setLabExamAccess(config) {
  exec(`INSERT INTO lab_exam_access (id, config_json, updated_at)
        VALUES ('all', ?, datetime('now','localtime'))
        ON CONFLICT(id) DO UPDATE SET
          config_json = excluded.config_json,
          updated_at = datetime('now','localtime')`,
    [JSON.stringify(config || {})]);
  save();
  return getLabExamAccess();
}

// ===== 独立期末实操考试 attempt（每生每步唯一，服务端计时/交卷） =====
function getLabExamAttempt(student, step) {
  return queryOne('SELECT * FROM lab_exam_attempts WHERE student = ? AND step = ?', [student, step]);
}

function startLabExamAttempt(student, step, now) {
  const existing = getLabExamAttempt(student, step);
  if (existing) return existing;
  const ts = Number(now) || Date.now();
  try {
    exec(`INSERT INTO lab_exam_attempts (student, step, started_at, updated_at)
          VALUES (?, ?, ?, ?)`, [student, step, ts, ts]);
    save();
  } catch (e) {
    // 唯一键兜底：并发开考只保留第一条 started_at
  }
  return getLabExamAttempt(student, step);
}

function submitLabExamAttempt(student, step, data) {
  const d = data || {};
  const ts = Number(d.submittedAt) || Date.now();
  exec(`UPDATE lab_exam_attempts
        SET submitted_at = ?, submit_reason = ?, score = ?, result_json = ?, updated_at = ?
        WHERE student = ? AND step = ? AND submitted_at IS NULL`,
    [ts, d.submitReason || 'manual', d.score, d.resultJson || '{}', ts, student, step]);
  save();
  return getLabExamAttempt(student, step);
}

function markLabExamAttemptExpired(student, step, now) {
  const ts = Number(now) || Date.now();
  exec(`UPDATE lab_exam_attempts
        SET submit_reason = 'timeout', updated_at = ?
        WHERE student = ? AND step = ? AND submitted_at IS NULL
          AND (submit_reason IS NULL OR submit_reason <> 'timeout')`,
    [ts, student, step]);
  save();
  return getLabExamAttempt(student, step);
}

function updateLabExamAttemptScore(student, step, data) {
  const d = data || {};
  const ts = Number(d.teacherModifiedAt) || Date.now();
  exec(`UPDATE lab_exam_attempts
        SET score = ?, result_json = ?, teacher_remark = ?, teacher_modified_at = ?, updated_at = ?
        WHERE student = ? AND step = ?`,
    [d.score, d.resultJson || '{}', d.remark || '', ts, ts, student, step]);
  save();
  return getLabExamAttempt(student, step);
}

function resetLabExamAttempt(student, step) {
  const existing = getLabExamAttempt(student, step);
  if (!existing) return false;
  exec('DELETE FROM lab_exam_attempts WHERE student = ? AND step = ?', [student, step]);
  save();
  return true;
}

function listLabExamAttempts(step, className) {
  let sql = `SELECT s.name, s.student_id, s.class_name,
                    a.started_at, a.submitted_at, a.submit_reason, a.score, a.result_json,
                    a.teacher_remark, a.teacher_modified_at, a.updated_at
             FROM students s
             LEFT JOIN lab_exam_attempts a ON a.student = s.name AND a.step = ?`;
  const params = [step];
  if (className !== undefined && className !== null) {
    if (String(className) === '') {
      sql += " WHERE COALESCE(s.class_name, '') = ''";
    } else {
      sql += ' WHERE s.class_name = ?';
      params.push(String(className));
    }
  }
  sql += ' ORDER BY s.class_name, s.student_id, s.name';
  return queryAll(sql, params);
}

function addLabExamAttemptLog(student, step, action, actor, detail) {
  exec(`INSERT INTO lab_exam_attempt_log (student, step, action, actor, detail_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`,
    [student, step, action || '', actor || '', JSON.stringify(detail || {}), Date.now()]);
  save();
  return true;
}

function listLabProgress(lab) {
  lab = lab || 'all';
  return queryAll(`SELECT s.name, s.student_id, s.class_name, p.done_count, p.total, p.started_at, p.updated_at, p.done_json, p.meta_json
                   FROM students s
                   LEFT JOIN lab_progress p ON p.student = s.name AND p.lab = ?
                   ORDER BY s.class_name, s.student_id, s.name`, [lab]).map(function (r) {
    let meta = {};
    try { meta = JSON.parse(r.meta_json || '{}') || {}; } catch (e) {}
    let done = {};
    try { done = JSON.parse(r.done_json || '{}') || {}; } catch (e) {}
    const scores = meta.scores && typeof meta.scores === 'object' ? meta.scores : {};
    const hintsUsed = meta.hintsUsed && typeof meta.hintsUsed === 'object' ? meta.hintsUsed : {};
    const assessMs = meta.assessMs && typeof meta.assessMs === 'object' ? meta.assessMs : {};
    const assessItems = meta.assessItems && typeof meta.assessItems === 'object' ? meta.assessItems : {};
    const assessTotals = meta.assessTotals && typeof meta.assessTotals === 'object' ? meta.assessTotals : {};
    return {
      name: r.name,
      studentId: r.student_id || '',
      className: r.class_name || '',
      doneCount: r.done_count || 0,
      total: r.total || 0,
      startedAt: r.started_at || null,
      updatedAt: r.updated_at || null,
      scores,
      hintsUsed,
      assessMs,
      assessItems,
      assessTotals,
      done
    };
  });
}

// ===== 学生问卷 v2 =====
function getSurvey(student, version) {
  const row = queryOne('SELECT * FROM survey_v2 WHERE student = ? AND version = ?', [student, version || 2]);
  if (!row) return null;
  let answers = {};
  try { answers = JSON.parse(row.answers || '{}') || {}; } catch (e) { answers = {}; }
  return {
    student: row.student,
    version: row.version,
    answers,
    firstAt: row.first_at || null,
    updatedAt: row.updated_at || null,
    submitCount: row.submit_count || 0,
    ip: row.ip || '',
    ua: row.ua || '',
    resetAt: row.reset_at || null
  };
}

function saveSurvey(student, answers, meta) {
  const version = (meta && meta.version) || 2;
  const now = Date.now();
  const ip = String((meta && meta.ip) || '').slice(0, 64);
  const ua = String((meta && meta.ua) || '').slice(0, 200);
  const json = JSON.stringify(answers || {});
  const existing = queryOne('SELECT first_at FROM survey_v2 WHERE student = ? AND version = ?', [student, version]);
  if (existing) {
    exec(`UPDATE survey_v2 SET answers = ?, updated_at = ?, submit_count = submit_count + 1,
          ip = ?, ua = ? WHERE student = ? AND version = ?`,
      [json, now, ip, ua, student, version]);
  } else {
    exec(`INSERT INTO survey_v2 (student, version, answers, first_at, updated_at, submit_count, ip, ua)
          VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
      [student, version, json, now, now, ip, ua]);
  }
  save();
  return getSurvey(student, version);
}

function listSurveys(version) {
  return queryAll('SELECT * FROM survey_v2 WHERE version = ? ORDER BY updated_at DESC, student ASC', [version || 2])
    .map((row) => {
      let answers = {};
      try { answers = JSON.parse(row.answers || '{}') || {}; } catch (e) { answers = {}; }
      return {
        student: row.student,
        version: row.version,
        answers,
        firstAt: row.first_at || null,
        updatedAt: row.updated_at || null,
        submitCount: row.submit_count || 0,
        ip: row.ip || '',
        ua: row.ua || '',
        resetAt: row.reset_at || null
      };
    });
}

function resetSurvey(student, version) {
  const v = version || 2;
  const row = queryOne('SELECT student FROM survey_v2 WHERE student = ? AND version = ?', [student, v]);
  if (!row) return false;
  exec(`UPDATE survey_v2 SET answers = '{}', submit_count = 0, reset_at = ?, updated_at = ?
        WHERE student = ? AND version = ?`, [Date.now(), Date.now(), student, v]);
  save();
  return true;
}

// ===== 教材站页面浏览统计 =====
function getPageView(path) {
  const row = queryOne('SELECT path, views FROM page_views WHERE path = ?', [path]);
  const totalRow = queryOne('SELECT SUM(views) AS total FROM page_views');
  return {
    path,
    count: row ? (row.views || 0) : 0,
    total: totalRow ? (totalRow.total || 0) : 0
  };
}

function recordPageView(path) {
  const day = localDateString();
  exec(`INSERT INTO page_views (path, views, updated_at) VALUES (?, 1, datetime('now','localtime'))
        ON CONFLICT(path) DO UPDATE SET views = views + 1, updated_at = datetime('now','localtime')`, [path]);
  exec(`INSERT INTO page_views_daily (day, path, views) VALUES (?, ?, 1)
        ON CONFLICT(day, path) DO UPDATE SET views = views + 1`, [day, path]);
  scheduleSave(SAVE_DEBOUNCE_MS.pageView);
  return getPageView(path);
}

function listPageViews(limit) {
  return queryAll('SELECT path, views, updated_at FROM page_views ORDER BY views DESC, path ASC LIMIT ?',
    [limit || 100]);
}

function getPageViewDaily(days) {
  return queryAll('SELECT day, SUM(views) AS views FROM page_views_daily GROUP BY day ORDER BY day DESC LIMIT ?',
    [days || 14]);
}

module.exports = {
  init, save, flush, queryAll,
  findStudent, createStudent, deleteStudent, listStudents,
  findStudentByStudentId, updateStudentRoster, updateStudentProfile,
  updateStudentData, updateStudentStars, updateStudentMeta, updateStudentPassword, resetStudentPassword, resetStudent,
  getTeacherPassword, checkTeacherMustChangePassword, setTeacherPassword,
  createSession, validateSession, cleanupExpiredSessions, invalidateStudentSessions, updateSessionActivity,
  resetLabAssessment,
  resetLabStep,
  DEFAULT_PASSWORD, TEACHER_DEFAULT_PASSWORD, isDefaultPassword, hashPassword, verifyPassword, isHashed, validatePasswordStrength,
  recordLoginAudit, incrementLoginCount, awardAchievements, awardTeacherAchievements, markLoginAchNotified,
  addBugReport, listBugReports, deleteBugReport, recordLogin, loginAchievementIds, newlyAwardedLoginIds,
  // 工资 & 商城
  localDateString, salaryRate, calcStudentXP, getWallet, claimSalary, addInventory, consumeInventory, setCoins,
  // 星宇培训考核成绩
  addExamResult, findExamResultByName, findExamResultById, listExamResults, deleteExamResult,
  // 星宇培训考核学员名单
  addExamStudent, findExamStudent, listExamStudents, deleteExamStudent,
  // 星宇培训考核管理员
  getExamAdminPassword, setExamAdminPassword,
  // 星宇培训考核开关
  getExamOpen, setExamOpen,
  // 星宇培训考核名单开关
  getRosterEnabled, setRosterEnabled,
  // 星宇培训练习开关
  getPracticeOpen, setPracticeOpen,
  // 教材网页沙盒进度
  getLabProgress, saveLabProgress, listLabProgress, deleteLabProgress,
  // 教材沙盒云端工程
  getLabProject, saveLabProject,
  // 期末实操考试开放控制
  getLabExamAccess, setLabExamAccess,
  // 独立期末实操考试 attempt
  getLabExamAttempt, startLabExamAttempt, submitLabExamAttempt,
  markLabExamAttemptExpired, updateLabExamAttemptScore, resetLabExamAttempt,
  listLabExamAttempts, addLabExamAttemptLog,
  // 学生问卷
  getSurvey, saveSurvey, listSurveys, resetSurvey,
  // 教材站页面浏览
  getPageView, recordPageView, listPageViews, getPageViewDaily
};
