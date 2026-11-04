/**
 * sync-sit-patch.mjs —— 把**已打过**的补丁就地升级到 lib/patch.mjs 的最新实现
 *
 * 为什么需要它：applyPatches 的幂等判定只看 marker（产物里含 `[hermes 改造:<id>]` 就跳过），
 * 所以规则实现改了之后，重跑 patch / install **不会**更新已打过的产物 —— 它会走 skipped 分支。
 * 这个脚本负责那段「换实现」的活，不重启、不重装、不重新解包 65MB 插件。
 *
 * 边界怎么定：每个 job 给一对锚点
 *   start —— 产物里旧段落的**起点**（含）；优先认旧写法的特征串，其次认 next 首行，
 *            所以**脚本可以反复跑**（第二遍会找到自己上次写的那份，替换结果不变）。
 *   end   —— 旧段落的**结尾**（含），必须是 next 的最后一行。
 *            ⚠ 一开始写成"next 后面那句"是错的：anchor 自己就在 next 尾部，
 *            结果把同一个函数签名 / 同一段注释写了两遍，语法直接炸。
 * 替换公式：out = src[0, start) + next + src[end 之后, )
 *
 * 用法：
 *   node tools/sync-sit-patch.mjs --check   # 只报告一致性（退出码 0=全一致 / 1=有需同步的）
 *   node tools/sync-sit-patch.mjs --write   # 就地替换（自动备份 + 语法校验，语法不过不写盘）
 *   node tools/sync-sit-patch.mjs --write sit-events   # 只同步指定的 job
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ruleById } from '../lib/patch.mjs';

/**
 * must   —— 替换后必须出现的特征串（证明新实现真的进去了）
 * mustNot—— 替换后必须消失的特征串（证明旧实现真的没了）
 */
const JOBS = [
  {
    id: 'sit-read',
    // 旧写法与 next 首行是同一句（这条规则没换过函数名），start 用 marker 前缀即可
    start: ['/* [hermes 改造:sit-read]'],
    end: 'function readAnim(leaf$1) {',
    must: ['intervalMin: num(d.intervalMin, 45)', 'enabled: d.enabled !== false'],
  },
  {
    id: 'sit-events',
    start: ['/** [hermes 改造:sit-events]'],
    end: '/** 说话叶子 → 对应宠物播说话动画 + 气泡（碎碎念/命令气泡/对话回复三合一）。',
    must: ['s.sitState = st;'],
  },
  {
    id: 'sit-panel',
    start: ['/* [hermes 改造:sit-panel] 久坐面板：'],
    end: 'async function postAction(baseUrl, body) {',
    // 一轮轮攒下来的特征串都留着：哪个版本在跑都认得出来「这段是哪一代」
    must: ['该起来动一动了', '重新计时', '不站了', 'dismiss'],
  },
  {
    id: 'sit-menu',
    start: ['// [hermes 改造:sit-menu] 久坐提醒：设置入口'],
    end: 'const tree = tools.concat(S.buildMenuTree(this.animations));',
    must: ['静音 4 小时'],
  },
  {
    id: 'sit-css',
    start: ['/* [hermes 改造:sit-css] 久坐面板：'],
    end: '/* 配置错误提示（大声报错，不做静默兜底）：配置缺失/非法时显示，每 5s 自动重试 */',
    must: ['.dsh-pet-sit-btns.is-sub'],
  },
  {
    id: 'menu-quit',
    // 旧写法：还带着原生那一行「碎碎念」；新写法：以 marker 注释开头
    start: ["    tools.push(\n      { label: '碎碎念', action: 'whisper' },", '    // [hermes 改造:menu-quit]'],
    // ⚠ 这条的 end 用「退出桌宠」那行，不能用后面那句注释 ——
    //   `    );` 之前还有「重载配置」整项，边界放外面会把它一起吃掉。
    end: "      { label: '退出桌宠', action: 'quit' },",
    must: ["{ label: '对话', action: 'chat' }"],
    mustNot: ["{ label: '碎碎念', action: 'whisper' }"],
  },
];

const args = process.argv.slice(2);
const doWrite = args.includes('--write');
const only = args.filter((a) => !a.startsWith('--'));
if (!doWrite && !args.includes('--check')) {
  console.error('用法：node tools/sync-sit-patch.mjs --check | --write [jobId…]');
  process.exit(2);
}

