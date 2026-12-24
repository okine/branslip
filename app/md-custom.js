// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Okine
// 时枝笺 · BRANSLIP —— 见根目录 LICENSE



'use strict';
/* ================= md-custom.js =================
 * 自定义 Markdown 语法的预处理器。
 *
 * 覆盖：
 *   ```code```          代码块
 *   `inline`            行内代码
 *   :::think …:::       思考块
 *   ![[~tid#^bid]]      镜像
 *   [[~tid#^bid|alias]] 新引用
 *   [[path#^bid|alias]] 旧路径引用
 *   #标签
 *   <http://…>          autolink
 *   \(…\) \[…\]         LaTeX 定界符
 *   $$…$$ $…$           KaTeX 公式
 *
 * 契约：
 *   preprocess(src, { renderMirror?, resolveTopicRef?, noEmbed? })
 *     → { text, stash }
 *   postprocess(html, stash) → html
 *
 * 业务依赖通过 opts 注入，本模块零业务耦合。
 */

import { esc } from './utils.js';
import { topicRefIdFromStamp } from './format.js';
import katex from './vendor/katex/katex.mjs';

/* :::pin 的内部只允许转义文本 + 引用链接；不嵌套递归 renderMD。 */
function pinBodyHTML(body) {
  let h = esc(body);
  return h.replace(
    /\[\[((?:~[A-Za-z0-9_\-]+)|[^\[\]|#^]+)#\^([A-Za-z0-9_\-]+)(?:\|([^\[\]]*))?\]\]/g,
    (m, tid, block, alias) => {
      const label = alias && alias.trim() ? alias : '→ 消息';
      let attrs;
      if (tid.startsWith('~')) {
        const raw = tid.slice(1);
        const norm = topicRefIdFromStamp(raw) || raw;
        attrs = ' data-topic-id="' + esc(norm) + '"';
      } else {
        attrs = ' data-path="' + esc(tid) + '"';
      }
      return '<a class="md-ref"' + attrs + ' data-block="' + esc(block) + '">→ ' +
        esc(label) + '</a>';
    }
  );
}

/* ---------- 哨兵 ---------- */

const REF_SENTINEL = '\uE000';
const REF_SENTINEL_RE = new RegExp(REF_SENTINEL, 'g');
const REF_PLACEHOLDER_RE = new RegExp(REF_SENTINEL + '(\\d+)' + REF_SENTINEL, 'g');

/* ---------- 公式 ---------- */

function renderMathHTML(body, displayMode) {
  try {
    return katex.renderToString(body, {
      throwOnError: false,
      displayMode: !!displayMode,
    });
  } catch (e) {
    console.error('[renderMath] 渲染失败', e);
    return '<span class="katex-error">' + esc(body) + '</span>';
  }
}

/* ── Telegram 风格内联链接：文字 (URL) —— 严格 O(N) 线性扫描，避免非贪婪正则回溯 ── */
function replaceTgInlineLinks(t, put) {
  if (!t.includes('(http')) return t;
  const STOP_RE = /[\n()\[\]|]/;
  let out = '';
  let last = 0;
  let idx = 0;
  while ((idx = t.indexOf('(http', idx)) >= 0) {
    /* 1. 检查 (http://... 或 (https://... 且存在合法闭合 ')' */
    const afterParen = t.slice(idx + 1);
    const um = /^(https?:\/\/[^\s)]+)\)/.exec(afterParen);
    if (!um) { idx += 5; continue; }
    const url = um[1];
    const closeEnd = idx + 1 + um[0].length;

    /* 2. '(' 前必须有至少一个非换行空白字符 */
    let wsStart = idx;
    while (wsStart > last && (t[wsStart - 1] === ' ' || t[wsStart - 1] === '\t')) wsStart--;
    if (wsStart === idx) { idx = closeEnd; continue; }

    /* 3. 向前找锚文本起点（不跨 \n ( ) [ ] | 且不超过 last） */
    let textStart = wsStart;
    while (textStart > last && !STOP_RE.test(t[textStart - 1])) textStart--;
    if (textStart === wsStart) { idx = closeEnd; continue; }

    const anchorText = t.slice(textStart, wsStart);
    if (!anchorText.trim()) { idx = closeEnd; continue; }

    out += t.slice(last, textStart);
    out += put('<a class="md-link" href="' + esc(url) +
      '" target="_blank" rel="noopener">' + esc(anchorText) + '</a>');
    last = closeEnd;
    idx = closeEnd;
  }
  return last ? (out + t.slice(last)) : t;
}

/* ---------- preprocess ---------- */

export function preprocess(src, opts) {
  opts = opts || {};
  const allowEmbed      = !opts.noEmbed;
  const renderMirror    = opts.renderMirror    || null;
  const resolveTopicRef = opts.resolveTopicRef || (() => null);

  const safeSrc = src.includes(REF_SENTINEL)
    ? src.replace(REF_SENTINEL_RE, '')
    : src;

  const stash = [];
  const put = h => {
    stash.push(h);
    return REF_SENTINEL + (stash.length - 1) + REF_SENTINEL;
  };

  let t = safeSrc;

  /* ── 代码块 ── */
  if (t.includes('```')) {
    t = t.replace(/```([^\n\r]*)\r?\n([\s\S]*?)```/g, (m, lang, code) => {
      const language = (lang || '').trim() || 'code';
      const body = code.replace(/\r?\n$/, '').replace(/\r\n?/g, '\n');
      return put(
        '<div class="md-pre-wrap">' +
          '<div class="md-pre-head">' +
            '<span class="md-pre-lang">' + esc(language) + '</span>' +
            '<button type="button" class="md-pre-copy">复制</button>' +
          '</div>' +
          '<pre class="md-pre"><code>' + esc(body) + '</code></pre>' +
        '</div>');
    });
  }

  /* ── 行内代码 ── */
  if (t.includes('`')) {
    t = t.replace(/`([^`\n]*)`/g, (m, code) =>
      put('<code class="md-code">' + esc(code) + '</code>'));
  }

  /* ── :::think ── */
  if (t.includes(':::think')) {
    t = t.replace(/^:::think\n([\s\S]*?)\n:::/gm, (m, inner) => {
      const body = inner.replace(/^\\:::/gm, ':::');
      return put(
        '<details class="md-think">' +
        '<summary>💭 思考过程</summary>' +
        '<div class="md-think-body">' + esc(body) + '</div>' +
        '</details>');
    });
  }

  /* ── :::raw 未知 fragment / 原始结构 ── */
  if (t.includes(':::raw')) {
    t = t.replace(/^:::raw(?:[ \t]+([^\n]*))?\n([\s\S]*?)\n:::/gm, (m, label, body) => {
      return put('<span class="md-raw">' +
        (label ? '<span class="md-raw-label">' + esc(label.trim()) + '</span>' : '') +
        esc(body) + '</span>');
    });
  }

  /* ── :::pin 置顶/取消置顶日志 ── */
  if (t.includes(':::pin')) {
    t = t.replace(/^:::pin\n([\s\S]*?)\n:::/gm, (m, inner) => {
      const body = inner.replace(/^\\:::/gm, ':::');
      return put('<span class="md-pin">' + pinBodyHTML(body) + '</span>');
    });
  }

  /* ── :::system 服务消息（TG/QQ 导入） ── */
  if (t.includes(':::system')) {
    t = t.replace(/^:::system\n([\s\S]*?)\n:::/gm, (m, inner) => {
      const body = inner.replace(/^\\:::/gm, ':::');
      return put('<div class="md-system">' + esc(body) + '</div>');
    });
  }

  /* ── :::sticker 贴纸占位（导出没有文件时的兜底） ── */
  if (t.includes(':::sticker')) {
    t = t.replace(/:::sticker[ \t]*([^\n:]*?)[ \t]*:::/g, (m, emo) =>
      put('<span class="tg-sticker" title="贴纸">' + esc(emo || '贴纸') + '</span>'));
  }

  /* ── blockquote 段落分隔（单行匹配 O(N)，与多行连续匹配完全等价且无 O(K²) 回溯） ── */
  if (t.includes('>')) {
    t = t.replace(/(^>.*)\n(?=[^>\n])/gm, '$1\n\n');
  }

  /* ── 镜像 ![[...]] —— 必须在普通引用之前 ── */
  if (allowEmbed && renderMirror && t.includes('![[')) {
    t = t.replace(
      /!\[\[~([A-Za-z0-9_\-]+)#\^([A-Za-z0-9_\-]+)\]\]/g,
      (m, tid, block) => put(renderMirror(tid, block))
    );
  }

  /* ── 引用 ── */
  if (t.includes('[[')) {
    /* 新引用 */
    t = t.replace(
      /\[\[~([A-Za-z0-9_\-]+)#\^([A-Za-z0-9_\-]+)(?:\|([^\[\]]*))?\]\]/g,
      (m, tid, block, alias) => {
        let display = (alias && alias.trim()) || null;
        if (!display) {
          const node = resolveTopicRef(tid);
          display = node ? node.title : '(话题)';
        }
        return put('<a class="md-ref" data-topic-id="' + tid +
                   '" data-block="' + block + '">→ ' + esc(display) + '</a>');
      });

    /* 旧路径引用 */
    t = t.replace(
      /\[\[(?!~)([^\[\]|#^]+?)#\^([A-Za-z0-9_\-]+)(?:\|([^\[\]]*))?\]\]/g,
      (m, path, block, alias) => {
        const p = path.trim();
        const last = p.split(/[\/\u001f]/).pop() || p;
        const display = (alias && alias.trim()) || last;
        return put('<a class="md-ref" data-path="' + esc(p) +
                   '" data-block="' + esc(block) + '">→ ' + esc(display) + '</a>');
      });
  }

  /* ── Telegram 风格内联链接：文字 (URL) ── */
  if (t.includes('(http')) {
    t = replaceTgInlineLinks(t, put);
  }
  /* ── #标签 ── */
  if (t.includes('#')) {
    t = t.replace(
      /(?<![A-Za-z0-9_\u4e00-\u9fa5#\\\/?&=.@:;])#([A-Za-z0-9_\u4e00-\u9fa5-]+)/g,
      (m, tag) => put('<a class="md-tag" data-tag="' + tag + '">#' + tag + '</a>')
    );
  }

  /* ── autolink ── */
  if (t.includes('<')) {
    t = t.replace(/<((?:https?|mailto):[^<>\s]+)>/g,
      (m, url) => put('<a class="md-link" href="' + esc(url) +
                      '" target="_blank" rel="noopener">' + esc(url) + '</a>'));
  }

  /* ── LaTeX 定界符规范化 ── */
  if (t.includes('\\[')) {
    t = t.replace(/\\\[([\s\S]+?)\\\]/g, (m, body) => '$$' + body + '$$');
  }
  if (t.includes('\\(')) {
    t = t.replace(/\\\(([\s\S]+?)\\\)/g, (m, body) => '$' + body + '$');
  }

  /* ── 块级公式 $$…$$ ── */
  if (t.includes('$$')) {
    const first = t.indexOf('$$');
    if (t.indexOf('$$', first + 2) >= 0) {
      t = t.replace(/\$\$([\s\S]+?)\$\$/g,
        (m, body) => put(renderMathHTML(body, true)));
    }
  }

  /* ── 行内公式 $…$ ── */
  if (t.includes('$')) {
    t = t.replace(/(^|[^\\$])\$(?!\s)([^\n$]+?)(?<!\s)\$/g,
      (m, pre, body) => pre + put(renderMathHTML(body, false)));
  }

  /* ── 兜底转义 < ── */
  if (t.includes('<')) {
    t = t.replace(/</g, '&lt;');
  }

  return { text: t, stash };
}

/* ---------- postprocess ---------- */

export function postprocess(html, stash) {
  let prev;
  for (let i = 0; i < 20; i++) {
    prev = html;
    html = html.replace(REF_PLACEHOLDER_RE, (m, idx) => stash[+idx] ?? '');
    if (html === prev) break;
  }
  return html;
}