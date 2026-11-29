#!/usr/bin/env node
/**
 * probe-hitpixel.mjs —— 量「命中区」和「真实像素」差多少，顺便验 alpha 能不能读到。
 *
 * 要回答三个问题，全部要真数据，不推算：
 *   ① 视频的 alpha 通道在 canvas 上读得到吗？（VP9 alpha 走独立平面，drawImage 后可能整块不透明
 *      —— 那样"像素级命中"就从根上做不了，必须先证明能读）
 *   ② 当前帧的可见像素包围盒，和代码里的 HIT_BOX 差多少（尤其**上方**差多少）
 *   ③ 命中区内有多少面积其实是透明的（= 用户点不到的那一片）
 *
 * 前提：宿主以 PET_ELECTRON_ARGS='--no-sandbox --remote-debugging-port=9333' 启动。
 * 用法：node tools/probe-hitpixel.mjs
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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
  return r.result?.result?.value;
};
const log = (...a) => console.log(...a);

// ---- ① 几何 + ② alpha 可读性 + 包围盒，一次取回 ----
const geo = await evalJs(`(function(){
  var d = window.__dshPetDebug || {};
  var sp = document.querySelector('.pet-sprite');
  var r = sp ? sp.getBoundingClientRect() : null;
  var vids = [].slice.call(document.querySelectorAll('video.pet-video')).map(function(v){
    return { front: v.classList.contains('is-front'), opacity: getComputedStyle(v).opacity,
             w: v.videoWidth, h: v.videoHeight, ready: v.readyState,
             t: Number(v.currentTime.toFixed(2)), paused: v.paused };
  });
  return { hitRect: d.hitRect, margin: d.winMargin, facing: d.facing,
           sprite: r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null,
           win: { w: innerWidth, h: innerHeight }, videos: vids,
           keys: Object.keys(d).join(',') };
})()`);

log('=== ① 几何（窗口坐标） ===');
log('  窗口      ', JSON.stringify(geo.win));
log('  sprite 盒 ', JSON.stringify(geo.sprite));
log('  hitRect   ', JSON.stringify(geo.hitRect));
log('  余量      ', JSON.stringify(geo.margin));
log('  debug keys', geo.keys);
log('  视频      ', JSON.stringify(geo.videos));

// 用当前可见视频建掩膜：320×180（舞台 640×360 的一半，精度 2 舞台 px ≈ 1.4 窗口 px）
const mask = await evalJs(`(function(){
  var W = 320, H = 180;
  var v = document.querySelector('video.pet-video.is-front');
  if (!v || !v.videoWidth) return { error: '没有可用视频（readyState=' + (v && v.readyState) + '）' };
  var c = document.createElement('canvas'); c.width = W; c.height = H;
  var ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(v, 0, 0, W, H);
  var d = ctx.getImageData(0, 0, W, H).data;
  var n0 = 0, nMid = 0, n255 = 0, minX = W, minY = H, maxX = -1, maxY = -1;
  for (var y = 0; y < H; y++) {
    for (var x = 0; x < W; x++) {
      var a = d[(y * W + x) * 4 + 3];
      if (a === 0) n0++;
      else if (a >= 250) n255++;
      else nMid++;
      if (a >= 16) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  // 舞台坐标（0..640 / 0..360）下的包围盒
  return { W: W, H: H, n0: n0, nMid: nMid, n255: n255,
           bbox: maxX < 0 ? null : { x0: minX * 2, y0: minY * 2, x1: (maxX + 1) * 2, y1: (maxY + 1) * 2 },
           total: W * H, frame: Number(v.currentTime.toFixed(2)) };
})()`);

log('\n=== ② alpha 通道可读性 ===');
if (mask.error) {
  log('  ✗ ' + mask.error);
  process.exit(1);
}
log(`  像素构成：全透明 ${mask.n0} / 半透明 ${mask.nMid} / 全不透明 ${mask.n255}（共 ${mask.total}）`);
if (mask.n0 === 0) {
  log('  ✗ 整块不透明 —— alpha 在 canvas 上读不到，"像素级命中"这条路走不通，得换方案');
} else {
  log('  ✓ alpha 读得到（存在透明像素，也有不透明像素）');
}
log('  可见像素包围盒（舞台 640×360 坐标）：', JSON.stringify(mask.bbox), '帧 t=' + mask.frame);

// ---- ③ 命中区 vs 可见像素 ----
const HB = { x0: 200, y0: 50, x1: 440, y1: 335 };
const b = mask.bbox;
if (b) {
  log('\n=== ③ 命中区 vs 真实像素（舞台坐标） ===');
  log(`  命中区  x ${HB.x0}–${HB.x1}  y ${HB.y0}–${HB.y1}   宽 ${HB.x1 - HB.x0} 高 ${HB.y1 - HB.y0}`);
  log(`  可见    x ${b.x0}–${b.x1}  y ${b.y0}–${b.y1}   宽 ${b.x1 - b.x0} 高 ${b.y1 - b.y0}`);
  log(`  ↓ 上方多出来（头顶以上）  ${b.y0 - HB.y0} 舞台 px`);
  log(`  ↓ 下方多出来（脚底以下）  ${HB.y1 - b.y1} 舞台 px`);
  log(`  ↓ 左侧多出来            ${b.x0 - HB.x0} 舞台 px`);
  log(`  ↓ 右侧多出来            ${HB.x0 + (HB.x1 - HB.x0) - b.x1} 舞台 px`);
}

ws.close();
