import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import app from '../src/index.js';

const migrationFiles = readdirSync(new URL('../migrations/', import.meta.url)).filter(f => f.endsWith('.sql')).sort();
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)');
  for (const f of migrationFiles) db.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8'));
  db.exec('DELETE FROM council_posts; DELETE FROM deliberations;');
  return db;
}
const d1 = db => ({ prepare: sql => {
  let args = [];
  const q = { bind(...a) { args = a; return q; }, all: async () => ({ results: db.prepare(sql).all(...args) }), first: async () => db.prepare(sql).get(...args) };
  return q;
} });
const assets = { fetch: async req => new Response(readFileSync(new URL(`../public${new URL(req.url).pathname}`, import.meta.url)), { headers: { 'content-type': 'text/html' } }) };
const api = (db, path, deps = {}) => app.request(path, {}, { DB: d1(db), ASSETS: assets, ...deps });

function post(db, key, { name = 'サイト名', status = 'decided', decision = 'approve', updated = '2026-12-01T00:00:00Z' } = {}) {
  db.prepare(`INSERT INTO council_posts(identity_key,url,host,name,status,decision,
    shiro_vote,shiro_reason,kuro_vote,kuro_reason,yomogi_vote,yomogi_reason,adult,decided_at,source_hash,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(key, `https://${key}`, key.replace(/\/$/, ''), name, status, decision,
      'approve', '白猫の理由', 'approve', '黒猫の理由', 'hold', 'よもぎ猫の理由', 'no', updated, 'h', updated);
}

test('0046 は council_posts を作る(公開してよい列だけ)', () => {
  const db = fixture();
  const cols = db.prepare('PRAGMA table_info(council_posts)').all().map(c => c.name);
  for (const n of ['identity_key', 'url', 'host', 'name', 'status', 'decision', 'shiro_vote', 'shiro_reason', 'kuro_vote', 'kuro_reason', 'yomogi_vote', 'yomogi_reason', 'adult', 'decided_at', 'source_hash', 'updated_at']) assert.ok(cols.includes(n), n);
  for (const n of ['shiro_model', 'kuro_model', 'yomogi_model', 'input_hash', 'lease_until']) assert.ok(!cols.includes(n), n);
});

test('GET /api/council は投影済みの行だけを新しい順に返す', async () => {
  const db = fixture();
  post(db, 'old.example/', { updated: '2026-11-01T00:00:00Z' });
  post(db, 'new.example/', { updated: '2026-12-01T00:00:00Z' });
  // 合議の内部記録があっても、投影されていなければ公開されない
  db.prepare("INSERT INTO deliberations(identity_key,status,decision,shiro_reason) VALUES('hidden.example/','decided','reject','内部の理由')").run();
  const body = await (await api(db, '/api/council')).json();
  assert.equal(body.total, 2);
  assert.deepEqual(body.results.map(r => r.identity_key), ['new.example/', 'old.example/']);
  assert.equal(body.results[0].shiro_reason, '白猫の理由');
  assert.ok(!('shiro_model' in body.results[0]));
});

test('GET /api/council の絞り込み(state / decision / q)と検証', async () => {
  const db = fixture();
  post(db, 'a.example/', { name: 'アルファ', status: 'decided', decision: 'approve' });
  post(db, 'b.example/', { name: 'ベータ', status: 'meeting', decision: null });
  post(db, 'c.example/', { name: 'ガンマ', status: 'decided', decision: 'reject' });
  const byState = await (await api(db, '/api/council?state=meeting')).json();
  assert.deepEqual(byState.results.map(r => r.identity_key), ['b.example/']);
  const byDecision = await (await api(db, '/api/council?decision=reject')).json();
  assert.deepEqual(byDecision.results.map(r => r.identity_key), ['c.example/']);
  const byQ = await (await api(db, '/api/council?q=%E3%83%99%E3%83%BC%E3%82%BF')).json();
  assert.deepEqual(byQ.results.map(r => r.identity_key), ['b.example/']);
  assert.equal((await api(db, '/api/council?state=nope')).status, 400);
  assert.equal((await api(db, '/api/council?decision=nope')).status, 400);
  assert.equal((await api(db, '/api/council?limit=0')).status, 400);
  assert.equal((await api(db, '/api/council?limit=101')).status, 400);
  assert.equal((await api(db, '/api/council?offset=-1')).status, 400);
});
