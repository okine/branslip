// tests/review-p0p1-regressions.test.js
'use strict';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './_browser-stubs.js';

const { tzOffsetFromStamp } = await import('../format.js');
const { scanEntryRefs } = await import('../meta-row.js');
const { preprocess, postprocess } = await import('../md-custom.js');
const { imageRefs } = await import('../md.js');
const { Mutate } = await import('../mutate.js');
const { Store } = await import('../store.js');
const { uniqueName, findOrphanAttachments, getTrashDir } = await import('../io.js');
const {
  makeMessage, buildMessageTree, extractFromTree, importAsTopics, finalizeFlatTopic,
} = await import('../import-runtime.js');
const { parseDeepSeekExport } = await import('../import-deepseek.js');
const { parseTelegramExport, parseTelegramStream } = await import('../import-telegram.js');
const { parseClaudeExport } = await import('../import-claude.js');
const { parseQwenExport } = await import('../import-qwen.js');
const { shouldSendOnEnter } = await import('../composer.js');
const { theme, initTheme } = await import('../theme.js');

/* 轻量内存目录 handle（用于 io / import 测试） */
function memDir(name) {
  const files = new Map(), dirs = new Map();
  return {
    kind: 'directory', name,
    async getFileHandle(n, o) {
      if (!files.has(n)) {
        if (!(o && o.create)) { const e = new Error('NF'); e.name = 'NotFoundError'; throw e; }
        files.set(n, Buffer.alloc(0));
      }
      const buf = files.get(n);
      return {
        async getFile() {
          return {
            name: n, size: buf.length, type: '',
            text: async () => buf.toString('utf8'),
            arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
          };
        },
        async createWritable() {
          let chunks = [];
          return {
            async write(v) {
              if (v instanceof Uint8Array || Buffer.isBuffer(v)) chunks.push(Buffer.from(v));
              else if (v && typeof v.arrayBuffer === 'function') chunks.push(Buffer.from(await v.arrayBuffer()));
              else chunks.push(Buffer.from(String(v)));
            },
            async close() { files.set(n, Buffer.concat(chunks)); },
            async abort() {},
          };
        },
      };
    },
    async getDirectoryHandle(n, o) {
      if (!dirs.has(n)) {
        if (!(o && o.create)) { const e = new Error('NF'); e.name = 'NotFoundError'; throw e; }
        dirs.set(n, memDir(n));
      }
      return dirs.get(n);
    },
    async removeEntry(n) { files.delete(n); dirs.delete(n); },
    async *entries() {
      for (const [n] of files) yield [n, { kind: 'file' }];
      for (const [n] of dirs) yield [n, { kind: 'directory' }];
    },
    _files: files, _dirs: dirs,
  };
}

/* ---------- 1. format.js: tzOffsetFromStamp Z/z ---------- */

test('P0-format: tzOffsetFromStamp 正确识别单个 Z 和 z 返回 0', () => {
  assert.equal(tzOffsetFromStamp('2026-01-01T12:00:00Z'), 0);
  assert.equal(tzOffsetFromStamp('2026-01-01T12:00:00.123z'), 0);
  assert.equal(tzOffsetFromStamp('2026-01-01T12:00:00+08:00'), 480);
  assert.equal(tzOffsetFromStamp('2026-01-01T12:00:00-05:30'), -330);
});

/* ---------- 2. meta-row.js: :::pin 不计入回复 ---------- */

test('P0-meta-row: :::pin 置顶日志内的引用不计入 reply', () => {
  const pinLog = ':::pin\n我 置顶了消息 · 2026-01-01 10:00\n> 原文预览\n[[~2026-01-01_10-00-00-000#^targetBid]]\n:::';
  const r = scanEntryRefs(pinLog);
  assert.deepEqual(r.reply, []);
  assert.deepEqual(r.mirror, []);
  assert.deepEqual(r.relevance, []);

  const mixed = pinLog + '\n\n正文回复 [[~2026-01-01_10-00-00-000#^realReply]]';
  const r2 = scanEntryRefs(mixed);
  assert.deepEqual(r2.reply, ['realReply']);
});

/* ---------- 3. md-custom.js: 线性复杂度防 ReDoS ---------- */

