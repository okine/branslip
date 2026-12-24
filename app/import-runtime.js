'use strict';
/* ================= import-runtime.js =================
 * 所有聊天导出导入器的共享运行时。
 *
 * 生命周期：
 *   adapter 拿到源数据
 *     → 转成 IR 消息数组
 *     → buildMessageTree(ir)              ← 树构建 + 深度 + 时间修正
 *     → extractFromTree(tree, { ... })    ← 走树生成 topic 结构
 *     → importAsTopics(dir, [conv], src)  ← 写盘
 *
 * 每个 adapter 只需要三样东西：
 *   1. 源 → IR（每条消息 → { id, parentId, childrenIds, at, message }）
 *   2. extractContent(原始消息) → { role, text, thinking, rawStamp?, tzOffset? }
 *      —— 或者返回数组（一个 node 产多条 entry，DeepSeek 需要）
 *   3. 顶层解析（源文本 → 一组 conversation）
 *
 * HTML 源（Gemini / Telegram）和 JSON 源走的是完全一样的路径。
 *
 * 时间戳的三层：
 *   _rawStamp   —— 源里的原始字符串（含时区），或由 bump 修正后重生
 *   _writeStamp —— 写盘前冻结，等于 _rawStamp 或 _tzOffset 推导值
 *   entryBlockId —— 从 _writeStamp 截取，作为引用系统的稳定 ID
 * 因此 rawStamp 一旦错丢，blockId 就会漂 → 引用断链。
 */

import { Storage } from './storage.js';
import { uid, esc } from './utils.js';
import {
  fmtStamp, fmtStampAtTz, monthKey,
  stampForWrite, entryBlockId, localIdFromMs,
  monthKeyOfEntry, dayKeyOfEntry,
} from './format.js';
import { sanitizeName, uniqueName, resolveFile, dirOf, writeOrder, writeMonthFile, writePins } from './io.js';
import { atomicWriteText } from './writeSecurity.js';
import { Store } from './store.js';
import { invoke, PLATFORM } from './platform.js';
import { findNode, pathTitles } from './tree-utils.js';
import { resetMeta } from './meta-row.js';
import { imageRefs, replaceImages } from './md.js';

/* ============================================================
 * 中间表示（IR）—— adapter 与 runtime 的契约
 * ============================================================ */

/**
 * 构造一条 IR 消息。
 *
 * @param {string} id          唯一 ID（源里的消息 ID）
 * @param {number} at          毫秒时间戳；0 表示缺失，由 assignTimes 修正
 * @param {object} [opts]
 * @param {string|null}   [opts.parentId]     父消息 ID；null/undefined = 根
 * @param {string[]|null} [opts.childrenIds]  显式子消息列表；null = 靠 parentId 反推
 * @param {any}           [opts.raw]          原始消息对象，extractContent 会读它
 */
export function makeMessage(id, at, opts) {
  opts = opts || {};
  return {
    id: String(id),
    parentId: opts.parentId != null ? String(opts.parentId) : null,
    childrenIds: Array.isArray(opts.childrenIds) ? opts.childrenIds.map(String) : null,
    at: Number.isFinite(at) ? at : 0,
    message: opts.raw != null ? opts.raw : null,
  };
}

/* ============================================================
 * 消息树构建
 * ============================================================ */

/**
 * 从 IR 数组构建消息树。
 * 返回根节点；多个根时返回虚拟根 { id: '__virtual_root__' }。
 *
 * 副作用（都在返回前完成）：
 *   - 每个节点的 children 按 at 升序
 *   - _depth 已计算（后序）
 *   - 时间戳已修正（bump：父 + 1ms；infer：Date.now()）
 *   - _atAdjusted 标记修正类型（'bump' | 'infer'）
 */
export function buildMessageTree(messages) {
  const byId = new Map();
  const list = [];

  for (const ir of messages) {
    if (!ir || !ir.id) continue;
    const node = {
      id: ir.id,
      message: ir.message,
      children: [],
      at: ir.at,
      _depth: 1,
    };
    byId.set(ir.id, node);
    list.push({ ir, node });
  }

  /* 连边 —— childrenIds 优先（源给了显式列表）；parentId 兜底补齐。 */
  for (const { ir, node } of list) {
    if (!ir.childrenIds) continue;
    for (const cid of ir.childrenIds) {
      const c = byId.get(cid);
      if (c && !node.children.includes(c)) node.children.push(c);
    }
  }
  for (const { ir, node } of list) {
    if (!ir.parentId) continue;
    const p = byId.get(ir.parentId);
    if (!p) continue;
    if (!p.children.includes(node)) p.children.push(node);
  }

  /* 排序 */
  for (const { node } of list) {
    node.children.sort((a, b) => a.at - b.at);
  }

  /* 找根 —— 排除被 childrenIds 引用过的节点，
     这样「只给 childrenIds 不给 parentId」的源也能正确定根。 */
  const childSet = new Set();
  for (const { node } of list) {
    for (const c of node.children) childSet.add(c.id);
  }
  const roots = [];
  for (const { node } of list) {
    if (childSet.has(node.id)) continue;
    roots.push(node);
  }

  const root = roots.length === 1
    ? roots[0]
    : {
        id: '__virtual_root__',
        message: null,
        children: roots.slice().sort((a, b) => a.at - b.at),
        at: 0,
        _depth: 1,
      };

  /* 迭代可达性检测：把不可达节点（成环 / 孤岛）挂到虚拟根兜底，
     再做一次迭代生成树裁剪，彻底消除环边与多父共享边（防止死循环或重复条目）。 */
  const reachable = new Set();
  {
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      if (!n || reachable.has(n.id)) continue;
      reachable.add(n.id);
      for (const c of n.children) stack.push(c);
    }
  }

  const orphans = list.filter(({ node }) => !reachable.has(node.id));
  if (orphans.length) {
    console.warn('[import-runtime] ' + orphans.length +
      ' 个节点无法从根到达（可能成环），已附加到虚拟根兜底');
    for (const { node } of orphans) {
      if (!root.children.includes(node)) root.children.push(node);
    }
    root.children.sort((a, b) => a.at - b.at);
  }

  pruneToTree(root);
  computeDepths(root);
  assignTimes(root, 0);
  return root;
}

function pruneToTree(root) {
  const visited = new Set([root.id]);
  const stack = [{ node: root, idx: 0, kept: [] }];
  while (stack.length) {
    const top = stack[stack.length - 1];
    const { node } = top;
    if (top.idx < node.children.length) {
      const c = node.children[top.idx++];
      if (c && !visited.has(c.id)) {
        visited.add(c.id);
        top.kept.push(c);
        stack.push({ node: c, idx: 0, kept: [] });
      }
    } else {
      node.children = top.kept;
      stack.pop();
    }
  }
}

function computeDepths(root) {
  const order = [];
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    order.push(n);
    for (const c of n.children) stack.push(c);
  }
  for (let i = order.length - 1; i >= 0; i--) {
    const n = order[i];
    let max = 0;
    for (const c of n.children) if (c._depth > max) max = c._depth;
    n._depth = 1 + max;
  }
  return root._depth;
}

function assignTimes(root, initParentAt, fallbackAt) {
  /* 只有带 message 的节点代表真实消息，参与时间修正。
     message: null 的节点（虚拟根、DeepSeek 的占位 root）是纯容器，
     跳过修正、也不推进 cur —— 否则它们的 at=0 会被误判为「缺时间」。
     当父节点本身是 'infer' 占位时间时，同样缺失时间的子节点也标记为 'infer'，
     避免后续 rescueInferredTimes 只救根而把整条子链留在 1970-01。 */
  const stack = [{ node: root, parentAt: initParentAt, parentInferred: false }];
  while (stack.length) {
    const { node, parentAt, parentInferred } = stack.pop();
    let cur = parentAt;
    let curInferred = parentInferred;
    if (node.message) {
      if (!node.at) {
        if (parentAt > 0 && !parentInferred) {
          node.at = parentAt + 1;
          node._atAdjusted = 'bump';
          curInferred = false;
        } else {
          node.at = (fallbackAt && fallbackAt > 0)
            ? fallbackAt
            : (parentAt > 0 ? parentAt + 1 : 1);
          node._atAdjusted = 'infer';
          curInferred = true;
        }
      } else if (node.at <= parentAt) {
        node.at = parentAt + 1;
        node._atAdjusted = parentInferred ? 'infer' : 'bump';
        curInferred = parentInferred;
      } else {
        curInferred = false;
      }
      cur = node.at;
    }
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push({ node: node.children[i], parentAt: cur, parentInferred: curInferred });
    }
  }
}

/* ============================================================
 * rawStamp 再生：时间被修正但时区仍可信时用
 * ============================================================ */

/**
 * 用给定时间 + 原始时区重新生成一个 rawStamp。
 *
 * 动机：bump 修正只把时间挪了 N 毫秒，原始时区（+08:00 / -05:00 / Z）依然
 * 可信。保留时区让 entryBlockId 派生出跨时区稳定的引用 ID。
 *
 * 对比：如果直接丢 rawStamp，fallback 会走 localIdFromMs(createdAt)，
 * 用「本地时区字段」拼 blockId —— 同一份导出在不同时区的机器上会得到
 * 不同的 blockId，引用系统崩。
 */
function regenRawStamp(createdAt, tzOffset) {
  const tz = (tzOffset != null) ? tzOffset : -new Date().getTimezoneOffset();
  return fmtStampAtTz(createdAt, tz);
}

/* ============================================================
 * 走树：消息树 → 内部 topic 结构
 * ============================================================ */

/**
 * 从消息树生成内部 conversation 结构。
 *
 * @param {object} tree  buildMessageTree 的返回值
 * @param {object} opts
 *   title           {string}    话题标题
 *   sourceCreatedAt {number}    源 created_at（毫秒）；NaN/0 回落到第一条
 *   extractContent  {Function}  (message) => EntryData | EntryData[] | { role: 'skip' }
 *                               EntryData = {
 *                                 role: 'user' | 'assistant'
 *                                 text: string
 *                                 thinking?: string
 *                                 rawStamp?: string | null
 *                                 tzOffset?: number | null
 *                               }
 *   tzOffset        {number}    兜底时区偏移（分钟）；默认本地
 */
export function extractFromTree(tree, opts) {
  const {
    title,
    sourceCreatedAt,
    extractContent,
    activeId = null,
    tzOffset = -new Date().getTimezoneOffset(),
  } = opts;

  /* 兜底时间：源 created_at → 树里最早的时间 → 1（1970，明确表示"不知道"）。
     ★ 绝不使用 Date.now()：导入要保留原始时间，用"现在"会让记录排到最后，
       blockId 也变，引用和回复计数全部错位。 */
  const baseMs = Number.isFinite(sourceCreatedAt) && sourceCreatedAt > 0
    ? sourceCreatedAt
    : (findFirstAt(tree) || 1);

  const root = {
    scopeId: nextScopeId(),
    title,
    createdAtMs: baseMs,
    entries: [],
    branches: [],
  };

  rescueInferredTimes(tree, baseMs);
  const activeSet = activePathSet(tree, activeId);
  walkSubtree(tree, null, root, extractContent, tzOffset, activeSet);
  normalizeAll(root);
  syncTopicTimes(root, Number.isFinite(sourceCreatedAt) && sourceCreatedAt > 0 ? sourceCreatedAt : 0);
  freezeWriteStamps(root);
  return root;
}

