'use strict';
/* ================= search.js =================
 * 全局搜索：点击放大镜 / Enter 才执行，不在输入时反复扫描。
 *
 * 查询语法：
 *   "完整短语"       精确短语
 *   -词              排除
 *   #标签            标签
 *   is:pinned        只看置顶
 *   is:system        只看系统/服务消息（:::system / :::pin）
 *   has:image        只看含图片的记录
 *   topic:工作       话题标题过滤
 *   after:2026-01-01
 *   before:2026-12-31
 *
 * 对外：
 *   initSearch({ input, button, panel, tree, onOpenTopic, onOpenEntry })
 *   runSearch()
 *   clearSearch()
 *   setQuery(text)
 *   focusSearch()
 *   parseQuery(text)      纯函数，供测试
 *   highlightText(text,q) 纯函数，供测试
 *   describeTopicScope(n) 纯函数，供测试
 */

import { esc, badgeHTML } from './utils.js';
import { I } from './icons.js';
import { Store } from './store.js';
import { Mutate } from './mutate.js';
import { pathTitles, walk } from './tree-utils.js';
import { fmtDay, MONTH_RE } from './format.js';
import { hasImage } from './md.js';
import { readSilentTopicFile, ensureTopicMetaLoaded } from './loader.js';

const TAG_RE = /(^|[\s(（])#([^\s#，。；;,.!?！？、）)]+)/g;

const state = {
  query: '',
  parsed: null,
  docs: null,
  docsRev: -1,
  topics: [],
  entries: [],
  flat: [],
  shownTopics: 50,
  shownEntries: 100,
  selected: -1,
  generation: 0,
  panelOpen: false,
  scope: 'all',   /* 'all' | 'topic' */
  scopeInfo: null,
  scanning: false,
  scanDone: 0,
  scanTotal: 0,
  scanCapped: false,
};

const DISK_SCAN_MAX_HITS = 2000;

let els = null;
let callbacks = null;
let searchIndex = null;

/* ---------- 查询解析 ---------- */

function unquote(s) {
  const t = String(s).trim();
  if (t.length >= 2 && t[0] === '"' && t[t.length - 1] === '"') {
    return t.slice(1, -1);
  }
  return t;
}

function parseDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return Number.isFinite(d.getTime()) ? d.getTime() : null;
}

export function parseQuery(text) {
  const q = {
    terms: [], phrases: [], tags: [], exclude: [],
    topic: '', pinned: false, system: false, hasImage: false,
    after: null, before: null,
  };

  const src = String(text || '');
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(src))) {
    let raw = m[1] != null ? m[1] : m[2];
    let quoted = m[1] != null;
    if (raw == null) continue;

    let neg = false;
    if (!quoted && raw.startsWith('-') && raw.length > 1) {
      neg = true;
      raw = raw.slice(1);
      if (raw.startsWith('"') && raw.endsWith('"')) {
        raw = raw.slice(1, -1);
        quoted = true;
      }
    }
    raw = raw.trim();
    if (!raw) continue;

    const low = raw.toLowerCase();
    if (quoted) {
      if (neg) q.exclude.push(low);
      else q.phrases.push(low);
      continue;
    }
    if (raw.startsWith('#')) {
      const tag = low.slice(1);
      if (tag) q.tags.push(tag);
      continue;
    }
    if (low === 'is:pinned') { q.pinned = true; continue; }
    if (low === 'is:system' || low === 'is:service') { q.system = true; continue; }
    if (low === 'has:image') { q.hasImage = true; continue; }
    if (low.startsWith('topic:')) { q.topic = unquote(raw.slice(6)).toLowerCase(); continue; }
    if (low.startsWith('after:')) {
      const t = parseDate(unquote(raw.slice(6)));
      if (t != null) q.after = t;
      continue;
    }
    if (low.startsWith('before:')) {
      const t = parseDate(unquote(raw.slice(7)));
      if (t != null) q.before = t + 864e5 - 1;
      continue;
    }
    if (neg) q.exclude.push(low);
    else q.terms.push(low);
  }

  q.terms = [...new Set(q.terms)];
  q.phrases = [...new Set(q.phrases)];
  q.tags = [...new Set(q.tags)];
  q.exclude = [...new Set(q.exclude)];
  return q;
}

function hasQuery(q) {
  return !!(q.terms.length || q.phrases.length || q.tags.length ||
    q.pinned || q.system || q.hasImage || q.topic || q.after != null || q.before != null);
}

function hasTextQuery(q) {
  return !!(q.terms.length || q.phrases.length || q.topic);
}

/* ---------- 文档缓存 ---------- */

