/**
 * sit.mjs —— 久坐提醒：计时 / 状态机 / 配置持久化（纯逻辑，可单测）
 *
 * 为什么单独一个文件：宿主本来已经够长，久坐这套东西是「有状态 + 有时间」的，
 * 掺进 host.mjs 就只能靠真机跑一遍才知道对不对。抽出来之后 `tools/test-sit.mjs`
 * 可以注入假时钟、把整条状态机跑完，不用等 45 分钟。
 *
 * 状态机（phase）：
 *
 *   idle ──连续坐满 intervalMin──▶ remind ──点「开始呼吸」/「我已经站了」──▶ standing
 *    ▲                              │                                        │
 *    │                              ├─点「稍后」──▶ idle（10 分钟后还问，这段继续）│
 *    │                              ├─点「不站了」─▶ idle（认了这次，满一个间隔再提）│
 *    │                              ├─点「重新计时」─▶ idle（结段 + 从现在重算）  │
 *    │                              └─2 小时没人理──▶ idle（按"人不在"结段，见 AWAY_TIMEOUT_MS）
 *    └────────── 站立满 standMin（中间经过 done 一拍）◀───────────────────────┘
 *
 * 两条"别把人不在当成久坐"的兜底：
 *   - SLEEP_GAP_MS：一次 tick 被拖长 > 90 秒（机器休眠 / 进程冻结）
 *   - 跨天：本地日期变了就归零（电脑整夜开着、每 30 秒照样 tick，休眠兜底挡不住这种）
 *   - AWAY_TIMEOUT_MS：提醒弹出后 2 小时没人点 —— 这比"机器睡没睡"更接近"人在不在"
 *
 * 关键约定：
 *  - **计时用墙钟**（`Date.now()`），不用累加计数器 —— 累加会在机器休眠/进程冻结后
 *    低估真实时间。墙钟的代价是休眠会把"睡过去的两小时"算成久坐，所以下面有 `SLEEP_GAP_MS`
 *    这条兜底：一次 tick 被拖长超过 90 秒，就当"人不在"，直接归零。
 *  - **关闭 / 静音期间不计时**（`sitStartAt` 跟着 `now` 走）。否则静音 2 小时后一解除，
 *    立刻弹"你坐了 2 小时"，比不提醒还讨嫌。
 *  - **「稍后 N 分钟」只推后 `nextRemindAt`，绝不动 `sitStartAt`**。早期版本是拨起点实现的，
 *    一旦要落盘就露馅：真实坐了 56 分钟会被记成 45 分钟，人没离开椅子，时长却凭空缩水。
 *    拨提醒时刻同样不需要新建 timer，还顺带把"坐了多久"留成了真话。
 *
 * 落盘（pet-sit-log.jsonl）：
 *
 *   一次"坐姿段"（cycle）= 从 sitStartAt 到「起身 / 稍后 / 静音 / 重置 / 休眠」为止，记一行。
 *   不是每个事件都记 —— 一行就是一段能直接统计的历史，`sitMin` 拿来求「那天坐得最久」。
 *
 *   为什么不写进别的软件的个人打卡文件：那是「人自己口述打卡」用的，机器行为混进去语义就脏了；
 *   而且这个仓库是要发布给别人用的，写死一条别人机器上的私人路径，装上就报错。
 *   日志留在自己 user/ 下，要合并统计时由读取方来 join —— 边界清楚，谁也不依赖谁。
 */
import fs from 'node:fs';
import path from 'node:path';
import { USER_DIR } from './paths.mjs';

/** 久坐配置与运行态都存这里（跟其它 user/ 数据同处，升级不丢） */
export const SIT_FILE = path.join(USER_DIR, 'pet-sit.json');

/** 起身记录（一行一次坐姿段，append-only；date 字段可直接跟按天归档的任何数据 join） */
export const SIT_LOG_FILE = process.env.PET_SIT_LOG || path.join(USER_DIR, 'pet-sit-log.jsonl');

