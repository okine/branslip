'use strict';
/* ================= loader.js =================
 * 磁盘扫描：把目录树读成内存里的 node 树。
 *
 *   scanDir(dir, name)      读单个目录 → node
 *   scanChildren(dir)       读所有子目录 → node[]（按 _顺序.json 排）
 *
 * 只依赖 Storage / io / md / utils。不碰 UI。
 */

import { Storage } from './storage.js';
import { PLATFORM } from './platform.js';
import { Store, draftTopicIds } from './store.js';
import { collapseAll, findNode, findByPath, pOf } from './tree-utils.js';
import { rewriteAllOrders } from './io.js';
import { uid }     from './utils.js';
import { MONTH_RE, monthFileName } from './format.js';
import { parseEntries } from './md.js';
import {
  ENTRY_FILE, isReservedDir,
  readOrder, readPins, readFolds,
} from './io.js';
import { recoverTempFiles } from './writeSecurity.js';

const SCAN_CONCURRENCY = (PLATFORM.isAndroid || PLATFORM.isMobileWeb) ? 8 : 12;
const DEFAULT_MEM_BUDGET = (PLATFORM.isAndroid || PLATFORM.isMobileWeb) ? 20000 : 100000;

/* 把月份文件按时间升序排列：旧单文件 _记录.md 置最前，其余按 YYYY-MM 升序 */
export function sortEntryFiles(files) {
  return [...new Set(files || [])].sort((a, b) => {
    if (a === ENTRY_FILE && b !== ENTRY_FILE) return -1;
    if (b === ENTRY_FILE && a !== ENTRY_FILE) return 1;
    return a.localeCompare(b);
  });
}

export function monthKeyFromFile(fn) {
  const m = String(fn || '').match(MONTH_RE);
  return m ? m[1] : null;
}