/** 用 vm.compileFunction 做语法校验：它就是 CJS 的包装语义（允许顶层 return），
 *  而且不需要 spawn 外部进程 —— 受限沙箱里 `node --check` 会 EBUSY。 */
const syntaxError = (text, file) => {
  try {
    vm.compileFunction(text, [], { filename: file });
    return null;
  } catch (error) {
    return error;
  }
};

let dirty = 0;
let bad = 0;

for (const job of JOBS) {
  if (only.length && !only.includes(job.id)) continue;
  const rule = ruleById(job.id);
  if (!rule) {
    console.error(`[!!] ${job.id}：lib/patch.mjs 里找不到这条规则`);
    bad += 1;
    continue;
  }
  const file = rule.file;
  const next = rule.next;
  const rel = path.basename(file);
  if (!fs.existsSync(file)) {
    console.error(`[!!] ${job.id}：产物不存在 ${file}`);
    bad += 1;
    continue;
  }
  const src = fs.readFileSync(file, 'utf8');

  if (src.includes(next)) {
    console.log(`[ok] ${job.id} 已是最新（${rel}）`);
    continue;
  }

  // ---- 定边界 ----
  if (!next.endsWith(job.end)) {
    console.error(`[!!] ${job.id}：job.end 不是 next 的最后一行 —— 边界定义失效，先修这个脚本`);
    bad += 1;
    continue;
  }
  let i = -1;
  for (const s of job.start) {
    const k = src.indexOf(s);
    if (k >= 0) {
      i = k;
      break;
    }
  }
  // 从 start 之后找 end：命中位置 + 它的长度就是旧段落的**结尾**（end 属于旧段落，不是它的邻居）
  const k = i >= 0 ? src.indexOf(job.end, i + 1) : -1;
  const j = k >= 0 ? k + job.end.length : -1;
  if (i < 0 || j < 0) {
    console.error(`[!!] ${job.id}：认不出边界（start=${i >= 0} end=${j >= 0}）—— 上游可能改过这段，别硬替换`);
    bad += 1;
    continue;
  }

  const out = src.slice(0, i) + next + src.slice(j);

  // ---- 自验：新特征必须在位、旧特征必须消失、整块 next 必须逐字出现 ----
  const miss = (job.must || []).filter((m) => !out.includes(m));
  const left = (job.mustNot || []).filter((m) => out.includes(m));
  if (miss.length || left.length || !out.includes(next)) {
    console.error(
      `[!!] ${job.id}：自验失败，未写盘。缺 ${JSON.stringify(miss)} 残留 ${JSON.stringify(left)}` +
        (out.includes(next) ? '' : ' [+next 整块]'),
    );
    bad += 1;
    continue;
  }
  // 语法校验只对 .js 有意义：index.html / config.jsonc 本身不是 JS，
  // 拿 vm.compileFunction 去编 HTML 必然报 "Unexpected token '<'"（不是产物坏了）。
  const badSyntax = /\.js$/.test(file) ? syntaxError(out, file) : null;
  if (badSyntax) {
    console.error(`[!!] ${job.id}：语法校验失败，未写盘：${String(badSyntax.message || badSyntax)}`);
    bad += 1;
    continue;
  }

  dirty += 1;
  if (!doWrite) {
    console.log(`[需同步] ${job.id}（${rel}）旧段落 ${j - i} 字符 → 新实现 ${next.length} 字符`);
    continue;
  }
  const bak = `${file}.bak-${job.id}`;
  fs.copyFileSync(file, bak);
  fs.writeFileSync(file, out);
  console.log(
    `[已同步] ${job.id}（${rel}）${out.length - src.length >= 0 ? '+' : ''}${out.length - src.length} 字符，` +
      `备份 ${path.basename(bak)}，` +
      (/\.js$/.test(file) ? '语法校验通过' : '非 JS 文件（跳过 JS 语法校验）'),
  );
}

if (bad) {
  console.error(`\n${bad} 个 job 失败 —— 一个都没改（除非上面明确写了"已同步"）`);
  process.exit(2);
}
if (!doWrite && dirty) {
  console.error(`\n${dirty} 个 job 需要同步，加 --write 执行`);
  process.exit(1);
}
console.log(doWrite ? '\n全部同步完成' : '\n全部一致');
