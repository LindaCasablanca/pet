/**
 * probe-sit-menu.mjs —— 用 CDP 在**真桌宠渲染进程**里把「右键 → 久坐提醒」这条链走一遍
 *
 * 验的是四件事（都是只看代码看不出来的）：
 *   ① 提醒态下面板真的亮着、头一行是真的「坐了 N 分钟」；
 *   ② 右键菜单里真的有「久坐提醒」这一项，子菜单的 ✓ 打在当前值上（不是永远打第一项）；
 *   ③ 点子菜单「关闭久坐提醒」，宿主真的把它关了（不是只改了菜单文案）；
 *   ④ 点「现在试一下提醒」，面板立刻亮 —— 她也就不用等 45 分钟才能看见这个功能。
 *
 * 前提：宿主以 PET_ELECTRON_ARGS='--no-sandbox --remote-debugging-port=9333' 启动。
 * 用法：node tools/probe-sit-menu.mjs
 */
const PORT = process.env.CDP_PORT || 9333;
const HOST = process.env.PET_HOST || 'http://127.0.0.1:3080/dsh-pet-7340';

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
if (!page) throw new Error('找不到桌宠页面（宿主没开 --remote-debugging-port？）');

const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  const p = pending.get(msg.id);
  if (p) {
    pending.delete(msg.id);
    p(msg);
  }
});
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve);
  ws.addEventListener('error', reject);
});

const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 等某个条件成立（DOM 是异步铺开的，别用固定 sleep 赌它已经好了 —— 第一次就是这么假失败的） */
const waitFor = async (expr, label, timeoutMs = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await evalJs(expr)) return true;
    await sleep(80);
  }
  throw new Error(`等不到：${label}`);
};
const sitState = async () => (await fetch(`${HOST}/sit`)).json();

/** 面板当前长什么样 */
const panel = () =>
  evalJs(`(() => {
    const p = document.querySelector('.dsh-pet-sit');
    if (!p) return { exists: false };
    const cs = getComputedStyle(p);
    return {
      exists: true,
      display: cs.display,
      head: (p.querySelector('.dsh-pet-sit-head') || {}).textContent || '',
      sub: (p.querySelector('.dsh-pet-sit-sub') || {}).textContent || '',
      btns: [...p.querySelectorAll('.dsh-pet-sit-btn')].map((b) => ({
        text: b.textContent,
        w: Math.round(b.getBoundingClientRect().width),
      })),
    };
  })()`);

/** 右键宠物，读菜单树（每个 column 一层） */
const openMenu = () =>
  evalJs(`(() => {
    // 先按 Esc 关掉可能还开着的菜单：onContextMenu 有 menuOpen 守卫，不关就再也弹不出来
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const hit = document.querySelector('.pet-hit') || document.body;
    hit.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 160, clientY: 160 }));
    return true;
  })()`);

const menuTree = () =>
  evalJs(`(() => [...document.querySelectorAll('.dsh-pet-menu-column')].map((c) => ({
    shown: c.style.display !== 'none',
    items: [...c.querySelectorAll('.dsh-pet-menu-item')].map((i) => i.textContent),
  })))()`);

/** 展开某一层的第 n 项（分支节点） */
const hoverBranch = (col, idx) =>
  evalJs(`(() => {
    const c = document.querySelectorAll('.dsh-pet-menu-column')[${col}];
    const item = c && c.querySelectorAll('.dsh-pet-menu-item')[${idx}];
    if (!item) return false;
    item.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
    return true;
  })()`);

/** 点某一层的第 n 项 */
const clickItem = (col, idx) =>
  evalJs(`(() => {
    const c = document.querySelectorAll('.dsh-pet-menu-column')[${col}];
    const item = c && c.querySelectorAll('.dsh-pet-menu-item')[${idx}];
    if (!item) return false;
    item.click();
    return true;
  })()`);

const closeMenu = () =>
  evalJs(`(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); return true; })()`);

const log = (...a) => console.log(...a);

