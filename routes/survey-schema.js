/**
 * 学生问卷 v2 · 题目定义与校验
 *
 * 单一来源：前端 /api/survey/schema 拿这份定义渲染，后端 POST /api/survey 用同一份校验。
 * 题号即数据键；A1（学号后两位）按当前要求取消，未登录统一记匿名号。
 */

const VERSION = 2;

const STEPS = [
  { id: 's1', title: '像不像真机', keys: ['A2', 'B1', 'B2', 'B3', 'B4'] },
  { id: 's2', title: '提示与 AI', keys: ['C1', 'C2', 'C3', 'D1', 'D2', 'D3', 'D4', 'D5'] },
  { id: 's3', title: '学到了什么', keys: ['E1', 'E2', 'E3'] },
  { id: 's4', title: '总体评价', keys: ['F1', 'F2', 'F3', 'F4', 'G1', 'G2'] }
];

const AGREEMENT = ['完全不同意', '完全同意'];

const QUESTIONS = {
  A2: {
    type: 'single',
    text: '这学期沙盒任务你大概做了多少？',
    options: ['全部做完', '大部分', '一半左右', '只做了几个'],
    required: true
  },

  B1: { type: 'scale', text: '命令的输出结果和真机一致', min: 1, max: 5, anchors: AGREEMENT, required: true },
  B2: { type: 'scale', text: '报错信息和真机一致', min: 1, max: 5, anchors: AGREEMENT, required: true },
  B3: { type: 'scale', text: '我相信照着它去真机能做成', min: 1, max: 5, anchors: AGREEMENT, required: true },
  B4: { type: 'scale', text: '报错常让我分不清是操作错了还是系统错了', min: 1, max: 5, anchors: AGREEMENT, required: true, reverse: true },

  C1: {
    type: 'single',
    text: '任务卡的「看提示」按钮（用一次扣 3～8 分）你用过吗？',
    options: ['每次卡住都用', '用过一两次', '知道有但没用过', '没注意到'],
    required: true
  },
  C2: {
    type: 'single',
    text: '没用提示的主要原因是',
    options: ['自己摸索更快', '怕扣分', '直接把题截图问 AI 了', '提示写得不够具体', '其他'],
    required: true,
    showIf: { key: 'C1', in: ['知道有但没用过', '没注意到'] }
  },
  C3: {
    type: 'single',
    text: '「看提示扣分」这个规则合理吗',
    options: ['合理，能逼自己想', '不太合理，卡住时很需要', '无所谓'],
    required: true
  },

  D1: {
    type: 'single',
    text: '做沙盒任务时用 AI（DeepSeek/豆包/Kimi/ChatGPT 等）的频率',
    options: ['几乎每个任务都用', '一半左右', '偶尔', '从没用过'],
    required: true
  },
  D2: {
    type: 'single',
    text: '你通常怎么问',
    options: ['把题目截图发过去', '把要求文字复制过去', '试失败后问“为什么报错”', '直接问“该敲什么”'],
    required: true,
    showIf: { key: 'D1', notIn: ['从没用过'] }
  },
  D3: {
    type: 'single',
    text: 'AI 给的命令你通常',
    options: ['直接照着敲', '看懂了再敲', '敲完不对再问它', '参考思路自己另想办法'],
    required: true
  },
  D4: {
    type: 'single',
    text: '遇到过 AI 给出沙盒里不存在的命令或参数吗',
    options: ['经常', '偶尔', '没遇到', '没注意'],
    required: true
  },
  D5: {
    type: 'single',
    text: '如果考核时不允许用 AI，你觉得自己能完成同样任务吗',
    options: ['完全能', '大部分能', '只能完成一部分', '基本不能'],
    required: true
  },

  E1: {
    type: 'scale',
    text: '任务显示“已完成”时，你觉得自己掌握了多少',
    min: 1, max: 5,
    anchors: ['只是照着做完', '完全会了'],
    required: true
  },
  E2: {
    type: 'scale',
    text: '用 AI 帮你完成之后，你觉得自己学到东西了吗',
    min: 1, max: 5,
    anchors: ['基本没学到', '学到了不少'],
    required: true
  },
  E3: {
    type: 'multi',
    text: '哪类任务最需要老师当面讲',
    options: ['网络诊断', 'SSH 与权限', '防火墙 ufw', 'Docker 容器', 'Modbus 读写', 'MQTT 收发', '都还好'],
    required: true,
    min: 1
  },

  F1: { type: 'scale', text: '愿意在后续课程继续用它练习', min: 1, max: 5, anchors: AGREEMENT, required: true },
  F2: { type: 'scale', text: '会推荐给下一届同学', min: 1, max: 5, anchors: AGREEMENT, required: true },
  F3: { type: 'scale', text: '比起看老师演示，自己动手做一遍更有用', min: 1, max: 5, anchors: AGREEMENT, required: true },
  F4: {
    type: 'single',
    text: '对“实验课允许用 AI 辅助”的态度',
    options: ['应该允许，工作里也这么干', '允许但需注明哪些是 AI 帮的', '不应该，会变成抄答案', '说不清'],
    required: true
  },

  G1: {
    type: 'text',
    text: '你遇到过最“假”的地方是哪一步？当时发生了什么？',
    maxLength: 300,
    required: false
  },
  G2: {
    type: 'text',
    text: '用 AI 做实验，你觉得是真学会了还是只把任务过了？为什么？',
    maxLength: 300,
    required: false
  }
};

