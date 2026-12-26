// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Okine
// 时枝笺 · BRANSLIP —— 见根目录 LICENSE



'use strict';
/* ================= entries.js =================
 * 记录列表领域。
 *
 * 覆盖：
 *   - 主区渲染（单话题 / 合并视图 / 折叠 / 分页加载）
 *   - 单条记录交互（编辑 / 删除 / 移动 / 置顶 / 复制引用）
 *   - 多选折叠
 *   - 日期跳转 / 滚动到底部
 *   - 置顶条 + 置顶页
 *   - 合并视图（选择话题合并）
 *
 * 与其它模块的边界：
 *   - 需要 setReply（在 composer）→ 通过 wireEntries 注入
 *   - 需要 renderAll（在 app）    → 通过 wireEntries 注入
 *   - 其它一切依赖都从模块直接 import
 */

import { $, esc, PAGING } from './utils.js';
import { PLATFORM } from './platform.js';
import { Store } from './store.js';
import { parseSenderPrefix } from './md.js';
import { Mutate } from './mutate.js';
import { hydrateImages, resetImgObserver } from './image.js';
import {
  unloadSilentTopic, loadSilentTopic,
  hasOlderMonths, hasNewerMonths, loadOlderMonth, loadNewerMonth, loadSpecificMonth,
} from './loader.js';
import { waitForIdle } from './writer.js';
import { toast, openMenuAt } from './ui.js';
import {
   entryInnerHTML, entryBlockHTML, 
   setLastAdded, clearLastAdded,
  altRowHTML,
  buildAltGroups,
  setAltVersion,
  dayChipHTML,
} from './entries-render.js';
import { scrollIntoViewIn, scrollToBottom, flashEl } from './scroll-utils.js';
import {
  clearMultiSelect, doFold, moveSelectedTo,
  buildEntryMenuItems, handleEntriesClick,
  wireOps,
} from './entries-ops.js';
import {
  renderPins, toggleEntryPin, rebuildPinRowMap, syncPinCursorFromScroll, wirePins,
} from './pins.js';
import { updateDateJump, measureDateInfo, applyDateJump } from './entries-date.js';
import './ref-preview.js';
import {
  addGlobalMetaFor,
  ensureGlobalMeta,
  refreshMetaForRefs,
  resetMeta,
} from './meta-row.js';
import {
  armLoadEarlier,
  armLoadLater,
  clearEarlierObs,
  clearLaterObs,
  rememberScroll,
  setDirectWindow,
  isDirectWindow,
  updateScrollBtn,
  measureScrollBtn,
  applyScrollBtn,
  jumpToRow, 
  wireEntriesJump,
} from './entries-jump.js';
import { dayKey, dayKeyOfEntry } from './format.js';
// entries.js
const findNode = Store.node;
/* ---------- 依赖注入 ---------- */
let D = {
  setReply: () => {},
  setRelevance:  () => {},   // ★
  
  renderAll: () => {},
  renderMerged: () => {},
  select: () => {},
};
$('#navUnloadFloat')?.addEventListener('click', unloadNow);

export function wireEntries(h) { Object.assign(D, h); }

/* ---------- 模块状态 ---------- */

let firstMain = true;
let dateJumpRaf = null;

const findEntry = Store.entry;

/* 只重绘指定 entry 那一行的 meta-row */
/* ---------- 单条记录的 HTML ---------- */


/* 完整一行 —— 初次渲染和 appendEntry 用。 */
/* ============================================================
 * 主区渲染
 * ============================================================ */



/** 变体行当前显示第几版（记住选择，重绘后不跳回第一版） */
function altIndexFor(eid) {
  const m = Store.ui.altIndex;
  return (m && m.get(eid)) || 0;
}

/* 切页逻辑统一在 entries-render.setAltVersion（只保留一份实现） */

/** 让某个变体成为当前显示的那一版（跳到它时用）。返回是否找到。 */
export function activateAltEntry(eid) {
  if (!eid) return false;
  const body = document.querySelector('#entries [data-alt-eid="' + eid + '"]');
  if (!body) return false;
  const row = body.closest('.alt-row');
  const bodies = [...row.querySelectorAll('[data-alt-body]')];
  setAltVersion(row, bodies.indexOf(body));
  const sc = $('#entriesScroll');
  if (sc) scrollIntoViewIn(sc, row, { align: 'center' });
  flashEl(row);
  return true;
}

