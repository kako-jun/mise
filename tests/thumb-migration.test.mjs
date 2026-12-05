import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { querySites } from '../src/sites.js';

// migration 0028（#130）: sites にサムネイルの列を足す。FTS5 の外部コンテンツ表・集計トリガ・並びの索引に影響しないこと。
const MIG = new URL('../migrations/', import.meta.url);
import { createHash } from 'node:crypto';
const H = createHash('sha256').update('a').digest('hex').slice(0, 32);   // サイト a のキー（sha256(site_id) の先頭 32 桁）
const LQIP = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4IA4AAAAwAQCdASoQAAoAAUAmJZQAA3AA/v3AgAA=';
const mkDb = () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)');
  for (const f of readdirSync(MIG).filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(f, MIG), 'utf8'));
  db.exec('DELETE FROM site_categories; DELETE FROM site_tags; DELETE FROM sites;');   // migration の初期データを消す
  return db;
};
const wrap = db => ({ prepare: sql => { const mk = args => ({ bind: (...a) => mk(a), all: async () => ({ results: db.prepare(sql).all(...args) }), first: async () => db.prepare(sql).get(...args) }); return mk([]); } });
const cat = db => db.prepare('SELECT id FROM categories LIMIT 1').get().id;

test('0028: 列が増え、既存行は NULL のまま', () => {
  const db = mkDb();
  const cols = db.prepare("SELECT name, type FROM pragma_table_info('sites')").all();
  for (const c of ['thumb_path', 'thumb_lqip', 'thumb_captured_at']) assert.deepEqual(cols.find(x => x.name === c)?.type, 'TEXT', c);
  db.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at,country_code) VALUES (?,?,?,?,?,?)').run('a', 'https://a.example', 'a', 'd', '2026-01-01T00:00:00Z', 'JP');
  assert.deepEqual({ ...db.prepare('SELECT thumb_path, thumb_lqip, thumb_captured_at FROM sites').get() }, { thumb_path: null, thumb_lqip: null, thumb_captured_at: null });
});

test('0028: sites のトリガは media ジョブ同期を除きどれも thumb 列の更新で発火しない（UPDATE OF で列を限っている）', () => {
  const db = mkDb();
  const exempt = [];
  for (const t of db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='sites'").all()) {
    if (!/AFTER UPDATE|BEFORE UPDATE/i.test(t.sql)) continue;
    // 例外は 0033/0035 の sites_media_jobs_media_au だけ: site_media_jobs の state / asset_key を
    // 公開ポインタ（favicon_path / thumb_path）に同期するのが仕事なので、thumb 列の更新で発火するのが設計どおり。
    // search_text / FTS / 集計（0026）系が thumb 列で発火しないこと、という本来の保護意図は他の全トリガで維持する。
    if (t.name === 'sites_media_jobs_media_au') {
      exempt.push(t.name);
      // 例外の範囲自体も固定する: UPDATE OF は 0035 の定義どおり favicon_path, thumb_path の2列だけ
      // （列無指定や他列の追加で例外が広がったら、読み飛ばさずここで気付く）。
      assert.match(t.sql.split(/ ON sites/i)[0], /UPDATE OF favicon_path,thumb_path$/i, `${t.name} の UPDATE OF は favicon_path, thumb_path の2列だけ`);
      continue;
    }
    assert.match(t.sql, /UPDATE OF/i, `${t.name} は UPDATE OF で列を限る`);
    assert.doesNotMatch(t.sql.split(/ ON sites/i)[0], /thumb_/i, t.name);
  }
  assert.deepEqual(exempt, ['sites_media_jobs_media_au']);   // 例外はこの 1 本だけ（新しい media 系トリガが紛れたら気付けるように）
});

