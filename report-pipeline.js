const config = require('./config');
const feishuReader = require('./feishu-reader');
const llmParser = require('./llm-parser');
const gameCache = require('./game-cache');
const cardGenerator = require('./card-generator');
const cardSender = require('./card-sender');
const sendTargets = require('./send-targets');
const db = require('./db');
const trendAnalysis = require('./trend-analysis');
const anomalyDetection = require('./anomaly-detection');

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function generateReport(type, rows, dateRange, cache) {
  let inputData, cardJson;

  if (type === 'tencent') {
    const { games, total_cost } = await llmParser.parseTencentData(rows);
    const enriched = await gameCache.enrichGames(games, cache);
    inputData = {
      title: `${dateRange} 腾讯小游戏消耗排名分析`,
      date_range: dateRange,
      analysis_date: today(),
      data_source: config.DATA_SOURCE,
      data_source_name: config.DATA_SOURCE_NAME,
      data_source_url: config.DATA_SOURCE_URL,
      games: enriched,
      total_daily_cost: total_cost,
    };
  } else if (type === 'bytedance') {
    const { wx_games, dy_games, wx_total_cost, dy_total_cost } = await llmParser.parseByteDanceData(rows);
    const wxEnriched = await gameCache.enrichGames(wx_games, cache);
    const dyEnriched = await gameCache.enrichGames(dy_games, cache);
    inputData = {
      title: `${dateRange} 字节小游戏消耗排名分析`,
      date_range: dateRange,
      analysis_date: today(),
      data_source: config.DATA_SOURCE,
      data_source_name: config.DATA_SOURCE_NAME,
      data_source_url: config.DATA_SOURCE_URL,
      wx_games: wxEnriched,
      dy_games: dyEnriched,
      wx_total_daily_cost: wx_total_cost,
      dy_total_daily_cost: dy_total_cost,
    };
  } else if (type === 'tencent_app') {
    const { games, total_cost } = await llmParser.parseTencentAppData(rows);
    const enriched = await gameCache.enrichGames(games, cache, 'app');
    inputData = {
      title: `${dateRange} 腾讯手游消耗排名分析`,
      date_range: dateRange,
      analysis_date: today(),
      data_source: config.DATA_SOURCE,
      data_source_name: config.DATA_SOURCE_NAME,
      data_source_url: config.DATA_SOURCE_URL,
      games: enriched,
      total_daily_cost: total_cost,
    };
  } else if (type === 'bytedance_app') {
    const { games, total_cost } = await llmParser.parseByteDanceAppData(rows);
    const enriched = await gameCache.enrichGames(games, cache, 'app');
    inputData = {
      title: `${dateRange} 字节手游消耗排名分析`,
      date_range: dateRange,
      analysis_date: today(),
      data_source: config.DATA_SOURCE,
      data_source_name: config.DATA_SOURCE_NAME,
      data_source_url: config.DATA_SOURCE_URL,
      games: enriched,
      total_daily_cost: total_cost,
    };
  }

  // Enrich with trends and anomaly detection — store in DB, not in card
  let trends = null, anomalies = [];
  try {
    [trends, anomalies] = await Promise.all([
      trendAnalysis.getTrendsForReport(inputData, type, dateRange),
      anomalyDetection.detectAnomalies(inputData, type, dateRange),
    ]);
    if (trends) {
      await db.insertInsight({
        date_range: dateRange, report_type: type, insight_type: 'trend',
        content: trends.insight || trends.markdown,
        data_json: JSON.stringify(trends),
      });
    }
    if (anomalies && anomalies.length) {
      await db.insertInsight({
        date_range: dateRange, report_type: type, insight_type: 'anomaly',
        content: anomalyDetection.formatAnomaliesMarkdown(anomalies),
        data_json: JSON.stringify(anomalies),
      });
    }
  } catch (err) {
    console.error(`[Pipeline] ${type} 趋势/异常分析失败(不影响发送):`, err.message);
  }

  // Generate smart analysis with LLM (using trends, anomalies, and history)
  try {
    const historyInsights = await db.getInsights(type, 'summary', 3);
    const smartAnalysis = await trendAnalysis.generateSmartAnalysis(inputData, type, trends, anomalies, historyInsights);
    if (smartAnalysis) {
      inputData.smart_analysis = smartAnalysis;
      await db.insertInsight({
        date_range: dateRange, report_type: type, insight_type: 'summary',
        content: smartAnalysis,
      });
    }
  } catch (err) {
    console.error(`[Pipeline] ${type} 智能分析生成失败(使用模板fallback):`, err.message);
  }

  // Long-term analysis (trigger when 4+ prior weeks of summaries exist, excluding current)
  try {
    const allSummaries = await db.getInsights(type, 'summary', 10);
    const priorSummaries = allSummaries.filter(s => s.date_range !== dateRange);
    if (priorSummaries.length >= 4) {
      const longTerm = await trendAnalysis.generateLongTermInsight(type);
      if (longTerm) {
        await db.insertInsight({
          date_range: dateRange, report_type: type, insight_type: 'long_term',
          content: longTerm,
        });
      }
    }
  } catch (err) {
    console.error(`[Pipeline] ${type} 长周期分析失败:`, err.message);
  }

  // Generate card
  if (type === 'tencent') {
    cardJson = cardGenerator.generateTencentCard(inputData);
  } else if (type === 'bytedance') {
    cardJson = cardGenerator.generateByteDanceCard(inputData);
  } else if (type === 'tencent_app') {
    cardJson = cardGenerator.generateTencentAppCard(inputData);
  } else if (type === 'bytedance_app') {
    cardJson = cardGenerator.generateByteDanceAppCard(inputData);
  }

  return { type, cardJson, inputData };
}