/* 静默话题：只有用户明确点“加载记录”才读盘（按月懒加载，超大群也不卡死）。 */
function loadSilentNow(n) {
  if (!n || n._entriesLoaded || n._silentLoading) return;
  n._silentLoading = true;
  const btn = document.querySelector('#silentLoad');
  if (btn) { btn.disabled = true; btn.textContent = '正在加载…'; }
  loadSilentTopic(n)
    .then(() => {
      n._silentLoading = false;
      resetMeta();
      updateTopCount();
      if (Store.ui.selectedId === n.id) renderEntries();
    })
    .catch(e => {
      n._silentLoading = false;
      if (btn) { btn.disabled = false; btn.textContent = '加载记录'; }
      toast('读取静默话题失败：' + ((e && e.message) || e));
    });
}

function updateUnloadBtn() {
  const btn = $('#navUnloadFloat');
  if (!btn) return;
  const n = Store.node(Store.ui.selectedId);
  btn.classList.toggle('on', !Store.ui.merged && !!(n && n.silent && n._entriesLoaded));
}

async function unloadNow() {
  const n = Store.node(Store.ui.selectedId);
  if (!n || !n.silent || !n._entriesLoaded) return;
  if (Store.ui.editingEntry || Store.ui.renaming || Store.ui.creatingParent) {
    toast('先结束当前编辑，再取消加载');
    return;
  }
  await waitForIdle();
  if (Store.ui.selectedId !== n.id) return;
  clearMultiSelect();
  Store.ui.pinCursor = null;
  if (Store.ui.flashEntry && n.entries.some(e => e.id === Store.ui.flashEntry)) {
    Store.ui.flashEntry = null;
  }
  for (const e of n.entries) Store.ui.altIndex.delete(e.id);
  const removed = unloadSilentTopic(n);
  resetMeta();
  updateTopCount();
  renderEntries();
  updateUnloadBtn();
  toast('已取消加载，释放 ' + removed + ' 条已载入记录');
}