test('P1-md-custom: 连续引用块与 Telegram 链接保持线性复杂度且语义正确', () => {
  const manyQuotes = Array.from({ length: 2000 }, (_, i) => '> 行 ' + i).join('\n') + '\n普通正文';
  const t0 = performance.now();
  const out1 = preprocess(manyQuotes).text;
  const dt1 = performance.now() - t0;
  assert.ok(dt1 < 200, '2000 行引用预处理过慢：' + dt1 + 'ms');
  assert.ok(out1.includes('> 行 1999\n\n普通正文'));

  const tgText = '参考 官方文档 (https://example.com/a) 和 [常规](https://b.com)';
  const res2 = preprocess(tgText);
  const html2 = postprocess(res2.text, res2.stash);
  assert.ok(html2.includes('href="https://example.com/a"') && html2.includes('>参考 官方文档</a>'), html2);
  assert.ok(html2.includes('[常规](https://b.com)'));

  const hostile = 'a'.repeat(5000) + ' (https://not-closed ' + 'x'.repeat(5000);
  const t1 = performance.now();
  const out3 = preprocess(hostile).text;
  const dt2 = performance.now() - t1;
  assert.ok(dt2 < 200, '恶意长文本预处理过慢：' + dt2 + 'ms');
  assert.equal(out3, hostile);
});

/* ---------- 4. mutate.js: pinnedEntries 二分查 ---------- */

test('P1-mutate: pinnedEntries 在有序和无序条目下都能准确匹配', () => {
  const entries = Array.from({ length: 100 }, (_, i) => ({
    id: 'e' + i, text: 't' + i, createdAt: 1000 + i * 10,
  }));
  const node = { entries, pinned: [1050, 1990, 999999] };
  const got = Mutate.pinnedEntries(node);
  assert.deepEqual(got.map(e => e.id), ['e5', 'e99']);

  /* 兜底无序数组 */
  const unsorted = { entries: [entries[10], entries[2], entries[50]], pinned: [1020, 1500] };
  assert.deepEqual(Mutate.pinnedEntries(unsorted).map(e => e.id), ['e2', 'e50']);
});

/* ---------- 5. store.js: resetViewState 清全状态 ---------- */

test('P0-store: resetViewState 清理 merged / expandedFolds / lastMultiClick', () => {
  Store.ui.merged = 'all';
  Store.ui.expandedFolds.add('1|2');
  Store.ui.lastMultiClick = 'e1';
  Store.resetViewState();
  assert.equal(Store.ui.merged, null);
  assert.equal(Store.ui.expandedFolds.size, 0);
  assert.equal(Store.ui.lastMultiClick, null);
});

/* ---------- 6. io.js: uniqueName / findOrphanAttachments / getTrashDir ---------- */

test('P0-io: uniqueName 大小写不敏感且支持 ignoreName', async () => {
  const dir = memDir('root');
  dir._dirs.set('Note', memDir('Note'));
  assert.equal(await uniqueName(dir, 'note'), 'note 2');
  assert.equal(await uniqueName(dir, 'note', { ignoreName: 'Note' }), 'note');
});

test('P0-io: findOrphanAttachments 拒绝未加载的静默话题', async () => {
  const dir = memDir('silent-topic');
  const att = memDir('attachments');
  att._files.set('keep.png', Buffer.from('x'));
  dir._dirs.set('attachments', att);
  const silentNode = { title: '静默', _dir: dir, entries: [], silent: true, _entriesLoaded: false };
  await assert.rejects(() => findOrphanAttachments(silentNode), /静默话题/);
});

test('P0-io: getTrashDir 支持 .trash 回退与创建时自动迁移至 _trash', async () => {
  const root = memDir('vault');
  const legacy = memDir('.trash');
  legacy._files.set('trash.json', Buffer.from('[]'));
  root._dirs.set('.trash', legacy);

  const prevDir = Store.dir;
  Store.setDir(root);
  try {
    const readDir = await getTrashDir(false);
    assert.equal(readDir.name, '.trash');

    const writeDir = await getTrashDir(true);
    assert.equal(writeDir.name, '_trash');
    assert.ok(root._dirs.has('_trash'));
    assert.ok(root._dirs.get('_trash')._files.has('trash.json'));
    assert.ok(!root._dirs.has('.trash'));
  } finally {
    Store.setDir(prevDir);
  }
});

/* ---------- 7. import-runtime.js: 环路 / 深链 / 时间推断 / runStep / 路径穿越 ---------- */

test('P0-import: buildMessageTree 打破成环图且不产生重复条目', () => {
  const tree = buildMessageTree([
    makeMessage('a', 1000, { parentId: 'b', raw: { role: 'user', text: 'A' } }),
    makeMessage('b', 2000, { parentId: 'a', raw: { role: 'assistant', text: 'B' } }),
  ]);
  const topic = extractFromTree(tree, {
    title: 'cycle', sourceCreatedAt: NaN,
    extractContent: m => ({ role: m.role, text: m.text }),
  });
  assert.equal(topic.entries.length, 2);
});

