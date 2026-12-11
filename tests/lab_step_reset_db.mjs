import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const db = require('../db');

const stamp = Date.now();
const name = 'step_db_test_' + stamp;
const empty = 'step_db_empty_' + stamp;
let pass = 0, fail = 0;
function check(n, ok, detail) {
  if (ok) { pass++; console.log('PASS  ' + n); }
  else { fail++; console.log('FAIL  ' + n + (detail ? ' → ' + JSON.stringify(detail) : '')); }
}

await db.init();
try {
  await db.createStudent(name);
  await db.createStudent(empty);
  const at = Date.now();
  db.saveLabProgress(name, 'all', {
    done: { 'win-ipconfig': 1, 'ubuntu-ipaddr': 1 },
    doneAt: { 'win-ipconfig': at, 'ubuntu-ipaddr': at + 1 },
    total: 67,
    startedAt: at,
    meta: {
      hints: { 'win-ipconfig': 1, 'ubuntu-ipaddr': 1 },
      scores: { 'win-ipconfig': 80, 'ubuntu-ipaddr': 70 },
      hintsUsed: { 'win-ipconfig': 1, 'ubuntu-ipaddr': 2 },
      assessMs: { 'win-ipconfig': 123, 'ubuntu-ipaddr': 456 },
      assessItems: {
        'win-ipconfig': { at, score: 80, items: [{ id: 'c1', ok: true }] },
        'ubuntu-ipaddr': { at: at + 1, score: 70, items: [{ id: 'c1', ok: true }] }
      }
    }
  }, null);

  const r = db.resetLabStep(name, 'all', 'win-ipconfig');
  const m = (r && r.meta) || {};
  check('只清目标步骤 done/doneAt', r && !r.done['win-ipconfig'] && !r.doneAt['win-ipconfig'] && r.done['ubuntu-ipaddr'] === 1, r);
  check('清 scores/hintsUsed/assessMs/assessItems', m.scores && !m.scores['win-ipconfig'] && m.scores['ubuntu-ipaddr'] === 70 &&
    m.hintsUsed && !m.hintsUsed['win-ipconfig'] && m.hintsUsed['ubuntu-ipaddr'] === 2 &&
    m.assessMs && !m.assessMs['win-ipconfig'] && m.assessMs['ubuntu-ipaddr'] === 456 &&
    m.assessItems && !m.assessItems['win-ipconfig'] && m.assessItems['ubuntu-ipaddr'], m);
  check('清 meta.hints', m.hints && !m.hints['win-ipconfig'] && m.hints['ubuntu-ipaddr'] === 1, m.hints);
  check('写 stepResetAt', m.stepResetAt && m.stepResetAt['win-ipconfig'] > 0, m.stepResetAt);
  check('done_count 更新', r.doneCount === 1, r.doneCount);

  const tomb = m.stepResetAt['win-ipconfig'];
  await new Promise((resolve) => setTimeout(resolve, 20));
  const r2 = db.resetLabStep(name, 'all', 'win-ipconfig');
  check('重复重置幂等，墓碑更新', r2 && r2.doneCount === 1 && r2.meta.stepResetAt['win-ipconfig'] > tomb, r2 && r2.meta.stepResetAt);

  const e = db.resetLabStep(empty, 'all', 'win-ipconfig');
  check('无进度记录创建墓碑行', e && e.doneCount === 0 && e.meta.stepResetAt && e.meta.stepResetAt['win-ipconfig'] > 0, e);
  const e2 = db.resetLabStep(empty, 'all', 'win-ipconfig');
  check('无进度重复重置幂等', e2 && e2.doneCount === 0 && e2.meta.stepResetAt['win-ipconfig'] >= e.meta.stepResetAt['win-ipconfig'], e2 && e2.meta.stepResetAt);

  console.log('\n结果：' + pass + ' passed, ' + fail + ' failed');
} finally {
  db.deleteStudent(name);
  db.deleteStudent(empty);
}
process.exit(fail ? 1 : 0);
