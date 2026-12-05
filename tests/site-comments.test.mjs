// 猫コメント（#307、0047）の保存先と公開 API の読み取り口。生成側（別の周回）とは分離し、
// ここでは「表の制約」と「API が出す形（猫の固定順・検証・コメント無しでは欄ごと出さない）」だけを固定する。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import workerApp from '../src/index.js';

const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)');
const MIG = new URL('../migrations/', import.meta.url);
for (const f of readdirSync(MIG).filter(f => f.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(f, MIG), 'utf8'));
const D1 = { prepare: sql => { const mk = args => ({ bind: (...a) => mk(a), all: async () => ({ results: db.prepare(sql).all(...args) }), first: async () => db.prepare(sql).get(...args) }); return mk([]); }, batch: async stmts => Promise.all(stmts.map(s => s.all())) };
const ASSETS = { fetch: async () => new Response(read('public/index.html'), { headers: { 'content-type': 'text/html' } }) };
const getJson = async p => { const r = await workerApp.request(p, {}, { DB: D1, ASSETS }); assert.equal(r.status, 200, p); return r.json(); };

const addSite = db.prepare('INSERT INTO sites (id, url, name, description_ja) VALUES (?,?,?,?)');
addSite.run('cmt-a', 'https://cmt-a.example/', 'コメントあり', 'コメントありのサイト');
addSite.run('cmt-b', 'https://cmt-b.example/', 'コメントなし', 'コメントなしのサイト');
const addComment = db.prepare('INSERT INTO site_comments (site_id, cat, text_ja, text_en, input_hash, model, generated_at) VALUES (?,?,?,?,?,?,?)');
// 挿入順は猫の固定順と逆にしておく（API の並びが挿入順でなく固定順であることを確かめる）
addComment.run('cmt-a', 'yomogi', 'よもぎの一言', '', 'h1', 'claude-haiku-5-5', '2026-12-05T00:00:00Z');
addComment.run('cmt-a', 'shiro', '白猫の一言', 'Shiro says', 'h1', 'claude-haiku-5-5', '2026-12-05T00:00:00Z');
addComment.run('cmt-a', 'kuro', '   ', null, 'h1', 'claude-haiku-5-5', '2026-12-05T00:00:00Z'); // 本文が空白だけ = 材料なしとして出さない

test('0047: site_comments の制約（猫は 3 匹だけ・(site_id, cat) が主キー）', () => {
  assert.throws(() => addComment.run('cmt-a', 'mike', '三毛の文', null, 'h', 'm', '2026-12-05T00:00:00Z'), /CHECK/);
  assert.throws(() => addComment.run('cmt-a', 'shiro', '二重', null, 'h', 'm', '2026-12-05T00:00:00Z'), /UNIQUE|PRIMARY KEY/);
  assert.throws(() => db.prepare("INSERT INTO site_comments (site_id, cat, text_ja) VALUES ('cmt-b', 'shiro', NULL)").run(), /NOT NULL/);
});

test('/api/sites: comments は猫の固定順・検証済みで付く。コメント無しのサイトには comments 自体が付かない', async () => {
  const { items } = await getJson('/api/sites?scope=all&limit=100');
  const a = items.find(s => s.id === 'cmt-a'), b = items.find(s => s.id === 'cmt-b');
  assert.deepEqual(a.comments, [
    { cat: 'shiro', ja: '白猫の一言', en: 'Shiro says' },
    { cat: 'yomogi', ja: 'よもぎの一言', en: null },
  ], '固定順（白猫→よもぎ猫。黒猫は本文が空白なので落ちる）。en が空文字なら null');
  assert.ok(!('comments' in b), 'コメントが無いサイトには comments を付けない');
  // 生成の内部情報（input_hash・model・generated_at）は公開 API に出さない
  assert.ok(!JSON.stringify(items).includes('input_hash'));
});

test('/api/feed-mix: 縦フィードの抽選経路でも comments が付く', async () => {
  const { items } = await getJson('/api/feed-mix?scope=all&seed=cmt-test');
  const a = items.find(s => s.id === 'cmt-a');
  assert.ok(a, '対象サイトが抽選に含まれる');
  assert.deepEqual(a.comments.map(c => c.cat), ['shiro', 'yomogi']);
});
