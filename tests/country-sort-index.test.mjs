import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { countrySortIndexSql, siteOrder } from '../src/sites.js';

// 国の並び索引 idx_sites_country_sort（migration 0043。#160）。
//  (1) 定義どおり: country_code 先頭 + 並び列（SORT_KEYS）+ 部分索引の条件（country_code IS NOT NULL）
//  (2) src/sites.js の countrySortIndexSql() と migration の CREATE INDEX が一致する
//     （scripts/check-api-headers.mjs の一致検査と同じ内容をテストでも固定する）
//  (3) 国で絞った一覧のクエリが EXPLAIN でこの索引を使う（全件走査で country_code を絞らない）
// ローカル sqlite のみ。migration の流し方は tests/media-jobs-migration.test.mjs と同じ。
const files = readdirSync(new URL('../migrations/', import.meta.url)).filter(f => f.endsWith('.sql')).sort();
function migrated() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)');
  for (const file of files) db.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  return db;
}

test('0043: idx_sites_country_sort は country_code 先頭 + 並び列の部分索引として定義される', () => {
  const db = migrated();
  const row = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_sites_country_sort'`).get();
  assert.ok(row, '索引がある');
  assert.match(row.sql, /ON sites \(country_code, bulk_import, datetime\(COALESCE\(source_updated_at, registered_at\)\) DESC, id\)/);
  assert.match(row.sql, /WHERE country_code IS NOT NULL$/, '国が無い行は載せない部分索引');
  const cols = db.prepare('PRAGMA index_info(idx_sites_country_sort)').all();
  assert.equal(cols.length, 4);
  assert.equal(cols[0].name, 'country_code', '先頭は country_code');
  assert.equal(cols.at(-1).name, 'id', '末尾は id（SORT_KEYS の最後尾）');
  db.close();
});

test('0043: countrySortIndexSql() の出力が最新の migration の CREATE INDEX と一致する', () => {
  const idx = countrySortIndexSql();
  const withIdx = files.filter(f => readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8').includes('idx_sites_country_sort'));
  assert.deepEqual(withIdx, ['0043_country_sort_index.sql'], '国の索引を作る migration は 0043 だけ');
  assert.ok(readFileSync(new URL(`../migrations/${withIdx.at(-1)}`, import.meta.url), 'utf8').includes(idx), idx);
});

test('0043: 国で絞った一覧クエリは EXPLAIN で idx_sites_country_sort を使う', () => {
  const db = migrated();
  db.exec('DELETE FROM site_categories; DELETE FROM site_tags; DELETE FROM sites;');
  const ins = db.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at,country_code,bulk_import) VALUES (?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  for (let i = 0; i < 300; i++) ins.run('x' + i, `https://x${i}.example/`, 'x' + i, '説明', '2026-01-01T00:00:00Z', i % 10 === 0 ? 'US' : 'JP', 0);
  db.exec('COMMIT');
  // querySites が出す形（範囲の絞り込み + SORT_KEYS の並び）で計画を見る
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT s.id FROM sites s WHERE s.country_code = ? ${siteOrder()}`).all('US').map(r => r.detail).join('\n');
  assert.match(plan, /USING (COVERING )?INDEX idx_sites_country_sort/, plan);
  assert.doesNotMatch(plan, /SCAN s$/, 'sites の全件走査になっていない');
  db.close();
});
