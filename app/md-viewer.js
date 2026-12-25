'use strict';
/* ================= md-viewer.js =================
 * 外部 Markdown 文档查看器（Windows / Android 系统「打开方式」入口）。
 *
 * 特点：
 *   - 独立全屏浮层（复用 openFullPage，z-index 高于启动页 #gate），
 *     不要求先连接笔记文件夹即可秒开阅读。
 *   - 复用时枝笺内置 Markdown + KaTeX + 代码块复制渲染管线。
 *   - 支持「预览 / 源码」切换、复制全文、以及最小版「保存到时枝笺」。
 *   - 桌面端支持同目录相对路径本地图片（经 Rust 安全路径校验只读加载）；
 *     Android content:// 单文件模式优雅降级为图片占位提示。
 *
 * 对外：
 *   wireMdViewer({ renderAll })
 *   openExternalMarkdown(fileObj)
 *   checkPendingExternalFile()
 *   renderExternalMarkdownBody(text, opts)    纯函数，供测试
 *   saveMarkdownToTopic(fileObj, topicId)     供测试与内部复用
 */

import { esc, uid } from './utils.js';
import { I } from './icons.js';
import { Store } from './store.js';
import { PLATFORM, invoke } from './platform.js';
import { Mutate } from './mutate.js';
import { monthKey } from './format.js';
import { renderMD, renderTextParts, syncMathOverflow } from './md.js';
import { persistMonthOf } from './io.js';
import { ensureTopicMetaLoaded, loadSpecificMonth, loadSilentTopic } from './loader.js';
import { enqueue } from './writer.js';
import { addGlobalMetaFor, removeGlobalMetaFor, resetMeta } from './meta-row.js';
import { openFullPage, toast, confirmDialog } from './ui.js';
import { openTopicPicker } from './ui-topicPicker.js';

const EXT_URL_RE = /^(?:https?:|data:image\/)/i;

let D = { renderAll: () => {} };
let activeViewer = null;

export function wireMdViewer(h) {
  Object.assign(D, h || {});
}

function isLocalDesktopFilePath(p) {
  const s = String(p || '').trim();
  if (!s) return false;
  if (/^(?:content|file|https?):/i.test(s)) return false;
  return PLATFORM.isTauri && !PLATFORM.isAndroid;
}

function mimeFromExt(path) {
  const ext = String(path || '').split('.').pop().toLowerCase();
  return {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    svg: 'image/svg+xml',
  }[ext] || 'application/octet-stream';
}

function formatByteSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}

/**
 * 纯渲染：把外部 Markdown 文本渲染成查看器 HTML。
 * - 外链图直接渲染 <img>；
 * - 桌面端真实文件路径允许相对路径本地图延迟水合（data-ext-src）；
 * - Android content:// 等无同级目录场景优雅提示，不破图。
 */
export function renderExternalMarkdownBody(text, opts) {
  opts = opts || {};
  const canLoadRelative = !!opts.canLoadRelative;
  const src = String(text || '');
  if (!src.trim()) {
    return '<div class="mdv-empty">（空文档）</div>';
  }
  return renderTextParts(
    src,
    p => {
      const imgPath = String(p.img || '').trim();
      const alt = String(p.alt || '');
      if (EXT_URL_RE.test(imgPath)) {
        return '<img class="mdv-img" src="' + esc(imgPath) + '" alt="' + esc(alt) + '">';
      }
      if (canLoadRelative && imgPath) {
        return '<img class="mdv-img loading" data-ext-src="' + esc(imgPath) +
          '" alt="' + esc(alt) + '">';
      }
      return '<div class="mdv-img-note">🖼 本地图片：' + esc(alt || imgPath) +
        '（外部单文件查看模式暂无法读取同级图片目录）</div>';
    },
    t => '<div class="mdv-chunk">' + renderMD(t, { noEmbed: true }) + '</div>'
  ).html;
}