function tagsOf(text) {
  const out = [];
  TAG_RE.lastIndex = 0;
  let m;
  while ((m = TAG_RE.exec(text))) out.push(m[2].toLowerCase());
  return out;
}

/* 没有标签过滤时共享同一个空数组，避免每条结果都分配 */
const EMPTY_TAGS = [];

/* 搜索结果只显示"这条记录所在的话题"（也就是路径里离记录最近的那段）；
   完整路径放进 title 提示，悬停可见。 */
function parentPath(doc) {
  const n = doc && doc.node;
  return n ? (n.title || '') : '';
}

function buildDocs() {
  const nodes = [];

  (function rec(parent) {
    for (const n of parent.children) {
      const path = pathTitles(n);
      /* 静默话题在真正打开前不参与全局搜索（也不触发加载） */
      if (!(n.silent && !n._entriesLoaded)) {
        nodes.push({
          node: n,
          title: n.title,
          titleLower: n.title.toLowerCase(),
          path,
        });
      }
      rec(n);
    }
  })(Store.root);

  /* 不再为每一条记录建 doc 对象（100 万条 ≈ 1 GB）。
     查询时直接遍历 node.entries，只为命中的记录建结果对象。 */
  return { nodes, rev: Store.dataRevision };
}

function getDocs() {
  if (state.docs && state.docsRev === Store.dataRevision) return state.docs;
  state.docs = buildDocs();
  state.docsRev = state.docs.rev;
  lowerCache.clear();
  searchIndex = null;   // 数据变了，旧倒排立即释放
  return state.docs;
}

/* 小写文本按 entry.id 缓存：跨查询复用；最多 5000 条，避免 1M 记录常驻小写副本。 */
const LOWER_CACHE_MAX = 5000;
const lowerCache = new Map();
function lowerOfEntry(e) {
  const id = e && e.id;
  if (!id) return String((e && e.text) || '').toLowerCase();
  let s = lowerCache.get(id);
  if (s != null) {
    lowerCache.delete(id); lowerCache.set(id, s);
    return s;
  }
  s = String(e.text || '').toLowerCase();
  if (lowerCache.size >= LOWER_CACHE_MAX) {
    lowerCache.delete(lowerCache.keys().next().value);
  }
  lowerCache.set(id, s);
  return s;
}


export function clearSearchCaches() {
  state.docs = null;
  state.docsRev = -1;
  state.topics = [];
  state.entries = [];
  state.flat = [];
  lowerCache.clear();
  searchIndex = null;
}

/* ---------- 倒排索引（有界 + 主线程时长预算，超出后回退全扫） ----------
   2-gram 索引：中文两字词、英文子串都能命中。
   索引只用于验证候选，最终仍走 matchEntry，语义与全扫一致。 */
const SEARCH_INDEX_MAX_ENTRIES = 160000;
const SEARCH_INDEX_MAX_POSTINGS = 4000000;
const SEARCH_INDEX_BUDGET_MS = 120;

function buildSearchIndex(docs) {
  let total = 0;
  for (const n of docs.nodes) total += n.node.entries.length;
  if (total > SEARCH_INDEX_MAX_ENTRIES) {
    return { rev: docs.rev, usable: false };
  }

  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const t0 = nowMs();
  const records = [];
  const grams = new Map();
  let postings = 0;

  for (const n of docs.nodes) {
    for (const e of n.node.entries) {
      const recIdx = records.length;
      if ((recIdx & 255) === 0 && (nowMs() - t0) > SEARCH_INDEX_BUDGET_MS) {
        return { rev: docs.rev, usable: false };
      }
      records.push({ n, e });
      /* 直接转小写，避免建索引时把 5000 条 lowerCache 全部冲刷失效 */
      const low = String((e && e.text) || '').toLowerCase();
      const seen = new Set();
      for (let i = 0; i + 1 < low.length; i++) {
        const g = low.slice(i, i + 2);
        if (seen.has(g)) continue;
        seen.add(g);
        let arr = grams.get(g);
        if (!arr) { arr = []; grams.set(g, arr); }
        arr.push(recIdx);
        postings++;
        if (postings > SEARCH_INDEX_MAX_POSTINGS) {
          return { rev: docs.rev, usable: false };
        }
      }
    }
  }
  return { rev: docs.rev, usable: true, records, grams };
}

function getSearchIndex(docs) {
  if (searchIndex && searchIndex.rev === docs.rev) return searchIndex;
  searchIndex = buildSearchIndex(docs);
  return searchIndex;
}

