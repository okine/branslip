// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Okine
// 时枝笺 · BRANSLIP —— 见根目录 LICENSE


'use strict';
/* ================= tree.js =================
 * 话题树领域：增删改 + 拖拽 + 选中 + 侧栏/面包屑 + 视图历史。
 *
 * 渲染在 tree-render.js（本模块 re-export，调用方 import 路径不变）。
 *
 * 导出：
 *   renderTree()          重绘左栏树          → tree-render.js
 *   select(id)            切换当前话题
 *   startCreate(parentId) 在指定父话题下开启"新建"输入框
 *   pushViewState / viewBack / goToView        视图历史栈
 *   wireTree({...})       注入外部依赖（renderAll / savePrefs / refreshPreview）
 *
 * 与其它模块的边界：
 *   - 需要 renderAll（在 app.js）       → 通过 wireTree 注入
 *   - 需要 savePrefs（在 app.js）       → 通过 wireTree 注入
 *   - 需要 refreshPreview（在 app.js）  → 通过 wireTree 注入
 *   - renderEntries 从 entries.js 直接 import
 *   - updateScrollBtn 从 entries-jump.js 直接 import
 *   - addNode / renameNode 通过 bindTreeRender 注入给 tree-render.js
 */

import { $, esc, badgeHTML } from './utils.js';
import { I } from './icons.js';
import { Store } from './store.js';
import { invoke, PLATFORM } from './platform.js';
import {
 deleteOrphanAttachments, updateTopicMeta
} from './io.js';
import { clearPendingForNode } from './image.js';
import { enqueue } from './writer.js';
import { resetMeta } from './meta-row.js';
import { Storage } from './storage.js';
import {
  toast, openMenuAt, toggleMenu, closeMenu,
  openSide, closeSide, hasModal, confirmDialog
} from './ui.js';
import { openMovePicker, openTopicPicker } from './ui-topicPicker.js';
import { clearSearch } from './search.js';
import { listSenders, parseSenderPrefix } from './md.js';
import {
  findNode, findParent, pOf, isDesc, subtreeIds, walk,
} from './tree-utils.js';
import { renderEntries } from './entries.js';
import {
  loadLatestMonths, loadSpecificMonth, evictOldTopics,
  loadSilentTopic, unloadSilentTopic,
} from './loader.js';
import {
  updateScrollBtn, jumpToBlock, jumpToStamp, settleBottom,
  recallScroll, recallAnchor, flushScroll, rememberScroll,
  restoreTopAnchor, settleTopAnchor, captureAnchorFor,
} from './entries-jump.js';
import { setReply, setRelevance, restoreDraft } from './composer.js';

import * as treeRender from './tree-render.js';
const { renderTree, bindTreeRender } = treeRender;
import {
  addNode, renameNode, moveNode,  confirmDeleteTopic,
  wireTreeOps,
} from './tree-ops.js';


/* ---------- 依赖注入 ---------- */
let D = {
  renderAll: () => {},
  savePrefs: () => {},
  refreshPreview: () => {},
};
export function wireTree(h) {
  Object.assign(D, h);
  /* 转发给 tree-ops —— 它也需要 renderAll / savePrefs，
     但不想让 app.js 直接 wire 两个模块 */
  wireTreeOps({
    renderAll: h.renderAll,
    savePrefs: h.savePrefs,
    select,
    setReply,
    setRelevance,
  });
}

/* ---------- 模块状态 ---------- */

/* ── 渲染 / 搜索 / 内联输入框 全部在 tree-render.js ──
   treeBox 也从那边导出：拖拽（hitTest / autoScroll）要用它。
   写操作（addNode / renameNode / …）在 tree-ops.js。
   addNode / renameNode 通过 bindTreeRender 注入给 tree-render.js。 */
const treeBox = treeRender.treeBox;




/* ============================================================
 * 选中
 * ============================================================ */

let navSeq = 0;
export function cancelNavigation() { navSeq++; }

function queueAnchorJump(id, anchor) {
  if (!anchor) return;
  const seq = navSeq;
  requestAnimationFrame(() => {
    if (seq !== navSeq) return;
    const n = Store.node(id);
    if (!n) return;
    if (anchor.block) jumpToBlock(n, anchor.block);
    else if (anchor.stamp) jumpToStamp(n, anchor.stamp);
  });
}

