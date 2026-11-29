#!/usr/bin/env node
/**
 * probe-hitbox-view.mjs —— 把「窗口 / 命中区 / 真实像素」画在同一张图上，人眼判断空了多少。
 *
 * 输出（窗口坐标，924×743，缩到一半显示）：
 *   蓝框 = 窗口边界，红框 = 代码里的命中区 hitRect，宠物 = 当前帧真实像素。
 * 只有红框以内的范围会挡住鼠标点击（其余已由 hit-zone 补丁穿透）。
 */
import { writeFileSync, mkdirSync } from 'node:fs';

const PORT = process.env.CDP_PORT || 9333;
const OUT = process.argv[2] || 'tools/shots/hitbox-view.png';

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find((t) => t.type === 'page' && /dsh-pet|electron-helper/.test(t.url || ''));
if (!page) throw new Error('找不到桌宠页面');

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', rej, { once: true });
});
let seq = 0;
const evalJs = (expr) =>
  new Promise((res, rej) => {
    const id = ++seq;
    const on = (e) => {
      const m = JSON.parse(e.data);
      if (m.id === id) {
        ws.removeEventListener('message', on);
        res(m);
      }
    };
    ws.addEventListener('message', on);
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
  }).then((m) => {
    if (m.result?.exceptionDetails) throw new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 300));
    return m.result?.result?.value;
  });

const out = await evalJs(`(function(){
  var d = window.__dshPetDebug || {};
  var s = (typeof sprites !== 'undefined' && sprites[0]) || null;
  if (!s) return { error: '拿不到 sprite 实例' };
  var W = innerWidth, H = innerHeight, k = 0.5;   // 缩一半
  var cv = document.createElement('canvas');
  cv.width = Math.round(W * k); cv.height = Math.round(H * k);
  var o = cv.getContext('2d');
  // 背景：浅灰 + 网格（代表"桌面"，可穿透区域）
  o.fillStyle = '#3a3f4b'; o.fillRect(0, 0, cv.width, cv.height);
  o.strokeStyle = '#4a5162'; o.lineWidth = 1;
  for (var gx = 0; gx < W; gx += 50) { o.beginPath(); o.moveTo(gx*k,0); o.lineTo(gx*k,cv.height); o.stroke(); }
  for (var gy = 0; gy < H; gy += 50) { o.beginPath(); o.moveTo(0,gy*k); o.lineTo(cv.width,gy*k); o.stroke(); }
  // 宠物当前帧（画在窗口里的真实位置）
  var v = s.videoA.classList.contains('is-front') ? s.videoA : s.videoB;
  var m = s.margin, r = s.hitRect;
  var sx = m.l, sy = m.t + s.bottomPad, sw = s.size, sh = s.height;
  if (v && v.readyState >= 2) o.drawImage(v, sx*k, sy*k, sw*k, sh*k);
  // 命中区（红框）
  o.strokeStyle = '#ff4d4f'; o.lineWidth = 2;
  o.strokeRect((m.l + r.x)*k, (m.t + r.y)*k, r.w*k, r.h*k);
  // 窗口边界（蓝框）
  o.strokeStyle = '#4d9bff'; o.lineWidth = 2;
  o.strokeRect(1, 1, cv.width - 2, cv.height - 2);
  // 标注
  o.fillStyle = '#ffd666'; o.font = 'bold 13px system-ui';
  o.fillText('红框 = 挡点击的范围（命中区）', 10, 20);
  o.fillText('蓝框 = 窗口（余量已穿透）', 10, 38);

  // 量：命中区内有多少比例的像素是透明的
  var mc = document.createElement('canvas'); mc.width = 640; mc.height = 360;
  var mctx = mc.getContext('2d', { willReadFrequently: true });
  mctx.clearRect(0, 0, 640, 360);
  if (v && v.readyState >= 2) mctx.drawImage(v, 0, 0, 640, 360);
  var px = mctx.getImageData(0, 0, 640, 360).data;
  var HB = { x0: 200, y0: 50, x1: 440, y1: 335 };
  var tot = 0, opq = 0;
  for (var yy = HB.y0; yy < HB.y1; yy++) for (var xx = HB.x0; xx < HB.x1; xx++) {
    tot++; if (px[(yy*640+xx)*4+3] >= 16) opq++;
  }
  // 真实像素包围盒（舞台坐标）
  var minX = 640, minY = 360, maxX = -1, maxY = -1;
  for (var y2 = 0; y2 < 360; y2++) for (var x2 = 0; x2 < 640; x2++) {
    if (px[(y2*640+x2)*4+3] >= 16) { if (x2<minX)minX=x2; if(x2>maxX)maxX=x2; if(y2<minY)minY=y2; if(y2>maxY)maxY=y2; }
  }
  return {
    data: cv.toDataURL('image/png'),
    win: { w: W, h: H },
    hitRect: r, sprite: { x: m.l, y: m.t, w: s.size, h: s.height, bottomPad: s.bottomPad },
    hitBoxStage: HB,
    bodyBboxStage: maxX < 0 ? null : { x0: minX, y0: minY, x1: maxX, y1: maxY },
    fillRatio: +(opq / tot).toFixed(3),
    anim: s.anim, t: v ? Number(v.currentTime.toFixed(2)) : null
  };
})()`);

if (out.error) throw new Error(out.error);
mkdirSync('tools/shots', { recursive: true });
writeFileSync(OUT, Buffer.from(out.data.split(',')[1], 'base64'));
console.log('窗口        ', JSON.stringify(out.win));
console.log('sprite 盒   ', JSON.stringify(out.sprite), '（窗口坐标）');
console.log('命中区      ', JSON.stringify(out.hitRect), '（sprite 内坐标）');
console.log('命中区画布  ', JSON.stringify(out.hitBoxStage), '（舞台 640×360）');
console.log('真实像素    ', JSON.stringify(out.bodyBboxStage), '（舞台）');
const b = out.bodyBboxStage;
if (b) {
  console.log(`   头顶以上空 ${b.y0 - out.hitBoxStage.y0} 舞台px / 脚底以下空 ${out.hitBoxStage.y1 - b.y1} / 左 ${b.x0 - out.hitBoxStage.x0} / 右 ${out.hitBoxStage.x1 - b.x1}`);
}
console.log('命中区内像素填充率', out.fillRatio, `（动画：${out.anim}  t=${out.t}）`);
console.log('已存:', OUT);
ws.close();