test('P0-import: 6000 轮超长线性对话不爆栈', () => {
  const msgs = [];
  for (let i = 0; i < 6000; i++) {
    msgs.push(makeMessage('m' + i, 1700000000000 + i * 1000, {
      parentId: i > 0 ? 'm' + (i - 1) : null,
      raw: { role: i % 2 === 0 ? 'user' : 'assistant', text: 'msg ' + i },
    }));
  }
  const tree = buildMessageTree(msgs);
  assert.equal(tree._depth, 6000);
  const topic = extractFromTree(tree, {
    title: 'deep', sourceCreatedAt: NaN,
    extractContent: m => ({ role: m.role, text: m.text }),
  });
  assert.equal(topic.entries.length, 6000);
});

test('P1-import: 缺失时间的父子链全部被救出，不落入 1970', () => {
  const SRC = Date.parse('2025-06-01T10:00:00Z');
  const tree = buildMessageTree([
    makeMessage('m1', 0, { raw: { role: 'user', text: '一' } }),
    makeMessage('m2', 0, { parentId: 'm1', raw: { role: 'assistant', text: '二' } }),
    makeMessage('m3', 0, { parentId: 'm2', raw: { role: 'user', text: '三' } }),
  ]);
  const topic = extractFromTree(tree, {
    title: 'infer', sourceCreatedAt: SRC,
    extractContent: m => ({ role: m.role, text: m.text }),
  });
  assert.equal(topic.entries.length, 3);
  for (const e of topic.entries) {
    assert.ok(e.createdAt >= SRC && e.createdAt < SRC + 100, '不应落在 1970：' + e.createdAt);
  }
});

test('P0-import: runStep 识别 { ok: false, err } 并不静默当作成功', async () => {
  const root = finalizeFlatTopic([
    { id: 'e1', text: 'hello', createdAt: 1700000000000, edited: false, editedAt: null, _tzOffset: 480 },
  ], { title: 'fail-step' });
  const stats = {};
  const created = await importAsTopics(
    memDir('store'),
    [{ title: 'fail-step', sourceId: '1', sourceCreatedAt: null, root }],
    'deepseek',
    null,
    {
      stats,
      step: async () => ({ ok: false, err: new Error('disk full') }),
    }
  );
  assert.equal(created.length, 0);
  assert.equal(stats.failedConvs, 1);
  assert.ok(stats.failures.some(s => s.includes('disk full')));
});

test('P0-import: 拒绝包含 .. 路径穿越的附件复制', async () => {
  const exportRoot = memDir('export');
  exportRoot._files.set('secret.txt', Buffer.from('TOP_SECRET'));
  const topic = finalizeFlatTopic([
    {
      id: 'e1',
      text: '![](attachments/ok.png)',
      createdAt: 1700000000000,
      edited: false, editedAt: null, _tzOffset: 480,
      _copy: [{ source: '../secret.txt', target: '../evil.txt' }],
    },
  ], { title: 'traversal' });
  const store = memDir('store');
  const stats = {};
  await importAsTopics(
    store,
    [{ title: 'traversal', sourceId: 't1', sourceCreatedAt: null, root: topic }],
    'deepseek',
    null,
    { photoDir: exportRoot, stats }
  );
  assert.ok(stats.imageFailed >= 1);
  assert.ok(!store._files.has('evil.txt'));
});

/* ---------- 8. 平台适配器修复回归 ---------- */

test('P1-deepseek: 文件目标名去掉空格/括号，alt 转义方括号，非数组 children 不崩', () => {
  const json = JSON.stringify({
    id: 'ds1', title: 'DS',
    mapping: {
      root: { id: 'root', parent: null, children: ['n1'], message: null },
      n1: {
        id: 'n1', parent: 'root', children: null,
        message: {
          inserted_at: '2026-01-01T10:00:00+08:00',
          fragments: [
            { type: 'REQUEST', content: '看图' },
            {
              type: 'FILE',
              files: [{ id: 'f1', file_name: 'my [photo] (1).png', export_path: 'files/a.png', is_image: true }],
            },
          ],
        },
      },
    },
  });
  const convs = parseDeepSeekExport(json);
  assert.equal(convs.length, 1);
  const text = convs[0].root.entries[0].text;
  const refs = imageRefs(text);
  assert.equal(refs.length, 1);
  assert.ok(refs[0].path.startsWith('attachments/deepseek_f1_'));
  assert.ok(!/[\s()\[\]]/.test(refs[0].path), refs[0].path);
  assert.ok(text.includes('![my photo (1).png](' + refs[0].path + ')'), text);
});