/* 话题时间：
   - 有原始创建时间（对话的 created_at）且确实早于首条记录 → 用原时间；
   - 没有原始时间，或原时间不早于首条（比如和首条同一毫秒）→ 首条 - 1ms。
   后一种情况必须让开 1ms：话题和记录的时间戳都参与 ID/排序，撞毫秒会互相顶。 */
function syncTopicTimes(t, sourceMs) {
  if (!t) return;
  if (t.entries.length) {
    const first = t.entries[0].createdAt;
    t.createdAtMs = (sourceMs > 0 && sourceMs < first)
      ? sourceMs
      : Math.max(1, first - 1);
  }
  /* 分支子话题没有独立的"创建时间"信息 → 一律首条 - 1ms */
  for (const br of t.branches) syncTopicTimes(br, 0);
}

/**
 * 把"完全没有时间"的消息从占位值（1）挪到 baseMs 起的连续毫秒。
 * 这样导入的记录仍然落在**源对话的年份**里，而不是 1970 / 或今天。
 */
function rescueInferredTimes(root, startMs) {
  let t = startMs;
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (!n) continue;
    if (n.message && n._atAdjusted === 'infer') {
      n.at = t;
      t += 1;
    }
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
  }
}

function findFirstAt(root) {
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (!n) continue;
    if (n.at && n._atAdjusted !== 'infer') return n.at;
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
  }
  return 0;
}

/* 树里最早的消息时间 —— 比"第一条"更稳（源里可能乱序） */
function findMinAt(root) {
  let best = 0;
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (!n) continue;
    if (n.at && n._atAdjusted !== 'infer' && (!best || n.at < best)) best = n.at;
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]);
  }
  return best;
}

let scopeCounter = 0;
function nextScopeId() { return ++scopeCounter; }

/* extractContent 的结果按节点缓存：排序（peekTransientChild）和 walkSubtree 都要用，
   以前同一个节点会被解析两次。WeakMap 不阻止节点被回收。 */
const _contentCache = new WeakMap();
function contentItemsOf(node, extractContent) {
  if (!node || !node.message) return [];
  const cached = _contentCache.get(node);
  if (cached) return cached;
  let c = null;
  try { c = extractContent(node.message); } catch (e) { c = null; }
  const items = Array.isArray(c) ? c : (c ? [c] : []);
  _contentCache.set(node, items);
  return items;
}

function activePathSet(root, activeId) {
  if (!activeId || !root) return null;
  const target = String(activeId);
  const parentOf = new Map();
  const stack = [root];
  let found = null;
  while (stack.length) {
    const n = stack.pop();
    if (!n) continue;
    if (String(n.id) === target) { found = n; break; }
    for (let i = (n.children || []).length - 1; i >= 0; i--) {
      const c = n.children[i];
      parentOf.set(c, n);
      stack.push(c);
    }
  }
  if (!found) return null;
  const set = new Set();
  for (let cur = found; cur; cur = parentOf.get(cur)) set.add(String(cur.id));
  return set;
}

function walkSubtree(startNode, parentUser, ctx, extractContent, defaultTz, activeSet) {
  /* 主路径用循环展开，避免 4000+ 轮长对话递归栈溢出；仅分支子话题按分支层级递归 */
  let node = startNode;
  let myUser = parentUser;
  const branchPoints = [];

  while (node) {
    if (node.message && node.at) {
      const items = contentItemsOf(node, extractContent);

      for (const item of items) {
        if (!item || item.role === 'skip') continue;
        if (!item.text && !item.thinking) continue;

        const tz = item.tzOffset != null ? item.tzOffset : defaultTz;

        /* rawStamp 处理：
           - 'bump'  → 时间 +N ms，用原始时区重新生成（保留 blockId 稳定）
           - 'infer' → 时间完全推断，rawStamp 不可信，丢弃
           - 无修正  → 原样保留 */
        let rawStamp = item.rawStamp;
        if (rawStamp) {
          const adj = node._atAdjusted;
          if (adj === 'infer') rawStamp = null;
          else if (adj === 'bump') rawStamp = regenRawStamp(node.at, tz);
        }

        if (item.role === 'user') {
          const entry = {
            id: uid(),
            _role: 'user',
            text: item.text || '',
            createdAt: node.at,
            edited: false, editedAt: null,
            _tzOffset: tz,
            _scope: ctx.scopeId,
          };
          if (rawStamp) entry._rawStamp = rawStamp;
          if (item.copy && item.copy.length) entry._copy = item.copy;
          ctx.entries.push(entry);
          myUser = entry;

        } else if (item.role === 'assistant') {
          let body = '';
          if (item.thinking) {
            const safe = String(item.thinking).replace(/(^|\n):::/g, '$1\\:::');
            body = ':::think\n' + safe + '\n:::';
          }
          if (item.text) body = body ? body + '\n\n' + item.text : item.text;

          const entry = {
            id: uid(),
            _role: 'assistant',
            text: body,
            createdAt: node.at,
            edited: false, editedAt: null,
            _replyTo: myUser,             /* 父链上最近的 user（含同 node 内先出现的） */
            _tzOffset: tz,
            _scope: ctx.scopeId,
          };
          if (rawStamp) entry._rawStamp = rawStamp;
          if (item.copy && item.copy.length) entry._copy = item.copy;
          ctx.entries.push(entry);
        }
      }
    }

    if (!node.children.length) break;

    /* 主分支 = 有真实内容的优先，其次最深子树，其次时间最新。
       失败重试（"服务器繁忙"）不能当主回答 —— 否则打开先看到失败，
       真正的答案藏在翻页里。 */
    const transientOf = new Map(
      node.children.map(c => [c, peekTransientChild(c, extractContent) ? 1 : 0])
    );
    const children = [...node.children].sort((a, b) => {
      const ta = transientOf.get(a) || 0;
      const tb = transientOf.get(b) || 0;
      if (ta !== tb) return ta - tb;
      if (a._depth !== b._depth) return b._depth - a._depth;
      return b.at - a.at;
    });

    if (activeSet) {
      const activeChild = children.find(c => activeSet.has(String(c.id)));
      if (activeChild) {
        const ai = children.indexOf(activeChild);
        if (ai > 0) { children.splice(ai, 1); children.unshift(activeChild); }
      }
    }

    const beforeMain = ctx.entries.length;
    if (children.length > 1) {
      branchPoints.push({ myUser, beforeMain, rest: children.slice(1) });
    }
    node = children[0];
  }

  /* 逆序处理分叉点（与原递归回溯顺序一致） */
  for (let b = branchPoints.length - 1; b >= 0; b--) {
    const bp = branchPoints[b];
    const anchorReply = findAnchorReply(ctx, bp.myUser, bp.beforeMain);
    let altInserted = 0;

    for (const child of bp.rest) {
      const subCtx = {
        scopeId: nextScopeId(),
        title: '',
        createdAtMs: 0,
        entries: [],
        branches: [],
        _fromUser: bp.myUser,
      };
      walkSubtree(child, bp.myUser, subCtx, extractContent, defaultTz, activeSet);
      if (!subCtx.entries.length) continue;
      subCtx.createdAtMs = subCtx.entries[0].createdAt;
      subCtx.title = branchTitle(subCtx);
      /* ★ 叶子再生成（只有一条 assistant、没有后续）→ 收进主回答的"变体"，
           不再建子话题。有后续的分支仍然保留为子话题。 */
      if (isLeafRegeneration(subCtx) && anchorReply) {
        const v = subCtx.entries[0];
        v._scope = ctx.scopeId;      /* 和主回答同一个话题 */
        v._altOf = anchorReply;
        const at = ctx.entries.indexOf(anchorReply);
        ctx.entries.splice(at + 1 + altInserted, 0, v);
        altInserted++;
        continue;
      }

      ctx.branches.push(subCtx);
    }
  }
}

/* 主回答：主路径上"回复当前用户消息"的那条 assistant entry */
function findAnchorReply(ctx, myUser, fromIdx) {
  for (let i = fromIdx; i < ctx.entries.length; i++) {
    const e = ctx.entries[i];
    if (e && e._replyTo && e._replyTo === myUser) return e;
  }
  return null;
}

/* 叶子再生成：只有一条 entry（assistant）、没有子分支 */
function isLeafRegeneration(subCtx) {
  if (!subCtx) return false;
  if (subCtx.branches && subCtx.branches.length) return false;
  if (!subCtx.entries || subCtx.entries.length !== 1) return false;
  return !!subCtx.entries[0]._replyTo;
}

/* ============================================================
 * 时间戳规范化
 * ============================================================ */

function normalizeAll(topic) {
  normalizeTimestamps(topic);
  for (const br of topic.branches) normalizeAll(br);
}

function normalizeTimestamps(topic) {
  const usedStamps = new Set();
  let lastAt = 0;
  for (const e of topic.entries) {
    if (!Number.isFinite(e.createdAt) || e.createdAt <= lastAt) {
      e.createdAt = lastAt + 1;
      /* 时间被 +1ms → 用原始时区重新生成 rawStamp（不是丢弃）。
         这样 entryBlockId 仍然派生自稳定的时区字符串。 */
      if (e._rawStamp) e._rawStamp = regenRawStamp(e.createdAt, e._tzOffset);
    }
    /* rawStamp 撞车（同秒 + 同时区）：重生一次；仍撞就丢弃防污染 */
    if (e._rawStamp && usedStamps.has(e._rawStamp)) {
      const regen = regenRawStamp(e.createdAt, e._tzOffset);
      e._rawStamp = usedStamps.has(regen) ? null : regen;
    }
    if (e._rawStamp) usedStamps.add(e._rawStamp);
    lastAt = e.createdAt;
  }
}

/* ============================================================
 * 写盘前：冻结 _writeStamp
 * ============================================================ */

export function freezeWriteStamps(topic) {
  for (const e of topic.entries) {
    if (!e._writeStamp) e._writeStamp = stampForWrite(e);
  }
  for (const br of topic.branches) freezeWriteStamps(br);
}

/* ============================================================
 * 分支预览 / 标题
 * ============================================================ */

export function previewText(text, maxLen) {
  /* ★ 先抹掉图片/贴纸语法再截断：否则 60 字可能正好切在 ![](...) 中间，
     回复头里留下没有右括号的图片语法，复制图片时会把下一张图一起吞掉。 */
  const s = replaceImages(String(text || '').replace(/:::think[\s\S]*?:::/g, ''), (alt) =>
      /^sticker:/.test(alt) ? '[贴纸]' : '[图片]'
    )
    .replace(/:::sticker[ \t]*([^\n:]*?)[ \t]*:::/g, (m, emo) => emo || '[贴纸]')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('📎') && !l.startsWith('>') && !l.startsWith('\\#'))
    .join(' ');
  return s.slice(0, maxLen || 60);
}

