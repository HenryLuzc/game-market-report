// Regression test: game-cache persistence in runPipeline.
//
// Bugs covered:
// 1. A failed cache write (Windows EPERM on rename) inside enrichGames rejected
//    the whole bytedance lane, so a successfully generated report was never
//    sent (record #533, 2026-12-05). Cache persistence is best-effort and must
//    never block sending.
// 2. The merged save only ran when the key count grew. Updating an existing key
//    (e.g. an entry with an empty link getting its link filled in) kept the
//    count equal, so the update was silently dropped.
// 3. A lane's search results were only merged when generation succeeded. A lane
//    that searched, then failed later (LLM / card script), lost its results.
//
// All external modules are stubbed; runs offline.

const assert = require('assert');

function stub(rel, exports) {
  const id = require.resolve(rel);
  require.cache[id] = { id, filename: id, loaded: true, children: [], paths: [], exports };
}

// ---- controllable game-cache stub ----
const cacheState = { disk: {}, saves: [], saveThrows: false, enrich: null };
stub('../game-cache', {
  loadCache: () => JSON.parse(JSON.stringify(cacheState.disk)),
  saveCache: (c) => {
    if (cacheState.saveThrows) {
      const e = new Error("EPERM: operation not permitted, rename 'game-cache.json.x.tmp' -> 'game-cache.json'");
      e.code = 'EPERM';
      throw e;
    }
    cacheState.saves.push(JSON.parse(JSON.stringify(c)));
    cacheState.disk = JSON.parse(JSON.stringify(c));
  },
  // Mirror the real default: the pipeline omits category for minigame lanes.
  enrichGames: async (games, cache, category = 'minigame') => cacheState.enrich(games, cache, category),
  closeBrowser: async () => {},
});

// ---- per-type generation failure switch ----
const failCardFor = new Set();
const sent = [];

stub('../feishu-reader', {
  getSpreadsheetToken: async () => 'tok',
  getSheetList: async () => [{ title: '12.01-12.07', sheet_id: 's1' }],
  readSheet: async () => [['row']],
});
stub('../llm-parser', {
  findLatestSheet: async (sheets) => ({ ...sheets[0], dateRange: sheets[0].title }),
  parseTencentData: async () => ({ games: [{ name: 'T1' }], total_cost: 1 }),
  parseByteDanceData: async () => ({ wx_games: [{ name: 'B1' }], dy_games: [{ name: 'B2' }], wx_total_cost: 1, dy_total_cost: 1 }),
  parseTencentAppData: async () => ({ games: [{ name: 'TA1' }], total_cost: 1 }),
  parseByteDanceAppData: async () => ({ games: [{ name: 'BA1' }], total_cost: 1 }),
});
const card = (type) => () => {
  if (failCardFor.has(type)) throw new Error(`card script failed for ${type}`);
  return { type };
};
stub('../card-generator', {
  generateTencentCard: card('tencent'),
  generateByteDanceCard: card('bytedance'),
  generateTencentAppCard: card('tencent_app'),
  generateByteDanceAppCard: card('bytedance_app'),
});
stub('../card-sender', {
  sendCardToAll: async (cardJson, targets) => {
    sent.push(cardJson.type);
    return targets.map(t => ({ success: true, message_id: `om_${cardJson.type}`, target: t }));
  },
});
stub('../send-targets', { loadTargets: () => [] });
let nextId = 1;
stub('../db', {
  insertRecord: async () => nextId++,
  updateRecord: async () => {},
  insertInsight: async () => {},
  getInsights: async () => [],
});
stub('../trend-analysis', {
  getTrendsForReport: async () => null,
  generateSmartAnalysis: async () => null,
  generateLongTermInsight: async () => null,
});
stub('../anomaly-detection', { detectAnomalies: async () => [], formatAnomaliesMarkdown: () => '' });

const { runPipeline } = require('../report-pipeline');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function reset() {
  cacheState.disk = {};
  cacheState.saves = [];
  cacheState.saveThrows = false;
  cacheState.enrich = async (games) => games.map(g => ({ ...g, link: '', type: '-' }));
  failCardFor.clear();
  sent.length = 0;
}

