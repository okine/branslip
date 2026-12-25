// tests/md-viewer.test.js
'use strict';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './_browser-stubs.js';

const { Store } = await import('../store.js');
const { scanDir } = await import('../loader.js');
const { monthKey, monthFileName } = await import('../format.js');
const {
  renderExternalMarkdownBody, saveMarkdownToTopic, wireMdViewer,
} = await import('../md-viewer.js');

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

test('md-viewer: renderExternalMarkdownBody 正确渲染标题、外链图、桌面相对图与安卓单文件降级', () => {
  const sample = '# 标题\n\n正文 **加粗**\n\n![](https://example.com/a.png)\n\n![配图](docs/local.png)';

  const desktopHtml = renderExternalMarkdownBody(sample, { canLoadRelative: true });
  assert.match(desktopHtml, /<h1>标题<\/h1>/);
  assert.match(desktopHtml, /<strong>加粗<\/strong>/);
  assert.match(desktopHtml, /src="https:\/\/example\.com\/a\.png"/);
  assert.match(desktopHtml, /data-ext-src="docs\/local\.png"/);

  const androidHtml = renderExternalMarkdownBody(sample, { canLoadRelative: false });
  assert.match(androidHtml, /src="https:\/\/example\.com\/a\.png"/);
  assert.match(androidHtml, /mdv-img-note/);
  assert.doesNotMatch(androidHtml, /data-ext-src/);

  assert.match(renderExternalMarkdownBody('   '), /空文档/);
});

test('md-viewer: saveMarkdownToTopic 在懒加载话题下先安全加载当月再追加落盘，不覆盖旧记录', async () => {
  const mk = monthKey(Date.now());
  const fn = monthFileName(mk);
  const existingMd = '# 收集箱 · ' + mk + '\n\n## ' + mk + '-01 08:00:00.000+08:00\n\n原有珍贵记录\n';

  const dir = memDir('收集箱', {
    '_话题.json': JSON.stringify({ createdAt: '2026-01-01 00:00:00.000+08:00' }),
    [fn]: existingMd,
  });

  const node = await scanDir(dir, '收集箱', { lazy: true });
  assert.equal(node.entries.length, 0, 'lazy 启动尚未加载当月记录');

  Store.root.children = [node];
  Store.rebuildIndex();
  Store.fs.ready = true;
  let rendered = 0;
  wireMdViewer({ renderAll: () => { rendered++; } });

  const saved = await saveMarkdownToTopic({
    name: 'notes.md',
    text: '# 外来文档\n\n这是外部打开并保存的内容。',
  }, node.id);
  await Store.fs.chain;

  assert.ok(saved && saved.id);
  assert.ok(Store.entry(saved.id), '新保存的记录应进入 Store 索引');
  assert.equal(node.entries.length, 2, '应保留原有记录并追加新记录');
  assert.ok(rendered >= 1);

  const diskText = dir._files.get(fn).toString('utf8');
  assert.match(diskText, /原有珍贵记录/, '严禁覆盖未加载的原有当月记录');
  assert.match(diskText, /这是外部打开并保存的内容/);

  await assert.rejects(() => saveMarkdownToTopic({ name: 'empty.md', text: '   ' }, node.id), /为空/);

  /* 落盘失败时必须回滚内存与 Store 索引 */
  const roDir = memDir('只读话题', {
    '_话题.json': JSON.stringify({ createdAt: '2026-01-01 00:00:00.000+08:00' }),
  });
  const origGetFile = roDir.getFileHandle.bind(roDir);
  roDir.getFileHandle = async (n, o) => {
    if (o && o.create) throw new Error('disk full');
    return origGetFile(n, o);
  };
  const roNode = await scanDir(roDir, '只读话题', { lazy: true });
  Store.root.children.push(roNode);
  Store.rebuildIndex();
  await assert.rejects(
    () => saveMarkdownToTopic({ name: 'fail.md', text: '应回滚的记录' }, roNode.id),
    /disk full/
  );
  assert.equal(roNode.entries.length, 0, '写盘失败后内存条目应回滚');
});