function isVisible(q, answers) {
  if (!q || !q.showIf) return true;
  const rule = q.showIf;
  const value = answers ? answers[rule.key] : undefined;
  if (Array.isArray(rule.in)) return rule.in.indexOf(value) !== -1;
  // 没答控制题时不显示依赖题；答了且不在排除集合里才显示
  if (Array.isArray(rule.notIn)) return value != null && value !== '' && rule.notIn.indexOf(value) === -1;
  return true;
}

function validate(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const clean = {};
  const errors = [];

  Object.keys(QUESTIONS).forEach((key) => {
    const q = QUESTIONS[key];
    if (!isVisible(q, input)) return;
    const v = input[key];
    const empty = v == null || v === '' || (Array.isArray(v) && v.length === 0);
    if (empty) {
      if (q.required) errors.push({ key, message: '这题还没填' });
      return;
    }

    if (q.type === 'single') {
      if (typeof v !== 'string' || q.options.indexOf(v) === -1) {
        errors.push({ key, message: '选项不在允许范围内' });
        return;
      }
      clean[key] = v;
      return;
    }

    if (q.type === 'scale') {
      const n = Number(v);
      if (!Number.isInteger(n) || n < q.min || n > q.max) {
        errors.push({ key, message: `请选择 ${q.min}～${q.max}` });
        return;
      }
      clean[key] = n;
      return;
    }

    if (q.type === 'multi') {
      if (!Array.isArray(v) || v.some((x) => q.options.indexOf(x) === -1)) {
        errors.push({ key, message: '选项不在允许范围内' });
        return;
      }
      const arr = Array.from(new Set(v));
      if (arr.length < (q.min || 1)) {
        errors.push({ key, message: '请至少选一项' });
        return;
      }
      clean[key] = arr;
      return;
    }

    if (q.type === 'text') {
      if (typeof v !== 'string') {
        errors.push({ key, message: '请填写文字' });
        return;
      }
      const s = v.trim().slice(0, q.maxLength || 300);
      if (s) clean[key] = s;
      else if (q.required) errors.push({ key, message: '这题还没填' });
    }
  });

  return { ok: errors.length === 0, answers: clean, errors };
}

function publicSchema() {
  return { version: VERSION, steps: STEPS, questions: QUESTIONS };
}

module.exports = { VERSION, STEPS, QUESTIONS, isVisible, validate, publicSchema };
