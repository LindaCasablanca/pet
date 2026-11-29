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