/* 取所有正向词/短语里最短的一条 gram posting 作为候选。 */
function indexCandidates(index, q) {
  const terms = [...q.phrases, ...q.terms];
  if (!terms.length) return null;
  let best = null;
  for (const term of terms) {
    if (term.length < 2) return null;
    for (let i = 0; i + 1 < term.length; i++) {
      const arr = index.grams.get(term.slice(i, i + 2));
      if (!arr || !arr.length) return [];
      if (!best || arr.length < best.length) best = arr;
    }
  }
  return best;
}

/* ---------- 匹配与排序 ---------- */

function textMatches(text, q) {
  for (const p of q.phrases) if (!text.includes(p)) return false;
  for (const t of q.terms) if (!text.includes(t)) return false;
  for (const x of q.exclude) if (text.includes(x)) return false;
  return true;
}

function scoreTopic(titleLower, q) {
  let score = 0;
  if (q.phrases.length) {
    for (const p of q.phrases) {
      if (titleLower === p) score += 500;
      else if (titleLower.startsWith(p)) score += 350;
      else if (titleLower.includes(p)) score += 250;
    }
  }
  for (const t of q.terms) {
    if (titleLower === t) score += 400;
    else if (titleLower.startsWith(t)) score += 260;
    else if (titleLower.includes(t)) score += 180;
  }
  return score;
}

function countOccurrences(hay, needle) {
  if (!needle) return 0;
  let n = 0, i = 0;
  while ((i = hay.indexOf(needle, i)) >= 0) { n++; i += needle.length; }
  return n;
}

function scoreEntry(d, q) {
  let score = 0;
  const low = lowerOfEntry(d.e);
  for (const p of q.phrases) if (low.includes(p)) score += 220;
  for (const t of q.terms) {
    score += Math.min(120, countOccurrences(low, t) * 18);
  }
  for (const tag of q.tags) if (d.tags.includes(tag)) score += 80;
  score += Math.min(30, ((d.e && d.e.text) || '').length / 120);
  return score;
}

function isSystemText(text) {
  return /^:::(?:system|pin)\b/.test(String(text || ''));
}

/* ---------- 话题子树范围统计 ---------- */

function hasUnloadedFiles(node) {
  if (!node || !Array.isArray(node._entryFiles) || !node._entryFiles.length) return false;
  if (node._allLoaded) return false;
  const loaded = node._loadedFiles instanceof Set ? node._loadedFiles : null;
  if (!loaded || !loaded.size) return true;
  return node._entryFiles.some(f => !loaded.has(f));
}

function unloadedFilesOf(node) {
  if (!hasUnloadedFiles(node)) return [];
  const loaded = node._loadedFiles instanceof Set ? node._loadedFiles : null;
  return loaded && loaded.size
    ? node._entryFiles.filter(f => !loaded.has(f))
    : node._entryFiles.slice();
}

/** 统计当前话题及其所有子话题的范围信息（含未加载与显式静默统计）。 */
export function describeTopicScope(scopeNode) {
  if (!scopeNode) {
    return {
      scopeNode: null,
      nodes: [],
      scopeIds: new Set(),
      subCount: 0,
      unloadedSelf: false,
      unloadedSubCount: 0,
      unloadedCount: 0,
      unloadedFileCount: 0,
      silentUnloadedSelf: false,
      silentUnloadedSubCount: 0,
      silentUnloadedCount: 0,
    };
  }
  const nodes = [scopeNode];
  walk(scopeNode, c => nodes.push(c));
  const scopeIds = new Set(nodes.map(n => n.id));
  let unloadedSelf = false;
  let unloadedSubCount = 0;
  let unloadedFileCount = 0;
  let silentUnloadedSelf = false;
  let silentUnloadedSubCount = 0;

  for (const n of nodes) {
    const isSelf = n === scopeNode;
    if (n.silent && !n._entriesLoaded) {
      if (isSelf) silentUnloadedSelf = true;
      else silentUnloadedSubCount++;
      continue;
    }
    if (!n.silent && hasUnloadedFiles(n)) {
      unloadedFileCount += unloadedFilesOf(n).length;
      if (isSelf) unloadedSelf = true;
      else unloadedSubCount++;
    }
  }

  return {
    scopeNode,
    nodes,
    scopeIds,
    subCount: nodes.length - 1,
    unloadedSelf,
    unloadedSubCount,
    unloadedCount: (unloadedSelf ? 1 : 0) + unloadedSubCount,
    unloadedFileCount,
    silentUnloadedSelf,
    silentUnloadedSubCount,
    silentUnloadedCount: (silentUnloadedSelf ? 1 : 0) + silentUnloadedSubCount,
  };
}