export function renderEntries() {
  setDirectWindow(false);
  updateUnloadBtn();
  clearEarlierObs();
  clearLaterObs();
  /* ★ flashEntry 是"下一帧要闪的那一条"，必须在本帧被消费掉 ——
     所以在这里就快照 + 清空，而不是等到函数末尾。
     老实现只在成功路径末尾清，下面三个早退分支（未选中 / 空话题 / 合并视图）
     会把它留在 Store 里，等下一次别的话题渲染成功时拿着一个过期的 id
     去跳转（还会白 toast 一次"找不到那条记录"）。
     代价：清早了 + 这次渲染失败，闪一下的效果丢掉 —— 这是有意的取舍。 */
  const flashId = Store.ui.flashEntry;
  Store.ui.flashEntry = null;

  if (Store.ui.merged) {
    rebuildPinRowMap();
    return D.renderMerged();
  }
  const box = $('#entries'), n = findNode(Store.ui.selectedId);
  if (!n) {
    rebuildPinRowMap();
    box.className = '';
    box.innerHTML =
      '<div class="empty"><div class="q">“</div><h3>从左侧开始第一层话题</h3>' +
      '<p>在左下角点击「新建根话题」，每个话题里都能继续<br></p></div>';
    renderPins(); 
    return;
  }
  if (n.silent && !n._entriesLoaded) {
    rebuildPinRowMap();
    box.className = '';
    box.innerHTML = '<div class="empty"><div class="q">“</div><h3>「' + esc(n.title) + '」是静默话题</h3>' +
      '<p>启动和搜索时不会读取它的记录。需要时再加载。</p>' +
      '<p style="margin-top:12px"><button class="m-btn" id="silentLoad">加载记录</button></p></div>';
    const btn = box.querySelector('#silentLoad');
    if (btn) btn.addEventListener('click', () => loadSilentNow(n));
    renderPins();
    return;
  }
  if (!n._entriesLoaded && n._dir && Array.isArray(n._entryFiles) && n._entryFiles.length > 0) {
    rebuildPinRowMap();
    box.className = '';
    box.innerHTML = '<div class="empty"><div class="q">“</div><h3>正在读取「' + esc(n.title) + '」</h3>' +
      '<p>正在按月加载最新记录，请稍候…</p></div>';
    renderPins();
    return;
  }
  if (!n.entries.length ) {
    rebuildPinRowMap();
    box.className = '';
    const sendHint = PLATFORM.isAndroid
      ? '在下方输入框写下第一条记录，点击发送按钮即可。'
      : '在下方输入框写下第一条记录，按下 <kbd>Enter</kbd> 即可。';
    box.innerHTML = '<div class="empty"><div class="q">“</div><h3>「' + esc(n.title) + '」还是空白的</h3>' +
      '<p>' + sendHint + '<br>也可以直接粘贴或拖入图片，或在左侧继续细分子话题。</p></div>';
    renderPins(); 
    return;
  }
  

  const total = n.entries.length;
  const start = Math.max(0, total - PAGING.initial);
  Store.ui.loadedStart = start;
  Store.ui.loadedEnd = total;
  ensureGlobalMeta()

  const foldCover = Mutate.buildFoldCover(n, start, Store.dataRevision);
  /* 变体分组：锚点必须在窗口内，否则变体按普通记录渲染（见 buildAltGroups） */
  const { altOf, isAlt } = buildAltGroups(n, start, total);

  let h = '', lastDay = start > 0 ? dayKeyOfEntry(n.entries[start - 1]) : '', idx = 0;

  for (let i = start; i < total; i++) {
    const e = n.entries[i];
    let foldInfo = null;
    const cov = foldCover.get(i);
    if (cov && cov.fold) {
      const f = cov.fold;
      const key = Mutate.foldKey(f.from, f.to);
      const expanded = Store.ui.expandedFolds.has(key);
      const count = cov.b - cov.a + 1;
      if (!expanded) {
        if (i !== cov.b) {
          /* 锚点被折叠藏起来：它的变体若落在折叠区间外，要放出来单独成行，
             否则 isAlt 会把它一起跳过 —— 两条都不显示。 */
          const vs = altOf.get(e.id);
          if (vs) for (const v of vs) isAlt.delete(v.id);
          continue;
        }
      }
      foldInfo = { key, expanded, count, isLast: (i === cov.b) };
    }
    if (isAlt.has(e.id)) continue;                    /* 变体跟着锚点行渲染 */
    const dk = dayKeyOfEntry(e);
    const showDay = dk !== lastDay;
    if (showDay) lastDay = dk;
    const variants = altOf.get(e.id);
    if (variants) {
      if (showDay) h += dayChipHTML(e.createdAt, idx, e);
      h += altRowHTML(e, variants, idx, n, altIndexFor(e.id));
      idx++;
    } else {
      h += entryBlockHTML(e, idx, n, showDay, foldInfo);
      idx++;
    }
  }

  const moreOlder = hasOlderMonths(n);
  if (start > 0 || moreOlder) {
    const label = start > 0
      ? '向上滚动加载更早的记录 · 还有 ' + start + ' 条' + (moreOlder ? '（及更早月份）' : '')
      : '向上滚动加载更早月份的记录…';
    h = '<div class="load-earlier" id="loadEarlier">' + label + '</div>' + h;
  }

  box.className = firstMain ? 'stagger' : '';
  firstMain = false;
  box.innerHTML = h;

  resetImgObserver();

  if (flashId) {
    requestAnimationFrame(() => {              // ← 等布局稳定
      const el = box.querySelector('[data-eid="' + flashId + '"]');
      if (el) {
        scrollIntoViewIn($('#entriesScroll'), el, {
          align: 'top', offset: 20,
          smooth: false,                        // ★ 硬跳
        });
        el.classList.add('flash');
        setTimeout(() => el.classList.remove('flash'), 1700);
      } else if (n) {
        jumpToRow(n, flashId);
      }
    });
  }

  hydrateImages();
  renderPins();
  rebuildPinRowMap();

  /* 等切话题的 scrollTop 恢复先落下去，再挂“向上加载”哨兵；
     否则哨兵在旧位置先触发 loadEarlier，会把用户往回带。 */
  setTimeout(() => {
    if (Store.ui.selectedId !== n.id) return;
    if (document.getElementById('loadEarlier')) armLoadEarlier(n);
  }, 0);
}

/**
 * 定位用的快速下标查找：entries 按 createdAt 升序，
 * 先用 Store.entry 拿到目标的时间，再二分；O(log N) 而不是 O(N)。
 */
function findEntryIndexFast(n, targetId) {
  const hit = Store.entry(targetId);
  if (!hit || hit.node !== n || !n.entries.length) return -1;
  const list = n.entries;
  const ms = hit.e.createdAt;
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].createdAt < ms) lo = mid + 1;
    else hi = mid;
  }
  if (list[lo] && list[lo].id === targetId) return lo;
  /* 同毫秒/异常排序时做一次邻域校正，再退回线性兜底 */
  for (let i = Math.max(0, lo - 2); i < Math.min(list.length, lo + 3); i++) {
    if (list[i].id === targetId) return i;
  }
  return list.findIndex(e => e.id === targetId);
}

