/**
 * test-sit.mjs —— 久坐状态机的单元测试（假时钟，不用等 45 分钟）
 *
 * 为什么必须有：这套东西全靠时间推进，真机验一轮要 50 分钟起。
 * 假时钟把整条状态机在毫秒内跑完，而且能造出真机很难复现的场景（休眠 2 小时）。
 *
 * ⚠ 两个不同的"推进"要分清，混用会得到假结果：
 *   step()/runMin() → 按**真实节奏**每 30 秒一拍（宿主就是这样跑的）
 *   jump(ms)        → 一次跨很久，**专门用来造休眠/冻结**（会触发 SLEEP_GAP_MS 兜底）
 *   第一版测试就是拿 runMin 的活去干 jump，44 分钟一次跳完被当成"睡了一觉"，
 *   于是 5 个用例假失败 —— 错在测试，不在被测代码。
 *
 * 跑：node tools/test-sit.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSitTracker, normalizeConfig, SLEEP_GAP_MS } from '../lib/sit.mjs';

const MIN = 60_000;
const TICK = 30_000; // 宿主真实 tick 间隔
const T0 = 1_760_000_000_000; // 假时钟固定起点（用例里要造「很久以前」时用它做基准）

/**
 * 所有用例的临时目录都建在这个根下，跑完统一删。
 * ⚠ 以前是每个用例各自 mkdtemp 且从不清理 —— 跑了几轮就在 %TEMP% 里堆了几百个 sit-test-*。
 * 测试也得讲卫生，否则"跑一遍测试"本身变成垃圾制造机。
 */
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sit-tests-'));
process.on('exit', () => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {
    /* 删不掉就算了，别让清理把测试结果搞成失败 */
  }
});
const tmpDir = (prefix) => fs.mkdtempSync(path.join(TMP_ROOT, prefix));