function monthFileOutOfRange(fileName, q) {
  if (q.after == null && q.before == null) return false;
  const m = MONTH_RE.exec(String(fileName || ''));
  if (!m) return false;
  const [year, month] = m[1].split('-').map(Number);
  const start = new Date(year, month - 1, 1).getTime();
  const end = new Date(year, month, 1).getTime() - 1;
  /* 留 1 天缓冲兜底跨时区边界 */
  if (q.after != null && end + 864e5 < q.after) return true;
  if (q.before != null && start - 864e5 > q.before) return true;
  return false;
}

function sortEntryHits(entries) {
  /* 记录结果按时间倒序（最新在前），不再按相关度打乱时间感。 */
  entries.sort((a, b) => {
    const d = b.doc.e.createdAt - a.doc.e.createdAt;
    return d || String(b.doc.e.id).localeCompare(String(a.doc.e.id));
  });
}

function matchEntry(n, e, q, ephemeral = false) {
  /* 先用便宜的过滤把大部分记录排除，最后才建结果对象 */
  if (q.topic && !n.titleLower.includes(q.topic)) return null;
  if (q.after != null && e.createdAt < q.after) return null;
  if (q.before != null && e.createdAt > q.before) return null;
  if (q.pinned && !Mutate.isPinned(n.node, e)) return null;
  if (q.system && !isSystemText(e.text || '')) return null;
  if (q.hasImage && !hasImage(e.text || '')) return null;

  let tags = EMPTY_TAGS;
  if (q.tags.length) {
    tags = tagsOf(e.text || '');
    for (const tag of q.tags) if (!tags.includes(tag)) return null;
  }

  const needText = q.terms.length > 0 || q.phrases.length > 0 || q.exclude.length > 0;
  if (needText) {
    const low = ephemeral ? String((e && e.text) || '').toLowerCase() : lowerOfEntry(e);
    if (!textMatches(low, q)) return null;
    for (const x of q.exclude) if (n.titleLower.includes(x)) return null;
  }

  return {
    e, node: n.node, doc: n, path: n.path,
    tags,
    hasImage: q.hasImage,
  };
}

function entryDedupeKey(nodeId, e) {
  return nodeId + '\u0000' + e.createdAt + '\u0000' + (e.text || '');
}

function runQuery(scopeInfo) {
  const q = state.parsed;
  const docs = getDocs();
  const topics = [];
  const entries = [];
  const scopeNode = scopeInfo ? scopeInfo.scopeNode : null;
  const scopeIds = scopeInfo ? scopeInfo.scopeIds : null;

  if (hasTextQuery(q) && !q.pinned && !q.system && !q.hasImage && !q.tags.length && !q.after && !q.before) {
    for (const n of docs.nodes) {
      if (scopeIds && !scopeIds.has(n.node.id)) continue;
      if (!textMatches(n.titleLower, q)) continue;
      if (q.topic && !n.titleLower.includes(q.topic)) continue;
      const score = scoreTopic(n.titleLower, q);
      if (score > 0) topics.push({ doc: n, score });
    }
  }

  const positive = [...q.phrases, ...q.terms];
  /* 限定话题子树搜索时不建全库倒排，直接扫该子树即可 */
  const canIndex = !scopeNode && positive.length > 0 && positive.every(t => t.length >= 2);
  const index = canIndex ? getSearchIndex(docs) : null;
  const candidateIdx = index && index.usable ? indexCandidates(index, q) : null;

  if (candidateIdx) {
    for (const ri of candidateIdx) {
      const rec = index.records[ri];
      if (!rec) continue;
      const n = rec.n;
      const d = matchEntry(n, rec.e, q);
      if (d) entries.push({ doc: d });
    }
  } else {
    for (const n of docs.nodes) {
      if (scopeIds && !scopeIds.has(n.node.id)) continue;
      if (q.topic && !n.titleLower.includes(q.topic)) continue;
      for (const e of n.node.entries) {
        const d = matchEntry(n, e, q);
        if (d) entries.push({ doc: d });
      }
    }
  }

  topics.sort((a, b) => b.score - a.score);
  sortEntryHits(entries);

  state.topics = topics;
  state.entries = entries;
  state.shownTopics = 50;
  state.shownEntries = 100;
  state.selected = -1;
  return docs;
}

/**
 * 流式扫描当前话题子树中「非显式静默且尚未加载到内存」的月份文件。
 * 读完单文件即释放临时条目，不驻留 Store 内存，并支持新查询随时打断。
 */
