#!/usr/bin/env node
/**
 * shot-sit-input.mjs —— 打开「间隔…」输入卡并截图（视觉自证用）
 * 前提：宿主以 PET_ELECTRON_ARGS='--remote-debugging-port=9333' 启动。
 * 用法：node tools/shot-sit-input.mjs <输出.png>
 */
import fs from 'node:fs';
const out = process.argv[2] || 'tools/shots/sit-input.png';
const PORT = process.env.CDP_PORT || 9333;
const HOST = process.env.PET_HOST || 'http://127.0.0.1:3080/dsh-pet-7340';

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
if (!page) throw new Error('找不到桌宠页面');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', rej, { once: true });
});
let seq = 0;
const pending = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  const p = pending.get(m.id);
  if (p) {
    pending.delete(m.id);
    p(m);
  }
});
const call = (method, params = {}) =>
  new Promise((res) => {
    const id = ++seq;
    pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
  });
const evalJs = async (expression) =>
  (await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 先把宠物叫进提醒态（这样截图里既有面板逻辑、也能看到输入卡怎么"让位"）
await fetch(`${HOST}/sit`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'remind-now' }),
});
await sleep(2200);

// 右键 → 久坐提醒 ▸ → 间隔…
await evalJs(`(() => {
  window.dispatchEvent(new MouseEvent('mouseleave'));
  const hit = document.querySelector('.pet-hit') || document.body;
  hit.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }));
  return true;
})()`);
await sleep(300);
await evalJs(`(() => {
  const c = document.querySelectorAll('.dsh-pet-menu-column')[0];
  const items = [...c.querySelectorAll('.dsh-pet-menu-item')];
  const it = items.find((i) => i.textContent.startsWith('久坐提醒'));
  it.dispatchEvent(new MouseEvent('mouseenter'));
  return it.textContent;
})()`);
await sleep(300);

// 菜单整体先截一张（看子菜单长什么样）
let shot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
if (shot.result?.data) {
  const menuOut = out.replace(/\.png$/, '-menu.png');
  fs.writeFileSync(menuOut, Buffer.from(shot.result.data, 'base64'));
  console.log('已截图（子菜单）：' + menuOut);
}

await evalJs(`(() => {
  const cols = document.querySelectorAll('.dsh-pet-menu-column');
  const sub = [...cols].find((c, i) => i > 0 && c.style.display !== 'none');
  const it = [...sub.querySelectorAll('.dsh-pet-menu-item')].find((i) => i.textContent.startsWith('间隔'));
  it.click();
  return true;
})()`);
await sleep(500);

// 输入卡里填个值再截图（空框看着像坏了）
await evalJs(`(() => { const i = document.querySelector('.dsh-pet-sitinput-box'); i.focus(); i.select(); return true; })()`);
await sleep(150);

shot = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
if (!shot.result?.data) throw new Error('截图失败：' + JSON.stringify(shot).slice(0, 200));
fs.mkdirSync('tools/shots', { recursive: true });
fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
console.log('已截图（输入卡）：' + out + '（' + (fs.statSync(out).size / 1024).toFixed(0) + ' KB）');

// 收尾：取消 + 消掉这次提醒，别把她的状态留在提醒里
await evalJs(`(() => { const i = document.querySelector('.dsh-pet-sitinput-box'); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()`);
await fetch(`${HOST}/sit`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ action: 'dismiss' }),
});
ws.close();