export function select(id, opts) {
  opts = opts || {};
  if (!id) return;
  const seq = ++navSeq;  

  if (id === Store.ui.selectedId && !Store.ui.merged) {
    if (Store.ui.editingEntry) {
      Store.ui.editingEntry = null; renderEntries();
    }
    closeSide();
    D.refreshPreview();
    /* 同一话题被再次点开时，如果主区还停在空白/旧占位，补一次渲染。 */
    const _box = $('#entries');
    if (_box && !_box.querySelector('.entry-row')) renderEntries();
    if (opts.anchor) {
      if (!opts.skipHistory) {
        const sc = $('#entriesScroll');
        pushViewState({
          nodeId: id,
          scrollTop: sc ? sc.scrollTop : 0,
          block: opts.anchor.block || null,
          stamp: opts.anchor.stamp || null,
        });
      }
      queueAnchorJump(id, opts.anchor);
    }
    return;
  }

  

  const wasMerged = !!Store.ui.merged;
  const prevId = Store.ui.selectedId;
  if (Store.ui.merged) { 
    Store.ui.merged = null;
    Store.ui.multiSelect.clear();
    Store.ui.lastMultiClick = null;
    const bar = $('#multiBar');
    if (bar) bar.classList.remove('on'); }
  if (!wasMerged && prevId && prevId !== id) {
     const s = $('#entriesScroll');
     if (s) rememberScroll(prevId, s.scrollTop);
     captureAnchorFor(prevId);      // DOM 还是旧话题时抓锚点
     flushScroll(prevId);
  }
  if (Store.ui.selectedId !== id) { 
    Store.ui.multiSelect.clear();
    Store.ui.lastMultiClick = null;
    const bar = $('#multiBar');
    if (bar) bar.classList.remove('on'); }

  Store.ui.selectedId = id;
   /* ★ 切走前：把当前话题的草稿存起来 */
  Store.ui.editingEntry = null;
  Store.ui.pinCursor = null;
  setReply(null);
  setRelevance(null);

  /* ★ 丢弃上一个话题里没发送的图片 blob —— 但只在"它没有草稿"时。
     有草稿的话题，正文里可能还带着 ![](attachments/…)：blob 一清就是死链，
     切回来草稿是完整的文字、图片却永远显示不出来。
     草稿在每次 input 时都写回 Store.ui.drafts，textarea 里还有字说明也有草稿。 */
  if (prevId && prevId !== id) {
    const ta0 = document.querySelector('#inputArea');
    const hasDraft = Store.ui.drafts.has(prevId) || !!(ta0 && String(ta0.value || '').trim());
    if (!hasDraft) clearPendingForNode(prevId);
  }

  let p = findParent(id);
  while (p && p.id !== '__root__') { Store.collapsed.delete(pOf(p)); p = findParent(p.id); }

   /* ★ 切来后：把新话题的草稿还原到 textarea */
  restoreDraft(id);
  /* 两个话题的输入框内容恰好相同（例如都是空）时不会触发 input，
     这里补一次，保证图片预览条不会残留上一个话题的附件。 */
  D.refreshPreview();
  D.savePrefs();
  const curNode = Store.node(id);
  const needLazyLoad = !!(curNode && !curNode.silent && !curNode._entriesLoaded &&
    curNode._dir && Array.isArray(curNode._entryFiles) && curNode._entryFiles.length > 0);
  if (curNode && curNode._entriesLoaded) {
    curNode._lastAccessAt = Date.now();
    evictOldTopics(curNode.id);
  }

  D.renderAll();
  closeSide();
  /* ★ 记录刚进入的视图。
     返回时 popstate 恢复到上一条 viewHistory，即"上一个话题"。 */
  if (!opts.skipHistory) {
    const sc = $('#entriesScroll');
    const saved = recallScroll(id, curNode);
    pushViewState({
      nodeId: id,
      scrollTop: opts.anchor ? 0 : ((saved != null) ? saved : (sc ? sc.scrollHeight : 0)),
      block: opts.anchor && opts.anchor.block || null,
      stamp: opts.anchor && opts.anchor.stamp || null,
    });
  }

  const restoreScrollPosition = () => {
    if (opts.anchor) { queueAnchorJump(id, opts.anchor); return; }
    if (opts.noScrollRestore) return;
    requestAnimationFrame(() => {
      if (seq !== navSeq) return;
      const s = $('#entriesScroll'); if (!s) return;
      const node = Store.node(id);
      const anchor = !wasMerged ? recallAnchor(id, node) : null;
      /* 优先按「顶部那条记录（id / blockId）+ 像素偏移」还原：跨重启/懒加载仍精准 */
      const okAnchor = anchor ? restoreTopAnchor(anchor) : false;
      let needBottom = false;
      if (!okAnchor) {
        const saved = wasMerged ? null : recallScroll(id, node);
        const target = saved != null ? saved : s.scrollHeight;
        needBottom = saved == null;
        s.scrollTo({ top: target, behavior: 'instant' });
      }
      requestAnimationFrame(() => {
        if (seq !== navSeq) return;
        if (anchor && okAnchor) settleTopAnchor(anchor, 4, () => seq === navSeq);
        /* 新话题/无位置记忆的话题：初始 scrollHeight 可能还没算上图片和懒渲染，
           这里继续贴底，等图片水合、内容变高后再落到底。 */
        if (needBottom) settleBottom(s);
        updateScrollBtn();
      });
    });
  };

  if (needLazyLoad) {
    /* 阶段一按月懒加载：先读最新 1-2 个月（若有跳转目标或上次阅读锚点月份则顺带加载） */
    const jobs = [loadLatestMonths(curNode)];
    const anchorKey = (opts.anchor && (opts.anchor.block || opts.anchor.stamp)) ||
      (recallAnchor(id, curNode)?.blockId) || '';
    const mkHit = String(anchorKey).match(/^(\d{4}-\d{2})/);
    if (mkHit) jobs.push(loadSpecificMonth(curNode, mkHit[1], true));
    Promise.all(jobs).then(() => {
      if (seq !== navSeq || Store.ui.selectedId !== id || Store.ui.merged) return;
      resetMeta();
      D.renderAll();
      restoreScrollPosition();
    }).catch(err => {
      console.error('[select] 按月加载话题失败', curNode.title, err);
      toast('读取话题记录失败：' + ((err && err.message) || err));
    });
    return;
  }

  restoreScrollPosition();
}

