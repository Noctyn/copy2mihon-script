import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const protobuf = require('protobufjs');
const pako = require('pako');
const Long = require('long');

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const SRC_PATH = path.join(ROOT_DIR, 'src', 'copy2mihon.user.js');
const DIST_PATH = path.join(ROOT_DIR, 'dist', 'copy2mihon.user.js');
const plain = (v) => JSON.parse(JSON.stringify(v));

function loadUserscript(fetchImpl) {
  const code = fs.readFileSync(SRC_PATH, 'utf8');
  let exported = null;

  const storageMap = new Map();
  const storage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
  };

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextEncoder,
    TextDecoder,
    AbortController,
    Headers,
    URL,
    Uint8Array,
    ArrayBuffer,
    Blob,
    BigInt,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    Math,
    Date,
    Promise,
    Error,
    RegExp,
    JSON,
    crypto: crypto.webcrypto,
    localStorage: storage,
    sessionStorage: storage,
    protobuf,
    pako,
    Long,
    fetch: fetchImpl || (async () => {
      throw new Error('Unexpected fetch in test');
    }),
    __C2M_TEST_HOOK__: (api) => {
      exported = api;
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  vm.runInNewContext(code, sandbox, { filename: SRC_PATH });
  assert.ok(exported, '__C2M_TEST_HOOK__ should expose userscript API');
  return exported;
}

test('dist/copy2mihon.user.js is byte-identical to src/copy2mihon.user.js', () => {
  const srcBuf = fs.readFileSync(SRC_PATH);
  const distBuf = fs.readFileSync(DIST_PATH);
  assert.equal(Buffer.compare(srcBuf, distBuf), 0);
});

test('helpers: mojibake, chapter number, status, categories, fallback key', async () => {
  const api = loadUserscript();

  assert.equal(api.repairMojibake('ç¬¬01å·»'), '第01巻');
  assert.equal(api.repairMojibake('33è¯\x9då…¬å‘Š'), '33话公告');

  assert.equal(api.parseChapterNumber('第2卷 第10话'), 10);
  assert.equal(api.parseChapterNumber('第01-04话'), 4);
  assert.equal(api.parseChapterNumber('阅读历史'), 0);

  assert.equal(api.normalizeComicStatus({ value: 0, display: '连载中' }), 1);
  assert.equal(api.normalizeComicStatus({ value: 1, display: '已完结' }), 2);
  assert.equal(api.normalizeComicStatus(0), 1);
  assert.equal(api.normalizeComicStatus(1), 2);

  assert.deepEqual(plain(api.parseCategoryNames('拷贝漫画, 动作')), ['拷贝漫画', '动作']);
  assert.deepEqual(plain(api.parseCategoryNames('none')), []);
  assert.deepEqual(plain(api.parseCategoryNames('')), []);

  const fbKey = await api.stableFallbackKey({ name: 'Test Comic' });
  assert.match(fbKey, /^nopathword_[0-9a-f]{16}$/);
});

test('extractChapterRef reads last_browse and comic.browse without confusing comic.last_chapter_id', () => {
  const api = loadUserscript();

  const fromLastBrowse = api.extractChapterRef(
    {
      last_browse: { last_browse_id: 'br-1', last_browse_name: '第02話' },
      comic: { path_word: 'demo', last_chapter_id: 'latest-99', last_chapter_name: '第99話' },
    },
    null
  );
  assert.deepEqual(plain(fromLastBrowse), { chUuid: 'br-1', chName: '第02話' });

  const fromComicBrowse = api.extractChapterRef(
    {
      comic: {
        path_word: 'demo',
        last_chapter_id: 'latest-99',
        browse: { chapter_uuid: 'cb-5', chapter_name: '第05話' },
      },
    },
    null
  );
  assert.deepEqual(plain(fromComicBrowse), { chUuid: 'cb-5', chName: '第05話' });
  assert.equal(api.extractExplicitReadTime({ comic: { datetime_updated: '2026-12-08' } }), null);
});

test('protobuf roundtrip preserves Komikku extended passthrough fields', () => {
  const api = loadUserscript();
  const Backup = api.initProtobuf();

  const raw = {
    backupManga: [
      {
        source: 6696312508930833206,
        url: '/comic/test',
        title: 'Test',
        mergedMangaReferences: [Buffer.from('ref-1')],
        flatMetadata: Buffer.from('meta-1'),
        customStatus: 2,
        customThumbnailUrl: 'https://example.com/c.jpg',
        customTitle: 'Custom Title',
        customGenre: ['Action'],
        memo: Buffer.from('{}'),
      },
    ],
    backupSavedSearches: [Buffer.from('search-1')],
    backupFeeds: [Buffer.from('feed-1')],
  };

  assert.equal(Backup.verify(raw), null);
  const encoded = Backup.encode(Backup.create(raw)).finish();
  const decoded = Backup.decode(encoded);

  assert.equal(decoded.backupSavedSearches.length, 1);
  assert.equal(decoded.backupFeeds.length, 1);
  assert.equal(decoded.backupManga[0].customTitle, 'Custom Title');
  assert.equal(decoded.backupManga[0].customStatus, 2);
  assert.deepEqual(plain(decoded.backupManga[0].customGenre), ['Action']);
});

