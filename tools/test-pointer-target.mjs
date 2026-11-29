#!/usr/bin/env node
/**
 * test-pointer-target.mjs —— 点击穿透的「兜底判定」单测（pointer-target.js 的纯函数，不需要起宿主）
 *
 * 这里钉的是**可交互范围到底多大**这件事：
 *   ① 宠物身体上 → 可交互（不穿透）
 *   ② 窗口内、宠物外的透明余量区 → **必须穿透**（那圈有 231px 宽，挡着下层应用就是"周围点不到"）
 *   ③ 窗口外 → 穿透
 *   ④ 渲染端正拿着鼠标输入（拖拽/菜单/对话窗/久坐面板）→ 一律不穿透，优先级最高
 *
 * 用法：node --test tools/test-pointer-target.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PLUGIN_DIR } from '../lib/paths.mjs';

const require = createRequire(import.meta.url);
const HELPER = path.join(PLUGIN_DIR, 'runtime', 'electron-helper');
const PT = require(path.join(HELPER, 'pointer-target.js'));

/** size=462 的实际窗口：924×743（外扩每边 231） */
const BOUNDS = { x: 0, y: 0, width: 924, height: 743 };
const hit = PT.spriteHitRect(BOUNDS);
const cx = (hit.left + hit.right) / 2;
const cy = (hit.top + hit.bottom) / 2;

test('① 光标在宠物身体上 → 可交互', () => {
  assert.equal(PT.decideWindowIgnore(BOUNDS, { x: cx, y: cy }, true, false), false);
});

test('② 窗口内、宠物外的余量区 → 必须穿透（当前可能不穿透：卡在 last ignoring）', () => {
  // 四个方向各取一个"明显在窗口内、明显不在身体上"的点
  const pts = [
    { x: 40, y: 40, who: '左上角' },
    { x: BOUNDS.width - 40, y: 40, who: '右上角' },
    { x: 40, y: BOUNDS.height - 40, who: '左下角' },
    { x: BOUNDS.width - 40, y: BOUNDS.height - 40, who: '右下角' },
    { x: cx, y: 60, who: '身体正上方' }, // 气泡常驻的位置
    { x: 60, y: cy, who: '身体左侧（半只宠物宽）' },
  ];
  for (const p of pts) {
    const r = PT.decideWindowIgnore(BOUNDS, { x: p.x, y: p.y }, false, false);
    assert.equal(r, true, `${p.who}（${p.x},${p.y}）应穿透，实际 ${r ? '穿透' : '挡住'}`);
  }
});

test('③ 光标在窗口外 → 穿透', () => {
  assert.equal(PT.decideWindowIgnore(BOUNDS, { x: -200, y: -200 }, false, false), true);
  assert.equal(PT.decideWindowIgnore(BOUNDS, { x: 5000, y: 5000 }, false, false), true);
});

test('④ 渲染端正用着鼠标输入时，一律不穿透（菜单/对话窗/面板要能点）', () => {
  const pts = [
    { x: 40, y: 40 },
    { x: cx, y: cy },
    { x: -500, y: -500 }, // 拖拽甩得快、宠物滞后于光标时，光标可能已经出窗
  ];
  for (const p of pts) {
    assert.equal(PT.decideWindowIgnore(BOUNDS, p, true, true), false, `busy 时 (${p.x},${p.y}) 不能穿透`);
    assert.equal(PT.decideWindowIgnore(BOUNDS, p, false, true), false, `busy 时 (${p.x},${p.y}) 不能穿透`);
  }
});

test('⑤ 命中区落在窗口里、且不超出宠物 sprite 盒', () => {
  // 命中区必须是窗口坐标里的一个真子集（不能跑到窗口外，否则那部分永远点不到）
  assert.ok(hit.left > BOUNDS.x, '左边界在窗口内');
  assert.ok(hit.right < BOUNDS.x + BOUNDS.width, '右边界在窗口内');
  assert.ok(hit.top > BOUNDS.y, '上边界在窗口内');
  assert.ok(hit.bottom < BOUNDS.y + BOUNDS.height, '下边界在窗口内');
  // 命中区不该比宠物本身还大：舞台 HIT_BOX 是 240×285 / 640×360，落在 462 宽时约 173×206
  assert.ok(hit.right - hit.left < 200, `命中区宽 ${Math.round(hit.right - hit.left)} 太大`);
  assert.ok(hit.bottom - hit.top < 230, `命中区高 ${Math.round(hit.bottom - hit.top)} 太大`);
});

// ---- ⑥ 兜底通道与渲染端的分工：不许抢 ----
//
// 背景（2026-11-29）：「宠物头顶那片空气还是挡点击」。根因不是矩形算错，是**两条通道互相覆盖**：
// 渲染端按像素判"这个点透明 → 穿透"，主进程那条 60ms 兜底轮询按矩形判"这个点在框里 → 不穿透"，
// 每 60ms 用矩形把像素结论盖掉一次。下面四条把"谁说了算"钉死。

test('⑥-a 渲染端刚说过话 → 兜底不许接管（哪怕光标在矩形里）', () => {
  assert.equal(
    PT.fallbackShouldAct({ cursorMoved: true, rendererSilentMs: 100, busy: false }),
    false,
    '渲染端 100ms 前刚判过，兜底插手中段就会用矩形覆盖像素结论',
  );
});

test('⑥-b 渲染端没吭声 + 光标在动 → 兜底接管（鼠标钩子失效时靠它兜住）', () => {
  assert.equal(PT.fallbackShouldAct({ cursorMoved: true, rendererSilentMs: 400, busy: false }), true);
  // 从没吭声过（silentMs = now - 0 → 极大）也必须接管，否则钩子一坏宠物就完全点不动
  assert.equal(PT.fallbackShouldAct({ cursorMoved: true, rendererSilentMs: 1e9, busy: false }), true);
});

test('⑥-c 光标停着不动 → 兜底不许接管（这条是像素判定能站住的关键）', () => {
  // 光标停在宠物头顶那片空气里：渲染端说过一次"穿透"后就再也不发声了（值没变不发 IPC），
  // 若兜底按"它沉默太久"接管，就会立刻把窗口翻回不穿透 —— 用户看到的就是"头顶照样点不到"
  assert.equal(
    PT.fallbackShouldAct({ cursorMoved: false, rendererSilentMs: 5000, busy: false }),
    false,
    '光标不动 = 没有新信息，不许拿旧矩形去覆盖渲染端已经做出的判定',
  );
});

test('⑥-d busy（拖拽/菜单/弹窗/久坐面板）→ 一律立刻接管', () => {
  for (const m of [true, false]) {
    assert.equal(PT.fallbackShouldAct({ cursorMoved: m, rendererSilentMs: 0, busy: true }), true, 'busy 时兜底必须让窗口保持可交互');
  }
});

test('⑥-e 阈值边界：正好等于容忍窗口就算接管', () => {
  assert.equal(PT.fallbackShouldAct({ cursorMoved: true, rendererSilentMs: PT.RENDERER_SILENT_MS, busy: false }), true);
  assert.equal(PT.fallbackShouldAct({ cursorMoved: true, rendererSilentMs: PT.RENDERER_SILENT_MS - 1, busy: false }), false);
});
