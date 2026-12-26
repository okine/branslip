'use strict';
/* ================= entries-date.js =================
 * 日期跳转：
 *   - 滚动时同步右下角"当前日期"chip
 *   - 点击 chip 弹出日期菜单（含"选择日期…"按钮 + 有记录的日期列表）
 *   - 菜单顶部按钮 → 系统日期选择器
 *
 * 对外：
 *   updateDateJump()   由 #entriesScroll scroll 调用
 *   openDatePicker()   由 #dateJump click 调用
 *
 * 模块加载时自动绑定 #dateJump 的 click。
 */

import { $, esc } from './utils.js';
import { Store } from './store.js';
import { toast, makeEscapable, wireOutsideClose } from './ui.js';
import { openCalendarPicker } from './calendar.js';
import { openTimelinePanel } from './timeline.js';
import { readTimeline } from './io.js';
import { monthKeyFromFile, loadSpecificMonth } from './loader.js';
import { jumpToRow } from './entries-jump.js';
import { dayKey, dayKeyNum, fmtDay, fmtDayOfEntry, fmtTimeOfEntry, dayKeyOfEntry, monthKeyOfEntry, monthKeyFromDayKey, monthFileName } from './format.js';
import { isReplyMessage, parseAltHeader, stripQuoteHeader, stripImages } from './md.js';

let dateJumpTimer = null;
let dateJumpHovered = false;
let dateMenuClose = null;
const DATE_JUMP_HIDE_MS = 1800;

/* ---------- 滚动时同步 chip ---------- */

function currentMidDay(preScRect) {
  const sc = $('#entriesScroll');
  if (!sc) return null;
  const chips = [...sc.querySelectorAll('.day-chip[data-day]')];
  if (!chips.length) return null;
  const scRect = preScRect || sc.getBoundingClientRect();
  const midY = scRect.top + scRect.height / 2;
  let cur = chips[0];
  for (const c of chips) {
    if (c.getBoundingClientRect().top <= midY) cur = c;
    else break;
  }
  return cur;
}

/* 视口顶部第一条可见记录（二分查找 O(log N)，避免每帧线性扫全表）。
   直接读可见行，同一天内滚动也能立刻给出当前日期，且与顶部 day-chip 对齐。 */
function visibleEntry(preScRect) {
  const sc = $('#entriesScroll');
  if (!sc) return null;
  const rows = sc.querySelectorAll('.entry-row[data-eid]');
  if (!rows.length) return null;
  const scRect = preScRect || sc.getBoundingClientRect();
  let lo = 0, hi = rows.length - 1, hitIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = rows[mid].getBoundingClientRect();
    if (r.bottom <= scRect.top + 1) {
      lo = mid + 1;
    } else {
      hitIdx = mid;
      hi = mid - 1;
    }
  }
  if (hitIdx < 0) return null;
  const row = rows[hitIdx];
  if (row.getBoundingClientRect().top >= scRect.bottom) return null;
  const hit = Store.entry(row.dataset.eid);
  return (hit && hit.e) ? hit.e : null;
}

function currentDateInfo(preScRect) {
  const e = visibleEntry(preScRect);
  if (e) {
    return { day: dayKeyOfEntry(e), text: fmtDayOfEntry(e) };
  }
  /* 兜底：没有可见行时（空列表/加载中）仍按日期分隔条定位 */
  const chip = currentMidDay(preScRect);
  if (chip) return { day: chip.dataset.day, text: chip.textContent };
  return null;
}

export function measureDateInfo(preScRect) {
  return currentDateInfo(preScRect);
}

function scheduleHideDateJump(jump) {
  clearTimeout(dateJumpTimer);
  if (dateJumpHovered) return;
  dateJumpTimer = setTimeout(() => {
    if (!dateJumpHovered) jump.classList.remove('on');
  }, DATE_JUMP_HIDE_MS);
}

export function applyDateJump(info) {
  const jump = $('#dateJump'); if (!jump) return;
  if (!info) { jump.classList.remove('on'); return; }
  jump.textContent = info.text;
  jump.dataset.day = info.day;
  jump.classList.add('on');
  scheduleHideDateJump(jump);
}