test('0028: thumb 列の UPDATE が書くのは sites 本体と media ジョブ同期分だけ（集計・search_text は不変）', () => {
  const db = mkDb();
  db.exec("INSERT INTO sites (id,url,name,description_ja,registered_at,country_code,region_code) VALUES ('a','https://a.example','a','d','2026-01-01T00:00:00Z','JP','JP-13')");
  db.exec(`INSERT INTO site_categories (site_id, category_id) VALUES ('a', '${cat(db)}')`);
  db.exec("UPDATE fts_state SET ready = 1 WHERE name = 'sites_fts'");   // 索引が使われる状態（sites_fts_au が有効なとき）でも触らない
  const snap = () => JSON.stringify([db.prepare('SELECT * FROM scope_counts ORDER BY scope').all(), db.prepare('SELECT * FROM category_counts ORDER BY category_id, scope').all(), db.prepare('SELECT search_text FROM sites').all()]);
  const before = snap(), n0 = db.prepare('SELECT total_changes() AS n').get().n;
  db.prepare('UPDATE sites SET thumb_path=?, thumb_lqip=?, thumb_captured_at=? WHERE id=?').run(`${H}.webp`, LQIP, '2026-11-20T00:00:00Z', 'a');
  // 3 = sites 本体 1 + media ジョブ同期（0033/0035）2: thumbnail ジョブが pending→ok になり、
  // favicon ジョブも state='pending' の間は同期トリガの WHERE に一致して updated_at が書かれる。
  // それ以外の表・索引（集計・FTS）は書かれない。
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n - n0, 3);
  assert.equal(snap(), before);
  assert.equal(db.prepare('SELECT thumb_path FROM sites').get().thumb_path, `${H}.webp`);
  const jobs = Object.fromEntries(db.prepare("SELECT kind, state, asset_key FROM site_media_jobs WHERE site_id='a'").all().map(j => [j.kind, j]));
  assert.deepEqual({ ...jobs.thumbnail }, { kind: 'thumbnail', state: 'ok', asset_key: `${H}.webp` });   // ジョブ側にも新しいポインタが同期される
  assert.deepEqual({ ...jobs.favicon }, { kind: 'favicon', state: 'pending', asset_key: null });   // favicon ジョブの中身は変わらない（書かれるのは updated_at だけ）
});

test('API: thumb_url / thumb_lqip を返す。列が NULL・形が違う値・画像なしのプレースホルダは null', async () => {
  const db = mkDb(), d = wrap(db);
  const ins = db.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at,country_code,thumb_path,thumb_lqip,thumb_captured_at) VALUES (?,?,?,?,?,?,?,?,?)');
  const T = '2026-11-20T03:00:00Z';
  ins.run('a', 'https://a.example', 'a', 'd', '2026-01-01T00:00:00Z', 'JP', `${H}.webp`, LQIP, T);
  ins.run('b', 'https://b.example', 'b', 'd', '2026-01-02T00:00:00Z', 'JP', null, null, null);
  ins.run('c', 'https://c.example', 'c', 'd', '2026-01-03T00:00:00Z', 'JP', 'legacy.png', LQIP, T);
  ins.run('d', 'https://d.example', 'd', 'd', '2026-01-04T00:00:00Z', 'JP', `${H}.webp`, 'javascript:alert(1)', null);
  const by = Object.fromEntries((await querySites(d, { cc: null, region: null, category: null, q: '', tags: [], limit: 10, cursor: null, offset: 0 })).items.map(i => [i.id, i]));
  assert.equal(by.a.thumb_url, `/thumb/${H}.webp?v=${Math.floor(Date.parse(T) / 1000).toString(36)}`); assert.equal(by.a.thumb_lqip, LQIP);
  assert.equal(by.b.thumb_url, null); assert.equal(by.b.thumb_lqip, null);
  assert.equal(by.c.thumb_url, null); assert.equal(by.c.thumb_lqip, null);
  assert.equal(by.d.thumb_url, `/thumb/${H}.webp`); assert.equal(by.d.thumb_lqip, null);   // 撮影時刻が無ければ v なし
  assert.ok(!('thumb_path' in by.a)); assert.ok(!('thumb_captured_at' in by.a));
  assert.ok('favicon_url' in by.a);
});

// migration 0029（#163）: sites.favicon_v を足す。0028 と同様、トリガ・FTS・集計・search_text に影響しないこと。
test('0029: favicon_v 列が増え、既存行は NULL のまま', () => {
  const db = mkDb();
  assert.equal(db.prepare("SELECT type FROM pragma_table_info('sites') WHERE name='favicon_v'").get()?.type, 'TEXT');
  db.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at,country_code) VALUES (?,?,?,?,?,?)').run('a', 'https://a.example', 'a', 'd', '2026-01-01T00:00:00Z', 'JP');
  assert.equal(db.prepare('SELECT favicon_v FROM sites').get().favicon_v, null);
});