export function shiftMonthKey(mk, delta) {
  const m = String(mk || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const total = (+m[1]) * 12 + (+m[2] - 1) + delta;
  if (total < 0) return null;
  const y = Math.floor(total / 12);
  const mo = (total % 12) + 1;
  return String(y).padStart(4, '0') + '-' + String(mo).padStart(2, '0');
}

async function mapConcurrent(items, limit, fn) {
  if (!items.length) return [];
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

export async function scanChildren(dir, opts) {
  const items = await Storage.listEntries(dir);
  const subNames = [];
  for (const { name, kind } of items) {
    if (kind === 'directory' && !isReservedDir(name)) subNames.push(name);
  }
  if (!subNames.length) return [];

  const list = await mapConcurrent(subNames, SCAN_CONCURRENCY, async name => {
    const sub = await Storage.getDir(dir, name);
    return scanDir(sub, name, opts);
  });

  const order = await readOrder(dir);
  if (order) {
    const idx = new Map(order.map((n, i) => [n, i]));
    list.sort((a, b) => {
      const ka = idx.has(a._name) ? idx.get(a._name) : Infinity;
      const kb = idx.has(b._name) ? idx.get(b._name) : Infinity;
      return ka !== kb ? ka - kb : a.title.localeCompare(b.title, 'zh');
    });
  } else {
    list.sort((a, b) => a.title.localeCompare(b.title, 'zh'));
  }
  return list;
}

export async function scanDir(dir, name, opts) {
  const lazy = !!(opts && opts.lazy);
  if (!lazy) await recoverTempFiles(dir);

  const node = {
    id: uid(), title: name, _name: name, _dir: dir,
    entries: [], children: [], _hasOldFile: false,
    /* 本次扫描中"读失败 / 解析失败"的月份文件名。写盘侧据此拒绝删除：
       内存里没有该月，不代表盘上没有（见 io.writeMonthFile）。 */
    _loadErrors: new Set(),
    _loadedFiles: new Set(),
    _allLoaded: false,
    _metaLoaded: !lazy,
    _lastAccessAt: 0,
  };

  node.topicId  = null;
  node.source   = null;
  node.sourceId = null;
  node.intro    = '';
  node.owner    = null;
  node.scroll   = null;
  node.silent   = false;
  let metaSilent = false;
  try {
    const raw = await Storage.readText(dir, '_话题.json');
    const meta = JSON.parse(raw) || {};
    node.topicId  = meta.createdAt || null;
    node.source   = meta.source   || null;    // ★
    node.sourceId = meta.sourceId || null;    // ★
    node.intro    = typeof meta.intro === 'string' ? meta.intro : '';
    /* 主视角：选一个发送者当作“我”（社交导入用） */
    node.owner    = typeof meta.owner === 'string' && meta.owner ? meta.owner : null;
    /* 简介的创建时间 / 最后更新时间（都在 _话题.json 里） */
    node.introCreatedAt = typeof meta.introCreatedAt === 'string' ? meta.introCreatedAt : null;
    node.introAt  = typeof meta.introAt === 'string' ? meta.introAt : null;
    metaSilent    = meta.silent === true;
    node.silent   = metaSilent;
    /* 旧版 _话题.json 中的 scroll 仅作只读兜底，后续不再回写 */
    if (meta.scroll && Number.isFinite(meta.scroll.top)) {
      node.scroll = { top: meta.scroll.top };
      if (typeof meta.scroll.id === 'string' && meta.scroll.id) {
        node.scroll.id = meta.scroll.id;
        node.scroll.off = Number.isFinite(meta.scroll.off) ? meta.scroll.off : 0;
      }
      if (typeof meta.scroll.blockId === 'string' && meta.scroll.blockId) {
        node.scroll.blockId = meta.scroll.blockId;
      }
    }
  } catch (e) {}

  const items = await Storage.listEntries(dir);
  const entryFiles = [];
  const subNames = [];
  for (const { name: fn, kind } of items) {
    if (kind === 'directory') {
      if (!isReservedDir(fn)) subNames.push(fn);
      continue;
    }
    if (kind !== 'file') continue;
    if (fn === ENTRY_FILE || MONTH_RE.test(fn)) {
      if (fn === ENTRY_FILE) node._hasOldFile = true;
      entryFiles.push(fn);
    }
  }
  node._entryFiles = sortEntryFiles(entryFiles);

  if (lazy) {
    /* 阶段一零正文启动：不读任何 .md，也把 _置顶/_折叠/recoverTempFiles 推迟到打开话题时。
       没有记录文件的非静默空话题可直接标记已加载完毕。 */
    node.pinned = [];
    node.folds = [];
    node._allLoaded = !metaSilent && node._entryFiles.length === 0;
    node._entriesLoaded = !metaSilent && node._entryFiles.length === 0;
    if (subNames.length) {
      const list = await mapConcurrent(subNames, SCAN_CONCURRENCY, async sn => {
        const sub = await Storage.getDir(dir, sn);
        return scanDir(sub, sn, opts);
      });
      const order = await readOrder(dir);
      if (order) {
        const idx = new Map(order.map((x, i) => [x, i]));
        list.sort((a, b) => {
          const ka = idx.has(a._name) ? idx.get(a._name) : Infinity;
          const kb = idx.has(b._name) ? idx.get(b._name) : Infinity;
          return ka !== kb ? ka - kb : a.title.localeCompare(b.title, 'zh');
        });
      } else {
        list.sort((a, b) => a.title.localeCompare(b.title, 'zh'));
      }
      node.children = list;
    }
    return node;
  }

  node._entriesLoaded = !metaSilent;
  node._allLoaded = !metaSilent;

  const jobs = [];
  if (!metaSilent) {
    for (const fn of node._entryFiles) {
      jobs.push((async () => {
        try {
          const txt = await Storage.readText(dir, fn);
          const parsed = parseEntries(txt);
          /* 有 "## " 条目行却解析出 0 条 = 解析失败（不是空月份）。 */
          if (!parsed.length && /^##\s/m.test(txt)) {
            node._loadErrors.add(fn);
            console.error('[scanDir] 有条目行但解析出 0 条，已标记为不可删除:',
              node.title, fn, txt.slice(0, 200));
          }
          node.entries.push(...parsed);
          node._loadedFiles.add(fn);
        } catch (e) {
          node._loadErrors.add(fn);
          console.error('[scanDir] 读取失败:', node.title, fn, e);
        }
      })());
    }
    await Promise.all(jobs);
    node.entries.sort((a, b) => a.createdAt - b.createdAt);
    dedupeEntries(node);
    node._lastAccessAt = Date.now();
  }

  const [pinned, folds, children] = await Promise.all([
    readPins(node),
    readFolds(node),
    subNames.length ? scanChildren(dir, opts) : Promise.resolve([]),
  ]);
  node.pinned = pinned;
  node.folds = folds;
  node.children = children;
  return node;
}

function dedupeEntries(node) {
  /* 去重：旧单文件合并、追加写入崩溃导致的双重落盘，都靠这里兜底 */
  const seen = new Set();
  node.entries = node.entries.filter(e => {
    const k = e.createdAt + '\u0000' + e.text;
    if (seen.has(k)) return false;
    seen.add(k); return true;
  });
}

function ensureNodeLazyFields(node) {
  if (!node._loadErrors) node._loadErrors = new Set();
  if (!(node._loadedFiles instanceof Set)) node._loadedFiles = new Set();
  if (!Array.isArray(node._entryFiles)) {
    node._entryFiles = node._entryFiles ? sortEntryFiles([...node._entryFiles]) : [];
  }
}

/** 延迟读取单个话题的 _置顶 / _折叠 / 残留 .tmp，只在首次打开或写入前执行一次。 */
export async function ensureTopicMetaLoaded(node) {
  if (!node || !node._dir || node._metaLoaded) return;
  if (node._metaLoadingPromise) return node._metaLoadingPromise;

  node._metaLoadingPromise = (async () => {
    ensureNodeLazyFields(node);
    try { await recoverTempFiles(node._dir); } catch (e) {}
    const [pinned, folds] = await Promise.all([
      readPins(node),
      readFolds(node),
    ]);
    node.pinned = pinned;
    node.folds = folds;
    node._metaLoaded = true;
  })();

  try {
    await node._metaLoadingPromise;
  } finally {
    delete node._metaLoadingPromise;
  }
}

async function refreshEntryFiles(node) {
  ensureNodeLazyFields(node);
  if (!node._dir) return node._entryFiles;
  try {
    const items = await Storage.listEntries(node._dir);
    const fresh = [];
    node._hasOldFile = false;
    for (const { name: fn, kind } of items) {
      if (kind !== 'file') continue;
      if (fn === ENTRY_FILE || MONTH_RE.test(fn)) {
        if (fn === ENTRY_FILE) node._hasOldFile = true;
        fresh.push(fn);
      }
    }
    node._entryFiles = sortEntryFiles(fresh);
  } catch (e) {
    console.warn('[loader] 刷新月份文件清单失败，沿用缓存:', node.title, e);
  }
  return node._entryFiles;
}

function mergeParsedIntoNode(node, parsed, fn) {
  ensureNodeLazyFields(node);
  const existingKeys = new Set(node.entries.map(e => e.createdAt + '\u0000' + e.text));
  const addedList = [];
  for (const e of parsed) {
    const k = e.createdAt + '\u0000' + e.text;
    if (existingKeys.has(k)) continue;
    existingKeys.add(k);
    addedList.push(e);
  }

  let insertedBefore = 0;
  const viewingThis = Store.ui.selectedId === node.id && !Store.ui.merged;
  const prevFirstMs = (viewingThis && node.entries.length && Store.ui.loadedStart < node.entries.length)
    ? node.entries[Store.ui.loadedStart]?.createdAt
    : null;

  if (addedList.length) {
    if (prevFirstMs != null) {
      for (const e of addedList) {
        if (e.createdAt < prevFirstMs) insertedBefore++;
      }
    }
    node.entries.push(...addedList);
    node.entries.sort((a, b) => a.createdAt - b.createdAt);
    Store.indexEntries(node, addedList);
    if (viewingThis && insertedBefore > 0) {
      Store.ui.loadedStart += insertedBefore;
      Store.ui.loadedEnd += insertedBefore;
    }
  }

  if (fn) node._loadedFiles.add(fn);
  node._allLoaded = node._entryFiles.every(f => node._loadedFiles.has(f));
  node._entriesLoaded = true;
  node._lastAccessAt = Date.now();
  node._idxOf = null;
  node._foldMsIdx = null;
  try { PORTS.onEntriesChanged?.(); } catch (e) {}
  return { added: addedList.length, insertedBefore };
}

async function loadFileIntoNode(node, fn) {
  ensureNodeLazyFields(node);
  if (!node._dir || !fn) return { added: 0, insertedBefore: 0 };
  if (node._loadedFiles.has(fn)) return { added: 0, insertedBefore: 0 };
  try {
    const txt = await Storage.readText(node._dir, fn);
    const parsed = parseEntries(txt);
    if (!parsed.length && /^##\s/m.test(txt)) {
      node._loadErrors.add(fn);
      console.error('[loader] 有条目行但解析出 0 条:', node.title, fn);
    }
    return mergeParsedIntoNode(node, parsed, fn);
  } catch (e) {
    node._loadErrors.add(fn);
    console.error('[loader] 读取月份文件失败:', node.title, fn, e);
    return { added: 0, insertedBefore: 0 };
  }
}

export function hasOlderMonths(node) {
  if (!node || node._allLoaded) return false;
  if (!Array.isArray(node._entryFiles) || !node._entryFiles.length) return false;
  const loaded = node._loadedFiles instanceof Set ? node._loadedFiles : null;
  if (!loaded || !loaded.size) return true;
  let minIdx = node._entryFiles.length;
  for (let i = 0; i < node._entryFiles.length; i++) {
    if (loaded.has(node._entryFiles[i])) { minIdx = i; break; }
  }
  return minIdx > 0;
}

export function hasNewerMonths(node) {
  if (!node || node._allLoaded) return false;
  if (!Array.isArray(node._entryFiles) || !node._entryFiles.length) return false;
  const loaded = node._loadedFiles instanceof Set ? node._loadedFiles : null;
  if (!loaded || !loaded.size) return false;
  let maxIdx = -1;
  for (let i = node._entryFiles.length - 1; i >= 0; i--) {
    if (loaded.has(node._entryFiles[i])) { maxIdx = i; break; }
  }
  return maxIdx >= 0 && maxIdx < node._entryFiles.length - 1;
}

/**
 * 按月懒加载：从最新月份往前读，凑够一屏（默认 >=80 条，最多先读 6 个月）即停止。
 * 无论是普通话题点开，还是静默话题点「加载记录」，都走这个入口。
 */
export async function loadLatestMonths(node, opts) {
  if (!node) return { added: 0, filesLoaded: 0 };
  opts = opts || {};
  const minEntries = opts.minEntries != null ? opts.minEntries : 80;
  const maxMonths = opts.maxMonths != null ? opts.maxMonths : 6;

  if (node._loadingPromise) return node._loadingPromise;

  node._loadingPromise = (async () => {
    await ensureTopicMetaLoaded(node);
    if (opts.refresh || !Array.isArray(node._entryFiles)) {
      await refreshEntryFiles(node);
    }
    ensureNodeLazyFields(node);

    if (!node._entryFiles.length) {
      node._allLoaded = true;
      node._entriesLoaded = true;
      node._lastAccessAt = Date.now();
      return { added: 0, filesLoaded: 0 };
    }

    let totalAdded = 0;
    let filesLoaded = 0;
    for (let i = node._entryFiles.length - 1; i >= 0; i--) {
      const fn = node._entryFiles[i];
      if (node._loadedFiles.has(fn)) continue;
      const r = await loadFileIntoNode(node, fn);
      totalAdded += r.added;
      filesLoaded++;
      if (node.entries.length >= minEntries || filesLoaded >= maxMonths) break;
    }

    node._allLoaded = node._entryFiles.every(f => node._loadedFiles.has(f));
    node._entriesLoaded = true;
    node._lastAccessAt = Date.now();
    if (!opts.skipEvict) evictOldTopics(node.id);
    return { added: totalAdded, filesLoaded };
  })();

  try {
    return await node._loadingPromise;
  } finally {
    delete node._loadingPromise;
  }
}

/** 向上翻页触发：再加载紧邻更早的 1 个月份文件。 */
export async function loadOlderMonth(node) {
  if (!node || !node._dir || node._allLoaded) return { added: 0, file: null };
  if (node._olderLoadingPromise) return node._olderLoadingPromise;

  node._olderLoadingPromise = (async () => {
    ensureNodeLazyFields(node);
    let minIdx = node._entryFiles.length;
    for (let i = 0; i < node._entryFiles.length; i++) {
      if (node._loadedFiles.has(node._entryFiles[i])) { minIdx = i; break; }
    }
    let target = null;
    for (let i = minIdx - 1; i >= 0; i--) {
      if (!node._loadedFiles.has(node._entryFiles[i])) {
        target = node._entryFiles[i];
        break;
      }
    }
    if (!target) {
      node._allLoaded = node._entryFiles.every(f => node._loadedFiles.has(f));
      return { added: 0, file: null };
    }
    const r = await loadFileIntoNode(node, target);
    evictOldTopics(node.id);
    return { added: r.added, insertedBefore: r.insertedBefore, file: target };
  })();

  try {
    return await node._olderLoadingPromise;
  } finally {
    delete node._olderLoadingPromise;
  }
}

/** 跳读历史月份后向下翻页触发：再加载紧邻更新的 1 个月份文件。 */
export async function loadNewerMonth(node) {
  if (!node || !node._dir || node._allLoaded) return { added: 0, file: null };
  if (node._newerLoadingPromise) return node._newerLoadingPromise;

  node._newerLoadingPromise = (async () => {
    ensureNodeLazyFields(node);
    let maxIdx = -1;
    for (let i = node._entryFiles.length - 1; i >= 0; i--) {
      if (node._loadedFiles.has(node._entryFiles[i])) { maxIdx = i; break; }
    }
    let target = null;
    for (let i = maxIdx + 1; i < node._entryFiles.length; i++) {
      if (!node._loadedFiles.has(node._entryFiles[i])) {
        target = node._entryFiles[i];
        break;
      }
    }
    if (!target) {
      node._allLoaded = node._entryFiles.every(f => node._loadedFiles.has(f));
      return { added: 0, file: null };
    }
    const r = await loadFileIntoNode(node, target);
    evictOldTopics(node.id);
    return { added: r.added, insertedBefore: r.insertedBefore, file: target };
  })();

  try {
    return await node._newerLoadingPromise;
  } finally {
    delete node._newerLoadingPromise;
  }
}

/** 按需加载指定月份（YYYY-MM），可选顺带加载前后相邻各 1 月兜底跨时区边界。 */
export async function loadSpecificMonth(node, mk, withNeighbors = false) {
  if (!node || !node._dir || !mk) return { added: 0, filesLoaded: 0 };
  await ensureTopicMetaLoaded(node);
  ensureNodeLazyFields(node);

  const candidates = [monthFileName(mk)];
  if (withNeighbors) {
    const prev = shiftMonthKey(mk, -1);
    const next = shiftMonthKey(mk, 1);
    if (prev) candidates.push(monthFileName(prev));
    if (next) candidates.push(monthFileName(next));
  }
  if (node._hasOldFile) candidates.push(ENTRY_FILE);

  const available = new Set(node._entryFiles);
  let totalAdded = 0;
  let filesLoaded = 0;
  for (const fn of candidates) {
    if (!available.has(fn) || node._loadedFiles.has(fn)) continue;
    const r = await loadFileIntoNode(node, fn);
    totalAdded += r.added;
    filesLoaded++;
  }
  if (filesLoaded > 0) evictOldTopics(node.id);
  return { added: totalAdded, filesLoaded };
}

/** 全量加载某话题所有剩余月份（仅在确实需要完整内容时调用）。 */
export async function loadAllMonths(node) {
  if (!node || !node._dir) return 0;
  await ensureTopicMetaLoaded(node);
  await refreshEntryFiles(node);
  let added = 0;
  for (const fn of node._entryFiles) {
    if (node._loadedFiles.has(fn)) continue;
    const r = await loadFileIntoNode(node, fn);
    added += r.added;
  }
  node._allLoaded = true;
  node._entriesLoaded = true;
  node._lastAccessAt = Date.now();
  return added;
}

/** 只读一个话题的单个月份文件，不挂到 Store；拾之随机抽样 / 话题内流式搜索用。 */
export async function readSilentTopicFile(node, fileName) {
  if (!node || !node._dir || !fileName) return [];
  const txt = await Storage.readText(node._dir, fileName);
  return parseEntries(txt);
}

/** 卸载单个话题的内存条目并增量摘除索引（供 LRU 回收与静默取消加载共用）。 */
export function unloadTopicEntries(node) {
  if (!node || !Array.isArray(node.entries)) return 0;
  const count = node.entries.length;
  if (count > 0) Store.unindexNodeEntries(node);
  node.entries = [];
  if (node._loadedFiles instanceof Set) node._loadedFiles.clear();
  else node._loadedFiles = new Set();
  node._allLoaded = false;
  node._entriesLoaded = false;
  node._idxOf = null;
  node._foldMsIdx = null;
  try { PORTS.onEvictTopic?.(node); } catch (e) {}
  try { PORTS.onEntriesChanged?.(); } catch (e) {}
  return count;
}

/** 静默话题临时加载后，可再次卸载记录，只保留元数据。 */
export function unloadSilentTopic(node) {
  if (!node || !node.silent || !node._entriesLoaded) return 0;
  return unloadTopicEntries(node);
}

/** 静默话题：用户明确点「加载记录」后按月懒加载（小话题直接全量，大群秒出首屏不爆内存）。 */
export async function loadSilentTopic(node) {
  if (!node || node._entriesLoaded) return 0;
  const r = await loadLatestMonths(node, { refresh: true });
  return r.added;
}

/**
 * LRU 内存回收：当所有驻留话题的条目总数超出平台预算时，
 * 按 _lastAccessAt 从最久未访问的非当前话题开始卸载。
 */
export function evictOldTopics(keepNodeId, budgetOverride) {
  const budget = Number.isFinite(budgetOverride) ? budgetOverride : DEFAULT_MEM_BUDGET;
  const loaded = [];
  let total = 0;
  for (const n of Store.nodes()) {
    if (!n || n.id === '__root__' || !Array.isArray(n.entries) || !n.entries.length) continue;
    loaded.push(n);
    total += n.entries.length;
  }
  if (total <= budget) return 0;

  const editingHit = Store.ui.editingEntry ? Store.entry(Store.ui.editingEntry) : null;
  const editingNodeId = editingHit && editingHit.node ? editingHit.node.id : null;

  loaded.sort((a, b) => (a._lastAccessAt || 0) - (b._lastAccessAt || 0));
  let evictedTotal = 0;
  for (const victim of loaded) {
    if (total <= budget) break;
    if (victim.id === keepNodeId) continue;
    if (victim.id === Store.ui.selectedId) continue;
    if (victim.id === editingNodeId) continue;
    if (Store.ui.drafts.has(victim.id)) continue;
    const removed = unloadTopicEntries(victim);
    total -= removed;
    evictedTotal += removed;
  }
  return evictedTotal;
}

/* ---------- 重扫（app.js 只负责注入渲染能力） ---------- */
let PORTS = {};
export function wireLoader(p) { Object.assign(PORTS, p || {}); }

/* 这些能力由 app.js 注入，loader 本身不碰 UI / 缓存模块 */
const say = m => { try { PORTS.toast?.(m); } catch (e) {} };
const ask = (t, m, o) => (PORTS.confirmDialog ? PORTS.confirmDialog(t, m, o) : Promise.resolve(true));

export async function rescanFromDisk() {
  if (!Store.fs.ready) { say('尚未连接文件夹'); return; }

  if (Store.fs.pending > 0) {
    const wait = await ask(
      '还有写入未完成',
      '有 ' + Store.fs.pending + ' 个磁盘写入任务正在排队。\n' +
      '重新读取磁盘前建议先等它们完成，否则可能读到旧内容。',
      { okText: '等待完成', cancelText: '直接重扫' }
    );
    if (wait) {
      say('等待写入完成…');
      await PORTS.waitForIdle?.();
    }
  }

  const taBefore = (typeof document !== 'undefined') ? document.querySelector('#inputArea') : null;
  const draft = (taBefore && taBefore.value.trim()) ? taBefore.value : null;
  const editing = Store.ui.editingEntry || Store.ui.renaming || Store.ui.creatingParent;

  const drafts = draftTopicIds();
  if (drafts.length) {
    const first = findNode(drafts[0]);
    const name = first ? first.title : '（已删除的话题）';
    const more = drafts.length > 1 ? '（另有 ' + (drafts.length - 1) + ' 个）' : '';
    const go = await ask(
      '有未发送的草稿',
      '有 ' + drafts.length + ' 个话题里存在未发送的草稿，最早的一个是「' + name + '」' + more + '。\n' +
      '是否先跳过去看一眼？',
      { okText: '去看看', cancelText: '继续重扫' }
    );
    if (go) { PORTS.select?.(drafts[0]); return; }
  }

  if (draft || editing) {
    const ok = await ask(
      '重新读取磁盘',
      '当前有未保存的输入框草稿或正在编辑的记录，重新读取会丢弃编辑。要继续吗？',
      { danger: true, okText: '继续' }
    );
    if (!ok) return;
  }

  const selNode = Store.ui.selectedId ? findNode(Store.ui.selectedId) : null;
  const selPath = selNode ? pOf(selNode) : null;
  const draftPath = (draft && selNode) ? pOf(selNode) : null;

  PORTS.enqueue?.(async () => {
    Store.root.children = await scanChildren(Store.dir, { lazy: true });
    Store.rebuildIndex();
    PORTS.clearCaches?.();
    PORTS.resetMeta?.();
    try {
      const cnt = await rewriteAllOrders(Store.root);
      console.log('[rescan] 已重写 ' + cnt + ' 个顺序文件');
    } catch (e) {
      console.warn('[rescan] 重写顺序失败', e);
    }

    Store.resetViewState();
    history.replaceState({ root: true }, '');

    Store.collapsed.clear();
    collapseAll();

    PORTS.renderAll?.();
    const t = selPath ? findByPath(selPath) : null;
    if (t) PORTS.select?.(t.id);
    else if (Store.root.children[0]) PORTS.select?.(Store.root.children[0].id);

    if (draft && draftPath) {
      const restored = findByPath(draftPath);
      if (restored && restored.id === Store.ui.selectedId) {
        const ta2 = (typeof document !== 'undefined') ? document.querySelector('#inputArea') : null;
        if (ta2 && !ta2.value) {
          ta2.value = draft;
          ta2.dispatchEvent(new Event('input'));
        }
      }
    }

    say('已从磁盘重新读取');
  });
}
