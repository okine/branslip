// tests/date-jump-and-arrow.test.js
// 回归测试：
//   1. monthKeyFromDayKey（0 起步 dayKey → 1 起步补零 YYYY-MM）
//   2. findJumpTarget / resolveDateJumpTarget（精准命中、无消息跳到最近较晚日期、跨未加载月份按需加载、晚于末条返回空）
//   3. date-menu 不绑 pointerleave（避免触屏抬手抢先销毁导致点不开日历）
//   4. 时之箭 collectTimeArrowTopics 过滤 1970-01 / 0ms / 1ms 坏时间戳
//   5. QQ 导入缺时间戳不落入 1970-01-01

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import './_browser-stubs.js';

const { monthKeyFromDayKey, monthFileName } = await import('../format.js');
const { findJumpTarget, resolveDateJumpTarget } = await import('../entries-date.js');
const { collectTimeArrowTopics } = await import('../pages.js');
const { parseQQExport } = await import('../import-qq.js');

function mkEntry(id, stamp) {
  return {
    id,
    createdAt: Date.parse(stamp),
    _writeStamp: stamp,
    text: '内容 ' + id,
  };
}

test('monthKeyFromDayKey：全年 12 个月（0 起步不补零）全部正确转换', () => {
  assert.equal(monthKeyFromDayKey('2025-0-1'), '2025-01');
  assert.equal(monthKeyFromDayKey('2025-2-15'), '2025-03');
  assert.equal(monthKeyFromDayKey('2025-8-9'), '2025-09');
  assert.equal(monthKeyFromDayKey('2025-9-31'), '2025-10');
  assert.equal(monthKeyFromDayKey('2025-10-5'), '2025-11');
  assert.equal(monthKeyFromDayKey('2025-11-31'), '2025-12');
  assert.equal(monthKeyFromDayKey(''), null);
  assert.equal(monthKeyFromDayKey('bad'), null);
  assert.equal(monthKeyFromDayKey('2025-12-1'), null);
});

test('findJumpTarget：当天有记录精准命中第一条；无记录跳到最近较晚日期第一条；晚于末条返回空', () => {
  const entries = [
    mkEntry('a1', '2025-03-05 09:00:00.000+08:00'),
    mkEntry('a2', '2025-03-05 18:00:00.000+08:00'),
    mkEntry('b1', '2025-03-12 08:00:00.000+08:00'),
    mkEntry('b2', '2025-03-12 20:00:00.000+08:00'),
    mkEntry('c1', '2025-11-03 10:00:00.000+08:00'),
  ];

  /* 当天有记录 → 返回当天第一条 */
  const exact = findJumpTarget(entries, '2025-2-5');
  assert.equal(exact.exact, true);
  assert.equal(exact.entry.id, 'a1');

  /* 当天无记录 → 跳到最近的较晚日期（2025-03-12）的第一条 */
  const gap = findJumpTarget(entries, '2025-2-7');
  assert.equal(gap.exact, false);
  assert.equal(gap.entry.id, 'b1');

  /* 跨月空档 → 跳到 2025-11-03 */
  const crossMonth = findJumpTarget(entries, '2025-5-1');
  assert.equal(crossMonth.exact, false);
  assert.equal(crossMonth.entry.id, 'c1');

  /* 早于最早记录 → 跳到最早一条 */
  const beforeAll = findJumpTarget(entries, '2020-0-1');
  assert.equal(beforeAll.exact, false);
  assert.equal(beforeAll.entry.id, 'a1');

  /* 晚于最晚记录 → null */
  const afterAll = findJumpTarget(entries, '2025-11-1');
  assert.equal(afterAll.entry, null);
  assert.equal(afterAll.exact, false);
});