/* ============================================================
 * 菜单 / 确认
 * ============================================================ */


async function openTopicFolder(n) {
  const dir = n && n._dir;
  if (!dir) { toast('话题目录还没准备好'); return; }
  try {
    await invoke('open_folder', { path: dir });
  } catch (e) {
    toast('打开文件夹失败：' + ((e && e.message) || e));
  }
}

/* 主视角：选一个成员当作"我"（社交导入的多发送者话题） */
/* 已注销账号没有真实身份，不能当"我"，从候选里排除 */
const POV_UNKNOWN = '（已注销账号）';
function povSenders(n) {
  return listSenders(n.entries).filter(s => s.name !== POV_UNKNOWN);
}

function openOwnerPicker(n) {
  const senders = povSenders(n);
  if (!senders.length) { toast('这个话题里没有可选的发送者'); return; }

  const items = [{ id: '__none__', title: '不使用主视角', subtitle: '恢复正常显示' }]
    .concat(senders.map(s => ({ id: s.name, title: s.name, subtitle: s.count + ' 条' })));

  openTopicPicker({
    mode: 'single',
    title: '主视角',
    hint: '选一个成员当作「我」：他的消息右对齐，其他人的消息左对齐。',
    search: true,
    searchPlaceholder: '搜索成员名…',
    items,
    onPick: id => {
      const owner = id === '__none__' ? null : id;
      n.owner = owner;
      enqueue(async () => {
        try { await updateTopicMeta(n, { owner }); }
        catch (e) { toast('保存主视角失败：' + (e.message || e)); }
      });
      D.renderAll();
      if (owner) toast('主视角：' + owner);
    },
  });
}

/* 开屏静默：启动和全局搜索不读取记录；打开话题时才加载。 */
export function collectSubtreeNodes(n) {
  if (!n) return [];
  const list = [n];
  walk(n, c => list.push(c));
  return list;
}

const SILENT_SUBTREE_CONFIRM_THRESHOLD = 5;

function toggleSilent(n) {
  const on = !n.silent;
  enqueue(async () => {
    try {
      await updateTopicMeta(n, { silent: on });
      n.silent = on;
      if (on) {
        unloadSilentTopic(n);
      } else if (!n._entriesLoaded && Store.ui.selectedId === n.id) {
        await loadLatestMonths(n);
      }
      resetMeta();
      D.renderAll();
      toast(on ? '已开启开屏静默' : '已取消开屏静默');
    } catch (e) {
      toast('设置静默失败：' + ((e && e.message) || e));
    }
  });
}

export async function toggleSilentSubtree(n) {
  if (!n) return;
  const nodes = collectSubtreeNodes(n);
  const subCount = nodes.length - 1;
  const on = !n.silent;
  const toChange = nodes.filter(x => !!x.silent !== on);
  if (!toChange.length) {
    toast(on ? '本话题及子话题已全部静默' : '本话题及子话题均未静默');
    return;
  }

  if (subCount > SILENT_SUBTREE_CONFIRM_THRESHOLD) {
    const ok = await confirmDialog(
      on ? '批量设为静默' : '批量取消静默',
      '将「' + n.title + '」及 ' + subCount + ' 个子话题全部' +
      (on ? '设为开屏静默' : '取消开屏静默') +
      '（将更新 ' + toChange.length + ' 个话题的配置）？',
      { okText: on ? '全部静默' : '全部取消', cancelText: '取消' }
    );
    if (!ok) return;
  }

  await enqueue(async report => {
    let done = 0;
    let failed = 0;
    for (const node of toChange) {
      try {
        await updateTopicMeta(node, { silent: on });
        node.silent = on;
        if (on) unloadSilentTopic(node);
      } catch (e) {
        failed++;
        console.error('[tree] 批量设置静默失败:', node.title, e);
      }
      done++;
      report(done, toChange.length);
    }

    if (!on) {
      const cur = Store.node(Store.ui.selectedId);
      if (cur && !cur.silent && !cur._entriesLoaded && nodes.includes(cur)) {
        try { await loadLatestMonths(cur); } catch (e) {}
      }
    }

    resetMeta();
    D.renderAll();
    if (failed) {
      toast('已更新 ' + (done - failed) + ' 个话题，' + failed + ' 个失败');
    } else {
      toast((on ? '已静默「' : '已取消静默「') + n.title + '」及 ' + subCount + ' 个子话题');
    }
  });
}

/* 右键菜单用的早退探测：不需要全表统计发送者次数，命中所需人数立刻返回。 */
function hasPovCandidates(n) {
  if (!n || (n.silent && !n._entriesLoaded)) return false;
  const need = (n.source === 'telegram' || n.source === 'qq') ? 1 : 2;
  const seen = new Set();
  for (const e of (n.entries || [])) {
    const sp = parseSenderPrefix(e && e.text);
    if (!sp || !sp.name || sp.name === POV_UNKNOWN) continue;
    seen.add(sp.name);
    if (seen.size >= need) return true;
  }
  return false;
}

