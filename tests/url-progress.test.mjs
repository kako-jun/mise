import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync, readdirSync, mkdtempSync, rmSync, readdirSync as listDir, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import app from '../src/index.js';

const migrationFiles = readdirSync(new URL('../migrations/', import.meta.url)).filter(f => f.endsWith('.sql')).sort();
function fixture({ through = null } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)');
  for (const f of migrationFiles) {
    if (through && f > through) break;
    db.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
  }
  if (!through) db.exec('DELETE FROM requests; DELETE FROM site_tags; DELETE FROM site_categories; DELETE FROM sites; DELETE FROM url_progress;');
  return db;
}
const d1 = db => ({ prepare: sql => {
  let args = [];
  const q = { bind(...a) { args = a; return q; }, all: async () => ({ results: db.prepare(sql).all(...args) }), first: async () => db.prepare(sql).get(...args) };
  return q;
} });
const assets = { fetch: async req => new Response(readFileSync(new URL(`../public${new URL(req.url).pathname}`, import.meta.url)), { headers: { 'content-type': 'text/html' } }) };
const api = (db, path, deps = {}) => app.request(path, {}, { DB: d1(db), ASSETS: assets, ...deps });
function site(db, id, url, descJa = '説明', descEn = 'Description') {
  db.prepare('INSERT INTO sites(id,url,name,description_ja,description_en,registered_at) VALUES(?,?,?,?,?,?)')
    .run(id, url, id, descJa, descEn, '2026-11-24T00:00:00Z');
}

test('GET /api/progress merges published sites and lifecycle rows, sorted newest first', async () => {
  const db = fixture();
  site(db, 'pub', 'https://pub.example/', '日本語', 'English');
  db.prepare("INSERT INTO site_tags(site_id,label_ja) VALUES('pub','タグ')").run();
  db.prepare("INSERT INTO site_categories(site_id,category_id) VALUES('pub','arts')").run();
  db.prepare("UPDATE url_progress SET state='approved',updated_at='2026-11-24 02:00:00' WHERE identity_key='pub.example/'").run();
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state,updated_at) VALUES('new.example','https://new.example/','discovered','fetched','2026-11-24 03:00:00')").run();
  const res = await api(db, '/api/progress');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.total, 2);
  assert.equal(body.results[0].url, 'https://new.example/');
  assert.equal(body.results[0].state, 'fetched');
  const published = body.results[1];
  assert.equal(published.state, 'published');
  assert.equal(published.source, 'discovered');
  assert.equal(published.description_ja, '日本語');
  assert.equal(published.description_en, 'English');
  assert.equal(published.tags_count, 1);
  assert.equal(published.categories_count, 1);
  assert.equal(published.favicon_state, 'pending');
  assert.equal(published.thumbnail_state, 'pending');
});

test('site insert creates the canonical discovered row and marks it published in the API', async () => {
  const db = fixture(); site(db, 'pub', 'https://pub.example/');
  const body = await (await api(db, '/api/progress')).json();
  assert.equal(body.results.length, 1);
  assert.equal(body.results[0].source, 'discovered');
  assert.equal(body.results[0].state, 'published');
  assert.equal(db.prepare("SELECT identity_key FROM url_progress").get().identity_key, 'pub.example/');
});

test('progress API shows the canonical collision summary and hides preserved fallback copies', async () => {
  const db = fixture(); site(db, 'pub', 'https://pub.example/');
  db.prepare(`INSERT INTO url_progress(identity_key,url,source,state,updated_at)
    VALUES('#collision#legacy-pub','https://pub.example/','discovered','fetched','2026-11-24 01:00:00')`).run();
  const body = await (await api(db, '/api/progress')).json();
  assert.equal(body.total, 1);
  assert.equal(body.results.length, 1);
  assert.equal(body.results[0].url, 'https://pub.example/');
  assert.equal(body.results[0].state, 'published');
  assert.equal(body.results[0].favicon_state, 'pending');
  assert.equal(body.results[0].thumbnail_state, 'pending');
});

test('GET /api/progress keeps request source/status on an already published site', async () => {
  const db = fixture(); site(db, 'pub', 'https://pub.example/');
  db.prepare("UPDATE url_progress SET source='request',request_type='remove',request_status='pending' WHERE identity_key='pub.example/'").run();
  const body = await (await api(db, '/api/progress')).json();
  assert.equal(body.results.length, 1);
  assert.equal(body.results[0].state, 'published');
  assert.equal(body.results[0].source, 'request');
  assert.equal(body.results[0].request_type, 'remove');
  assert.equal(body.results[0].request_status, 'pending');
});

test('GET /api/progress pagination defaults and limit/offset boundaries', async () => {
  const db = fixture();
  for (let i = 0; i < 3; i++) db.prepare('INSERT INTO url_progress(identity_key,url,state,updated_at) VALUES(?,?,?,?)').run(`${i}.example`, `https://${i}.example/`, 'fetched', `2026-11-24 0${i}:00:00`);
  const defaults = await (await api(db, '/api/progress')).json();
  assert.equal(defaults.limit, 50); assert.equal(defaults.results.length, 3);
  assert.equal((await api(db, '/api/progress?limit=1&offset=1')).status, 200);
  assert.equal((await api(db, '/api/progress?limit=100&offset=1000000')).status, 200);
  for (const qs of ['?limit=0', '?limit=101', '?limit=x', '?offset=-1', '?offset=1000001', '?offset=', '?limit=']) {
    assert.equal((await api(db, `/api/progress${qs}`)).status, 400, qs);
  }
});

test('GET /api/progress filters the search text, source, stage, and missing media before pagination', async () => {
  const db = fixture();
  site(db, 'media-ready', 'https://ready.example/', 'Needle description');
  db.prepare("UPDATE sites SET favicon_path='ready.webp',thumb_path='ready.webp' WHERE id='media-ready'").run();
  site(db, 'missing-thumb', 'https://thumb.example/');
  db.prepare("UPDATE sites SET favicon_path='icon.webp' WHERE id='missing-thumb'").run();
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state) VALUES('new.example','https://new.example/','request','fetched')").run();

  let body = await (await api(db, '/api/progress?q=needle')).json();
  assert.equal(body.total, 1); assert.equal(body.results[0].url, 'https://ready.example/');
  body = await (await api(db, '/api/progress?source=request&state=fetched')).json();
  assert.equal(body.total, 1); assert.equal(body.results[0].url, 'https://new.example/');
  body = await (await api(db, '/api/progress?state=published&missing=thumbnail')).json();
  assert.equal(body.total, 1); assert.equal(body.results[0].url, 'https://thumb.example/');
  body = await (await api(db, '/api/progress?missing=media&limit=1&offset=1')).json();
  assert.equal(body.total, 2); assert.equal(body.results.length, 1);
});

test('GET /api/progress validates filter values and bounds search text', async () => {
  const db = fixture();
  for (const qs of ['?source=other','?state=other','?missing=other',`?q=${'x'.repeat(101)}`]) assert.equal((await api(db, `/api/progress${qs}`)).status, 400, qs.slice(0,40));
});

test('GET /api/progress accepts several comma-separated states for the visitor chips (#416)', async () => {
  const db = fixture();
  site(db, 'pub', 'https://pub.example/');
  const ins = db.prepare('INSERT INTO url_progress(identity_key,url,source,state) VALUES(?,?,?,?)');
  ins.run('rev.example', 'https://rev.example/', 'discovered', 'reviewing');
  ins.run('app.example', 'https://app.example/', 'discovered', 'approved');
  ins.run('can.example', 'https://can.example/', 'discovered', 'candidate');
  // 審査中チップ = reviewing + approved
  let body = await (await api(db, '/api/progress?state=reviewing,approved')).json();
  assert.equal(body.total, 2);
  assert.deepEqual(body.results.map(x => x.state).sort(), ['approved', 'reviewing']);
  // 重複指定は畳む。published は sites との結合で決まる側も IN で引ける
  body = await (await api(db, '/api/progress?state=reviewing,reviewing,published')).json();
  assert.equal(body.total, 2);
  assert.deepEqual(body.results.map(x => x.state).sort(), ['published', 'reviewing']);
  // 不正な混在(all との併記・未知の状態・空要素)は 400
  for (const qs of ['?state=all,reviewing', '?state=reviewing,other', '?state=reviewing,', '?state=,reviewing']) {
    assert.equal((await api(db, `/api/progress${qs}`)).status, 400, qs);
  }
});