/**
 * 直接定位：只渲染 target 前后各 10 条。
 * 不挂"回到最新"横幅；上下各挂一个普通加载哨兵，
 * 向上继续 loadEarlier，向下继续 loadLater，保持正常滚动。
 */
function renderEntriesAround(n, targetId) {
  const box = $('#entries');
  if (!n || !box) { renderEntries(); return; }

  const total = n.entries.length;
  const target = findEntryIndexFast(n, targetId);
  if (target < 0) {
    toast('找不到那条记录');
    renderEntries();
    return;
  }

  const B = PAGING.around;
  const start = Math.max(0, target - B);
  const end = Math.min(total, target + B + 1);

  setDirectWindow(true);
  Store.ui.loadedStart = start;
  Store.ui.loadedEnd = end;
  ensureGlobalMeta();
  clearEarlierObs();
  clearLaterObs();

  const { altOf: altOfW, isAlt: isAltW } = buildAltGroups(n, start, end);

  let h = '';
  let lastDay = start > 0 ? dayKeyOfEntry(n.entries[start - 1]) : '', idx = 0;
  for (let i = start; i < end; i++) {
    const e = n.entries[i];
    if (isAltW.has(e.id)) continue;
    const dk = dayKeyOfEntry(e);
    const showDay = dk !== lastDay;
    if (showDay) lastDay = dk;
    const vars = altOfW.get(e.id);
    if (vars) {
      if (showDay) h += dayChipHTML(e.createdAt, idx, e);
      h += altRowHTML(e, vars, idx, n, altIndexFor(e.id));
      idx++;
    } else {
      h += entryBlockHTML(e, idx, n, showDay, null);
      idx++;
    }
  }

  const moreOlder = hasOlderMonths(n);
  const moreNewer = hasNewerMonths(n);
  let head = '';
  if (start > 0 || moreOlder) {
    const label = start > 0
      ? '向上滚动加载更早的记录 · 还有 ' + start + ' 条' + (moreOlder ? '（及更早月份）' : '')
      : '向上滚动加载更早月份的记录…';
    head = '<div class="load-earlier" id="loadEarlier">' + label + '</div>';
  }
  let tail = '';
  if (end < total || moreNewer) {
    const label = end < total
      ? '向下滚动加载更新的记录 · 还有 ' + (total - end) + ' 条' + (moreNewer ? '（及更新月份）' : '')
      : '向下滚动加载更新月份的记录…';
    tail = '<div class="load-earlier" id="loadLater">' + label + '</div>';
  }

  box.className = '';
  box.innerHTML = head + h + tail;
  resetImgObserver();
  hydrateImages(box);
  renderPins();
  rebuildPinRowMap();
  updateScrollBtn();
  updateTopCount();

  requestAnimationFrame(() => {
    let el = box.querySelector('[data-eid="' + targetId + '"]');
    /* 目标是变体：行上的 data-eid 是当前版本，先切到那一版再定位 */
    if (!el && activateAltEntry(targetId)) {
      const body = box.querySelector('[data-alt-eid="' + targetId + '"]');
      el = body ? body.closest('.alt-row') : null;
    }
    if (el) {
      scrollIntoViewIn($('#entriesScroll'), el, {
        align: 'top',
        offset: 20,
        smooth: false,
      });
      flashEl(el);
    }

    /* ★ 先定位，再挂分页哨兵。
       否则目标窗口的顶部哨兵一开始就在视口里，IntersectionObserver
       会立刻 loadEarlier，插入旧记录后再纠正滚动 —— 看起来就是
       “定位后突然往下跳”。
       ★ 哨兵挂载不能依赖 el：变体/找不到行时也要能继续分页。 */
    if (document.getElementById('loadEarlier')) armLoadEarlier(n);
    if (document.getElementById('loadLater')) armLoadLater(n);
  });
}

export function updateTopCount() {
  const n = findNode(Store.ui.selectedId);
  const el = $('#topCount');
  if (!n || !el) return;
  if (n.silent && !n._entriesLoaded) {
    const mCnt = Array.isArray(n._entryFiles) ? n._entryFiles.length : 0;
    el.textContent = mCnt ? ('静默 · ' + mCnt + ' 个月') : '静默话题';
  } else if (n._allLoaded === false && Array.isArray(n._entryFiles) && n._entryFiles.length) {
    el.textContent = '已加载 ' + n.entries.length + ' 条 / ' + n._entryFiles.length + ' 个月';
  } else {
    el.textContent = n.entries.length + ' 条记录';
  }
}