test('P1-telegram: 重名贴纸正文与 _copy 对齐；含空格照片走 _copy；流式解析正常', async () => {
  const chat = {
    id: 42, name: 'TG测试', type: 'personal_chat',
    messages: [
      { id: 1, type: 'message', date_unixtime: '1700000001', from: 'U', text: '', media_type: 'sticker', sticker_emoji: '😀', file: 'stickers/a/s.webp' },
      { id: 2, type: 'message', date_unixtime: '1700000002', from: 'U', text: '', media_type: 'sticker', sticker_emoji: '😎', file: 'stickers/b/s.webp' },
      { id: 3, type: 'message', date_unixtime: '1700000003', from: 'U', text: '图', photo: 'photos/my photo (1).jpg' },
    ],
  };
  const convs = parseTelegramExport(JSON.stringify(chat));
  const ents = convs[0].root.entries;
  assert.equal(ents.length, 3);
  /* 第二张贴纸应指向 _2，且与 _copy[0].target 一致 */
  const t2 = ents[1]._copy[0].target;
  assert.notEqual(t2, ents[0]._copy[0].target);
  assert.ok(ents[1].text.includes('(attachments/' + t2 + ')'), ents[1].text);
  /* 照片含空格括号：已清洗并挂 _copy */
  const tp = ents[2]._copy[0];
  assert.equal(tp.source, 'photos/my photo (1).jpg');
  assert.ok(!/[\s()]/.test(tp.target));
  assert.ok(ents[2].text.includes('(attachments/' + tp.target + ')'));

  /* 流式解析同样给出 3 条 */
  const blob = new Blob([JSON.stringify(chat, null, 2)], { type: 'application/json' });
  const streamed = await parseTelegramStream(blob);
  assert.equal(streamed[0].root.entries.length, 3);
});

test('P1-claude: firstHumanText 检查根节点且容忍 null 元素', () => {
  const json = JSON.stringify({
    uuid: 'c1', name: '', created_at: '2026-01-01T00:00:00Z',
    chat_messages: [
      null,
      {
        uuid: 'u1', parent_message_uuid: '00000000-0000-4000-8000-000000000000',
        sender: 'human', created_at: '2026-01-01T00:00:01Z',
        content: [{ type: 'text', text: '根节点提问标题' }],
      },
      {
        uuid: 'u2', parent_message_uuid: 'u1',
        sender: 'assistant', created_at: '2026-01-01T00:00:02Z',
        content: [{ type: 'text', text: '回答内容' }],
      },
    ],
  });
  const convs = parseClaudeExport(json);
  assert.equal(convs[0].title, '根节点提问标题');
});

test('P1-qwen: 毫秒级时间戳不再被二次乘以 1000', () => {
  const ms = 1700000000000;
  const json = JSON.stringify({
    id: 'q1', title: 'Qwen毫秒', created_at: ms,
    chat: {
      history: {
        messages: {
          m1: { id: 'm1', role: 'user', content: '你好', timestamp: ms + 1000, parentId: null, childrenIds: [] },
        },
      },
    },
  });
  const convs = parseQwenExport(json);
  assert.equal(convs[0].root.entries[0].createdAt, ms + 1000);
});

/* ---------- 9. v10.6.5 主题与 Android 回车换行 ---------- */

test('v10.6.5-composer: Android 端 Enter 永远不触发发送（保持换行），桌面端正常', () => {
  const enter = { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 };
  const shiftEnter = { key: 'Enter', shiftKey: true, isComposing: false, keyCode: 13 };
  const imeEnter = { key: 'Enter', shiftKey: false, isComposing: true, keyCode: 229 };

  assert.equal(shouldSendOnEnter(enter, false), true);
  assert.equal(shouldSendOnEnter(shiftEnter, false), false);
  assert.equal(shouldSendOnEnter(imeEnter, false), false);
  assert.equal(shouldSendOnEnter(enter, true), false, 'Android 端 Enter 不应发送');
  assert.equal(shouldSendOnEnter(shiftEnter, true), false);
});

test('v10.6.5-theme: borderThickness=0 生效、低饱和度不产生负 HSL、无主题文件目录自动重置默认', async () => {
  const dir1 = memDir('vault-with-theme');
  dir1._files.set('_主题.json', Buffer.from(JSON.stringify({
    main: { h: 200, s: 10, b: 30 },
    borderThickness: 0,
    borderColor: { h: 120, s: 50, b: 40 },
  })));
  const dir2 = memDir('vault-empty');
  const prevDir = Store.dir;
  const style = document.documentElement.style;
  const origSet = style.setProperty;
  const captured = new Map();
  style.setProperty = (k, v) => { captured.set(k, String(v)); };
  try {
    Store.setDir(dir1);
    await initTheme();
    assert.equal(theme.borderThickness, 0);
    assert.equal(captured.get('--bubble-bd-width'), '0px');
    const side = captured.get('--side') || '';
    assert.ok(side.startsWith('hsl(') && !side.includes('-'), '低饱和度不应出现负百分比：' + side);

    Store.setDir(dir2);
    await initTheme();
    assert.equal(theme.main.h, 166);
    assert.equal(theme.borderThickness, 2);
    assert.equal(theme.borderColor, null);
    assert.equal(captured.get('--bubble-bd-width'), '2px');
  } finally {
    style.setProperty = origSet;
    Store.setDir(prevDir);
  }
});
