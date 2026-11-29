/**
 * patch.mjs —— 给 dsh-pet 的构建产物打补丁（幂等、可测、可就地迁移）
 *
 * 为什么还要打补丁：dsh-pet 是给 DSH 用的 —— 气泡只有一行短文案、右键菜单指向 DSH 网站。
 * 我们要它显示「今日 token / 累计 / DeepSeek 余额」并把菜单指向 Hermes 面板。
 *
 * 幂等策略：每条规则有唯一 id，新文本里带标记 `[hermes 改造:<id>]`。
 *   有标记              → 跳过（打过了）
 *   无标记但认得出原文    → 替换
 *   无标记也认不出        → **告警但继续**（上游改过；功能退化成原版，不崩）
 *
 * 两条匹配路径（install 会优先走 ①，② 是没法还原原生包时的兜底）：
 *   ① 原生原文（dsh-pet **0.3.6** 逐字校对）
 *   ② 备用锚点 —— 两种来源：
 *      a) 上一版（CC Switch 版）改过的文本，见 lib/legacy-snippets.json
 *      b) 旧版 dsh-pet（0.2.x）同一处的写法（内联在规则里，见 bubble-wide）
 *      目的都是"目标不是 0.3.6 时也能尽量就地迁移"；认不出只告警，不崩。
 */
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_DIR } from './paths.mjs';

const H = (dir) => path.join(dir, 'runtime', 'electron-helper');
const tag = (id) => `[hermes 改造:${id}]`;

/** 上一版（CC Switch 版）改过的文本，作为就地迁移的候选 */
function legacySnippets() {
  try {
    return JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'legacy-snippets.json'), 'utf8'));
  } catch {
    return {};
  }
}

