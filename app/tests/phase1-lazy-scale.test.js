// tests/phase1-lazy-scale.test.js
'use strict';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './_browser-stubs.js';

const { Store } = await import('../store.js');
const { Mutate } = await import('../mutate.js');
const {
  scanDir, loadLatestMonths, loadOlderMonth, loadNewerMonth, loadSpecificMonth,
  hasOlderMonths, hasNewerMonths, loadSilentTopic, unloadSilentTopic, evictOldTopics, wireLoader,
} = await import('../loader.js');
const { refreshStatusStats } = await import('../writer.js');
const { collectTimeArrowTopics } = await import('../pages.js');
const { writeMonthFile, findOrphanAttachments } = await import('../io.js');
const {
  rememberScroll, flushScroll, flushCurrentScroll, recallScroll, recallAnchor, clearScrollState,
} = await import('../entries-jump.js');

function memDir(name, initFiles = {}) {
  const files = new Map();
  const dirs = new Map();
  for (const [k, v] of Object.entries(initFiles)) {
    if (typeof v === 'string') files.set(k, Buffer.from(v));
    else if (v && v.kind === 'directory') dirs.set(k, v);
  }
  return {
    kind: 'directory', name,
    async getFileHandle(n, o) {
      if (!files.has(n)) {
        if (!(o && o.create)) { const e = new Error('NF:' + n); e.name = 'NotFoundError'; throw e; }
        files.set(n, Buffer.alloc(0));
      }
      const buf = files.get(n);
      return {
        async getFile() {
          return {
            name: n, size: buf.length, type: '',
            text: async () => buf.toString('utf8'),
            arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
          };
        },
        async createWritable() {
          const chunks = [];
          return {
            async write(v) {
              if (v instanceof Uint8Array || Buffer.isBuffer(v)) chunks.push(Buffer.from(v));
              else chunks.push(Buffer.from(String(v)));
            },
            async close() { files.set(n, Buffer.concat(chunks)); },
            async abort() {},
          };
        },
      };
    },
    async getDirectoryHandle(n, o) {
      if (!dirs.has(n)) {
        if (!(o && o.create)) { const e = new Error('NF:' + n); e.name = 'NotFoundError'; throw e; }
        dirs.set(n, memDir(n));
      }
      return dirs.get(n);
    },
    async removeEntry(n) { files.delete(n); dirs.delete(n); },
    async *entries() {
      for (const [n] of files) yield [n, { kind: 'file' }];
      for (const [n] of dirs) yield [n, { kind: 'directory' }];
    },
    _files: files, _dirs: dirs,
  };
}

function makeMonthMd(title, mk, items) {
  let md = '# ' + title + ' · ' + mk + '\n';
  for (const [stamp, text] of items) {
    md += '\n## ' + stamp + '\n\n' + text + '\n';
  }
  return md;
}

/* ---------- 1. 零正文启动 + 按月双向懒加载 ---------- */

test('Phase1-loader: lazy 启动不读正文，按月向前/向后/指定月懒加载均正确', async () => {
  const dir = memDir('QQ大群', {
    '_话题.json': JSON.stringify({ createdAt: '2024-01-01 00:00:00.000+08:00', source: 'qq' }),
    '_置顶.json': JSON.stringify([Date.parse('2024-01-10T10:00:00.000+08:00')]),
    '_记录-2024-01.md': makeMonthMd('QQ大群', '2024-01', [
      ['2024-01-10 10:00:00.000+08:00', '2024年第一条'],
    ]),
    '_记录-2025-06.md': makeMonthMd('QQ大群', '2025-06', [
      ['2025-06-15 12:00:00.000+08:00', '2025年中间条'],
    ]),
    '_记录-2026-11.md': makeMonthMd('QQ大群', '2026-11', [
      ['2026-11-20 09:00:00.000+08:00', '2026年11月'],
    ]),
    '_记录-2026-12.md': makeMonthMd('QQ大群', '2026-12', [
      ['2026-12-01 08:00:00.000+08:00', '2026年12月A'],
      ['2026-12-02 08:00:00.000+08:00', '2026年12月B'],
    ]),
  });

  const node = await scanDir(dir, 'QQ大群', { lazy: true });
  assert.equal(node.entries.length, 0, 'lazy 启动不应读入任何正文');
  assert.equal(node._entriesLoaded, false);
  assert.equal(node._allLoaded, false);
  assert.equal(node._metaLoaded, false, 'lazy 启动延迟读取置顶/折叠');
  assert.deepEqual(node._entryFiles, [
    '_记录-2024-01.md', '_记录-2025-06.md', '_记录-2026-11.md', '_记录-2026-12.md',
  ]);

  /* 挂载到 Store 以便测试增量索引 */
  Store.root.children = [node];
  Store.rebuildIndex();

  /* 仅加载最新 1 个月 */
  const r1 = await loadLatestMonths(node, { minEntries: 2, maxMonths: 1 });
  assert.equal(r1.filesLoaded, 1);
  assert.equal(node.entries.length, 2);
  assert.equal(node._metaLoaded, true);
  assert.equal(node.pinned.length, 1, '打开话题后应延迟读出 _置顶.json');
  assert.equal(hasOlderMonths(node), true);
  assert.equal(hasNewerMonths(node), false);
  assert.ok(Store.entry(node.entries[0].id), '新加载条目应增量进入 Store.entryIndex');

  /* 向上加载紧邻更早的 2026-11 */
  const r2 = await loadOlderMonth(node);
  assert.equal(r2.file, '_记录-2026-11.md');
  assert.equal(r2.added, 1);
  assert.equal(node.entries[0].text, '2026年11月');

  /* 跳读指定历史月 2024-01（跳过 2025-06） */
  const r3 = await loadSpecificMonth(node, '2024-01');
  assert.equal(r3.added, 1);
  assert.equal(node.entries[0].text, '2024年第一条');
  assert.equal(node._allLoaded, false, '2025-06 仍未加载');

  /* 再加载 2025-06 后即全部加载完毕 */
  const r4 = await loadSpecificMonth(node, '2025-06');
  assert.equal(r4.added, 1);
  assert.equal(node._allLoaded, true);
  assert.equal(hasOlderMonths(node), false);
  assert.equal(node.entries.length, 5);
});

