#!/usr/bin/env node
/**
 * probe-alpha-visual.mjs —— 把「当前帧的 alpha 掩膜」画成 PNG 存下来，人眼看一眼就知道 alpha 通不通。
 *
 * 为什么非看不可：数值上"半透明 79%"既可能是真的有柔光/投影，也可能是 VP9 alpha 平面没解码
 * （整块被填成 50% 灰）。只看统计分不清，必须看图。
 *
 * 产出三张：原帧 RGBA（铺在棋盘格上，透明处能看出来）/ 纯 alpha 灰度 / 二值命中图（阈值 16）。
 */
import { writeFileSync, mkdirSync } from 'node:fs';

const PORT = process.env.CDP_PORT || 9333;
const OUT = process.argv[2] || 'tools/shots/alpha-mask.png';

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find((t) => t.type === 'page' && /dsh-pet|electron-helper/.test(t.url || ''));
if (!page) throw new Error('找不到桌宠页面');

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

// 在页面里拼一张三联图：左=RGBA 铺棋盘格，中=alpha 灰度，右=二值
const shot = await evalJs(`(function(){
  var W = 640, H = 360;
  var v = document.querySelector('video.pet-video.is-front');
  if (!v || !v.videoWidth) return { error: '没有可用视频' };
  var src = document.createElement('canvas'); src.width = W; src.height = H;
  var sc = src.getContext('2d', { willReadFrequently: true });
  sc.clearRect(0, 0, W, H);
  sc.drawImage(v, 0, 0, W, H);
  var img = sc.getImageData(0, 0, W, H);
  var d = img.data;

  // 直方图（8 档）+ 四角 alpha
  var hist = [0,0,0,0,0,0,0,0];
  for (var i = 3; i < d.length; i += 4) hist[Math.min(7, d[i] >> 5)]++;
  var corner = [d[3], d[(W-1)*4+3], d[((H-1)*W)*4+3], d[((H-1)*W+W-1)*4+3]];

  var out = document.createElement('canvas');
  out.width = W * 3 + 24; out.height = H;
  var o = out.getContext('2d');
  o.fillStyle = '#2b2b2b'; o.fillRect(0, 0, out.width, out.height);

  // 左：RGBA 铺棋盘格
  var bw = 8;
  for (var y = 0; y < H; y += bw) for (var x = 0; x < W; x += bw) {
    o.fillStyle = ((x / bw + y / bw) % 2 === 0) ? '#6b6b6b' : '#8f8f8f';
    o.fillRect(x, y, bw, bw);
  }
  var tmp = document.createElement('canvas'); tmp.width = W; tmp.height = H;
  tmp.getContext('2d').putImageData(img, 0, 0);
  o.drawImage(tmp, 0, 0);

  // 中：alpha 灰度
  var a = document.createElement('canvas'); a.width = W; a.height = H;
  var ac = a.getContext('2d');
  var aimg = ac.createImageData(W, H);
  for (var i2 = 0; i2 < d.length; i2 += 4) {
    var al = d[i2 + 3];
    aimg.data[i2] = al; aimg.data[i2 + 1] = al; aimg.data[i2 + 2] = al; aimg.data[i2 + 3] = 255;
  }
  ac.putImageData(aimg, 0, 0);
  o.drawImage(a, W + 12, 0);

  // 右：二值（阈值 16）
  var bin = document.createElement('canvas'); bin.width = W; bin.height = H;
  var bc = bin.getContext('2d');
  var bimg = bc.createImageData(W, H);
  for (var i3 = 0; i3 < d.length; i3 += 4) {
    var hit = d[i3 + 3] >= 16 ? 255 : 0;
    bimg.data[i3] = hit; bimg.data[i3 + 1] = hit; bimg.data[i3 + 2] = hit; bimg.data[i3 + 3] = 255;
  }
  bc.putImageData(bimg, 0, 0);
  o.drawImage(bin, W * 2 + 24, 0);

  return { data: out.toDataURL('image/png'), hist: hist, corner: corner, t: Number(v.currentTime.toFixed(2)) };
})()`);

if (shot.error) throw new Error(shot.error);
mkdirSync('tools/shots', { recursive: true });
writeFileSync(OUT, Buffer.from(shot.data.split(',')[1], 'base64'));
console.log('alpha 直方图（0-31,32-63,…,224-255）:', JSON.stringify(shot.hist));
console.log('四角 alpha:', JSON.stringify(shot.corner), '帧 t=' + shot.t);
console.log('已存:', OUT, '（左=原帧+棋盘格 中=alpha 右=二值）');
ws.close();