/** 所有规则。`first` 按 dsh-pet **0.3.6** 的 npm 产物逐字校对过（实测 18/18 命中）。 */
function rules(pluginDir, legacy) {
  const h = H(pluginDir);
  const S = path.join(h, 'shared-core.js');
  const SP = path.join(h, 'sprite.js');
  const M = path.join(h, 'main.js');
  const HTML = path.join(h, 'index.html');
  const E = path.join(h, 'events.js');
  const PT = path.join(h, 'pointer-target.js'); // 点击穿透的兜底判定（纯函数，主进程 60ms 轮询用）
  const P = path.join(h, 'preload.js'); // 渲染端 ↔ 主进程的桥（只暴露窗口原语）
  const CFG = path.join(pluginDir, 'assets', 'config.jsonc');
  return [
    // ---- 解析层：带上余额行 / 余额数值 / 刻度上限 / 时间口径标签 ----
    {
      id: 'parse-balance',
      file: S,
      // dsh-pet ≥ 0.3 把解析重构成 toBalanceState()，且是白名单构造 ——
      // 宿主多下发的扩展字段不会自动带出来，必须在这里补进 state。
      first: '\tif (r.shape === "money") return {\n\t\tprovider,\n\t\tshape: "money",\n\t\tok: true,\n\t\tcurrency: typeof d.currency === "string" ? d.currency : void 0,\n\t\ttotal: typeof d.total === "string" ? d.total : void 0,\n\t\tgranted: typeof d.granted === "string" ? d.granted : void 0,\n\t\ttoppedUp: typeof d.toppedUp === "string" ? d.toppedUp : void 0,\n\t\tfullBalance: typeof d.fullBalance === "string" ? d.fullBalance : void 0,\n\t\ttier: d.tier === "peak" || d.tier === "idle" ? d.tier : void 0\n\t};',
      // ⚠ 这里**故意不给 legacy**：CC Switch 版的片段是 0.2.x 结构里的一小段，
      //   拿 0.3.x 的整块 next 去替换它只会产出坏代码。宁可"认不出并告警"，
      //   也不要静默写出一个语法都不对的产物。（安装走"整份还原原生包"，这条路本来也用不上。）
      next: '\tif (r.shape === "money") return {\n\t\tprovider,\n\t\tshape: "money",\n\t\tok: true,\n\t\tcurrency: typeof d.currency === "string" ? d.currency : void 0,\n\t\ttotal: typeof d.total === "string" ? d.total : void 0,\n\t\tgranted: typeof d.granted === "string" ? d.granted : void 0,\n\t\ttoppedUp: typeof d.toppedUp === "string" ? d.toppedUp : void 0,\n\t\tfullBalance: typeof d.fullBalance === "string" ? d.fullBalance : void 0,\n\t\ttier: d.tier === "peak" || d.tier === "idle" ? d.tier : void 0,\n\t\t// [hermes 改造:parse-balance] 余额行（宿主 /balance 下发，逐行显示在气泡里）\n\t\tbalances: Array.isArray(d.balances) ? d.balances.filter((x) => typeof x === "string") : void 0,\n\t\t// [hermes 改造:parse-balance] 首行口径标签：真·今日 vs 今日 ≈ vs 今日（自 HH:MM）\n\t\tperiodLabel: typeof d.periodLabel === "string" && d.periodLabel ? d.periodLabel : void 0,\n\t\t// [hermes 改造:parse-balance] 今日用量。⚠ 不能再借 total/granted/toppedUp ——\n\t\t// 0.3.x 把这三个字段定义成「金额」，语义已占，只能另起字段名。\n\t\ttodayTokens: typeof d.todayTokens === "string" ? d.todayTokens : void 0,\n\t\ttodayRequests: typeof d.todayRequests === "string" ? d.todayRequests : void 0,\n\t\ttodayCost: typeof d.todayCost === "string" ? d.todayCost : void 0\n\t};',
    },
    // ---- 档位百分比：改跟账户余额走 ----
    // ---- 气泡内容：今日 token / 余额 / 累计 / 请求数·花费 ----
    {
      id: 'bubble-rows',
      file: S,
      // 0.2.x 这里调 deepseekPricingTier() 本地推峰谷；0.3.x 上游把它删了，
      // 改成「服务端给 state.tier」。DeepSeek 官方 /user/balance 不返回 tier，
      // 所以我们干脆不用峰谷那三行，直接铺自己的 5 行。
      first: '\t\tconst symbol = state.currency === "USD" ? "$" : "\u00a5";\n\t\tconst amount = symbol + (state.total ?? "-");\n\t\tif (!state.tier) return [{\n\t\t\trole: "label",\n\t\t\ttext: "\u4f59\u989d " + amount\n\t\t}];\n\t\treturn [\n\t\t\t{\n\t\t\t\trole: "label",\n\t\t\t\ttext: "\u4f59\u989d\uff08"\n\t\t\t},\n\t\t\t{\n\t\t\t\trole: "tier",\n\t\t\t\ttier: state.tier,\n\t\t\t\ttext: state.tier === "peak" ? "\u5cf0" : "\u8c37"\n\t\t\t},\n\t\t\t{\n\t\t\t\trole: "label",\n\t\t\t\ttext: "\uff09" + amount\n\t\t\t}\n\t\t];',
      // 同上：不给 legacy —— CC Switch 版那段是 0.2.x 结构的一部分，替换后会留下坏代码。
      next: '\t\t// [hermes 改造:bubble-rows] 气泡改为「今日 token / 服务·余额 / 累计 / 今日请求数·花费」\n\t\tconst fmtTok = (n) => {\n\t\t\tconst x = Number(n) || 0;\n\t\t\tif (x >= 1e8) return (x / 1e8).toFixed(2).replace(/\\.?0+$/, "") + " \u4ebf";\n\t\t\tif (x >= 1e4) return (x / 1e4).toFixed(1).replace(/\\.0$/, "") + " \u4e07";\n\t\t\treturn String(x);\n\t\t};\n\t\tconst rows = [\n\t\t\t{\n\t\t\t\trole: "label",\n\t\t\t\t// periodLabel 由宿主下发：真·今日 / 今日 ≈ / 今日（自 21:03）\n\t\t\t\ttext: (state.periodLabel || "\u4eca\u65e5") + " " + fmtTok(state.todayTokens) + " token"\n\t\t\t}\n\t\t];\n\t\tconst balances = Array.isArray(state.balances) ? state.balances : [];\n\t\tfor (const line of balances.slice(0, 4)) rows.push({ role: "sub", text: line });\n\t\trows.push({\n\t\t\trole: "sub",\n\t\t\ttext: "\u4eca\u65e5 " + (state.todayRequests ?? "-") + " \u6b21\u8bf7\u6c42 \u00b7 $" + (state.todayCost ?? "-")\n\t\t});\n\t\treturn rows;',
    },
    // ---- 右键菜单文案 ----
    {
      id: 'menu-labels',
      file: SP,
      first: `    const tools = [{ label: '打开网站', action: 'open-site' }];
    if (this.pet.balanceEnabled) tools.push({ label: '查看余额', action: 'show-balance' });`,
      legacy: legacy['menu-labels'],
      next: `    // ${tag('menu-labels')} 菜单指向 Hermes 服务端（打开官方 Web 面板）；余额项改名
    const tools = [{ label: '打开 Hermes 面板', action: 'open-site' }];
    if (this.pet.balanceEnabled) tools.push({ label: '查看用量与余额', action: 'show-balance' });`,
    },
    // ---- 右键菜单：退出桌宠 ----
    {
      id: 'menu-quit',
      file: SP,
      // 锚点只到 `home` 那行为止，不含结尾的 `);` ——
      // 0.3.x 在它后面又加了「重载配置」项，带上 `);` 就匹配不上了。
      first: '    tools.push(\n      { label: \'\u788e\u788e\u5ff5\', action: \'whisper\' },\n      { label: \'\u5bf9\u8bdd\', action: \'chat\' },\n      { label: \'\u56de\u5230\u521d\u59cb\u4f4d\u7f6e\', action: \'home\' },',
      next: `    // ${tag('menu-quit')} 去掉原生「碎碎念」：手动点一句既费 token 又打断当下的事
    //（自动周期那句另有开关 pets[].whisperEnabled，跟这个按钮无关，删按钮不影响它）。
    tools.push(
      { label: '对话', action: 'chat' },
      { label: '回到初始位置', action: 'home' },
      // 退出：**连宿主一起退**。只关窗口会留下「宿主在跑、但宠物不在」的
      // 不一致状态 —— 那时再双击启动图标，cmdStart 看到 hostAlive 就报「宿主已在运行」，
      // 而桌宠永远不再出现。放工具区最后，离动画项最远，降低误点。
      { label: '退出桌宠', action: 'quit' },`,
    },
    // ---- 右键菜单动作：quit 分支 ----
    {
      id: 'quit-action',
      file: SP,
      first: `    if (leaf.action === 'home') {
      this.goHome(); // 停漫游/移动，清会话位置，回配置角落
      return;
    }`,
      next: `    if (leaf.action === 'home') {
      this.goHome(); // 停漫游/移动，清会话位置，回配置角落
      return;
    }
    // ${tag('quit-action')} 退出：交给宿主收摊（它先关宠物、再退自己）。
    // 为什么不在这里自己关窗口：宿主还活着的话就成了「宿主在跑但没宠物」，下次启动卡死；
    // 而宿主一退，Electron 侧的管道存亡守卫会自己跟着退（main.js 已有这条通路），不必重复实现。
    if (leaf.action === 'quit') {
      fetch(BASE + '/ctl/quit', { method: 'POST' }).catch(() => {
        // 宿主要是已经不在，Electron 下次写管道就会被存亡守卫发现并自行退出，这里不必补救
      });
      return;
    }`,
    },
    // ---- 多行气泡用宽框 ----
    {
      id: 'bubble-wide',
      file: SP,
      first: '    this.bubble.classList.toggle(\n      \'is-whisper\',\n      // \u4f59\u989d\u300c\u6587\u5b57\u8bf4\u660e\u300d\uff08\u4e0d\u53ef\u7528\u72b6\u6001\uff09\u540c\u6837\u8981\u6362\u884c\u53d8\u4f53\uff1a\u9ed8\u8ba4 nowrap \u4f1a\u628a\u957f\u6587\u6848\u9876\u51fa\u5ba0\u7269\u5bbd\u5ea6\n      slot === \'whisper\' || slot === \'work\' || (slot === \'balance\' && this.balanceWrap),\n    );',
      // 0.2.x 的同一处（条件写法不同）—— 留着当回退路径，两个版本都能打
      legacy: '    this.bubble.classList.toggle(\n      \'is-whisper\',\n      // \u4f59\u989d\u300c\u6587\u5b57\u8bf4\u660e\u300d\uff08\u4e0d\u53ef\u7528\u72b6\u6001\uff09\u540c\u6837\u8981\u6362\u884c\u53d8\u4f53\uff1a\u9ed8\u8ba4 nowrap \u4f1a\u628a\u957f\u6587\u6848\u9876\u51fa\u5ba0\u7269\u5bbd\u5ea6\n      this.workOn || (this.whisperOn && !!this.whisperView) || (this.bubbleOn && this.balanceWrap),\n    );',
      next: '    this.bubble.classList.toggle(\n      \'is-whisper\',\n      // \u4f59\u989d\u300c\u6587\u5b57\u8bf4\u660e\u300d\uff08\u4e0d\u53ef\u7528\u72b6\u6001\uff09\u540c\u6837\u8981\u6362\u884c\u53d8\u4f53\uff1a\u9ed8\u8ba4 nowrap \u4f1a\u628a\u957f\u6587\u6848\u9876\u51fa\u5ba0\u7269\u5bbd\u5ea6\n      slot === \'whisper\' || slot === \'work\' || (slot === \'balance\' && this.balanceWrap),\n    );\n    // [hermes \u6539\u9020:bubble-wide] \u591a\u884c\u7528\u91cf\u6c14\u6ce1\uff08\u22653 \u884c\uff09\u5f3a\u5236\u7528\u66f4\u5bbd\u7684\u6846\uff0c\u5426\u5219\u9996\u884c\u4f1a\u88ab\u6324\u65ad\n    this.bubble.classList.toggle(\n      \'is-wide\',\n      this.bubbleOn && !this.workOn && !this.whisperOn\n        && Array.isArray(this.balanceView) && this.balanceView.length >= 3,\n    );',
    },
    // ---- 菜单「打开 Hermes 面板」 ----
    {
      id: 'open-site',
      file: M,
      first: `  ipcMain.on('pet:open-site', (event, payload) => {
    const url = payload && typeof payload === 'object' ? String(payload.url || '') : '';
    if (!/^https?:[/][/]/.test(url)) return;
    shell.openExternal(url).catch((error) => {
      console.error('[dsh-pet-desktop-helper] openExternal failed:', error);
    });
  });`,
      legacy: legacy['open-site'],
      next: `  // ${tag('open-site')} 右键菜单「打开 Hermes 面板」—— 两件事都得对，缺一个就表现成"点了没反应"：
  //
  //  ① 开哪个地址：渲染端发来的是 CONFIG.configUrl 的 origin，也就是**本宿主的 3080**（配置服务），
  //     不是 Hermes 面板。所以这里以宿主注入的 HERMES_DASHBOARD_URL 为准，渲染端那个值只作兜底。
  //
  //  ② 多快能开：hermes CLI 是 Python 进程，冷启动实测 7s+（连 --status 这种纯查询都要 7.3s），
  //     而面板平时**本来就在跑**（HTTP 探活一次只要 30ms）。所以绝不能每次点击都去冷启动 CLI ——
  //     先探活：活着直接 openExternal（毫秒级）；确实没跑，才起 CLI、等端口就绪再开浏览器。
  const PANEL_URL = process.env.HERMES_DASHBOARD_URL || '';
  const HERMES_EXE = process.env.HERMES_EXE || '';
  const HERMES_HOME = process.env.HERMES_HOME || '';

  // 探活：2xx/3xx 算面板在跑；超时 / 拒连 / 异常一律当没跑。
  const panelAlive = (url, timeoutMs) => new Promise((resolve) => {
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    try {
      const target = new URL(url);
      const req = require('node:http').get({
        host: target.hostname,
        port: target.port || 80,
        path: target.pathname || '/',
        timeout: timeoutMs,
      }, (res) => { res.resume(); done(!!res.statusCode && res.statusCode < 400); });
      req.on('timeout', () => { req.destroy(); done(false); });
      req.on('error', () => done(false));
    } catch (error) { done(false); }
  });

  const openPanel = (url) => {
    if (!/^https?:[/][/]/.test(url)) return;
    console.error('[dsh-pet-desktop-helper] openPanel: ' + url);
    shell.openExternal(url).catch((error) => {
      console.error('[dsh-pet-desktop-helper] openExternal failed:', error);
    });
  };

  // 面板没在跑：起 CLI 把服务拉起来，再自己开浏览器。
  //   --no-open   让 CLI 别自己开浏览器（detached + 无窗口时它那次开不一定成），统一由我们开
  //   --skip-build 跳过 web UI 构建（非交互上下文里 npm 不一定可用，而且更慢）
  // 旧实现用 stdio:'ignore' 把子进程输出全吞了 —— 点了没反应，日志里却一句话都查不到。
  const startPanel = (url) => {
    const { spawn } = require('node:child_process');
    const { existsSync } = require('node:fs');
    if (!(HERMES_EXE && existsSync(HERMES_EXE))) {
      console.error('[dsh-pet-desktop-helper] 面板没在跑，但 HERMES_EXE 不可用 → 只开地址：' + url);
      openPanel(url);
      return;
    }
    try {
      const child = spawn(HERMES_EXE, ['dashboard', '--no-open', '--skip-build'], {
        detached: true,
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        cwd: HERMES_HOME || undefined,
        env: { ...process.env, HERMES_HOME, PYTHONIOENCODING: 'utf-8' },
      });
      if (child.stderr) {
        child.stderr.setEncoding('utf-8');
        child.stderr.on('data', (chunk) => {
          const line = String(chunk).trim();
          if (line) console.error('[dsh-pet-desktop-helper] hermes dashboard: ' + line);
        });
      }
      child.on('error', (error) => console.error('[dsh-pet-desktop-helper] launch Hermes dashboard failed:', error));
      child.unref();
    } catch (error) {
      console.error('[dsh-pet-desktop-helper] launch Hermes dashboard failed:', error);
      openPanel(url);
      return;
    }
    // 等端口就绪：最多 60s（500ms 超时 / 800ms 间隔 ≈ 75 次）。冷启动 + build 回退可能要十几秒。
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      panelAlive(url, 500).then((alive) => {
        if (alive) { clearInterval(timer); openPanel(url); return; }
        if (tries >= 75) {
          clearInterval(timer);
          console.error('[dsh-pet-desktop-helper] 等了 60s 面板仍未就绪，放弃自动打开：' + url);
        }
      });
    }, 800);
  };

  ipcMain.on('pet:open-site', (event, payload) => {
    const t0 = Date.now();
    const sent = payload && typeof payload === 'object' ? String(payload.url || '') : '';
    const url = (function () {
      // 渲染端有两条路共用这条 IPC，别再一把梭了：
      //   ① 菜单「打开 Hermes 面板」→ 传的是宿主自己的配置地址（DSH_PET_CONFIG_URL 的 origin）
      //   ② 「开始呼吸」→ 传的是呼吸页地址（8787），必须原样打开
      // 只有 ① 该被纠正成面板地址；② 一纠正就把呼吸开成面板了（早期 bug）。
      let hostOrigin = '';
      try { hostOrigin = new URL(process.env.DSH_PET_CONFIG_URL || '').origin; } catch { /* 读不到就按 sent 兜底 */ }
      return sent && hostOrigin && sent.startsWith(hostOrigin) ? (PANEL_URL || sent) : sent;
    })();
    if (!/^https?:[/][/]/.test(url)) {
      console.error('[dsh-pet-desktop-helper] open-site：没有可用的面板地址 PANEL_URL=' + JSON.stringify(PANEL_URL) + ' sent=' + JSON.stringify(sent));
      return;
    }
    panelAlive(url, 700).then((alive) => {
      if (alive) { // 面板在跑 —— 毫秒级，不碰 Python
        console.error('[dsh-pet-desktop-helper] 面板在跑，直接打开（' + (Date.now() - t0) + 'ms）：' + url);
        openPanel(url);
        return;
      }
      console.error('[dsh-pet-desktop-helper] 面板没在跑，先拉起服务：' + url);
      startPanel(url);
    });
  });`,
    },
    // ---- 气泡 CSS：允许换行 ----
    {
      id: 'css-wrap',
      file: HTML,
      first: `        opacity: 0;
        transition: opacity 0.25s ease;
        white-space: nowrap;
      }`,
      legacy: legacy['css-wrap'],
      next: `        opacity: 0;
        transition: opacity 0.25s ease;
        /* ${tag('css-wrap')} 原为 nowrap：单行短文案没问题，多行且首行偏长会顶出白框 */
        white-space: normal;
        overflow-wrap: anywhere;
      }`,
    },
    // ---- 气泡 CSS：加宽 ----
    {
      id: 'css-width',
      file: HTML,
      first: `        min-width: calc(var(--pet-size, 462px) * 0.26);
        max-width: calc(var(--pet-size, 462px) * 0.5);`,
      legacy: legacy['css-width'],
      next: `        min-width: calc(var(--pet-size, 462px) * 0.26);
        /* ${tag('css-width')} 原为 0.5：会把「今日 N 亿 token」挤断，放宽 */
        max-width: calc(var(--pet-size, 462px) * 0.62);`,
    },
    // ---- 气泡 CSS：多行宽框规则 ----
    {
      id: 'css-iswide',
      file: HTML,
      first: `      .pet-bub-row {`,
      legacy: legacy['css-iswide'],
      next: `      /* ${tag('css-iswide')} 多行用量气泡（≥3 行）强制一个够宽的框 */
      .pet-bubble.is-wide {
        min-width: calc(var(--pet-size, 462px) * 0.62);
      }
      .pet-bub-row {`,
    },
    // ---- 气泡翻面标记：每帧先清 ----
    {
      id: 'bubble-flip-clear',
      file: SP,
      first: `    this.bubble.classList.toggle(S.MEME_BUBBLE_CLASS, !!whisperImg);`,
      next: `    this.bubble.classList.toggle(S.MEME_BUBBLE_CLASS, !!whisperImg);
    // ${tag('bubble-flip-clear')} 翻面标记先清掉：只有余额气泡会重新判定（碎碎念/工作气泡都是矮泡，不翻）
    this.bubble.classList.remove('is-below');`,
    },
    // ---- 气泡翻面：宠物贴屏幕顶边时改垂到脚下 ----
    {
      id: 'bubble-flip',
      file: SP,
      first: `    this.bubble.classList.add('is-on');
    window.__dshPetDebug.lastBubbleTitle = this.bubble.textContent.slice(0, 60);
  }
}`,
      next: `    this.bubble.classList.add('is-on');
    window.__dshPetDebug.lastBubbleTitle = this.bubble.textContent.slice(0, 60);
    // ${tag('bubble-flip')} 宠物贴屏幕顶边时，气泡改垂到脚下 ——
    //   气泡原设计是「底边钉在宠物头顶上方、往上长」，默认只有一行短文案，顶到屏幕边也无所谓；
    //   我们的用量气泡有 5 行（~183px），宠物停在屏幕顶部时（角落 top-* + marginY 小，实测 100）
    //   窗口上半截在屏幕外，首行会被屏幕裁掉（实测正好切掉 33px = 一行的高度）。
    //   翻面只换 top/bottom、不改高度，所以这里「先量高度，再决定翻不翻」，一次定、不迭代。
    //   取「宠物所在那块屏」的工作区（AREAS，同 visibleClampRect 的口径），多屏/任务栏都不会算错。
    {
      const petTop = this.pos.y;
      const petFeet = this.pos.y + this.winH;
      const area = S.resolveRect(AREAS, this.pos.x + this.halfW, this.pos.y + this.halfH);
      const roomAbove = area ? petTop - area.y : petTop;
      const roomBelow = area ? area.y + area.height - petFeet : VIEW.h - petFeet;
      const need = this.bubble.offsetHeight + this.size * 0.09; // 气泡高 + 尖角与间隙
      this.bubble.classList.toggle('is-below', roomAbove < need && roomBelow > roomAbove);
    }
  }
}`,
    },
    // ---- 气泡 CSS：翻面（垂到脚下，箭头翻到顶部） ----
    {
      id: 'css-below',
      file: HTML,
      first: `      .pet-bub-row {`,
      next: `      /* ${tag('css-below')} 翻面：气泡垂在宠物脚下（贴屏幕顶边时用，否则往上长的气泡会被屏幕裁掉） */
      .pet-bubble.is-below {
        bottom: auto;
        top: calc(var(--pet-size, 462px) * 0.64);
      }
      /* 箭头也跟着翻：原箭头在泡底、朝下指宠物头；垂到脚下后要挪到泡顶、朝上指宠物脚 */
      .pet-bubble.is-below::after {
        top: calc(var(--pet-size, 462px) * -0.017);
        bottom: auto;
        border-top: none;
        border-bottom: calc(var(--pet-size, 462px) * 0.017) solid rgba(255, 255, 255, 0.92);
      }
      .pet-bub-row {`,
    },
    // ---- 工作状态：文案与动画解耦（① 文案每次 tick 都刷新） ----
    {
      id: 'work-text-refresh',
      file: E,
      // events.js 上游与 CC Switch 版都**没动过**这段，所以 first 对两条安装路径都成立
      first: `  // 气泡文本：任务详情（todo/write 提供）优先，否则从条目级 workStatusTexts[档位]（数组）随机抽一句；
  // 整字段/整档缺失 = 不弹文本，只播动画（与浏览器同一语义）。
  const textGroup = Array.isArray(this.pet.workStatusTexts) ? this.pet.workStatusTexts[idx] : undefined;
  const configuredText =
    Array.isArray(textGroup) && textGroup.length > 0
      ? textGroup[Math.floor(Math.random() * textGroup.length)]
      : undefined;
  this.workText = (snapshot && snapshot.task) || configuredText || null;`,
      next: `  // 气泡文本：任务详情（todo/write 提供）优先，否则从条目级 workStatusTexts[档位]（数组）随机抽一句；
  // 整字段/整档缺失 = 不弹文本，只播动画（与浏览器同一语义）。
  const textGroup = Array.isArray(this.pet.workStatusTexts) ? this.pet.workStatusTexts[idx] : undefined;
  // ${tag('work-text-refresh')} 文案与动画解耦（其一）：**文案每次 tick 都刷新**。
  //   宿主（lib/host.mjs → lib/hermes.mjs workState()）在"状态或任务变了"时推进 ts，客户端才 tick，
  //   所以同一档位里换任务（在写 a.md → 在写 b.md）也会来 tick。文案必须跟着刷，
  //   否则"这一轮在干什么"永远停在第一次那条。
  //   但配置兜底句只在档位切换时重抽 —— 让它在 tick 里随机重抽会每秒闪一句。
  const configuredText =
    !stateChanged && this.workText !== null
      ? this.workText
      : Array.isArray(textGroup) && textGroup.length > 0
        ? textGroup[Math.floor(Math.random() * textGroup.length)]
        : undefined;
  this.workText = (snapshot && snapshot.task) || configuredText || null;`,
    },
    // ---- 工作状态：文案与动画解耦（② 动画只在档位变化时切） ----
    {
      id: 'work-anim-per-state',
      file: E,
      first: `  const rotating = !terminal && Array.isArray(slot) && slot.length > 1;
  if (terminal || rotating) this.playOnce(name);
  else this.switchTo(name, false); // 进行中循环播（单动画/单候选档位）`,
      next: `  // ${tag('work-anim-per-state')} 文案与动画解耦（其二）：**动画只在档位真的变了时才切**。
  //   原实现每次 workTick 都 stopMove() + playOnce/switchTo，而宿主每个事件都推进 ts
  //   （实测一次工具循环里 2~4 秒一个事件：tool_call → tool_result → tool_call …）。
  //   档位动画实测时长 = 10.04 秒（出错档 4.92 秒，tools/probe-webm-duration.mjs 可复现），
  //   每 3 秒从头重播 ⇒ 永远只播到前 30%，观感是"卡住抖动"而不是"在忙碌"。
  //   档位没变就什么都不做：动画自己 loop（单候选），或由 handleEnded 轮换到下一候选。
  if (stateChanged) {
    const rotating = !terminal && Array.isArray(slot) && slot.length > 1;
    if (terminal || rotating) this.playOnce(name);
    else this.switchTo(name, false); // 进行中循环播（单动画/单候选档位）
  }`,
    },
    // ---- 器灵应节①：把有固定日期的节令动画从随机池摘出，交给日历 ----
    // 原生「时节」池装了 21 个动画，但**代码里没有任何日期逻辑** ——
    // 唯一的消费点是 pickWeightedCategory() 的加权随机抽（grep lunar|农历|节日|festival 零命中）。
    // 于是中秋可能堆雪人、端午可能吃月饼。摘出去 ≠ 删掉：素材还在 assets/webm/，
    // 只是不再随机撞见，改由宿主在当天用 pets.<id>.anim 显式触发（见 lib/festivals.mjs）。
    {
      id: 'festival-pool',
      file: CFG,
      first: `      { "id": "时节", "weight": 14, "actions": [
        "被落叶淹没", "中秋赏月吃月饼", "堆雪人", "放烟花", "吃粽子", "吃年糕", "吃青团",
        "吃腊八粥", "吃重阳糕", "收红包", "写福字", "穿针乞巧", "舞狮头", "讨糖南瓜灯",
        "插茱萸赏菊", "放河灯", "萌化小幽灵", "装点圣诞树", "放孔明灯", "吃汤圆", "吃饺子"
      ] },`,
      next: `      // ${tag('festival-pool')} 「时节」池只留**没有固定日期**的季节泛化动画。
      //   其余 19 个（16 个中国传统节令 + 万圣×2 + 圣诞）退出随机链，
      //   改由宿主按日历触发 —— 一年一遇才有仪式感，随机撞见反而像 bug。
      { "id": "时节", "weight": 2, "actions": [
        "被落叶淹没", "堆雪人"
      ] },`,
    },
    // ---- 器灵应节②：把摘掉的 12 分补回来，保住各池 weight 合计 100 ----
    // 时节 14→2 少了 12 分；不补的话各池合计只有 88，随机链整体概率走样。
    // 补到「玩耍」上（原 20，动画最多、最"日常"的一池）。
    {
      id: 'festival-weight',
      file: CFG,
      first: `      { "id": "玩耍", "weight": 20, "actions": [`,
      next: `      // ${tag('festival-weight')} 时节池 14→2，少的 12 分并进「玩耍」（20→32），
      //   保证各池 weight 合计仍是 100（合计不足会让随机链整体概率走样）。
      { "id": "玩耍", "weight": 32, "actions": [`,
    },
    // ---- 器灵应节③：权重算式写在注释里，不同步就成了"注释与事实不符" ----
    {
      id: 'festival-weight-note',
      file: CFG,
      first: `  // 当前：10 + 5 + 5 + (20+20+16+14+10=80) = 100`,
      next: `  // 当前：10 + 5 + 5 + (20+32+16+2+10=80) = 100
  // ${tag('festival-weight-note')} 「玩耍」20→32、「时节」14→2：后者只留季节泛化动画，
  //   有固定日期的 19 个已退出随机链，由宿主按日历触发（lib/festivals.mjs）。`,
    },
    // ══════════════════════════════════════════════════════════════════
    // 久坐提醒：面板（宿主 lib/sit.mjs 推进 → sections.sit → 这里渲染）
    // ══════════════════════════════════════════════════════════════════
    // ---- ① 叶子读取 ----
    // sections.sit 的 data 就是宿主 status() 的返回值，字段名必须两边对齐。
    {
      id: 'sit-read',
      file: S,
      first: `function readAnim(leaf$1) {`,
      next: [
        `/* ${tag('sit-read')} 久坐叶子 → 面板字段（字段名跟宿主 lib/sit.mjs 的 status() 对齐，改一边要改另一边） */`,
        `function readSit(leaf$1) {`,
        `\tif (!leaf$1 || !leaf$1.data || typeof leaf$1.data !== "object") return null;`,
        `\tconst d = leaf$1.data;`,
        `\tif (typeof d.phase !== "string") return null;`,
        `\tconst num = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb);`,
        `\treturn {`,
        `\t\tphase: d.phase,`,
        `\t\tenabled: d.enabled !== false,`,
        `\t\tintervalMin: num(d.intervalMin, 45),`,
        `\t\tsitMinutes: Math.max(0, num(d.sitMinutes, 0)),`,
        `\t\tstandMin: num(d.standMin, 5),`,
        `\t\tsnoozeMin: num(d.snoozeMin, 10),`,
        `\t\tstandLeftSec: Math.max(0, num(d.standLeftSec, 0)),`,
        `\t\tmutedUntil: Math.max(0, num(d.mutedUntil, 0)),`,
        `\t\tbreatheUrl: typeof d.breatheUrl === "string" ? d.breatheUrl : ""`,
        `\t};`,
        `}`,
        `function readAnim(leaf$1) {`,
      ].join('\n'),
    },
    // ---- ② 面板组件（仿 mountContextMenu：自建军 root、自己管显隐，不碰别处 DOM） ----
    {
      id: 'sit-panel',
      file: S,
      first: `async function postAction(baseUrl, body) {`,
      next: [
        `/* ${tag('sit-panel')} 久坐面板：两行按钮，点哪个由调用方决定（组件本身不发请求）。`,
        ` *   为什么不用 mountContextMenu：那是"贴着鼠标的菜单树"，而这里是"贴着头顶的常驻卡片"，`,
        ` *   定位、关闭时机、按钮语义都不一样，硬套只会互相拖累。`,
        ` *   为什么分两行：第一行是"我照做了"（站起来），第二行是"这次不做"（重新计时/稍后/不站了）。`,
        ` *   五个按钮挤一行会被压成两行字，读起来像乱码。 */`,
        `function mountSitPanel(opts) {`,
        `\tconst o = opts || {};`,
        `\tconst onAction = typeof o.onAction === "function" ? o.onAction : function () {};`,
        `\tconst root = document.createElement("div");`,
        `\troot.className = "dsh-pet-sit";`,
        `\troot.addEventListener("contextmenu", function (e) { e.preventDefault(); });`,
        `\tconst head = document.createElement("div");`,
        `\thead.className = "dsh-pet-sit-head";`,
        `\tconst sub = document.createElement("div");`,
        `\tsub.className = "dsh-pet-sit-sub";`,
        `\tconst btns = document.createElement("div");`,
        `\tbtns.className = "dsh-pet-sit-btns";`,
        `\tconst btns2 = document.createElement("div");`,
        `\tbtns2.className = "dsh-pet-sit-btns is-sub";`,
        `\tconst mk = function (row, label, action, mod) {`,
        `\t\tconst b = document.createElement("button");`,
        `\t\tb.type = "button";`,
        `\t\tb.className = "dsh-pet-sit-btn" + (mod ? " " + mod : "");`,
        `\t\tb.textContent = label;`,
        `\t\tb.addEventListener("click", function (e) {`,
        `\t\t\te.preventDefault();`,
        `\t\t\te.stopPropagation();`,
        `\t\t\tonAction(action);`,
        `\t\t});`,
        `\t\trow.appendChild(b);`,
        `\t\treturn b;`,
        `\t};`,
        `\t// 第一行：真站起来了（主按钮）`,
        `\tmk(btns, "开始呼吸", "breathe", "is-primary");`,
        `\tmk(btns, "我已经站了", "stood", "");`,
        `\t// 第二行：这次不打算正经站 —— 三个轻量出路`,
        `\t//   重新计时：我刚动了一下，从现在重算；不站了：认了这次，满一个间隔再说；`,
        `\t//   稍后：短推迟，10 分钟后还问`,
        `\tmk(btns2, "重新计时", "reset", "is-ghost");`,
        `\tconst bSnooze = mk(btns2, "稍后", "snooze", "is-ghost");`,
        `\tmk(btns2, "不站了", "dismiss", "is-ghost");`,
        `\troot.appendChild(head);`,
        `\troot.appendChild(sub);`,
        `\troot.appendChild(btns);`,
        `\troot.appendChild(btns2);`,
        `\troot.style.display = "none";`,
        `\tlet timer = null;`,
        `\tlet baseMin = 0;`,
        `\tlet openedAt = 0;`,
        `\tlet mode = "remind";`,
        `\tlet standMin = 5;`,
        `\tlet standLeft = 0;`,
        `\tconst mmss = function (sec) {`,
        `\t\tconst s = Math.max(0, Math.floor(sec));`,
        `\t\tconst m = Math.floor(s / 60);`,
        `\t\tconst r = s % 60;`,
        `\t\treturn m + ":" + (r < 10 ? "0" + r : "" + r);`,
        `\t};`,
        `\tconst paint = function () {`,
        `\t\tif (mode === "standing") {`,
        `\t\t\t// 站立态：倒计时。必须**本地走秒** —— 宿主只在 phase 变化时写 S，`,
        `\t\t\t// 等它推新的 standLeftSec 就得等到站完，那这个倒计时等于摆设。`,
        `\t\t\tconst used = openedAt ? Math.floor((Date.now() - openedAt) / 1000) : 0;`,
        `\t\t\tconst left = Math.max(0, standLeft - used);`,
        `\t\t\thead.textContent = left > 0 ? "正在站 " + mmss(left) : "站够了";`,
        `\t\t\tsub.textContent = left > 0 ? "站满 " + standMin + " 分钟就好" : "辛苦了，可以坐回去";`,
        `\t\t\treturn;`,
        `\t\t}`,
        `\t\tconst extra = openedAt ? Math.floor((Date.now() - openedAt) / 60000) : 0;`,
        `\t\tconst total = baseMin + extra;`,
        `\t\t// 满 0 分钟只会出现在「现在试一下提醒」这种预览里 —— 写成"坐了 0 分钟"像在糊弄人`,
        `\t\thead.textContent = total < 1 ? "该起来动一动了" : "坐了 " + total + " 分钟";`,
        `\t};`,
        `\tconst stop = function () {`,
        `\t\tif (timer !== null) { clearInterval(timer); timer = null; }`,
        `\t};`,
        `\treturn {`,
        `\t\troot: root,`,
        `\t\topen: function () {`,
        `\t\t\troot.style.display = "block";`,
        `\t\t\topenedAt = Date.now();`,
        `\t\t\tpaint();`,
        `\t\t\tstop();`,
        `\t\t\t// 两种形态都要走秒：提醒态算"坐了多久"（分钟级），站立态算倒计时（秒级），`,
        `\t\t\t// 统一 1 秒重绘一次 —— 只是改一个 textContent，开销可以忽略。`,
        `\t\t\ttimer = setInterval(paint, 1000);`,
        `\t\t},`,
        `\t\tclose: function () {`,
        `\t\t\troot.style.display = "none";`,
        `\t\t\tstop();`,
        `\t\t\topenedAt = 0;`,
        `\t\t},`,
        `\t\t/** 两种形态（见 events.js 的 applySitLeaf）：`,
        `\t\t *   remind   → 坐了 N 分钟 + 两行五个按钮`,
        `\t\t *   standing → 正在站 4:32 的倒计时，按钮全部藏起来`,
        `\t\t *   站立态**藏按钮**是关键：上一版在站立态留着"我已经站了"，结果点完面板没变化，`,
        `\t\t *   让人以为没点上（实测连点三次）。现在点完整个面板换了张脸，就不会认错了。 */`,
        `\t\tupdate: function (st) {`,
        `\t\t\tif (!st) return;`,
        `\t\t\tmode = st.phase === "standing" ? "standing" : "remind";`,
        `\t\t\troot.className = "dsh-pet-sit" + (mode === "standing" ? " is-standing" : "");`,
        `\t\t\tbtns.style.display = mode === "standing" ? "none" : "";`,
        `\t\t\tbtns2.style.display = mode === "standing" ? "none" : "";`,
        `\t\t\tstandMin = Math.max(1, st.standMin || 5);`,
        `\t\t\tstandLeft = Math.max(0, st.standLeftSec || 0);`,
        `\t\t\tbaseMin = Math.max(0, Math.round(st.sitMinutes || 0));`,
        `\t\t\tbSnooze.textContent = "稍后 " + (st.snoozeMin || 10) + " 分钟";`,
        `\t\t\tsub.textContent = "起来站 " + standMin + " 分钟，顺便做个呼吸";`,
        `\t\t\tpaint();`,
        `\t\t}`,
        `\t};`,
        `}`,
        `/* ${tag('sit-input')} 数字输入卡：菜单里点「间隔 45 分钟…」弹出来，填完回写宿主。`,
        ` *   为什么不用 window.prompt：Electron 渲染进程里根本没有 prompt（调用即报错）。`,
        ` *   为什么不直接在原生菜单树里塞输入框：那要改 buildPanel 那条通用路径，`,
        ` *   影响的是所有菜单（含动画点播那几十项）—— 独立一张卡风险小得多。`,
        ` *   为什么要显式 focus：桌宠窗口平时不抢焦点，input 不 focus 就打不进字。 */`,
        `function mountSitInput(opts) {`,
        `\tconst o = opts || {};`,
        `\tconst onOk = typeof o.onOk === "function" ? o.onOk : function () {};`,
        `\tconst onCancel = typeof o.onCancel === "function" ? o.onCancel : function () {};`,
        `\tconst root = document.createElement("div");`,
        `\troot.className = "dsh-pet-sit dsh-pet-sitinput";`,
        `\troot.addEventListener("contextmenu", function (e) { e.preventDefault(); });`,
        `\tconst title = document.createElement("div");`,
        `\ttitle.className = "dsh-pet-sit-head";`,
        `\tconst field = document.createElement("div");`,
        `\tfield.className = "dsh-pet-sitinput-field";`,
        `\tconst input = document.createElement("input");`,
        `\tinput.type = "number";`,
        `\tinput.inputMode = "numeric";`,
        `\tinput.className = "dsh-pet-sitinput-box";`,
        `\tconst unit = document.createElement("span");`,
        `\tunit.className = "dsh-pet-sitinput-unit";`,
        `\tfield.appendChild(input);`,
        `\tfield.appendChild(unit);`,
        `\tconst hint = document.createElement("div");`,
        `\thint.className = "dsh-pet-sit-sub";`,
        `\tconst btns = document.createElement("div");`,
        `\tbtns.className = "dsh-pet-sit-btns";`,
        `\tconst mk = function (label, cls, fn) {`,
        `\t\tconst b = document.createElement("button");`,
        `\t\tb.type = "button";`,
        `\t\tb.className = "dsh-pet-sit-btn " + cls;`,
        `\t\tb.textContent = label;`,
        `\t\tb.addEventListener("click", function (e) { e.preventDefault(); e.stopPropagation(); fn(); });`,
        `\t\tbtns.appendChild(b);`,
        `\t\treturn b;`,
        `\t};`,
        `\tmk("取消", "is-ghost", function () { onCancel(); });`,
        `\tlet cfg = {};`,
        `\tconst clamp = function (n) {`,
        `\t\tconst v = Math.round(Number(n));`,
        `\t\tif (!Number.isFinite(v)) return null;`,
        `\t\treturn Math.min(cfg.max, Math.max(cfg.min, v));`,
        `\t};`,
        `\tconst submit = function () {`,
        `\t\tconst v = clamp(input.value);`,
        `\t\tif (v === null) { hint.textContent = "填个数字"; input.focus(); return; }`,
        `\t\tonOk(v);`,
        `\t};`,
        `\tmk("确定", "is-primary", function () { submit(); });`,
        `\tinput.addEventListener("keydown", function (e) {`,
        `\t\te.stopPropagation(); // 别让 Esc / 回车 漏给菜单和窗口快捷键`,
        `\t\tif (e.key === "Enter") { e.preventDefault(); submit(); }`,
        `\t\telse if (e.key === "Escape") { e.preventDefault(); onCancel(); }`,
        `\t});`,
        `\t// number 输入框滚轮会悄悄改值（默认行为），鼠标一滑就变成 46 —— 直接禁掉`,
        `\tinput.addEventListener("wheel", function (e) { e.preventDefault(); }, { passive: false });`,
        `\troot.appendChild(title);`,
        `\troot.appendChild(field);`,
        `\troot.appendChild(hint);`,
        `\troot.appendChild(btns);`,
        `\troot.style.display = "none";`,
        `\treturn {`,
        `\t\troot: root,`,
        `\t\topen: function (c) {`,
        `\t\t\tcfg = c || {};`,
        `\t\t\ttitle.textContent = cfg.title || "填个数字";`,
        `\t\t\tunit.textContent = cfg.unit || "";`,
        `\t\t\tinput.min = String(cfg.min);`,
        `\t\t\tinput.max = String(cfg.max);`,
        `\t\t\tinput.value = String(cfg.value);`,
        `\t\t\thint.textContent = cfg.min + " – " + cfg.max + " " + (cfg.unit || "");`,
        `\t\t\troot.style.display = "block";`,
        `\t\t\tsetTimeout(function () { input.focus(); input.select(); }, 0);`,
        `\t\t},`,
        `\t\tclose: function () { root.style.display = "none"; },`,
        `\t};`,
        `}`,
        `async function postAction(baseUrl, body) {`,
      ].join('\n'),
    },
    // ---- ③ 导出（新加的必须挂到 exports，否则 window.PetShared 上取不到） ----
    {
      id: 'sit-exports',
      file: S,
      first: `exports.readSay = readSay`,
      next: `exports.readSay = readSay
// ${tag('sit-exports')} 久坐：叶子读取 + 数字输入卡 + 面板组件
exports.readSit = readSit
exports.mountSitInput = mountSitInput
exports.mountSitPanel = mountSitPanel`,
    },
    // ---- ④ 宠物：面板的开关 + 「在用输入」信号 ----
    // busy 必须算上 sitOpen：面板挂在窗口余量区（宠物身体之外），一旦翻回穿透，
    // 鼠标还没移到按钮上就已经点不到了 —— 跟菜单/对话窗同一个道理。
    {
      id: 'sit-sprite',
      file: SP,
      first: `  inputBusy() {
    return this.dragState.active || this.menuOpen || this.chatOpen;
  }`,
      next: `  // ${tag('sit-sprite')} 久坐面板：开/关 + 按钮动作。
  //   onSitAction 里**先关面板再发请求**：宿主那边可能要 100~300ms，面板挂着会让人以为没点上。
  //
  //   ⚠ 两个占用位，都贴在宠物头顶的同一处，不能同时亮：
  //     sitPanelShown —— 提醒 / 站立倒计时面板
  //     sitInputOpen  —— 数字输入卡（右键「间隔… / 站立… / 静音…」点开）
  //   对外只暴露一个 **sitOpen = 久坐 UI 正占着这个窗口**：穿透判定只认它
  //   （见 inputBusy / onMouseMove）—— 输入卡要是没算进去，光标一离开宠物身体就翻回穿透，
  //   打字打到一半窗口就收不到鼠标/键盘了。
  showSitPanel(state) {
    if (!this.sitPanel) {
      const self = this;
      this.sitPanel = S.mountSitPanel({
        onAction: function (name) { self.onSitAction(name); },
      });
      this.el.appendChild(this.sitPanel.root);
    }
    this.sitState = state;
    this.sitPanel.update(state);
    // 输入卡亮着就先别抢位置（内容照更新，等它关了自然就出来）
    if (this.sitInputOpen) return;
    this.sitPanel.open();
    this.sitPanelShown = true;
    this.sitOpen = true;
    this.syncInputBusy();
  }

  hideSitPanel() {
    if (this.sitPanel) this.sitPanel.close();
    if (!this.sitPanelShown) return; // 面板本来就没亮（也许正亮着输入卡）：别顺手把 sitOpen 归零
    this.sitPanelShown = false;
    if (this.sitInputOpen) return;
    this.sitOpen = false;
    this.syncInputBusy();
  }

  showSitInput(cfg) {
    if (!this.sitInput) {
      const self = this;
      this.sitInput = S.mountSitInput({
        onOk: function (v) { self.onSitInputOk(v); },
        onCancel: function () { self.hideSitInput(); },
      });
      this.el.appendChild(this.sitInput.root);
    }
    this.sitInputCfg = cfg || {};
    // 记录"进来之前面板亮着没有"：改完间隔要能把面板放回去，
    // 否则点一下设置头顶那块就没了，看起来像被点坏了。
    this.sitInputRestorePanel = !!this.sitPanelShown;
    if (this.sitPanelShown && this.sitPanel) this.sitPanel.close();
    this.sitPanelShown = false;
    this.sitInputOpen = true;
    this.sitOpen = true;
    this.syncInputBusy();
    this.sitInput.open(this.sitInputCfg);
  }

  hideSitInput() {
    if (!this.sitInputOpen) return;
    this.sitInputOpen = false;
    if (this.sitInput) this.sitInput.close();
    this.sitOpen = false;
    this.syncInputBusy();
    const st = this.sitState;
    const back = this.sitInputRestorePanel && st && (st.phase === 'remind' || st.phase === 'standing');
    this.sitInputRestorePanel = false;
    if (back) this.showSitPanel(st);
  }

  /** 输入卡点了「确定」：按 target 翻成宿主认的两种 body（config / mute）。 */
  onSitInputOk(v) {
    const cfg = this.sitInputCfg || {};
    const key = String(cfg.target || '');
    const url = (typeof BASE === 'string' ? BASE : '') + '/sit';
    const body = key === 'mute' ? { action: 'mute', min: v } : { action: 'config', config: {} };
    if (key !== 'mute') body.config[key] = v;
    this.hideSitInput();
    void S.postAction(url, body).then(function () {
      if (typeof pollStateNow === 'function') pollStateNow();
    });
  }

  onSitAction(name) {
    const self = this;
    const st = this.sitState || {};
    const url = (typeof BASE === 'string' ? BASE : '') + '/sit';
    this.hideSitPanel();
    void S.postAction(url, { action: name }).then(function () {
      // 呼吸页必须由这里开：宿主是纯 Node 服务，碰不到系统浏览器
      if (name === 'breathe' && st.breatheUrl) {
        if (window.petBridge) window.petBridge.openDshSite(st.breatheUrl);
        else window.open(st.breatheUrl, '_blank');
      }
      // 动作完立刻拉一拍 /state，面板不用等下一个 1s 才变样
      if (typeof pollStateNow === 'function') pollStateNow();
    });
  }

  inputBusy() {
    return this.dragState.active || this.menuOpen || this.chatOpen || this.sitOpen;
  }`,
    },
    // ---- ⑤ 鼠标判定：面板开着时整窗保持可交互（同菜单/对话窗） ----
    {
      id: 'sit-mousemove',
      file: SP,
      first: `    if (this.menuOpen || this.chatOpen) {`,
      next: `    // ${tag('sit-mousemove')} 久坐面板开着：整窗可交互（面板在身体外侧，按命中区判定会被翻回穿透）
    if (this.menuOpen || this.chatOpen || this.sitOpen) {`,
    },
    // ---- ⑤·b 右键菜单：「久坐提醒」子菜单（设置入口） ----
    // 为什么放在菜单里而不是做成常驻按钮：桌宠身上没有常驻工具条，右键是它唯一稳定的入口。
    // 为什么用**子菜单**而不是再加一个面板：菜单组件本来就支持分支节点（children），
    // 当前值用 ✓ 标在文案里 —— 不新增组件、不新增 DOM、关掉菜单就干净。
    {
      id: 'sit-menu',
      file: SP,
      first: `    const tree = tools.concat(S.buildMenuTree(this.animations));`,
      next: `    // ${tag('sit-menu')} 久坐提醒：设置入口（间隔 / 站立时长 / 静音 / 开关 / 试一次）
    //   当前值从 this.sitState 取 —— applySitLeaf 每个叶子都会缓存一份（见 events.js）。
    {
      const st = this.sitState || {};
      const iv = Number(st.intervalMin) || 45;
      const sd = Number(st.standMin) || 5;
      const on = st.enabled !== false;
      const muted = Number(st.mutedUntil) > Date.now();
      // 间隔/站立/静音都改成「点开自己填」，不再给固定档位 ——
      // 45 分钟对一个人是提醒、对另一个人就是打扰，写死的档位永远差一档。
      // 当前值直接写进菜单文案，一眼就能看到现在是多少，也不用再靠 ✓ 标记。
      const kids = [
        {
          label: '间隔 ' + iv + ' 分钟…',
          action: 'sit-input',
          config: { target: 'intervalMin', title: '连续坐多久就提醒你', unit: '分钟', min: 5, max: 240, value: iv },
        },
        {
          label: '站立 ' + sd + ' 分钟…',
          action: 'sit-input',
          config: { target: 'standMin', title: '每次站起来要待多久', unit: '分钟', min: 1, max: 60, value: sd },
        },
      ];
      if (muted) {
        kids.push({ label: '取消静音', action: 'sit-act', config: { name: 'unmute' } });
      } else {
        kids.push({
          label: '静音…',
          action: 'sit-input',
          config: { target: 'mute', title: '安静多久再提醒', unit: '分钟', min: 5, max: 720, value: Number(st.muteMin) || 120 },
        });
      }
      if (on) kids.push({ label: '现在试一下提醒', action: 'sit-act', config: { name: 'remind-now' } });
      kids.push({
        label: on ? '关闭久坐提醒' : '开启久坐提醒',
        action: 'sit-config',
        config: { enabled: !on },
      });
      // 插在「查看用量与余额」之后（没有余额项就是「打开面板」之后）。
      // 不能用 push：工具区后面还有退出/重载，设置项排在那里会离互动项太远。
      tools.splice(this.pet.balanceEnabled ? 2 : 1, 0, {
        label: '久坐提醒' + (on ? (muted ? '（静音中）' : '') : '（已关）'),
        children: kids,
      });
    }
    const tree = tools.concat(S.buildMenuTree(this.animations));`,
    },
    // ---- ⑤·c 右键菜单动作：久坐设置项 ----
    {
      id: 'sit-menu-action',
      file: SP,
      first: `  onMenuAction(leaf) {
    this.closeMenu();`,
      next: `  onMenuAction(leaf) {
    this.closeMenu();
    // ${tag('sit-menu-action')} 久坐设置项：改配置 / 触发动作 / 开数字输入卡，三条都打宿主同一个 /sit。
    //   改完立刻拉一拍 /state，不然要等下一个 1s —— 改间隔这种"看得见结果"的操作，
    //   等一秒会让人怀疑没点上。
    //   为什么输入卡走这里而不是在原菜单里放 <input>：菜单树是通用组件（几十项动画点播也在用），
    //   往里塞表单要改那条公共路径；独立一张卡，出问题也只影响久坐这一处。
    if (leaf.action === 'sit-input') {
      this.showSitInput(leaf.config || {});
      return;
    }
    if (leaf.action === 'sit-config' || leaf.action === 'sit-act') {
      const c = leaf.config || {};
      const body =
        leaf.action === 'sit-config'
          ? { action: 'config', config: c }
          : { action: String(c.name || ''), min: c.min };
      void S.postAction((typeof BASE === 'string' ? BASE : '') + '/sit', body).then(function () {
        if (typeof pollStateNow === 'function') pollStateNow();
      });
      return;
    }`,
    },
    // ---- ⑥ 状态分发：sections.sit → 各宠物开关面板 ----
    {
      id: 'sit-dispatch',
      file: E,
      first: `      else if (change.path === 'sections.workStatus') applyWorkStatusLeaf(change.leaf);`,
      // ⚠ 这条的 next 必须自带 marker：first 那行在 next 里原样保留，没有 marker 的话
      //   幂等判定永远认不出"已经打过了"，重跑会一遍遍往里插 applySitLeaf。
      next: `      else if (change.path === 'sections.workStatus') applyWorkStatusLeaf(change.leaf);
      // ${tag('sit-dispatch')} 久坐叶子 → 面板显隐（函数见下面的 applySitLeaf）
      else if (change.path === 'sections.sit') applySitLeaf(change.leaf);`,
    },
    {
      id: 'sit-events',
      file: E,
      first: `/** 说话叶子 → 对应宠物播说话动画 + 气泡（碎碎念/命令气泡/对话回复三合一）。`,
      next: `/** ${tag('sit-events')} 久坐叶子 → 面板显隐。
 *  两种形态（面板组件按 phase 自己切）：
 *    remind   → 坐了 N 分钟 + 五个按钮（"点完就完事"）
 *    standing → 正在站 4:32 的倒计时，按钮全部藏起来
 *  其他态（idle / done）一律收起。
 *
 *  ⚠ 这块改过一次主意，两次都是被同一件事逼的：
 *    ① 最早 standing 也挂面板（内容仍是"坐了 N 分钟 + 按钮"）→ 点完按钮画面没有任何变化，
 *       她以为没点上，实测连点三次（cycleClosed 挡住了重复落盘）→ 干脆 standing 不挂面板；
 *    ② 但不挂面板又变成"点了之后不知道还要站多久，只能干等" —— 所以现在**挂倒计时面板**。
 *       关键是形态要明显不同（大字倒计时 + 没有按钮），才不会被当成"没点上"。
 */
function applySitLeaf(leaf) {
  const st = S.readSit(leaf);
  if (!st) return;
  const show = st.phase === 'remind' || st.phase === 'standing';
  for (const s of sprites) {
    // 不管亮不亮面板都要缓存：右键菜单里的「久坐提醒」子菜单要靠它显示当前间隔/开关，
    // 而双击启动时宿主早就推送过 sit 叶子了（客户端首拉只记基线），缓存不上就永远显示默认值。
    s.sitState = st;
    if (show) s.showSitPanel(st);
    else s.hideSitPanel();
  }
}

/** 说话叶子 → 对应宠物播说话动画 + 气泡（碎碎念/命令气泡/对话回复三合一）。`,
    },
    // ---- ⑥·b 首次连上时也要分发一次 sit 叶子（它不是"事件"，是"状态"） ----
    {
      id: 'sit-baseline',
      file: E,
      first: `    if (stateBaseline === null) {
      stateBaseline = S.flattenCounters(s); // 首拉：只记基线，不渲染（避免启动/重载时重放旧气泡）
      return;
    }`,
      next: `    if (stateBaseline === null) {
      stateBaseline = S.flattenCounters(s); // 首拉：只记基线，不渲染（避免启动/重载时重放旧气泡）
      // ${tag('sit-baseline')} 但久坐叶子是**状态**不是事件：桌宠通常是后于宿主起来的，
      //   宿主那一次首写早就发生过，基线一记就再也不会以"变化"的形式出现 ——
      //   结果右键菜单在第一次提醒之前永远拿不到"当前间隔几分钟"。这里补发一次（只读，不弹气泡）。
      if (s && s.sections && s.sections.sit) applySitLeaf(s.sections.sit);
      return;
    }`,
    },
    // ---- ⑦ 面板样式（跟随 --pet-size 等比缩放，跟气泡同一套字号锚点） ----
    {
      id: 'sit-css',
      file: HTML,
      first: `      /* 配置错误提示（大声报错，不做静默兜底）：配置缺失/非法时显示，每 5s 自动重试 */`,
      next: `      /* ${tag('sit-css')} 久坐面板：贴头顶（与气泡同一锚点），三个按钮。
         宽度按最长那句按钮文案留够 —— 0.44 的时候「开始呼吸」被挤成两行，很难看。
         字号/圆角/阴影全部跟 var(--pet-size) 等比，换宠物尺寸不用重调。 */
      .dsh-pet-sit {
        position: absolute;
        left: 50%;
        transform: translateX(-50%);
        bottom: calc(100% - var(--pet-size, 462px) * 0.108);
        min-width: calc(var(--pet-size, 462px) * 0.62);
        max-width: calc(var(--pet-size, 462px) * 0.84);
        padding: calc(var(--pet-size, 462px) * 0.03) calc(var(--pet-size, 462px) * 0.034);
        border-radius: calc(var(--pet-size, 462px) * 0.035);
        background: rgba(255, 255, 255, 0.96);
        color: #2b2b2b;
        font-family:
          'ShangshouSoftCandy', 'Yuanti SC', 'YouYuan', '幼圆', 'Comic Sans MS', 'PingFang SC', 'Microsoft YaHei',
          sans-serif;
        z-index: 5;
        pointer-events: auto;
        text-align: center;
        box-shadow:
          0 calc(var(--pet-size, 462px) * 0.009) calc(var(--pet-size, 462px) * 0.035) rgba(0, 0, 0, 0.16),
          0 1px 3px rgba(0, 0, 0, 0.08);
      }
      .dsh-pet-sit-head {
        font-size: calc(var(--pet-size, 462px) * 0.042);
        line-height: 1.4;
        white-space: nowrap;
      }
      .dsh-pet-sit-sub {
        margin-top: calc(var(--pet-size, 462px) * 0.008);
        font-size: calc(var(--pet-size, 462px) * 0.030);
        line-height: 1.5;
        color: rgba(43, 43, 43, 0.62);
      }
      /* 站立态：面板收窄、倒计时字号放大。
         目的不只是好看 —— 要让"点下去之后"和"点之前"在视觉上明显是两个东西，
         否则会像上一版那样被当成"没点上"。 */
      .dsh-pet-sit.is-standing {
        min-width: calc(var(--pet-size, 462px) * 0.40);
        max-width: calc(var(--pet-size, 462px) * 0.66);
        padding-bottom: calc(var(--pet-size, 462px) * 0.028);
      }
      .dsh-pet-sit.is-standing .dsh-pet-sit-head {
        font-size: calc(var(--pet-size, 462px) * 0.055);
        letter-spacing: 0.01em;
      }
      .dsh-pet-sit-btns {
        display: flex;
        gap: calc(var(--pet-size, 462px) * 0.014);
        margin-top: calc(var(--pet-size, 462px) * 0.024);
      }
      /* 第二行（重新计时 / 稍后 / 不站了）：比第一行轻一档，
         让"我站起来了"和"这次不做"在视觉上先分开，不至于五个按钮糊成一排。 */
      .dsh-pet-sit-btns.is-sub {
        margin-top: calc(var(--pet-size, 462px) * 0.012);
      }
      .dsh-pet-sit-btns.is-sub .dsh-pet-sit-btn {
        flex: 1 1 0;
        font-size: calc(var(--pet-size, 462px) * 0.025);
        padding-top: calc(var(--pet-size, 462px) * 0.012);
        padding-bottom: calc(var(--pet-size, 462px) * 0.012);
        background: transparent;
        color: rgba(43, 43, 43, 0.72);
      }
      .dsh-pet-sit-btns.is-sub .dsh-pet-sit-btn:hover {
        background: rgba(43, 43, 43, 0.09);
        color: #2b2b2b;
      }
      .dsh-pet-sit-btn {
        flex: 1 1 0;
        min-width: 0;
        border: 0;
        border-radius: calc(var(--pet-size, 462px) * 0.022);
        padding: calc(var(--pet-size, 462px) * 0.019) calc(var(--pet-size, 462px) * 0.012);
        font-family: inherit;
        font-size: calc(var(--pet-size, 462px) * 0.028);
        line-height: 1.4;
        white-space: nowrap;
        background: rgba(43, 43, 43, 0.07);
        color: #2b2b2b;
        cursor: pointer;
        transition: background 0.15s ease;
      }
      .dsh-pet-sit-btn:hover {
        background: rgba(43, 43, 43, 0.13);
      }
      .dsh-pet-sit-btn.is-primary {
        background: #4c8bf5;
        color: #fff;
      }
      .dsh-pet-sit-btn.is-primary:hover {
        background: #3d78db;
      }
      .dsh-pet-sit-btn.is-ghost {
        flex: 0 0 auto;
        padding-left: calc(var(--pet-size, 462px) * 0.022);
        padding-right: calc(var(--pet-size, 462px) * 0.022);
      }
      /* 数字输入卡（右键「间隔… / 站立… / 静音…」点开）：与面板同一锚点、同一张白卡。
         input 用 type=number 但要**藏掉**上下箭头 —— 桌宠窗口本来就小，箭头会把数字挤成两行；
         而且箭头按 1 加减，对"分钟"这种量级毫无意义（45→46 要按 45 下）。
         全局 body 是 user-select:none，输入框这里要显式放开，不然选中/改写手感很怪。 */
      .dsh-pet-sitinput {
        min-width: calc(var(--pet-size, 462px) * 0.50);
        max-width: calc(var(--pet-size, 462px) * 0.74);
      }
      .dsh-pet-sitinput-field {
        display: flex;
        align-items: baseline;
        justify-content: center;
        gap: calc(var(--pet-size, 462px) * 0.012);
        margin-top: calc(var(--pet-size, 462px) * 0.016);
      }
      .dsh-pet-sitinput-box {
        width: calc(var(--pet-size, 462px) * 0.17);
        border: 0;
        border-bottom: 2px solid rgba(76, 139, 245, 0.5);
        background: transparent;
        padding: 0 0 calc(var(--pet-size, 462px) * 0.004);
        font-family: inherit;
        font-size: calc(var(--pet-size, 462px) * 0.055);
        line-height: 1.2;
        color: #2b2b2b;
        text-align: center;
        outline: none;
        -webkit-user-select: text;
        user-select: text;
        appearance: textfield;
        -moz-appearance: textfield;
      }
      .dsh-pet-sitinput-box:focus {
        border-bottom-color: #4c8bf5;
        background: rgba(76, 139, 245, 0.07);
      }
      .dsh-pet-sitinput-box::-webkit-outer-spin-button,
      .dsh-pet-sitinput-box::-webkit-inner-spin-button {
        -webkit-appearance: none;
        margin: 0;
      }
      .dsh-pet-sitinput-unit {
        font-size: calc(var(--pet-size, 462px) * 0.032);
        color: rgba(43, 43, 43, 0.66);
      }
      /* 配置错误提示（大声报错，不做静默兜底）：配置缺失/非法时显示，每 5s 自动重试 */`,
    },
    // ---- ⑧ 点击穿透：可交互区只留宠物身体，窗口四周的透明余量一律穿透 ----
    {
      id: 'hit-zone-note',
      file: PT,
      first: ` *  - 光标在窗口内、宠物外 → **保持当前状态**：否则渲染端自绘的右键菜单/对话弹窗，鼠标一移出身体
 *    就立刻变穿透，点不到；`,
      next: ` *  - 光标在窗口内、宠物外 → **穿透**（${tag('hit-zone-note')}）：余量区不属于宠物，
 *    挡住下层应用就是"宠物周围点不到"；菜单/弹窗/拖拽的可点性由 busy（渲染端上报）兜住，
 *    不靠这里的"保持"——见同文件的 hit-zone 补丁；`,
    },
    {
      id: 'hit-zone',
      file: PT,
      first: `  if (inSprite) return false; // 宠物身上：可交互
  return ignoring; // 窗口余量区：保持（菜单/弹窗可点）`,
      next: `  if (inSprite) return false; // 宠物身上：可交互
  // ${tag('hit-zone')} 余量区**一律穿透**，不再"保持上一次状态"。
  //
  //   窗口 = 宠物 + 四周各半只宠物的余量（size 462 → 924×743 的窗，宠物身体只占 173×206，
  //   也就是 95% 的窗口面积是透明留白）。原来这里 return ignoring 是为了"菜单弹窗鼠标一移出身体
  //   还能点"，但这件事早就由上面的 busy 兜住了（拖拽 / 菜单 / 对话窗 / 久坐面板，渲染端都会上报）。
  //
  //   留着它的后果：只要 busy 曾经是 true（右键一次、拖一次、久坐面板弹一次），窗口被设成不穿透；
  //   之后光标停在余量区，兜底轮询每 60ms 都"保持"这个不穿透 —— 于是宠物周围整片 924×743 一直
  //   挡住下层窗口，直到重新划进宠物身体才松开。这就是"宠物周围一大片点不到"的根因。
  return true;`,
    },
    // ---- 像素级命中：命中判定从"矩形"改成"这一帧的真实像素" ----
    //
    // 矩形是死的、姿势是活的：命中区按"最高的姿势"框定（舞台 640×360 里的 x200-440 / y50-335），
    // 但宠物有几十种动画，缩成一团时上半截全是空气；实测命中区里只有 57% 是真实像素，
    // 剩下 43% 是"看得见底板、点不动"的死区。用户的原话是"上方不可点击的范围也太大了"。
    // ⇒ 判定改成读当前帧的 alpha：那个点透明就穿透，实心才算在宠物身上。
    {
      id: 'hit-pixel-methods',
      file: SP,
      first: `  /**
   * 上报一次"要不要保持可交互"。**所有**状态变化点都走这里（幂等：值没变不发 IPC）。`,
      next: `  /**
   * ${tag('hit-pixel-methods')} 像素级命中的**像素来源**：把当前正在播的那一帧画到离屏 canvas，
   * 读 alpha 当掩膜 —— "看得见但没东西"的那一片，靠它一个一个像素地判。
   *
   * 为什么要离屏重画：<video> 本身取不到像素，只能 drawImage 到 canvas 再 getImageData。
   * 尺寸取舞台的 1/2（320×180）：精度 2 舞台 px ≈ 1.4 窗口 px，够"像素级"，
   * 又不用每帧搬 92 万字节。缓存 60ms —— mousemove 可能上百 Hz，掩膜重建不该跟着它跑。
   */
  hitMask() {
    const now = performance.now();
    if (this._mask !== undefined && now - this._maskAt < 60) return this._mask;
    const W = 320;
    const H = 180;
    if (!this._maskCanvas) {
      const cv = document.createElement('canvas');
      cv.width = W;
      cv.height = H;
      this._maskCanvas = cv;
      this._maskCtx = cv.getContext('2d', { willReadFrequently: true });
    }
    this._maskAt = now;
    this._mask = null;
    const ctx = this._maskCtx;
    if (!ctx) return null;
    const v = this.videoA.classList.contains('is-front') ? this.videoA : this.videoB;
    if (!v || v.readyState < 2) return null;
    // 是否被镜像：以**这块视频自己的 transform** 为准。turn 动画结束时 facing 先变、新视频后换，
    // 中间那一帧读 this.facing 会是反的（人一转身，命中区就左右错位一下）。
    const mirrored = /scaleX\(\s*-1\s*\)/.test(v.style.transform || '');
    try {
      ctx.clearRect(0, 0, W, H);
      ctx.drawImage(v, 0, 0, W, H);
      this._mask = { W: W, H: H, mirrored: mirrored, data: ctx.getImageData(0, 0, W, H).data };
    } catch (error) {
      this._mask = null; // 读不到像素就退回矩形（下面 hitAt 会兜住）
    }
    return this._mask;
  }

  /**
   * ${tag('hit-pixel-methods')} 这个点算不算"在宠物身上"（px/py = sprite 内坐标，与 hitRect 同一套）。
   * 先按矩形快速否决（矩形外的点必然没有像素），再落到掩膜上查那一个像素的 alpha。
   * 拿不到掩膜（视频没就绪 / getImageData 被拒）→ 退回矩形：宁可多挡一个像素，也不能让人点不到宠物。
   */
  hitAt(px, py) {
    const r = this.hitRect;
    if (!(px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h)) return false;
    const m = this.hitMask();
    if (!m) return true;
    // sprite 内坐标 → 舞台 640×360；视频被镜像过时，取样点要跟着翻
    const sx = (px / this.size) * 640;
    const stageX = m.mirrored ? 640 - sx : sx;
    const stageY = ((py - this.bottomPad) / this.height) * 360;
    const mx = Math.floor(stageX / 2);
    const my = Math.floor(stageY / 2);
    if (!(mx >= 0 && my >= 0 && mx < m.W && my < m.H)) return false;
    return m.data[(my * m.W + mx) * 4 + 3] >= 16;
  }

  /**
   * ${tag('hit-alive-methods')} 告诉主进程"指针事件我收到了"（节流 120ms）。
   * 主进程那条 60ms 兜底轮询是按**矩形**判的；它一旦插手中段，上面的像素判定就白做了。
   * 所以它只在"光标在动、而渲染端已经 300ms 没吭声"时才允许接管（见 pointer-target.js）。
   */
  touchAlive() {
    const now = performance.now();
    if (this._aliveAt && now - this._aliveAt < 120) return;
    this._aliveAt = now;
    if (window.petBridge && window.petBridge.pointerAlive) window.petBridge.pointerAlive();
  }

  /**
   * 上报一次"要不要保持可交互"。**所有**状态变化点都走这里（幂等：值没变不发 IPC）。`,
    },
    {
      id: 'hit-pixel-decide',
      file: SP,
      first: `    this.setInteractive(px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h);`,
      next: `    // ${tag('hit-pixel-decide')} 判定从"矩形"改成"这一帧的真实像素"：矩形只用来快速否决，
    // 里面那点到底是宠物还是空气，由 hitAt 查 alpha。同时发一条心跳，让主进程的兜底轮询
    // 知道"渲染端还在判"，别拿矩形把这里的结论覆盖掉。
    this.setInteractive(this.hitAt(px, py));
    this.touchAlive();`,
    },
    {
      id: 'hit-alive-preload',
      file: P,
      first: `  // 我正在用这个窗口的鼠标输入（拖拽中/菜单开/弹窗开）：主进程兜底通道在 busy 期间绝不翻回穿透
  setInputBusy(busy) {`,
      next: `  // ${tag('hit-alive-preload')} 心跳：渲染端每收到一次指针事件回报一次（节流在渲染端）。
  // 主进程据此区分"渲染端活着只是没变化"和"渲染端这条链路已经断了"——
  // 前者它不许接管（它按矩形判，会把像素判定覆盖掉），后者它才接管。
  pointerAlive() {
    ipcRenderer.send('pet:pointer-alive');
  },
  // 我正在用这个窗口的鼠标输入（拖拽中/菜单开/弹窗开）：主进程兜底通道在 busy 期间绝不翻回穿透
  setInputBusy(busy) {`,
    },
    {
      id: 'hit-alive-require',
      file: M,
      first: `const { decideWindowIgnore } = require('./pointer-target.js');`,
      next: `// ${tag('hit-alive-require')} 多取一条判据：兜底轮询这一拍该不该动手（见 fallbackShouldAct）。
// 漏了这行的后果很凶：轮询里引用未定义标识符 → 每 60ms 抛一次 ReferenceError →
// Electron 主进程弹错误框并卡死（DevTools 端口都不应答，看起来像"整个桌宠挂了"）。
const { decideWindowIgnore, fallbackShouldAct } = require('./pointer-target.js');`,
    },
    {
      id: 'hit-alive-map',
      file: M,
      first: `let pointerFallbackPaused = false;`,
      next: `let pointerFallbackPaused = false;
// ${tag('hit-alive-map')} 每窗口"渲染端最近一次吭声"的时间戳（收到心跳或 set-interactive 即刷新）。
// 兜底轮询只在它过期、且光标这一拍真的动过时才接管 —— 两个条件缺一不可，理由见 fallbackShouldAct。
const rendererAliveAt = new Map();
// 每窗口上一拍的光标位置（判"这一拍动过没有"）：光标不动 = 没有新信息 = 别拿旧矩形覆盖像素判定
const lastPointerAt = new Map();`,
    },
    {
      id: 'hit-alive-gate',
      file: M,
      first: `      const ignoring = windowIgnore.get(win.id) !== false;
      const next = decideWindowIgnore(b, screen.getCursorScreenPoint(), ignoring, inputBusy.get(win.id) === true);
      if (next !== ignoring) setWindowIgnore(win, next);`,
      next: `      // ${tag('hit-alive-gate')} 两条通道分工：渲染端按**像素**判，本进程按**矩形**判。
      // 矩形比身体大（头顶、两侧、姿势矮下来时的上半截都是空气），所以本进程一旦插手中段，
      // 像素判定就白做了 —— 表现为"头顶那片空气照样挡点击，鼠标得先把宠物挪开"。
      // ⇒ 只在"渲染端这条链路可能已经断了"时接管：光标这一拍动过（否则没有新信息）+ 它 300ms 没吭声。
      const pt = screen.getCursorScreenPoint();
      const prevPt = lastPointerAt.get(win.id);
      const moved = !prevPt || pt.x !== prevPt.x || pt.y !== prevPt.y;
      lastPointerAt.set(win.id, pt);
      const busy = inputBusy.get(win.id) === true;
      const silentMs = Date.now() - (rendererAliveAt.get(win.id) || 0);
      if (!fallbackShouldAct({ cursorMoved: moved, rendererSilentMs: silentMs, busy })) return;
      const ignoring = windowIgnore.get(win.id) !== false;
      const next = decideWindowIgnore(b, pt, ignoring, busy);
      if (next !== ignoring) setWindowIgnore(win, next);`,
    },
    {
      id: 'hit-alive-ipc',
      file: M,
      first: `  ipcMain.on('pet:set-interactive', (event, interactive) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    setWindowIgnore(win, !interactive);
  });`,
      next: `  // ${tag('hit-alive-ipc')} 渲染端每次做判定都会走到这里（心跳另走 pet:pointer-alive）：
  // 记下"它刚说过话"，兜底轮询据此让位。
  ipcMain.on('pet:set-interactive', (event, interactive) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    rendererAliveAt.set(win.id, Date.now());
    setWindowIgnore(win, !interactive);
  });

  // ${tag('hit-alive-ipc')} 心跳：只刷新时间戳，不动窗口 —— 它的唯一用途是让兜底轮询知道
  // "渲染端还在按像素判"，别用矩形接管。
  ipcMain.on('pet:pointer-alive', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    rendererAliveAt.set(win.id, Date.now());
  });`,
    },
    {
      id: 'hit-alive-cleanup',
      file: M,
      first: `      windowIgnore.delete(win.id);
      inputBusy.delete(win.id);`,
      next: `      windowIgnore.delete(win.id);
      inputBusy.delete(win.id);
      rendererAliveAt.delete(win.id); // ${tag('hit-alive-cleanup')}
      lastPointerAt.delete(win.id);`,
    },
    {
      id: 'hit-alive-policy',
      file: PT,
      first: `/** 判定轮询间隔（ms，与 issue #55 报告者实测值一致） */
const POINTER_POLL_MS = 60;`,
      next: `/** 判定轮询间隔（ms，与 issue #55 报告者实测值一致） */
const POINTER_POLL_MS = 60;

/** 渲染端"还在判"的容忍窗口（ms）：这段时间内收到过指针事件，兜底通道就不许接管 */
const RENDERER_SILENT_MS = 300;

/**
 * ${tag('hit-alive-policy')} 兜底通道这一拍该不该动手 —— 把"两条通道不许抢"写成可测的判据。
 *
 * 分工：渲染端按**这一帧的真实像素**判（透明就穿透），兜底按**矩形**判。矩形比身体大
 * （头顶、两侧、姿势矮下来时的上半截都是空气），所以兜底一旦插手中段，像素判定就白做了
 * —— 表现就是"头顶那片空气照样挡点击，鼠标得先把宠物挪开"。
 * ⇒ 兜底只在"渲染端这条链路可能已经断了"时接管，两个条件**同时**成立：
 *   ① 光标这一拍动过：不动就没有新信息，别拿旧矩形去覆盖渲染端的结论；
 *   ② 渲染端已经 RENDERER_SILENT_MS 没吭声：它每收到一次指针事件都会回报一次心跳。
 *
 * busy（拖拽 / 菜单 / 弹窗 / 久坐面板）永远立刻接管：那是渲染端主动说"我在用鼠标"，
 * 不涉及位置判定，也就不存在"用矩形覆盖像素"的问题。
 *
 * @param {{cursorMoved:boolean, rendererSilentMs:number, busy:boolean, silentMs?:number}} s
 * @returns {boolean} true = 本拍由兜底通道决定穿透状态
 */
function fallbackShouldAct({ cursorMoved, rendererSilentMs, busy, silentMs = RENDERER_SILENT_MS }) {
  if (busy) return true;
  return cursorMoved === true && rendererSilentMs >= silentMs;
}`,
    },
    {
      id: 'hit-alive-export',
      file: PT,
      first: `module.exports = { HIT_BOX, CANVAS_H, STAGE_W, POINTER_POLL_MS, spriteHitRect, decideWindowIgnore };`,
      next: `module.exports = {
  // ${tag('hit-alive-export')} 多导出一条判据：兜底通道该不该动手（见 fallbackShouldAct）
  HIT_BOX,
  CANVAS_H,
  STAGE_W,
  POINTER_POLL_MS,
  RENDERER_SILENT_MS,
  spriteHitRect,
  decideWindowIgnore,
  fallbackShouldAct,
};`,
    },
  ];
}