test('resolveDateJumpTarget：懒加载模式下按需读目标月；目标月无更晚记录时沿未加载月升序找到真正最近较晚日期', async () => {
  const disk = {
    '2023-05': [mkEntry('e2305', '2023-05-20 12:00:00.000+08:00')],
    '2024-03': [mkEntry('e2403', '2024-03-04 12:00:00.000+08:00')],
    '2024-07': [mkEntry('e2407', '2024-07-09 12:00:00.000+08:00')],
    '2025-11': [mkEntry('e2511', '2025-11-15 12:00:00.000+08:00')],
    '2026-12': [mkEntry('e2612', '2026-12-20 12:00:00.000+08:00')],
  };

  function makeNode() {
    return {
      id: 't1',
      entries: [...disk['2026-12']],
      _entryFiles: Object.keys(disk).map(monthFileName),
      _loadedFiles: new Set([monthFileName('2026-12')]),
      _allLoaded: false,
    };
  }

  function makeLoader(calls) {
    return async (node, mk, withNeighbors) => {
      calls.push({ mk, withNeighbors });
      const list = [mk];
      if (withNeighbors) {
        const y = +mk.slice(0, 4), m = +mk.slice(5, 7);
        const prev = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
        const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
        list.push(prev, next);
      }
      for (const k of list) {
        const fn = monthFileName(k);
        if (!disk[k] || node._loadedFiles.has(fn)) continue;
        node._loadedFiles.add(fn);
        node.entries.push(...disk[k]);
      }
      node.entries.sort((a, b) => a.createdAt - b.createdAt);
      node._allLoaded = node._entryFiles.every(f => node._loadedFiles.has(f));
    };
  }

  /* 1. 11 月（0 起步 m=10）精准命中，不应错位到 10 月 */
  {
    const n = makeNode();
    const calls = [];
    const r = await resolveDateJumpTarget(n, '2025-10-15', makeLoader(calls));
    assert.equal(r.exact, true);
    assert.equal(r.entry.id, 'e2511');
    assert.equal(calls[0].mk, '2025-11');
  }

  /* 2. 选 2024-03-10（该月只有 03-04），不能误跳 2026-12，应按需加载 2024-07 并跳到 e2407 */
  {
    const n = makeNode();
    const calls = [];
    const r = await resolveDateJumpTarget(n, '2024-2-10', makeLoader(calls));
    assert.equal(r.exact, false);
    assert.equal(r.entry.id, 'e2407');
    assert.ok(!n._loadedFiles.has(monthFileName('2023-05')), '不应多余加载更早月份');
    assert.ok(!n._loadedFiles.has(monthFileName('2025-11')), '找到 2024-07 后应立即停止');
  }

  /* 3. 选 2020-01-01（早于全话题所有记录），应跳到真正最早的 2023-05，而不是已加载的 2026-12 */
  {
    const n = makeNode();
    const calls = [];
    const r = await resolveDateJumpTarget(n, '2020-0-1', makeLoader(calls));
    assert.equal(r.exact, false);
    assert.equal(r.entry.id, 'e2305');
  }

  /* 4. 选 2026-12-31（晚于末条），返回 entry: null */
  {
    const n = makeNode();
    const calls = [];
    const r = await resolveDateJumpTarget(n, '2026-11-31', makeLoader(calls));
    assert.equal(r.entry, null);
  }
});

test('entries-date.js 静态守卫：日期菜单不得绑定 pointerleave 关闭（防止触屏点不开日历）', () => {
  const src = fs.readFileSync(new URL('../entries-date.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /menu\.addEventListener\(\s*['"]pointerleave['"]/);
  assert.doesNotMatch(src, /dayKeyOfEntry\(e\)\.startsWith\(mk\)/);
  assert.doesNotMatch(src, /String\(key\s*\|\|\s*''\)\.slice\(0,\s*7\)/);
});

test('collectTimeArrowTopics：过滤 _记录-1970-01.md 与 0ms/1ms 坏时间戳，不把时间轴拉回 1970.01.01', () => {
  const nowMs = Date.parse('2026-12-26T12:00:00.000+08:00');
  const validStart = Date.parse('2024-06-01T10:00:00.000+08:00');
  const validEnd = Date.parse('2026-10-01T10:00:00.000+08:00');

  const nCorruptMixed = {
    id: 'r1',
    title: 'QQ记录',
    topicId: '2026-12-20 10:00:00.000+08:00',
    entries: [
      { id: 'bad0', createdAt: 0 },
      { id: 'bad1', createdAt: 1 },
      { id: 'good1', createdAt: validStart },
      { id: 'good2', createdAt: validEnd },
    ],
    _entryFiles: ['_记录-1970-01.md', '_记录-2024-06.md', '_记录-2026-10.md'],
    children: [],
  };

  const nOnly1970 = {
    id: 'r2',
    title: '纯坏时间戳话题',
    topicId: null,
    entries: [{ id: 'badOnly', createdAt: 1 }],
    _entryFiles: ['_记录-1970-01.md'],
    children: [],
  };

  const topics = collectTimeArrowTopics([nCorruptMixed, nOnly1970], nowMs);
  assert.equal(topics.length, 1);
  assert.equal(topics[0].node.id, 'r1');
  assert.ok(new Date(topics[0].startMs).getFullYear() === 2024,
    '起点应为 2024 而非 1970，实际=' + new Date(topics[0].startMs).toISOString());
});

test('parseQQExport：缺失或 0 时间戳消息不会落入 1970-01-01', () => {
  const t1 = Date.parse('2025-05-10T10:00:00.000+08:00');
  const t2 = Date.parse('2025-05-10T10:05:00.000+08:00');
  const json = JSON.stringify({
    chatInfo: { name: '测试好友', type: 'private', peerUid: 'u1' },
    messages: [
      { id: 'm0', timestamp: 0, sender: { uid: 'u1', name: 'A' }, content: { text: '开头缺时间' } },
      { id: 'm1', timestamp: t1, sender: { uid: 'u1', name: 'A' }, content: { text: '正常消息1' } },
      { id: 'm2', timestamp: null, sender: { uid: 'u1', name: 'A' }, content: { text: '中间缺时间' } },
      { id: 'm3', timestamp: t2, sender: { uid: 'u1', name: 'A' }, content: { text: '正常消息2' } },
    ],
  });
  const conv = parseQQExport(json)[0];
  const entries = conv.root.entries;
  assert.equal(entries.length, 4);
  for (const e of entries) {
    assert.ok(e.createdAt >= Date.UTC(2025, 0, 1),
      '不应落入 1970，实际=' + new Date(e.createdAt).toISOString());
  }
  assert.ok(entries[0].createdAt < entries[1].createdAt, '开头缺时间应排在首条有效消息之前');
  assert.ok(entries[2].createdAt > entries[1].createdAt && entries[2].createdAt < entries[3].createdAt,
    '中间缺时间应紧跟前一条有效消息');
});