export function updateDateJump() {
  applyDateJump(measureDateInfo());
}

/* ---------- 打开日期菜单 / 对话导航 ---------- */

const AI_SOURCES = new Set(['deepseek', 'claude', 'qwen', 'gemini', 'chatgpt', 'openai']);
let navTab = 'date';

function isAiTopic(n) {
  return AI_SOURCES.has(String((n && n.source) || ''));
}

/* LLM 对话的“对话列表”= 用户提问节点；assistant 回复带引用头，直接跳过。 */
function conversationItems(n) {
  const out = [];
  if (!n) return out;
  for (const e of n.entries) {
    const text = String(e.text || '');
    if (!text.trim() || text.startsWith(':::system')) continue;
    if (isReplyMessage(text) || parseAltHeader(text)) continue;
    const preview = stripQuoteHeader(stripImages(text)).replace(/\s+/g, ' ').trim();
    if (!preview) continue;
    const chars = Array.from(preview);
    const short = chars.length > 10 ? chars.slice(0, 10).join('') + '…' : preview;
    const tip = chars.length > 20 ? chars.slice(0, 20).join('') + '…' : preview;
    out.push({ e, short, tip });
  }
  return out;
}

function currentChatEntry(items) {
  const visible = visibleEntry();
  if (!visible) return null;
  let best = null;
  for (const it of items) {
    if (it.e.createdAt <= visible.createdAt) best = it;
    else break;
  }
  return best;
}

function dateBodyHTML(uniq, curDay, unloadedMonths) {
  let head = '';
  if (Array.isArray(unloadedMonths) && unloadedMonths.length) {
    head = unloadedMonths.map(mk =>
      '<button type="button" data-load-month="' + esc(mk) + '" title="点击按需加载该月记录">' +
      esc(mk) + ' · 按需加载</button>'
    ).join('');
  }
  return head + uniq.map(([d, t]) =>
    '<button type="button" data-day="' + d + '"' +
      (d === curDay ? ' class="cur"' : '') + '>' + esc(t) + '</button>'
  ).join('');
}

function chatBodyHTML(items, activeId) {
  if (!items.length) return '<div class="hint">这个话题还没有可列出的对话</div>';
  const shown = items.slice(0, 500);
  let h = shown.map(it =>
    '<button type="button" class="date-chat-item' +
      (it.e.id === activeId ? ' cur' : '') +
      '" data-eid="' + esc(it.e.id) + '"' +
      ' data-chat-tip="' + esc(it.tip) + '">' +
      '<span class="date-chat-preview">' + esc(it.short) + '</span>' +
      '<span class="date-chat-time">' +
        esc(fmtDayOfEntry(it.e)) + ' ' + esc(fmtTimeOfEntry(it.e)) +
      '</span></button>'
  ).join('');
  if (items.length > shown.length) {
    h += '<div class="hint">只显示前 ' + shown.length + ' 条，共 ' + items.length + ' 条</div>';
  }
  return h;
}

/* 悬浮预览：截取前 20 字，放在条目左侧，避免被菜单滚动区裁掉。 */
function makeChatPeek() {
  const el = document.createElement('div');
  el.className = 'chat-peek';
  document.body.appendChild(el);
  return el;
}

function positionChatPeek(peek, item) {
  if (!peek || !item) return;
  const r = item.getBoundingClientRect();
  const pw = peek.offsetWidth, ph = peek.offsetHeight;
  let left = r.left - pw - 8;
  if (left < 8) left = Math.min(innerWidth - pw - 8, r.right + 8);
  let top = r.top + r.height / 2 - ph / 2;
  top = Math.max(8, Math.min(top, innerHeight - ph - 8));
  peek.style.left = Math.max(8, left) + 'px';
  peek.style.top = top + 'px';
}