/** 对 plugin 目录打补丁；返回统计。dryRun=true 时只报"能不能命中"，一个字都不写。 */
/**
 * 取单条规则（供自验 / 已打补丁的就地升级脚本使用）。
 * 注意：applyPatches 的幂等判定只看 marker，所以「已打过但想换实现」时必须靠这个
 * 拿到新 next，再整体替换旧段落 —— 单靠 applyPatches 是换不掉的（会 skipped）。
 */
export function ruleById(id, { pluginDir = PLUGIN_DIR } = {}) {
  return rules(pluginDir, legacySnippets()).find((r) => r.id === id) || null;
}

export function applyPatches({ quiet = false, pluginDir = PLUGIN_DIR, dryRun = false } = {}) {
  const say = (...a) => { if (!quiet) console.log(...a); };
  const stat = { applied: 0, skipped: 0, failed: 0, details: [], dryRun };
  const legacy = legacySnippets();
  const byFile = new Map();
  for (const r of rules(pluginDir, legacy)) {
    if (!byFile.has(r.file)) byFile.set(r.file, []);
    byFile.get(r.file).push(r);
  }

  for (const [file, list] of byFile) {
    const rel = path.relative(pluginDir, file);
    if (!fs.existsSync(file)) {
      say(`  ! 缺文件：${rel}`);
      stat.failed += list.length;
      continue;
    }
    let src = fs.readFileSync(file, 'utf8');
    const before = src;
    const msgs = [];
    for (const r of list) {
      if (src.includes(tag(r.id))) { stat.skipped++; continue; }        // 已打过
      const hit = [r.first, r.legacy].filter(Boolean)
        .map((t) => ({ t, i: src.indexOf(t) }))
        .find((x) => x.i >= 0);
      if (!hit) {
        msgs.push(`跳过 ${r.id}（认不出原文，上游可能改过）`);
        stat.failed++;
        continue;
      }
      src = src.replace(hit.t, r.next);
      stat.applied++;
      msgs.push(`${dryRun ? '可打' : '已打'} ${r.id}${hit.t === r.legacy ? '（用备用锚点）' : ''}`);
    }
    if (src !== before && !dryRun) fs.writeFileSync(file, src);
    say(`  ${rel}${src === before ? '  (无改动)' : dryRun ? '  (可更新，dry-run 未写)' : '  (已更新)'}`);
    for (const m of msgs) say(`      ${m}`);
    stat.details.push(...msgs);
  }
  return stat;
}

/** 检查补丁是否都在位（只读） */
export function patchesInPlace({ pluginDir = PLUGIN_DIR } = {}) {
  const legacy = legacySnippets();
  const list = rules(pluginDir, legacy);
  const missing = [];
  for (const r of list) {
    if (!fs.existsSync(r.file) || !fs.readFileSync(r.file, 'utf8').includes(tag(r.id))) {
      missing.push(r.id);
    }
  }
  return { ok: list.length - missing.length, total: list.length, missing };
}