export function buildTopicMenuItems(n) {
  const canPov = hasPovCandidates(n);
  const hasSubs = !!(n.children && n.children.length);
  const silentItem = hasSubs
    ? {
        icon: I.muted,
        label: n.silent ? '取消静默' : '本话题静默',
        fn: () => toggleSilent(n),
        split: '含子话题',
        splitFn: () => toggleSilentSubtree(n),
      }
    : {
        icon: I.muted,
        label: n.silent ? '取消开屏静默' : '开屏静默',
        fn: () => toggleSilent(n),
      };
  return [
    { icon: I.plus, label: '新建子话题', fn: () => startCreate(n.id) },
    { icon: I.pen, label: '重命名', fn: () => { Store.ui.renaming = n.id; renderTree(); } },
    silentItem,
    ...(canPov ? [{
      icon: I.user,
      label: n.owner ? '主视角：' + n.owner : '设置主视角…',
      fn: () => openOwnerPicker(n),
    }] : []),
    {
      icon: I.move, label: '移动到…',
      fn: () => openMovePicker(
        '把「' + n.title + '」移到哪个话题下？',
        subtreeIds(n),
        tid => {
          moveNode(n.id, tid, 'inside');
          D.renderAll();
          toast('已移动到「' + findNode(tid).title + '」');
        }
      ),
    },
    ...(PLATFORM.isTauri ? [
      { sep: true },
      { icon: I.folder, label: '打开所在文件夹', fn: () => openTopicFolder(n) },
    ] : []),
    { sep: true },
    {
      icon: I.trash, label: '清理未引用的图片',
      fn: async () => {
        if (n.silent && !n._entriesLoaded) {
          const loadOk = await confirmDialog(
            '静默话题尚未加载',
            '「' + n.title + '」是静默话题，需要先加载全部记录才能判断哪些图片被引用，避免误删全部图片。现在加载并继续吗？',
            { okText: '加载并继续', cancelText: '取消' }
          );
          if (!loadOk) return;
          try {
            const { loadSilentTopic } = await import('./loader.js');
            await loadSilentTopic(n);
            Store.rebuildIndex();
            resetMeta();
            D.renderAll();
          } catch (e) {
            toast('加载静默话题失败：' + ((e && e.message) || e));
            return;
          }
        }
        const ok = await confirmDialog(
          '清理未引用的图片',
          '会删除「' + n.title + '」话题文件夹内、没有被任何记录引用到的图片文件。此操作无法撤销。',
          { danger: true, okText: '清理' }
        );
        if (!ok) return;
        enqueue(async () => {
          const cnt = await deleteOrphanAttachments(n);
          toast(cnt ? ('已清理 ' + cnt + ' 个文件') : '没有需要清理的文件');
        });
      },
    },
    { icon: I.trash, label: '删除话题', danger: true, fn: () => confirmDeleteTopic(n) },
  ];
}
function topicMenu(anchor, n) {
  if (toggleMenu(anchor)) return;
  /* 菜单从三点按钮右侧展开：x 是菜单左边缘，避免盖住触发按钮。 */
  const r = anchor.getBoundingClientRect();
  openMenuAt(r.right + 6, r.bottom + 6, buildTopicMenuItems(n), null, anchor);
}

/* 滚动层级树时收起菜单，避免菜单跟着旧位置悬空 */
treeBox.addEventListener('scroll', closeMenu, { passive: true });
const locateBtn = $('#locateTopicBtn');
if (locateBtn) {
  locateBtn.innerHTML = I.locate;
  locateBtn.addEventListener('click', locateCurrentTopic);
}
export function locateCurrentTopic() {
  if (Store.ui.merged) { toast('当前是合并视图，没有单一话题'); return; }
  const id = Store.ui.selectedId;
  const n = findNode(id);
  if (!id || !n) return;

  /* 搜索面板打开时树是隐藏的，先退出搜索再定位。 */
  clearSearch();

  /* 展开当前话题的所有祖先，否则折叠时它根本不在 DOM 里。 */
  let p = findParent(id);
  while (p && p.id !== '__root__') {
    Store.collapsed.delete(pOf(p));
    p = findParent(p.id);
  }

  const selId = String(id).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const selector = '.node-row[data-id="' + selId + '"]';
  let row = treeBox.querySelector(selector);
  if (!row) {
    renderTree();
    row = treeBox.querySelector(selector);
  }
  if (!row) return;

  if (typeof window !== 'undefined' && window.matchMedia &&
      window.matchMedia('(max-width: 860px)').matches) {
    openSide();
  }

  const box = treeBox.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  if (r.top < box.top || r.bottom > box.bottom) {
    treeBox.scrollTo({
      top: treeBox.scrollTop + r.top - box.top - (treeBox.clientHeight - r.height) / 2,
      behavior: 'smooth',
    });
  }
  row.classList.add('locate-flash');
  setTimeout(() => row.classList.remove('locate-flash'), 900);
}