export function openDatePicker() {
  const sc = $('#entriesScroll');
  const n = Store.node(Store.ui.selectedId);
  const hasFiles = Array.isArray(n && n._entryFiles) && n._entryFiles.length > 0;
  if (!sc || !n || (!n.entries.length && !hasFiles)) return;

  if (dateMenuClose) dateMenuClose();

  /* 已加载的日期 + 尚未加载的历史月份（按需点击加载，不必一次读完全部历史） */
  const dayMap = new Map();
  for (const e of n.entries) {
    const k = dayKeyOfEntry(e);
    if (!dayMap.has(k)) dayMap.set(k, fmtDayOfEntry(e));
  }
  const uniq = [...dayMap.entries()]
    .sort((a, b) => dayKeyNum(a[0]) - dayKeyNum(b[0]));
  const unloadedMonths = (n._allLoaded === false && Array.isArray(n._entryFiles))
    ? n._entryFiles
        .filter(fn => !(n._loadedFiles && n._loadedFiles.has(fn)))
        .map(monthKeyFromFile)
        .filter(Boolean)
    : [];
  if (!uniq.length && !unloadedMonths.length) return;

  const curInfo = currentDateInfo();
  const curDay = (curInfo && curInfo.day) || (uniq.length ? uniq[uniq.length - 1][0] : '');
  const showChat = isAiTopic(n);
  const chat = showChat ? conversationItems(n) : [];
  if (showChat && navTab === 'chat') {
    const active = currentChatEntry(chat);
    if (active) navTab = 'chat';
  }

  const menu = document.createElement('div');
  menu.className = 'date-menu';
  menu.innerHTML =
    '<div class="date-menu-head">' +
      '<button type="button" data-open-calendar>📅 选择日期</button>' +
    '</div>' +
    (showChat
      ? '<div class="date-menu-tabs">' +
          '<button type="button" data-nav-tab="date"' +
            (navTab === 'date' ? ' class="on"' : '') + '>日期</button>' +
          '<button type="button" data-nav-tab="chat"' +
            (navTab === 'chat' ? ' class="on"' : '') + '>对话</button>' +
        '</div>'
      : '') +
    '<div class="date-menu-body"></div>';
  document.body.appendChild(menu);

  const ac = new AbortController();
  const close = makeEscapable(() => {
    if (peek.isConnected) peek.remove();
    if (menu.isConnected) menu.remove();
    ac.abort();
    if (dateMenuClose === close) dateMenuClose = null;
  });
  dateMenuClose = close;

  const body = menu.querySelector('.date-menu-body');
  const peek = makeChatPeek();
  const hidePeek = () => { peek.classList.remove('on'); };
  const showPeek = (item) => {
    const text = item.dataset.chatTip || '';
    if (!text) { hidePeek(); return; }
    peek.textContent = text;
    peek.classList.add('on');
    positionChatPeek(peek, item);
  };
  body.addEventListener('pointerover', ev => {
    const item = ev.target.closest('.date-chat-item');
    if (item) showPeek(item);
  });
  body.addEventListener('pointerout', ev => {
    const item = ev.target.closest('.date-chat-item');
    if (item && !item.contains(ev.relatedTarget)) hidePeek();
  });
  body.addEventListener('scroll', hidePeek, { passive: true });
  const renderBody = () => {
    hidePeek();
    if (showChat && navTab === 'chat') {
      const active = currentChatEntry(chat);
      body.innerHTML = chatBodyHTML(chat, active && active.e.id);
      const cur = body.querySelector('.cur');
      if (cur) body.scrollTop = Math.max(0, cur.offsetTop - body.clientHeight / 2 + cur.offsetHeight / 2);
    } else {
      body.innerHTML = dateBodyHTML(uniq, curDay, unloadedMonths);
      const cur = body.querySelector('.cur');
      if (cur) body.scrollTop = Math.max(0, cur.offsetTop - body.clientHeight / 2 + cur.offsetHeight / 2);
    }
  };

  /* 先按日期列表量一次宽度并锁死：切到“对话”时面板不再变宽。 */
  body.innerHTML = dateBodyHTML(uniq, curDay, unloadedMonths);
  const dateWidth = Math.ceil(menu.getBoundingClientRect().width);
  if (dateWidth) menu.style.width = dateWidth + 'px';
  renderBody();

  /* tab 切换 */
  menu.querySelectorAll('[data-nav-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      const t = btn.dataset.navTab;
      if (t !== 'date' && t !== 'chat') return;
      navTab = t;
      menu.querySelectorAll('[data-nav-tab]').forEach(b =>
        b.classList.toggle('on', b.dataset.navTab === t));
      renderBody();
    });
  });

  /* 列表点击 → 跳转（支持点击未加载月份按需加载并跳转） */
  body.addEventListener('click', async ev => {
    const lm = ev.target.closest('[data-load-month]');
    if (lm) {
      const mk = lm.dataset.loadMonth;
      lm.disabled = true;
      lm.textContent = mk + ' · 加载中…';
      try {
        await loadSpecificMonth(n, mk, false);
        const firstInMonth = n.entries.find(e => monthKeyOfEntry(e) === mk);
        if (firstInMonth) {
          close();
          jumpToRow(n, firstInMonth.id);
        } else {
          /* 该月文件为空时，回退到距离该月 1 日最近的较晚有记录日期 */
          const y = +mk.slice(0, 4), m = +mk.slice(5, 7) - 1;
          const res = await resolveDateJumpTarget(n, y + '-' + m + '-1');
          close();
          if (res.entry) {
            jumpToRow(n, res.entry.id);
            toast(mk + ' 月无记录，已跳到 ' + fmtDayOfEntry(res.entry));
          } else {
            toast(mk + ' 月及之后没有可跳转的记录');
          }
        }
      } catch (e) {
        lm.disabled = false;
        lm.textContent = mk + ' · 按需加载';
        toast('加载月份失败：' + ((e && e.message) || e));
      }
      return;
    }
    const day = ev.target.closest('[data-day]');
    if (day) { close(); jumpToDay(sc, day.dataset.day); return; }
    const chatItem = ev.target.closest('[data-eid]');
    if (chatItem) {
      jumpToRow(n, chatItem.dataset.eid);
    }
  });

  /* "选择日期"按钮 → 自定义日历选择器 */
  menu.querySelector('[data-open-calendar]').addEventListener('click', ev => {
    ev.stopPropagation();
    close();
    openCustomCalendar(sc, curDay);
  });

  /* 点击外部关闭 —— 用 signal 绑定，close 时一起摘掉。
     注意：绝不绑 pointerleave，否则触屏抬手会先于 click 销毁菜单，
     导致「选择日期」和列表项全部点不开。 */
  wireOutsideClose(menu, close, ac.signal, t => t.id === 'dateJump');
}