function normalizeExternalRelPath(raw) {
  let s = String(raw || '').trim();
  try { s = decodeURIComponent(s); } catch (e) {}
  return s.replace(/^\.\//, '');
}

async function hydrateExternalImages(scope, baseFile, urlByRel) {
  if (!scope || !baseFile || !isLocalDesktopFilePath(baseFile)) return;
  const imgs = [...scope.querySelectorAll('img.mdv-img[data-ext-src]')];
  for (const img of imgs) {
    if (!img.isConnected) return;
    const rawRel = img.dataset.extSrc;
    if (!rawRel) continue;
    const rel = normalizeExternalRelPath(rawRel);
    const cachedUrl = urlByRel.get(rel);
    if (cachedUrl) {
      img.src = cachedUrl;
      img.classList.remove('loading');
      img.removeAttribute('data-ext-src');
      continue;
    }
    try {
      const b64 = await invoke('read_external_image_b64', { baseFile, rel });
      if (!img.isConnected) return;
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: mimeFromExt(rel) });
      const url = URL.createObjectURL(blob);
      /* 若并发期间已有缓存，回收本次新建 URL，防止重复占用 */
      const existing = urlByRel.get(rel);
      if (existing) {
        URL.revokeObjectURL(url);
        img.src = existing;
      } else {
        urlByRel.set(rel, url);
        img.src = url;
      }
      img.classList.remove('loading');
      img.removeAttribute('data-ext-src');
    } catch (e) {
      if (!img.isConnected) return;
      const note = document.createElement('div');
      note.className = 'mdv-img-note';
      note.textContent = '🖼 无法加载相对图片：' + rel;
      img.replaceWith(note);
    }
  }
}

/**
 * 最小版保存：把外部 Markdown 文档作为一条新记录追加到指定话题（自动遵守阶段一按月安全守卫）。
 */
export async function saveMarkdownToTopic(fileObj, topicId) {
  const node = Store.node(topicId);
  if (!node || !node._dir) throw new Error('找不到目标话题');
  const body = String((fileObj && fileObj.text) || '').trim();
  if (!body) throw new Error('文档内容为空，无需保存');

  if (node.silent && !node._entriesLoaded) {
    await loadSilentTopic(node);
  }
  await ensureTopicMetaLoaded(node);
  const now = Date.now();
  const mk = monthKey(now);
  if (node._allLoaded === false) {
    await loadSpecificMonth(node, mk, true);
  }

  const { entry } = Mutate.insertSorted(node, { id: uid(), text: body, createdAt: now });
  Store.indexEntry(entry, node);
  addGlobalMetaFor(entry);
  Store.touchData();

  const res = await enqueue(() => persistMonthOf(node, entry));
  if (res && res.ok === false) {
    /* 写盘失败时回滚内存条目与索引，避免“内存已保存但磁盘丢失” */
    Store.removeEntry(node, entry.id);
    removeGlobalMetaFor(entry);
    resetMeta();
    throw (res.err || new Error('写入磁盘失败'));
  }
  resetMeta();
  D.renderAll();
  return entry;
}

