#!/usr/bin/env node
/**
 * measure-hit.mjs —— 量「宠物身体到底占多大」，与代码里的命中区（HIT_BOX）对照。
 *
 * 只看代码只能知道 HIT_BOX = 640×360 舞台上的一块矩形，**不知道宠物真的长到哪儿**。
 * 这里做两件事：
 *   ① 把当前帧画到 canvas，扫 alpha 求**可见像素的真实包围盒**；
 *   ② 读渲染端算出来的 hitRect / winMargin / 窗口尺寸，三方摆在一起看差多少。
 *
 * 前提：宿主以 PET_ELECTRON_ARGS='--no-sandbox --remote-debugging-port=9333' 启动。
 * 用法：node tools/measure-hit.mjs
 */
const PORT = process.env.CDP_PORT || 9333;

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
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
  if (r.result?.exceptionDetails) throw new Error('页面里报错：' + JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};

const EXPR = `(function(){
  var d = window.__dshPetDebug || {};
  var sp = document.querySelector('.pet-sprite');
  // A/B 双 video 交替播放，只有正在播的那条有 src —— 不能只取第一个
  var vids = Array.prototype.slice.call(document.querySelectorAll('video'));
  var v = vids.filter(function (x) { return x.readyState >= 2 && x.videoWidth > 0; })[0] || vids[0];
  var out = {
    win: { w: innerWidth, h: innerHeight },
    size: d.size || null,
    hitRect: d.hitRect || null,
    winMargin: d.winMargin || null,
    spriteBox: sp ? (function(){ var r = sp.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })() : null,
    video: null,
    alphaBox: null,
    alphaErr: null
  };
  if (!v) { out.alphaErr = '没有 video 元素'; return out; }
  var vr = v.getBoundingClientRect();
  out.video = { x: Math.round(vr.x), y: Math.round(vr.y), w: Math.round(vr.width), h: Math.round(vr.height), vw: v.videoWidth, vh: v.videoHeight, ready: v.readyState, src: (v.currentSrc||'').slice(0,60) };
  try {
    var c = document.createElement('canvas');
    c.width = v.videoWidth || 640;
    c.height = v.videoHeight || 360;
    var g = c.getContext('2d');
    g.drawImage(v, 0, 0, c.width, c.height);
    var px = g.getImageData(0, 0, c.width, c.height).data;
    var x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1, n = 0;
    for (var y = 0; y < c.height; y++) {
      for (var x = 0; x < c.width; x++) {
        if (px[(y * c.width + x) * 4 + 3] > 12) {
          n++;
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    // 视频像素 → 画面坐标（视频铺满 sprite 盒）
    var kx = (vr.width / c.width), ky = (vr.height / c.height);
    out.alphaBox = {
      px: { x0: x0, y0: y0, x1: x1, y1: y1, n: n, total: c.width * c.height },
      win: { x: Math.round(vr.x + x0 * kx), y: Math.round(vr.y + y0 * ky), r: Math.round(vr.x + x1 * kx), b: Math.round(vr.y + y1 * ky) },
      stage: { x0: x0, y0: y0, x1: x1, y1: y1, W: c.width, H: c.height }
    };
  } catch (e) {
    out.alphaErr = String(e && e.message || e);
  }
  return out;
})()`;

const r = await evalJs(EXPR);
ws.close();

const f = (n) => (n === null || n === undefined ? '?' : Math.round(n));
console.log('窗口 ' + r.win.w + '×' + r.win.h + '   size=' + r.size);
console.log('外扩余量 ' + JSON.stringify(r.winMargin));
console.log('sprite 盒 ' + JSON.stringify(r.spriteBox));
console.log('video 盒 ' + JSON.stringify(r.video));
console.log('\n--- 代码里的命中区（hitRect，窗口坐标）---');
const h = r.hitRect;
console.log('  x ' + f(h.x) + '..' + f(h.x + h.w) + '  y ' + f(h.y) + '..' + f(h.y + h.h) + '   = ' + f(h.w) + '×' + f(h.h));

if (r.alphaBox) {
  const a = r.alphaBox;
  console.log('\n--- 宠物可见像素的真实包围盒（alpha>12）---');
  console.log('  舞台内 px  x ' + a.px.x0 + '..' + a.px.x1 + '  y ' + a.px.y0 + '..' + a.px.y1 + '  (舞台 ' + a.stage.W + '×' + a.stage.H + ')');
  console.log('  不透明像素占比 ' + ((a.px.n / a.px.total) * 100).toFixed(1) + '%');
  console.log('  窗口内   x ' + a.win.x + '..' + a.win.r + '  y ' + a.win.y + '..' + a.win.b + '   = ' + (a.win.r - a.win.x) + '×' + (a.win.b - a.win.y));
  console.log('\n--- 差距 ---');
  console.log('  命中区宽 ' + f(h.w) + ' / 可见宽 ' + (a.win.r - a.win.x) + '  → 超出 ' + f(h.w - (a.win.r - a.win.x)) + 'px');
  console.log('  命中区高 ' + f(h.h) + ' / 可见高 ' + (a.win.b - a.win.y) + '  → 超出 ' + f(h.h - (a.win.b - a.win.y)) + 'px');
  console.log('  命中区左余 ' + f(a.win.x - h.x) + 'px  上余 ' + f(a.win.y - h.y) + 'px  右余 ' + f(h.x + h.w - a.win.r) + 'px  下余 ' + f(h.y + h.h - a.win.b) + 'px');
  console.log('\n--- 命中区面积 vs 可见面积 ---');
  console.log('  命中区 ' + f(h.w * h.h) + 'px²   可见（包围盒）' + (a.win.r - a.win.x) * (a.win.b - a.win.y) + 'px²   不透明像素 ' + a.px.n + 'px²');
  console.log('  → 命中区里有 ' + (100 - (a.px.n / (h.w * h.h)) * 100).toFixed(0) + '% 是看得见的空白');
} else {
  console.log('\n读不到 alpha：' + r.alphaErr);
}