test('GET /api/progress returns per-state counts that ignore the state filter itself (#416)', async () => {
  const db = fixture();
  site(db, 'pub', 'https://pub.example/', 'Needle description');
  const ins = db.prepare('INSERT INTO url_progress(identity_key,url,source,state) VALUES(?,?,?,?)');
  ins.run('rev.example', 'https://rev.example/', 'discovered', 'reviewing');
  ins.run('app.example', 'https://app.example/', 'request', 'approved');
  ins.run('can.example', 'https://can.example/', 'discovered', 'candidate');
  ins.run('rej.example', 'https://rej.example/', 'discovered', 'rejected');
  let body = await (await api(db, '/api/progress')).json();
  assert.deepEqual(body.counts, { discovered: 0, queued: 0, fetched: 0, candidate: 1, reviewing: 1, approved: 1, rejected: 1, failed: 0, blocked: 0, published: 1 });
  // state 絞り込みは counts に効かない(チップの件数は切替えても変わらない)
  body = await (await api(db, '/api/progress?state=reviewing,approved')).json();
  assert.equal(body.total, 2);
  assert.equal(body.counts.candidate, 1); assert.equal(body.counts.published, 1);
  // q・発見元の絞り込みは counts にも効く
  body = await (await api(db, '/api/progress?q=needle')).json();
  assert.equal(body.counts.published, 1); assert.equal(body.counts.reviewing, 0);
  body = await (await api(db, '/api/progress?source=request')).json();
  assert.equal(body.counts.approved, 1); assert.equal(body.counts.reviewing, 0);
});

test('GET /api/progress total is the sum of counts for every state selection (#431)', async () => {
  const db = fixture();
  site(db, 'pub', 'https://pub.example/');
  const ins = db.prepare('INSERT INTO url_progress(identity_key,url,source,state) VALUES(?,?,?,?)');
  ins.run('rev.example', 'https://rev.example/', 'discovered', 'reviewing');
  ins.run('app.example', 'https://app.example/', 'request', 'approved');
  ins.run('can.example', 'https://can.example/', 'discovered', 'candidate');
  ins.run('rej.example', 'https://rej.example/', 'discovered', 'rejected');
  ins.run('blk.example', 'https://blk.example/', 'discovered', 'blocked');
  // どのグループを選んでも、total は counts の該当状態の合算と一致する(重い COUNT を別に実行しない)
  for (const [qs, states] of [['', null], ['?state=published', ['published']], ['?state=reviewing,approved', ['reviewing', 'approved']], ['?state=discovered,queued,fetched,candidate', ['discovered', 'queued', 'fetched', 'candidate']], ['?state=rejected,failed,blocked', ['rejected', 'failed', 'blocked']]]) {
    const body = await (await api(db, `/api/progress${qs}`)).json();
    const sum = states ? states.reduce((n, s) => n + body.counts[s], 0) : Object.values(body.counts).reduce((n, v) => n + v, 0);
    assert.equal(body.total, sum, qs || '(all)');
    assert.equal(body.results.length, Math.min(sum, 50), qs || '(all)');
  }
});

test('GET /api/progress counts agree between the EXISTS path and the JOIN path (#431)', async () => {
  const db = fixture();
  // 同一 identity に sites が2行(正規化で一致する別URL・登録日違い)
  site(db, 'pub-a', 'https://pub.example/', '説明A');
  db.prepare('INSERT INTO sites(id,url,name,description_ja,description_en,registered_at,progress_key) VALUES(?,?,?,?,?,?,?)')
    .run('pub-b', 'https://pub.example', 'サイトB', '説明B', 'Description B', '2026-11-25T00:00:00Z', 'pub.example/');
  // state='published' だが sites が無い行(CASE は p.state 側に倒れる)
  const ins = db.prepare('INSERT INTO url_progress(identity_key,url,source,state) VALUES(?,?,?,?)');
  ins.run('ghost.example', 'https://ghost.example/', 'discovered', 'published');
  ins.run('rev.example', 'https://rev.example/', 'request', 'reviewing');
  // 除外される collision 行
  ins.run('#collision#x', 'https://x.example/', 'discovered', 'candidate');
  // 既定(検索・画像条件なし=EXISTS 形式)と、URL に必ず当たる検索語つき(結合形式)で counts と total が一致する
  const plain = await (await api(db, '/api/progress')).json();
  const joined = await (await api(db, '/api/progress?q=https://')).json();
  assert.deepEqual(joined.counts, plain.counts);
  assert.equal(joined.total, plain.total);
  assert.equal(plain.counts.published, 2); // pub(2行でも1件)+ ghost(p.state='published')
  assert.equal(plain.counts.reviewing, 1);
  assert.equal(plain.counts.candidate, 0); // collision 行は数えない
  // 発見元の絞り込みを併用しても両形式で一致する
  const plainSrc = await (await api(db, '/api/progress?source=request')).json();
  const joinedSrc = await (await api(db, '/api/progress?source=request&q=https://')).json();
  assert.deepEqual(joinedSrc.counts, plainSrc.counts);
  assert.equal(plainSrc.counts.reviewing, 1);
});

test('GET /api/progress orders by datetime even when updated_at formats are mixed (#431)', async () => {
  const db = fixture();
  const ins = db.prepare('INSERT INTO url_progress(identity_key,url,source,state,updated_at) VALUES(?,?,?,?,?)');
  // 文字列の辞書順では T 区切りが空白区切りより後ろに来てしまうが、datetime の意味では同じ日付なら時刻で決まる
  ins.run('a.example', 'https://a.example/', 'discovered', 'fetched', '2026-11-24T01:00:00.000Z');
  ins.run('b.example', 'https://b.example/', 'discovered', 'fetched', '2026-11-24 02:00:00');
  ins.run('c.example', 'https://c.example/', 'discovered', 'fetched', '2026-11-24T03:00:00.000Z');
  const body = await (await api(db, '/api/progress?state=fetched')).json();
  assert.deepEqual(body.results.map(r => r.url), ['https://c.example/', 'https://b.example/', 'https://a.example/']);
});

test('GET /api/progress counts also respect the missing-media filter (#416)', async () => {
  const db = fixture();
  site(db, 'both', 'https://both.example/');
  db.prepare("UPDATE sites SET favicon_path='f.webp',thumb_path='t.webp' WHERE id='both'").run();
  site(db, 'no-thumb', 'https://no-thumb.example/');
  db.prepare("UPDATE sites SET favicon_path='f.webp' WHERE id='no-thumb'").run();
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state) VALUES('rev.example','https://rev.example/','discovered','reviewing')").run();
  let body = await (await api(db, '/api/progress')).json();
  assert.equal(body.counts.published, 2); assert.equal(body.counts.reviewing, 1);
  body = await (await api(db, '/api/progress?missing=thumbnail')).json();
  // サムネイル未収集に当たるのは no-thumb(掲載済み)と rev(未掲載は sites が無く未収集扱い)
  assert.equal(body.total, 2);
  assert.equal(body.counts.published, 1); assert.equal(body.counts.reviewing, 1);
});

test('GET /api/progress returns an empty page after the last row', async () => {
  const db = fixture(); db.prepare("INSERT INTO url_progress(identity_key,url) VALUES('one.example','https://one.example/')").run();
  const body = await (await api(db, '/api/progress?offset=1')).json();
  assert.equal(body.total, 1); assert.deepEqual(body.results, []);
});

test('GET /api/progress never returns private request or review fields', async () => {
  const db = fixture();
  db.prepare(`INSERT INTO requests(type,status,url,host,normalized_key,reason,contact,ip_hash,net_hash,note)
    VALUES('add','pending','https://request.example/','request.example','request.example','private reason','me@example.test','ip-secret','net-secret','admin note')`).run();
  const res = await api(db, '/api/progress'); const body = await res.json();
  const serialized = JSON.stringify(body);
  for (const secret of ['private reason', 'me@example.test', 'ip-secret', 'net-secret', 'admin note']) assert.equal(serialized.includes(secret), false);
  assert.equal(body.results[0].source, 'request');
  assert.equal(body.results[0].request_status, 'pending');
});

test('request triggers preserve pending-to-approved/rejected and add/remove/correct overlay states', async () => {
  const db = fixture(); site(db, 'pub', 'https://pub.example/');
  const add = db.prepare("INSERT INTO requests(type,status,url,host,normalized_key,reason) VALUES(?,?,?,?,?,?)");
  add.run('add','pending','https://new.example/','new.example','new.example','x');
  assert.deepEqual({ ...db.prepare("SELECT source,state,request_type,request_status FROM url_progress WHERE url='https://new.example/'").get() },
    { source: 'request', state: 'discovered', request_type: 'add', request_status: 'pending' });
  db.prepare("UPDATE requests SET status='approved',decided_at='2026-11-24 04:00:00' WHERE url='https://new.example/'").run();
  const approved = db.prepare("SELECT state,request_status FROM url_progress WHERE identity_key='new.example/'").get();
  assert.equal(approved.state, 'discovered'); assert.equal(approved.request_status, 'approved');
  for (const type of ['remove','correct']) {
    add.run(type,'pending','https://pub.example/','pub.example','pub.example',`private ${type}`);
    const row = db.prepare("SELECT state,request_type,request_status FROM url_progress WHERE identity_key='pub.example/'").get();
    assert.equal(row.request_type, type); assert.equal(row.request_status, 'pending');
    const view = await (await api(db, '/api/progress')).json();
    assert.equal(view.results.find(x => x.url === 'https://pub.example/').state, 'published');
  }
});