export function branchTitle(branch) {
  const first = branch.entries[0];
  if (!first) return '[分支]';
  const head = previewText(first.text, 20) || '分支';
  return '[分支] ' + head;
}

/* ============================================================
 * 临时性失败消息（重试产生的噪音分支）
 * ============================================================ */

/* 这些是「服务端临时故障 / 拒答」的固定话术。DeepSeek 导出的 mapping 里，
   每次重试都会留下一个只含这句话的分支节点；直接按分支导入会生成一堆
   名字几乎相同的子话题（这个样本里 7 个分支有 5 个是「服务器繁忙」）。 */
const TRANSIENT_FAILURE_RE = new RegExp([
  '服务器繁忙',
  '服务繁忙',
  '请稍后再试',
  '请稍后重试',
  '网络异常',
  '网络错误',
  '网络连接失败',
  '请求失败',
  '系统繁忙',
  '该对话已被删除',
  '这个问题我暂时无法回答',
  '让我们换个话题',
].join('|'));

/** 只有"单条、短、且是固定失败话术"的分支才认为没有价值。 */
/* 排序用：这个叶子 child 是不是一条"失败重试"消息。
   只看"没有子节点 + 只有一条 assistant 文本"的情况（和 isTransientFailureBranch 同义）。 */
function peekTransientChild(node, extractContent) {
  if (!node || !node.message) return false;
  if (node.children && node.children.length) return false;
  const items = contentItemsOf(node, extractContent).filter(Boolean);
  if (items.length !== 1) return false;
  const it = items[0];
  if (!it || it.role !== 'assistant' || it.thinking) return false;
  return isTransientFailureBranch({ entries: [{ text: it.text || '' }], branches: [] });
}

export function isTransientFailureBranch(branch) {
  if (!branch || !branch.entries || branch.entries.length !== 1) return false;
  if (branch.branches && branch.branches.length) return false;
  const text = previewText(branch.entries[0].text, 80);
  if (!text || text.length > 60) return false;
  return TRANSIENT_FAILURE_RE.test(text);
}

/* ============================================================
 * 引用头
 * ============================================================ */

function collectTopicIdMap(topic, map) {
  map.set(topic.scopeId, localIdFromMs(topic.createdAtMs));
  for (const br of topic.branches) collectTopicIdMap(br, map);
}

function snapshotRawTexts(topic, map) {
  for (const e of topic.entries) map.set(e, String(e.text || ''));
  for (const br of topic.branches) snapshotRawTexts(br, map);
}

function processReplyHeaders(topic, topicIdMap, parentInfo, rawTexts) {
  if (!rawTexts) {
    rawTexts = new Map();
    snapshotRawTexts(topic, rawTexts);
  }
  for (let i = 0; i < topic.entries.length; i++) {
    const e = topic.entries[i];
    let header = '';
    let branchHeader = '';

    if (i === 0 && parentInfo && !e._altOf) {
      /* 分支首条是 user：如果它和父话题里那条用户消息**不一样**，
         说明这是"改了提问"产生的新分支，标出来更直观。 */
      const parentText = String(parentInfo.parentText || '').trim();
      const curText = String(rawTexts.get(e) || e.text || '').trim();
      /* 只有分支第一条是 user 且内容不同，才是“改了提问”；
         首条是 assistant 通常只是另一个回答分支，不能说原消息被修改。 */
      const edited = !e._replyTo && parentText && curText && parentText !== curText;
      branchHeader = '> 📌 此分支从「' + parentInfo.parentTitle + '」分出' +
               (edited ? '（原消息修改后，出现新分支）' : '') + '\n' +
               '> [[~' + parentInfo.parentTopicId + '#^' +
               parentInfo.parentBlockId + ']]\n\n';
    }

    if (e._altOf) {
      /* 变体头：↻ [[~tid#^锚点]] —— 不写回复头，也不建子话题 */
      const tgt = e._altOf;
      const tid = topicIdMap.get(tgt._scope);
      if (tid) {
        header = '↻ [[~' + tid + '#^' + entryBlockId(tgt) + ']]\n\n';
      }
      delete e._altOf;
      delete e._replyTo;
    } else if (e._replyTo) {
      const tgt = e._replyTo;
      const tid = topicIdMap.get(tgt._scope);
      if (tid) {
        const bid = entryBlockId(tgt);
        const pv = previewText(tgt.text, 60);
        header = '> ' + pv + '\n> [[~' + tid + '#^' + bid + ']]\n\n';
      }
      delete e._replyTo;
    }

    if (branchHeader) header = branchHeader + header;
    if (header) e.text = header + e.text;
  }

  for (const br of topic.branches) {
    const fromUser = br._fromUser;
    let parentInfo = null;
    if (fromUser) {
      const fromTopicId = topicIdMap.get(fromUser._scope);
      parentInfo = {
        parentTitle: topic.title,
        parentTopicId: fromTopicId,
        parentBlockId: entryBlockId(fromUser),
        /* 用处理引用头之前的原文比较，避免父消息的回复头把“同一条提问”误判成修改过。 */
        parentText: rawTexts.get(fromUser) || fromUser.text,
      };
    }
    processReplyHeaders(br, topicIdMap, parentInfo, rawTexts);
  }
}

/* ============================================================
 * 磁盘写入
 * ============================================================ */

/* 每批复制多少个附件。30 是"一个队列任务别太长"和"别切太碎"的折中。 */
const COPY_BATCH = 30;

/* 路径安全校验：拒绝目录穿越（..）、绝对路径与 Windows 盘符 */
function isSafeSingleSegment(name) {
  const s = String(name || '');
  if (!s || s === '.' || s === '..') return false;
  if (/[\\/:\0\r\n]/.test(s)) return false;
  return true;
}

function isSafeRelPath(rel) {
  const s = String(rel || '').replace(/\\/g, '/');
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s) || /[\0\r\n]/.test(s)) return false;
  const parts = s.split('/');
  for (const p of parts) {
    if (!p || p === '.' || p === '..') return false;
  }
  return true;
}

/* 把一段写盘工作放进主队列；没有 step 时直接执行（测试 / 兼容旧调用）。
   有 step 时，导入的每一步都会单独入队，用户写操作可以在两步之间插进来。
   enqueue 返回 { ok: false, err } 时主动抛错，绝不静默当成功。 */
async function runStep(opts, fn) {
  if (opts && typeof opts.step === 'function') {
    const r = await opts.step(fn);
    if (r && typeof r === 'object' && r.ok === false) {
      throw (r.err || new Error('磁盘写入失败'));
    }
    return r;
  }
  return fn(opts && typeof opts.report === 'function' ? opts.report : () => {});
}

function workTick(opts, rep) {
  const w = opts && opts._work;
  if (!w) return;
  w.done++;
  if (typeof rep === 'function') rep(w.done, w.total);
}

async function copyOnePhoto(photoDir, attachmentsDir, fname) {
  if (!isSafeSingleSegment(fname)) {
    console.warn('[import] 拒绝非法图片文件名', fname);
    return false;
  }
  /* 注意：Tauri 的 resolveFile 只返回伪句柄，不检查文件是否存在；
     真正读文件是在 getFile() 才抛错。因此候选路径必须在同一个 try 里
     完成 resolve + getFile，不能只在 resolveFile 上做 fallback。
     否则选根目录时，root/fname 的“成功句柄”会先被拿到，
     getFile 失败后永远不会再尝试 photos/fname。 */
  let lastErr = null;
  for (const rel of [fname, 'photos/' + fname]) {
    try {
      const srcFh = await resolveFile(photoDir, rel);
      const blob = await srcFh.getFile();
      await Storage.writeBlob(attachmentsDir, fname, blob);
      return true;
    } catch (err) {
      lastErr = err;
    }
  }
  console.warn('[import] 图片复制失败', fname, lastErr);
  return false;
}

async function copyOneSticker(photoDir, attachmentsDir, source, target) {
  const src = String(source || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!isSafeSingleSegment(target) || !isSafeRelPath(src)) {
    console.warn('[import] 拒绝非法附件路径', source, target);
    return false;
  }
  const base = src.split('/').pop();
  const candidates = [src];
  if (src.startsWith('chat_sessions/')) candidates.push(src.slice('chat_sessions/'.length));
  if (base && base !== src && isSafeSingleSegment(base)) candidates.push(base);
  if (base && isSafeSingleSegment(base) && !candidates.includes('photos/' + base)) {
    candidates.push('photos/' + base);
  }
  let lastErr = null;
  for (const rel of candidates) {
    try {
      const srcFh = await resolveFile(photoDir, rel);
      const blob = await srcFh.getFile();
      await Storage.writeBlob(attachmentsDir, target, blob);
      return true;
    } catch (err) { lastErr = err; }
  }
  console.warn('[import] 贴纸复制失败', source, lastErr,
    '（若选的是子目录，请改选导出根目录）');
  return false;
}

