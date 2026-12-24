'use strict';
/* ================= ref-preview.js =================
 * 内部引用（.md-ref）的悬停预览卡片。
 *
 * 悬停在 .md-ref 上 200ms → 弹出卡片，显示目标记录 / 话题的预览。
 *
 * 对外：
 *   hideRefPreview()   主动隐藏（滚动 / 失焦 / 切窗口等场景）
 *
 * 依赖：utils / format / mutate / md / tree-utils
 */

import { esc } from './utils.js';
import { fmtStamp, entryBlockId } from './format.js';
import { stripImages, stripQuoteHeader } from './md.js';
import { Store } from './store.js';
import { findTopicByRefId, findByPath } from './tree-utils.js';

let previewTimer = null;
let previewCard = null;
let previewAnchor = null;
let touchTimer = null;
let touchRef = null;
let touchStart = null;
let touchLong = false;
let suppressClick = false;

/* ---------- 主逻辑 ---------- */

function showRefPreview(ref) {
  hideRefPreview();

  const tid   = ref.dataset.topicId;
  const path  = ref.dataset.path;
  const bid   = ref.dataset.block;

  let node = null, entry = null;
  if (tid)       node = findTopicByRefId(tid);
  else if (path) node = findByPath(path.split(/[\/\u001f]/).join('\u0001'));

  if (!node) {
    showCard(ref, '<div class="ref-preview-empty">引用的内容已不存在</div>');
    return;
  }

  if (node.silent && !node._entriesLoaded) {
    showCard(ref,
      '<div class="ref-preview-head">' + esc(node.title) + '</div>' +
      '<div class="ref-preview-empty">目标消息在静默话题中</div>' +
      '<div class="ref-preview-silent-hint">该话题启动和搜索时不加载记录。' +
      '打开话题并点击「加载记录」后才能预览。</div>');
    return;
  }

  if (bid) {
    /* 优先匹配目标话题内的条目，避免汇总话题/跨话题同 blockId 冲突串台；
       仅当目标话题内找不到时再回退全局 blockIndex。 */
    const hit = Store.blockEntry(bid);
    if (hit && hit.e && hit.node === node) {
      entry = hit.e;
    } else {
      const local = node.entries.find(e => entryBlockId(e) === bid);
      if (local) {
        entry = local;
      } else if (hit && hit.e) {
        entry = hit.e;
        if (hit.node) node = hit.node;
      }
    }
  }

  if (bid && !entry) {
    showCard(ref, '<div class="ref-preview-empty">引用的记录已不存在</div>');
    return;
  }

  let html;
  if (entry) {
    const preview = (stripQuoteHeader(stripImages(entry.text)).trim() || '[图]').slice(0, 240);
    html = '<div class="ref-preview-head">' + esc(node.title) + '</div>' +
           '<div class="ref-preview-time">' + fmtStamp(entry.createdAt) + '</div>' +
           '<div class="ref-preview-body">' + esc(preview) + '</div>';
  } else {
    const recent = node.entries.slice(-3);
    html = '<div class="ref-preview-head">' + esc(node.title) + '</div>' +
           '<div class="ref-preview-time">' + node.entries.length + ' 条记录</div>' +
           '<div class="ref-preview-body">' +
             recent.map(e => '· ' + esc(stripQuoteHeader(stripImages(e.text)).slice(0, 60)))
               .join('<br>') +
           '</div>';
  }

  showCard(ref, html);
}

function showCard(anchor, html) {
  previewCard = document.createElement('div');
  previewCard.className = 'ref-preview';
  previewCard.innerHTML = html;
  document.body.appendChild(previewCard);

  /* 内容真的溢出时，才给 body 加 .overflow */
  const body = previewCard.querySelector('.ref-preview-body');
  if (body && body.scrollHeight > body.clientHeight + 2) {
    body.classList.add('overflow');
  }

  const r = anchor.getBoundingClientRect();
  const cardW = previewCard.offsetWidth;
  const cardH = previewCard.offsetHeight;

  let left = Math.min(r.left, innerWidth - cardW - 12);
  left = Math.max(12, left);

  let top = r.bottom + 6;
  if (top + cardH > innerHeight - 12) top = r.top - cardH - 6;

  previewCard.style.left = left + 'px';
  previewCard.style.top  = top  + 'px';
}