/** 坐不满这么久的不记 —— 点错了按钮留下的 20 秒记录只会污染"起身了几次" */
const SIT_LOG_MIN_MINUTES = 1;

/** 呼吸页（本地服务；`#auto` 跳过开始页直接开始）。换地址设 PET_BREATHE_URL 即可 */
export const BREATHE_URL = process.env.PET_BREATHE_URL || 'http://127.0.0.1:8787/#auto';

export const SIT_DEFAULTS = {
  enabled: true,
  intervalMin: 45, // 连续坐多久提醒一次
  standMin: 5, // 站起来要待够几分钟
  snoozeMin: 10, // 点「稍后」推迟多久
  muteMin: 120, // 点「静音」静多久
};

/** 一次 tick 被拖长超过这个值 → 认为机器休眠过 / 进程被冻结过（ms） */
export const SLEEP_GAP_MS = 90_000;

/**
 * 提醒弹出后多久没人点，就当**人不在**（睡着 / 走开 / 开会去了），结掉这一段并从现在重新算（ms）。
 *
 * 为什么需要它：宿主只要进程活着，每 30 秒 tick 一次，心跳永远不断 ——
 * 于是「昨晚 19:02 提醒你没点，今早 10:09 才回来点确认」会被记成 `sitMin: 952`（16 小时）。
 * 那既不是久坐，也不是她想看的数据。SLEEP_GAP_MS 挡不住这种情况（机器根本没休眠）。
 * 判据换成「提醒了却一直没人理」——这比"机器有没有休眠"更接近"人在不在"。
 */
export const AWAY_TIMEOUT_MS = 2 * 60 * 60 * 1000;

const PHASES = new Set(['idle', 'remind', 'standing', 'done']);

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

const pad2 = (n) => (n < 10 ? '0' + n : '' + n);

/**
 * 本地时间的 ISO 风格串（`2026-11-03T14:02:09`）。
 * ⚠ 不能用 `toISOString()` —— 那是 UTC，在东八区会凭空差 8 小时，跨午夜就串日期了。
 * 格式用本地 ISO 而不是时间戳：直接肉眼可读，也能跟按天归档的日志对齐。
 */
function isoLocal(ts) {
  const d = new Date(ts);
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  );
}

/** 本地日期 `YYYY-MM-DD`（这个就是跟 days.json / checkins.jsonl 对得上的 join key） */
function localDate(ts) {
  return isoLocal(ts).slice(0, 10);
}

/** 把任意输入收敛成合法配置（越界取边界、非法取默认）—— 外部 POST 进来的一定要过这一关 */
export function normalizeConfig(input) {
  const o = input && typeof input === 'object' ? input : {};
  return {
    enabled: o.enabled !== false,
    intervalMin: clampInt(o.intervalMin, 5, 240, SIT_DEFAULTS.intervalMin),
    standMin: clampInt(o.standMin, 1, 60, SIT_DEFAULTS.standMin),
    snoozeMin: clampInt(o.snoozeMin, 1, 120, SIT_DEFAULTS.snoozeMin),
    muteMin: clampInt(o.muteMin, 5, 720, SIT_DEFAULTS.muteMin),
  };
}

/**
 * @param {{file?:string, logFile?:string, now?:()=>number, log?:(m:string)=>void}} [opts]
 */