export function appendEntry(n, e) {
  setLastAdded(e.id);
   /* ★ 改成：确保 map 存在 → 增量 bump。
     不要再清 null —— 清了就丢增量更新的入口。 */
  ensureGlobalMeta();
  addGlobalMetaFor(e);
  const wasWindow = isDirectWindow();
  const box = $('#entries');
  if (Store.ui.merged || wasWindow || !box.querySelector('.entry-row')) {
    renderEntries();
    if (wasWindow) {
      const s = $('#entriesScroll');
      const sid = n.id;
      [0, 60, 180, 400].forEach(t => setTimeout(() => {
        if (Store.ui.selectedId === sid) scrollToBottom(s, false);
      }, t));
    }
    clearLastAdded();
    return;
  }
  const prev = n.entries[n.entries.length - 2];
  const showDay = !prev || dayKeyOfEntry(prev) !== dayKeyOfEntry(e);
  const idx = n.entries.length - 1;
  box.insertAdjacentHTML('beforeend', entryBlockHTML(e, idx, n, showDay));
  const newRow = box.lastElementChild;
  hydrateImages(newRow);
  refreshMetaForRefs(e);
  Store.ui.loadedEnd = n.entries.length;

  const s = $('#entriesScroll');
  scrollToBottom(s, false);
  clearLastAdded();
  const sid = n.id;
  [60, 180, 400].forEach(t => setTimeout(() => {
    if (Store.ui.selectedId === sid) scrollToBottom(s, false);
  }, t));
  updateScrollBtn();
  rebuildPinRowMap();
}


export function removeEntryRow(eid, n) {
  const box = $('#entries');
  const row = box.querySelector('.entry-row[data-eid="' + eid + '"]');
  if (!row) { renderEntries(); return; }
  /* 变体组行被删时整行重绘，避免误删其余兄弟版本或漏更新页码 */
  if (row.classList.contains('alt-row')) {
    renderEntries();
    return;
  }
  const dk = row.dataset.day;
  row.remove();
  if (Store.ui.loadedEnd > Store.ui.loadedStart) {
    Store.ui.loadedEnd--;
  }
  if (!box.querySelector('.entry-row[data-day="' + dk + '"]')) {
    const chip = box.querySelector('.day-chip[data-day="' + dk + '"]');
    if (chip) chip.remove();
  }
  if (!box.querySelector('.entry-row')) renderEntries();
  else rebuildPinRowMap(); 
}

function replaceRow(eid, n) {
  const row = document.querySelector('#entries .entry-row[data-eid="' + eid + '"]');
  if (!row) return false;
  const hit = findEntry(eid);
  if (!hit || hit.node !== n) return false;
  const ent = hit.e;

  /* 变体行：只替换"当前这一版"的 .entry —— 行结构、翻页条、其它版本全部保留，
     否则 replaceRow 会返回 false，触发整窗重绘（编辑时视口会跳）。 */
  const altBody = row.classList.contains('alt-row')
    ? row.querySelector('[data-alt-body][data-alt-eid="' + eid + '"]')
    : null;
  const oldEntry = altBody
    ? altBody.querySelector(':scope > .alt-line > .entry')
    : row.querySelector(':scope > .entry');
  if (!oldEntry) return false;

  const tmp = document.createElement('div');
  /* 主视角“我”的消息要隐藏发送者前缀，局部替换时也要保持一致 */
  const owner = n && n.owner;
  const sp = owner ? parseSenderPrefix(ent.text) : null;
  tmp.innerHTML = entryInnerHTML(ent, n, { stripSender: !!(sp && sp.name === owner) });
  const newEntry = tmp.firstElementChild;

  /* 就地替换，外层 .entry-row / .tools / .fold-ctrl / data-* 全部保留 */
  oldEntry.replaceWith(newEntry);
  hydrateImages(newEntry);
  return true;
}




/* 全屏界面里 .pp-card 的右键 —— 只读菜单（复制类操作） */
document.addEventListener('contextmenu',e=>{
    if(e.defaultPrevented)return;                    /* 主区 / 树已经处理过 */
    const sel=window.getSelection();
    if(sel&&sel.type==='Range'&&sel.toString().trim().length)return;
    const card=e.target.closest('.pp-card[data-eid]');
    if(!card)return;
    e.preventDefault();
    const hit=findEntry(card.dataset.eid);if(!hit)return;
    openMenuAt(e.clientX,e.clientY,buildEntryMenuItems(hit,{readonly:true}));
  });
  