export function startCreate(parentId) {
  const pn = findNode(parentId);
  if (pn && pn.id !== '__root__') Store.collapsed.delete(pOf(pn));
  Store.ui.creatingParent = parentId;
  clearSearch();
  renderTree();
  const el = $('#treeScroll .create-input');
  if (el) el.scrollIntoView({ block: 'center' });
}

/* ============================================================
 * 拖拽移动话题
 * ============================================================ */

let dragCtx = null, ghost = null, dropLine = null, dropRow = null, armExpand = null;
let autoScrollRaf = null, autoScrollDir = 0;
let dragMoveRaf = null;

function startAutoScroll(dir) {
  if (!dir) return;
  if (autoScrollDir === dir && autoScrollRaf) return;
  if (autoScrollRaf) { cancelAnimationFrame(autoScrollRaf); autoScrollRaf = null; }
  autoScrollDir = dir;
  const step = () => {
    if (!autoScrollDir || !dragCtx) { autoScrollRaf = null; autoScrollDir = 0; return; }
    treeBox.scrollTop += autoScrollDir * 12;
    if (dragCtx.lastX != null) hitTest(dragCtx.lastX, dragCtx.lastY);
    autoScrollRaf = requestAnimationFrame(step);
  };
  autoScrollRaf = requestAnimationFrame(step);
}

function stopAutoScroll() {
  autoScrollDir = 0;
  if (autoScrollRaf) { cancelAnimationFrame(autoScrollRaf); autoScrollRaf = null; }
}

function clearArmExpand() {
  if (armExpand) { clearTimeout(armExpand.t); armExpand = null; }
}

function clearDropFx() {
  if (dropRow) { dropRow.classList.remove('drop-inside'); dropRow = null; }
  if (dropLine) dropLine.style.display = 'none';
  if (ghost) ghost.classList.remove('nodrop');
}
function setDragHint(text, bad) {
  if (!ghost) return;
  const hint = ghost.querySelector('.drag-hint');
  if (hint) hint.textContent = text || '';
  ghost.classList.toggle('nodrop', !!bad);
}

function destinationOf(drop, id) {
  if (!drop) return null;
  if (drop.pos === 'inside') {
    const p = drop.targetId === '__root__' ? Store.root : findNode(drop.targetId);
    if (!p) return null;
    return { parent: p, index: p.children.length, pos: 'inside', targetId: drop.targetId };
  }
  const t = findNode(drop.targetId);
  if (!t) return null;
  const p = findParent(t.id);
  if (!p) return null;
  const idx = p.children.indexOf(t);
  if (idx < 0) return null;
  return { parent: p, index: idx + (drop.pos === 'after' ? 1 : 0), pos: drop.pos, targetId: drop.targetId };
}

function isNoopDestination(id, dest) {
  const n = findNode(id);
  const oldP = findParent(id);
  if (!n || !oldP || !dest || dest.parent !== oldP) return false;
  const old = oldP.children.map(x => x.id);
  const rest = old.filter(x => x !== id);
  let at = dest.index;
  if (dest.pos === 'inside') at = rest.length;
  else if (at > old.indexOf(id)) at--;
  const next = rest.slice();
  next.splice(at, 0, id);
  return next.every((v, k) => v === old[k]);
}

/* 判断释放点是否还在原始行里 */
function inRect(cx, cy, r) {
  return !!r && cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom;
}

/* 用 elementFromPoint 命中行，避免每次 pointermove 遍历整棵树。
   #dropLine 和 ghost 都是 pointer-events:none，不会挡住行。 */
function rowAtPoint(cx, cy) {
  const el = document.elementFromPoint(cx, cy);
  const row = el && el.closest ? el.closest('.node-row') : null;
  if (!row || !treeBox.contains(row) || row.classList.contains('creating')) return null;
  const b = row.getBoundingClientRect();
  if (cy < b.top || cy >= b.bottom) return null;
  return { r: row, b };
}
function rowForId(id) {
  const safe = String(id).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return treeBox.querySelector('.node-row[data-id="' + safe + '"]');
}

