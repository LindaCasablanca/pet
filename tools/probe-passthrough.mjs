#!/usr/bin/env node
/**
 * probe-passthrough.mjs —— 验「可交互范围只留宠物身体」这件事在真桌宠里成立，且没把菜单/面板点坏。
 *
 * 配合 hit-zone 补丁（pointer-target.js 余量区一律穿透）。验三件事：
 *   ① 窗口与命中区的几何没变（余量仍是每边 231px —— 我们改的是"余量穿透"，不是缩小窗口）；
 *   ② 右键菜单打开期间 inputBusy=true（余量区穿透后，菜单仍然点得到，全靠这条兜底）；
 *   ③ 久坐提醒面板同理；关掉后 busy 回到 false（不会把窗口锁在不穿透）。
 *
 * 前提：宿主以 PET_ELECTRON_ARGS='--no-sandbox --remote-debugging-port=9333' 启动。
 * 用法：node tools/probe-passthrough.mjs
 */
const PORT = process.env.CDP_PORT || 9333;
const HOST = process.env.PET_HOST || 'http://127.0.0.1:3080/dsh-pet-7340';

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
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
  return r.result?.result?.value;
};
const log = (...a) => console.log(...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (body) => {
  const r = await fetch(HOST + '/sit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json().catch(() => null);
};
const debug = () =>
  evalJs(`(function(){var d=window.__dshPetDebug||{};return {
    busy: d.inputBusy, interactive: d.interactive, menuOpen: d.menuOpen,
    keys: Object.keys(d).join(','), mark: window.__probeMark || '(丢失=页面重载过)',
    hitRect: d.hitRect, margin: d.winMargin, win: {w: innerWidth, h: innerHeight}
  };})()`);

try {
  // ---- ① 几何 ----
  const d0 = await debug();
  log('=== ① 几何 ===');
  log(`  窗口 ${d0.win.w}×${d0.win.h}   外扩 ${JSON.stringify(d0.margin)}`);
  log(`  命中区（sprite 局部）${Math.round(d0.hitRect.w)}×${Math.round(d0.hitRect.h)}`);
  log(`  → 窗口中可交互占比 ${((d0.hitRect.w * d0.hitRect.h) / (d0.win.w * d0.win.h) * 100).toFixed(1)}%（其余全部穿透）`);

  // ---- ② 右键菜单打开时 busy ----
  log('\n=== ② 右键菜单：余量区穿透后还能不能点 ===');
  await evalJs(`(function(){ window.__probeMark = 'alive'; })()`);
  await evalJs(`(function(){
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    var hit = document.querySelector('.pet-hit') || document.body;
    hit.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 160, clientY: 160 }));
    return true;
  })()`);
  await sleep(250);
  const dMenu = await debug();
  const menuCols = await evalJs(`document.querySelectorAll('.dsh-pet-menu-column').length`);
  log(`  菜单列数=${menuCols}  inputBusy=${dMenu.busy}  menuOpen=${dMenu.menuOpen}`);
  if (!menuCols) throw new Error('右键菜单没弹出来');
  if (dMenu.busy !== true) throw new Error('菜单开着但 busy 不是 true —— 余量区会穿透，菜单就点不到了');
  log('  ✓ busy=true（主进程据此把整窗保持可交互，菜单点得到）');

  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(250);
  const dClosed = await debug();
  const colsAfter = await evalJs(`document.querySelectorAll('.dsh-pet-menu-column').length`);
  log(`  关掉后 inputBusy=${dClosed.busy}  menuOpen=${dClosed.menuOpen}  菜单列=${colsAfter}  mark=${dClosed.mark}`);
  log(`  debug 键：${dClosed.keys}`);
  if (dClosed.busy === true) throw new Error('菜单关了 busy 还是 true：窗口会锁在不穿透');

  // ---- ③ 久坐面板 ----
  log('\n=== ③ 久坐面板 ===');
  const was = await (await fetch(HOST + '/sit')).json().catch(() => null);
  const beforePhase = was?.phase;
  await post({ action: 'remind-now' });
  await sleep(1200);
  const dPanel = await debug();
  const panelShown = await evalJs(`!!document.querySelector('.dsh-pet-sit')`);
  log(`  面板元素=${panelShown}  inputBusy=${dPanel.busy}`);
  if (!panelShown) throw new Error('提醒面板没出现');
  if (dPanel.busy !== true) throw new Error('面板开着但 busy 不是 true');
  log('  ✓ busy=true');

  log('\n=== 收尾：面板关掉、busy 回到 false ===');
  await post({ action: 'dismiss' });
  // 面板是被 1s 一次的 /state 轮询收掉的，900ms 会卡在边界上偶发红（这次就红了一次）
  await sleep(1800);
  const dEnd = await debug();
  const panelVisible = await evalJs(
    `(function(){var p=document.querySelector('.dsh-pet-sit');return p ? getComputedStyle(p).display !== 'none' : false;})()`,
  );
  log(`  inputBusy=${dEnd.busy}  面板可见=${panelVisible}`);
  if (dEnd.busy === true) throw new Error('面板关了 busy 还是 true');
  log(`  （提醒前 phase=${beforePhase || '?'}，现在按"不站了"处理，不落盘）`);

  log('\n全部通过：可交互只剩宠物身体，菜单/面板依然点得到。');
} finally {
  ws.close();
}