/** 建一个用假时钟 + 临时文件的 tracker */
function makeTracker(saved) {
  const dir = tmpDir('case-');
  const file = path.join(dir, 'pet-sit.json');
  const logFile = path.join(dir, 'pet-sit-log.jsonl'); // ⚠ 必须指到临时目录，否则会写进真实 user/
  if (saved) fs.writeFileSync(file, JSON.stringify(saved));
  let clock = T0; // 任意固定起点
  const sit = createSitTracker({ file, logFile, now: () => clock, log: () => {} });

  /** 读落盘记录（一行一个对象） */
  const readLog = () => {
    if (!fs.existsSync(logFile)) return [];
    return fs
      .readFileSync(logFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  };

  /** 一拍（30 秒），按真实节奏 */
  const step = () => {
    clock += TICK;
    return sit.tick();
  };
  /** 连续走 n 分钟（按 30 秒一拍），返回最后一次 tick 结果 */
  const runMin = (min) => {
    const n = Math.max(1, Math.round((min * MIN) / TICK));
    let last = null;
    for (let i = 0; i < n; i++) last = step();
    return last;
  };
  /** 一次跨很久 —— 只用来造休眠/冻结 */
  const jump = (ms) => {
    clock += ms;
    return sit.tick();
  };
  /** 走 n 分钟，但返回期间**第一次出现事件**的那一拍（没事件则返回 null） */
  const runUntilEvent = (min) => {
    const n = Math.max(1, Math.round((min * MIN) / TICK));
    for (let i = 0; i < n; i++) {
      const r = step();
      if (r.changed || r.event) return r;
    }
    return null;
  };

  return { sit, step, runMin, jump, runUntilEvent, at: () => clock, file, logFile, readLog };
}

test('首次启动不立刻提醒（从"现在"开始算）', () => {
  const { sit } = makeTracker();
  const s = sit.status();
  assert.equal(s.phase, 'idle');
  assert.equal(s.sitMinutes, 0);
  assert.equal(s.intervalMin, 45);
  assert.equal(s.standMin, 5);
});

test('坐满 45 分钟 → 提醒（不多不少）', () => {
  const { sit, step, runMin, runUntilEvent } = makeTracker();
  step();
  runMin(44);
  assert.equal(sit.status().phase, 'idle');
  assert.equal(sit.status().sitMinutes, 44);
  const r = runUntilEvent(2); // 第 45 分钟到位
  assert.equal(r.phase, 'remind');
  assert.equal(r.event, 'remind');
});

test('提醒不会自己消（必须点击确认）', () => {
  const { sit, step, runMin } = makeTracker();
  step();
  runMin(46);
  assert.equal(sit.status().phase, 'remind');
  // 再坐 3 小时（按真实节奏一拍一拍走）仍然停在 remind
  for (let i = 0; i < 360; i++) step();
  assert.equal(sit.status().phase, 'remind');
});

test('点「开始呼吸」→ 站立计时开始，并要求打开呼吸页', () => {
  const { sit, step, runMin } = makeTracker();
  step();
  runMin(46);
  const out = sit.action('breathe');
  assert.equal(out.ok, true);
  assert.equal(out.phase, 'standing');
  assert.equal(out.openBreathe, true);
  assert.match(out.breatheUrl, /127\.0\.0\.1:8787/);
  assert.equal(sit.status().standLeftSec, 5 * 60);
});

test('站立满 5 分钟 → done → 下一拍重新开始', () => {
  const { sit, step, runMin, runUntilEvent } = makeTracker();
  step();
  runMin(46);
  sit.action('stood');
  // 4 分半：还在站
  for (let i = 0; i < 9; i++) step();
  assert.equal(sit.status().phase, 'standing');
  // 站满 5 分钟
  const done = runUntilEvent(1);
  assert.equal(done.phase, 'done');
  assert.equal(done.event, 'stand-done');
  // 下一拍收尾，重新开始计时
  const restart = step();
  assert.equal(restart.phase, 'idle');
  assert.equal(restart.event, 'restart');
  assert.equal(sit.status().sitMinutes, 0);
});

test('点「稍后 10 分钟」→ 10 分钟后再次提醒', () => {
  const { sit, step, runMin, runUntilEvent } = makeTracker();
  step();
  runMin(46);
  assert.equal(sit.status().phase, 'remind');
  sit.action('snooze');
  assert.equal(sit.status().phase, 'idle');
  // 9 分钟内不提醒
  assert.equal(runUntilEvent(9), null);
  // 第 10 分钟到位 → 提醒
  const r = runUntilEvent(2);
  assert.equal(r.phase, 'remind');
});

test('静音期间不计时；解除后从 0 开始（不会说"你坐了 2 小时"）', () => {
  const { sit, step, runMin } = makeTracker();
  step();
  runMin(20);
  const m = sit.action('mute', { min: 120 });
  assert.ok(m.mutedUntil > 0);
  // 静音 2 小时（按真实节奏），期间绝不提醒
  for (let i = 0; i < 240; i++) assert.notEqual(step().phase, 'remind');
  assert.equal(sit.status().phase, 'idle');
  assert.equal(sit.status().sitMinutes, 0);
  // 手动解除 → 重新从 0 开始
  sit.action('unmute');
  assert.equal(sit.status().sitMinutes, 0);
  assert.equal(sit.status().phase, 'idle');
});

test('填过的静音时长会被记住（下次打开预填的是上次那个数）', () => {
  const { sit, step } = makeTracker();
  step();
  assert.equal(sit.status().muteMin, 120); // 默认 2 小时
  sit.action('mute', { min: 37 });
  assert.equal(sit.status().muteMin, 37);
  sit.action('unmute');
  // 取消静音不该把「上次填的数」一起清掉 —— 清掉就等于每次都回到 2 小时
  assert.equal(sit.status().muteMin, 37);
});

test('关掉开关 → 完全不计时', () => {
  const { sit, step } = makeTracker();
  sit.configure({ enabled: false });
  step();
  for (let i = 0; i < 240; i++) step(); // 2 小时
  assert.equal(sit.status().phase, 'idle');
  assert.equal(sit.status().sitMinutes, 0);
});

test('休眠兜底：心跳断 2 小时 → 归零，且不说"坐了 2 小时"', () => {
  const { sit, step, runMin, jump } = makeTracker();
  step();
  runMin(10);
  // 模拟机器睡了 2 小时：一次 tick 跨了 2 小时（这才是 jump 的用途）
  const r = jump(120 * MIN);
  assert.equal(r.event, 'reset-after-sleep');
  assert.equal(r.phase, 'idle');
  assert.equal(sit.status().sitMinutes, 0);
  // 之后照常：再坐满 45 分钟才提醒
  runMin(44);
  assert.equal(sit.status().phase, 'idle');
  assert.equal(runMin(1).phase, 'remind');
});

test('心跳刚好没超阈值时不算休眠', () => {
  const { sit, step, jump } = makeTracker();
  step();
  const r = jump(SLEEP_GAP_MS); // 正好等于阈值，不触发（判定用的是 >）
  assert.notEqual(r.event, 'reset-after-sleep');
  assert.equal(sit.status().phase, 'idle');
});

test('改间隔会重新计时，不会"改完立刻弹"', () => {
  const { sit, step, runMin } = makeTracker();
  step();
  runMin(44);
  sit.configure({ intervalMin: 30 });
  assert.equal(sit.status().phase, 'idle');
  assert.equal(sit.status().sitMinutes, 0);
  assert.equal(sit.status().intervalMin, 30);
});

test('配置越界收敛到边界值', () => {
  const c = normalizeConfig({ intervalMin: 1, standMin: 999, snoozeMin: 0, muteMin: 1 });
  assert.equal(c.intervalMin, 5); // 下界
  assert.equal(c.standMin, 60); // 上界
  assert.equal(c.snoozeMin, 1);
  assert.equal(c.muteMin, 5);
  const d = normalizeConfig({ intervalMin: 'abc' });
  assert.equal(d.intervalMin, 45); // 非法值走默认
});

test('重启后状态从磁盘恢复（不会一重启就归零）', () => {
  const { sit, step, runMin, file, logFile, at } = makeTracker();
  step();
  runMin(30);
  assert.equal(sit.status().sitMinutes, 30);

  // 换一个实例（等价于宿主重启），时钟接着走
  // ⚠ 这里必须是**可变的** clock，闭包里直接塞常量的话时钟永远不动，测出来是假绿
  let clock = at();
  const b = createSitTracker({ file, logFile, now: () => clock, log: () => {} });
  assert.equal(b.status().sitMinutes, 30);

  // 再走 15 分钟（按真实节奏）就满 45 → 提醒
  let last = null;
  for (let i = 0; i < 30; i++) {
    clock += TICK;
    last = b.tick();
  }
  assert.equal(last.phase, 'remind');
});

test('未知动作返回失败，不改状态', () => {
  const { sit } = makeTracker();
  const r = sit.action('nonsense');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unknown-action');
  assert.equal(sit.status().phase, 'idle');
});

// ─────────────────────────────────────────────────────────────
// 起身记录落盘（pet-sit-log.jsonl）—— 数据链的源头
// ─────────────────────────────────────────────────────────────

test('起身 → 落一行；起身之前一行都没有', () => {
  const { sit, runMin, readLog } = makeTracker();
  runMin(52); // 第 45 分钟会提醒，但不去点它 —— 提醒本身不该产生记录
  assert.equal(readLog().length, 0);

  const out = sit.action('stood');
  assert.equal(out.logged.sitMin, 52);

  const log = readLog();
  assert.equal(log.length, 1);
  const r = log[0];
  assert.equal(r.end, 'stood');
  assert.equal(r.sitMin, 52);
  assert.equal(r.standMin, 5);
  assert.equal(r.breathe, false);
  // 格式要能跟 days.json / checkins.jsonl 直接 join
  assert.match(r.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(r.sitStart, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  assert.equal(r.date, r.endAt.slice(0, 10));
});

test('点两次「我已站起」只记一行（防重复）', () => {
  const { sit, runMin, readLog } = makeTracker();
  runMin(50);
  sit.action('stood');
  const second = sit.action('stood'); // 手抖 / 面板重发
  assert.equal(second.logged, null);
  assert.equal(readLog().length, 1);
});

test('用呼吸起身 → breathe:true（语义是"用了呼吸"，不是"做完了"）', () => {
  const { sit, runMin, readLog } = makeTracker();
  runMin(50);
  const out = sit.action('breathe');
  assert.equal(out.openBreathe, true);
  assert.equal(readLog()[0].breathe, true);
});

test('「稍后」不产生孤立记录，且不会偷走真实时长（只推迟提醒）', () => {
  const { sit, runMin, readLog } = makeTracker();
  runMin(46);
  assert.equal(sit.status().phase, 'remind');
  sit.action('snooze');
  assert.equal(readLog().length, 0); // 人没离开椅子，这一坐还没结束
  assert.equal(sit.status().sitMinutes, 46); // 时长照实累计，不因为推迟而缩水

  // 再坐 10 分钟才起身 → 一条完整记录，覆盖从最初坐下到现在的 56 分钟
  runMin(10);
  sit.action('stood');
  const log = readLog();
  assert.equal(log.length, 1);
  assert.equal(log[0].end, 'stood');
  assert.equal(log[0].sitMin, 56);
  assert.equal(log[0].snoozeCount, 1); // 「被提醒了却推迟过一次」这个事实留下了
});

test('静音 / 关功能也会结掉当前这一段（别让刚坐的两小时凭空消失）', () => {
  const a = makeTracker();
  a.runMin(70);
  a.sit.action('mute', { min: 60 });
  assert.equal(a.readLog()[0].end, 'mute');
  assert.equal(a.readLog()[0].sitMin, 70);

  const b = makeTracker();
  b.runMin(30);
  b.sit.configure({ enabled: false });
  assert.equal(b.readLog()[0].end, 'reset');
  assert.equal(b.readLog()[0].sitMin, 30);
});

test('休眠兜底也落盘：坐着合盖睡着，也是一次真实的久坐', () => {
  const { sit, runMin, jump, readLog } = makeTracker();
  runMin(80);
  const r = jump(120 * MIN); // 睡了 2 小时
  assert.equal(r.event, 'reset-after-sleep');

  const log = readLog();
  assert.equal(log.length, 1);
  assert.equal(log[0].end, 'sleep');
  assert.equal(log[0].sitMin, 80); // 记的是"睡之前坐了 80 分钟"，不是 200

  // 醒来后是新的一段，不会重复记
  runMin(5);
  assert.equal(readLog().length, 1);
});

test('坐不满 1 分钟不记（点错按钮不该进历史）', () => {
  const { sit, runMin, readLog } = makeTracker();
  runMin(0.5); // 30 秒
  const out = sit.action('stood');
  assert.equal(out.logged, null);
  assert.equal(readLog().length, 0);
});

test('跨午夜起身 → date 记在本地日期，不是 UTC', () => {
  const dir = tmpDir('tz-');
  const logFile = path.join(dir, 'l.jsonl');
  let clock = new Date(2026, 10, 3, 23, 30, 0).getTime(); // 本地 11-03 23:30
  const sit = createSitTracker({
    file: path.join(dir, 's.json'),
    logFile,
    now: () => clock,
    log: () => {},
  });
  for (let i = 0; i < 80; i++) {
    clock += TICK;
    sit.tick();
  } // 走 40 分钟 → 本地 11-04 00:10（中途 00:00 那拍会因跨天先归零）
  sit.action('stood');

  const rows = fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  // 跨天归零之后：第 1 行是"跨天结段"，第 2 行才是她真的起身
  assert.equal(rows.length, 2);
  assert.equal(rows[0].end, 'overnight');
  assert.equal(rows[0].date, '2026-11-04'); // 结束那天（本地）
  assert.equal(rows[0].sitStart.slice(0, 10), '2026-11-03'); // 起点在昨天
  assert.equal(rows[1].end, 'stood');
  assert.equal(rows[1].date, '2026-11-04');
  assert.equal(rows[1].sitStart.slice(0, 10), '2026-11-04'); // 新段从零点后起算
  // 对照：用 toISOString() 会得到 UTC 的 11-03，跟 date 对不上 —— 这条断言就是防它回归
  const offsetMin = -new Date(clock).getTimezoneOffset();
  if (offsetMin !== 0) assert.notEqual(new Date(clock).toISOString().slice(0, 10), rows[0].date);
});

test('进程隔了三天才起来 → 不认那段陈旧计时（否则会记 4320 分钟）', () => {
  const { sit } = makeTracker({
    sitStartAt: T0 - 3 * 24 * 60 * MIN, // 三天前
    lastTickAt: T0 - 3 * 24 * 60 * MIN,
  });
  assert.equal(sit.status().sitMinutes, 0); // 从现在重新算
  assert.equal(sit.status().phase, 'idle');
});

// ---------------------------------------------------------------------------
// 菜单：手动「试一下提醒」/ 改配置（右键「久坐提醒」子菜单走的就是这两条）
// ---------------------------------------------------------------------------

test('「现在试一下提醒」不必等满 45 分钟，且不落盘（她只是在看面板长什么样）', () => {
  const { sit, runMin, readLog } = makeTracker();
  runMin(12); // 只坐了 12 分钟
  const out = sit.action('remind-now');
  assert.equal(out.ok, true);
  assert.equal(sit.status().phase, 'remind');
  // 面板上的「坐了 N 分钟」必须还是真话，不能因为"手动触发"就归零或凑成 45
  assert.equal(sit.status().sitMinutes, 12);
  assert.equal(readLog().length, 0); // 没起身，不该有记录
});

test('关掉久坐提醒之后，「现在试一下提醒」不再生效（免得关了还弹）', () => {
  const { sit } = makeTracker();
  sit.configure({ enabled: false });
  const out = sit.action('remind-now');
  assert.equal(out.ok, false);
  assert.equal(out.reason, 'disabled');
  assert.equal(sit.status().phase, 'idle');
});

test('改间隔 → 重新计时（改完不能立刻弹，那会像 bug）', () => {
  const { sit, runMin } = makeTracker();
  runMin(40); // 按 45 分钟算，还差 5 分钟
  sit.configure({ intervalMin: 30 }); // 改成 30 —— 若沿用旧起点，下一拍立刻提醒
  assert.equal(sit.status().sitMinutes, 0); // 从现在重新算
  assert.equal(sit.status().intervalMin, 30);
  for (let i = 0; i < 20; i++) sit.tick(); // 走 10 分钟：30 分钟的间隔还没到
  assert.equal(sit.status().phase, 'idle');
});

test('关闭久坐提醒时，正在坐的这一段会被如实结掉（不是凭空消失）', () => {
  const { sit, runMin, readLog } = makeTracker();
  runMin(50);
  sit.configure({ enabled: false });
  const rows = readLog();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].end, 'reset');
  assert.equal(rows[0].sitMin, 50);
});

// ---------------------------------------------------------------------------
// 面板第二行：重新计时 / 不站了 / 人不在的兜底（2026-11-04）
// ---------------------------------------------------------------------------

test('「不站了」：面板关掉、这段继续累计、过一整个间隔再提（不落盘）', () => {
  const { sit, runMin, runUntilEvent, readLog } = makeTracker();
  runMin(46); // 坐满，进了 remind
  assert.equal(sit.status().phase, 'remind');
  const out = sit.action('dismiss');
  assert.equal(out.ok, true);
  assert.equal(sit.status().phase, 'idle');
  // 人还在椅子上，没有"起身"这个事实 —— 落了盘就是编造记录
  assert.equal(readLog().length, 0);
  // 再过 44 分钟还不该提（dismiss 之后要满一整个 intervalMin）
  runMin(44);
  assert.equal(sit.status().phase, 'idle');
  // 再走到第 45 分钟，才重新提醒（"不站了"≠关掉，只是把追问推后一个整间隔）
  const r = runUntilEvent(3);
  assert.equal(r.event, 'remind');
  // 累计时长没有清零 —— 这才叫"这段继续"
  assert.ok(sit.status().sitMinutes >= 90, '「不站了」不该重置累计时长，实际 ' + sit.status().sitMinutes);
});

test('「重新计时」：结掉这段 + 从现在重算（和「不站了」的区别就在这里）', () => {
  const { sit, runMin, readLog } = makeTracker();
  runMin(46);
  const out = sit.action('reset');
  assert.equal(out.ok, true);
  assert.equal(sit.status().sitMinutes, 0); // 清零了
  const rows = readLog();
  assert.equal(rows.length, 1); // 结段落盘
  assert.equal(rows[0].end, 'reset');
  assert.equal(rows[0].sitMin, 46);
});

test('跨天归零：电脑整夜开着也不会记成 16 小时', () => {
  const dir = tmpDir('overnight-');
  const logFile = path.join(dir, 'l.jsonl');
  // 本地 11-03 23:30 坐下
  let clock = new Date(2026, 10, 3, 23, 30, 0).getTime();
  const sit = createSitTracker({
    file: path.join(dir, 's.json'),
    logFile,
    now: () => clock,
    log: () => {},
  });
  // 按真实节奏走 50 分钟 → 跨到 11-04 00:20（中途 00:00 那拍触发归零）
  for (let i = 0; i < 100; i++) {
    clock += TICK;
    sit.tick();
  }
  const rows = fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].end, 'overnight');
  assert.equal(rows[0].date, '2026-11-04'); // 结束在第二天
  assert.equal(rows[0].sitStart.slice(0, 10), '2026-11-03'); // 起点在昨天
  assert.ok(rows[0].sitMin <= 50, '跨天那段最多记到零点，实际 ' + rows[0].sitMin);
  // 归零之后从零点附近重新算，不会顶着 50 分钟继续涨
  assert.ok(sit.status().sitMinutes <= 21, '归零后应重新累计，实际 ' + sit.status().sitMinutes);
});

