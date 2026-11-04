/**
 * probe-sit-input.mjs —— CDP 实测「间隔 / 站立 / 静音」自由填写这条链
 *
 * 要验的是四件只有真跑起来才知道的事：
 *   ① 子菜单里三个设置项都是「点开自己填」，文案带着当前值；
 *   ② 点「间隔 …」后弹出的是**输入卡**，不是又一层档位列表；
 *   ③ 焦点真的落在 input 上（桌宠窗口平时不抢焦点，不 focus 就打不进字）；
 *   ④ 敲字 + 回车，宿主那边的 intervalMin 真的变了 —— 而且面板不会因为开过设置就消失。
 *
 * 前提：宿主以 PET_ELECTRON_ARGS='--no-sandbox --remote-debugging-port=9333' 启动。
 * 用法：node tools/probe-sit-input.mjs
 */
const PORT = process.env.CDP_PORT || 9333;
const HOST = process.env.PET_HOST || 'http://127.0.0.1:3080/dsh-pet-7340';

/** Electron 冷启动要几秒 —— 别一上来就赌它已经好了 */
const waitCdp = async (timeoutMs = 40000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      return await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
    } catch {
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw new Error(`CDP ${PORT} 一直没起来（宿主没开 --remote-debugging-port？）`);
};
const targets = await waitCdp();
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
const waitFor = async (expr, label, timeoutMs = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await evalJs(expr)) return true;
    await sleep(80);
  }
  throw new Error(`等不到：${label}`);
};
const sitState = async () => (await fetch(`${HOST}/sit`)).json();
const post = (body) =>
  fetch(`${HOST}/sit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.json());

/**
 * 右键宠物。返回**按之前**的调试状态 —— 菜单没弹出来时，光看"等不到"是查不出原因的：
 * onContextMenu 有一串守卫（拖拽中/刚拖完/菜单还开着），只有把当时的标记打出来才知道卡在哪。
 * 顺带先补一次 mouseleave（它的语义就是"光标离开窗口 → 收菜单"），当作复位。
 */
const openMenu = () =>
  evalJs(`(() => {
    const dbg = window.__dshPetDebug || {};
    const before = { menuOpen: dbg.menuOpen, inputBusy: dbg.inputBusy, interactive: dbg.interactive,
                     hit: !!document.querySelector('.pet-hit'), ae: document.activeElement && (document.activeElement.className || 'body') };
    window.dispatchEvent(new MouseEvent('mouseleave'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const hit = document.querySelector('.pet-hit') || document.body;
    hit.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 160, clientY: 160 }));
    return before;
  })()`);

const menuTree = () =>
  evalJs(`(() => [...document.querySelectorAll('.dsh-pet-menu-column')].map((c) => ({
    shown: c.style.display !== 'none',
    items: [...c.querySelectorAll('.dsh-pet-menu-item')].map((i) => i.textContent),
  })))()`);

const hoverBranch = (col, idx) =>
  evalJs(`(() => {
    const c = document.querySelectorAll('.dsh-pet-menu-column')[${col}];
    const item = c && c.querySelectorAll('.dsh-pet-menu-item')[${idx}];
    if (!item) return false;
    item.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
    return true;
  })()`);

const clickItem = (col, idx) =>
  evalJs(`(() => {
    const c = document.querySelectorAll('.dsh-pet-menu-column')[${col}];
    const item = c && c.querySelectorAll('.dsh-pet-menu-item')[${idx}];
    if (!item) return false;
    item.click();
    return true;
  })()`);

/** 输入卡当前长什么样（含焦点落在谁身上 —— 这是最能翻车的一条） */
const inputCard = () =>
  evalJs(`(() => {
    const box = document.querySelector('.dsh-pet-sitinput');
    const panel = document.querySelector('.dsh-pet-sit:not(.dsh-pet-sitinput)');
    const ae = document.activeElement;
    const cs = box ? getComputedStyle(box) : null;
    return {
      exists: !!box,
      display: cs ? cs.display : null,
      title: box ? (box.querySelector('.dsh-pet-sit-head') || {}).textContent || '' : '',
      hint: box ? (box.querySelector('.dsh-pet-sit-sub') || {}).textContent || '' : '',
      unit: box ? (box.querySelector('.dsh-pet-sitinput-unit') || {}).textContent || '' : '',
      value: box ? (box.querySelector('.dsh-pet-sitinput-box') || {}).value : null,
      btns: box ? [...box.querySelectorAll('.dsh-pet-sit-btn')].map((b) => b.textContent) : [],
      panelDisplay: panel ? getComputedStyle(panel).display : 'no-panel',
      focus: ae ? ae.className || ae.tagName : 'none',
      inputBusy: window.__dshPetDebug && window.__dshPetDebug.inputBusy,
    };
  })()`);

/** 展开子菜单并返回 { col, items } */
const openSitSub = async () => {
  const before = await openMenu();
  log('   （右键前状态：' + JSON.stringify(before) + '）');
  try {
    await waitFor("!!document.querySelector('.dsh-pet-menu-column')", '顶层菜单出现', 1500);
  } catch (err) {
    log('   ✗ 菜单没弹出来。右键前的状态：' + JSON.stringify(before));
    throw err;
  }
  const t = await menuTree();
  const idx = (t[0]?.items || []).findIndex((s) => s.startsWith('久坐提醒'));
  if (idx < 0) throw new Error('菜单里没有「久坐提醒」');
  await hoverBranch(0, idx);
  await waitFor("document.querySelectorAll('.dsh-pet-menu-column').length > 1", '子菜单出现');
  const t2 = await menuTree();
  const col = t2.findIndex((c, i) => i > 0 && c.shown);
  return { col, items: t2[col].items };
};

const log = (...a) => console.log(...a);

// ---- ① 子菜单文案 ----
log('=== ① 子菜单：三个设置项都该是「点开自己填」 ===');
let st = await sitState();
log(`   宿主：enabled=${st.enabled} intervalMin=${st.intervalMin} standMin=${st.standMin} phase=${st.phase}`);
let sub = await openSitSub();
log('   子菜单：' + JSON.stringify(sub.items));
const ivIdx = sub.items.findIndex((s) => s.startsWith('间隔'));
const sdIdx = sub.items.findIndex((s) => s.startsWith('站立'));
const muIdx = sub.items.findIndex((s) => s.startsWith('静音') || s === '取消静音');
if (!(ivIdx >= 0 && sdIdx >= 0 && muIdx >= 0)) throw new Error('子菜单三项不齐');
if (/^\d+ 分钟$/.test(sub.items[ivIdx].replace(/^间隔 /, ''))) throw new Error('间隔项还是固定档位列表');

// ---- ② 点「间隔 …」→ 出输入卡 ----
log('\n=== ② 点「' + sub.items[ivIdx] + '」 ===');
await clickItem(sub.col, ivIdx);
await waitFor("!!document.querySelector('.dsh-pet-sitinput')", '输入卡出现');
await sleep(250); // 让 setTimeout 里的 focus 跑掉
let card = await inputCard();
log('   输入卡：' + JSON.stringify(card));
if (card.display === 'none') throw new Error('输入卡存在但没显示');
if (!/input|INPUT/i.test(String(card.focus))) throw new Error('焦点没落在输入框上（' + card.focus + '）打字会打空');
if (card.panelDisplay !== 'none' && card.panelDisplay !== 'no-panel') log('   ⚠ 提醒面板没被让位：' + card.panelDisplay);
if (card.inputBusy !== true) throw new Error('inputBusy 没置位 —— 光标一离开宠物身体窗口就会翻回穿透');

// ---- ③ 敲字 + 回车，宿主真的变 ----
log('\n=== ③ 输入 37 + 回车 ===');
const before = (await sitState()).intervalMin;
// ⚠ 打字只用 Input.insertText：上一次同时发 keyDown{text} + char，
//   每个字符被打进去两遍（37 → 3377），看着像"回车没提交"，其实是脚本自己的错。
await evalJs(`(() => { const i = document.querySelector('.dsh-pet-sitinput-box'); i.value = ''; i.focus(); return true; })()`);
await send('Input.insertText', { text: '37' });
card = await inputCard();
log('   敲完输入框里是：' + JSON.stringify(card.value) + '（焦点：' + card.focus + '）');
if (card.value !== '37') throw new Error('文字没进到输入框（实际：' + card.value + '）');
await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
await sleep(900);
st = await sitState();
log(`   宿主 intervalMin：${before} → ${st.intervalMin}`);
if (Number(st.intervalMin) !== 37) throw new Error('回车没提交成功');
card = await inputCard();
log('   输入卡收起了吗：' + card.display);
if (card.display !== 'none') throw new Error('提交后输入卡没收起');

// ---- ④ 越界夹取：填 999 应被夹到 240 ----
log('\n=== ④ 越界夹取（填 999 → 应为 240） ===');
sub = await openSitSub();
await clickItem(sub.col, sub.items.findIndex((s) => s.startsWith('间隔')));
await waitFor("!!document.querySelector('.dsh-pet-sitinput')", '输入卡再次出现');
await sleep(200);
await evalJs(`(() => { const i = document.querySelector('.dsh-pet-sitinput-box'); i.value = '999'; i.focus(); return true; })()`);
await evalJs(`(() => { const i = document.querySelector('.dsh-pet-sitinput-box'); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
await sleep(900);
st = await sitState();
log('   宿主 intervalMin = ' + st.intervalMin + '（期望 240）');
if (Number(st.intervalMin) !== 240) throw new Error('越界没夹住');

// ---- ⑤ 静音：填 1 应被夹到 5，且落 mutedUntil ----
log('\n=== ⑤ 静音填 7 分钟 ===');
sub = await openSitSub();
const muNow = sub.items.findIndex((s) => s.startsWith('静音'));
log('   静音项：' + sub.items[muNow]);
await clickItem(sub.col, muNow);
await waitFor("!!document.querySelector('.dsh-pet-sitinput')", '静音输入卡出现');
await sleep(200);
const micard = await inputCard();
log('   输入卡：' + JSON.stringify({ title: micard.title, value: micard.value, hint: micard.hint, unit: micard.unit }));
await evalJs(`(() => { const i = document.querySelector('.dsh-pet-sitinput-box'); i.value = '7'; i.focus(); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
await sleep(900);
st = await sitState();
const left = st.mutedUntil ? Math.round((st.mutedUntil - Date.now()) / 60000) : 0;
log('   静音剩余约 ' + left + ' 分钟（muteMin=' + st.muteMin + '）');
if (left < 6) throw new Error('静音没生效');

// ---- ⑦ 提醒面板亮着时点开输入卡：面板让位，取消后回来 ----
// 这一条才是最容易翻车的：两张卡都贴在头顶同一处，叠在一起就看不清也没法点；
// 而"取消之后面板要回来"是「人还在提醒里」的事实，不能因为开了个设置就消失。
log('\n=== ⑦ 面板亮着 → 开输入卡 → Esc 取消 ===');
await post({ action: 'remind-now' });
await sleep(2200);
let c7 = await inputCard();
log('   触发提醒后：提醒面板 ' + c7.panelDisplay);
sub = await openSitSub();
await clickItem(sub.col, sub.items.findIndex((s) => s.startsWith('间隔')));
await waitFor("!!document.querySelector('.dsh-pet-sitinput')", '输入卡出现');
await sleep(200);
c7 = await inputCard();
log('   输入卡 ' + c7.display + ' / 提醒面板 ' + c7.panelDisplay + '（期望 block / none）');
if (c7.panelDisplay !== 'none') throw new Error('面板没让位，两张卡叠在一起了');
await evalJs(`(() => { const i = document.querySelector('.dsh-pet-sitinput-box'); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()`);
await sleep(400);
c7 = await inputCard();
log('   取消后：输入卡 ' + c7.display + ' / 提醒面板 ' + c7.panelDisplay + '（期望 none / block）');
if (c7.display !== 'none') throw new Error('Esc 没关掉输入卡');
if (c7.panelDisplay !== 'block') throw new Error('取消后提醒面板没回来');
await post({ action: 'dismiss' });

// ---- ⑥ 收尾：解除静音 + 间隔还原 ----
log('\n=== ⑧ 收尾 ===');
log('   unmute：' + JSON.stringify(await post({ action: 'unmute' })));
// 复原到她实际的设置（45 / 5 / 静音默认 2 小时），别让实测把她的配置留在 240 上
await post({ action: 'config', config: { intervalMin: 45, standMin: 5, muteMin: 120 } });
st = await sitState();
log(`   还原：intervalMin=${st.intervalMin} standMin=${st.standMin} muteMin=${st.muteMin} mutedUntil=${st.mutedUntil}`);

log('\n完成。');
ws.close();