export function hideRefPreview() {
  clearTimeout(previewTimer);
  previewTimer = null;
  if (previewCard) { previewCard.remove(); previewCard = null; }
  previewAnchor = null;
}

/* ---------- 事件 ---------- */

document.addEventListener('pointerover', e => {
  /* 触屏不用 hover；长按由下面的 touch 逻辑处理 */
  if (e.pointerType === 'touch') return;
  /* 鼠标移到卡片上 → 取消隐藏（虽然卡片 pointer-events:none，一般不会触发） */
  if (e.target.closest('.ref-preview')) {
    clearTimeout(previewTimer);
    return;
  }
  const ref = e.target.closest('.md-ref');
  if (!ref || ref === previewAnchor) return;
  previewAnchor = ref;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => showRefPreview(ref), 200);
});

document.addEventListener('pointerout', e => {
  if (e.pointerType === 'touch' && touchLong) return;
  const ref = e.target.closest('.md-ref');
  if (!ref) return;
  if (e.relatedTarget && e.relatedTarget.closest('.ref-preview')) return;
  hideRefPreview();
});

/* ---------- 触屏长按预览 ---------- */

document.addEventListener('pointerdown', e => {
  if (e.pointerType !== 'touch') return;
  const ref = e.target.closest('.md-ref');
  if (!ref) {
    clearTimeout(touchTimer);
    touchTimer = null;
    touchRef = null;
    touchStart = null;
    touchLong = false;
    hideRefPreview();
    return;
  }
  clearTimeout(touchTimer);
  touchRef = ref;
  touchStart = { x: e.clientX, y: e.clientY };
  touchLong = false;
  touchTimer = setTimeout(() => {
    touchLong = true;
    showRefPreview(ref);
  }, 450);
}, { passive: true });

document.addEventListener('pointermove', e => {
  if (e.pointerType !== 'touch' || !touchRef || !touchStart) return;
  const dx = e.clientX - touchStart.x;
  const dy = e.clientY - touchStart.y;
  if (dx * dx + dy * dy > 100) {
    clearTimeout(touchTimer);
    touchTimer = null;
    touchRef = null;
  }
}, { passive: true });

document.addEventListener('pointerup', e => {
  if (e.pointerType !== 'touch' || !touchRef) return;
  clearTimeout(touchTimer);
  touchTimer = null;
  if (touchLong) suppressClick = true;
  touchRef = null;
}, { passive: true });

document.addEventListener('pointercancel', () => {
  clearTimeout(touchTimer);
  touchTimer = null;
  touchRef = null;
  touchLong = false;
}, { passive: true });

/* 长按已经显示预览后，抬手那一下不要再触发链接跳转 */
document.addEventListener('click', e => {
  if (suppressClick && e.target.closest('.md-ref')) {
    e.preventDefault();
    e.stopPropagation();
    suppressClick = false;
    touchLong = false;
    return;
  }
  suppressClick = false;
}, true);

/* 阻止长按 .md-ref 时弹出系统文字选择 / 链接菜单 */
document.addEventListener('contextmenu', e => {
  if (e.target.closest('.md-ref')) e.preventDefault();
});

/* ★ 以下三条是"卡片不消失"的兜底 —— pointerout 在这些场景下不触发 */

/* 滚动：元素从鼠标下方移走。capture 收所有滚动（scroll 不冒泡） */
document.addEventListener('scroll', () => {
  clearTimeout(touchTimer);
  touchTimer = null;
  touchRef = null;
  touchStart = null;
  hideRefPreview();
}, { capture: true, passive: true });

/* 鼠标离开浏览器窗口 */
document.addEventListener('mouseleave', hideRefPreview);

/* 切换标签页 / 窗口失焦 */
window.addEventListener('blur', hideRefPreview);