/** 打开外部 Markdown 全屏查看器。 */
export function openExternalMarkdown(fileObj) {
  if (!fileObj || typeof fileObj !== 'object') return null;

  /* 热启动打开新文件时先关掉旧查看器，避免叠加多层 */
  if (activeViewer) {
    const prev = activeViewer;
    activeViewer = null;
    try { prev.close(); } catch (e) {}
  }

  const name = String(fileObj.name || '').trim() || '未命名.md';
  const text = String(fileObj.text || '');
  const path = String(fileObj.path || '');
  const truncated = !!fileObj.truncated;
  const bytes = Number(fileObj.bytes) || 0;
  const canLoadRelative = isLocalDesktopFilePath(path);
  const charCount = text.replace(/\s+/g, '').length;

  let mode = 'preview';   /* 'preview' | 'source' */
  let saving = false;
  const urlByRel = new Map();

  const revokeUrls = () => {
    for (const url of urlByRel.values()) {
      try { URL.revokeObjectURL(url); } catch (e) {}
    }
    urlByRel.clear();
  };

  const api = openFullPage({
    title: name,
    actions: () =>
      '<button type="button" class="mdv-btn" data-mdv-mode>' +
        (mode === 'preview' ? '源码' : '预览') +
      '</button>' +
      '<button type="button" class="mdv-btn" data-mdv-copy>' + I.copy + '<span>复制</span></button>' +
      '<button type="button" class="mdv-btn primary" data-mdv-save' +
        (saving ? ' disabled' : '') + '>' + I.import +
        '<span>' + (saving ? '保存中…' : '保存') + '</span></button>',
    render: () => {
      const banner = truncated
        ? '<div class="mdv-banner">文件较大（' + esc(formatByteSize(bytes)) +
          '），为保证流畅当前仅载入前 5 MB 预览。</div>'
        : '';
      const metaParts = [charCount.toLocaleString() + ' 字'];
      if (bytes > 0) metaParts.push(formatByteSize(bytes));
      const meta = '<div class="mdv-meta">' + esc(metaParts.join(' · ')) + '</div>';
      const content = mode === 'source'
        ? '<pre class="mdv-source">' + esc(text) + '</pre>'
        : '<div class="mdv-body">' +
            renderExternalMarkdownBody(text, { canLoadRelative }) +
          '</div>';
      return '<div class="mdv-wrap">' + banner + meta + content + '</div>';
    },
    afterDraw: pageApi => {
      if (mode === 'preview') {
        syncMathOverflow(pageApi.el);
        if (canLoadRelative) hydrateExternalImages(pageApi.el, path, urlByRel);
      }
    },
    onClose: () => {
      revokeUrls();
      if (activeViewer === api) activeViewer = null;
    },
    onEvent: async (ev, pageApi) => {
      if (ev.target.closest('[data-mdv-mode]')) {
        mode = mode === 'preview' ? 'source' : 'preview';
        pageApi.redraw();
        return;
      }
      if (ev.target.closest('[data-mdv-copy]')) {
        try {
          await navigator.clipboard.writeText(text);
          toast('已复制全文');
        } catch (e) {
          toast('复制失败');
        }
        return;
      }
      if (ev.target.closest('[data-mdv-save]')) {
        if (saving) return;
        if (!Store.fs.ready) {
          toast('请先关闭查看器并连接笔记文件夹，再保存到时枝笺');
          return;
        }
        if (!text.trim()) {
          toast('文档为空，无需保存');
          return;
        }
        if (truncated) {
          const ok = await confirmDialog(
            '文档已被截断',
            '原文件超过 5 MB，当前仅载入了前 5 MB 内容。仍要将已载入部分保存到时枝笺吗？',
            { okText: '仍然保存', cancelText: '取消' }
          );
          if (!ok) return;
        }
        openTopicPicker({
          mode: 'single',
          title: '保存到哪个话题？',
          hint: '将「' + name + '」作为一条新记录保存到所选话题。',
          emptyText: '还没有可选的话题，请先新建一个话题',
          onPick: async topicId => {
            const target = Store.node(topicId);
            if (!target) { toast('找不到所选话题'); return; }
            if (target.silent && !target._entriesLoaded) {
              const ok = await confirmDialog(
                '目标为静默话题',
                '「' + target.title + '」当前为静默未加载状态，需要先加载记录再保存。继续吗？',
                { okText: '加载并保存', cancelText: '取消' }
              );
              if (!ok) return;
            }
            saving = true;
            pageApi.redraw();
            try {
              await saveMarkdownToTopic(fileObj, topicId);
              toast('已保存到「' + target.title + '」');
            } catch (e) {
              toast('保存失败：' + ((e && e.message) || e));
            } finally {
              saving = false;
              if (pageApi.el && pageApi.el.isConnected) pageApi.redraw();
            }
          },
        });
      }
    },
  });

  activeViewer = api;
  return api;
}

/** 启动或热激活时拉取系统「打开方式」传入的外部 Markdown 文件。 */
export async function checkPendingExternalFile() {
  try {
    if (PLATFORM.isAndroid) {
      const bridge = typeof window !== 'undefined' ? window.ShizhijianAndroid : null;
      if (!bridge || typeof bridge.takePendingOpenFile !== 'function') return false;
      const raw = bridge.takePendingOpenFile();
      if (!raw) return false;
      const fileObj = JSON.parse(raw);
      if (fileObj && typeof fileObj.text === 'string') {
        openExternalMarkdown(fileObj);
        return true;
      }
      return false;
    }

    if (PLATFORM.isTauri) {
      const fileObj = await invoke('take_pending_open_file');
      if (fileObj && typeof fileObj.text === 'string') {
        openExternalMarkdown(fileObj);
        return true;
      }
    }
  } catch (e) {
    console.warn('[md-viewer] 拉取外部 Markdown 失败:', e);
    toast('打开外部 Markdown 失败：' + ((e && e.message) || e));
  }
  return false;
}