test('0029: sites のトリガは media ジョブ同期を除きどれも favicon_v / favicon_path の更新で発火しない', () => {
  const db = mkDb();
  const exempt = [];
  for (const t of db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='sites'").all()) {
    if (!/AFTER UPDATE|BEFORE UPDATE/i.test(t.sql)) continue;
    // 例外は 0028 テストと同じ sites_media_jobs_media_au（0033/0035）だけ: favicon_path の更新で
    // favicon ジョブを同期するのが設計どおり。favicon_v はどのトリガの UPDATE OF にも含まれない。
    if (t.name === 'sites_media_jobs_media_au') {
      exempt.push(t.name);
      // 例外の範囲自体も固定する: UPDATE OF は 0035 の定義どおり favicon_path, thumb_path の2列だけ
      // （列無指定や他列の追加で例外が広がったら、読み飛ばさずここで気付く）。
      assert.match(t.sql.split(/ ON sites/i)[0], /UPDATE OF favicon_path,thumb_path$/i, `${t.name} の UPDATE OF は favicon_path, thumb_path の2列だけ`);
      continue;
    }
    assert.match(t.sql, /UPDATE OF/i, `${t.name} は UPDATE OF で列を限る`);
    assert.doesNotMatch(t.sql.split(/ ON sites/i)[0], /favicon_/i, t.name);
  }
  assert.deepEqual(exempt, ['sites_media_jobs_media_au']);   // 例外はこの 1 本だけ
});

test('0029: favicon_path / favicon_v の UPDATE が書くのは sites 本体と media ジョブ同期分だけ（集計・search_text は不変）', () => {
  const db = mkDb();
  db.exec("INSERT INTO sites (id,url,name,description_ja,registered_at,country_code,region_code) VALUES ('a','https://a.example','a','d','2026-01-01T00:00:00Z','JP','JP-13')");
  db.exec(`INSERT INTO site_categories (site_id, category_id) VALUES ('a', '${cat(db)}')`);
  db.exec("UPDATE fts_state SET ready = 1 WHERE name = 'sites_fts'");
  const snap = () => JSON.stringify([db.prepare('SELECT * FROM scope_counts ORDER BY scope').all(), db.prepare('SELECT * FROM category_counts ORDER BY category_id, scope').all(), db.prepare('SELECT search_text FROM sites').all()]);
  const before = snap(), n0 = db.prepare('SELECT total_changes() AS n').get().n;
  db.prepare('UPDATE sites SET favicon_path=?, favicon_v=? WHERE id=?').run(`${H}.webp`, 'a1b2c3d4', 'a');
  // 3 = sites 本体 1 + media ジョブ同期（0033/0035）2: favicon ジョブが pending→ok になり、
  // thumbnail ジョブも state='pending' の間は同期トリガの WHERE に一致して updated_at が書かれる。
  // favicon_v 自体はどのトリガも発火させない。それ以外の表・索引（集計・FTS）は書かれない。
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n - n0, 3);
  assert.equal(snap(), before);
  assert.deepEqual({ ...db.prepare('SELECT favicon_path, favicon_v FROM sites').get() }, { favicon_path: `${H}.webp`, favicon_v: 'a1b2c3d4' });
  const jobs = Object.fromEntries(db.prepare("SELECT kind, state, asset_key FROM site_media_jobs WHERE site_id='a'").all().map(j => [j.kind, j]));
  assert.deepEqual({ ...jobs.favicon }, { kind: 'favicon', state: 'ok', asset_key: `${H}.webp` });   // ジョブ側にも新しいポインタが同期される
  assert.deepEqual({ ...jobs.thumbnail }, { kind: 'thumbnail', state: 'pending', asset_key: null });   // thumbnail ジョブの中身は変わらない（書かれるのは updated_at だけ）
});

test('0029: API は favicon_v が NULL の旧データでは従来の /icon/<hash>.webp、あるサイトでは ?v= 付き', async () => {
  const db = mkDb(), d = wrap(db);
  const ins = db.prepare('INSERT INTO sites (id,url,name,description_ja,registered_at,country_code,favicon_path,favicon_v) VALUES (?,?,?,?,?,?,?,?)');
  const OLD = 'f'.repeat(32);
  ins.run('old', 'https://o.example', 'o', 'd', '2026-01-01T00:00:00Z', 'JP', `${OLD}.webp`, null);
  ins.run('new', 'https://n.example', 'n', 'd', '2026-01-02T00:00:00Z', 'JP', `${H}.webp`, 'a1b2c3d4');
  ins.run('none', 'https://x.example', 'x', 'd', '2026-01-03T00:00:00Z', 'JP', null, null);
  const by = Object.fromEntries((await querySites(d, { cc: null, region: null, category: null, q: '', tags: [], limit: 10, cursor: null, offset: 0 })).items.map(i => [i.id, i]));
  assert.equal(by.old.favicon_url, `/icon/${OLD}.webp`);
  assert.equal(by.new.favicon_url, `/icon/${H}.webp?v=a1b2c3d4`);
  assert.equal(by.none.favicon_url, null);
  assert.ok(!('favicon_v' in by.new));
});