function hitTest(cx, cy) {
  clearDropFx();
  let hit = rowAtPoint(cx, cy);

  if (!hit) {
    const tb = treeBox.getBoundingClientRect();
    if (cx >= tb.left && cx < tb.right && cy >= tb.top && cy < tb.bottom) {
      const rows = treeBox.querySelectorAll('.node-row');
      const lastRow = rows[rows.length - 1];
      const bottom = lastRow ? lastRow.getBoundingClientRect().bottom : tb.top + 6;
      if (!lastRow || cy >= bottom - 2) {
        clearArmExpand();
        dragCtx.drop = { targetId: '__root__', pos: 'inside' };
        setDragHint('移到根级', false);
        dropLine.style.display = 'block';
        dropLine.style.left = (tb.left + 16) + 'px';
        dropLine.style.width = (tb.width - 32) + 'px';
        dropLine.style.top = (bottom + 2) + 'px';
        return;
      }
    }
    clearArmExpand();
    dragCtx.drop = null;
    setDragHint('松开取消', true);
    return;
  }

  const targetId = hit.r.dataset.id;
  const self = findNode(dragCtx.id);
  const target = findNode(targetId);
  if (!self || !target) {
    clearArmExpand();
    dragCtx.drop = null;
    setDragHint('松开取消', true);
    return;
  }
  if (targetId === dragCtx.id || isDesc(self, target)) {
    clearArmExpand();
    dragCtx.drop = null;
    setDragHint('不能放到这里', true);
    return;
  }

  /* 上下区域按行高动态计算；边界附近保留上次类型，避免抖一下就变。 */
  const h = Math.max(1, hit.b.height);
  const band = Math.max(7, Math.min(20, h * 0.28));
  const prev = dragCtx.drop && dragCtx.drop.targetId === targetId
    ? dragCtx.drop.pos : null;
  let pos;
  if (prev === 'before' && cy < hit.b.top + band + 5) pos = 'before';
  else if (prev === 'after' && cy > hit.b.bottom - band - 5) pos = 'after';
  else if (prev === 'inside' && cy > hit.b.top + band - 4 &&
           cy < hit.b.bottom - band + 4) pos = 'inside';
  else if (cy < hit.b.top + band) pos = 'before';
  else if (cy > hit.b.bottom - band) pos = 'after';
  else pos = 'inside';

  if (pos === 'inside') {
    dropRow = hit.r;
    hit.r.classList.add('drop-inside');
    setDragHint('移到「' + target.title + '」里面', false);
    if (Store.collapsed.has(pOf(target))) {
      if (!armExpand || armExpand.id !== targetId) {
        clearArmExpand();
        armExpand = {
          id: targetId,
          t: setTimeout(() => {
            armExpand = null;
            Store.collapsed.delete(pOf(target));
            D.savePrefs();
            renderTree();
            if (dragCtx && dragCtx.lastX != null) {
              requestAnimationFrame(() => {
                if (dragCtx) hitTest(dragCtx.lastX, dragCtx.lastY);
              });
            }
          }, 650),
        };
      }
    } else {
      clearArmExpand();
    }
  } else {
    clearArmExpand();
    setDragHint(target.title ? ('插入到「' + target.title + '」' +
      (pos === 'before' ? '前面' : '后面')) : '插入', false);
    dropLine.style.display = 'block';
    dropLine.style.left = (hit.b.left + 22) + 'px';
    dropLine.style.width = (hit.b.width - 32) + 'px';
    dropLine.style.top = (pos === 'before' ? hit.b.top - 2 : hit.b.bottom - 2) + 'px';
  }
  dragCtx.drop = { targetId, pos };
}


/* 触屏拖拽要按住这么久才算"要拖"（手指滑走就当没按） */
const DRAG_HOLD_MS = 450;
let dragHoldTimer = null;

treeBox.addEventListener('pointerdown', e => {
  if (e.button !== 0) return;
  const h = e.target.closest('.handle'); if (!h) return;
  const row = e.target.closest('.node-row');
  if (!row || row.classList.contains('creating')) return;

  /* 触屏下不调 preventDefault：
     .handle 已经有 touch-action:none，滚动已经被 CSS 拦住；
     手动 preventDefault 反而会打断 pointer 序列，让后续 pointermove 收不到。
     非触屏仍然 preventDefault，防止文本选择。 */
  if (e.pointerType !== 'touch') e.preventDefault();

  dragCtx = {
    id: row.dataset.id, row, sx: e.clientX, sy: e.clientY,
    pointerType: e.pointerType,          // ★ 记下来，给阈值判断用
    started: false, drop: null,
    /* 触屏要长按 DRAG_HOLD_MS 才进入拖拽，否则手指一滑就把节点拖走了 */
    armed: e.pointerType !== 'touch',
    originParentId: (findParent(row.dataset.id) || {}).id || null,
    originIndex: (() => { const p = findParent(row.dataset.id); const n = findNode(row.dataset.id); return p && n ? p.children.indexOf(n) : -1; })(),
    pointerId: e.pointerId,
    offX: e.clientX - row.getBoundingClientRect().left,
    offY: e.clientY - row.getBoundingClientRect().top,
  };
  clearTimeout(dragHoldTimer);
  if (e.pointerType === 'touch') {
    dragHoldTimer = setTimeout(() => {
      if (!dragCtx || dragCtx.started) return;
      dragCtx.armed = true;
      dragCtx.row.classList.add('drag-armed');
      if (navigator.vibrate) { try { navigator.vibrate(12); } catch (err) {} }
    }, DRAG_HOLD_MS);
  }
  try { row.setPointerCapture(e.pointerId); } catch (err) {}
});

/* 松手就清掉长按计时，并把"已武装"的视觉标记摘掉 */
window.addEventListener('pointerup', () => {
  clearTimeout(dragHoldTimer);
  if (dragCtx && dragCtx.row) dragCtx.row.classList.remove('drag-armed');
}, true);