test('normalized user request merges with published http/www variant into one URL row', async () => {
  const db = fixture(); site(db, 'pub', 'https://example.com/');
  db.prepare(`INSERT INTO requests(type,status,url,host,normalized_key,reason)
    VALUES('add','pending','http://www.example.com/','www.example.com','example.com','private')`).run();
  const body = await (await api(db, '/api/progress')).json();
  assert.equal(body.total, 1);
  assert.equal(body.results.length, 1);
  assert.equal(body.results[0].url, 'https://example.com/');
  assert.equal(body.results[0].state, 'published');
  assert.equal(body.results[0].request_type, 'add');
  assert.equal(body.results[0].request_status, 'pending');
});

test('normalized path URL with an encoded space merges despite a decoded request dedup key', async () => {
  const db = fixture(); site(db, 'pub-path', 'https://example.com/a%20b/');
  db.prepare(`INSERT INTO requests(type,status,url,host,normalized_key,reason)
    VALUES('add','pending','http://www.example.com/a%20b/','www.example.com','example.com/a b','private')`).run();
  const body = await (await api(db, '/api/progress')).json();
  assert.equal(body.total, 1);
  assert.equal(body.results.length, 1);
  assert.equal(body.results[0].url, 'https://example.com/a%20b/');
  assert.equal(body.results[0].state, 'published');
  assert.equal(body.results[0].request_type, 'add');
  assert.equal(body.results[0].request_status, 'pending');
});

test('request overlay does not regress an in-progress candidate stage', () => {
  const db = fixture();
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state) VALUES('candidate.example/','https://candidate.example/','discovered','candidate')").run();
  db.prepare(`INSERT INTO requests(type,status,url,host,normalized_key,reason)
    VALUES('add','pending','http://www.candidate.example/','www.candidate.example','candidate.example','private')`).run();
  const row = db.prepare("SELECT state,request_type,request_status FROM url_progress WHERE identity_key='candidate.example/'").get();
  assert.equal(row.state, 'candidate');
  assert.equal(row.request_type, 'add');
  assert.equal(row.request_status, 'pending');
});

test('updating an older request does not replace the latest request overlay for its URL key', () => {
  const db = fixture();
  const add = db.prepare(`INSERT INTO requests(type,status,url,host,normalized_key,reason,created_at)
    VALUES(?,?,?,?,?,?,?)`);
  add.run('add','pending','https://example.com/','example.com','example.com','old add','2026-11-23 10:00:00');
  add.run('remove','pending','https://www.example.com/','www.example.com','example.com','new remove','2026-11-24 10:00:00');
  db.prepare("UPDATE requests SET status='approved',decided_at='2026-11-25 10:00:00' WHERE type='add' AND normalized_key='example.com'").run();
  const row = db.prepare("SELECT request_type,request_status FROM url_progress WHERE identity_key='example.com/'").get();
  assert.equal(row.request_type, 'remove');
  assert.equal(row.request_status, 'pending');
});

test('mixed ISO-T and SQLite-space timestamps sort by actual time', async () => {
  const db = fixture();
  db.prepare("INSERT INTO url_progress(identity_key,url,state,updated_at) VALUES('older.example','https://older.example/','fetched','2026-11-24 02:30:00'),('newer.example','https://newer.example/','fetched','2026-11-24T03:00:00Z')").run();
  const body = await (await api(db, '/api/progress')).json();
  assert.equal(body.results[0].url, 'https://newer.example/');
  assert.equal(body.results[1].url, 'https://older.example/');
});

test('migration 0032 backfills latest request per normalized URL without copying private columns', () => {
  const db = fixture({ through: '0031_recent_registration_sort.sql' });
  db.prepare(`INSERT INTO requests(type,status,url,host,normalized_key,reason,contact,ip_hash,net_hash,note,created_at)
    VALUES('add','pending','https://old.example/','old.example','old.example','secret1','mail1','ip1','net1','note1','2026-11-23'),
          ('add','rejected','https://old.example/','old.example','old.example','secret2','mail2','ip2','net2','note2','2026-11-24')`).run();
  const sql = readFileSync(new URL('../migrations/0032_url_progress.sql', import.meta.url), 'utf8');
  db.exec(sql);
  assert.deepEqual({ ...db.prepare("SELECT source,state,request_type,request_status,discovered_at FROM url_progress WHERE identity_key='old.example'").get() },
    { source: 'request', state: 'discovered', request_type: 'add', request_status: 'rejected', discovered_at: '2026-11-24' });
  const cols = db.prepare('PRAGMA table_info(url_progress)').all().map(x => x.name);
  for (const privateField of ['reason','contact','ip_hash','net_hash','note']) assert.equal(cols.includes(privateField), false);
});