/* ---------- 跳到某天（无消息时跳到最近的较晚有消息日期） ---------- */

/**
 * 在已有条目数组里查找目标日期：
 *  - 目标当天有记录 → 返回当天第一条（exact: true）
 *  - 目标当天无记录 → 返回距离最近的较晚有记录日期的第一条（exact: false）
 *  - 目标日及之后都无记录 → entry: null
 */
export function findJumpTarget(entries, targetKey) {
  if (!Array.isArray(entries) || !entries.length) return { entry: null, exact: false };
  const targetNum = dayKeyNum(targetKey);
  if (!Number.isFinite(targetNum)) return { entry: null, exact: false };
  let later = null;
  let laterNum = Infinity;
  for (const e of entries) {
    const dn = dayKeyNum(dayKeyOfEntry(e));
    if (!Number.isFinite(dn)) continue;
    if (dn === targetNum) return { entry: e, exact: true };
    if (dn > targetNum && dn < laterNum) {
      later = e;
      laterNum = dn;
    }
  }
  return later ? { entry: later, exact: false } : { entry: null, exact: false };
}

/**
 * 懒加载感知的日期解析：按需读取目标月（含相邻跨时区兜底月）；
 * 若当天无记录，则沿盘上未加载月份升序找到真正距离最近的较晚有记录日期。
 */