window.addEventListener('pointermove', e => {
  if (!dragCtx) return;
  if (!dragCtx.started) {
    /* 触屏：长按没到点就不算拖拽；手指先滑走 = 放弃这次拖动 */
    if (dragCtx.pointerType === 'touch' && !dragCtx.armed) {
      if (Math.hypot(e.clientX - dragCtx.sx, e.clientY - dragCtx.sy) > 8) {
        clearTimeout(dragHoldTimer);
      }
      return;
    }
    /* 手指比鼠标抖，阈值放宽。 */
    const th = dragCtx.pointerType === 'touch' ? 10 : 5;
    if (Math.hypot(e.clientX - dragCtx.sx, e.clientY - dragCtx.sy) < th ) return;
    dragCtx.started = true;
    document.body.classList.add('dragging');
    dragCtx.row.classList.add('drag-src');
    const n = findNode(dragCtx.id);
    ghost = document.createElement('div'); ghost.className = 'drag-ghost';
    ghost.innerHTML = badgeHTML(n) + '<span>' + esc(n.title) + '</span>' +
      '<span class="drag-hint"></span>';
    document.body.appendChild(ghost);
    dropLine = document.createElement('div'); dropLine.id = 'dropLine';
    document.body.appendChild(dropLine);
  }
  ghost.style.left = (e.clientX - dragCtx.offX) + 'px';
  ghost.style.top = (e.clientY - dragCtx.offY - 6) + 'px';

  dragCtx.lastX = e.clientX; dragCtx.lastY = e.clientY;
  if (!dragMoveRaf) {
    dragMoveRaf = requestAnimationFrame(() => {
      dragMoveRaf = null;
      if (!dragCtx || !dragCtx.started || dragCtx.lastX == null) return;
      const tb = treeBox.getBoundingClientRect();
      const EDGE = 40;
      if (dragCtx.lastX < tb.left || dragCtx.lastX > tb.right) stopAutoScroll();
      else if (dragCtx.lastY < tb.top + EDGE) startAutoScroll(-1);
      else if (dragCtx.lastY > tb.bottom - EDGE) startAutoScroll(1);
      else stopAutoScroll();

      hitTest(dragCtx.lastX, dragCtx.lastY);
    });
  }
});

function endDrag(e) {
  clearTimeout(dragHoldTimer);
  if (dragMoveRaf) { cancelAnimationFrame(dragMoveRaf); dragMoveRaf = null; }
  if (!dragCtx) return;
  const d = dragCtx;
  clearDropFx();
  clearArmExpand();
  stopAutoScroll();
  document.body.classList.remove('dragging');
  d.row.classList.remove('drag-src', 'drag-armed');
  if (ghost) { ghost.remove(); ghost = null; }
  if (dropLine) { dropLine.remove(); dropLine = null; }
  try { d.row.releasePointerCapture(d.pointerId); } catch {}
  dragCtx = null;
}

window.addEventListener('pointerup', e => {
  if (!dragCtx) return;
  const d = dragCtx;
  const started = d.started;
  let drop = d.drop;

  if (started) {
    /* 以抬起位置重新命中；不能相信最后一次 pointermove 的旧落点。 */
    hitTest(e.clientX, e.clientY);
    drop = d.drop;
    if (drop) {
      const dest = destinationOf(drop, d.id);
      const originRow = rowForId(d.id);
      const backAtOrigin = originRow &&
        inRect(e.clientX, e.clientY, originRow.getBoundingClientRect());
      if (!dest || !dest.parent || isNoopDestination(d.id, dest) || backAtOrigin) {
        drop = null;
        setDragHint('松开取消', true);
      }
    }
  }

  endDrag(e);
  if (started && drop) {
    moveNode(d.id, drop.targetId, drop.pos);
    D.renderAll();
  }
});

window.addEventListener('pointercancel', e => endDrag(e));
window.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !dragCtx) return;
  e.preventDefault();
  e.stopPropagation();
  endDrag({ pointerId: dragCtx.pointerId });
}, true);

/* ============================================================
 * 树事件
 * ============================================================ */

treeBox.addEventListener('click', e => {
  const btn = e.target.closest('button');
  if (btn && btn.dataset.act) {
    const row = btn.closest('.node-row'); const id = row.dataset.id;
    if (btn.dataset.act === 'toggle') {
      const node = Store.node(id); const kp = pOf(node);
      const br = treeBox.querySelector('[data-branch="' + id + '"]');
      if (Store.collapsed.has(kp)) {
        Store.collapsed.delete(kp);
        if (br) {
          const kidsEl = br.querySelector(':scope > .kids-wrap > .kids');
          if (kidsEl && !kidsEl.children.length && node.children.length) {
            const depth = +(br.dataset.d || 0);
            kidsEl.innerHTML = node.children
              .map(c => treeRender.branchHTML(c, depth + 1, kp)).join('');
          }
          br.classList.remove('collapsed');
        }
      } else {
        Store.collapsed.add(kp);
        if (br) br.classList.add('collapsed');
      }
      D.savePrefs();
      return;
    }
    if (btn.dataset.act === 'more') { topicMenu(btn, Store.node(id)); return; }
  }
  const goBtn = e.target.closest('[data-goto]');
  if (goBtn) {
    const targetId = goBtn.dataset.goto;
    const entryId = goBtn.getAttribute('data-goto-entry');
    const same = targetId === Store.ui.selectedId && !Store.ui.merged;
    if (entryId) Store.ui.flashEntry = entryId;
    select(targetId, { noScrollRestore: !!entryId });
    if (same && entryId) renderEntries();
    return;
  }
  const row = e.target.closest('.node-row');
  if (row && !row.classList.contains('creating') && !btn
     && !e.target.closest('input')) select(row.dataset.id);
});