const USER = 'ou_test';
const ALL = ['tencent', 'bytedance', 'tencent_app', 'bytedance_app'];

test('cache save failure does not block sending any report', async () => {
  reset();
  cacheState.saveThrows = true;
  cacheState.enrich = async (games, cache, category) => {
    for (const g of games) cache[`${g.name}_${category}`] = { link: `https://x/${g.name}`, type: 'RPG', category };
    return games.map(g => ({ ...g, link: `https://x/${g.name}`, type: 'RPG' }));
  };
  const results = await runPipeline({ types: ALL, userId: USER });
  assert.deepStrictEqual(sent.sort(), [...ALL].sort(), 'all four reports must still be sent');
  assert.ok(results.every(r => r.status === 'success'), JSON.stringify(results));
});

test('updating an existing key (same key count) is persisted', async () => {
  reset();
  cacheState.disk = { 'B1_minigame': { link: '', type: '-', category: 'minigame' } };
  cacheState.enrich = async (games, cache, category) => {
    for (const g of games) {
      if (g.name === 'B1') cache['B1_minigame'] = { link: 'https://x/B1', type: 'RPG', category };
    }
    return games;
  };
  await runPipeline({ types: ['bytedance'], userId: USER });
  assert.strictEqual(cacheState.saves.length, 1, 'cache must be saved once');
  assert.strictEqual(cacheState.disk['B1_minigame'].link, 'https://x/B1');
});

test('search results survive a later generation failure in the same lane', async () => {
  reset();
  failCardFor.add('bytedance');
  cacheState.enrich = async (games, cache, category) => {
    for (const g of games) cache[`${g.name}_${category}`] = { link: `https://x/${g.name}`, type: 'RPG', category };
    return games;
  };
  const results = await runPipeline({ types: ['tencent', 'bytedance'], userId: USER });
  assert.ok(cacheState.disk['B1_minigame'], 'failed lane B1 result must be saved');
  assert.ok(cacheState.disk['B2_minigame'], 'failed lane B2 result must be saved');
  assert.ok(cacheState.disk['T1_minigame'], 'successful lane result must be saved');
  assert.deepStrictEqual(sent, ['tencent']);
  assert.strictEqual(results.find(r => r.report_type === 'bytedance').status, 'failure');
});

test("a lane that did not touch a key must not revert another lane's update to it", async () => {
  reset();
  // tencent updates the existing T1 entry; bytedance (merged after it) never
  // touches T1, but its shallow cache copy still holds the stale base value.
  cacheState.disk = { 'T1_minigame': { link: '', type: '-', category: 'minigame' } };
  cacheState.enrich = async (games, cache, category) => {
    for (const g of games) {
      if (g.name === 'T1') cache['T1_minigame'] = { link: 'https://x/T1', type: 'RPG', category };
    }
    return games;
  };
  await runPipeline({ types: ['tencent', 'bytedance'], userId: USER });
  assert.strictEqual(cacheState.disk['T1_minigame'].link, 'https://x/T1');
});

test('no save when nothing changed', async () => {
  reset();
  cacheState.disk = { 'T1_minigame': { link: 'https://x/T1', type: 'RPG', category: 'minigame' } };
  await runPipeline({ types: ['tencent'], userId: USER });
  assert.strictEqual(cacheState.saves.length, 0);
});

test('enrichGames no longer writes the cache file itself', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'game-cache.js'), 'utf-8');
  const body = src.slice(src.indexOf('async function enrichGames'), src.indexOf('function updateCacheEntry'));
  assert.ok(!/saveCache\(/.test(body), 'enrichGames must leave persistence to the pipeline');
});

(async () => {
  const origErr = console.error, origLog = console.log;
  let failed = 0;
  for (const { name, fn } of tests) {
    console.error = () => {}; console.log = () => {};
    try {
      await fn();
      console.log = origLog; console.log(`  ok  ${name}`);
    } catch (err) {
      failed++;
      console.log = origLog; console.log(`FAIL  ${name}\n      ${err.message}`);
    } finally {
      console.error = origErr; console.log = origLog;
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
