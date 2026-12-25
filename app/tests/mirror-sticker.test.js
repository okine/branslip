// tests/mirror-sticker.test.js
'use strict';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './_browser-stubs.js';

const { Store } = await import('../store.js');
const { scanDir } = await import('../loader.js');
const {
  renderMD, hydratePendingMirrorEls, invalidateMirrorCache, clearMirrorCache, clearMDCache,
} = await import('../md.js');
const { renderEntryBody } = await import('../entries-render.js');
const { loadStickerStub, resetImageHydration } = await import('../image.js');

function memDir(name, initFiles = {}, readLog = null) {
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
          if (readLog) readLog.push(name + '/' + n);
          return {
            name: n, size: buf.length, type: 'image/webp',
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
        dirs.set(n, memDir(n, {}, readLog));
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

function makeMonthMd(title, mk, items) {
  let md = '# ' + title + ' · ' + mk + '\n';
  for (const [stamp, text] of items) {
    md += '\n## ' + stamp + '\n\n' + text + '\n';
  }
  return md;
}

function makeFakeMirrorEl(nodeId, tid, block) {
  const classes = new Set(['md-mirror', 'pending']);
  const bodyEl = { innerHTML: '<span class="md-mirror-loading">正在读取源记录…</span>' };
  const el = {
    isConnected: true,
    dataset: { mirrorPending: '1', node: nodeId, tid, block },
    innerHTML: '',
    classList: {
      add: (...cs) => cs.forEach(c => classes.add(c)),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      contains: c => classes.has(c),
    },
    querySelector: sel => (sel === '.md-mirror-body' ? bodyEl : null),
    querySelectorAll: () => [],
    _bodyEl: bodyEl,
  };
  return el;
}

/* ---------- 1. 镜像异步水合：同文件合并读取 + 静默自动水合 + 缓存命中 ---------- */

test('mirror-hydrate: 未加载月份与静默话题镜像自动批量水合，同月只读一次且不驻留内存', async () => {
  clearMirrorCache();
  const readLog = [];

  const normalDir = memDir('灵感库', {
    '_话题.json': JSON.stringify({ createdAt: '2024-01-01 00:00:00.000+08:00' }),
    '_记录-2025-03.md': makeMonthMd('灵感库', '2025-03', [
      ['2025-03-01 10:00:00.000+08:00', '第一条远古灵感'],
      ['2025-03-02 12:30:00.000+08:00', '第二条同月灵感'],
    ]),
  }, readLog);

  const silentDir = memDir('静默归档', {
    '_话题.json': JSON.stringify({ createdAt: '2024-02-01 00:00:00.000+08:00', silent: true }),
    '_记录-2025-04.md': makeMonthMd('静默归档', '2025-04', [
      ['2025-04-05 09:00:00.000+08:00', '静默话题里的珍贵记录'],
    ]),
  }, readLog);

  const nNormal = await scanDir(normalDir, '灵感库', { lazy: true });
  const nSilent = await scanDir(silentDir, '静默归档', { lazy: true });
  Store.root.children = [nNormal, nSilent];
  Store.rebuildIndex();

  const tidNormal = '2024-01-01_00-00-00-000';
  const tidSilent = '2024-02-01_00-00-00-000';
  const b1 = '2025-03-01_10-00-00-000';
  const b2 = '2025-03-02_12-30-00-000';
  const bSilent = '2025-04-05_09-00-00-000';
  const bMissing = '2025-03-09_00-00-00-000';

  /* 初次同步渲染：未加载月份应出 pending 占位，而非误报 missing */
  const h1 = renderMD(`![[~${tidNormal}#^${b1}]]`);
  assert.match(h1, /data-mirror-pending="1"/);
  assert.doesNotMatch(h1, /源记录不存在/);

  const hSilent = renderMD(`![[~${tidSilent}#^${bSilent}]]`);
  assert.match(hSilent, /data-mirror-pending="1"/, '静默话题也应自动进入异步水合');

  /* 批量水合：两条同月 + 一条静默 + 一条真正缺失 */
  readLog.length = 0;
  const el1 = makeFakeMirrorEl(nNormal.id, tidNormal, b1);
  const el2 = makeFakeMirrorEl(nNormal.id, tidNormal, b2);
  const elSilent = makeFakeMirrorEl(nSilent.id, tidSilent, bSilent);
  const elMissing = makeFakeMirrorEl(nNormal.id, tidNormal, bMissing);

  await hydratePendingMirrorEls([el1, el2, elSilent, elMissing]);

  assert.equal(
    readLog.filter(p => p === '灵感库/_记录-2025-03.md').length,
    1,
    '同一月份文件的多条镜像应合并为单次磁盘读取'
  );
  assert.equal(el1.classList.contains('pending'), false);
  assert.match(el1._bodyEl.innerHTML, /第一条远古灵感/);
  assert.match(el2._bodyEl.innerHTML, /第二条同月灵感/);
  assert.match(elSilent._bodyEl.innerHTML, /静默话题里的珍贵记录/);
  assert.equal(elMissing.classList.contains('missing'), true, '盘上确实不存在时应标记为 missing');

  /* 流式水合不得把源话题塞进常驻内存 */
  assert.equal(nNormal.entries.length, 0);
  assert.equal(nSilent.entries.length, 0);

  /* 水合后写入版本缓存：再次 renderMD 应同步直接出正文，不再 pending */
  const h1Again = renderMD(`![[~${tidNormal}#^${b1}]]`);
  assert.doesNotMatch(h1Again, /data-mirror-pending="1"/);
  assert.match(h1Again, /第一条远古灵感/);

  /* 按 blockId 精准失效后重新进入 pending */
  invalidateMirrorCache(b1);
  const h1AfterInv = renderMD(`![[~${tidNormal}#^${b1}]]`);
  assert.match(h1AfterInv, /data-mirror-pending="1"/);
  /* 未被失效的 b2 仍直接命中缓存 */
  const h2StillCached = renderMD(`![[~${tidNormal}#^${b2}]]`);
  assert.match(h2StillCached, /第二条同月灵感/);

  clearMDCache();
  assert.match(renderMD(`![[~${tidNormal}#^${b2}]]`), /data-mirror-pending="1"/, 'clearMDCache 应联动清镜像缓存');
});

/* ---------- 2. 镜像版本缓存：内存源记录修改后实时同步 ---------- */

test('mirror-cache: 内存源记录正文修改后镜像实时同步，不再返回旧缓存', () => {
  clearMirrorCache();
  const tid = '2026-01-01_00-00-00-000';
  const bid = '2026-06-01_08-00-00-000';
  const e = {
    id: 'e-live',
    text: '原始版本文案',
    createdAt: Date.parse('2026-06-01T08:00:00.000+08:00'),
    _writeStamp: '2026-06-01 08:00:00.000+08:00',
  };
  const node = {
    id: 'n-live', title: '实时话题', _name: '实时话题', _dir: null,
    topicId: '2026-01-01 00:00:00.000+08:00',
    children: [], entries: [e], pinned: [], folds: [],
    _allLoaded: true, _entriesLoaded: true,
  };
  Store.root.children = [node];
  Store.rebuildIndex();

  const first = renderMD(`![[~${tid}#^${bid}]]`);
  assert.match(first, /原始版本文案/);

  /* 修改源正文后，未手动清缓存也应因 text 版本比对立刻重渲染 */
  e.text = '修改后的最新文案';
  const second = renderMD(`![[~${tid}#^${bid}]]`);
  assert.match(second, /修改后的最新文案/);
  assert.doesNotMatch(second, /原始版本文案/);
});

/* ---------- 3. 贴纸改为点击加载：未加载只显示 emoji + 下载小 SVG ---------- */

test('sticker-click-load: 渲染为 emoji + 下载 SVG 占位按钮，点击后才读取并替换为图片，缺失时保留 emoji', async () => {
  const rendered = renderEntryBody({ text: '![sticker:💖](attachments/heart.webp)\n![](attachments/photo.png)' });
  assert.match(rendered.html, /class="sticker-stub"/);
  assert.match(rendered.html, /data-sticker-src="attachments\/heart\.webp"/);
  assert.match(rendered.html, /<span class="sticker-emoji">💖<\/span>/);
  assert.match(rendered.html, /<span class="sticker-dl"[^>]*><svg /);
  assert.doesNotMatch(rendered.html, /<img class="eimg" data-src="attachments\/heart\.webp"/, '贴纸不应生成自动水合的 img[data-src]');
  assert.match(rendered.html, /<img class="eimg" data-src="attachments\/photo\.png"/, '普通图片仍保持原自动水合');

  /* 模拟点击加载：文件存在 → 替换为 img.eimg.ok */
  const attDir = memDir('attachments', { 'heart.webp': 'FAKE_WEBP_BYTES' });
  const topicDir = memDir('贴纸测试', { attachments: attDir });
  const node = {
    id: 'n-sticker', title: '贴纸测试', _name: '贴纸测试', _dir: topicDir,
    children: [], entries: [], pinned: [], folds: [],
  };
  Store.root.children = [node];
  Store.rebuildIndex();
  Store.ui.selectedId = node.id;

  const prevCreateObjURL = URL.createObjectURL;
  const prevRevokeObjURL = URL.revokeObjectURL;
  URL.createObjectURL = () => 'blob:mock-sticker-url';
  URL.revokeObjectURL = () => {};

  try {
    let replaced = null;
    const btnOk = {
      isConnected: true,
      dataset: { stickerSrc: 'attachments/heart.webp', stickerAlt: 'sticker:💖' },
      classList: { add() {}, remove() {} },
      closest: () => ({ dataset: { node: node.id } }),
      replaceWith: el => { replaced = el; },
    };
    const ok = await loadStickerStub(btnOk);
    assert.equal(ok, true);
    assert.ok(replaced);
    assert.equal(replaced.className, 'eimg ok');
    assert.equal(replaced.src, 'blob:mock-sticker-url');
    assert.equal(replaced.alt, 'sticker:💖');
    assert.equal(replaced.dataset.path, 'attachments/heart.webp');
    assert.equal(replaced.dataset.stickerLoaded, '1');

    /* 文件缺失 → 优雅降级为保留 emoji 的 .tg-sticker */
    let fallback = null;
    const btnMissing = {
      isConnected: true,
      dataset: { stickerSrc: 'attachments/gone.webp', stickerAlt: 'sticker:🐱' },
      classList: { add() {}, remove() {} },
      closest: () => ({ dataset: { node: node.id } }),
      replaceWith: el => { fallback = el; },
    };
    const ok2 = await loadStickerStub(btnMissing);
    assert.equal(ok2, false);
    assert.ok(fallback);
    assert.equal(fallback.className, 'tg-sticker');
    assert.equal(fallback.textContent, '🐱');

    /* 清缓存调用 resetImageHydration 时，已展开贴纸应还原为 .sticker-stub，不留失效 blob 裂图 */
    let reverted = null;
    const loadedStickerImg = {
      alt: 'sticker:⭐',
      dataset: { path: 'attachments/star.webp', stickerLoaded: '1' },
      removeAttribute() {},
      classList: { remove() {} },
      replaceWith: el => { reverted = el; },
    };
    resetImageHydration({ querySelectorAll: sel => (sel === 'img.eimg' ? [loadedStickerImg] : []) });
    assert.ok(reverted);
    assert.equal(reverted.className, 'sticker-stub');
    assert.equal(reverted.dataset.stickerSrc, 'attachments/star.webp');
    assert.match(reverted.innerHTML, /⭐/);
  } finally {
    URL.createObjectURL = prevCreateObjURL;
    URL.revokeObjectURL = prevRevokeObjURL;
    Store.ui.selectedId = null;
  }
});
