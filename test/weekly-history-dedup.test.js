// Regression test: "最近 N 周" 的历史数据必须按周去重。
//
// Bug: db.getRecentRecords / db.getInsights 按行取最近 N 条。但每份周报发给几个对象
// 就写几行 send_records（input_json 完全相同），同一周重跑还会再写一遍 send_records
// 和 summary。结果长周期分析要 8 周、实际只拿到约 4 周（腾讯小游戏 11.9-11.15 那次：
// 8 行只覆盖 4 个周期），prompt 和 LLM 输出却都写"8 周"；异常检测要 4 周、实际只有 2 周。
//
// 期望：每个 date_range 只算一周，取该周最后一次运行的数据。
//
// 离线运行：DB 重定向到 tmp/，Anthropic SDK 用桩替换并记录 prompt。

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const realConfig = require('../config');
const TMP_DB = path.join(__dirname, '..', 'tmp', 'test-weekly-history.db');
for (const f of [TMP_DB, TMP_DB + '.tmp']) { try { fs.unlinkSync(f); } catch {} }
require.cache[require.resolve('../config')].exports = Object.freeze({ ...realConfig, DB_PATH: TMP_DB });

const llmCalls = [];
const sdkId = require.resolve('@anthropic-ai/sdk');
require.cache[sdkId] = {
  id: sdkId, filename: sdkId, loaded: true, children: [], paths: [],
  exports: {
    default: class {
      constructor() {
        this.messages = {
          create: async (req) => {
            llmCalls.push(req.messages[0].content);
            return { content: [{ type: 'text', text: '桩输出：长周期分析文本，长度需要超过二十个字符才会被采用。' }] };
          },
        };
      }
    },
  },
};

const db = require('../db');
const trendAnalysis = require('../trend-analysis');
const anomalyDetection = require('../anomaly-detection');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const TARGETS = [
  { type: 'chat', target: 'oc_test_group_a', name: '测试群A' },
  { type: 'chat', target: 'oc_test_group_b', name: '测试群B' },
];

// 模拟一次 pipeline 运行：同一份数据发给两个对象，写两行 send_records，再写一条 summary。
async function simulateRun(reportType, dateRange, inputData, summaryText) {
  for (const t of TARGETS) {
    await db.insertRecord({
      date_range: dateRange, report_type: reportType, status: 'success',
      input_json: JSON.stringify(inputData), send_target: JSON.stringify(t), message_id: 'om_test',
    });
  }
  if (summaryText) {
    await db.insertInsight({ date_range: dateRange, report_type: reportType, insight_type: 'summary', content: summaryText });
  }
}

const tencentWeek = (total) => ({
  games: [{ name: '测试游戏甲', rank: 1, daily_cost: total, type: '角色扮演' }],
  total_daily_cost: total,
});

test('长周期分析的消耗趋势覆盖最近 8 个不同的周，重跑的周用最后一次的数据', async () => {
  // 10 周，每周发 2 个对象；11.2-11.8 重跑过一次（第二次总消耗 5500）。
  const weeks = [
    ['9.7-9.13', 1000], ['9.14-9.20', 1100], ['9.21-9.27', 1200], ['9.28-10.4', 1300],
    ['10.5-10.11', 1400], ['10.12-10.18', 1500], ['10.19-10.25', 1600], ['10.26-11.1', 1700],
    ['11.2-11.8', 5000], ['11.9-11.15', 1900],
  ];
  for (const [range, total] of weeks) {
    await simulateRun('tencent', range, tencentWeek(total), `${range} 周总结`);
    if (range === '11.2-11.8') await simulateRun('tencent', range, tencentWeek(5500), `${range} 周总结（重跑）`);
  }

  llmCalls.length = 0;
  const out = await trendAnalysis.generateLongTermInsight('tencent');
  assert.ok(out, '长周期分析应当生成内容');
  assert.strictEqual(llmCalls.length, 1);
  const prompt = llmCalls[0];

  const trendPart = prompt.split('【各周总消耗趋势】')[1].split('【各周分析摘要】')[0];
  const trendWeeks = [...trendPart.matchAll(/^(\S+): 总消耗/gm)].map(m => m[1]);
  assert.deepStrictEqual(trendWeeks, [
    '9.21-9.27', '9.28-10.4', '10.5-10.11', '10.12-10.18',
    '10.19-10.25', '10.26-11.1', '11.2-11.8', '11.9-11.15',
  ]);
  assert.match(trendPart, /^11\.2-11\.8: 总消耗5500万/m, '重跑的周应使用最后一次运行的数据');
});

test('长周期分析的周总结覆盖最近 8 个不同的周，prompt 写的周数与之一致', async () => {
  // 复用上一个用例写入的数据。
  const prompt = llmCalls[0];
  const summaryPart = prompt.split('【各周分析摘要】')[1].split('</data>')[0];
  const summaryWeeks = [...summaryPart.matchAll(/^\[(\S+)\]/gm)].map(m => m[1]);
  assert.deepStrictEqual(summaryWeeks, [
    '9.21-9.27', '9.28-10.4', '10.5-10.11', '10.12-10.18',
    '10.19-10.25', '10.26-11.1', '11.2-11.8', '11.9-11.15',
  ]);
  assert.match(summaryPart, /^\[11\.2-11\.8\] 11\.2-11\.8 周总结（重跑）/m, '重跑的周应使用最后一次的总结');
  assert.match(prompt, /最近8周的分析总结和数据/);
});

test('异常检测的历史游戏名覆盖最近 4 个不同的周', async () => {
  // 4 周历史，每周发 2 个对象。"老面孔游戏" 只在最早那周出现过。
  const appWeek = (names) => ({
    games: names.map((name, i) => ({ name, rank: i + 1, daily_cost: 100 - i, type: '策略' })),
    total_daily_cost: 300,
  });
  await simulateRun('tencent_app', '10.19-10.25', appWeek(['老面孔游戏', '常驻游戏A', '常驻游戏B']));
  await simulateRun('tencent_app', '10.26-11.1', appWeek(['常驻游戏A', '常驻游戏B', '常驻游戏C']));
  await simulateRun('tencent_app', '11.2-11.8', appWeek(['常驻游戏A', '常驻游戏B', '常驻游戏C']));
  await simulateRun('tencent_app', '11.9-11.15', appWeek(['常驻游戏A', '常驻游戏B', '常驻游戏C']));

  const current = appWeek(['老面孔游戏', '常驻游戏A', '常驻游戏B']);
  const anomalies = await anomalyDetection.detectAnomalies(current, 'tencent_app', '11.16-11.22');
  const flagged = anomalies.filter(a => a.type === 'new_top_rank').map(a => a.game);
  assert.deepStrictEqual(flagged, [], '4 周内出现过的游戏不应被判为新进前 5');
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`  ok  ${name}`);
    } catch (err) {
      failed++;
      console.log(`FAIL  ${name}\n      ${err.message.split('\n').join('\n      ')}`);
    }
  }
  for (const f of [TMP_DB, TMP_DB + '.tmp']) { try { fs.unlinkSync(f); } catch {} }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