/* ---------- 2. 静默话题按月懒加载与取消加载 ---------- */

test('Phase1-silent: 静默话题保留未加载状态，点击加载走按月懒加载，取消加载释放索引', async () => {
  const dir = memDir('静默大群', {
    '_话题.json': JSON.stringify({ createdAt: '2025-01-01 00:00:00.000+08:00', silent: true }),
    '_记录-2025-01.md': makeMonthMd('静默大群', '2025-01', [
      ['2025-01-01 09:00:00.000+08:00', '旧月'],
    ]),
    '_记录-2026-12.md': makeMonthMd('静默大群', '2026-12', Array.from({ length: 85 }, (_, i) => [
      '2026-12-01 09:' + String(Math.floor(i / 60)).padStart(2, '0') + ':' + String(i % 60).padStart(2, '0') + '.000+08:00',
      '消息 ' + i,
    ])),
  });
  const node = await scanDir(dir, '静默大群', { lazy: true });
  assert.equal(node.silent, true);
  assert.equal(node._entriesLoaded, false);

  Store.root.children = [node];
  Store.rebuildIndex();

  const added = await loadSilentTopic(node);
  assert.equal(added, 85, '最新月已凑够 >=80 条，不应继续把 2025-01 也一次全读进来');
  assert.equal(node._entriesLoaded, true);
  assert.equal(node._allLoaded, false);
  const firstId = node.entries[0].id;
  assert.ok(Store.entry(firstId));

  const removed = unloadSilentTopic(node);
  assert.equal(removed, 85);
  assert.equal(node.entries.length, 0);
  assert.equal(node._entriesLoaded, false);
  assert.equal(Store.entry(firstId), null, '卸载后应从 Store 索引摘除');
});

/* ---------- 3. LRU 自动回收保护当前话题与有草稿话题 ---------- */

test('Phase1-LRU: 超出内存预算时按最久未访问淘汰，保留当前话题与含草稿话题', () => {
  const mkNode = (id, count, lastAccessAt) => {
    const entries = Array.from({ length: count }, (_, i) => ({
      id: id + '-e' + i, text: 't' + i, createdAt: 1700000000000 + i * 10,
    }));
    return {
      id, title: id, _name: id, _dir: null, children: [], entries,
      pinned: [], folds: [], _entryFiles: ['_记录-2026-12.md'],
      _loadedFiles: new Set(['_记录-2026-12.md']), _allLoaded: true, _entriesLoaded: true,
      _lastAccessAt: lastAccessAt,
    };
  };

  const nOld = mkNode('old', 60, 100);
  const nDraft = mkNode('draft', 60, 200);
  const nCur = mkNode('cur', 60, 300);

  Store.root.children = [nOld, nDraft, nCur];
  Store.rebuildIndex();
  Store.ui.selectedId = 'cur';
  Store.ui.drafts.set('draft', '还没发完的草稿');

  const evicted = evictOldTopics('cur', 100);
  assert.equal(evicted, 60);
  assert.equal(nOld.entries.length, 0, '最久未访问的 old 应被淘汰');
  assert.equal(Store.entry('old-e0'), null, '被淘汰话题的索引应被移除');
  assert.equal(nDraft.entries.length, 60, '含未发送草稿的话题不应被淘汰');
  assert.equal(nCur.entries.length, 60, '当前正在看的话题不应被淘汰');

  Store.ui.drafts.clear();
  Store.ui.selectedId = null;
});