async function writeTopic(parentDir, topic, source, opts) {
  /* 目录名是持久化的真名：重扫时 scanDir 直接用它当 title。
     导入也必须用同一个名字，否则内存里显示原始标题、重载后变成
     sanitize/uniqueName 之后的目录名。 */
  let dirName = null;
  let dir = null;
  await runStep(opts, async () => {
    dirName = await uniqueName(parentDir, sanitizeName(topic.title));
    dir = await Storage.getDir(parentDir, dirName, { create: true });
  });
  if (!dir) throw new Error('创建话题目录失败：' + topic.title);
  const stats = opts.stats || (opts.stats = {
    topics: 0, entries: 0, images: 0, imageFailed: 0,
    pins: 0, services: 0, failedConvs: 0, failures: [],
  });

  if (opts && opts.photoDir) {
    let attachmentsDir = null;
    await runStep(opts, async () => {
      attachmentsDir = await Storage.getDir(dir, 'attachments', { create: true });
    });

    /* 收集这一话题要复制的附件：同一目标只复制一次 */
    const jobs = [];
    const seen = new Set();
    for (const e of topic.entries) {
      const copied = new Set((e._copy || []).map(c => c && c.target).filter(Boolean));
      for (const ref of imageRefs(e.text)) {
        if (!ref.path.startsWith('attachments/')) continue;
        if (String(ref.alt || '').startsWith('sticker:')) continue;
        const fname = ref.path.slice('attachments/'.length);
        /* DeepSeek 等来源的图片已经由 _copy 指定了具体导出路径，
           不要再用 photos/ 根目录规则重复复制一次。 */
        if (copied.has(fname)) continue;
        if (seen.has('p:' + fname)) continue;
        seen.add('p:' + fname);
        jobs.push({ kind: 'photo', fname });
      }
      for (const c of (e._copy || [])) {
        if (!c || !c.source || !c.target) continue;
        if (seen.has('s:' + c.target)) continue;
        seen.add('s:' + c.target);
        jobs.push({ kind: 'sticker', source: c.source, target: c.target });
      }
    }

    for (let i = 0; i < jobs.length; i += COPY_BATCH) {
      const batch = jobs.slice(i, i + COPY_BATCH);
      await runStep(opts, async (rep) => {
        for (const j of batch) {
          let ok = false;
          if (j.kind === 'photo') ok = await copyOnePhoto(opts.photoDir, attachmentsDir, j.fname);
          else ok = await copyOneSticker(opts.photoDir, attachmentsDir, j.source, j.target);
          if (ok) stats.images++;
          else {
            stats.imageFailed++;
            if (stats.failures.length < 20) {
              stats.failures.push('附件复制失败：' + (j.kind === 'photo' ? j.fname : j.target));
            }
          }
          workTick(opts, rep);
        }
      });
    }
  }

  const topicCreatedAt = fmtStamp(topic.createdAtMs);
  const node = {
    title: dirName,
    _dir: dir,
    entries: topic.entries,
  };
  /* 把导入的置顶/取消置顶写成 :::pin 服务记录；每个目标每种动作只保留首尾两条。 */
  const pinEvents = Array.isArray(topic._pinEvents) ? topic._pinEvents : [];
  if (pinEvents.length) {
    /* 动态加载 pins，避免 import-runtime 在无 DOM 的解析测试里加载 UI 模块。 */
    const { makePinLogText, firstLastByTarget } = await import('./pins.js');
    const ref = '~' + topicCreatedAt;
    const logs = firstLastByTarget(pinEvents, target => entryBlockId(target));
    const usedMs = new Set(topic.entries.map(e => e.createdAt));
    const tz = -new Date().getTimezoneOffset();
    for (const ev of logs) {
      const tgt = ev.target;
      if (!tgt) continue;
      let at = ev.at || Date.now();
      while (usedMs.has(at)) at++;
      usedMs.add(at);
      const pinEntry = {
        id: uid(),
        text: makePinLogText({
          topicRef: ref,
          blockId: entryBlockId(tgt),
          preview: tgt.text,
          at,
          actor: ev.actor || '我',
          action: ev.action,
        }),
        createdAt: at,
        edited: false,
        editedAt: null,
        _tzOffset: tz,
      };
      pinEntry._writeStamp = stampForWrite(pinEntry);
      topic.entries.push(pinEntry);
    }
    topic.entries.sort((a, b) => a.createdAt - b.createdAt);
  }
  /* Telegram 等来源带了置顶信息：只保留确实存在于本话题的 createdAt */
  const pinMs = Array.isArray(topic._importPins) ? topic._importPins : [];
  const byMs = new Map(node.entries.map(e => [e.createdAt, e]));
  node.pinned = [];
  for (const ms of pinMs) if (byMs.has(ms) && !node.pinned.includes(ms)) node.pinned.push(ms);
  stats.topics++;
  stats.entries += node.entries.length;
  stats.pins += node.pinned.length;
  for (const e of node.entries) {
    if (/^:::(?:system|pin)\b/.test(String(e.text || ''))) stats.services++;
  }
  const months = new Set(topic.entries.map(e => monthKeyOfEntry(e)));
  for (const mk of months) {
    await runStep(opts, async (rep) => {
      await writeMonthFile(node, mk);
      workTick(opts, rep);
    });
  }

  await runStep(opts, async (rep) => {
    await atomicWriteText(dir, '_话题.json', JSON.stringify({
      createdAt: topicCreatedAt,
      source: source.source,
      sourceId: source.sourceId,
      intro: '',
    }, null, 2));
    workTick(opts, rep);      /* 每个话题算一步 */
  });
  if (node.pinned.length) {
    await runStep(opts, () => writePins(node));
  }

  return {
    id: uid(),
    title: dirName,
    _name: dirName,
    _dir: dir,
    topicId: topicCreatedAt,
    /* ★ 导入后的内存节点也要带 source/owner：
       否则刚导入完、还没重扫时，右键菜单判断 n.source 会失败，
       "设置主视角…" 不会出现（重开应用从 _话题.json 读回 source 后才正常）。 */
    source: source.source,
    sourceId: source.sourceId,
    intro: '',
    owner: null,
    entries: topic.entries,
    children: [],
    pinned: node.pinned,
    folds: [],
    _hasOldFile: false,
    _entryFiles: [...months].sort().map(mk => '_记录-' + mk + '.md'),
    _loadedFiles: new Set([...months].map(mk => '_记录-' + mk + '.md')),
    _allLoaded: true,
    _metaLoaded: true,
    _lastAccessAt: Date.now(),
    _loadErrors: new Set(),
    silent: false,
    _entriesLoaded: true,
  };
}

async function persistRecursive(parentDir, topic, source, opts) {
  const node = await writeTopic(parentDir, topic, source, opts);
  for (const br of topic.branches) {
    const sub = await persistRecursive(node._dir, br, source, opts);
    node.children.push(sub);
  }
  return node;
}

/* 导入工作量：话题数 + 月份文件数 + 待复制附件数（没选导出目录就不算复制） */
function countWork(topic, countCopies) {
  let topics = 1, months = 0, copies = 0;
  const mset = new Set();
  const seen = new Set();
  for (const e of topic.entries) {
    mset.add(monthKeyOfEntry(e));
    if (countCopies) {
      const copied = new Set((e._copy || []).map(c => c && c.target).filter(Boolean));
      for (const ref of imageRefs(e.text)) {
        if (ref.path.startsWith('attachments/') &&
            !String(ref.alt || '').startsWith('sticker:')) {
          const fname = ref.path.slice('attachments/'.length);
          if (!copied.has(fname)) seen.add('p:' + ref.path);
        }
      }
      for (const c of (e._copy || [])) {
        if (c && c.target) seen.add('s:' + c.target);
      }
    }
  }
  months = mset.size;
  copies = seen.size;
  for (const br of topic.branches) {
    const sub = countWork(br, countCopies);
    topics += sub.topics;
    months += sub.months;
    copies += sub.copies;
  }
  return { topics, months, copies };
}

/* ============================================================
 * 顶层 API
 * ============================================================ */


/**
 * @param {FileSystemDirectoryHandle} parentDir
 * @param {Array} conversations  [{title, sourceId, sourceCreatedAt, root}]
 * @param {string} source        'deepseek' | 'claude' | 'qwen' | 'gemini' | 'telegram' | ...
 * @param {Function} [report]    (done, total) => void，进度回调
 */
/* 导入话题的 createdAt 用「导入时」的时间，而不是源对话的创建时间。
   话题 ID 来自 createdAtMs，所以必须在 processReplyHeaders/persist 之前
   统一分配；同一次导入内保证毫秒互不相同。 */
function assignImportTimes(topic, used) {
  if (!topic) return;
  let ms = Date.now();
  while (used.has(ms)) ms++;
  used.add(ms);
  topic.createdAtMs = ms;
  for (const br of topic.branches) assignImportTimes(br, used);
}

export async function importAsTopics(parentDir, conversations, source, report, opts) {
  opts = Object.assign({}, opts || {});
  opts.report = report;                 /* 直接调用（没有 step）时给 progress 用 */
  opts.stats = opts.stats || {};
  const stats = opts.stats;
  stats.topics = stats.topics || 0;
  stats.entries = stats.entries || 0;
  stats.images = stats.images || 0;
  stats.imageFailed = stats.imageFailed || 0;
  stats.pins = stats.pins || 0;
  stats.services = stats.services || 0;
  stats.failedConvs = stats.failedConvs || 0;
  stats.failures = stats.failures || [];
  const roots = [];

  /* 先把所有话题时间定下来（含分支），再写文件 */
  {
    const used = opts._usedTopicTimes || new Set();
    opts._usedTopicTimes = used;
    for (const conv of conversations) assignImportTimes(conv.root, used);
  }

  /* 进度总数：话题 + 月份文件 + 附件（只有选了导出目录才复制） */
  const work = { topics: 0, months: 0, copies: 0 };
  for (const conv of conversations) {
    const w = countWork(conv.root, !!opts.photoDir);
    work.topics += w.topics;
    work.months += w.months;
    work.copies += w.copies;
  }
  opts._work = { done: 0, total: work.topics + work.months + work.copies };

  for (const conv of conversations) {
    try {
      const topicIdMap = new Map();
      collectTopicIdMap(conv.root, topicIdMap);
      processReplyHeaders(conv.root, topicIdMap, null);
      const node = await persistRecursive(parentDir, conv.root, {
        source, sourceId: conv.sourceId,
      }, opts);
      roots.push(node);
    } catch (e) {
      console.error('[import] 对话导入失败:', conv.title, e);
      stats.failedConvs++;
      if (stats.failures.length < 20) {
        stats.failures.push('对话导入失败：' + (conv.title || '未命名') +
          '（' + ((e && e.message) || e) + '）');
      }
    }
  }
  return roots;
}


/* ============================================================
 * 辅助
 * ============================================================ */

export function countEntries(topic) {
  let n = topic.entries.length;
  for (const br of topic.branches) n += countEntries(br);
  return n;
}

/* ============================================================
 * 扁平流：不走消息树，直接收尾成 topic 结构
 * ============================================================ */

/**
 * 把一组扁平 entry 收尾成 topic 结构。
 *
 * 场景：数据源本身就是线性流（Telegram 私聊/频道），
 * 没有树、没有分支、没有 user/assistant 角色。
 *
 * @param {Array} entries  adapter 已经填好 id / text / createdAt /
 *   edited / editedAt / _tzOffset / _replyTo 的 entry 数组。
 *   _replyTo 指向同一数组里的另一个 entry 对象。
 * @param {object} opts
 *   title           {string}
 *   sourceCreatedAt {number}  源 created_at 毫秒；NaN 时用首条
 *   scopeId         {any}     topic 在引用系统里的 key；默认自增
 */
export function finalizeFlatTopic(entries, opts) {
  opts = opts || {};
  const scopeId = opts.scopeId != null ? opts.scopeId : nextScopeId();

  /* 关键：给每个 entry 挂 _scope。
     processReplyHeaders 靠它查 topicIdMap，拿到「被引用 entry
     所属 topic」的引用 ID。不挂的话 _replyTo 会被静默丢弃。 */
  for (const e of entries) {
    if (e._scope == null) e._scope = scopeId;
  }

  /* 先排序再取首条时间，避免输入乱序导致 createdAtMs 错 */
  const sorted = entries.slice().sort((a, b) => a.createdAt - b.createdAt);

  const topic = {
    scopeId,
    title: opts.title || '',
    createdAtMs: (Number.isFinite(opts.sourceCreatedAt) && opts.sourceCreatedAt > 0)
      ? opts.sourceCreatedAt
      : (sorted[0] ? sorted[0].createdAt : 1),
    entries: sorted,
    branches: [],
  };
  normalizeTimestamps(topic);
  if (topic.entries.length) {
    const first = topic.entries[0].createdAt;
    const srcMs = (Number.isFinite(opts.sourceCreatedAt) && opts.sourceCreatedAt > 0)
      ? opts.sourceCreatedAt : 0;
    topic.createdAtMs = (srcMs > 0 && srcMs < first)
      ? srcMs
      : Math.max(1, first - 1);
  }
  freezeWriteStamps(topic);
  return topic;
}