test('convertToMihonBackup supports multi-category, description, genre, and shelf last_browse', async () => {
  const api = loadUserscript();
  const backup = await api.convertToMihonBackup(
    [
      {
        last_browse: { last_browse_id: 'u-2', last_browse_name: '第2话' },
        comic: {
          path_word: 'onepiece',
          name: '海贼王',
          author: [{ name: '尾田' }],
          brief: '大海贼时代',
          theme: [{ name: '热血' }],
          status: 0,
          datetime_updated: '2026-11-20',
        },
      },
    ],
    [],
    '拷贝漫画, 热血'
  );

  assert.equal(backup.backupCategories.length, 2);
  assert.deepEqual(plain(backup.backupCategories.map((c) => c.name)), ['拷贝漫画', '热血']);
  const m = backup.backupManga[0];
  assert.deepEqual(plain(m.categories), [0, 1]);
  assert.equal(m.description, '大海贼时代');
  assert.deepEqual(plain(m.genre), ['热血']);
  assert.equal(m.chapters.length, 1);
  assert.equal(m.chapters[0].url, '/comic/onepiece/chapter/u-2');
  assert.equal(m.history.length, 1);
});

test('mergeWithLocalBackup preserves existing lastRead against comic.datetime_updated and handles category ID gaps', async () => {
  const api = loadUserscript();
  const existingBackup = {
    backupCategories: [
      { name: '爱情', order: 1, id: 1, flags: 0 },
      { name: '科幻', order: 12, id: 13, flags: 0 },
    ],
    backupManga: [
      {
        source: Long.fromString(api.DEFAULT_COPYMANGA_SOURCE_ID),
        url: '/comic/existing',
        title: 'Existing',
        favorite: true,
        categories: [1],
        chapters: [
          {
            url: '/comic/existing/chapter/u-1',
            name: '第1话',
            read: true,
            lastPageRead: 10,
            chapterNumber: 1,
          },
          {
            url: '/comic/existing/chapter/u-2',
            name: '第2话',
            read: false,
            lastPageRead: 0,
            chapterNumber: 2,
          },
        ],
        history: [
          {
            url: '/comic/existing/chapter/u-1',
            lastRead: Long.fromNumber(1700000000000),
            readDuration: 0,
          },
        ],
      },
    ],
    backupSources: [],
  };

  const subs = [
    {
      last_browse: { last_browse_id: 'u-2', last_browse_name: '第2话' },
      comic: { path_word: 'existing', name: 'Existing', datetime_updated: '2026-12-08' },
    },
    {
      comic: { path_word: 'newone', name: 'New One', datetime_updated: '2026-12-08' },
    },
  ];
  const hist = [
    {
      last_chapter_id: 'u-1',
      last_chapter_name: '第1话',
      comic: { path_word: 'existing', name: 'Existing', datetime_updated: '2026-12-08' },
    },
  ];

  const { mergedBackup, stats } = await api.mergeWithLocalBackup(existingBackup, subs, hist, '拷贝漫画');
  assert.equal(mergedBackup.backupCategories.at(-1).id, 14);
  assert.equal(mergedBackup.backupCategories.at(-1).order, 13);

  const m0 = mergedBackup.backupManga[0];
  // Existing lastRead MUST NOT be clobbered by comic.datetime_updated
  assert.equal(Number(m0.history[0].lastRead), 1700000000000);
  // Shelf last_browse marked chapter 2 read and added its history
  assert.equal(m0.chapters[1].read, true);
  assert.equal(m0.history.length, 2);
  // Existing categories preserved
  assert.deepEqual(plain(m0.categories), [1]);
  assert.equal(stats.new_manga_added, 1);
  assert.equal(stats.chapters_marked_read, 1);
});

test('fetchWithRetry throws on exhausted 429 and fails fast on 400/404', async () => {
  let calls429 = 0;
  const api429 = loadUserscript(async () => {
    calls429++;
    return {
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      headers: { get: () => '0' },
      json: async () => ({}),
    };
  });
  await assert.rejects(
    () => api429.fetchWithRetry('https://example.com/api', 'tok', 2),
    /429/
  );
  assert.equal(calls429, 2);

  let calls404 = 0;
  const api404 = loadUserscript(async () => {
    calls404++;
    return {
      ok: false,
      status: 404,
      statusText: 'Not Found',
      headers: { get: () => null },
      json: async () => ({}),
    };
  });
  await assert.rejects(
    () => api404.fetchWithRetry('https://example.com/missing', 'tok', 3),
    /404/
  );
  assert.equal(calls404, 1);
});

test('selectCopyMangaFavorites excludes DMZJ / non-CopyManga / non-favorite entries', () => {
  const api = loadUserscript();
  const selected = api.selectCopyMangaFavorites([
    { source: Long.fromString('6696312508930833206'), url: '/comic/valid_copy', title: 'Copy', favorite: true },
    { source: Long.fromString('6696312508930833206'), url: '/comic/unfav_copy', title: 'Unfav', favorite: false },
    { source: Long.fromString('2884190037559093788'), url: '/comic/comic_24103.json?version=2.7.019', title: 'DMZJ', favorite: true },
    { source: Long.fromString('2853734405579058222'), url: '/comic/hanime', title: 'Hanime', favorite: true },
  ]);

  assert.equal(selected.length, 1);
  assert.equal(selected[0].url, '/comic/valid_copy');

  const targets = api.buildSubscribeTargets(
    [
      { url: '/comic/valid_copy', title: 'Copy' },
      { url: '/comic/valid_copy', title: 'Copy Dup' },
      { url: '/comic/already_in_cloud', title: 'Cloud' },
    ],
    new Set(['already_in_cloud'])
  );
  assert.deepEqual(plain(targets), [{ pw: 'valid_copy', title: 'Copy' }]);
});