/* ---------- 4. 守卫 1：writeMonthFile 拒绝误删/误覆写未加载月份 ---------- */

test('Phase1-guard1: writeMonthFile 不删除也不覆写未加载的历史月份文件，允许创建新月', async () => {
  const dir = memDir('守卫测试', {
    '_记录-2024-05.md': makeMonthMd('守卫测试', '2024-05', [
      ['2024-05-01 10:00:00.000+08:00', '珍贵历史记录'],
    ]),
  });
  const node = await scanDir(dir, '守卫测试', { lazy: true });

  /* 内存中 2024-05 为空 → 严禁删除磁盘文件 */
  await writeMonthFile(node, '2024-05');
  assert.ok(dir._files.has('_记录-2024-05.md'), '未加载的历史月份文件绝不能被删');

  /* 强行往未加载的 2024-05 写新记录 → 必须抛错拒写 */
  node.entries.push({
    id: 'bad1', text: '误插', createdAt: Date.parse('2024-05-02T10:00:00.000+08:00'),
    _writeStamp: '2024-05-02 10:00:00.000+08:00',
  });
  await assert.rejects(() => writeMonthFile(node, '2024-05'), /尚未加载/);
  assert.ok(dir._files.get('_记录-2024-05.md').toString('utf8').includes('珍贵历史记录'));

  /* 盘上不存在的新月份 2026-12 → 允许创建并登记 */
  node.entries = [{
    id: 'ok1', text: '新月第一条', createdAt: Date.parse('2026-12-20T10:00:00.000+08:00'),
    _writeStamp: '2026-12-20 10:00:00.000+08:00',
  }];
  await writeMonthFile(node, '2026-12');
  assert.ok(dir._files.has('_记录-2026-12.md'));
  assert.ok(node._loadedFiles.has('_记录-2026-12.md'));
  assert.ok(node._entryFiles.includes('_记录-2026-12.md'));
});

/* ---------- 5. 守卫 2：findOrphanAttachments 流式扫描未加载月份不误删旧图 ---------- */

test('Phase1-guard2: findOrphanAttachments 在部分加载时流式扫完未加载月份，不误删历史图片', async () => {
  const att = memDir('attachments', {
    'old-keep.png': 'OLD_IMG',
    'new-keep.png': 'NEW_IMG',
    'real-orphan.png': 'ORPHAN',
  });
  const dir = memDir('图片守卫', {
    attachments: att,
    '_记录-2024-01.md': makeMonthMd('图片守卫', '2024-01', [
      ['2024-01-01 10:00:00.000+08:00', '历史图 ![](attachments/old-keep.png)'],
    ]),
    '_记录-2026-12.md': makeMonthMd('图片守卫', '2026-12', [
      ['2026-12-20 10:00:00.000+08:00', '最新图 ![](attachments/new-keep.png)'],
    ]),
  });

  const node = await scanDir(dir, '图片守卫', { lazy: true });
  await loadLatestMonths(node, { minEntries: 1, maxMonths: 1 });
  assert.equal(node._allLoaded, false, '2024-01 尚未载入内存');

  const orphans = await findOrphanAttachments(node);
  assert.deepEqual(orphans, ['real-orphan.png']);
  assert.equal(node._allLoaded, false, '流式扫描不应把历史月份塞进常驻内存');
});

/* ---------- 6. Syncthing 防冲突：scroll 仅存 localStorage，不写 _话题.json ---------- */

test('Phase1-scroll: flushScroll 写入 localStorage 且绝不修改 _话题.json，跨重启可恢复 blockId', async () => {
  const lsMap = new Map();
  const prevLS = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: k => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => { lsMap.set(k, String(v)); },
    removeItem: k => { lsMap.delete(k); },
  };
  const prevDir = Store.dir;
  try {
    const topicMetaRaw = JSON.stringify({ createdAt: '2026-01-01 00:00:00.000+08:00', intro: '不变' });
    const dir = memDir('同步话题', { '_话题.json': topicMetaRaw });
    Store.setDir(memDir('vault-sync'));
    const node = {
      id: 'sync-1', title: '同步话题', _name: '同步话题', _dir: dir,
      topicId: '2026-01-01 00:00:00.000+08:00',
      entries: [], children: [], pinned: [], folds: [], scroll: null,
    };
    Store.root.children = [node];
    Store.rebuildIndex();

    clearScrollState();
    rememberScroll('sync-1', 1234);
    flushScroll('sync-1');

    /* _话题.json 字节完全未动 */
    assert.equal(dir._files.get('_话题.json').toString('utf8'), topicMetaRaw);

    /* 清空内存态模拟重启 → 仍能从 localStorage 恢复 scrollTop */
    clearScrollState();
    node.scroll = null;
    assert.equal(recallScroll('sync-1', node), 1234);

    /* 合并视图下 flushCurrentScroll 不应污染单话题记录 */
    Store.ui.selectedId = 'sync-1';
    Store.ui.merged = 'all';
    flushCurrentScroll();
    assert.equal(recallScroll('sync-1', node), 1234);
    Store.ui.merged = null;
    Store.ui.selectedId = null;
  } finally {
    clearScrollState();
    Store.setDir(prevDir);
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
  }
});

