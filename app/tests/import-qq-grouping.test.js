// tests/import-qq-grouping.test.js
'use strict';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './_browser-stubs.js';

const { Store } = await import('../store.js');
const { classifyQQChatType, parseQQExport, importQQAsTopics } = await import('../import-qq.js');
const { importConversationsIntoParent } = await import('../import-runtime.js');

function memDir(name, initFiles = {}) {
  const files = new Map();
  const dirs = new Map();
  for (const [k, v] of Object.entries(initFiles)) {
    if (typeof v === 'string') files.set(k, Buffer.from(v));
    else if (v && v.kind === 'directory') dirs.set(k, v);
  }
  return {
    kind: 'directory', name,
    async getFileHandle(n, o) {
      if (!files.has(n)) {
        if (!(o && o.create)) { const e = new Error('NF:' + n); e.name = 'NotFoundError'; throw e; }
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
          const chunks = [];
          return {
            async write(v) {
              if (v instanceof Uint8Array || Buffer.isBuffer(v)) chunks.push(Buffer.from(v));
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
        if (!(o && o.create)) { const e = new Error('NF:' + n); e.name = 'NotFoundError'; throw e; }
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

function makeQQJson(name, type, peerUid, text) {
  return JSON.stringify({
    chatInfo: { name, type, peerUid },
    messages: [{
      id: 'm1',
      timestamp: Date.parse('2026-06-01T10:00:00.000+08:00'),
      sender: { uid: 'u1', name: '小明' },
      type: 'text',
      content: { text },
    }],
  });
}

test('classifyQQChatType: 支持多种 type 字段与文件名前缀回退', () => {
  assert.equal(classifyQQChatType('private'), 'private');
  assert.equal(classifyQQChatType('friend'), 'private');
  assert.equal(classifyQQChatType('c2c'), 'private');
  assert.equal(classifyQQChatType(1), 'private');
  assert.equal(classifyQQChatType('group'), 'group');
  assert.equal(classifyQQChatType('group_chat'), 'group');
  assert.equal(classifyQQChatType(2), 'group');
  assert.equal(classifyQQChatType('', 'friend_张三_123_20260101_120000.json'), 'private');
  assert.equal(classifyQQChatType('', 'group_技术群_456_20260101_120000.json'), 'group');
  assert.equal(classifyQQChatType('', 'unknown.json'), '');
});

test('QQ 自动分类导入：分出「私聊」「群聊」子话题，未识别兜底，再次导入直接复用', async () => {
  const parentDir = memDir('QQ记录');
  const parent = {
    id: 'qq-parent', title: 'QQ记录', _name: 'QQ记录', _dir: parentDir,
    children: [], entries: [], pinned: [], folds: [],
  };
  Store.root.children = [parent];
  Store.rebuildIndex();

  const convPrivate = parseQQExport(makeQQJson('张三', 'private', 'u100', '私聊你好'))[0];
  const convGroup = parseQQExport(makeQQJson('游戏群', 'group', 'g200', '群聊开黑'))[0];
  const convUnknown = parseQQExport(makeQQJson('未知对话', '', 'x300', '无类型记录'))[0];
  assert.equal(convPrivate.chatKind, 'private');
  assert.equal(convGroup.chatKind, 'group');
  assert.equal(convUnknown.chatKind, '');

  const touched = new Set([parent]);
  const usedTopicTimes = new Set();
  const stats = { topics: 0, entries: 0, images: 0, imageFailed: 0, pins: 0, services: 0, failedConvs: 0, failures: [] };

  const created1 = await importConversationsIntoParent(
    parent,
    [convGroup, convPrivate, convUnknown],
    importQQAsTopics,
    { groupByQQKind: true, stats, _usedTopicTimes: usedTopicTimes, touchedParents: touched }
  );

  assert.equal(created1.length, 3);
  const privateBox = parent.children.find(c => c.title === '私聊');
  const groupBox = parent.children.find(c => c.title === '群聊');
  const directUnknown = parent.children.find(c => c.title === '未知对话');

  assert.ok(privateBox, '应自动创建「私聊」子话题');
  assert.ok(groupBox, '应自动创建「群聊」子话题');
  assert.ok(directUnknown, '未识别类型的对话应兜底直接放在目标父话题下');
  assert.equal(privateBox.children.length, 1);
  assert.equal(privateBox.children[0].title, '张三');
  assert.equal(groupBox.children.length, 1);
  assert.equal(groupBox.children[0].title, '游戏群');
  assert.ok(parentDir._dirs.has('私聊'));
  assert.ok(parentDir._dirs.get('私聊')._files.has('_话题.json'));
  assert.ok(parentDir._dirs.get('私聊')._dirs.has('张三'));
  assert.ok(parentDir._dirs.get('群聊')._dirs.has('游戏群'));
  assert.ok(touched.has(privateBox) && touched.has(groupBox), '新建分类容器应登记以便写入 _顺序.json');

  /* 第二次导入另一个私聊：直接复用已有「私聊」容器，不建「私聊 (2)」 */
  const convPrivate2 = parseQQExport(makeQQJson('李四', 1, 'u101', '第二条私聊'))[0];
  await importConversationsIntoParent(
    parent,
    [convPrivate2],
    importQQAsTopics,
    { groupByQQKind: true, stats, _usedTopicTimes: usedTopicTimes, touchedParents: touched }
  );

  assert.equal(parent.children.filter(c => c.title.startsWith('私聊')).length, 1, '不应创建重复的「私聊」子话题');
  assert.equal(privateBox.children.length, 2);
  assert.equal(privateBox.children[1].title, '李四');
});

test('QQ 导入：只选私聊时不创建空「群聊」；关闭分类开关时平铺直挂父话题', async () => {
  const dirA = memDir('仅私聊');
  const pA = { id: 'pA', title: '仅私聊', _name: '仅私聊', _dir: dirA, children: [], entries: [], pinned: [], folds: [] };
  const c1 = parseQQExport(makeQQJson('好友A', 'friend', 'u1', 'hi'))[0];
  await importConversationsIntoParent(pA, [c1], importQQAsTopics, { groupByQQKind: true });
  assert.ok(pA.children.some(c => c.title === '私聊'));
  assert.ok(!pA.children.some(c => c.title === '群聊'), '没有群聊时不应创建空「群聊」话题');

  const dirB = memDir('平铺');
  const pB = { id: 'pB', title: '平铺', _name: '平铺', _dir: dirB, children: [], entries: [], pinned: [], folds: [] };
  const c2 = parseQQExport(makeQQJson('好友B', 'private', 'u2', 'hi'))[0];
  await importConversationsIntoParent(pB, [c2], importQQAsTopics, { groupByQQKind: false });
  assert.equal(pB.children.length, 1);
  assert.equal(pB.children[0].title, '好友B', '关闭分类时应直接平铺到父话题下');
});