// ---- ① 面板 ----
log('=== ① 提醒态下面板 ===');
let st = await sitState();
log('   宿主 phase = ' + st.phase + '，sitMinutes = ' + st.sitMinutes);
if (st.phase !== 'remind') {
  log('   （不在提醒态，先手动触发一次）');
  await fetch(`${HOST}/sit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'remind-now' }),
  });
  await sleep(2500);
}
log('   面板：' + JSON.stringify(await panel()));

// ---- ② 右键菜单 ----
log('\n=== ② 右键菜单 ===');
await openMenu();
await waitFor("!!document.querySelector('.dsh-pet-menu-column')", '顶层菜单出现');
let tree = await menuTree();
log('   顶层：' + JSON.stringify(tree[0] && tree[0].items));
const sitIdx = (tree[0]?.items || []).findIndex((t) => t.startsWith('久坐提醒'));
log('   「久坐提醒」在顶层第 ' + sitIdx + ' 项');
if (sitIdx < 0) throw new Error('菜单里没有「久坐提醒」—— 补丁没生效？');
await hoverBranch(0, sitIdx);
await waitFor("document.querySelectorAll('.dsh-pet-menu-column').length > 1", '子菜单出现');
tree = await menuTree();
const sub = tree.find((c, i) => i > 0 && c.shown);
log('   子菜单：' + JSON.stringify(sub && sub.items));

// ---- ③ 关掉再打开 ----
log('\n=== ③ 点子菜单「关闭久坐提醒」 ===');
const subCol = tree.findIndex((c, i) => i > 0 && c.shown);
const offIdx = (sub?.items || []).findIndex((t) => t === '关闭久坐提醒');
log('   找到「关闭久坐提醒」：' + (offIdx >= 0 ? '是（第 ' + offIdx + ' 项）' : '否'));
if (offIdx >= 0) {
  await clickItem(subCol, offIdx);
  await sleep(1200);
  st = await sitState();
  log('   宿主 enabled = ' + st.enabled + '，phase = ' + st.phase);
  // 再打开
  await openMenu();
  await waitFor("!!document.querySelector('.dsh-pet-menu-column')", '菜单再次出现');
  tree = await menuTree();
  const i2 = (tree[0]?.items || []).findIndex((t) => t.startsWith('久坐提醒'));
  log('   菜单项现在写作：' + (tree[0]?.items || [])[i2]);
  await hoverBranch(0, i2);
  await waitFor("document.querySelectorAll('.dsh-pet-menu-column').length > 1", '子菜单再次出现');
  tree = await menuTree();
  const c2 = tree.findIndex((c, i) => i > 0 && c.shown);
  await clickItem(c2, tree[c2].items.findIndex((t) => t === '开启久坐提醒'));
  await sleep(1200);
  st = await sitState();
  log('   恢复后 enabled = ' + st.enabled);
}

// ---- ④ 试一下提醒 ----
log('\n=== ④ 点子菜单「现在试一下提醒」 ===');
await openMenu();
await waitFor("!!document.querySelector('.dsh-pet-menu-column')", '菜单第三次出现');
tree = await menuTree();
const i3 = (tree[0]?.items || []).findIndex((t) => t.startsWith('久坐提醒'));
await hoverBranch(0, i3);
await waitFor("document.querySelectorAll('.dsh-pet-menu-column').length > 1", '子菜单第三次出现');
tree = await menuTree();
const c3 = tree.findIndex((c, i) => i > 0 && c.shown);
const tryIdx = tree[c3].items.findIndex((t) => t === '现在试一下提醒');
log('   找到「现在试一下提醒」：' + (tryIdx >= 0 ? '是（第 ' + tryIdx + ' 项）' : '否'));
if (tryIdx >= 0) {
  await clickItem(c3, tryIdx);
  await sleep(2500);
  st = await sitState();
  log('   宿主 phase = ' + st.phase);
  log('   面板：' + JSON.stringify(await panel()));
}

log('\n完成。');
ws.close();