/* ---------- 7. 页脚已加载记录数随静默加载 / 卸载实时更新 ---------- */

test('Phase1-footer: 加载与卸载静默话题时自动刷新页脚已加载记录数', async () => {
  const dir = memDir('静默计数', {
    '_话题.json': JSON.stringify({ createdAt: '2026-01-01 00:00:00.000+08:00', silent: true }),
    '_记录-2026-12.md': makeMonthMd('静默计数', '2026-12', [
      ['2026-12-01 09:00:00.000+08:00', '条1'],
      ['2026-12-02 09:00:00.000+08:00', '条2'],
      ['2026-12-03 09:00:00.000+08:00', '条3'],
    ]),
  });
  const node = await scanDir(dir, '静默计数', { lazy: true });
  Store.root.children = [node];
  Store.rebuildIndex();
  Store.fs.ready = true;
  Store.fs.hasError = false;
  Store.fs.pending = 0;
  Store.fs.busyOps = 0;

  const fakeSaveText = { textContent: '' };
  const origQS = document.querySelector;
  document.querySelector = sel => (sel === '#saveText' ? fakeSaveText : origQS.call(document, sel));
  wireLoader({ onEntriesChanged: refreshStatusStats });

  try {
    refreshStatusStats();
    assert.equal(fakeSaveText.textContent, '已保存 · 1 个话题 · 已加载 0 条记录');

    await loadSilentTopic(node);
    assert.equal(fakeSaveText.textContent, '已保存 · 1 个话题 · 已加载 3 条记录');

    unloadSilentTopic(node);
    assert.equal(fakeSaveText.textContent, '已保存 · 1 个话题 · 已加载 0 条记录');
  } finally {
    document.querySelector = origQS;
    wireLoader({ onEntriesChanged: null });
  }
});

/* ---------- 8. 时之箭兼容懒加载（未打开根话题与纯容器根话题都能展示） ---------- */

test('Phase1-timeArrow: 懒启动未加载 entries 时仍能按 _entryFiles 与子话题收集时之箭数据', async () => {
  const subDir = memDir('子群', {
    '_话题.json': JSON.stringify({ createdAt: '2026-05-01 00:00:00.000+08:00' }),
    '_记录-2023-03.md': makeMonthMd('子群', '2023-03', [
      ['2023-03-10 10:00:00.000+08:00', '2023旧消息'],
    ]),
  });
  const containerDir = memDir('QQ总集', {
    '_话题.json': JSON.stringify({ createdAt: '2026-05-01 00:00:00.000+08:00' }),
    '子群': subDir,
  });
  const directDir = memDir('日记', {
    '_话题.json': JSON.stringify({ createdAt: '2025-01-01 00:00:00.000+08:00' }),
    '_记录-2025-02.md': makeMonthMd('日记', '2025-02', [
      ['2025-02-01 08:00:00.000+08:00', '一条日记'],
    ]),
  });
  const emptyDir = memDir('空话题', {
    '_话题.json': JSON.stringify({ createdAt: '2026-01-01 00:00:00.000+08:00' }),
  });

  const nContainer = await scanDir(containerDir, 'QQ总集', { lazy: true });
  const nDirect = await scanDir(directDir, '日记', { lazy: true });
  const nEmpty = await scanDir(emptyDir, '空话题', { lazy: true });

  const nowMs = Date.parse('2026-12-24T12:00:00.000+08:00');
  const topics = collectTimeArrowTopics([nContainer, nDirect, nEmpty], nowMs);
  assert.equal(topics.length, 2, '空话题跳过，有记录文件的容器根话题和直属根话题都应出现');
  assert.deepEqual(topics.map(t => t.node.title), ['QQ总集', '日记']);
  for (const t of topics) {
    assert.ok(t.startMs <= t.endMs, '起止时间顺序必须合法');
  }
  assert.equal(new Date(topics[0].startMs).getFullYear(), 2023, '应从子话题最早月份正确推算起点');
});
