import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import { execFileSync, spawn } from 'child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'db-coalesce-test-'));
let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (detail !== undefined ? ' → ' + JSON.stringify(detail) : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 准备临时 db.js 环境（不触碰 worktree data/game.db）
fs.copyFileSync(path.join(ROOT, 'db.js'), path.join(tmp, 'db.js'));
fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(tmp, 'node_modules'), 'dir');
fs.mkdirSync(path.join(tmp, 'data'));

const origWriteFileSync = fs.writeFileSync;
let writeCount = 0;
fs.writeFileSync = function (file, data, ...rest) {
  if (String(file).endsWith('game.db.tmp')) writeCount += 1;
  return origWriteFileSync.call(fs, file, data, ...rest);
};

const requireTmp = createRequire(path.join(tmp, 'noop.js'));
const db = requireTmp(path.join(tmp, 'db.js'));
await db.init();
writeCount = 0;

function freshRead(snippet) {
  const out = execFileSync(process.execPath, ['-e', snippet], { cwd: tmp, encoding: 'utf8' });
  // 子进程 init 会打印？不会，仅返回最后一行 JSON
  return JSON.parse(out.trim().split('\n').pop());
}

try {
  // 1) 页面浏览 50 次突发：仅 1 次合并写盘，内存立即读到最新值
  writeCount = 0;
  let last = null;
  for (let i = 0; i < 50; i++) last = db.recordPageView('/textbook/coalesce/page/');
  const immediate = db.getPageView('/textbook/coalesce/page/');
  check('页面浏览 50 次突发：内存立即累计到 50', last.count === 50 && immediate.count === 50, { last, immediate });
  check('页面浏览 50 次突发：延迟期间不写盘（writeCount=0）', writeCount === 0, writeCount);
  await sleep(150);
  check('页面浏览 150ms 内仍合并（不写盘）', writeCount === 0, writeCount);
  const flushed = db.flush();
  check('flush 后页面浏览仅 1 次全库写盘', flushed === true && writeCount === 1, { flushed, writeCount });
  const diskViews = freshRead("const db=require('./db.js');db.init().then(()=>{console.log(JSON.stringify({v:db.getPageView('/textbook/coalesce/page/')}));});");
  check('新实例从磁盘读回页面浏览计数 50', diskViews.v.count === 50, diskViews);

  // 2) 沙盒进度写入合并（500ms）且内存查询立即最新
  writeCount = 0;
  const now = Date.now();
  for (let i = 0; i < 20; i++) {
    db.saveLabProgress('coalesce_student', 'all', {
      done: { 'coalesce-step': 1 },
      doneAt: { 'coalesce-step': now },
      total: 1,
      startedAt: now,
      meta: { scores: { 'coalesce-step': 40 + i } }
    }, { ip: '127.0.0.1', ua: 'test' });
  }
  const pImm = db.getLabProgress('coalesce_student', 'all');
  check('进度 20 次连续保存：内存立即最新且不立即写盘',
    writeCount === 0 && pImm && pImm.done['coalesce-step'] === 1 &&
    pImm.meta.scores['coalesce-step'] === 59, { writeCount, pImm });
  await sleep(650);
  check('进度 650ms 后合并为 1 次全库写盘', writeCount === 1, writeCount);

  // 3) 云端工程写入合并
  writeCount = 0;
  for (let i = 0; i < 20; i++) {
    db.saveLabProject('coalesce_student', 'plc', { version: i, project: { name: 'demo' } });
  }
  const projImm = db.getLabProject('coalesce_student', 'plc');
  check('工程 20 次保存：内存立即最新且不立即写盘',
    writeCount === 0 && projImm && projImm.project && projImm.project.name === 'demo', { writeCount, projImm });
  await sleep(650);
  check('工程 650ms 后合并为 1 次全库写盘', writeCount === 1, writeCount);

  // 4) 低频关键写入立即落盘（并合并 flush 已脏数据）
  writeCount = 0;
  db.recordPageView('/textbook/coalesce/critical/');
  db.addBugReport('tester', 'loc', 'critical write flush');
  check('关键写入（addBugReport）立即同步写盘并顺带 flush dirty',
    writeCount === 1, writeCount);
  await sleep(100);
  check('关键写入后不再重复延迟写盘', writeCount === 1, writeCount);

  // 5) 进程自然 exit 前 flush（unref 定时器不阻塞退出）
  const exitOut = execFileSync(process.execPath, ['-e', `
    const db = require('./db.js');
    (async () => {
      await db.init();
      for (let i = 0; i < 10; i++) db.recordPageView('/textbook/coalesce/exit/');
      console.log('EXIT_CHILD_DONE');
    })();
  `], { cwd: tmp, encoding: 'utf8' });
  check('自然退出子进程正常结束', exitOut.includes('EXIT_CHILD_DONE'), exitOut);
  const diskExit = freshRead("const db=require('./db.js');db.init().then(()=>{console.log(JSON.stringify({v:db.getPageView('/textbook/coalesce/exit/'),p:db.getLabProgress('coalesce_student','all'),proj:db.getLabProject('coalesce_student','plc')}));});");
  check('进程 exit 前 flush：磁盘读回页面浏览=10 / 进度 / 工程数据',
    diskExit.v.count === 10 && diskExit.p.done['coalesce-step'] === 1 &&
    diskExit.p.meta.scores['coalesce-step'] === 59 &&
    diskExit.proj && diskExit.proj.project && diskExit.proj.project.name === 'demo',
    { v: diskExit.v, p: diskExit.p, proj: diskExit.proj });

  // 6) SIGTERM 优雅退出前 flush
  const child = spawn(process.execPath, ['-e', `
    const db = require('./db.js');
    (async () => {
      await db.init();
      for (let i = 0; i < 5; i++) db.recordPageView('/textbook/coalesce/sigterm/');
      console.log('SIGTERM_CHILD_READY');
      setInterval(() => {}, 1000);
    })();
  `], { cwd: tmp, stdio: ['ignore', 'pipe', 'pipe'] });
  let sigOut = '';
  child.stdout.on('data', (d) => { sigOut += d.toString(); });
  const sigExit = await new Promise((resolve) => {
    let sent = false;
    child.stdout.on('data', () => {
      if (!sent && sigOut.includes('SIGTERM_CHILD_READY')) {
        sent = true;
        child.kill('SIGTERM');
      }
    });
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  check('SIGTERM 子进程退出（code=143）', sigExit.code === 143 && sigOut.includes('SIGTERM_CHILD_READY'), { sigExit, sigOut });
  const diskSig = freshRead("const db=require('./db.js');db.init().then(()=>{console.log(JSON.stringify({v:db.getPageView('/textbook/coalesce/sigterm/')}));});");
  check('SIGTERM 退出前 flush：磁盘读回页面浏览=5', diskSig.v.count === 5, diskSig);

  console.log('\n结果：' + pass + ' passed, ' + fail + ' failed');
} finally {
  fs.writeFileSync = origWriteFileSync;
  try { db.flush(); } catch (e) {}
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(fail ? 1 : 0);