export function createSitTracker(opts = {}) {
  const file = opts.file || SIT_FILE;
  const logFile = opts.logFile || SIT_LOG_FILE;
  const now = opts.now || (() => Date.now());
  const log = opts.log || (() => {});

  let s = load();

  function load() {
    let saved = {};
    try {
      saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      /* 首次运行 / 文件坏掉：全部走默认 */
    }
    const cfg = normalizeConfig(saved);
    const t = now();

    // 进程隔了好几天才起来（关机 / 崩溃后没被拉起）：这段"坐了多久"没法验证，
    // 与其相信一个 4320 分钟，不如从现在重新算。容忍两倍间隔，覆盖"重启了一次"。
    let sitStartAt = Number.isFinite(saved.sitStartAt) ? saved.sitStartAt : t;
    if (sitStartAt > t || t - sitStartAt > cfg.intervalMin * 60000 * 2) sitStartAt = t;

    // 下一次该提醒的时刻。老存档里没有这个字段（那会儿靠拨 sitStartAt 实现），
    // 或者存了个比起点还早的荒谬值，都按"起点 + 间隔"重算。
    let nextRemindAt = Number.isFinite(saved.nextRemindAt) ? saved.nextRemindAt : 0;
    if (!(nextRemindAt > sitStartAt)) nextRemindAt = sitStartAt + cfg.intervalMin * 60000;

    return {
      ...cfg,
      phase: PHASES.has(saved.phase) ? saved.phase : 'idle',
      // 首次启动：从"现在"开始算，不会一开机就提醒
      sitStartAt,
      nextRemindAt,
      // 进入提醒态的时刻（「2 小时没人理」的计时起点）。老存档没这个字段，
      // 但它若正停在 remind，就从现在起算 —— 否则一升级就被判成"已经过了 2 小时"。
      remindAt: (() => {
        const p = PHASES.has(saved.phase) ? saved.phase : 'idle';
        const v = Number.isFinite(saved.remindAt) ? saved.remindAt : 0;
        return p === 'remind' && !(v > 0) ? t : v;
      })(),
      standUntil: Number.isFinite(saved.standUntil) ? saved.standUntil : 0,
      mutedUntil: Number.isFinite(saved.mutedUntil) ? saved.mutedUntil : 0,
      lastTickAt: t,
      // 这一坐是否已经落过盘（防止同一个 cycle 点两次「我已站了」记两行）
      cycleClosed: !!saved.cycleClosed,
      // 这一坐是不是用呼吸游戏起的身（落盘时带上，将来能算"起身有多少次是真的呼吸了"）
      cycleBreathe: !!saved.cycleBreathe,
      // 被提醒了却点「稍后」的次数（跟着这一段一起落盘，不单独占一行）
      snoozeCount: Number.isFinite(saved.snoozeCount) ? saved.snoozeCount : 0,
    };
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(s, null, 2));
    } catch {
      /* 写不进去不影响内存里的状态机，下次 tick 还会再试 */
    }
  }

  /**
   * 收一段坐姿，追加一行到 pet-sit-log.jsonl。
   * @param {'stood'|'snooze'|'mute'|'reset'|'sleep'} end 这段是怎么结束的
   * @param {number} [endAtTs] 结束时刻；不传就用 now()。
   *   ⚠ 休眠兜底必须传「跳跃前最后一拍」——用 now() 会把睡过去的两小时算进坐下时长。
   * @returns {object|null} 落盘的那一行（没到门槛 / 已落过 → null）
   *
   * 为什么 `end` 要记清楚：只有 `stood` 是真起来了，`mute`/`reset`/`sleep` 是"没起来"。
   * 被提醒 5 次只站起来 1 次，这个事实比"今天起身 1 次"有用得多 —— 别把它抹平。
   */
  function closeCycle(end, endAtTs) {
    if (s.cycleClosed) return null;
    const t = Number.isFinite(endAtTs) ? endAtTs : now();
    // 用 floor 不用 round：坐 30 秒被 round 成 1 分钟，门槛就形同虚设了
    const sitMin = Math.floor((t - s.sitStartAt) / 60000);
    if (!Number.isFinite(sitMin) || sitMin < SIT_LOG_MIN_MINUTES) {
      s.cycleClosed = true; // 太短，不记，但也别让下一次动作再试一遍
      return null;
    }
    const rec = {
      date: localDate(t),
      sitStart: isoLocal(s.sitStartAt),
      sitMin,
      endAt: isoLocal(t),
      end,
      standMin: s.standMin,
      // 「明明提醒了却说待会儿」的次数 —— 比单独记几条 snooze 段诚实，也不会重复计数
      snoozeCount: s.snoozeCount || 0,
      // 语义是"起身时用了呼吸游戏"，不是"呼吸做完了" —— 那个前端不回写，桌宠无从得知
      breathe: !!s.cycleBreathe,
    };
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.appendFileSync(logFile, JSON.stringify(rec) + '\n', 'utf8');
    } catch (e) {
      log('久坐：起身记录写入失败（不影响提醒）—— ' + e.message);
    }
    s.cycleClosed = true;
    s.cycleBreathe = false;
    s.snoozeCount = 0;
    return rec;
  }

  /** 开一段新的坐姿（换 cycle 时才清标记，别在 standing 期间清） */
  function openCycle(t) {
    s.sitStartAt = t;
    s.nextRemindAt = t + s.intervalMin * 60000;
    s.cycleClosed = false;
    s.cycleBreathe = false;
    s.snoozeCount = 0;
  }

  /** 对外快照（渲染端拿这一份就够画面板） */
  function status() {
    const t = now();
    return {
      phase: s.phase,
      enabled: s.enabled,
      intervalMin: s.intervalMin,
      standMin: s.standMin,
      snoozeMin: s.snoozeMin,
      muteMin: s.muteMin,
      sitMinutes: Math.max(0, Math.floor((t - s.sitStartAt) / 60000)),
      mutedUntil: s.mutedUntil > t ? s.mutedUntil : 0,
      standLeftSec: s.phase === 'standing' ? Math.max(0, Math.ceil((s.standUntil - t) / 1000)) : 0,
      breatheUrl: BREATHE_URL,
    };
  }

  /**
   * 推进一拍。宿主每 30s 调一次。
   * @returns {{changed:boolean, phase:string, event:string|null}}
   *   changed=true 表示 phase 变了 —— 宿主据此才写 S（写 S 就会让桌宠重弹，不能每拍都写）
   */
  function tick() {
    const t = now();
    const prevTickAt = s.lastTickAt; // 休眠兜底要用它当"睡过去之前那一刻"
    const gap = t - prevTickAt;
    s.lastTickAt = t;
    const before = s.phase;

    // ① 休眠/冻结兜底：宁可少提醒一次，也别说出"你坐了 2 小时"这种假话
    if (gap > SLEEP_GAP_MS) {
      // 先按"休眠那一刻"结掉这一段 —— 坐着合盖睡着，也是一次真实的久坐
      const closed = closeCycle('sleep', prevTickAt);
      s.phase = 'idle';
      openCycle(t);
      s.standUntil = 0;
      save();
      log(
        `久坐：心跳断了 ${Math.round(gap / 1000)} 秒（休眠/冻结），计时已归零` +
          (closed ? `（记下上一段 ${closed.sitMin} 分钟）` : ''),
      );
      return { changed: before !== 'idle', phase: s.phase, event: 'reset-after-sleep' };
    }

    // ② 关闭 / 静音：不计时
    if (!s.enabled || s.mutedUntil > t) {
      const changed = s.phase !== 'idle';
      s.phase = 'idle';
      openCycle(t); // 起点和下次提醒都跟着走，解除后从 0 开始
      s.standUntil = 0;
      save();
      return { changed, phase: 'idle', event: changed ? 'quiet' : null };
    }

    // ②·b 跨天：过了零点重新算
    //   昨晚坐到今早，那不是"久坐 16 小时"—— 中间整个睡觉时间被算进去，数据就废了。
    //   判据用**本地日期**（跟日志的 date 字段同一口径），不看 UTC。
    //   放在关闭/静音之后：功能关着时本来就不计时（openCycle 每拍都在重置），跨天无意义。
    if (localDate(t) !== localDate(s.sitStartAt)) {
      const closed = closeCycle('overnight', t);
      s.phase = 'idle';
      s.standUntil = 0;
      openCycle(t);
      save();
      log(
        `久坐：跨天（${localDate(s.sitStartAt)} → ${localDate(t)}），计时已归零` +
          (closed ? `（记下上一段 ${closed.sitMin} 分钟）` : ''),
      );
      return { changed: before !== 'idle', phase: s.phase, event: 'reset-after-overnight' };
    }

    // ③ 站立中：到点转 done
    if (s.phase === 'standing') {
      if (t >= s.standUntil) {
        s.phase = 'done';
        save();
        log(`久坐：站立 ${s.standMin} 分钟到了`);
        return { changed: true, phase: 'done', event: 'stand-done' };
      }
      save();
      return { changed: false, phase: 'standing', event: null };
    }

    // ④ done：收尾那一拍（宿主拿它说一句"欢迎回来"），下一拍重新开始计时
    if (s.phase === 'done') {
      s.phase = 'idle';
      openCycle(t);
      save();
      return { changed: true, phase: 'idle', event: 'restart' };
    }

    // ⑤ 提醒中：等人点，不自己消 —— 这就是需求里的「必须点击确认」
    //   但"等人点"不能无限等：`AWAY_TIMEOUT_MS` 一到就认为人不在（睡着/走开/开会），
    //   结在**进入提醒那一刻**，而不是结在现在 —— 否则睡觉的两小时又会被算进 sitMin。
    if (s.phase === 'remind') {
      if (s.remindAt > 0 && t - s.remindAt > AWAY_TIMEOUT_MS) {
        const closed = closeCycle('away', s.remindAt);
        s.phase = 'idle';
        s.standUntil = 0;
        openCycle(t);
        save();
        log(
          `久坐：提醒后 ${Math.round((t - s.remindAt) / 60000)} 分钟没人响应 → 按"人不在"处理，计时归零` +
            (closed ? `（记下上一段 ${closed.sitMin} 分钟）` : ''),
        );
        return { changed: true, phase: 'idle', event: 'reset-after-away' };
      }
      save();
      return { changed: false, phase: 'remind', event: null };
    }

    // ⑥ idle：坐满了就提醒
    if (t >= s.nextRemindAt) {
      s.phase = 'remind';
      s.remindAt = t; // 记下"什么时候开始等人点"，away 兜底从这一拍起算
      save();
      log(`久坐：已连续 ${s.intervalMin} 分钟，提醒站立`);
      return { changed: true, phase: 'remind', event: 'remind' };
    }

    save();
    return { changed: false, phase: 'idle', event: null };
  }

  /**
   * 用户动作（全都由面板/菜单按钮触发）
   * @param {'breathe'|'stood'|'snooze'|'dismiss'|'mute'|'unmute'|'reset'|'remind-now'} name
   * @param {{min?:number}} [arg]
   */
  function action(name, arg = {}) {
    const t = now();
    switch (String(name)) {
      case 'breathe':
      case 'stood': {
        const wasStanding = s.phase === 'standing';
        // ⚠ 顺序要紧：先标「用了呼吸」，再结这一段 —— 反过来的话落盘那行永远是 breathe:false
        if (name === 'breathe') s.cycleBreathe = true;
        // 已经在 standing 又点一次时不重复记（closeCycle 看 cycleClosed）
        const closed = closeCycle('stood');
        s.phase = 'standing';
        s.standUntil = t + s.standMin * 60000;
        save();
        log(
          `久坐：${name === 'breathe' ? '开始 3 分钟呼吸' : '确认已站起'}，` +
            `站立 ${s.standMin} 分钟（到 ${new Date(s.standUntil).toTimeString().slice(0, 5)}）` +
            (closed ? `｜记下上一段 ${closed.sitMin} 分钟` : ''),
        );
        return {
          ok: true,
          phase: s.phase,
          standUntil: s.standUntil,
          // 已经在站了就别重复开浏览器窗口
          openBreathe: name === 'breathe' && !wasStanding,
          breatheUrl: BREATHE_URL,
          logged: closed,
        };
      }
      case 'snooze': {
        // ⚠ **不落盘**：人根本没离开椅子，这一坐还没结束。落了会在统计上重复计数。
        // ⚠ **不动 sitStartAt**：只把下一次提醒往后挪，这样"坐了多久"始终是真话。
        //   早期版本靠往前拨起点来实现推迟，结果真实 56 分钟被记成 45 分钟。
        s.snoozeCount = (s.snoozeCount || 0) + 1;
        s.phase = 'idle';
        s.nextRemindAt = t + s.snoozeMin * 60000;
        s.standUntil = 0;
        save();
        log(`久坐：稍后 ${s.snoozeMin} 分钟再提醒（本段第 ${s.snoozeCount} 次推迟）`);
        return { ok: true, phase: 'idle', snoozeCount: s.snoozeCount };
      }
      case 'dismiss': {
        // 「不站了」：这次提醒我看到了，但我不站。
        //   ① 面板关掉（phase 回 idle）
        //   ② 这段**继续累计**（不 closeCycle —— 人还在椅子上，"起身"这个事实根本没发生，
        //      落了盘就等于编了条起身记录，统计会假）
        //   ③ 下一轮提醒从现在起算一整个间隔
        //   与「稍后」的区别：稍后是短推迟（10 分钟，还在这段里反复问）；
        //   dismiss 是"这次我认了"，过一整个间隔再说。
        s.phase = 'idle';
        s.nextRemindAt = t + s.intervalMin * 60000;
        s.standUntil = 0;
        save();
        log(`久坐：这次不站了，${s.intervalMin} 分钟后再提（本段继续累计）`);
        return { ok: true, phase: 'idle' };
      }
      case 'mute': {
        const min = clampInt(arg.min, 5, 720, s.muteMin);
        closeCycle('mute');
        s.muteMin = min; // 记住这次填的数：菜单里「静音…」下次打开预填的就是它
        s.mutedUntil = t + min * 60000;
        s.phase = 'idle';
        openCycle(t);
        s.standUntil = 0;
        save();
        log(`久坐：静音 ${min} 分钟`);
        return { ok: true, mutedUntil: s.mutedUntil };
      }
      case 'unmute':
        s.mutedUntil = 0;
        openCycle(t);
        save();
        log('久坐：取消静音');
        return { ok: true, mutedUntil: 0 };
      case 'reset':
        closeCycle('reset');
        s.phase = 'idle';
        openCycle(t);
        s.standUntil = 0;
        save();
        return { ok: true, phase: 'idle' };
      case 'remind-now': {
        // 右键菜单里的「现在试一下提醒」：想看看面板长什么样，不该等满 45 分钟。
        // 只把状态推到 remind，**不动 sitStartAt** —— 这样面板上的「坐了 N 分钟」仍是真话；
        // 也不落盘，因为她多半只是验证一下，不是真的起身了。
        if (!s.enabled) return { ok: false, reason: 'disabled' };
        s.phase = 'remind';
        s.standUntil = 0;
        save();
        log('久坐：手动试一次提醒');
        return { ok: true, phase: 'remind' };
      }
      default:
        return { ok: false, reason: 'unknown-action' };
    }
  }

  /** 改配置（POST /sit/config）；改了间隔就重新计时，避免"改完立刻弹" */
  function configure(patch) {
    const next = normalizeConfig({ ...s, ...(patch && typeof patch === 'object' ? patch : {}) });
    const wasEnabled = s.enabled;
    Object.assign(s, next);
    const t = now();
    if (!s.enabled) {
      // 关掉功能 = 这一坐到此为止，如实记一笔，别让刚坐的两小时凭空消失
      if (wasEnabled) closeCycle('reset');
      s.phase = 'idle';
      openCycle(t);
      s.standUntil = 0;
    } else if (patch && patch.intervalMin !== undefined) {
      s.sitStartAt = t;
      s.nextRemindAt = t + s.intervalMin * 60000;
      if (s.phase === 'remind') s.phase = 'idle';
    }
    save();
    log(`久坐：配置改为 开启=${s.enabled} 间隔=${s.intervalMin}分 站立=${s.standMin}分`);
    return status();
  }

  return { status, tick, action, configure, file, logFile };
}