test('migration 0032 backfills legacy published rows with NULL registered_at', () => {
  const db = fixture({ through: '0031_recent_registration_sort.sql' });
  // Simulate an older pre-clock row: the normal insert trigger would fill this value on current writes.
  db.exec('DROP TRIGGER sites_registration_clock');
  db.prepare("INSERT INTO sites(id,url,name,description_ja,registered_at) VALUES('legacy-null','https://legacy-null.example/','Legacy','legacy',NULL)").run();
  db.exec(readFileSync(new URL('../migrations/0032_url_progress.sql', import.meta.url), 'utf8'));
  const row = db.prepare("SELECT identity_key,state,discovered_at,updated_at FROM url_progress WHERE identity_key='legacy-null.example'").get();
  assert.ok(row);
  assert.equal(row.state, 'published');
  assert.match(row.discovered_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(row.updated_at, row.discovered_at);
});

test('GET /progress redirects bare path and the screen is linked as Under review under New arrivals in both languages (#415)', async () => {
  const db = fixture();
  const redirect = await api(db, '/progress');
  assert.equal(redirect.status, 301); assert.equal(redirect.headers.get('location'), '/progress/');
  const screen = await api(db, '/progress/');
  assert.equal(screen.status, 200); assert.match(await screen.text(), /Collection and publishing progress/);
  const csp = screen.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'/); assert.match(csp, /style-src 'self'/); assert.match(csp, /connect-src 'self'/);
  assert.doesNotMatch(csp, /default-src 'none'; frame-ancestors 'none'; base-uri 'none'$/);
  const index = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  // #415: フッタ下部の仮リンクは廃止し、入口は新着フォルダの直下に「審査中 / Under review」のリンクとして出す
  assert.doesNotMatch(index, /progress-link/);
  assert.doesNotMatch(index, /href="\/progress\/"/);
  assert.match(appJs, /underReview:'審査中'/); assert.match(appJs, /underReview:'Under review'/);
  assert.match(appJs, /box\.append\(renderRecentFolder\(c\), renderProgressEntry\(\)\)/, '新着の直下に出す');
  assert.match(appJs, /link\.href='\/progress\/'; link\.textContent=t\('underReview'\)/);
  const seoJs = readFileSync(new URL('../src/seo.js', import.meta.url), 'utf8');
  assert.match(seoJs, /<a class="progress-entry" href="\/progress\/">Under review<\/a>/, 'JS 無効時も SSR で入口が出る');
  assert.ok(seoJs.indexOf('recent-feed') < seoJs.indexOf('category-progress'), 'SSR でも新着の直下');
  const styleCss = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.doesNotMatch(styleCss, /\.progress-link/);
  assert.match(styleCss, /\.footer-meta \{ display: grid; grid-template-columns: minmax\(0, 1fr\) auto minmax\(0, 1fr\)/);
  const screenHtml = readFileSync(new URL('../public/progress.html', import.meta.url), 'utf8');
  const screenJs = readFileSync(new URL('../public/progress.js', import.meta.url), 'utf8');
  assert.match(screenHtml, /id="filters"/); assert.match(screenHtml, /id="missing"/); assert.match(screenHtml, /data-page-action="last"/); assert.match(screenHtml, /class="page-size-select"/);
  assert.match(screenJs, /new URLSearchParams\(location\.search\)/); assert.match(screenJs, /data-page-action/); assert.match(screenJs, /Math\.trunc\(Number\(p\.get\('page'\)\)/);
  assert.match(readFileSync(new URL('../public/progress.css', import.meta.url), 'utf8'), /overflow:auto/);
});

test('progress screen follows the top page design and opens the council deliberation in a detail row (#53)', async () => {
  const db = fixture();
  const screenHtml = readFileSync(new URL('../public/progress.html', import.meta.url), 'utf8');
  const screenJs = readFileSync(new URL('../public/progress.js', import.meta.url), 'utf8');
  const screenCss = readFileSync(new URL('../public/progress.css', import.meta.url), 'utf8');
  // トップページと共通の style.css・テーマ/言語の初期化を引き継ぎ、地球の背景は持たない
  assert.match(screenHtml, /\/style\.css\?v=71/);
  assert.match(screenHtml, /mise:theme/);
  // ロゴはトップページの .logo そのまま(.logo-row でセンタリング、実測スクリプトも本体と同一)
  assert.match(screenHtml, /class="logo-row"><a href="\/jp\/" id="home-link" class="logo" aria-label="MISE Home"><span>M<\/span><span>I<\/span><span>S<\/span><span>E<\/span><\/a>/);
  assert.match(screenHtml, /window\.__miseLogo/);
  assert.doesNotMatch(screenHtml, /progress-logo/);
  // 一番下は作者リンク列だけ。説明文(.note・フッタの一文)と「MISE に戻る」は置かない
  assert.match(screenHtml, /class="author-links"/);
  assert.doesNotMatch(screenHtml, /class="footer-meta"/);
  assert.doesNotMatch(screenHtml, /class="note"/);
  assert.doesNotMatch(screenHtml, /<footer>/);
  assert.doesNotMatch(screenHtml, /MISE に戻る|Back to MISE/);
  assert.match(screenHtml, /progress\.css\?v=14/);
  assert.match(screenHtml, /progress\.js\?v=17/);
  // 段階の説明は表示位置に依存しない言い方にする(「右端の公開」のような言い方は置かない)
  assert.doesNotMatch(screenHtml, /右端の公開/);
  assert.doesNotMatch(readFileSync(new URL('../docs/design/data-model.md', import.meta.url), 'utf8'), /右端を完了/);
  assert.doesNotMatch(screenHtml, /globe-background/);
  assert.doesNotMatch(screenCss, /#101619/);
  assert.match(screenCss, /html\[data-theme="dark"\]/);
  // テーマ・言語の切替は本体と保存キーが共通
  assert.match(screenJs, /localStorage\.setItem\('mise:theme'/);
  assert.match(screenJs, /localStorage\.setItem\('mise:language'/);
  // インラインスクリプトは CSP のハッシュでだけ許可される
  const screen = await api(db, '/progress/');
  assert.match(screen.headers.get('content-security-policy'), /script-src 'self' 'sha256-/);
  // 審議は公開 API(GET /api/council)だけから読み、ホストで引いて URL の完全一致で選ぶ。
  // 同じホストの審議が100件を超えても取りこぼさないよう、見つかるか全件を引き終えるまで
  // offset でページングし、上限(COUNCIL_MAX_PAGES)に達したら諦める
  assert.match(screenJs, /fetch\(`\/api\/council\?q=\$\{encodeURIComponent\(host\)\}&limit=\$\{COUNCIL_PAGE_SIZE\}&offset=\$\{offset\}`\)/);
  assert.match(screenJs, /data\.results\.find\(p => p\.url === url\)/);
  assert.match(screenJs, /offset \+ data\.results\.length >= data\.total/);
  assert.match(screenJs, /COUNCIL_MAX_PAGES/);
  assert.match(screenJs, /aria-expanded/);
  // 開閉の操作子は行自身(行頭の再生マーク様ボタンは置かない)。行がフォーカス可能でキー操作でき、
  // 行ごとにサイトを識別できるラベルと aria-controls を持ち、詳細行と結ばれる
  assert.doesNotMatch(screenJs, /detail-toggle/);
  assert.doesNotMatch(screenJs, /▸/);
  assert.match(screenJs, /tabindex="0"/);
  assert.match(screenJs, /aria-controls="progress-detail-\$\{i\}"/);
  assert.match(screenJs, /esc\(x\.url\)\} の審議の詳細/);
  assert.match(screenJs, /Deliberation details for \$\{esc\(x\.url\)\}/);
  assert.match(screenJs, /row\.getAttribute\('aria-controls'\)/);
  assert.match(screenJs, /detail\.id = controls/);
  assert.match(screenJs, /addEventListener\('keydown'/);
  assert.match(screenJs, /shiro/); assert.match(screenJs, /kuro/); assert.match(screenJs, /yomogi/);
  assert.match(screenCss, /\.council-cats/);
  // 審議の3匹には、縦フィードの吹き出し(#307)と共通の画像生成アイコン(public/cat-icon-*.png)が付く
  assert.match(screenJs, /catIconImg/);
  assert.match(screenJs, /cat-icon-shiro\.png/);
  assert.match(screenJs, /cat-icon-kuro\.png/);
  assert.match(screenJs, /cat-icon-yomogi\.png/);
  assert.doesNotMatch(screenJs, /CAT_FACE|catFaceSvg/);
  assert.match(screenJs, /council-icon/);
  assert.match(screenCss, /\.council-icon\{/);
  assert.match(screenCss, /\.council-icon img\{/);
  // 詳細の中身は表の幅でなく見えている幅に収める: デスクトップでは表が横スクロールする
  // 幅になるため、詳細セルも表の幅まで広がると3匹のカードが画面の右外に出て見切れる。
  // ラッパ(.council-box)を .table-wrap の実幅(cqw)基準に制限し、sticky で左端に留める
  assert.match(screenJs, /council-box/);
  assert.match(screenCss, /\.table-wrap\{[^}]*container-type:inline-size/);
  assert.match(screenCss, /\.council-box\{position:sticky;left:12px;width:min\(100%,calc\(100cqw - 24px\)\)\}/);
  // クリアボタンは右寄せ(絞り込むボタンは廃止し即時反映)
  assert.match(screenCss, /\.filter-row \.quiet\{margin-left:auto\}/);
  // スマホ幅では横スクロール前提にしない: 表は1行=1カードに積み上げ、列見出しはセルの data-label で出す
  assert.match(screenJs, /colLabels/);
  assert.match(screenJs, /data-label="\$\{esc\(L\(0\)\)\}"/);
  assert.match(screenCss, /@media\(max-width:700px\)\{[\s\S]*?\.table-wrap\{overflow:visible/);
  assert.match(screenCss, /thead\{display:none\}/);
  assert.match(screenCss, /content:attr\(data-label\)/);
  // 背景は地球でなく、同じ色合いの地に猫のシルエット3匹(上・左下・右下)を固定する。
  // 猫は図形描画でなく、画像生成で作って透過シルエットに整えた素材を使い、半透明で両テーマに馴染ませる
  assert.match(screenHtml, /class="progress-bg"/);
  assert.match(screenHtml, /class="bg-cat bg-cat-top"/);
  assert.match(screenHtml, /class="bg-cat bg-cat-bl"/);
  assert.match(screenHtml, /class="bg-cat bg-cat-br"/);
  assert.match(screenHtml, /src="\/progress-bg-shiro\.png"/);
  assert.match(screenHtml, /src="\/progress-bg-kuro\.png"/);
  assert.match(screenHtml, /src="\/progress-bg-yomogi\.png"/);
  assert.doesNotMatch(screenHtml, /bgcat-/);
  assert.match(screenCss, /\.progress-bg\{position:fixed/);
  assert.match(screenCss, /\.bg-cat-top\{[^}]*rotate\(180deg\)/);
  assert.doesNotMatch(screenCss, /\.paint-|\.cat-stripes/);
  assert.match(screenCss, /\.bg-cat-bl\{[^}]*opacity:\.1/);
  // ダークでは黒猫を明るく持ち上げ、三角形の構図が両テーマで読めるようにする
  assert.match(screenCss, /html\[data-theme="dark"\] \.bg-cat-bl\{opacity:\.4;filter:blur\(3px\) brightness\(2\.1\)\}/);
  // 上の白猫は真上から見た頭部のみの素材で、表示幅は他の2匹とそろえ(460px)、
  // 純白でない色味の素材をライトでも輪郭が読める濃さで置く
  assert.match(screenCss, /\.bg-cat-top\{[^}]*width:min\(460px/);
  assert.match(screenCss, /\.bg-cat-top\{[^}]*opacity:\.44/);
  // 3匹とも一段薄くし、輪郭には弱いぼかしを掛ける。下の2匹は首が見えない程度まで沈める
  assert.match(screenCss, /\.progress-bg \.bg-cat\{[^}]*filter:blur\(3px\)/);
  assert.match(screenCss, /\.bg-cat-bl\{[^}]*bottom:-300px/);
  assert.match(screenCss, /\.bg-cat-br\{[^}]*bottom:-210px/);
  // 縦長(ポートレート)ではビューポートの比率に応じて猫を小さくし、3匹が重ならないようにする
  assert.match(screenCss, /@media \(max-aspect-ratio:1\/1\)\{\s*\.bg-cat-top\{width:50vw/);
  assert.match(screenCss, /@media \(max-aspect-ratio:1\/1\)\{[\s\S]*?\.bg-cat-bl\{width:46vw/);
  assert.match(screenCss, /@media \(max-aspect-ratio:1\/1\)\{[\s\S]*?\.bg-cat-br\{width:46vw/);
  // 表と上下のページャーの距離は詰めて上下でそろえる(表は上に余白を持たず、ページャーの padding でそろう)
  assert.match(screenCss, /\.table-wrap\{overflow:auto;margin-top:0/);
});

test('progress screen uses visitor chips, badges and a 6-column table (#416)', async () => {
  const screenHtml = readFileSync(new URL('../public/progress.html', import.meta.url), 'utf8');
  const screenJs = readFileSync(new URL('../public/progress.js', import.meta.url), 'utf8');
  const screenCss = readFileSync(new URL('../public/progress.css', import.meta.url), 'utf8');
  // 段階の10択セレクトと「絞り込む」ボタンは廃止し、常時表示は状態チップ5つだけ、検索・発見元・画像・クリアは折りたたみ
  assert.doesNotMatch(screenHtml, /id="state"/);
  assert.doesNotMatch(screenHtml, /type="submit"/);
  assert.doesNotMatch(screenJs, /stateSelect/);
  for (const g of ['all', 'prep', 'review', 'live', 'skip']) assert.match(screenHtml, new RegExp(`data-group="${g}"`));
  assert.match(screenHtml, /class="stage-chips"/);
  assert.match(screenHtml, /<details class="advanced">/);
  assert.match(screenHtml, /id="missing"/);
  // キーワード検索以下は全部「くわしい絞り込み」に畳む(#432): 検索も発見元も画像もクリアも details の中だけにあり、外には無い
  const advancedBlock = screenHtml.slice(screenHtml.indexOf('<details class="advanced">'), screenHtml.indexOf('</details>'));
  assert.match(advancedBlock, /id="query"/);
  assert.match(advancedBlock, /id="source"/);
  assert.match(advancedBlock, /id="missing"/);
  assert.match(advancedBlock, /id="clear-filters"/);
  assert.doesNotMatch(screenHtml.slice(0, screenHtml.indexOf('<details class="advanced">')), /id="source"/);
  assert.doesNotMatch(screenHtml.slice(0, screenHtml.indexOf('<details class="advanced">')), /id="query"/);
  assert.doesNotMatch(screenHtml.slice(0, screenHtml.indexOf('<details class="advanced">')), /id="clear-filters"/);
  // 各 ID は文書全体でちょうど1回だけ(details の後ろに重複を置いても検出できるように)
  for (const id of ['query', 'source', 'missing', 'clear-filters']) assert.equal(screenHtml.split(`id="${id}"`).length - 1, 1, `id="${id}" は1回だけ`);
  // 折りたたみ内の絞り込みが効いた状態で開いたら、最初だけ自動で開く(キーワード検索も含む)
  assert.match(screenJs, /filters\.q !== ''/);
  assert.match(screenJs, /filters\.source !== 'all'/);
  assert.match(screenJs, /filters\.missing !== 'all'/);
  // スマホ幅ではページャーを改行させず1行に収める(#432)
  assert.match(screenCss, /\.pager\{flex-wrap:nowrap/);
  // チップの文言(日英): All / Preparing / In review / Published / Passed over
  for (const en of ['All', 'Preparing', 'In review', 'Published', 'Passed over']) assert.match(screenHtml, new RegExp(`data-en="${en}"`));
  for (const ja of ['すべて', '準備中', '審査中', '掲載済み', '見送り']) assert.match(screenHtml, new RegExp(`data-ja="${ja}"`));
  // 表は6列(状態/URL/日本語の説明/英語の説明/タグ・カテゴリ/画像)。取得・審査・公開の3列は持たない
  assert.match(screenHtml, /colspan="6"/);
  assert.doesNotMatch(screenHtml, /data-ja="取得"|data-ja="審査"|data-ja="公開"/);
  assert.match(screenHtml, /data-ja="タグ・カテゴリ"/);
  // 内部状態→チップの対応表と、行バッジの写像(approved は審査中グループ+掲載待ちバッジ)
  assert.match(screenJs, /prep:\['discovered','queued','fetched','candidate'\]/);
  assert.match(screenJs, /review:\['reviewing','approved'\]/);
  assert.match(screenJs, /live:\['published'\]/);
  assert.match(screenJs, /skip:\['rejected','failed','blocked'\]/);
  assert.match(screenJs, /groupOfState/);
  assert.match(screenJs, /'掲載待ち' : 'Publishing soon'/);
  assert.match(screenJs, /'見送り' : 'Passed over'/);
  assert.match(screenJs, /badgeOf/);
  // 初期表示は審査中。URL は group で持ち、従来の ?state= は写像して読む
  assert.match(screenJs, /group:'review'/);
  assert.match(screenJs, /p\.get\('group'\)/);
  assert.match(screenJs, /p\.get\('state'\)/);
  assert.match(screenJs, /groups\[filters\.group\]\.join\(','\)/);
  // 絞り込みは即時反映(入力の debounce・セレクトとチップの change/click)
  assert.match(screenJs, /queryInput\.addEventListener\('input'/);
  assert.match(screenJs, /sourceSelect\.addEventListener\('change'/);
  assert.match(screenJs, /missingSelect\.addEventListener\('change'/);
  assert.match(screenJs, /ch\.addEventListener\('click'/);
  // 件数表示は選択中の状態名込み。チップ件数は API の counts を合算する
  assert.match(screenJs, /件のうち .*件を表示/);
  assert.match(screenJs, /renderCounts\(data\.counts\)/);
  // 説明は通常色で2行省略、未記入は「これから書きます」、タグ未設定は「これから付けます」
  assert.match(screenJs, /class="clamp"/);
  assert.match(screenJs, /これから書きます/);
  assert.match(screenJs, /これから付けます/);
  assert.match(screenCss, /\.clamp\{[^}]*-webkit-line-clamp:2/);
  assert.match(screenCss, /table\{[^}]*table-layout:fixed/);
  assert.doesNotMatch(screenCss, /min-width:1050px/);
  // バッジの色クラスとダーク派生
  for (const b of ['b-review', 'b-soon', 'b-live', 'b-skip', 'b-prep']) assert.match(screenCss, new RegExp(`\\.${b}\\{`));
  assert.match(screenCss, /html\[data-theme="dark"\] \.b-review\{/);
  assert.match(screenCss, /html\[data-theme="dark"\] \.stage-chips \.chip\.is-on\{/);
  // 説明の全文は詳細行で読める(一覧の2行省略で読み捨てにしない)
  assert.match(screenJs, /rowsByUrl/);
  assert.match(screenJs, /desc-full/);
  assert.match(screenCss, /\.desc-full\{/);
  // クリアは全解除(チップも「すべて」)。初期表示の審査中とは別
  assert.match(screenJs, /group:'all',missing:'all'/);
});

test('progress chip mapping, URL resolution, badges and count summary run as pure functions (#416)', () => {
  const js = readFileSync(new URL('../public/progress.js', import.meta.url), 'utf8');
  const i0 = js.indexOf('// progress-groups:begin'), i1 = js.indexOf('// progress-groups:end');
  assert.ok(i0 >= 0 && i1 > i0, 'マーカーが無い');
  const ctx = { window: {} }; ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(js.slice(i0, i1), ctx);
  const P = ctx.__miseProgress;
  assert.ok(P);
  const plain = v => JSON.parse(JSON.stringify(v));
  // 内部状態→チップの対応表
  for (const s of ['discovered', 'queued', 'fetched', 'candidate']) assert.equal(P.groupOfState(s), 'prep', s);
  for (const s of ['reviewing', 'approved']) assert.equal(P.groupOfState(s), 'review', s);
  assert.equal(P.groupOfState('published'), 'live');
  for (const s of ['rejected', 'failed', 'blocked']) assert.equal(P.groupOfState(s), 'skip', s);
  assert.equal(P.groupOfState('unknown'), 'all');
  // URL 解決: group 優先、従来 ?state= の写像、無指定・不正は初期表示の審査中
  assert.equal(P.resolveGroup('live', 'reviewing'), 'live');
  assert.equal(P.resolveGroup(null, 'approved'), 'review');
  assert.equal(P.resolveGroup(null, 'all'), 'all');
  assert.equal(P.resolveGroup(null, 'candidate'), 'prep');
  assert.equal(P.resolveGroup(null, 'published'), 'live');
  assert.equal(P.resolveGroup(null, null), 'review');
  assert.equal(P.resolveGroup('bogus', 'bogus'), 'review');
  assert.equal(P.resolveGroup(null, 'bogus'), 'review');
  // 行バッジ(日英)
  assert.deepEqual(plain(P.badgeOf('approved', 'ja')), ['soon', '掲載待ち']);
  assert.deepEqual(plain(P.badgeOf('approved', 'en')), ['soon', 'Publishing soon']);
  assert.deepEqual(plain(P.badgeOf('reviewing', 'en')), ['review', 'In review']);
  assert.deepEqual(plain(P.badgeOf('published', 'ja')), ['live', '掲載済み']);
  assert.deepEqual(plain(P.badgeOf('failed', 'en')), ['skip', 'Passed over']);
  assert.deepEqual(plain(P.badgeOf('queued', 'ja')), ['prep', '準備中']);
  // 状態別件数のグループ合算(all は4グループの合計。未知キーは数えない)
  assert.deepEqual(plain(P.summarizeCounts({ discovered: 1, queued: 2, fetched: 3, candidate: 4, reviewing: 5, approved: 6, published: 7, rejected: 8, failed: 9, blocked: 10 })),
    { all: 55, prep: 10, review: 11, live: 7, skip: 27 });
  assert.deepEqual(plain(P.summarizeCounts({ reviewing: 3 })), { all: 3, prep: 0, review: 3, live: 0, skip: 0 });
  assert.deepEqual(plain(P.summarizeCounts({ reviewing: 3, bogus: 99 })), { all: 3, prep: 0, review: 3, live: 0, skip: 0 });
  // 詳細行の説明全文: ラベル対応・空の除外・エスケープまで
  const labels = ['日本語の説明', '英語の説明'];
  assert.equal(P.descFullHtml({ description_ja: '本文', description_en: 'Body' }, labels),
    '<div class="desc-full"><p class="desc-line"><span class="desc-label">日本語の説明</span>本文</p><p class="desc-line"><span class="desc-label">英語の説明</span>Body</p></div>');
  assert.equal(P.descFullHtml({ description_ja: '本文', description_en: null }, labels),
    '<div class="desc-full"><p class="desc-line"><span class="desc-label">日本語の説明</span>本文</p></div>');
  assert.equal(P.descFullHtml({ description_ja: '', description_en: '' }, labels), '');
  assert.equal(P.descFullHtml(null, labels), '');
  assert.equal(P.descFullHtml({ description_ja: '<b>&"x"', description_en: null }, labels),
    '<div class="desc-full"><p class="desc-line"><span class="desc-label">日本語の説明</span>&lt;b&gt;&amp;&quot;x&quot;</p></div>');
});

test('GET /api/progress sets the browser API cache policy and database failures are not cached', async () => {
  const db = fixture();
  const ok = await api(db, '/api/progress');
  assert.equal(ok.headers.get('cache-control'), 'public, max-age=30');
  const broken = await app.request('/api/progress', {}, { DB: { prepare: () => { throw new Error('db down'); } }, ASSETS: assets });
  assert.equal(broken.status, 500); assert.equal(broken.headers.get('cache-control'), 'no-store');
});

test('nightly exporter escapes URLs and emits only changed lifecycle fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mise-progress-'));
  try {
    const dbPath = join(dir, 'frontier.sqlite'), sqlPath = join(dir, 'out.sql'), db = new DatabaseSync(dbPath);
    db.exec(readFileSync(new URL('../scripts/pipeline/schema.sql', import.meta.url), 'utf8'));
    db.exec("INSERT INTO frontier(key,host,url,source,discovered_at,state) VALUES('a','a.example','https://a.example/it''s','commoncrawl-webgraph','2026-11-24T00:00:00Z','candidate')");
    db.exec("INSERT INTO llm_judgement(key,input_hash,origin,model,judged_at,imported_at,spam_verdict,spam_kind,spam_reason,categories,tags,adult,site_kind,site_kind_reason,site_scope,confidence,description_ja,description_en,review_state) VALUES('a','h','judge','m','now','now','pass','none','','[]','[]','unknown','unknown','','standalone','high','説明','Description','approved')");
    db.close();
    const run = spawnSync('uv', ['run', 'python3', new URL('../scripts/progress/export_sql.py', import.meta.url).pathname, '--db', dbPath, '--out', sqlPath], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const sql = readFileSync(sqlPath, 'utf8');
    assert.match(sql, /it''s/); assert.match(sql, /'approved'/); assert.match(sql, /WHERE \(url_progress.state!='published'/);
    assert.match(sql, /identity_key/);
    const d = fixture(); d.prepare("INSERT INTO url_progress(identity_key,url,state) VALUES(?,?,?)").run("a.example/it's", "https://a.example/it's", 'fetched'); d.exec(sql);
    assert.equal(d.prepare("SELECT state FROM url_progress WHERE identity_key=?").get("a.example/it's").state, 'approved');
    d.prepare("UPDATE url_progress SET state='published' WHERE identity_key=?").run("a.example/it's"); d.exec(sql);
    assert.equal(d.prepare("SELECT state FROM url_progress WHERE identity_key=?").get("a.example/it's").state, 'published');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('nightly exporter splits a large frontier into bounded files without dropping or duplicating URLs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mise-progress-scale-'));
  try {
    const dbPath = join(dir, 'frontier.sqlite'), sqlPath = join(dir, 'url-progress.sql'), db = new DatabaseSync(dbPath);
    db.exec(readFileSync(new URL('../scripts/pipeline/schema.sql', import.meta.url), 'utf8'));
    const insert = db.prepare('INSERT INTO frontier(key,host,url,source,discovered_at,state) VALUES(?,?,?,?,?,?)');
    const expected = new Set();
    const count = 25000;
    const tx = db.prepare('BEGIN');
    tx.run();
    for (let i = 0; i < count; i++) {
      const n = String(i).padStart(5, '0'), url = `https://site${n}.example/${'p'.repeat(80)}`;
      expected.add(url);
      insert.run(`site${n}.example`, `site${n}.example`, url, 'commoncrawl-webgraph', '2026-11-24T00:00:00Z', 'discovered');
    }
    db.prepare('COMMIT').run(); db.close();
    const run = spawnSync('uv', ['run', 'python3', new URL('../scripts/progress/export_sql.py', import.meta.url).pathname, '--db', dbPath, '--out', sqlPath], { encoding: 'utf8', timeout: 60000 });
    assert.equal(run.status, 0, run.stderr || run.error?.message);
    const outputs = listDir(dir).filter(name => name.startsWith('url-progress.sql')).sort().map(name => join(dir, name));
    assert.ok(outputs.length > 1, `expected multiple outputs, got ${outputs.length}`);
    const seen = [];
    for (const output of outputs) {
      assert.ok(statSync(output).size <= 5 * 1024 * 1024, `${output} exceeds 5 MiB`);
      for (const line of readFileSync(output, 'utf8').split('\n')) {
        const m = line.match(/^INSERT INTO url_progress\(identity_key,url,[\s\S]*?VALUES\('([^']+)','([^']+)'/);
        if (m) seen.push(m[2]);
      }
    }
    assert.equal(seen.length, count);
    assert.equal(new Set(seen).size, count);
    assert.deepEqual(new Set(seen), expected);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('nightly exporter refreshes reasons on unchanged rows but never touches published rows (#434)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mise-progress-reason-'));
  try {
    const dbPath = join(dir, 'frontier.sqlite'), sqlPath = join(dir, 'out.sql'), db = new DatabaseSync(dbPath);
    db.exec(readFileSync(new URL('../scripts/pipeline/schema.sql', import.meta.url), 'utf8'));
    db.exec("INSERT INTO frontier(key,host,url,source,discovered_at,state) VALUES('s','s.example','https://s.example/','commoncrawl-webgraph','2026-11-24T00:00:00Z','rejected')");
    db.exec("INSERT INTO llm_judgement(key,input_hash,origin,model,judged_at,imported_at,spam_verdict,spam_kind,spam_reason,categories,tags,adult,site_kind,site_kind_reason,site_scope,confidence,description_ja,description_en,review_state) VALUES('s','h','judge','m','now','now','reject','spam','Spammy page.','[]','[]','unknown','unknown','','standalone','high','説明','Description','rejected')");
    db.exec("INSERT INTO frontier(key,host,url,source,discovered_at,state) VALUES('p','p.example','https://p.example/','commoncrawl-webgraph','2026-11-24T00:00:00Z','rejected')");
    db.exec("INSERT INTO llm_judgement(key,input_hash,origin,model,judged_at,imported_at,spam_verdict,spam_kind,spam_reason,categories,tags,adult,site_kind,site_kind_reason,site_scope,confidence,description_ja,description_en,review_state) VALUES('p','h','judge','m','now','now','reject','spam','Spammy page.','[]','[]','unknown','unknown','','standalone','high','説明','Description','rejected')");
    db.close();
    const run = spawnSync('uv', ['run', 'python3', new URL('../scripts/progress/export_sql.py', import.meta.url).pathname, '--db', dbPath, '--out', sqlPath], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const sql = readFileSync(sqlPath, 'utf8');
    const d = fixture();
    // 状態は同じ rejected で理由だけ無い行: 理由が入り、updated_at は進まない
    d.prepare("INSERT INTO url_progress(identity_key,url,state,updated_at) VALUES('s.example/','https://s.example/','rejected','2026-01-01 00:00:00')").run();
    // published 行: 理由も状態も exporter に触らせない
    d.prepare("INSERT INTO url_progress(identity_key,url,state,reason_code,updated_at) VALUES('p.example/','https://p.example/','published','noindex','2026-01-01 00:00:00')").run();
    d.exec(sql);
    const sRow = d.prepare("SELECT state, reason_code, reason_text, updated_at FROM url_progress WHERE identity_key='s.example/'").get();
    assert.deepEqual([sRow.state, sRow.reason_code, sRow.reason_text, sRow.updated_at], ['rejected', 'spam:spam', 'Spammy page.', '2026-01-01 00:00:00']);
    const pRow = d.prepare("SELECT state, reason_code, updated_at FROM url_progress WHERE identity_key='p.example/'").get();
    assert.deepEqual([pRow.state, pRow.reason_code, pRow.updated_at], ['published', 'noindex', '2026-01-01 00:00:00']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('GET /api/progress/detail returns the public reason and cat comments (#434)', async () => {
  const db = fixture();
  // 見送り行: 理由コード+記録文が返る。コメントは無い
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state,reason_code,reason_text,updated_at) VALUES('spam.example','https://spam.example/','discovered','rejected','spam:advertising','Ad-like page.', '2026-11-24 00:00:00')").run();
  const r1 = await (await api(db, '/api/progress/detail?url=https%3A%2F%2Fspam.example%2F')).json();
  assert.equal(r1.state, 'rejected');
  assert.equal(r1.reason_code, 'spam:advertising');
  assert.equal(r1.reason_text, 'Ad-like page.');
  assert.deepEqual(r1.comments, []);
  // 掲載済み行: sites と結合して状態は published、猫コメント(公開表)が返る
  site(db, 'pub2', 'https://pub2.example/');
  db.prepare("INSERT INTO site_comments(site_id,cat,text_ja,text_en) VALUES('pub2','shiro','白猫の一言','Shiro says')").run();
  db.prepare("INSERT INTO site_comments(site_id,cat,text_ja,text_en) VALUES('pub2','kuro','黒猫の一言',NULL)").run();
  const r2 = await (await api(db, '/api/progress/detail?url=https%3A%2F%2Fpub2.example%2F')).json();
  assert.equal(r2.state, 'published');
  assert.equal(r2.reason_code, null);
  assert.equal(r2.comments.length, 2);
  assert.deepEqual(r2.comments.map(c => c.cat).sort(), ['kuro', 'shiro']);
  // 理由を持った行が掲載されると、理由は消える(0051: sites 挿入トリガが衝突更新で理由を消す)
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state,reason_code,updated_at) VALUES('pub3.example/','https://pub3.example/','discovered','rejected','noindex','2026-11-24 00:00:00')").run();
  site(db, 'pub3', 'https://pub3.example/');
  const rPub = await (await api(db, '/api/progress/detail?url=https%3A%2F%2Fpub3.example%2F')).json();
  assert.equal(rPub.state, 'published');
  assert.equal(rPub.reason_code, null);
  // #collision# の fallback 行は詳細でも拾わない(一覧と同じ除外)
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state,reason_code,updated_at) VALUES('#collision#9','https://spam.example/','discovered','blocked','robots','2026-11-24 00:00:00')").run();
  const rCol = await (await api(db, '/api/progress/detail?url=https%3A%2F%2Fspam.example%2F')).json();
  assert.equal(rCol.state, 'rejected');
  assert.equal(rCol.reason_code, 'spam:advertising');
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state,updated_at) VALUES('#collision#10','https://only-collision.example/','discovered','blocked','2026-11-24 00:00:00')").run();
  assert.equal((await api(db, '/api/progress/detail?url=https%3A%2F%2Fonly-collision.example%2F')).status, 404);
  // 理由の無い見送り行: code/text ともに null(表示側が「記録なし」を出す)
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state,updated_at) VALUES('old.example','https://old.example/','discovered','blocked','2026-11-24 00:00:00')").run();
  const r3 = await (await api(db, '/api/progress/detail?url=https%3A%2F%2Fold.example%2F')).json();
  assert.equal(r3.state, 'blocked');
  assert.equal(r3.reason_code, null);
  assert.equal(r3.reason_text, null);
  // 不正な指定
  assert.equal((await api(db, '/api/progress/detail')).status, 400);
  assert.equal((await api(db, '/api/progress/detail?url=https%3A%2F%2Fnone.example%2F')).status, 404);
});

test('reason codes map to visitor text and never leak raw codes (#434)', () => {
  const js = readFileSync(new URL('../public/progress.js', import.meta.url), 'utf8');
  const i0 = js.indexOf('// progress-groups:begin'), i1 = js.indexOf('// progress-groups:end');
  const ctx = { window: {} }; ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(js.slice(i0, i1), ctx);
  const P = ctx.__miseProgress;
  assert.match(P.reasonTextOf('robots', 'ja'), /robots/);
  assert.match(P.reasonTextOf('robots', 'en'), /robots/);
  assert.match(P.reasonTextOf('http_404', 'ja'), /HTTP 404/);
  assert.match(P.reasonTextOf('http_503', 'en'), /HTTP 503/);
  assert.match(P.reasonTextOf('spam:parking', 'ja'), /スパム|広告/);
  assert.match(P.reasonTextOf('deliberation:reject', 'ja'), /合議/);
  // 取得段の終端コードは全部写像がある(レビュー指摘: 写像漏れは「記録なし」と誤表示される)
  for (const code of ['invalid_host', 'platform_page', 'redirect_offsite', 'bad_port', 'bad_url', 'not_jp', 'government', 'shared_service_user', 'spam_like_name', 'ssrf_blocked', 'not_html', 'robots_disallowed', 'protocol']) {
    assert.ok(P.reasonTextOf(code, 'ja'), code);
    assert.ok(P.reasonTextOf(code, 'en'), code);
  }
  assert.equal(P.reasonTextOf('some_internal_code', 'ja'), null);
  assert.equal(P.reasonTextOf(null, 'ja'), null);
  // 詳細の節が progress.js / css にあること
  assert.match(js, /detail-reason/);
  assert.match(js, /cat-comment/);
  const css = readFileSync(new URL('../public/progress.css', import.meta.url), 'utf8');
  assert.match(css, /\.comment-bubble\{/);
});

test('backfill_reasons.sql fills public reasons from the private table, idempotently (#434)', () => {
  const db = fixture();
  const ins = db.prepare("INSERT INTO url_progress(identity_key,url,source,state,reason_code,updated_at) VALUES(?,?,'discovered',?,?,'2026-11-24 00:00:00')");
  ins.run('b1.example', 'https://b1.example/', 'blocked', null);
  ins.run('b2.example', 'https://b2.example/', 'blocked', null);   // 取得側の理由と古い判定理由が両方ある: 状態を作った取得側が勝つ
  ins.run('r1.example', 'https://r1.example/', 'rejected', null);
  ins.run('r2.example', 'https://r2.example/', 'rejected', 'http_404');   // 既に理由がある行は触らない
  ins.run('f1.example', 'https://f1.example/', 'failed', null);
  const cand = db.prepare("INSERT INTO url_candidates(identity_key,reject_reason,spam_verdict,spam_kind,spam_reason,review_reason) VALUES(?,?,?,?,?,?)");
  cand.run('b1.example', 'robots', null, null, null, null);
  cand.run('b2.example', 'robots', null, null, null, 'spam:spam');
  cand.run('r1.example', null, 'reject', 'spam', 'Spammy page.', null);
  cand.run('r2.example', 'dns', null, null, null, null);
  cand.run('f1.example', null, null, null, null, 'judge_failed');
  const sql = readFileSync(new URL('../scripts/progress/backfill_reasons.sql', import.meta.url), 'utf8');
  db.exec(sql);
  const got = Object.fromEntries(db.prepare('SELECT identity_key, reason_code, reason_text FROM url_progress').all().map(r => [r.identity_key, [r.reason_code, r.reason_text]]));
  assert.deepEqual(got['b1.example'], ['robots', null]);
  assert.deepEqual(got['b2.example'], ['robots', null]);
  assert.deepEqual(got['r1.example'], ['spam:spam', 'Spammy page.']);
  assert.deepEqual(got['r2.example'], ['http_404', null]);
  assert.deepEqual(got['f1.example'], ['judge_failed', null]);
  db.exec(sql);   // 冪等: 2回目も同じ
  const again = Object.fromEntries(db.prepare('SELECT identity_key, reason_code FROM url_progress').all().map(r => [r.identity_key, r.reason_code]));
  assert.deepEqual(again, { 'b1.example': 'robots', 'b2.example': 'robots', 'r1.example': 'spam:spam', 'r2.example': 'http_404', 'f1.example': 'judge_failed' });
});

test('GET /api/progress includes council, cat comments and reasons for the page rows (#434)', async () => {
  const db = fixture();
  // 掲載済み+猫コメント付き
  site(db, 'pub', 'https://pub.example/');
  db.prepare("INSERT INTO site_comments(site_id,cat,text_ja,text_en) VALUES('pub','shiro','白猫の一言','Shiro says')").run();
  db.prepare("INSERT INTO site_comments(site_id,cat,text_ja,text_en) VALUES('pub','kuro','黒猫の一言',NULL)").run();
  // 合議のある行(未掲載・審査中)
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state,updated_at) VALUES('council.example','https://council.example/','discovered','reviewing','2026-11-24 05:00:00')").run();
  db.prepare(`INSERT INTO council_posts(identity_key,url,host,name,status,decision,shiro_vote,shiro_reason,kuro_vote,kuro_reason,yomogi_vote,yomogi_reason,adult,decided_at,source_hash,updated_at)
    VALUES('council.example','https://council.example/','council.example','名前','decided','approve','approve','問題なし','hold','保留の理由',NULL,NULL,'no','2026-11-24','hash','2026-11-24 05:00:00')`).run();
  // 見送り+理由
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state,reason_code,reason_text,updated_at) VALUES('skip.example','https://skip.example/','discovered','rejected','spam:spam','Spammy page.','2026-11-24 04:00:00')").run();
  // 何も無い行
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state,updated_at) VALUES('plain.example','https://plain.example/','discovered','fetched','2026-11-24 03:00:00')").run();

  const body = await (await api(db, '/api/progress?limit=100')).json();
  const byUrl = new Map(body.results.map(r => [r.url, r]));
  const pub = byUrl.get('https://pub.example/');
  assert.equal(pub.comments.length, 2);
  assert.deepEqual(pub.comments.find(c => c.cat === 'shiro'), { cat: 'shiro', ja: '白猫の一言', en: 'Shiro says' });
  assert.equal(pub.council, null);
  const council = byUrl.get('https://council.example/');
  assert.equal(council.council.decision, 'approve');
  assert.equal(council.council.shiro_vote, 'approve');
  assert.equal(council.council.kuro_reason, '保留の理由');
  assert.equal(council.council.identity_key, undefined);
  assert.deepEqual(council.comments, []);
  const skip = byUrl.get('https://skip.example/');
  assert.equal(skip.reason_code, 'spam:spam');
  assert.equal(skip.reason_text, 'Spammy page.');
  const plain = byUrl.get('https://plain.example/');
  assert.equal(plain.council, null);
  assert.deepEqual(plain.comments, []);
  assert.equal(plain.reason_code, null);
  // 対応付け専用の内部キーは応答に出さない
  for (const r of body.results) { assert.equal('identity_key' in r, false); assert.equal('site_id' in r, false); }
});

test('inline list notes render council, comments and skip reasons only when data exists (#434)', () => {
  const js = readFileSync(new URL('../public/progress.js', import.meta.url), 'utf8');
  const i0 = js.indexOf('// progress-groups:begin'), i1 = js.indexOf('// progress-groups:end');
  const ctx = { window: {} }; ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(js.slice(i0, i1), ctx);
  const P = ctx.__miseProgress;
  const post = { status: 'decided', decision: 'reject', shiro_vote: 'reject', shiro_reason: '理由<>&', kuro_vote: 'approve', kuro_reason: '良い', yomogi_vote: null, yomogi_reason: null };
  const council = P.inlineCouncilHtml(post, 'ja');
  assert.match(council, /row-council/);
  assert.match(council, /合議（却下）/);
  assert.match(council, /理由&lt;&gt;&amp;/);
  // 猫名もテキストで出す(アイコンだけに依存しない)
  assert.match(council, /白猫/);
  assert.match(council, /黒猫/);
  assert.match(council, /inline-text clamp/);
  assert.equal(P.inlineCouncilHtml(null, 'ja'), '');
  assert.equal(P.inlineCouncilHtml({ status: 'decided', decision: null }, 'ja'), '');
  const comments = P.inlineCommentsHtml([{ cat: 'kuro', ja: '黒の一言', en: null }], 'ja');
  assert.match(comments, /row-comments/);
  assert.match(comments, /黒猫/);
  assert.match(comments, /黒の一言/);
  assert.match(P.inlineCommentsHtml([{ cat: 'shiro', ja: '白', en: 'White' }], 'en'), /White/);
  // JA が無く EN だけあるコメントは EN に倒して出す(一覧から消さない)
  assert.match(P.inlineCommentsHtml([{ cat: 'shiro', ja: null, en: 'Only English' }], 'ja'), /Only English/);
  // コメント本文の特殊文字はエスケープする
  assert.match(P.inlineCommentsHtml([{ cat: 'shiro', ja: '<b>太字</b>', en: null }], 'ja'), /&lt;b&gt;太字&lt;\/b&gt;/);
  assert.equal(P.inlineCommentsHtml([], 'ja'), '');
  assert.equal(P.inlineCommentsHtml(null, 'ja'), '');
  // 見送りの理由は、見送り状態で理由があるときだけ出す(詳細と違い「記録なし」は一覧に出さない)
  const reason = P.inlineReasonHtml({ state: 'rejected', reason_code: 'noindex', reason_text: null }, 'ja');
  assert.match(reason, /row-reason/);
  assert.match(reason, /判定の理由/);
  assert.match(reason, /noindex/);
  assert.match(P.inlineReasonHtml({ state: 'failed', reason_code: null, reason_text: '事実文' }, 'ja'), /事実文/);
  // 記録文の特殊文字はエスケープする
  assert.match(P.inlineReasonHtml({ state: 'failed', reason_code: null, reason_text: '<script>' }, 'ja'), /&lt;script&gt;/);
  assert.equal(P.inlineReasonHtml({ state: 'rejected', reason_code: null, reason_text: null }, 'ja'), '');
  assert.equal(P.inlineReasonHtml({ state: 'blocked', reason_code: 'unknown_code', reason_text: null }, 'ja'), '');
  assert.equal(P.inlineReasonHtml({ state: 'reviewing', reason_code: 'noindex', reason_text: null }, 'ja'), '');
  // 一覧表示のスタイルが css にあること(ダーク側の上書きも含む)
  const css = readFileSync(new URL('../public/progress.css', import.meta.url), 'utf8');
  assert.match(css, /\.row-council,/);
  assert.match(css, /\.inline-vote\{/);
  assert.match(css, /html\[data-theme="dark"\] \.row-council/);
  // 票ピルの枠色は、同特異度で後置の .vote-* に決まる並びが要る(ライト・ダークとも)。
  // .inline-vote を .vote-* の後ろへ戻す回帰をここで落とす。
  const iv = css.indexOf('.inline-vote{'), va = css.indexOf('.vote-approve{');
  assert.ok(iv !== -1 && va !== -1 && iv < va, 'inline-vote must come before vote colors');
  const div = css.indexOf('html[data-theme="dark"] .inline-vote{'), dva = css.indexOf('html[data-theme="dark"] .vote-approve{');
  assert.ok(div !== -1 && dva !== -1 && div < dva, 'dark vote colors must come after the dark inline-vote override');
});

test('GET /api/progress inline data stays on its own page rows and empty pages are safe (#434)', async () => {
  const db = fixture();
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state,updated_at) VALUES('council.example','https://council.example/','discovered','reviewing','2026-11-24 05:00:00')").run();
  db.prepare(`INSERT INTO council_posts(identity_key,url,host,name,status,decision,shiro_vote,shiro_reason,kuro_vote,kuro_reason,yomogi_vote,yomogi_reason,adult,decided_at,source_hash,updated_at)
    VALUES('council.example','https://council.example/','council.example',NULL,'meeting',NULL,'hold','様子見',NULL,NULL,NULL,NULL,'no',NULL,'hash','2026-11-24 05:00:00')`).run();
  db.prepare("INSERT INTO url_progress(identity_key,url,source,state,updated_at) VALUES('plain.example','https://plain.example/','discovered','fetched','2026-11-24 03:00:00')").run();
  // 1ページ目(新しい順で合議の行)には合議が付き、2ページ目の行には混入しない
  const page1 = await (await api(db, '/api/progress?limit=1&offset=0')).json();
  assert.equal(page1.results[0].url, 'https://council.example/');
  assert.equal(page1.results[0].council.shiro_vote, 'hold');
  const page2 = await (await api(db, '/api/progress?limit=1&offset=1')).json();
  assert.equal(page2.results[0].url, 'https://plain.example/');
  assert.equal(page2.results[0].council, null);
  assert.deepEqual(page2.results[0].comments, []);
  // 範囲外のページは 200 で空
  const res = await api(db, '/api/progress?limit=50&offset=1000');
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).results, []);
});