export async function resolveDateJumpTarget(node, key, loadMonthFn = loadSpecificMonth) {
  if (!node) return { entry: null, exact: false };
  const targetNum = dayKeyNum(key);
  const mk = monthKeyFromDayKey(key);
  if (!Number.isFinite(targetNum) || !mk) return { entry: null, exact: false };

  if (node._allLoaded === false) {
    const isLoaded = fn => !!(node._loadedFiles && node._loadedFiles.has(fn));
    const files = Array.isArray(node._entryFiles) ? node._entryFiles : [];

    /* 1. 先按需加载目标月及前后相邻月（覆盖跨时区边界与 _记录.md） */
    try { await loadMonthFn(node, mk, true); } catch (e) {}

    let hit = findJumpTarget(node.entries, key);
    if (hit.exact) return hit;

    /* 2. 目标日无记录：如果磁盘上在 [mk, 当前已找到较晚月] 之间还有未加载月份，
          按时间升序逐月按需加载，一找到有效较晚记录就停。 */
    let upperMk = hit.entry ? monthKeyOfEntry(hit.entry) : null;
    for (const fn of files) {
      if (isLoaded(fn)) continue;
      const fm = monthKeyFromFile(fn);
      if (!fm) continue;
      if (fm < mk) continue;
      if (upperMk && fm > upperMk) break;
      try { await loadMonthFn(node, fm, false); } catch (e) {}
      hit = findJumpTarget(node.entries, key);
      if (hit.exact) return hit;
      if (hit.entry) {
        const foundMk = monthKeyOfEntry(hit.entry);
        upperMk = foundMk;
        if (foundMk <= fm) return hit;
      }
    }
    return hit;
  }

  return findJumpTarget(node.entries, key);
}

function jumpToDay(sc, key) {
  const n = Store.node(Store.ui.selectedId);
  if (!n) return;
  const hit = findJumpTarget(n.entries, key);
  if (hit.entry) {
    jumpToRow(n, hit.entry.id);
    if (!hit.exact) toast('那天没有记录，已跳到 ' + fmtDayOfEntry(hit.entry));
  } else {
    toast('那天及之后没有记录');
  }
}

async function openCustomCalendar(sc, currentDayKey) {
  const n = Store.node(Store.ui.selectedId);
  const entryDays = new Set();
  if (n) for (const e of n.entries) entryDays.add(dayKeyOfEntry(e));

  /* 读已有区间（只用于显示） */
  let ranges = [];
  try {
    ranges = (await readTimeline()).ranges;
  } catch (e) {}

  const rect = sc.getBoundingClientRect();

  openCalendarPicker({
    current: currentDayKey,
    entryDays,
    ranges,
    anchorX: rect.right - 320,
    anchorY: rect.top + 40,

    onPick: (k) => pickDayAndJump(sc, k),
    onOpenTimeLine: () => openTimelinePanel(),
  });
}

async function pickDayAndJump(sc, key) {
  const n = Store.node(Store.ui.selectedId);
  if (!n) { toast('还没有任何记录'); return; }

  const res = await resolveDateJumpTarget(n, key);
  if (res.entry) {
    jumpToRow(n, res.entry.id);
    if (!res.exact) toast('那天没有记录，已跳到 ' + fmtDayOfEntry(res.entry));
    return;
  }

  if (!n.entries.length) toast('还没有任何记录');
  else toast('那天及之后没有记录');
}
/* ---------- 事件绑定（模块加载时执行一次） ---------- */

const dateJumpEl = $('#dateJump');
if (dateJumpEl) {
  dateJumpEl.addEventListener('click', openDatePicker);
  dateJumpEl.addEventListener('pointerenter', ev => {
    if (ev.pointerType && ev.pointerType !== 'mouse') return;
    dateJumpHovered = true;
    clearTimeout(dateJumpTimer);
  });
  dateJumpEl.addEventListener('pointerleave', ev => {
    if (ev.pointerType && ev.pointerType !== 'mouse') return;
    dateJumpHovered = false;
    if (dateJumpEl.classList.contains('on')) scheduleHideDateJump(dateJumpEl);
  });
}