/* ============================================================
 * 导入 UI 流程（原先散在 app.js）
 * ============================================================ */

export function initImportPicker() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,.txt,application/json';
  input.style.display = 'none';
  document.body.appendChild(input);
  return input;
}

/* 一条对话里有多少条记录（只为在选择器里显示个数字）
   注意要连分支一起算：分支会被导入成子话题，只数主路径会少报。 */
function convCount(conv) {
  const root = conv && conv.root;
  return root ? countEntries(root) : 0;
}

/**
 * 用话题选择器挑要导入哪些对话。
 * 解析阶段就知道所有标题，所以这里给的是"外部列表"（这些话题还不在库里）。
 * @returns {Promise<number[]|null>} 选中的下标；取消返回 null
 */
const USER_AGG_SOURCES = new Set(['deepseek', 'claude', 'qwen']);

/* 从所选对话里找出“用户消息最多的主路径”，只取 root.entries，不碰 branches。 */
export function buildUserMessageAggregate(conversations) {
  let best = null;
  let bestCount = 0;
  for (const conv of conversations || []) {
    const users = ((conv && conv.root && conv.root.entries) || [])
      .filter(e => e && e._role === 'user');
    if (users.length > bestCount) {
      best = { conv, users };
      bestCount = users.length;
    }
  }
  if (!best || !bestCount) return null;

  const title = (best.conv.title || '对话') + ' · 用户消息';
  const entries = best.users.map(e => {
    const x = {
      id: uid(),
      text: e.text,
      createdAt: e.createdAt,
      edited: !!e.edited,
      editedAt: e.editedAt || null,
    };
    if (e._tzOffset != null) x._tzOffset = e._tzOffset;
    if (e._rawStamp) x._rawStamp = e._rawStamp;
    if (e._copy && e._copy.length) x._copy = e._copy.map(c => Object.assign({}, c));
    return x;
  });
  const root = finalizeFlatTopic(entries, { title, sourceCreatedAt: NaN });
  return {
    title,
    sourceId: best.conv.sourceId != null ? String(best.conv.sourceId) + ':user' : null,
    sourceCreatedAt: null,
    root,
  };
}


/* ---------- QQ 自动按「私聊 / 群聊」分容器子话题 ---------- */

const QQ_GROUP_TITLE = { private: '私聊', group: '群聊' };

function qqChatKindFromFileName(name) {
  const s = String(name || '').trim();
  if (/^group_/i.test(s)) return 'group';
  if (/^friend_/i.test(s)) return 'private';
  return '';
}

/**
 * 在 parent 下查找或创建同名分类子话题（如「私聊」「群聊」）。
 * 已存在同名子话题时直接复用，避免多次导入生成重复的「私聊 (2)」。
 */
export async function ensureGroupSubtopic(parent, title, opts) {
  opts = opts || {};
  const existing = (parent.children || []).find(c => c && c.title === title);
  if (existing) return { node: existing, created: false };

  const parentDir = dirOf(parent);
  if (!parentDir) throw new Error('目标话题目录不可用');

  const used = opts._usedTopicTimes || new Set();
  opts._usedTopicTimes = used;
  let ms = Date.now();
  while (used.has(ms)) ms++;
  used.add(ms);
  const topicCreatedAt = fmtStamp(ms);

  let dirName = null;
  let dir = null;
  await runStep(opts, async () => {
    dirName = await uniqueName(parentDir, sanitizeName(title));
    dir = await Storage.getDir(parentDir, dirName, { create: true });
    await atomicWriteText(dir, '_话题.json', JSON.stringify({
      createdAt: topicCreatedAt,
      source: opts.source || 'qq',
      sourceId: null,
      intro: '',
    }, null, 2));
  });
  if (!dir) throw new Error('创建分类话题目录失败：' + title);

  const node = {
    id: uid(),
    title: dirName,
    _name: dirName,
    _dir: dir,
    topicId: topicCreatedAt,
    source: opts.source || 'qq',
    sourceId: null,
    intro: '',
    owner: null,
    entries: [],
    children: [],
    pinned: [],
    folds: [],
    _hasOldFile: false,
    _entryFiles: [],
    _loadedFiles: new Set(),
    _allLoaded: true,
    _metaLoaded: true,
    _lastAccessAt: Date.now(),
    _loadErrors: new Set(),
    silent: false,
    _entriesLoaded: true,
  };
  parent.children.push(node);
  if (opts.stats) opts.stats.topics = (opts.stats.topics || 0) + 1;
  return { node, created: true };
}

/**
 * 按需把一批已解析的对话分别写入目标父话题，或按 chatKind 归入「私聊」「群聊」子话题。
 */
export async function importConversationsIntoParent(parent, conversations, importFn, opts) {
  opts = opts || {};
  const touchedParents = opts.touchedParents instanceof Set ? opts.touchedParents : new Set();
  const createdAll = [];

  if (!opts.groupByQQKind) {
    const created = await importFn(dirOf(parent), conversations, null, {
      photoDir: opts.photoDir,
      step: opts.step,
      stats: opts.stats,
      _usedTopicTimes: opts._usedTopicTimes,
    });
    for (const n of created) {
      parent.children.push(n);
      createdAll.push(n);
    }
    touchedParents.add(parent);
    return createdAll;
  }

  const buckets = new Map([['private', []], ['group', []], ['', []]]);
  for (const conv of conversations) {
    const k = (conv && (conv.chatKind === 'private' || conv.chatKind === 'group')) ? conv.chatKind : '';
    buckets.get(k).push(conv);
  }

  for (const [kind, list] of buckets) {
    if (!list.length) continue;
    let target = parent;
    if (kind && QQ_GROUP_TITLE[kind]) {
      const res = await ensureGroupSubtopic(parent, QQ_GROUP_TITLE[kind], {
        step: opts.step,
        stats: opts.stats,
        _usedTopicTimes: opts._usedTopicTimes,
        source: 'qq',
      });
      target = res.node;
      touchedParents.add(parent);
    }
    const created = await importFn(dirOf(target), list, null, {
      photoDir: opts.photoDir,
      step: opts.step,
      stats: opts.stats,
      _usedTopicTimes: opts._usedTopicTimes,
    });
    for (const n of created) {
      target.children.push(n);
      createdAll.push(n);
    }
    touchedParents.add(target);
  }
  return createdAll;
}

function pickConversations(openTopicPicker, conversations, source) {
  return new Promise(resolve => {
    let settled = false;
    const done = v => { if (!settled) { settled = true; resolve(v); } };
    const canAggregate = USER_AGG_SOURCES.has(source);
    const isQQ = source === 'qq';

    const items = conversations.map((c, i) => {
      const kindLabel = isQQ && c && c.chatKind && QQ_GROUP_TITLE[c.chatKind]
        ? QQ_GROUP_TITLE[c.chatKind] + ' · ' : '';
      return {
        id: String(i),
        title: c && c.title ? c.title : '未命名',
        subtitle: kindLabel + convCount(c) + ' 条',
      };
    });

    const md = openTopicPicker({
      mode: 'multi',
      search: true,
      title: '要导入哪些话题？',
      hint: '文件里有 ' + conversations.length + ' 个话题，只导入勾选的（可搜索标题）。',
      okText: '导入选中',
      items,
      preselect: items.map(it => it.id),
      optionLabel: canAggregate
        ? '同时抽取用户消息（另建一个聚合话题）'
        : (isQQ ? '自动分为「私聊」和「群聊」两个子话题' : ''),
      optionHint: canAggregate
        ? '完整对话仍会正常导入；另外生成一个只含最长主路径用户消息的话题。'
        : (isQQ ? '按聊天类型归类到目标话题下的「私聊」/「群聊」（已有同名子话题则直接复用）。' : ''),
      optionChecked: isQQ,
      onPickMulti: (ids, optionVal) => done({
        indices: ids.map(Number),
        aggregate: canAggregate ? !!optionVal : false,
        groupByQQKind: isQQ ? !!optionVal : false,
      }),
    });

    /* 取消 / Esc 关掉模态时也要 resolve，否则流程会挂住 */
    const root = (typeof document !== 'undefined') ? document.getElementById('modalRoot') : null;
    if (root && md && typeof MutationObserver === 'function') {
      const obs = new MutationObserver(() => {
        if (!md.isConnected) { obs.disconnect(); done(null); }
      });
      obs.observe(root, { childList: true, subtree: true });
    }
  });
}


