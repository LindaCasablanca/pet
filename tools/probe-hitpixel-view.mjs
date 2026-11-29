#!/usr/bin/env node
/**
 * probe-hitpixel-view.mjs —— 出一张"改前 / 改后"的对照图，给人眼看。
 *
 *   红框 = 改前挡点击的范围（固定矩形 HIT_BOX）
 *   绿色 = 改后挡点击的范围（当前帧的真像素）
 * 两者之差就是这次放开的面积。
 *
 * 用法：node tools/probe-hitpixel-view.mjs tools/shots/hitpixel.png
 */
import { writeFileSync, mkdirSync } from 'node:fs';

const PORT = process.env.CDP_PORT || 9333;
const OUT = process.argv[2] || 'tools/shots/hitpixel.png';

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`, { signal: AbortSignal.timeout(5000) })).json();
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
  var s = (typeof sprites !== 'undefined' && sprites[0]) || null;
  if (!s || typeof s.hitAt !== 'function') return { error: '产物还是旧代码' };
  var m = s.hitMask();
  if (!m) return { error: '掩膜建不出来' };
  var W = 640, H = 360;
  var cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  var o = cv.getContext('2d');
  // 底板：深灰 + 网格（代表桌面）
  o.fillStyle = '#33383f'; o.fillRect(0, 0, W, H);
  o.strokeStyle = '#414852'; o.lineWidth = 1;
  for (var g = 0; g < W; g += 40) { o.beginPath(); o.moveTo(g, 0); o.lineTo(g, H); o.stroke(); }
  for (var g2 = 0; g2 < H; g2 += 40) { o.beginPath(); o.moveTo(0, g2); o.lineTo(W, g2); o.stroke(); }
  // 宠物本体
  var v = s.videoA.classList.contains('is-front') ? s.videoA : s.videoB;
  if (v && v.readyState >= 2) o.drawImage(v, 0, 0, W, H);
  // 改后：真像素（绿色半透明覆盖）
  var img = o.getImageData(0, 0, W, H);
  var d = img.data;
  for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) {
    var mx = Math.floor((m.mirrored ? 640 - x : x) / 2), my = Math.floor(y / 2);
    var a = m.data[(my * m.W + mx) * 4 + 3];
    if (a >= 16) {
      var i = (y * W + x) * 4;
      d[i] = Math.round(d[i] * 0.55 + 40 * 0.45);
      d[i + 1] = Math.round(d[i + 1] * 0.55 + 220 * 0.45);
      d[i + 2] = Math.round(d[i + 2] * 0.55 + 100 * 0.45);
    }
  }
  o.putImageData(img, 0, 0);
  // 改前：固定矩形（红框）
  o.strokeStyle = '#ff4d4f'; o.lineWidth = 2;
  o.strokeRect(200, 50, 240, 285);
  // 标注
  o.font = 'bold 15px system-ui';
  o.fillStyle = '#ff7875'; o.fillText('红框 = 改前挡点击（整块矩形，空气也挡）', 14, 26);
  o.fillStyle = '#95de64'; o.fillText('绿色 = 改后挡点击（只有真像素）', 14, 48);
  return { data: cv.toDataURL('image/png'), anim: s.anim, mirrored: m.mirrored };
})()`);

if (out.error) throw new Error(out.error);
mkdirSync('tools/shots', { recursive: true });
writeFileSync(OUT, Buffer.from(out.data.split(',')[1], 'base64'));
console.log('已存:', OUT, `（动画：${out.anim}）`);
ws.close();