export async function scanUnloadedSubtree(scopeNode, q, opts) {
  opts = opts || {};
  const scopeInfo = opts.scopeInfo || describeTopicScope(scopeNode);
  if (!scopeInfo.scopeNode || !scopeInfo.unloadedCount) return [];

  const docById = opts.docById || null;
  const seenKeys = opts.seenKeys || new Set();
  const isStale = opts.isStale || (() => false);
  const onBatch = opts.onBatch || null;
  const maxHits = Number.isFinite(opts.maxHits) && opts.maxHits > 0
    ? Math.floor(opts.maxHits)
    : DISK_SCAN_MAX_HITS;

  const needText = q.terms.length > 0 || q.phrases.length > 0 || q.exclude.length > 0;
  const jobs = [];
  for (const node of scopeInfo.nodes) {
    if (node.silent || !node._dir || !hasUnloadedFiles(node)) continue;
    const doc = (docById && docById.get(node.id)) || {
      node,
      title: node.title,
      titleLower: String(node.title || '').toLowerCase(),
      path: pathTitles(node),
    };
    if (q.topic && !doc.titleLower.includes(q.topic)) continue;
    if (needText && q.exclude.some(x => doc.titleLower.includes(x))) continue;

    const files = unloadedFilesOf(node).filter(fn => !monthFileOutOfRange(fn, q));
    if (!files.length) continue;
    jobs.push({ node, doc, files });
  }

  const totalFiles = jobs.reduce((acc, j) => acc + j.files.length, 0);
  if (!totalFiles) return [];

  const collected = [];
  let doneFiles = 0;
  let dirty = false;
  let capped = false;
  let lastPaint = Date.now();

  if (onBatch) onBatch({ done: 0, total: totalFiles, added: [], finished: false, capped: false });

  outer: for (const job of jobs) {
    if (isStale()) return collected;
    if (q.pinned) {
      try { await ensureTopicMetaLoaded(job.node); } catch (e) {}
      if (isStale()) return collected;
      if (!job.node.pinned || !job.node.pinned.length) {
        doneFiles += job.files.length;
        if (onBatch) onBatch({ done: doneFiles, total: totalFiles, added: [], finished: false, capped: false });
        continue;
      }
    }

    /* 从新月份往旧月份扫，最新命中更早浮出 */
    for (let i = job.files.length - 1; i >= 0; i--) {
      if (isStale()) return collected;
      const fn = job.files[i];
      let parsed = [];
      try {
        parsed = await readSilentTopicFile(job.node, fn);
      } catch (e) {
        console.warn('[search] 扫描未加载月份失败:', job.node.title, fn, e);
      }
      if (isStale()) return collected;

      const batchHits = [];
      for (const e of parsed) {
        const d = matchEntry(job.doc, e, q, true);
        if (!d) continue;
        const k = entryDedupeKey(job.node.id, e);
        if (seenKeys.has(k)) continue;
        seenKeys.add(k);
        d.fromDisk = true;
        d.fileName = fn;
        const hit = { doc: d };
        collected.push(hit);
        batchHits.push(hit);
        if (collected.length >= maxHits) {
          capped = true;
          break;
        }
      }
      doneFiles++;
      if (batchHits.length) dirty = true;

      if (capped) {
        if (onBatch) {
          onBatch({ done: doneFiles, total: totalFiles, added: batchHits, finished: true, capped: true });
        }
        break outer;
      }

      const now = Date.now();
      if (onBatch && (dirty && (now - lastPaint >= 120 || doneFiles === totalFiles) || (doneFiles % 8 === 0))) {
        onBatch({ done: doneFiles, total: totalFiles, added: batchHits, finished: false, capped: false });
        dirty = false;
        lastPaint = now;
      } else if (batchHits.length && onBatch) {
        /* 确保每一批新增结果都交给调用方合并，不漏掉 */
        onBatch({ done: doneFiles, total: totalFiles, added: batchHits, finished: false, capped: false, silentRender: true });
      }

      if (doneFiles % 4 === 0 && doneFiles < totalFiles) {
        await new Promise(r => setTimeout(r, 0));
      }
    }
  }

  if (!isStale() && !capped && onBatch) {
    onBatch({ done: doneFiles, total: totalFiles, added: [], finished: true, capped: false });
  }
  return collected;
}

/* ---------- 高亮 ---------- */