test('提醒后 2 小时没人理 → 按「人不在」结段，sitMin 记到提醒那一刻（不是 2 小时后）', () => {
  const { sit, runMin, readLog } = makeTracker();
  runMin(46); // 坐满 45 分左右进入提醒
  assert.equal(sit.status().phase, 'remind');
  // 之后完全没人点，机器也没休眠（每 30 秒一拍，心跳不断）
  runMin(130); // 又过了约 130 分钟
  const rows = readLog();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].end, 'away');
  assert.ok(rows[0].sitMin <= 50, '只该记到提醒那一刻，实际 ' + rows[0].sitMin);
  // 归零，不再顶着「坐了 176 分钟」挂着。
  // 注意归零之后会继续累计（从"人不在"那一刻重新算到测试结束，约 11 分钟），
  // 所以这里断言的是"明显小于 130"，不是"等于 0"。
  assert.equal(sit.status().phase, 'idle');
  assert.ok(sit.status().sitMinutes < 20, '还是 ' + sit.status().sitMinutes);
});

test('2 小时兜底只在提醒态生效：正常坐着不会被误判成人不在', () => {
  const { sit, runMin } = makeTracker();
  sit.configure({ intervalMin: 240 }); // 间隔调到 4 小时，期间不会有提醒
  runMin(150); // 连续坐 2.5 小时，但没有提醒在等人点
  assert.equal(sit.status().phase, 'idle');
  assert.equal(sit.status().sitMinutes, 150); // 老老实实累计，没被"人不在"截断
});
