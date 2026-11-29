#!/usr/bin/env node
/**
 * probe-hitpixel-live.mjs —— 验「像素级命中」在真桌宠里成立（渲染端判定这一段）。
 *
 * 验四件事：
 *   ① 掩膜建得出来（alpha 有透明也有实心），且重建耗时可控；
 *   ② hitAt 与掩膜自洽：矩形四角 / 头顶上方那片空气 → 判"不在身上"；身体实心处 → 判"在身上"；
 *   ③ 真把 mousemove 打到透明点上，渲染端上报的 interactive 必须转 false
 *      （这条最接近用户的体感：鼠标划到宠物头顶那片空气，窗口该松手）；
 *   ④ 命中区里有多少面积被判定为"空气"——改之前是 43%。
 *
 * 前提：宿主以 PET_ELECTRON_ARGS='--no-sandbox --remote-debugging-port=9333' 启动。
 * 用法：node tools/probe-hitpixel-live.mjs
 */
const PORT = process.env.CDP_PORT || 9333;

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`, { signal: AbortSignal.timeout(5000) })).json();
const page = targets.find((t) => t.type === 'page' && /dsh-pet|electron-helper/.test(t.url || ''));
if (!page) throw new Error('找不到桌宠页面（宿主没开 --remote-debugging-port？）');

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', rej, { once: true });
});
let seq = 0;
const call = (method, params = {}) =>
  new Promise((res) => {
    const id = ++seq;
    const on = (e) => {
      const m = JSON.parse(e.data);
      if (m.id === id) {
        ws.removeEventListener('message', on);
        res(m);
      }
    };
    ws.addEventListener('message', on);
    ws.send(JSON.stringify({ id, method, params }));
  });
const evalJs = async (expr) => {
  const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};
const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- ① 方法在不在 + 掩膜统计 ----
const info = await evalJs(`(function(){
  var s = (typeof sprites !== 'undefined' && sprites[0]) || null;
  if (!s) return { error: '拿不到 sprite 实例' };
  if (typeof s.hitAt !== 'function' || typeof s.touchAlive !== 'function' || typeof s.hitMask !== 'function') {
    return { error: '产物还是旧代码：hitAt/hitMask/touchAlive 没打上' };
  }
  var m = s.hitMask();
  if (!m) return { error: '掩膜建不出来（视频没就绪？）' };
  var n0 = 0, nop = 0;
  for (var i = 3; i < m.data.length; i += 4) { if (m.data[i] === 0) n0++; else if (m.data[i] >= 16) nop++; }
  // 重建耗时（10 次，含浏览器缓存失效的重建才有意义，所以直接计时 10 次命中 miss）
  var t0 = performance.now();
  for (var k = 0; k < 10; k++) { s._maskAt = 0; s.hitMask(); }
  var per = +((performance.now() - t0) / 10).toFixed(2);
  return { mask: { W: m.W, H: m.H, zero: n0, solid: nop }, perMs: per,
           size: s.size, height: s.height, bottomPad: s.bottomPad,
           hitRect: s.hitRect, facing: s.facing, anim: s.anim,
           alive: typeof s._aliveAt };
})()`);
if (info.error) throw new Error(info.error);
log('=== ① 掩膜 ===');
log(`  ${info.mask.W}×${info.mask.H}：全透明 ${info.mask.zero} / 实心 ${info.mask.solid}`);
log(`  重建一次 ${info.perMs} ms（60ms 才重建一次，鼠标再快也跟不上）`);
log(`  几何 size=${info.size} height=${info.height.toFixed(2)} bottomPad=${info.bottomPad.toFixed(2)} facing=${info.facing} anim=${info.anim}`);

// ---- ② hitAt 自洽：矩形四角 + 头顶上方 + 身体中心 ----
const probes = await evalJs(`(function(){
  var s = (typeof sprites !== 'undefined' && sprites[0]);
  var r = s.hitRect;
  // 舞台坐标 → sprite 内坐标
  var P = function (sx, sy) { return { x: sx / 640 * s.size, y: s.bottomPad + sy / 360 * s.height }; };
  var pts = [
    ['矩形左上角', 202, 52],
    ['矩形右上角', 438, 52],
    ['矩形左下角', 202, 333],
    ['矩形右下角', 438, 333],
    ['头顶正上方(空气)', 320, 54],
    ['矩形中心', 320, 190],
    ['身体中心偏下', 320, 300]
  ];
  var out = [];
  for (var i = 0; i < pts.length; i++) {
    var p = P(pts[i][1], pts[i][2]);
    out.push({ who: pts[i][0], stage: [pts[i][1], pts[i][2]], px: Math.round(p.x), py: Math.round(p.y), hit: s.hitAt(p.x, p.y) });
  }
  return out;
})()`);
log('\n=== ② hitAt 判定 ===');
for (const p of probes) log(`  ${p.who.padEnd(18)} 舞台(${p.stage[0]},${p.stage[1]}) → ${p.hit ? '算在身上' : '穿透'}`);

// ---- ③ 真打 mousemove：透明点必须把 interactive 翻成 false ----
log('\n=== ③ 真打 mousemove（渲染端上报的判定） ===');
const move = async (sx, sy) => {
  // 舞台坐标 → 窗口坐标（sprite 内 + 外扩余量），再交给 CDP 当 clientX/clientY
  const p = await evalJs(
    '(function(){var s=sprites[0];return {x: ' + sx + '/640*s.size + s.margin.l, y: s.bottomPad + ' + sy + '/360*s.height + s.margin.t};})()',
  );
  await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(p.x), y: Math.round(p.y), button: 'none' });
  await sleep(180);
  return evalJs(
    '(function(){var s=sprites[0];return {interactive: s._interactive, dbg: window.__dshPetDebug.interactive, aliveAt: s._aliveAt};})()',
  );
};
// 判定点不能写死：宠物在动（跳起来、缩下去时"身体中心"会离开那个坐标），
// 写死就会偶发红 —— 那是测量在错，不是产品在错。所以现场从掩膜里挑点，并在打之前复核一次。
const SOLID_CAND = [
  [320, 190], [320, 200], [320, 170], [320, 240], [320, 300],
  [310, 190], [330, 190], [300, 200], [340, 200],
];
const AIR_CAND = [
  [202, 52], [438, 52], [202, 333], [438, 333], [320, 54], [210, 60], [430, 60],
];
const findPoint = async (want) =>
  evalJs(`(function(){
    var s = sprites[0];
    var cand = ${JSON.stringify(want ? SOLID_CAND : AIR_CAND)};
    for (var i = 0; i < cand.length; i++) {
      var px = cand[i][0] / 640 * s.size, py = s.bottomPad + cand[i][1] / 360 * s.height;
      if (s.hitAt(px, py) === ${want ? 'true' : 'false'}) return cand[i];
    }
    return null;
  })()`);
const bodyPt = await findPoint(true);
const airPt = await findPoint(false);
if (!bodyPt) throw new Error('连一个实心点都找不到（掩膜全是透明？）');
if (!airPt) throw new Error('命中区里找不到空气点（识别不出边界？）');
const atBody = await move(bodyPt[0], bodyPt[1]);
log(`  实心点 舞台(${bodyPt[0]},${bodyPt[1]}) → interactive=${atBody.interactive}（应为 true）`);
const atAir = await move(320, 54);
log(`  头顶空气 舞台(320,54) → interactive=${atAir.interactive}（应为 false = 窗口松手）`);
if (atBody.interactive !== true) throw new Error('实心点居然不认可交互');
if (atAir.interactive !== false) throw new Error('头顶空气被当成宠物身上了 —— 像素判定没生效');
// ---- ④ 命中区里"空气"的面积占比 ----
const ratio = await evalJs(`(function(){
  var s = sprites[0], r = s.hitRect, tot = 0, air = 0;
  for (var y = r.y; y < r.y + r.h; y += 3) for (var x = r.x; x < r.x + r.w; x += 3) { tot++; if (!s.hitAt(x, y)) air++; }
  return { total: tot, air: air, pct: +(air / tot * 100).toFixed(1) };
})()`);
log(`\n=== ④ 命中区里的空气占比 ${ratio.pct}%（${ratio.air}/${ratio.total} 个采样点）===`);
log('   改之前：整块矩形都挡点击（空气也挡）。现在只有真像素挡。');

// ---- ⑤ 宿主日志里不许有运行时异常 ----
//
// 语法校验查不出"引用了没 require 进来的名字"：这次就栽在这——main.js 只解构了
// decideWindowIgnore，轮询里却调用 fallbackShouldAct → 每 60ms 抛一次 ReferenceError →
// Electron 弹错误框卡死（DevTools 端口都不应答，看着像"整个桌宠挂了"）。
// 所以启动后必须读一眼日志，把这类错误当场钉出来。
const LOG = process.env.PET_LOG || `${process.env.LOCALAPPDATA}\\dsh-pet\\logs\\host.log`;
const { readFileSync } = await import('node:fs');
let tail = '';
try {
  tail = readFileSync(LOG, 'utf8').split('\n').slice(-80).join('\n');
} catch (e) {
  log(`\n=== ⑤ 读不到宿主日志（${e.message}），跳过异常检查 ===`);
}
if (tail) {
  const bad = tail.split('\n').filter((l) => /is not defined|is not a function|Uncaught|ReferenceError|TypeError/.test(l));
  log(`\n=== ⑤ 宿主日志运行时异常：${bad.length ? bad.length + ' 条' : '无'} ===`);
  for (const l of bad.slice(0, 5)) log('   ✗ ' + l.trim().slice(0, 200));
  if (bad.length) throw new Error('宿主主进程在抛异常（功能会静默退化，甚至弹框卡死）');
}

ws.close();