async function showImportConfirmDialog(source, count, ui, fixedPhotoDir, extraOpts) {
  let photoDir = fixedPhotoDir || null;
  const askQQGroup = !!(extraOpts && extraOpts.askQQGroup);
  let groupByQQKind = askQQGroup ? (extraOpts.defaultQQGroup !== false) : false;
  for (;;) {
    const res = await new Promise(resolve => {
      let confirmed = false;
      let pickAndroid = false;

      const sourceName = {
        deepseek: 'DeepSeek', claude: 'Claude', qwen: '千问', telegram: 'Telegram', qq: 'QQ',
      }[source] || source;

      const qqGroupHtml = askQQGroup
        ? `<label class="picker-option" style="margin:10px 0 4px;">
             <input type="checkbox" id="qqGroupOpt"${groupByQQKind ? ' checked' : ''}>
             <span>自动分为「私聊」和「群聊」两个子话题<small>按聊天类型归类到目标话题下的「私聊」/「群聊」（已有同名子话题则直接复用）。</small></span>
           </label>`
        : '';

      const md = ui.openModal(
        `<h3>确认导入</h3>
         <p class="sub">检测到 <b>${sourceName}</b> 导出格式。<br>包含 <b>${count}</b> 个话题。</p>
         <div style="margin:14px 0; padding:12px; background:var(--paper); border-radius:8px;">
           <p style="font-size:12.5px; margin-bottom:8px; color:var(--ink2);">如果导出包含图片/文件，请选择导出根目录（DeepSeek 是包含 chat_sessions 的那一层；Telegram 是包含 photos 的那一层）：</p>
           <div style="display:flex; align-items:center; gap:10px;">
             <button type="button" class="m-btn ghost" id="pickPhotoBtn" style="padding:6px 12px; font-size:12px; flex:none;">选择导出目录</button>
             <span id="photoStatus" style="font-size:12px; color:var(--ink3); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">未选择（仅保留文字与路径）</span>
           </div>
         </div>${qqGroupHtml}
         <div class="modal-btns">
           <button class="m-btn ghost" data-close>取消</button>
           <button class="m-btn" data-ok style="background:var(--accent);color:#F5F1E4">下一步</button>
         </div>`,
        () => resolve({ ok: confirmed, pickAndroid, photoDir, groupByQQKind })
      );

      const qqChk = md && md.querySelector('#qqGroupOpt');
      if (qqChk) qqChk.addEventListener('change', () => { groupByQQKind = !!qqChk.checked; });

      if (photoDir) {
        const st = md.querySelector('#photoStatus');
        if (st) {
          st.textContent = typeof photoDir === 'string'
            ? (photoDir.split(/[\\\/]/).pop() || photoDir)
            : (photoDir.name || '已选择导出目录');
        }
      }

      md.querySelector('#pickPhotoBtn').addEventListener('click', async () => {
        try {
          if (PLATFORM.isAndroid) {
            pickAndroid = true;
            ui.closeModal();
            return;
          }
          if (PLATFORM.isTauri) {
            const dir = await invoke('plugin:dialog|open', {
              options: { directory: true, multiple: false, title: '选择导出根目录' },
            });
            if (dir) {
              photoDir = dir;
              md.querySelector('#photoStatus').textContent = dir.split(/[\\\/]/).pop() || dir;
            }
          } else {
            const dir = await window.showDirectoryPicker({ mode: 'read' });
            if (dir) {
              photoDir = dir;
              md.querySelector('#photoStatus').textContent = dir.name;
            }
          }
        } catch (e) {
          if (e.name !== 'AbortError') ui.toast('选择文件夹失败：' + (e.message || e));
        }
      });

      md.querySelector('[data-close]').addEventListener('click', ui.closeModal);
      md.querySelector('[data-ok]').addEventListener('click', () => {
        confirmed = true;
        ui.closeModal();
      });
    });

    if (res.pickAndroid) {
      try {
        const { pickDirectory } = await import('./picker.js');
        const dir = await pickDirectory({ title: '选择导出根目录' });
        if (dir) photoDir = dir;
      } catch (e) {
        ui.toast('选择文件夹失败：' + ((e && e.message) || e));
      }
      continue;
    }
    return { ok: res.ok, photoDir: res.photoDir, groupByQQKind: !!res.groupByQQKind };
  }
}

/**
 * 导入失败时，把错误详情写到所选父话题目录，方便事后排查。
 * 文件名以 _ 开头，loader 不会把它当记录/月份文件。
 */
export async function writeImportFailureReport(parent, err, meta, deps) {
  deps = deps || {};
  const toast = deps.toast || (await import('./ui.js')).toast;
  const enqueue = deps.enqueue || (await import('./writer.js')).enqueue;
  const pdir = dirOf(parent);
  if (!pdir) {
    toast('导入失败，且目标目录不可用，错误日志未写入');
    return;
  }
  const now = Date.now();
  const name = '_导入失败-' + localIdFromMs(now) + '.md';
  const parentPath = pathTitles(parent) || '根目录';
  const detail = String((err && err.stack) || (err && err.message) || err || '未知错误')
    .replace(/```/g, "'''");
  const body = [
    '# 导入失败 · ' + fmtStamp(now),
    '',
    '- 时间：' + fmtStamp(now),
    '- 来源：' + (meta.source || '未知'),
    '- 文件：' + (meta.fileName || '未知'),
    '- 识别到的对话数：' + (meta.count || 0),
    '- 目标父话题：' + parentPath,
    '',
    '## 错误详情',
    '',
    '```text',
    detail,
    '```',
    '',
  ].join('\n');

  const r = await enqueue(() => atomicWriteText(pdir, name, body));
  if (r.ok) toast('已把错误详情写入：' + name);
  else toast('错误详情写入失败：' + ((r.err && r.err.message) || r.err));
}

/**
 * 核心导入流程。
 * @param {File} file
 * @param {{attempts: Array, renderAll: Function, select: Function}} deps
 */
/* 让浏览器有机会把"操作进行中"画到小灯上，再执行会阻塞主线程的解析 */
function nextFrame() {
  return new Promise(resolve => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });
}

/* 导入结束后的详情对话框。比一句 toast 多显示图片/置顶/服务消息与失败项。 */
function showImportSummary(ui, stats, meta) {
  const s = stats || {};
  const rows = [
    ['话题', (s.topics || 0) + ' 个'],
    ['记录', (s.entries || 0) + ' 条'],
    ['系统消息', (s.services || 0) + ' 条'],
    ['置顶', (s.pins || 0) + ' 条'],
  ];
  if (meta && meta.photoDir) {
    rows.push(['图片', (s.images || 0) + ' 张' +
      (s.imageFailed ? '（失败 ' + s.imageFailed + ' 张）' : '')]);
  } else {
    rows.push(['图片', '未选择导出目录，未复制']);
  }
  if (s.failedConvs) rows.push(['失败对话', s.failedConvs + ' 个']);

  const fails = Array.isArray(s.failures) ? s.failures : [];
  const list = fails.length
    ? '<div style="margin-top:10px;font-size:12.5px;line-height:1.7;color:var(--ink2)">' +
        '<b>失败 / 警告</b><br>' +
        fails.slice(0, 12).map(x => '· ' + esc(x)).join('<br>') +
      '</div>'
    : '<div style="margin-top:10px;font-size:12.5px;color:var(--ink3)">没有失败项</div>';

  const html =
    '<h3>导入完成</h3>' +
    '<div class="sub">来源：' + esc(meta && meta.source ? String(meta.source) : '未知') + '</div>' +
    '<div style="margin-top:12px;font-size:13px;line-height:1.9">' +
      rows.map(([k, v]) => '<div>' + esc(k) + '：' + esc(v) + '</div>').join('') +
    '</div>' + list +
    '<div class="modal-btns"><button class="m-btn" data-ok ' +
      'style="background:var(--accent);color:#F5F1E4">知道了</button></div>';

  const md = ui.openModal(html, null);
  const btn = md && md.querySelector('[data-ok]');
  if (btn) btn.addEventListener('click', () => ui.closeModal());
}

async function runIndexedImport({ root, selected, parseFn, importFn, ui,
  openMovePicker, enqueue, beginBusy, endBusy, setBusyLabel,
  renderAll, select, parseInfo, file,
  source = 'deepseek', label = '会话', loader = loadIndexSessions, batchSize = 5,
  aggregateUsers = false, groupByQQKind = false }) {
  const confirmed = await showImportConfirmDialog(source, selected.length, ui, root);
  if (!confirmed.ok) return;
  const photoDir = confirmed.photoDir || null;

  const hint = '把 ' + selected.length + ' 个' + label + '导入到哪个话题下？';
  openMovePicker(hint, [], async (parentId) => {
    const parent = findNode(parentId);
    if (!parent) { ui.toast('找不到目标话题'); return; }

    const stats = {
      topics: 0, entries: 0, images: 0, imageFailed: 0,
      pins: 0, services: 0, failedConvs: 0, failures: [],
    };
    const nodes = [];
    const touchedParents = new Set([parent]);
    const usedTopicTimes = new Set();
    let aggregateBest = null;
    let success = false;
    let failure = null;

    beginBusy('正在分批读取' + label);
    try {
      const BATCH = Math.max(1, batchSize);
      for (let i = 0; i < selected.length; i += BATCH) {
        const batch = selected.slice(i, i + BATCH);
        setBusyLabel('正在读取' + label + ' ' + (i + 1) + '/' + selected.length);
        const loaded = await loader(root, batch, parseFn);
        if (loaded.failures.length) parseInfo.indexFailures.push(...loaded.failures);
        if (!loaded.convs.length) continue;
        if (aggregateUsers) {
          const candidate = buildUserMessageAggregate(loaded.convs);
          if (candidate && (!aggregateBest ||
              candidate.root.entries.length > aggregateBest.root.entries.length)) {
            aggregateBest = candidate;
          }
        }

        setBusyLabel('正在导入' + label + ' ' + (i + 1) + '/' + selected.length);
        /* 一批一批调用 importAsTopics：它的 step 仍然是 enqueue，
           所以其他保存/编辑任务可以在批次之间和内部穿插执行。 */
        const created = await importConversationsIntoParent(parent, loaded.convs, importFn, {
          groupByQQKind,
          photoDir,
          step: fn => enqueue(fn),
          stats,
          _usedTopicTimes: usedTopicTimes,
          touchedParents,
        });
        for (const n of created) nodes.push(n);
        await new Promise(r => setTimeout(r, 0));
      }

      if (aggregateUsers) {
        if (aggregateBest) {
          try {
            const extra = await importFn(dirOf(parent), [aggregateBest], null, {
              photoDir,
              step: fn => enqueue(fn),
              stats,
              _usedTopicTimes: usedTopicTimes,
            });
            for (const n of extra) { parent.children.push(n); nodes.push(n); }
          } catch (e) {
            console.error('[import-index] 用户消息聚合失败', e);
            stats.failures.push('用户消息聚合失败：' + ((e && e.message) || e));
          }
        } else {
          stats.failures.push('所选会话没有用户消息，未生成聚合话题');
        }
      }
      for (const pNode of touchedParents) {
        const orderRes = await enqueue(() => writeOrder(pNode));
        if (!orderRes.ok) throw (orderRes.err || new Error('写入顺序文件失败'));
      }
      if (!nodes.length) {
        const detail = (parseInfo.indexFailures || []).slice(0, 3).join('；');
        throw new Error('选中的会话没有可导入内容' + (detail ? '：' + detail : ''));
      }
      success = true;
    } catch (e) {
      failure = e;
      console.error('[import-index]', e);
    } finally {
      /* 整批导入（含聚合话题）全部落内存后只重建一次索引，避免 O(N²) 卡顿，
         同时确保部分导入后抛错时已挂载节点也能被正确索引。 */
      if (nodes.length) {
        Store.rebuildIndex();
        resetMeta();
      }
      endBusy();
    }

    if (!success) {
      ui.toast('批量导入失败：' + ((failure && failure.message) || failure || '没有可导入内容'));
      if (failure) {
        await writeImportFailureReport(parent, failure, {
          source,
          fileName: file && file.name,
          count: selected.length,
        }, { toast: ui.toast, enqueue });
      }
      return;
    }

    for (const f of parseInfo.indexFailures) {
      if (stats.failures.length < 40) stats.failures.push(f);
    }
    renderAll();
    if (nodes[0]) select(nodes[0].id);
    showImportSummary(ui, stats, { source, photoDir });
  });
}

function detectDeepSeekIndex(text) {
  try {
    const v = JSON.parse(text);
    if (!Array.isArray(v) || !v.length) return null;
    if (!v.every(x => x && typeof x === 'object' && x.id && 'message_count' in x)) return null;
    return v;
  } catch (e) { return null; }
}