async function sendAndRecord(type, cardJson, inputData, dateRange, targets, preRecords, abortController) {
  if (abortController && abortController.aborted) return [];
  const cardJsonStr = JSON.stringify(cardJson);
  const inputJsonStr = JSON.stringify(inputData);
  const sendResults = await cardSender.sendCardToAll(cardJson, targets);

  const records = [];
  for (let i = 0; i < sendResults.length; i++) {
    if (abortController && abortController.aborted) break;
    const sr = sendResults[i];
    const preId = preRecords && preRecords[i] ? preRecords[i].id : null;
    const status = sr.success ? 'success' : 'failure';
    try {
      if (preId) {
        await db.updateRecord(preId, {
          status,
          error_msg: sr.error || null,
          card_json: cardJsonStr,
          input_json: inputJsonStr,
          message_id: sr.message_id || null,
        });
        records.push({ report_type: type, status, record_id: preId, target: sr.target, message_id: sr.message_id, error: sr.error });
      } else {
        const id = await db.insertRecord({
          date_range: dateRange,
          report_type: type,
          status,
          error_msg: sr.error || null,
          card_json: cardJsonStr,
          input_json: inputJsonStr,
          message_id: sr.message_id || null,
          send_target: JSON.stringify(sr.target),
        });
        records.push({ report_type: type, status, record_id: id, target: sr.target, message_id: sr.message_id, error: sr.error });
      }
    } catch (dbErr) {
      console.error(`[Pipeline] ${type} DB 写入失败:`, dbErr.message);
      records.push({ report_type: type, status: 'failure', record_id: preId, target: sr.target, error: sr.error || dbErr.message });
    }
  }
  return records;
}

