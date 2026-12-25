// tests/subtree-search-silent.test.js
'use strict';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './_browser-stubs.js';

const { Store } = await import('../store.js');
const { scanDir, loadLatestMonths } = await import('../loader.js');
const {
  parseQuery, describeTopicScope, scanUnloadedSubtree,
} = await import('../search.js');
const {
  buildTopicMenuItems, collectSubtreeNodes, toggleSilentSubtree, wireTree,
} = await import('../tree.js');

function memDir(name, initFiles = {}, readLog = null) {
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
          if (readLog) readLog.push(name + '/' + n);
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
        dirs.set(n, memDir(n, {}, readLog));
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

/* ---------- 1. describeTopicScope 统计准确性 ---------- */

test('subtree-search: describeTopicScope 准确区分未加载非静默子话题与显式静默子话题', async () => {
  const leafNormal = memDir('普通子话题', {
    '_话题.json': JSON.stringify({ createdAt: '2025-01-01 00:00:00.000+08:00' }),
    '_记录-2025-02.md': makeMonthMd('普通子话题', '2025-02', [
      ['2025-02-01 10:00:00.000+08:00', '未加载子话题里的关键词：琥珀'],
    ]),
  });
  const leafSilent = memDir('静默子话题', {
    '_话题.json': JSON.stringify({ createdAt: '2025-01-01 00:00:00.000+08:00', silent: true }),
    '_记录-2025-03.md': makeMonthMd('静默子话题', '2025-03', [
      ['2025-03-01 10:00:00.000+08:00', '静默子话题里的关键词：琥珀'],
    ]),
  });
  const parentDir = memDir('父话题', {
    '_话题.json': JSON.stringify({ createdAt: '2025-01-01 00:00:00.000+08:00' }),
    '_记录-2024-01.md': makeMonthMd('父话题', '2024-01', [
      ['2024-01-01 10:00:00.000+08:00', '旧月关键词：琥珀'],
    ]),
    '_记录-2026-12.md': makeMonthMd('父话题', '2026-12', [
      ['2026-12-01 10:00:00.000+08:00', '新月已加载'],
    ]),
    '普通子话题': leafNormal,
    '静默子话题': leafSilent,
  });

  const parent = await scanDir(parentDir, '父话题', { lazy: true });
  Store.root.children = [parent];
  Store.rebuildIndex();

  /* 只加载父话题最新一个月，使父话题仍有 2024-01 未加载 */
  await loadLatestMonths(parent, { minEntries: 1, maxMonths: 1 });

  const info = describeTopicScope(parent);
  assert.equal(info.subCount, 2);
  assert.equal(info.unloadedSelf, true);
  assert.equal(info.unloadedSubCount, 1, '只有普通子话题计入未加载搜索范围');
  assert.equal(info.unloadedCount, 2);
  assert.equal(info.unloadedFileCount, 2, '父话题 2024-01 + 普通子话题 2025-02');
  assert.equal(info.silentUnloadedSubCount, 1, '显式静默子话题应单独计数并跳过');
  assert.equal(info.silentUnloadedCount, 1);
});

/* ---------- 2. scanUnloadedSubtree 流式磁盘扫描 + 静默跳过 + 日期剪枝 + is:pinned ---------- */

test('subtree-search: scanUnloadedSubtree 扫非静默未加载月份、跳过显式静默、不驻留内存、支持日期剪枝与置顶过滤', async () => {
  const readLog = [];
  const subNormalDir = memDir('子A', {
    '_话题.json': JSON.stringify({ createdAt: '2024-01-01 00:00:00.000+08:00' }),
    '_置顶.json': JSON.stringify([Date.parse('2025-06-10T10:00:00.000+08:00')]),
    '_记录-2023-05.md': makeMonthMd('子A', '2023-05', [
      ['2023-05-01 10:00:00.000+08:00', '很久以前的星光'],
    ]),
    '_记录-2025-06.md': makeMonthMd('子A', '2025-06', [
      ['2025-06-10 10:00:00.000+08:00', '2025置顶星光'],
    ]),
  }, readLog);
  const subSilentDir = memDir('子静默', {
    '_话题.json': JSON.stringify({ createdAt: '2024-01-01 00:00:00.000+08:00', silent: true }),
    '_记录-2025-06.md': makeMonthMd('子静默', '2025-06', [
      ['2025-06-10 11:00:00.000+08:00', '静默里的星光绝不能被扫到'],
    ]),
  }, readLog);
  const rootDir = memDir('主话题', {
    '_话题.json': JSON.stringify({ createdAt: '2024-01-01 00:00:00.000+08:00' }),
    '_记录-2025-01.md': makeMonthMd('主话题', '2025-01', [
      ['2025-01-15 10:00:00.000+08:00', '主话题旧月星光'],
    ]),
    '子A': subNormalDir,
    '子静默': subSilentDir,
  }, readLog);

  const root = await scanDir(rootDir, '主话题', { lazy: true });
  Store.root.children = [root];
  Store.rebuildIndex();

  /* 普通关键词搜索：应命中 主话题(2025-01) + 子A(2023-05, 2025-06)，绝不读 子静默 */
  readLog.length = 0;
  const hitsAll = await scanUnloadedSubtree(root, parseQuery('星光'));
  assert.equal(hitsAll.length, 3);
  assert.ok(hitsAll.every(h => h.doc.fromDisk === true));
  assert.ok(hitsAll.every(h => h.doc.node.title !== '子静默'));
  assert.ok(!readLog.some(p => p.startsWith('子静默/')), '显式静默子话题不应触发磁盘读');
  assert.equal(root.entries.length, 0, '流式扫描不应把记录塞进常驻内存');
  assert.equal(root.children.find(c => c.title === '子A').entries.length, 0);

  /* 日期范围剪枝：after:2025-01-01 应直接跳过 子A/_记录-2023-05.md 根本不读盘 */
  readLog.length = 0;
  const hitsAfter = await scanUnloadedSubtree(root, parseQuery('星光 after:2025-01-01'));
  assert.equal(hitsAfter.length, 2);
  assert.ok(!readLog.includes('子A/_记录-2023-05.md'), '超出 after 范围的月份文件不应被读取');

  /* is:pinned：自动延迟加载 _置顶.json，只命中置顶条目 */
  const hitsPinned = await scanUnloadedSubtree(root, parseQuery('is:pinned 星光'));
  assert.equal(hitsPinned.length, 1);
  assert.equal(hitsPinned[0].doc.e.text, '2025置顶星光');
  assert.equal(hitsPinned[0].doc.fileName, '_记录-2025-06.md');

  /* 命中上限保护：达到 maxHits 后立即停止继续扫盘并回报 capped=true */
  let sawCapped = false;
  const hitsCapped = await scanUnloadedSubtree(root, parseQuery('星光'), {
    maxHits: 2,
    onBatch: b => { if (b.capped) sawCapped = true; },
  });
  assert.equal(hitsCapped.length, 2, '达到 maxHits 上限应截断');
  assert.equal(sawCapped, true, '应通知调用方命中已达上限');
});

/* ---------- 3. 分割静默菜单与子树批量静默 ---------- */

test('tree-silent-split: 叶子与父话题菜单结构正确，含子话题批量静默与取消静默均生效且跳过已是目标态的节点', async () => {
  const leafWriteCounts = new Map();
  function trackedDir(name, init) {
    const d = memDir(name, init);
    const origGetFile = d.getFileHandle.bind(d);
    d.getFileHandle = async (fn, o) => {
      const h = await origGetFile(fn, o);
      const origCreate = h.createWritable.bind(h);
      h.createWritable = async () => {
        if (fn === '_话题.json' || fn.startsWith('_话题.json')) {
          leafWriteCounts.set(name, (leafWriteCounts.get(name) || 0) + 1);
        }
        return origCreate();
      };
      return h;
    };
    return d;
  }

  const grandDir = trackedDir('孙话题', {
    '_话题.json': JSON.stringify({ createdAt: '2025-01-01 00:00:00.000+08:00', silent: true }),
    '_记录-2026-12.md': makeMonthMd('孙话题', '2026-12', [
      ['2026-12-01 10:00:00.000+08:00', '孙消息'],
    ]),
  });
  const childDir = trackedDir('子话题', {
    '_话题.json': JSON.stringify({ createdAt: '2025-01-01 00:00:00.000+08:00' }),
    '_记录-2026-12.md': makeMonthMd('子话题', '2026-12', [
      ['2026-12-01 10:00:00.000+08:00', '子消息'],
    ]),
    '孙话题': grandDir,
  });
  const parentDir = trackedDir('根话题', {
    '_话题.json': JSON.stringify({ createdAt: '2025-01-01 00:00:00.000+08:00' }),
    '_记录-2026-12.md': makeMonthMd('根话题', '2026-12', [
      ['2026-12-01 10:00:00.000+08:00', '根消息'],
    ]),
    '子话题': childDir,
  });

  const parent = await scanDir(parentDir, '根话题', { lazy: true });
  const child = parent.children[0];
  const grand = child.children[0];
  Store.root.children = [parent];
  Store.rebuildIndex();
  Store.fs.ready = true;
  wireTree({ renderAll: () => {}, savePrefs: () => {}, refreshPreview: () => {} });

  /* 加载父/子话题记录以验证静默时会被卸载 */
  await loadLatestMonths(parent);
  await loadLatestMonths(child);
  assert.equal(parent.entries.length, 1);
  assert.equal(child.entries.length, 1);

  /* 菜单结构检查 */
  const parentItems = buildTopicMenuItems(parent);
  const parentSilent = parentItems.find(it => it.split === '含子话题');
  assert.ok(parentSilent, '有子话题的菜单项应包含 split: "含子话题"');
  assert.equal(parentSilent.label, '本话题静默');
  assert.equal(typeof parentSilent.splitFn, 'function');

  const grandItems = buildTopicMenuItems(grand);
  const grandSilent = grandItems.find(it => it.label && it.label.includes('静默'));
  assert.ok(grandSilent);
  assert.equal(grandSilent.label, '取消开屏静默');
  assert.equal(grandSilent.split, undefined, '叶子话题不应显示分割菜单');

  /* 收集子树节点 */
  assert.equal(collectSubtreeNodes(parent).length, 3);

  /* 批量设为静默：孙话题原本就是 silent:true，不应重复写它的 _话题.json */
  leafWriteCounts.clear();
  await toggleSilentSubtree(parent);
  await Store.fs.chain;

  assert.equal(parent.silent, true);
  assert.equal(child.silent, true);
  assert.equal(grand.silent, true);
  assert.equal(parent.entries.length, 0, '静默后内存记录应卸载');
  assert.equal(child.entries.length, 0, '子话题内存记录也应卸载');
  assert.equal(leafWriteCounts.get('孙话题') || 0, 0, '已静默的孙话题不应重复写 _话题.json');
  assert.ok((leafWriteCounts.get('根话题') || 0) >= 1);
  assert.ok((leafWriteCounts.get('子话题') || 0) >= 1);
  assert.equal(JSON.parse(parentDir._files.get('_话题.json').toString('utf8')).silent, true);
  assert.equal(JSON.parse(childDir._files.get('_话题.json').toString('utf8')).silent, true);

  /* 菜单文案切换为「取消静默 | 含子话题」 */
  const parentItems2 = buildTopicMenuItems(parent);
  const parentSilent2 = parentItems2.find(it => it.split === '含子话题');
  assert.equal(parentSilent2.label, '取消静默');

  /* 选中子话题后，对父话题执行「取消静默（含子话题）」→ 全部取消且当前选中的子话题自动懒加载 */
  Store.ui.selectedId = child.id;
  await toggleSilentSubtree(parent);
  await Store.fs.chain;

  assert.equal(parent.silent, false);
  assert.equal(child.silent, false);
  assert.equal(grand.silent, false);
  assert.equal(child._entriesLoaded, true, '当前选中的子话题取消静默后应自动按月加载');
  assert.equal(child.entries.length, 1);
  Store.ui.selectedId = null;
});