/* ============================================================
 * 事件绑定
 * ============================================================ */

/* #entries 上的所有交互统一转给 entries-ops 的路由 */
$('#entries').addEventListener('click', e => handleEntriesClick(e));


$('#entries').addEventListener('contextmenu', e => {
  if (Store.ui.editingEntry) return;
  const sel = window.getSelection();
  if (sel && sel.type === 'Range' && sel.toString().trim().length) return;
  const row = e.target.closest('.entry-row[data-eid]'); if (!row) return;
  e.preventDefault();
  const hit = findEntry(row.dataset.eid); if (!hit) return;
  openMenuAt(e.clientX, e.clientY, buildEntryMenuItems(hit, { readonly: false }));
});

$('#entries').addEventListener('dblclick', e => {
  /* 所有按钮/链接/输入控件/计数徽章/翻页/引用头都不进入回复态。 */
  if (e.target.closest(
    'button, a, input, textarea, select, label, [role="button"], [contenteditable="true"], ' +
    '.meta-row, .tools, .fold-ctrl, .md-mirror, .md-quote.collapsible, .relevance-head'
  )) return;
  if (e.target.closest('img.eimg')) return;
  if (e.target.closest('.sticker-stub')) return;
  if (e.target.closest('a')) return;
  if (e.target.closest('.md-pre-copy')) return;
  if (Store.ui.editingEntry) return;
  if (e.target.closest('.tools')) return;
  if (e.target.closest('.reply-badge')) return; 
  if (e.target.closest('.relevance-badge')) return;   // ★ 新增
  if (e.target.closest('.mirror-badge'))    return;   // ★ 新增
  const row = e.target.closest('.entry-row'); if (!row) return;
  const hit = findEntry(row.dataset.eid); if (!hit) return;
  D.setReply(hit.e);
});

$('#entriesScroll').addEventListener('scroll', () => {
  const sc = $('#entriesScroll');
  if (Store.ui.selectedId && !Store.ui.merged) {
    rememberScroll(Store.ui.selectedId, sc.scrollTop);
  }
  if (dateJumpRaf) return;
  dateJumpRaf = requestAnimationFrame(() => {
    dateJumpRaf = null;
    /* 批量读布局 → 批量写 DOM，避免单帧多次强制回流 */
    const scRect = sc.getBoundingClientRect();
    const dateInfo = measureDateInfo(scRect);
    const btnState = measureScrollBtn(sc, scRect);
    applyDateJump(dateInfo);
    applyScrollBtn(btnState);
    syncPinCursorFromScroll(scRect);
  });
}, { passive: true });

$('#multiBar').addEventListener('click', e => {
  if (e.target.closest('.mb-fold')) { doFold(); return; }
  if (e.target.closest('.mb-move')) { moveSelectedTo(); return; }
  if (e.target.closest('.mb-cancel')) { clearMultiSelect(); return; }
});



// entries.js 末尾


wirePins({
  renderEntries,
  renderAll: (...a) => D.renderAll(...a),
});

wireOps({
  replaceRow,
  renderEntries,
  removeEntryRow,
  updateTopCount,

  renderPins,
  toggleEntryPin,
  setReply:  (...a) => D.setReply(...a),   // 转发 composer 注入
  setRelevance: (...a) => D.setRelevance(...a),   // ★
  renderAll: (...a) => D.renderAll(...a),  // 转发 app 注入
  select: (...a) => D.select(...a),
});
wireEntriesJump({
  renderEntries,
  showAround: renderEntriesAround,
  activateAlt: activateAltEntry,
  onSliceLoaded: rebuildPinRowMap,
  hasOlderMonths,
  hasNewerMonths,
  loadOlderMonth: async n => {
    const r = await loadOlderMonth(n);
    if (r && r.added > 0) { resetMeta(); updateTopCount(); }
    return r;
  },
  loadNewerMonth: async n => {
    const r = await loadNewerMonth(n);
    if (r && r.added > 0) { resetMeta(); updateTopCount(); }
    return r;
  },
  ensureMonthForKey: async (n, mk, withNeighbors) => {
    const r = await loadSpecificMonth(n, mk, withNeighbors);
    if (r && r.added > 0) { resetMeta(); updateTopCount(); }
    return r;
  },
});