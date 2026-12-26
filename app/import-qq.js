'use strict';
/* ================= import-qq.js =================
 * QQ 消息记录（QQChatExporter JSON）→ 时枝笺话题。
 *
 * 源格式（https://github.com/shuakami/qq-chat-exporter）：
 *   {
 *     chatInfo: { name, type, selfUid, selfUin, peerUid },
 *     messages: [
 *       { id, timestamp, sender: {uid,name,nickname},
 *         type, content: {text, elements}, recalled, system },
 *       ...
 *     ]
 *   }
 *
 * 消息 type 取值：text / system / type_17 / forward / json / reply
 *
 * 语义：
 *   - 一个 chat = 一个话题；消息线性时间流，没有分支
 *   - 所有条目都是「user」——QQ 里没有 assistant 角色
 *   - 群聊多发送者 → 每条前加 **名字**；系统消息不加
 *   - reply 类型 → 若被引用消息也在此次导出里，走 _replyTo；
 *     否则退化成内联 `> 引用原文` 引用头
 */

import { uid } from './utils.js';
import {
  finalizeFlatTopic, importAsTopics, countEntries,
} from './import-runtime.js';

/* ---------- Markdown 转义 ---------- */

const MD_ESC_RE = /[\\`*_[\]()]/g;
function escMd(s) {
  return String(s).replace(MD_ESC_RE, '\\$&');
}

/* ---------- 顶层 JSON 解析 ---------- */

function parseJSON(text) {
  const t = String(text || '').trim();
  let v;
  try { v = JSON.parse(t); }
  catch (e) { throw new Error('不是合法的 JSON：' + e.message); }

  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object' && v.chatInfo && Array.isArray(v.messages)) return [v];
  throw new Error('不是 QQChatExporter 导出的格式');
}

/* ---------- 单条消息 → 纯文本 ---------- */

function renderText(msg) {
  let text = (msg.content && msg.content.text) || '';

  /* "[回复消息]" 前缀去掉——引用交给 _replyTo / 内联引用单独处理 */
  text = text.replace(/^\[回复消息\]/, '');

  /* "[图片:xxx.jpg]" → 独立一行 📎 xxx.jpg */
  text = text.replace(/\[图片:([^\]]+)\]/g, '\n📎 $1\n');

  /* 折叠多余空行 */
  text = text.replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '');

  return text;
}

function findReplyData(msg) {
  const els = (msg.content && msg.content.elements) || [];
  for (const el of els) {
    if (el && el.type === 'reply' && el.data) return el.data;
  }
  return null;
}

/* ---------- messages → entries ---------- */

/* ---------- 发送者 ---------- */

/* 已注销 / 不可见账号：QQ 导出里可能 name 为空 */
const SENDER_UNKNOWN = '（已注销账号）';
const DELETED_SENDER_NAMES = new Set([
  'deleted account', 'deleted', '此用户已注销', '已注销账号', '已注销', '未知用户',
]);

function senderNameOf(raw) {
  const s = String(raw || '').trim();
  if (!s) return SENDER_UNKNOWN;
  if (DELETED_SENDER_NAMES.has(s.toLowerCase())) return SENDER_UNKNOWN;
  return s;
}

const MIN_VALID_QQ_MS = Date.UTC(1970, 1, 1);

function parseQQTimestamp(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const ms = raw < 1e11 ? raw * 1000 : raw;
    return ms >= MIN_VALID_QQ_MS ? ms : null;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    const num = Number(s);
    if (!Number.isFinite(num) || num <= 0) return null;
    const ms = num < 1e11 ? num * 1000 : num;
    return ms >= MIN_VALID_QQ_MS ? ms : null;
  }
  const parsed = Date.parse(s);
  return (Number.isFinite(parsed) && parsed >= MIN_VALID_QQ_MS) ? parsed : null;
}

function messagesToEntries(messages) {
  const entries = [];
  const byId = new Map();
  const senders = new Set();
  const tz = -new Date().getTimezoneOffset();
  let lastValidTs = null;

  /* 第一遍：造 entry，记录回复关系 */
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.recalled) continue;

    const isSystem = msg.system === true || msg.type === 'system';
    const senderName = isSystem
      ? ''
      : senderNameOf(msg.sender && msg.sender.name);

    const text = renderText(msg);
    if (!text) continue;

    if (senderName) senders.add(senderName);

    let ts = parseQQTimestamp(msg.timestamp);
    if (ts != null) {
      lastValidTs = ts;
    } else if (lastValidTs != null) {
      lastValidTs += 1;
      ts = lastValidTs;
    }

    const entry = {
      id: uid(),
      /* QQ 系统消息用 ::system 块保存，重载后仍能按服务消息渲染 */
      text: isSystem ? (':::system\n' + text.trim() + '\n:::') : text,
      createdAt: ts,
      edited: false,
      editedAt: null,
      _tzOffset: tz,
      _msgId: String(msg.id),
      _senderName: senderName,
    };
    entries.push(entry);
    if (entry._msgId) byId.set(entry._msgId, entry);

    const replyData = findReplyData(msg);
    if (replyData) entry._replyData = replyData;
  }

  /* 补齐开头缺失时间戳的消息：沿用第一条有效时间戳，避免落入 1970-01-01 */
  const firstValid = entries.find(e => e.createdAt != null);
  const fallbackBase = firstValid ? firstValid.createdAt : Date.now();
  let leadMissing = 0;
  for (const e of entries) {
    if (e.createdAt == null) leadMissing++;
    else break;
  }
  for (let i = 0; i < leadMissing; i++) {
    entries[i].createdAt = Math.max(MIN_VALID_QQ_MS, fallbackBase - (leadMissing - i));
  }

  /* 第二遍：回复解析 + 发送者前缀 */
  const showSender = senders.size > 1;

  for (const e of entries) {
    let body = e.text;

    if (e._replyData) {
      const refId = String(e._replyData.referencedMessageId
                      || e._replyData.messageId || '');
      const tgt = refId ? byId.get(refId) : null;

      if (tgt && tgt !== e) {
        /* 被引用消息也在本次导出里 → 走 runtime 的引用头 */
        e._replyTo = tgt;
      } else {
        /* 找不到目标 → 内联引用原文 */
        const who = String(e._replyData.senderName || '').trim();
        const what = String(e._replyData.content || '').trim();
        body = '> ' + (who ? who + ': ' : '') + what + '\n\n' + body;
      }
      delete e._replyData;
    }

    if (showSender && e._senderName) {
      body = '**' + escMd(e._senderName) + '**\n' + body;
    }

    e.text = body;
    delete e._msgId;
    delete e._senderName;
  }

  return entries;
}

/* ---------- 聊天类型分类（私聊 / 群聊） ---------- */

/**
 * 识别 QQ 聊天类型：'private'（私聊）| 'group'（群聊）| ''（未识别）。
 * 优先依据 chatInfo.type，缺省时回退到导出文件名前缀（friend_ / group_）。
 */
export function classifyQQChatType(rawType, fallbackFileName = '') {
  if (rawType === 2 || rawType === '2') return 'group';
  if (rawType === 1 || rawType === '1') return 'private';
  const s = String(rawType || '').trim().toLowerCase();
  if (s) {
    if (s === 'group' || s === 'group_chat' || s === 'troop' ||
        s === 'discuss' || s === 'discussion' || s === '群聊' || s === '群' ||
        s.includes('group')) {
      return 'group';
    }
    if (s === 'private' || s === 'friend' || s === 'c2c' || s === 'single' ||
        s === 'direct' || s === 'personal' || s === 'personal_chat' ||
        s === 'private_chat' || s === 'temp' || s === '私聊' || s === '好友' ||
        s.includes('private') || s.includes('friend')) {
      return 'private';
    }
  }
  const fn = String(fallbackFileName || '').trim();
  if (/^group_/i.test(fn)) return 'group';
  if (/^friend_/i.test(fn)) return 'private';
  return '';
}

/* ---------- 顶层 API ---------- */

export function parseQQExport(jsonText) {
  const arr = parseJSON(jsonText);
  const convs = [];

  for (const data of arr) {
    if (!data || typeof data !== 'object') continue;

    if (!data.chatInfo || typeof data.chatInfo !== 'object') continue;
    const chatInfo = data.chatInfo;
    const messages = Array.isArray(data.messages) ? data.messages : [];

    if (!messages.length) {
      console.warn('[import-qq] 跳过：没有 messages', chatInfo.name);
      continue;
    }

    const title = String(chatInfo.name || '').trim() || 'QQ 对话';
    const entries = messagesToEntries(messages);

    if (!entries.length) {
      console.warn('[import-qq] 跳过：没有任何内容', title);
      continue;
    }

    const root = finalizeFlatTopic(entries, {
      title,
      sourceCreatedAt: NaN,
    });

    convs.push({
      title,
      sourceId: chatInfo.peerUid != null ? String(chatInfo.peerUid) : null,
      sourceCreatedAt: null,
      chatKind: classifyQQChatType(chatInfo.type),
      root,
    });

    console.log('[import-qq]', title, '→', countEntries(root), '条');
  }

  if (!convs.length) throw new Error('文件里没有任何有效的对话');
  return convs;
}

export function importQQAsTopics(parentDir, conversations, report, opts) {
  return importAsTopics(parentDir, conversations, 'qq', report, opts);
}