function escapeReg(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function needlesOf(q) {
  return [...q.phrases, ...q.terms].filter(Boolean);
}

export function highlightText(text, q) {
  const src = String(text || '');
  const needles = needlesOf(q || {});
  if (!needles.length) return esc(src);

  const re = new RegExp('(' + needles.map(escapeReg).join('|') + ')', 'gi');
  let out = '';
  let last = 0;
  for (const m of src.matchAll(re)) {
    out += esc(src.slice(last, m.index));
    out += '<mark>' + esc(m[0]) + '</mark>';
    last = m.index + m[0].length;
  }
  out += esc(src.slice(last));
  return out;
}

function snippetText(text, q) {
  let src = String(text || '');
  if (q.system) {
    src = src.replace(/^:::(?:system|pin)\b[^\n]*\n?/, '').replace(/\n:::\s*$/, '');
  }
  const lower = src.toLowerCase();
  const needles = needlesOf(q);
  let at = -1;
  let len = 0;
  for (const n of needles) {
    const i = lower.indexOf(n);
    if (i >= 0 && (at < 0 || i < at)) { at = i; len = n.length; }
  }
  if (at < 0) {
    const s = src.replace(/\s+/g, ' ').trim();
    return esc(s.length > 110 ? s.slice(0, 110) + '…' : s);
  }
  const start = Math.max(0, at - 38);
  const end = Math.min(src.length, at + len + 70);
  const pre = start > 0 ? '…' : '';
  const post = end < src.length ? '…' : '';
  return pre + highlightText(src.slice(start, end), q) + post;
}

/* ---------- 渲染 ---------- */

function showPanel(show) {
  if (!els) return;
  state.panelOpen = show;
  if (els.panel) els.panel.hidden = !show;
  if (els.tree) els.tree.hidden = show;
}

function scopeTabsHTML() {
  const cur = Store.node(Store.ui.selectedId);
  const hasTopic = !!cur;
  const hasSubs = !!(cur && cur.children && cur.children.length);
  return '<div class="search-scope">' +
    '<button type="button" data-search-scope="topic"' +
      (state.scope === 'topic' ? ' class="on"' : '') +
      (hasTopic ? '' : ' disabled') + '>' + (hasSubs ? '当前及子话题' : '当前话题') + '</button>' +
    '<button type="button" data-search-scope="all"' +
      (state.scope === 'all' ? ' class="on"' : '') + '>全部话题</button>' +
  '</div>' + scopeHintHTML();
}

function scopeHintHTML() {
  if (state.scope !== 'topic') return '';
  const info = state.scopeInfo || describeTopicScope(Store.node(Store.ui.selectedId));
  if (!info || !info.scopeNode) return '';

  const parts = [];
  parts.push(info.subCount > 0
    ? '当前「' + esc(info.scopeNode.title) + '」及 ' + info.subCount + ' 个子话题'
    : '当前「' + esc(info.scopeNode.title) + '」');

  if (info.unloadedSubCount > 0 && info.unloadedSelf) {
    parts.push('当前及 ' + info.unloadedSubCount + ' 个子话题未完全加载（已纳入搜索）');
  } else if (info.unloadedSubCount > 0) {
    parts.push('含 ' + info.unloadedSubCount + ' 个未加载子话题（已纳入搜索）');
  } else if (info.unloadedSelf) {
    parts.push('含未加载历史月份（已纳入搜索）');
  }

  if (info.silentUnloadedSelf && info.silentUnloadedSubCount > 0) {
    parts.push('已跳过当前及 ' + info.silentUnloadedSubCount + ' 个静默子话题');
  } else if (info.silentUnloadedSubCount > 0) {
    parts.push('已跳过 ' + info.silentUnloadedSubCount + ' 个静默子话题');
  } else if (info.silentUnloadedSelf) {
    parts.push('当前话题为静默未加载（已跳过）');
  }

  if (state.scanning && state.scanTotal > 0) {
    parts.push('<span class="search-scan-progress">扫描磁盘 ' + state.scanDone + '/' + state.scanTotal + '…</span>');
  } else if (state.scanCapped) {
    parts.push('<span class="search-scan-progress">磁盘命中已达上限（' + DISK_SCAN_MAX_HITS + ' 条），建议补充关键词或日期范围</span>');
  }

  return '<div class="search-scope-hint">' + parts.join(' · ') + '</div>';
}

function renderLoading() {
  if (!els?.panel) return;
  els.panel.innerHTML = scopeTabsHTML() + '<div class="hint">搜索中…</div>';
}

function renderResults() {
  if (!els?.panel) return;
  const q = state.parsed;
  const totalTopics = state.topics.length;
  const totalEntries = state.entries.length;
  const shownTopics = state.topics.slice(0, state.shownTopics);
  const shownEntries = state.entries.slice(0, state.shownEntries);
  let h = scopeTabsHTML();
  state.flat = [];

  if (totalTopics) {
    h += '<div class="res-head">话题 · ' + totalTopics + '</div>';
    for (const r of shownTopics) {
      const idx = state.flat.length;
      state.flat.push({ type: 'topic', doc: r.doc });
      h += '<button class="res-row" data-search-idx="' + idx +
        '" data-goto="' + r.doc.node.id + '">' +
        badgeHTML(r.doc.node) +
        '<span class="main"><span>' + highlightText(r.doc.title, q) + '</span>' +
        (r.doc.path ? '<span class="path">' + esc(r.doc.path) + '</span>' : '') +
        '</span></button>';
    }
    if (totalTopics > shownTopics.length) {
      h += '<button class="res-more" data-search-more="topics">显示更多 · 还有 ' +
        (totalTopics - shownTopics.length) + ' 个话题</button>';
    }
  }

  if (totalEntries) {
    h += '<div class="res-head">记录 · ' + totalEntries + '</div>';
    for (const r of shownEntries) {
      const idx = state.flat.length;
      state.flat.push({ type: 'entry', doc: r.doc });
      h += '<button class="res-row" data-search-idx="' + idx +
        '" data-goto="' + r.doc.node.id + '" data-goto-entry="' + r.doc.e.id + '">' +
        '<span style="color:var(--ink3);flex:none">' + I.pen + '</span>' +
        '<span class="main"><span class="txt">' +
          snippetText((r.doc.e && r.doc.e.text) || '', q) + '</span>' +
        '<span class="path" title="' + esc(r.doc.path || '') + '">' +
          esc(parentPath(r.doc) || r.doc.node.title) +
          ' · ' + fmtDay(r.doc.e.createdAt) + '</span>' +
        '</span></button>';
    }
    if (totalEntries > shownEntries.length) {
      h += '<button class="res-more" data-search-more="entries">显示更多 · 还有 ' +
        (totalEntries - shownEntries.length) + ' 条</button>';
    }
  }

  if (!state.topics.length && !state.entries.length) {
    h += '<div class="hint">' +
      (state.scanning
        ? '正在扫描未加载月份中的记录…'
        : '没有找到与「' + esc(state.query) + '」相关的内容') +
      '</div>';
  }
  els.panel.innerHTML = h;
  updateSelection();
}

function updateSelection() {
  if (!els?.panel) return;
  const rows = els.panel.querySelectorAll('[data-search-idx]');
  rows.forEach((el, i) => el.classList.toggle('sel', i === state.selected));
  if (state.selected >= 0 && rows[state.selected]) {
    rows[state.selected].scrollIntoView({ block: 'nearest' });
  }
}

function executeQuery(gen) {
  if (!state.parsed || !hasQuery(state.parsed)) {
    clearSearch();
    return;
  }
  const scopeNode = state.scope === 'topic' ? Store.node(Store.ui.selectedId) : null;
  const scopeInfo = scopeNode ? describeTopicScope(scopeNode) : null;
  state.scopeInfo = scopeInfo;
  state.scanning = false;
  state.scanDone = 0;
  state.scanTotal = 0;
  state.scanCapped = false;

  const docs = runQuery(scopeInfo);
  const needDiskScan = !!(scopeInfo && scopeInfo.unloadedCount > 0);
  if (needDiskScan) {
    state.scanning = true;
    state.scanTotal = scopeInfo.unloadedFileCount;
  }
  renderResults();

  if (!needDiskScan) return;

  const docById = new Map(docs.nodes.map(d => [d.node.id, d]));
  const seenKeys = new Set(state.entries.map(r => entryDedupeKey(r.doc.node.id, r.doc.e)));

  scanUnloadedSubtree(scopeNode, state.parsed, {
    scopeInfo,
    docById,
    seenKeys,
    isStale: () => gen !== state.generation,
    onBatch: ({ done, total, added, finished, capped, silentRender }) => {
      if (gen !== state.generation) return;
      state.scanDone = done;
      state.scanTotal = total;
      if (capped) state.scanCapped = true;
      if (added && added.length) {
        state.entries.push(...added);
        sortEntryHits(state.entries);
      }
      if (finished) state.scanning = false;
      if (!silentRender || finished) renderResults();
    },
  }).then(() => {
    if (gen !== state.generation) return;
    if (state.scanning) {
      state.scanning = false;
      renderResults();
    }
  }).catch(err => {
    console.warn('[search] 磁盘扫描异常:', err);
    if (gen !== state.generation) return;
    state.scanning = false;
    renderResults();
  });
}

/* ---------- 对外动作 ---------- */

export function runSearch() {
  if (!els?.input) return;
  const text = els.input.value.trim();
  const gen = ++state.generation;

  if (!text) { clearSearch(); return; }
  if (state.scope === 'topic' && !Store.node(Store.ui.selectedId)) state.scope = 'all';

  state.query = text;
  state.parsed = parseQuery(text);
  state.scopeInfo = state.scope === 'topic' ? describeTopicScope(Store.node(Store.ui.selectedId)) : null;
  state.scanning = false;
  state.scanDone = 0;
  state.scanTotal = 0;
  state.scanCapped = false;
  if (!hasQuery(state.parsed)) { clearSearch(); return; }

  showPanel(true);
  renderLoading();

  /* 让"搜索中…"先画出来，再开始扫描 */
  requestAnimationFrame(() => {
    if (gen !== state.generation) return;
    executeQuery(gen);
  });
}

export function clearSearch() {
  state.generation++;
  state.query = '';
  state.parsed = null;
  state.topics = [];
  state.entries = [];
  state.flat = [];
  state.selected = -1;
  state.scopeInfo = null;
  state.scanning = false;
  state.scanDone = 0;
  state.scanTotal = 0;
  state.scanCapped = false;
  if (els?.input) els.input.value = '';
  if (els?.panel) els.panel.innerHTML = '';
  showPanel(false);
}

export function setQuery(text) {
  if (!els?.input) return;
  state.scope = 'all';
  els.input.value = text || '';
  runSearch();
}

/** 从话题详情旁的搜索按钮进入：限定当前话题及子话题。 */
export function searchInTopic() {
  state.scope = 'topic';
  const n = Store.node(Store.ui.selectedId);
  if (els?.input) {
    if (n) {
      const info = describeTopicScope(n);
      els.input.placeholder = info.subCount > 0
        ? ('搜索「' + n.title + '」及 ' + info.subCount + ' 个子话题…')
        : ('搜索「' + n.title + '」…');
    } else {
      els.input.placeholder = '先选择一个话题';
    }
    els.input.focus();
  }
  if (String(els?.input?.value || '').trim()) runSearch();
}

export function focusSearch() {
  els?.input?.focus();
}

function openFlat(index) {
  const item = state.flat[index];
  if (!item) return;
  if (item.type === 'topic') {
    callbacks?.onOpenTopic?.(item.doc.node.id);
  } else {
    callbacks?.onOpenEntry?.(item.doc.node.id, item.doc.e.id, {
      stamp: item.doc.e._writeStamp || '',
      createdAt: item.doc.e.createdAt,
      text: item.doc.e.text,
      fileName: item.doc.fileName || '',
      fromDisk: !!item.doc.fromDisk,
    });
  }
}

/* ---------- 初始化 ---------- */

export function initSearch(opts) {
  callbacks = opts || {};
  els = {
    input: opts.input,
    button: opts.button,
    panel: opts.panel,
    tree: opts.tree,
  };

  if (els.button) {
    els.button.addEventListener('click', () => { state.scope = 'all'; runSearch(); });
  }

  if (els.input) {
    /* 输入框清空 → 直接退出搜索状态（不用再点放大镜） */
  els.input.addEventListener('input', () => {
    if (!String(els.input.value || '').trim()) clearSearch();
  });

  els.input.addEventListener('keydown', ev => {
      if (ev.key === 'Enter' && !ev.isComposing && ev.keyCode !== 229) {
        ev.preventDefault();
        if (state.panelOpen && state.selected >= 0) openFlat(state.selected);
        else runSearch();
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        clearSearch();
        return;
      }
      if (!state.panelOpen) return;
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        state.selected = Math.min(state.selected + 1, state.flat.length - 1);
        updateSelection();
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        state.selected = Math.max(-1, state.selected - 1);
        updateSelection();
      }
    });
  }

  if (els.panel) {
    els.panel.addEventListener('click', ev => {
      const scopeBtn = ev.target.closest('[data-search-scope]');
      if (scopeBtn) {
        const next = scopeBtn.dataset.searchScope;
        if (next !== 'topic' && next !== 'all') return;
        if (next === 'topic' && !Store.node(Store.ui.selectedId)) return;
        if (state.scope === next) return;
        state.scope = next;
        if (state.parsed && hasQuery(state.parsed)) {
          const gen = ++state.generation;
          executeQuery(gen);
        }
        return;
      }
      const more = ev.target.closest('[data-search-more]');
      if (more) {
        if (more.dataset.searchMore === 'topics') state.shownTopics += 50;
        else state.shownEntries += 100;
        renderResults();
        return;
      }
      const row = ev.target.closest('[data-search-idx]');
      if (row) {
        state.selected = +row.dataset.searchIdx;
        openFlat(state.selected);
      }
    });
  }

  showPanel(false);
}