treeBox.addEventListener('contextmenu', e => {
  /* 行内按钮（拖拽手柄 / 折叠箭头 / 更多操作）上不弹菜单：
     手机上长按这些按钮本来是要做它们自己的事，弹菜单会把点击吃掉。 */
  if (e.target.closest('.handle, .chev, .rbtn, [data-act]')) {
    e.preventDefault();
    return;
  }
  const row = e.target.closest('.node-row');
  if (!row || row.classList.contains('creating')) return;
  if (e.target.closest('input')) return;
  e.preventDefault();
  const n = findNode(row.dataset.id);
  openMenuAt(e.clientX, e.clientY, buildTopicMenuItems(n));
});

treeBox.addEventListener('dblclick', e => {
  const title = e.target.closest('.row-title'); if (!title) return;
  Store.ui.renaming = title.closest('.node-row').dataset.id; renderTree();
});

/* F2 / Delete 快捷键（作用于当前选中话题） */
document.addEventListener('keydown', e => {
  if (e.target.matches && e.target.matches('input,textarea')) return;
  if (hasModal()) return;
  const n = findNode(Store.ui.selectedId); if (!n) return;
  if (e.key === 'F2') {
    e.preventDefault();
    Store.ui.renaming = n.id; renderTree();
    requestAnimationFrame(() => {
      const el = $('#treeScroll .rename'); if (el) el.scrollIntoView({ block: 'nearest' });
    });
  }
  if (e.key === 'Delete') { e.preventDefault(); confirmDeleteTopic(n); }
});

/* ============================================================
 * 侧栏 / 搜索框 / 面包屑
 * ============================================================ */

$('#crumbs').addEventListener('click', e => {
  const cur = e.target.closest('[data-crumb-current]');
  if (cur) { locateCurrentTopic(); return; }
  const c = e.target.closest('[data-crumb]'); if (c) select(c.dataset.crumb);
});

$('#newRootBtn').addEventListener('click', () => startCreate('__root__'));

$('#hamburger').addEventListener('click', () => document.body.classList.toggle('side-open'));
$('#scrim').addEventListener('click', closeSide);

/* ─── 视图历史栈（返回功能） ─────────────────── */

export function pushViewState(snap) {
  const VIEW_HISTORY_MAX = 200;
  if (Store.ui.viewHistory.length > VIEW_HISTORY_MAX) {
    /* 只裁掉最旧的一条，游标跟着 -1；裁完必须 >= 0，
       否则下面的截断分支会把整条历史清空 */
    Store.ui.viewHistory.shift();
    Store.ui.viewCursor = Math.max(0, Store.ui.viewCursor - 1);
  }
  if (Store.ui.viewCursor < Store.ui.viewHistory.length - 1) {
    Store.ui.viewHistory.length = Store.ui.viewCursor + 1;
  }
  const sc = document.querySelector('#entriesScroll');
  const state = snap || {
    nodeId: Store.ui.selectedId,
    scrollTop: sc ? sc.scrollTop : 0,
  };
  Store.ui.viewHistory.push(state);
  Store.ui.viewCursor = Store.ui.viewHistory.length - 1;
  history.pushState({ viewIdx: Store.ui.viewCursor }, '');
  updateBackBtn();
  
}

export function viewBack() {
  if (Store.ui.viewCursor <= 0) return false;
  history.back();
  return true;
}

export function goToView(idx) {
  if (idx < 0 || idx >= Store.ui.viewHistory.length) return;
  if (idx === Store.ui.viewCursor) return;
  Store.ui.viewCursor = idx;
  const s = Store.ui.viewHistory[idx];

  // ★ 目标节点没了 → 退到第一个子话题，而不是把主区清空
  let nid = s.nodeId;
  if (!nid || !Store.node(nid)) {
    nid = Store.root.children[0] ? Store.root.children[0].id : null;
  }
  if (!nid) return;
  
  const anchor = s.block ? { block: s.block } : (s.stamp ? { stamp: s.stamp } : null);
  select(nid, { skipHistory: true, noScrollRestore: true, anchor });
  if (!anchor) requestAnimationFrame(() => {
    const sc = document.querySelector('#entriesScroll');
    if (!sc) return;
    const memo = recallScroll(nid, Store.node(nid));
    sc.scrollTop = (memo != null) ? memo : (s.scrollTop || 0);
  });
  updateBackBtn();
}

function updateBackBtn() {
  const btn = document.querySelector('#navBackFloat');
  if (!btn) return;
  btn.classList.toggle('on', Store.ui.viewCursor > 0);
}

window.addEventListener('popstate', (e) => {
  if (e.state && e.state.root)
   return;   // 到根了，让浏览器自己处理
  const idx = (e.state && typeof e.state.viewIdx === 'number')
    ? e.state.viewIdx
    : 0;
  goToView(idx);
});

document.querySelector('#navBackFloat')?.addEventListener('click', viewBack);
document.addEventListener('szj:modal-open', cancelNavigation);  // ← 改

/* ============================================================
 * 把话题写操作交给 tree-render.js
 * （内联输入框里 Enter / 失焦 → 真的创建 / 重命名话题）
 * ============================================================ */

bindTreeRender({ addNode, renameNode });