async function pickImportRoot(ui, opts) {
  opts = opts || {};
  const title = opts.title || '选择导出目录';
  const hint = opts.hint || '请选择导出根目录。';
  const nativeTitle = opts.nativeTitle || title;
  if (PLATFORM.isAndroid) {
    try {
      const { pickDirectory } = await import('./picker.js');
      return await pickDirectory({ title: nativeTitle });
    } catch (e) {
      ui.toast('选择目录失败：' + ((e && e.message) || e));
      return null;
    }
  }
  return new Promise(resolve => {
    let settled = false;
    let root = null;
    const finish = v => {
      if (settled) return;
      settled = true;
      resolve(v);
    };

    const md = ui.openModal(
      '<h3>' + esc(title) + '</h3>' +
      '<p class="sub">' + esc(hint) + '</p>' +
      '<div class="modal-btns">' +
        '<button class="m-btn ghost" data-close>取消</button>' +
        '<button class="m-btn" data-pick-root style="background:var(--accent);color:#F5F1E4">' +
          esc(opts.buttonText || '选择目录') + '</button>' +
      '</div>',
      () => finish(root)
    );
    if (!md) { finish(null); return; }

    md.querySelector('[data-close]').addEventListener('click', () => ui.closeModal());
    md.querySelector('[data-pick-root]').addEventListener('click', async () => {
      try {
        let dir = null;
        if (PLATFORM.isTauri) {
          dir = await invoke('plugin:dialog|open', {
            options: { directory: true, multiple: false, title: nativeTitle },
          });
        } else if (typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function') {
          /* 必须直接在按钮点击事件里调用；经过 await 之后浏览器会丢失用户手势。 */
          dir = await window.showDirectoryPicker({ mode: 'read' });
        } else {
          ui.toast('当前浏览器不支持选择目录');
          return;
        }
        if (dir) {
          root = dir;
          ui.closeModal();
        }
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        ui.toast('选择目录失败：' + ((e && e.message) || e));
      }
    });
  });
}


function pickIndexEntries(openTopicPicker, entries, opts) {
  opts = opts || {};
  return new Promise(resolve => {
    let settled = false;
    const done = v => { if (!settled) { settled = true; resolve(v); } };
    const items = entries.map((x, i) => ({
      id: String(i),
      title: x.title || '未命名',
      subtitle: x.subtitle || ((x.message_count || 0) + ' 条' +
        (x.updated_at ? ' · ' + String(x.updated_at).slice(0, 10) : '')),
    }));
    const md = openTopicPicker({
      mode: 'multi',
      search: true,
      title: opts.title || '选择要导入的 DeepSeek 会话',
      hint: opts.hint || ('索引中有 ' + entries.length + ' 个会话，只导入勾选的。'),
      okText: opts.okText || '导入选中',
      items,
      preselect: [],
      optionLabel: opts.optionLabel || '',
      optionHint: opts.optionHint || '',
      optionChecked: !!opts.optionChecked,
      onPickMulti: (ids, optVal) => done({
        indices: ids.map(Number),
        aggregate: !!optVal,
        option: !!optVal,
      }),
    });
    const root = typeof document !== 'undefined' ? document.getElementById('modalRoot') : null;
    if (root && md && typeof MutationObserver === 'function') {
      const obs = new MutationObserver(() => {
        if (!md.isConnected) { obs.disconnect(); done(null); }
      });
      obs.observe(root, { childList: true, subtree: true });
    }
  });
}


async function loadIndexSessions(root, entries, parseFn) {
  const convs = [];
  const failures = [];
  for (const entry of entries) {
    const id = String(entry.id);
    if (!isSafeSingleSegment(id)) {
      failures.push('非法会话 ID：' + (entry.title || id));
      continue;
    }
    let text = null;
    for (const rel of ['chat_sessions/' + id + '.json', id + '.json']) {
      try {
        const fh = await resolveFile(root, rel);
        text = await (await fh.getFile()).text();
        break;
      } catch (e) { /* try next */ }
    }
    if (text == null) {
      failures.push('找不到会话文件：' + (entry.title || id));
      continue;
    }
    try {
      const parsed = parseFn(text);
      if (parsed && parsed.length) convs.push(...parsed);
      else failures.push('没有可导入内容：' + (entry.title || id));
    } catch (e) {
      failures.push('解析失败：' + (entry.title || id) + '（' + ((e && e.message) || e) + '）');
    }
  }
  return { convs, failures };
}
async function filterAvailableIndexSessions(root, entries, ui) {
  let list = null;
  try {
    const dir = await Storage.getDir(root, 'chat_sessions');
    list = await Storage.listEntries(dir);
  } catch (e) {}
  if (!list) {
    try { list = await Storage.listEntries(root); } catch (e) {}
  }
  if (!list) return entries;

  const files = new Set(list
    .filter(it => it && it.kind !== 'directory' && /\.json$/i.test(it.name || ''))
    .map(it => it.name));
  const present = entries.filter(e => files.has(String(e.id) + '.json'));
  if (present.length && present.length < entries.length) {
    ui.toast('已跳过 ' + (entries.length - present.length) +
      ' 个索引中找不到文件的会话');
  }
  return present.length ? present : entries;
}


function qqIndexOfFile(name) {
  const base = String(name || '').replace(/\.json$/i, '');
  const m = /^(friend|group)_(.*)_(\d+)_(\d{8})_(\d{6,})$/i.exec(base);
  const kind = m ? m[1].toLowerCase() : '';
  const chatKind = kind === 'group' ? 'group' : kind === 'friend' ? 'private' : '';
  const title = m && m[2] ? m[2] : base;
  const ymd = m ? m[4] : '';
  const date = ymd ? ymd.slice(0, 4) + '-' + ymd.slice(4, 6) + '-' + ymd.slice(6, 8) : '';
  const typeLabel = chatKind === 'group' ? '群聊' : chatKind === 'private' ? '私聊' : '';
  return {
    id: name,
    fileName: name,
    chatKind,
    title,
    message_count: 0,
    updated_at: date,
    subtitle: [typeLabel, date].filter(Boolean).join(' · '),
  };
}

async function buildQQDirectoryIndex(root, setBusyLabel) {
  const list = await Storage.listEntries(root);
  const files = (list || []).filter(it => it && it.kind !== 'directory' && /\.json$/i.test(it.name || ''));
  if (setBusyLabel) setBusyLabel('正在读取 QQ 文件列表');
  const out = files.map(it => qqIndexOfFile(it.name));
  out.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  return { entries: out, failures: [] };
}


async function loadQQBatch(root, entries, parseFn) {
  const convs = [];
  const failures = [];
  for (let i = 0; i < entries.length; i++) {
    if (i > 0 && i % 5 === 0) await new Promise(r => setTimeout(r, 0));
    const entry = entries[i];
    const fname = entry.fileName || entry.id;
    if (!isSafeSingleSegment(fname)) {
      failures.push('非法文件名：' + (entry.title || fname));
      continue;
    }
    let text;
    try { text = await Storage.readText(root, fname); }
    catch (e) {
      failures.push('读取失败：' + (entry.title || entry.fileName || entry.id));
      continue;
    }
    try {
      const parsed = parseFn(text);
      if (parsed && parsed.length) {
        for (const c of parsed) {
          if (c && !c.chatKind && entry.chatKind) c.chatKind = entry.chatKind;
        }
        convs.push(...parsed);
      }
      else failures.push('没有可导入内容：' + (entry.title || entry.fileName || entry.id));
    } catch (e) {
      failures.push('解析失败：' + (entry.title || entry.fileName || entry.id) +
        '（' + ((e && e.message) || e) + '）');
    }
  }
  return { convs, failures };
}

export async function runQQDirectoryImport(deps) {
  deps = deps || {};
  const parseFn = deps.parseFn;
  const importFn = deps.importFn;
  if (!parseFn || !importFn) return;
  const renderAll = deps.renderAll || (() => {});
  const select = deps.select || (() => {});
  const ui = await import('./ui.js');
  const { openTopicPicker } = await import('./ui-topicPicker.js');
  const { enqueue, beginBusy, endBusy, setBusyLabel } = await import('./writer.js');

  const root = await pickImportRoot(ui, {
    title: '选择 QQ 导出目录',
    hint: '请选择包含大量 QQChatExporter JSON 的目录。目录里的 .json 会被扫描成可选择的聊天列表。',
    nativeTitle: '选择 QQ 导出目录',
    buttonText: '选择目录',
  });
  if (!root) { ui.toast('已取消选择 QQ 导出目录'); return; }

  beginBusy('正在扫描 QQ 导出目录');
  let index;
  try {
    index = await buildQQDirectoryIndex(root, setBusyLabel);
  } catch (e) {
    console.error('[import-qq-dir]', e);
    ui.toast('扫描 QQ 目录失败：' + ((e && e.message) || e));
    return;
  } finally {
    endBusy();
  }
  if (!index.entries.length) {
    ui.toast('目录里没有可导入的 QQ JSON');
    return;
  }

  const picked = await pickIndexEntries(openTopicPicker, index.entries, {
    title: '选择要导入的 QQ 聊天',
    hint: '目录中有 ' + index.entries.length + ' 个聊天文件，只导入勾选的。',
    okText: '导入选中',
    optionLabel: '自动分为「私聊」和「群聊」两个子话题',
    optionHint: '按聊天类型归类到目标话题下的「私聊」/「群聊」（已有同名子话题则直接复用）。',
    optionChecked: true,
  });
  if (picked === null) { ui.toast('已取消导入'); return; }
  if (!picked.indices.length) { ui.toast('没有选中任何聊天'); return; }
  const selected = picked.indices.map(i => index.entries[i]).filter(Boolean);
  const groupByQQKind = !!picked.option;

  const parseInfo = {
    skippedEmptyConversations: 0,
    skippedEmptyMessages: 0,
    missingParents: 0,
    missingFileNames: 0,
    indexFailures: index.failures.slice(),
  };
  await runIndexedImport({
    root, selected, parseFn, importFn, ui,
    openMovePicker: (await import('./ui-topicPicker.js')).openMovePicker,
    enqueue, beginBusy, endBusy, setBusyLabel,
    renderAll, select, parseInfo, file: null,
    source: 'qq', label: '聊天', loader: loadQQBatch, batchSize: 1,
    groupByQQKind,
  });
}


