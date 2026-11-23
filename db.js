const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');
const config = require('./config');

fs.mkdirSync(path.dirname(config.DB_PATH), { recursive: true });

let db = null;
let dbPromise = null;
let saving = false;
let lastSaveMtime = 0;
let SQL = null;
let reloading = false;

async function getDb() {
  if (db) {
    if (!reloading) {
      try {
        reloading = true;
        const fileMtime = fs.statSync(config.DB_PATH).mtimeMs;
        if (fileMtime > lastSaveMtime && lastSaveMtime > 0) {
          const buffer = fs.readFileSync(config.DB_PATH);
          const oldDb = db;
          db = new SQL.Database(buffer);
          try { oldDb.close(); } catch {}
          lastSaveMtime = fileMtime;
        }
      } catch {} finally {
        reloading = false;
      }
    }
    return db;
  }
  if (dbPromise) return dbPromise;
  dbPromise = (async () => {
    SQL = await initSqlJs();
    try {
      const buffer = fs.readFileSync(config.DB_PATH);
      db = new SQL.Database(buffer);
    } catch (err) {
      if (err.code === 'ENOENT') {
        db = new SQL.Database();
      } else if (err.code === 'EACCES' || err.code === 'EBUSY' || err.code === 'EPERM') {
        throw new Error(`[DB] 数据库文件不可读 (${err.code}): ${err.message}，请检查文件权限或锁定状态`);
      } else {
        const backupPath = config.DB_PATH + '.corrupt.' + Date.now();
        try { fs.copyFileSync(config.DB_PATH, backupPath); } catch (copyErr) {
          throw new Error(`[DB] 数据库损坏且备份失败 (${copyErr.code || copyErr.message})，拒绝启动以保护数据`);
        }
        console.error(`[DB] 数据库文件损坏，已备份到 ${backupPath}:`, err.message);
        db = new SQL.Database();
      }
    }
    db.run(`
      CREATE TABLE IF NOT EXISTS send_records (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at  TEXT NOT NULL,
        date_range  TEXT NOT NULL,
        report_type TEXT NOT NULL,
        status      TEXT NOT NULL,
        error_msg   TEXT,
        card_json   TEXT,
        input_json  TEXT,
        message_id  TEXT,
        send_target TEXT
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_records_type ON send_records(report_type)');
    db.run('CREATE INDEX IF NOT EXISTS idx_records_status ON send_records(status)');
    db.run(`
      CREATE TABLE IF NOT EXISTS game_tags (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at  TEXT NOT NULL,
        game_name   TEXT NOT NULL,
        category    TEXT NOT NULL,
        source      TEXT NOT NULL,
        link        TEXT,
        raw_type    TEXT,
        norm_type   TEXT
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_game_tags_name ON game_tags(game_name)');
    db.run('CREATE INDEX IF NOT EXISTS idx_game_tags_category ON game_tags(category)');
    db.run(`
      CREATE TABLE IF NOT EXISTS analysis_insights (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at   TEXT NOT NULL,
        date_range   TEXT NOT NULL,
        report_type  TEXT NOT NULL,
        insight_type TEXT NOT NULL,
        content      TEXT NOT NULL,
        data_json    TEXT
      )
    `);
    db.run('CREATE INDEX IF NOT EXISTS idx_insights_type ON analysis_insights(report_type, insight_type)');
    db.run('CREATE INDEX IF NOT EXISTS idx_insights_date ON analysis_insights(date_range)');
    try { db.run('ALTER TABLE send_records ADD COLUMN send_target TEXT'); } catch {}
    try { lastSaveMtime = fs.statSync(config.DB_PATH).mtimeMs; } catch {}
    return db;
  })().catch(err => {
    db = null;
    dbPromise = null;
    throw err;
  });
  return dbPromise;
}

function saveDb() {
  if (!db || saving) return;
  saving = true;
  try {
    const data = db.export();
    const tmpPath = config.DB_PATH + '.tmp';
    fs.writeFileSync(tmpPath, Buffer.from(data));
    fs.renameSync(tmpPath, config.DB_PATH);
    try { lastSaveMtime = fs.statSync(config.DB_PATH).mtimeMs; } catch {}
  } finally {
    saving = false;
  }
}

function localNow() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function rowToObj(columns, values) {
  const obj = {};
  columns.forEach((col, i) => { obj[col] = values[i]; });
  return obj;
}

function queryAll(sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    if (params.length) stmt.bind(params);
    const results = [];
    while (stmt.step()) {
      results.push(rowToObj(stmt.getColumnNames(), stmt.get()));
    }
    return results;
  } finally {
    stmt.free();
  }
}

function queryOne(sql, params = []) {
  const rows = queryAll(sql, params);
  return rows[0] || null;
}

async function insertRecord({ date_range, report_type, status, error_msg = null, card_json = null, input_json = null, message_id = null, send_target = null }) {
  await getDb();
  db.run(
    `INSERT INTO send_records (created_at, date_range, report_type, status, error_msg, card_json, input_json, message_id, send_target)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [localNow(), date_range, report_type, status, error_msg, card_json, input_json, message_id, send_target]
  );
  const row = queryOne('SELECT last_insert_rowid() as id');
  saveDb();
  return row ? row.id : null;
}

async function updateRecord(id, fields) {
  await getDb();
  const allowed = ['status', 'error_msg', 'card_json', 'input_json', 'message_id', 'send_target', 'date_range'];
  const sets = [];
  const params = [];
  for (const key of allowed) {
    if (key in fields) { sets.push(`${key} = ?`); params.push(fields[key]); }
  }
  if (sets.length === 0) return;
  params.push(id);
  db.run(`UPDATE send_records SET ${sets.join(', ')} WHERE id = ?`, params);
  saveDb();
}

async function cleanupPendingRecords() {
  await getDb();
  db.run(`UPDATE send_records SET status = 'failure', error_msg = '服务重启，未完成的任务已标记失败' WHERE status = 'pending'`);
  saveDb();
  const row = queryOne(`SELECT changes() as cnt`);
  return row ? row.cnt : 0;
}

async function markPendingAsFailed(ids, errorMsg) {
  await getDb();
  if (!ids || !ids.length) return;
  const placeholders = ids.map(() => '?').join(',');
  db.run(`UPDATE send_records SET status = 'failure', error_msg = ? WHERE id IN (${placeholders}) AND status = 'pending'`, [errorMsg, ...ids]);
  saveDb();
}

async function getRecordsByIds(ids) {
  await getDb();
  if (!ids.length) return [];
  const placeholders = ids.map(() => '?').join(',');
  return queryAll(`SELECT id, status, report_type, error_msg FROM send_records WHERE id IN (${placeholders})`, ids);
}

async function getRecordById(id) {
  await getDb();
  return queryOne('SELECT * FROM send_records WHERE id = ?', [id]);
}

async function getRecords({ report_type, status, dateFrom, dateTo, dateRange, targetType, target, page = 1, pageSize = 20 } = {}) {
  await getDb();
  let where = [];
  let params = [];
  if (report_type) { where.push('report_type = ?'); params.push(report_type); }
  if (status) { where.push('status = ?'); params.push(status); }
  if (dateFrom) { where.push('created_at >= ?'); params.push(dateFrom); }
  if (dateTo) { where.push('created_at <= ?'); params.push(dateTo + ' 23:59:59'); }
  if (dateRange) { where.push('date_range LIKE ?'); params.push(`%${dateRange}%`); }
  if (targetType) { where.push('send_target LIKE ?'); params.push(`%"type":"${targetType}"%`); }
  if (target) { where.push('send_target LIKE ?'); params.push(`%${target}%`); }

  const whereClause = where.length > 0 ? 'WHERE ' + where.join(' AND ') : '';
  const offset = (page - 1) * pageSize;

  const countRow = queryOne(`SELECT COUNT(*) as total FROM send_records ${whereClause}`, params);
  const rows = queryAll(
    `SELECT id, created_at, date_range, report_type, status, error_msg, message_id, send_target
     FROM send_records ${whereClause}
     ORDER BY id DESC
     LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );

  return { total: countRow.total, page, pageSize, records: rows };
}

async function insertGameTag({ game_name, category, source, link = null, raw_type = null, norm_type = null }) {
  await getDb();
  db.run(
    `INSERT INTO game_tags (created_at, game_name, category, source, link, raw_type, norm_type)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [localNow(), game_name, category, source, link, raw_type, norm_type]
  );
  saveDb();
}

async function getGameTags({ game_name, category, page = 1, pageSize = 50 } = {}) {
  await getDb();
  let where = [];
  let params = [];
  if (game_name) { where.push('game_name = ?'); params.push(game_name); }
  if (category) { where.push('category = ?'); params.push(category); }
  const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const offset = (page - 1) * pageSize;
  const countRow = queryOne(`SELECT COUNT(*) as total FROM game_tags ${whereClause}`, params);
  const rows = queryAll(
    `SELECT * FROM game_tags ${whereClause} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );
  return { total: countRow.total, page, pageSize, records: rows };
}

async function getTagMappings() {
  await getDb();
  return queryAll(
    `SELECT raw_type, norm_type, COUNT(*) as cnt
     FROM game_tags
     WHERE raw_type IS NOT NULL AND norm_type IS NOT NULL AND norm_type != '-' AND raw_type != '-'
     GROUP BY raw_type, norm_type
     ORDER BY cnt DESC`
  );
}

async function getLastSuccessRecord(reportType, excludeDateRange) {
  await getDb();
  return queryOne(
    `SELECT input_json, date_range FROM send_records
     WHERE report_type = ? AND status = 'success' AND date_range != ? AND input_json IS NOT NULL
     ORDER BY id DESC LIMIT 1`,
    [reportType, excludeDateRange]
  );
}

// 最近 limit 个周期，每个 date_range 只取最后一行。同一份周报发给几个对象就有几行
// 相同的 input_json，重跑还会再写一遍，按行取会让"最近 N 周"实际不到 N 周。
async function getRecentRecords(reportType, limit = 4) {
  await getDb();
  return queryAll(
    `SELECT input_json, date_range FROM send_records
     WHERE id IN (
       SELECT MAX(id) FROM send_records
       WHERE report_type = ? AND status = 'success' AND input_json IS NOT NULL
       GROUP BY date_range
     )
     ORDER BY id DESC LIMIT ?`,
    [reportType, limit]
  );
}

async function insertInsight({ date_range, report_type, insight_type, content, data_json = null }) {
  await getDb();
  db.run(
    `INSERT INTO analysis_insights (created_at, date_range, report_type, insight_type, content, data_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [localNow(), date_range, report_type, insight_type, content, data_json]
  );
  saveDb();
}

// 最近 limit 个周期，每个 date_range 只取最后生成的一条（同一周重跑会重复写入）。
async function getInsights(reportType, insightType, limit = 5) {
  await getDb();
  return queryAll(
    `SELECT * FROM analysis_insights
     WHERE id IN (
       SELECT MAX(id) FROM analysis_insights
       WHERE report_type = ? AND insight_type = ?
       GROUP BY date_range
     )
     ORDER BY id DESC LIMIT ?`,
    [reportType, insightType, limit]
  );
}

async function getInsightsByDateRange(reportType, dateRange) {
  await getDb();
  return queryAll(
    `SELECT * FROM analysis_insights
     WHERE report_type = ? AND date_range = ?
     ORDER BY id DESC`,
    [reportType, dateRange]
  );
}

async function getInsightById(id) {
  await getDb();
  const rows = queryAll('SELECT * FROM analysis_insights WHERE id = ?', [id]);
  return rows[0] || null;
}

async function getInsightsFiltered({ report_type, insight_type, dateRange, page = 1, pageSize = 20 } = {}) {
  await getDb();
  let where = '1=1';
  const params = [];
  if (report_type) { where += ' AND report_type = ?'; params.push(report_type); }
  if (insight_type) { where += ' AND insight_type = ?'; params.push(insight_type); }
  if (dateRange) { where += ' AND date_range LIKE ?'; params.push(`%${dateRange}%`); }

  const countRows = queryAll(`SELECT COUNT(*) as cnt FROM analysis_insights WHERE ${where}`, params);
  const total = countRows.length ? countRows[0].cnt : 0;

  const offset = (page - 1) * pageSize;
  const rows = queryAll(
    `SELECT * FROM analysis_insights WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );
  return { total, page, pageSize, records: rows };
}

module.exports = { getDb, insertRecord, updateRecord, cleanupPendingRecords, markPendingAsFailed, getRecordById, getRecordsByIds, getRecords, insertGameTag, getGameTags, getTagMappings, getLastSuccessRecord, getRecentRecords, insertInsight, getInsights, getInsightsByDateRange, getInsightById, getInsightsFiltered };