async function runPipeline({ types = ['tencent', 'bytedance', 'tencent_app', 'bytedance_app'], userId, chatId, sheetName, recordMap, abortController } = {}) {
  console.log(`[Pipeline] 开始执行 (${types.join(', ')}) - ${new Date().toLocaleString('zh-CN')}`);

  let rows, dateRange;
  try {
    const objToken = await feishuReader.getSpreadsheetToken(config.WIKI_TOKEN);
    const sheets = await feishuReader.getSheetList(objToken);

    let target;
    if (sheetName) {
      target = sheets.find(s => s.title === sheetName);
      if (!target) throw new Error(`标签页 "${sheetName}" 不存在，可用: ${sheets.map(s => s.title).join(', ')}`);
      dateRange = sheetName;
    } else {
      target = await llmParser.findLatestSheet(sheets);
      dateRange = target.dateRange;
    }
    console.log(`[Pipeline] 标签页: ${target.title} (${dateRange})`);

    rows = await feishuReader.readSheet(objToken, target.sheet_id);
    console.log(`[Pipeline] 读取到 ${rows.length} 行数据`);
  } catch (err) {
    console.error(`[Pipeline] 数据读取失败: ${err.message}`);
    const results = [];
    for (const type of types) {
      const preRecords = recordMap && recordMap[type];
      if (preRecords) {
        for (const pr of preRecords) {
          await db.updateRecord(pr.id, { status: 'failure', error_msg: `数据读取失败: ${err.message}` });
          results.push({ report_type: type, status: 'failure', record_id: pr.id, error: err.message });
        }
      } else {
        try {
          const id = await db.insertRecord({
            date_range: '-', report_type: type, status: 'failure',
            error_msg: `数据读取失败: ${err.message}`,
          });
          results.push({ report_type: type, status: 'failure', record_id: id, error: err.message });
        } catch {
          results.push({ report_type: type, status: 'failure', record_id: null, error: err.message });
        }
      }
    }
    return results;
  }

  const baseCache = gameCache.loadCache();

  if (recordMap) {
    for (const type of types) {
      const preRecords = recordMap[type];
      if (preRecords) {
        for (const pr of preRecords) {
          await db.updateRecord(pr.id, { date_range: dateRange });
        }
      }
    }
  }

  // CLI override: single target
  let targets;
  if (userId) {
    targets = [{ type: 'user', target: userId, name: 'CLI 指定用户' }];
  } else if (chatId) {
    targets = [{ type: 'chat', target: chatId, name: 'CLI 指定群聊' }];
  } else {
    targets = sendTargets.loadTargets();
    if (targets.length === 0) {
      console.error('[Pipeline] 未配置发送目标，请在管理页面添加');
      return [{ report_type: types.join(','), status: 'failure', record_id: null, error: '未配置发送目标' }];
    }
  }
  console.log(`[Pipeline] 发送目标: ${targets.length} 个`);

  // Phase 1: generate all reports in parallel
  const SEND_ORDER = ['tencent', 'bytedance', 'tencent_app', 'bytedance_app'];
  const orderedTypes = [...types].sort((a, b) => SEND_ORDER.indexOf(a) - SEND_ORDER.indexOf(b));

  console.log(`[Pipeline] 并行生成 ${types.length} 份报告...`);
  // Each lane gets its own shallow copy. Kept outside the promise so search
  // results can be merged even when the lane later fails (LLM / card script).
  const cacheCopies = types.map(() => ({ ...baseCache }));
  const genResults = await Promise.allSettled(
    types.map((type, i) => generateReport(type, rows, dateRange, cacheCopies[i]))
  );

  // All generation lanes have settled — tear down the shared headless browser.
  // Individual lanes must NOT close it themselves (a fast minigame lane would
  // kill an app lane's in-flight TapTap navigation).
  await gameCache.closeBrowser();

  const generated = new Map();
  const allResults = [];
  const mergedCache = { ...baseCache };
  let cacheDirty = false;
  for (let i = 0; i < types.length; i++) {
    // Merge only entries this lane actually wrote. enrichGames assigns new
    // objects, so unchanged entries keep the base reference. Copying the whole
    // snapshot would let a lane revert another lane's update to the same key.
    for (const [key, entry] of Object.entries(cacheCopies[i])) {
      if (entry !== baseCache[key]) {
        mergedCache[key] = entry;
        cacheDirty = true;
      }
    }
  }
  for (let i = 0; i < types.length; i++) {
    const type = types[i];
    const result = genResults[i];
    if (result.status === 'fulfilled') {
      generated.set(type, result.value);
    } else {
      console.error(`[Pipeline] ${type} 生成失败:`, result.reason?.message);
      const preRecords = recordMap && recordMap[type];
      if (preRecords) {
        for (const pr of preRecords) {
          await db.updateRecord(pr.id, { status: 'failure', error_msg: result.reason?.message, date_range: dateRange });
          allResults.push({ report_type: type, status: 'failure', record_id: pr.id, error: result.reason?.message });
        }
      } else {
        try {
          const id = await db.insertRecord({
            date_range: dateRange, report_type: type, status: 'failure',
            error_msg: result.reason?.message,
          });
          allResults.push({ report_type: type, status: 'failure', record_id: id, error: result.reason?.message });
        } catch (dbErr) {
          allResults.push({ report_type: type, status: 'failure', record_id: null, error: result.reason?.message });
        }
      }
    }
  }

  // Best-effort: a failed cache write only costs a re-search next run, so it
  // must never stop reports that were already generated from being sent.
  if (cacheDirty) {
    try {
      gameCache.saveCache(mergedCache);
    } catch (err) {
      console.error('[Pipeline] 游戏缓存落盘失败(不影响发送，下次运行会重新搜索):', err.message);
    }
  }

  // Phase 2: send in fixed order
  for (const type of orderedTypes) {
    const gen = generated.get(type);
    if (!gen) continue;
    const preRecords = recordMap && recordMap[type];
    const records = await sendAndRecord(type, gen.cardJson, gen.inputData, dateRange, targets, preRecords, abortController);
    allResults.push(...records);
  }

  for (const r of allResults) {
    const targetName = r.target?.name || '';
    if (r.status === 'success') {
      console.log(`[Pipeline] ${r.report_type} → ${targetName} 发送成功 (record #${r.record_id})`);
    } else {
      console.error(`[Pipeline] ${r.report_type} → ${targetName} 发送失败 (record #${r.record_id}): ${r.error}`);
    }
  }

  return allResults;
}

module.exports = { runPipeline };