/* 基于文件头部特征把最可能的适配器排到最前面，避免大文件被连续 JSON.parse 5-6 遍 */
function orderAttemptsByHint(text, attempts) {
  const head = String(text || '').slice(0, 64 * 1024);
  let prefer = null;
  if (/"chat_messages"\s*:/.test(head)) prefer = 'claude';
  else if (/"chat"\s*:\s*\{[\s\S]{0,4000}"history"\s*:/.test(head)) prefer = 'qwen';
  else if (/"chats"\s*:\s*\{[\s\S]{0,2000}"list"\s*:\s*\[/.test(head) ||
    /"type"\s*:\s*"(personal_chat|private_group|private_supergroup|public_supergroup|private_channel|public_channel|bot_chat)"/.test(head)) {
    prefer = 'telegram';
  } else if (/"chatInfo"\s*:/.test(head) || (/"metadata"\s*:/.test(head) && /"messages"\s*:/.test(head))) {
    prefer = 'qq';
  } else if (/"mapping"\s*:/.test(head) || /"fragments"\s*:/.test(head)) {
    prefer = 'deepseek';
  }
  if (!prefer) return attempts;
  const hit = attempts.filter(a => a[0] === prefer);
  const rest = attempts.filter(a => a[0] !== prefer);
  return [...hit, ...rest];
}

export async function runImportFile(file, deps) {
  deps = deps || {};
  const attempts = deps.attempts || [];
  const renderAll = deps.renderAll || (() => {});
  const select = deps.select || (() => {});
  const ui = await import('./ui.js');
  const { openMovePicker } = await import('./ui-topicPicker.js');
  const { enqueue, beginBusy, endBusy, setBusyLabel } = await import('./writer.js');

  /* ★ 读文件 + 解析可能很慢（大导出几十 MB）。先点亮小灯并让出一帧，
     否则用户看到的是"点了导入但完全没反应"。 */
  let conversations = null, source = '', importFn = null, aggregateUsers = false, groupByQQKind = false;
  let indexedEntries = null, fixedRoot = null, indexedMode = false;
  const parseInfo = {
    skippedEmptyConversations: 0,
    skippedEmptyMessages: 0,
    missingParents: 0,
    missingFileNames: 0,
    indexFailures: [],
  };
  beginBusy('正在解析聊天记录');
  try {
    await nextFrame();

    /* Telegram 导出通常是最大的文件：先用 64KB 头判断格式，
       命中就直接流式解析，不再把整个文件读成字符串 + JSON 树。 */
    let head = '';
    if (file && typeof file.slice === 'function') {
      try { head = await file.slice(0, 64 * 1024).text(); } catch (e) {}
    }
    const looksTg = /^\s*\{/.test(String(head).replace(/^\uFEFF/, '')) &&
      /"messages"\s*:\s*\[/.test(head) &&
      /"type"\s*:\s*"(personal_chat|private_group|private_supergroup|public_supergroup|private_channel|public_channel|bot_chat)"/.test(head) &&
      !/"chats"\s*:\s*\{/.test(head) &&        /* 全账户导出走整文件解析 */
      !/"mapping"\s*:/.test(head) &&           /* DeepSeek */
      !/"chat_messages"\s*:/.test(head);       /* Claude */
    const tg = looksTg
      ? attempts.find(a => typeof a[3] === 'function')
      : null;

    if (tg) {
      try {
        conversations = await tg[3](file, n =>
          setBusyLabel('正在解析聊天记录… ' + n.toLocaleString() + ' 条'));
        source = tg[0];
        importFn = tg[2];
      } catch (e) {
        conversations = null;          /* 流式失败再退回整文件解析 */
      }
    }

    if (!conversations) {
      setBusyLabel('正在读取聊天记录');
      const text = await file.text();
      await nextFrame();
      setBusyLabel('正在解析聊天记录');
      const trimmedHead = text.slice(0, 64 * 1024).trimStart();
      if (trimmedHead.startsWith('[') && /"message_count"\s*:/.test(trimmedHead)) {
        indexedEntries = detectDeepSeekIndex(text);
      }
      if (!indexedEntries) {
        const ordered = orderAttemptsByHint(text, attempts);
        /* 仅在同步格式试探循环期间静音 console.warn，不跨 await 污染全局日志 */
        const _warn = console.warn;
        console.warn = () => {};
        try {
          for (const [src, parseFn, imp] of ordered) {
            try {
              conversations = parseFn(text, parseInfo);
              source = src;
              importFn = imp;
              break;
            } catch (e) {}
          }
        } finally {
          console.warn = _warn;
        }
      }
    }
  } finally {
    endBusy();
  }

  if (indexedEntries) {
    try {
      const root = await pickImportRoot(ui);
      if (!root) { ui.toast('已取消选择导出目录'); return; }
      indexedEntries = await filterAvailableIndexSessions(root, indexedEntries, ui);
      if (!indexedEntries.length) { ui.toast('索引里的会话文件都不存在'); return; }
      const { openTopicPicker } = await import('./ui-topicPicker.js');
      const picked = await pickIndexEntries(openTopicPicker, indexedEntries, {
        title: '选择要导入的 DeepSeek 会话',
        hint: '索引中有 ' + indexedEntries.length + ' 个会话，只导入勾选的。',
        optionLabel: '同时抽取用户消息（另建一个聚合话题）',
        optionHint: '完整会话仍会正常导入；另外生成一个只含最长主路径用户消息的话题。',
      });
      if (picked === null) { ui.toast('已取消导入'); return; }
      if (!picked.indices.length) { ui.toast('没有选中任何会话'); return; }
      const selected = picked.indices.map(i => indexedEntries[i]).filter(Boolean);
      const aggregateUsers = picked.aggregate;
      const ds = attempts.find(a => a[0] === 'deepseek');
      if (!ds) { ui.toast('缺少 DeepSeek 解析器'); return; }
      await runIndexedImport({
        root, selected, parseFn: ds[1], importFn: ds[2], ui,
        aggregateUsers,
        openMovePicker, enqueue, beginBusy, endBusy, setBusyLabel,
        renderAll, select, parseInfo, file,
      });
      return;
    } catch (e) {
      console.error('[import-index]', e);
      ui.toast('批量导入失败：' + ((e && e.message) || e || '没有可导入内容'));
      return;
    }
  }
  if (!conversations || !conversations.length) {
    ui.toast(indexedEntries ? '选中的会话没有可导入内容' : '无法识别的文件格式');
    return;
  }

  /* QQ 单文件导入若 JSON 缺失 chatInfo.type，回退用文件名前缀（friend_ / group_）补齐类型 */
  if (source === 'qq' && file && file.name) {
    const fallbackKind = qqChatKindFromFileName(file.name);
    if (fallbackKind) {
      for (const c of conversations) {
        if (c && !c.chatKind) c.chatKind = fallbackKind;
      }
    }
  }

  /* ★ 一个文件里通常有多个对话：先让用户按标题挑要导入哪些。
     这些话题还没进库，所以用"外部列表"模式 + 搜索，不走话题树。 */
  let askedQQGroup = false;
  if (!indexedMode && (conversations.length > 1 || USER_AGG_SOURCES.has(source))) {
    const { openTopicPicker } = await import('./ui-topicPicker.js');
    const picked = await pickConversations(openTopicPicker, conversations, source);
    if (picked === null) { ui.toast('已取消导入'); return; }
    if (!picked.indices.length) { ui.toast('没有选中任何话题'); return; }
    conversations = picked.indices.map(i => conversations[i]);
    aggregateUsers = picked.aggregate;
    if (source === 'qq') {
      groupByQQKind = !!picked.groupByQQKind;
      askedQQGroup = true;
    }
  }

  const hasQQKind = source === 'qq' && conversations.some(c => c && (c.chatKind === 'private' || c.chatKind === 'group'));
  const confirmRes = await showImportConfirmDialog(source, conversations.length, ui, fixedRoot, {
    askQQGroup: source === 'qq' && !askedQQGroup && hasQQKind,
    defaultQQGroup: true,
  });
  const { ok, photoDir } = confirmRes;
  if (!ok) return;
  if (source === 'qq' && !askedQQGroup && hasQQKind) {
    groupByQQKind = !!confirmRes.groupByQQKind;
  }

  const hint = conversations.length === 1
    ? '把「' + conversations[0].title + '」导入到哪个话题下？'
    : '把 ' + conversations.length + ' 个对话导入到哪个话题下？';

  openMovePicker(hint, [], async (parentId) => {
    const parent = findNode(parentId);
    if (!parent) { ui.toast('找不到目标话题'); return; }
    try {
      const nodes = [];
      const step = fn => enqueue(fn);
      const usedTopicTimes = new Set();
      const stats = {
        topics: 0, entries: 0, images: 0, imageFailed: 0,
        pins: 0, services: 0, failedConvs: 0, failures: [],
      };
      if (parseInfo.skippedEmptyConversations) {
        stats.failures.push('跳过 ' + parseInfo.skippedEmptyConversations +
          ' 个没有正文的对话');
      }
      if (parseInfo.skippedEmptyMessages) {
        stats.failures.push('有 ' + parseInfo.skippedEmptyMessages +
          ' 条消息没有正文，已跳过');
      }
      if (parseInfo.missingParents) {
        stats.failures.push('有 ' + parseInfo.missingParents +
          ' 条消息的父消息缺失，已按时间顺序线性化');
      }
      for (const f of (parseInfo.indexFailures || [])) stats.failures.push(f);
      if (parseInfo.missingFileNames) {
        stats.failures.push('有 ' + parseInfo.missingFileNames +
          ' 个 Claude 附件只有 file_uuid/无名，仅保留占位名');
      }

      /* 导入的每一步（30 张图 / 一个月文件 / 一个话题）单独入队，
         中间可以插入用户的保存、编辑等任务。 */
      beginBusy('正在导入聊天记录');
      try {
        const touchedParents = new Set([parent]);
        const created = await importConversationsIntoParent(parent, conversations, importFn, {
          groupByQQKind,
          photoDir,
          step,
          stats,
          _usedTopicTimes: usedTopicTimes,
          touchedParents,
        });
        for (const n of created) nodes.push(n);
        if (aggregateUsers) {
          const agg = buildUserMessageAggregate(conversations);
          if (agg) {
            try {
              const extra = await importFn(dirOf(parent), [agg], null, {
                photoDir, step, stats, _usedTopicTimes: usedTopicTimes,
              });
              for (const n of extra) { parent.children.push(n); nodes.push(n); }
            } catch (e) {
              console.error('[import] 用户消息聚合失败', e);
              stats.failures.push('用户消息聚合失败：' + ((e && e.message) || e));
            }
          } else {
            stats.failures.push('所选主话题没有用户消息，未生成聚合话题');
          }
        }
        for (const pNode of touchedParents) {
          const orderRes = await enqueue(() => writeOrder(pNode));
          if (!orderRes.ok) throw (orderRes.err || new Error('写入顺序文件失败'));
        }
      } finally {
        if (nodes.length) {
          Store.rebuildIndex();
          resetMeta();
        }
        endBusy();
      }
      if (!nodes.length) throw new Error('导入任务完成，但没有任何话题被写入（详见控制台）');

      renderAll();
      if (nodes[0]) select(nodes[0].id);
      showImportSummary(ui, stats, { source, photoDir });
      console.log('[import] 识别为', source, '，解析出', conversations.length, '个对话');
    } catch (e) {
      console.error('[import]', e);
      renderAll();
      ui.toast('导入失败：' + ((e && e.message) || e));
      await writeImportFailureReport(parent, e, {
        source,
        fileName: file.name,
        count: conversations.length,
      }, { toast: ui.toast, enqueue });
    }
  });
}