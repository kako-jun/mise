// サイト一覧の取得（API と SSR が共有する単一の実装）。
// ★ 並び順の定義はこのファイルの SORT_KEYS だけ。ORDER BY・カーソルのキー列・「次のページ」の比較条件・インデックス列はここから生成する。
//   並びのキーを足す/変えるとき（例: 先頭の `bulk_import`。#71 で足した）:
//   1. SORT_KEYS に { expr, dir } を足す（先頭ほど優先。末尾の s.id は必ず最後に残す）。
//   2. sortIndexSql()・regionSortIndexSql()・countrySortIndexSql() が返す CREATE INDEX を新しい migration に書く（scripts/check-api-headers.mjs が最新の migration と一致を検査する）。
//   3. 追加した列が画面に必要なら COLUMNS にも足す（並びだけに使う列は足さなくてよい）。
//   4. docs/design/ui.md の「既定の並び」を更新する。カーソルは配列なので形式の変更は不要。
import { faviconUrl, thumbUrl } from './media.js';
import { synonymForms } from './search-synonyms.js';
import '../public/vertical-link.js';
export const { RECENT_CATEGORY, RECENT_DAYS, PAGE_SIZE, parsePage } = globalThis.MiseFeedEntry;
export const MAX_LIMIT = 100;
// 集計表（migration 0022: category_counts・scope_counts）の「全世界」の scope 値。国は country_code そのもの、区画（都道府県・州）は region_code そのもの（0026。例 JP-13）。
export const ALL_SCOPE = 'all';
// 範囲の集計キー: 区画 > 国 > 全世界。cc は国、region は区画（どちらも集計表の scope 値）。
export const scopeKeyOf = ({ cc = null, region = null } = {}) => region ?? cc ?? ALL_SCOPE;
// 絞り込み（q・tag・直下以外のカテゴリ）の総件数の上限（#126 第2段）。これを超えるときは数えず total = TOTAL_CAP・total_capped = true で返し、画面は「1,000+」と出す。
// 全件を数えると読み取りがヒット件数に比例して増えるため（docs/design/architecture.md）。変えるときは app.js の表示（formatCap）と docs/design/ui.md も確認する。
export const TOTAL_CAP = 1000;
// タグ絞り込みの計画の切替点: タグ 1 つの該当サイト数がこれ以下なら「タグの索引から引く」計画（一覧も件数もタグの索引を読むので該当数に比例）、超えたら「並びの索引を走査して EXISTS で確かめる」計画（#126）。
// 総件数の上限と同じ値にしてある: 上限以下なら件数をタグの索引で正確に数えられ、超えれば総件数は上限付きで返すので数えなくてよい（単独のタグのとき）。
export const TAG_DRIVE_MAX = TOTAL_CAP;
// 続きのページ（カーソルあり）で、稀なタグを索引（IN）から引くのは、該当サイト数がこれ以下のとき。
export const TAG_IN_MAX = 300;
// dir は SQLite の NULL の並びに合わせる: ASC では NULL が先頭、DESC では NULL が末尾。
export const SORT_KEYS = [
  // 台帳などからの一括投入（bulk_import=1。官公庁の名簿など）は後ろ。通常のサイト（0）が先（NULL なし、DEFAULT 0）
  { expr: `s.bulk_import`, dir: 'ASC', type: 'number' },
  // 新しい順（サイト自身の更新日、不明なら登録日。日時が読めない/NULL は DESC で末尾）
  { expr: `datetime(COALESCE(s.source_updated_at, s.registered_at))`, dir: 'DESC', type: 'string' },
  { expr: 's.id', dir: 'ASC', type: 'string' }, // 同値の安定化（必ず最後）
  // type はカーソルの値の型（'string' | 'number'）。不一致は 400。
];
const RECENT_SORT_KEYS = [
  { expr: 'datetime(s.registered_at)', dir: 'DESC', type: 'string' },
  { expr: 's.id', dir: 'ASC', type: 'string' },
];
export const siteOrder = (keys = SORT_KEYS) => `ORDER BY ${keys.map(k => `${k.expr} ${k.dir}`).join(', ')}`;
// migration に書くインデックス（テーブル別名 `s.` は外す）。名前に定義のハッシュを含めるので、SORT_KEYS を変えると名前も変わり、
// 旧インデックスと衝突（IF NOT EXISTS で作られずに残る）しない。新しい migration で新名の CREATE と旧名の DROP INDEX を書く。
const indexCols = () => SORT_KEYS.map(k => `${k.expr.replace(/\bs\./g, '')} ${k.dir}`.replace(/ ASC$/, '')).join(', ');
const fnv = str => { let h = 0x811c9dc5; for (const ch of str) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; } return h.toString(16).padStart(8, '0'); };
export const sortIndexName = () => `idx_sites_sort_${fnv(indexCols())}`;
export const sortIndexSql = () => `CREATE INDEX IF NOT EXISTS ${sortIndexName()} ON sites (${indexCols()});`;
// 区画（region_code）で絞った一覧用の部分索引（migration 0026。区画 NULL の行は載せない）。並びの列は上と同じなので、SORT_KEYS を変えたらこれも新しい migration で作り直す。
export const regionSortIndexSql = () => `CREATE INDEX IF NOT EXISTS idx_sites_region_sort ON sites (region_code, ${indexCols()}) WHERE region_code IS NOT NULL;`;
// 国（country_code）で絞った一覧用の部分索引（#160）。区画用（0026）と同型。国が無い行は載せない。
// これが無いと、件数の少ない国（例: US 7 件）でも並びの索引（bulk_import 先頭）を全件走査して絞るしかなく、10 万件で 1 回約 10 万行読む（計測は docs/operations/usage-guard.md）。
export const countrySortIndexSql = () => `CREATE INDEX IF NOT EXISTS idx_sites_country_sort ON sites (country_code, ${indexCols()}) WHERE country_code IS NOT NULL;`;
const keyCols = keys => keys.map((k, i) => `${k.expr} AS _k${i}`).join(", ");

// ---- 入力の解釈（不正は null → 呼び出し側が 400/404） ----
export const parseLimit = raw => { if (raw == null || raw === '') return PAGE_SIZE; if (!/^-?\d{1,9}$/.test(raw)) return null; const n = Number(raw); return n >= 1 ? Math.min(n, MAX_LIMIT) : null; }; // 上限超は MAX_LIMIT に丸める
// カーソルは全キー値の配列（id を含む）を JSON → base64url にしたもの。キーが増えても形式は変わらない。
// 検索の関連度の段（#301。下の RELEVANCE_MAX）を使う検索では、先頭に段の値 r と前方一致の段の長さの上限 T を足した 2 つ長い配列 [r, T, …キー] になり、
// { vals: [r, …キー], rel: true, T } を返す。0041 の版が出した 1 つ長い [r, …キー] は T = 0（前方一致の段なし = その版と同じ並び）として読む。
// 段の値の無いカーソル（段ができる前に発行したもの・段を使わない検索のもの）は今の並びのまま続ける（400 にしない。並びが途中で変わらないので重複・欠落も出ない）。
export const encodeCursor = vals => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(vals)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function decodeCursor(raw, recent = false) {
  if (!raw) return { none: true };
  try {
    const b = atob(raw.replace(/-/g, '+').replace(/_/g, '/')), vals = JSON.parse(new TextDecoder().decode(Uint8Array.from(b, c => c.charCodeAt(0))));
    const keys = recent ? RECENT_SORT_KEYS : SORT_KEYS, n = Array.isArray(vals) ? vals.length - keys.length : -1, rel = n === 1 || n === 2;
    if (rel && !(Number.isInteger(vals[0]) && vals[0] >= 0 && vals[0] <= REL_MAX)) return null;
    if (n === 2 && !(Number.isInteger(vals[1]) && vals[1] >= 0 && vals[1] <= KEY_LEN_MAX)) return null;
    const rest = rel ? vals.slice(n) : vals;
    const ok = Array.isArray(vals) && rest.length === keys.length && rest.every((v, i) => v === null || (typeof v === keys[i].type && (typeof v === 'number' ? Number.isFinite(v) : v.length <= 200)));
    return ok && vals.at(-1) !== null ? (rel ? { vals: [vals[0], ...rest], rel: true, T: n === 2 ? vals[1] : 0 } : { vals }) : null;
  } catch (_) { return null; }
}
// 全角半角・大文字小文字・ひらがな/カタカナをそろえる（検索語と sites.search_text の両方に同じ処理を使う。片側だけ変えると一致しなくなる）
// かなの畳み込み（#230）: ひらがな U+3041（ぁ）〜 U+3096（ゖ）を +0x60 ずらしてカタカナにする。この範囲には ゔ（U+3094 → ヴ）・
// ゕゖ（U+3095/3096 → ヵヶ）も含む。寄せ先をカタカナにしたのは、半角カナが NFKC でカタカナになることと合わせるため。
// 畳まないもの: 繰返し記号 ゝゞ（U+309D/309E。ヽヾとは寄せない）・長音符 ー（U+30FC。ひらがな/カタカナ共通なので元から同一視される）。
// 濁点・半濁点は落とさない（が と か は別の語として扱う）。分解形（か + 結合濁点など）は NFKC の合成で通常の形になる。
export const normalizeSearch = s => String(s ?? '').normalize('NFKC').toLowerCase().replace(/[\u3041-\u3096]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0x60));
// カタカナ → ひらがな（normalizeSearch の逆向き。関連度の鍵の候補を両形で出すためだけに使う。範囲は ァ U+30A1 〜 ヶ U+30F6 で、ヷ〜ヺ・ーは対象外）
const toHiragana = s => s.replace(/[\u30A1-\u30F6]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0x60));
// 名前・日英の紹介文・URL の後ろにタグ（日本語名 英語名）を空白区切りで続ける（migration 0020 の暫定値と同じ並び。タグは label_ja 昇順の BINARY 順で渡す呼び出し側の責任で、ここでは並べ替えない）。s.tags は [{label_ja,label_en}]（省略可）。
export const searchText = s => normalizeSearch(`${s.name}${s.name_ja ? ` ${s.name_ja}` : ''}${s.name_en ? ` ${s.name_en}` : ''} ${s.description_ja} ${s.description_en ?? ''} ${s.url}${(s.tags ?? []).map(t => ` ${t.label_ja} ${t.label_en ?? ''}`).join('')}`);
// instr で比較するので、LIKE のメタ文字のエスケープも長さの制限（D1 は LIKE のパターンが約50バイトを超えると too complex）も要らない。
// 除外検索（#349）: 語の先頭の `-` は除外の記号（正規化後の文字列で解釈するので、全角マイナス `－` も NFKC で `-` になって効く）。
//   先頭の `-` は 1 つだけ剥がす（`--猫` の除外語は `-猫`。連続を 1 つの記号に畳むより、剥がすのは常に 1 つという規則の方が単純で驚きが少ない。
//   実質は `-猫` を含む行を除くことになるので無害）。語の途中の `-` は記号にしない（固有名詞のハイフンを壊さない）。`-` だけの語（剥がして空）は捨てる。
//   除外語にも肯定語と同じ正規化がかかる（分割は cleanQuery で正規化済みの文字列に対して行う）。
//   入力は cleanQuery で正規化済みであることが前提で、splitQuery 自体は正規化しない（未正規化の文字列を渡すと肯定語・除外語とも一致しなくなる）。
export const splitQuery = q => {
  const include = [], exclude = [];
  for (const t of String(q ?? '').trim().split(/\s+/u).filter(Boolean)) {
    if (t.startsWith('-')) { const rest = t.slice(1); if (rest) exclude.push(rest); }
    else include.push(t);
  }
  return { include, exclude };
};
// 有効な語（肯定・除外のどちらか）が 1 つも無い入力（空白のみ・`-` のみ）は検索語なし（null）。`-猫` のような除外だけの検索は null にしない。
export const cleanQuery = raw => { const q = [...normalizeSearch(raw).trim()].slice(0, 100).join(''); if (!q) return null; const { include, exclude } = splitQuery(q); return include.length || exclude.length ? q : null; }; // コードポイント単位で切る
const queryTerms = q => splitQuery(q).include; // 肯定語だけ（関連度・FTS・instr の肯定条件はこちら。除外語は filters の NOT 条件だけに使う）
// 同義・読み展開（#348）: 語が辞書（src/search-synonyms.js）の形と全体一致したとき、その語の一致は「同義の形のどれかを含む」ことに広がる。
// 展開はクエリ側だけ（search_text・索引は変えず、辞書を直せば即時に効く）。肯定語は形の OR、除外語は「どの形も含まない」（形ごとの = 0 の AND）。
// 辞書に無い語は形が 1 つで従来と同一の条件になる。展開の有無で結果の集合が経路（FTS / instr）に依らないよう、展開する語があるときは FTS を使わない（planQuery）。
const termMatch = (term, present) => { const fs = synonymForms(term); return { sql: `(${fs.map(() => `instr(s.search_text, ?) ${present ? '>' : '='} 0`).join(present ? ' OR ' : ' AND ')})`, args: fs }; };

// タグ絞り込み（?tag=、複数は AND）。値はタグの日本語名か英語名（sites の site_tags.label_ja / label_en。画面は日本語名を URL に載せる）。
// 空文字は無視、重複は 1 つにまとめる。MAX_TAGS 個を超える・1 つが 100 文字を超える場合は null（呼び出し側が 400）。
export const MAX_TAGS = 5;
export function cleanTags(raw) {
  const out = [];
  for (const v of raw ?? []) { const t = String(v ?? '').trim(); if (!t) continue; if ([...t].length > 100) return null; if (!out.includes(t)) out.push(t); }
  return out.length > MAX_TAGS ? null : out;
}

// 「cursor の次」の条件。キーを辞書式に比較する（先頭から: 前のキーが等しく、このキーが後ろ）。NULL は dir に合わせて扱う。
// 1 本の `A OR B OR C` なので、IN（所属サイト・稀なタグ）で引く計画のときに使う（IN で引いて並べ替える計画のまま、cursor の次だけを返せる）。
function afterCursor(vals, keys) {
  const alts = [], args = [];
  keys.forEach((k, i) => {
    const eq = [], a = [];
    for (let j = 0; j < i; j++) { if (vals[j] === null) eq.push(`${keys[j].expr} IS NULL`); else { eq.push(`${keys[j].expr} = ?`); a.push(vals[j]); } }
    let after;
    if (k.dir === 'ASC') { if (vals[i] === null) after = `${k.expr} IS NOT NULL`; else { after = `${k.expr} > ?`; a.push(vals[i]); } } // ASC: NULL が先頭
    else { if (vals[i] === null) after = null; else { after = `(${k.expr} < ? OR ${k.expr} IS NULL)`; a.push(vals[i]); } } // DESC: NULL が末尾
    if (after) { alts.push(`(${[...eq, after].join(' AND ')})`); args.push(...a); }
  });
  return { sql: `(${alts.join(' OR ')})`, args };
}

// 「cursor の次」を、並びの順に連結できる範囲条件の列にする（#126 第2段）。afterCursor と同じ条件を項ごとに分けたもの。
// 1 つの `A OR B OR C` にすると SQLite は並びの索引を先頭から走査してしまう（深いページほど読み取りが増える。実測: 9,000 件目の次で 3.4 万行）。
// そこで項ごとに別の問い合わせにする。各項は「前のキーが等しい」+「このキーが後ろ」の等値と範囲だけなので索引を直接引ける（SEARCH）。
// 項は並びの順に並べてある（最も深いキーの項が先、最初のキーの項が最後。DESC のキーでは NULL の項が「値が小さい」項の後）ので、前から順に取って連結すれば並びと同じになる。
// 各項の order は、その項で「まだ決まっていないキー」だけの並び（前のキーは等しいので並べ替えは要らない）。全キーで並べると、同じ日時が大量に続く塊で
// 索引の並びと一致せず一時 B-tree（USE TEMP B-TREE FOR LAST 2 TERMS）になり、同値の行を毎回全部読む（本番相当データで main の最大 14 倍）。
function cursorTerms(vals, keys) {
  const terms = [], order = from => siteOrder(keys.slice(from));
  for (let i = keys.length - 1; i >= 0; i--) {
    const k = keys[i], eq = [], eqArgs = [];
    for (let j = 0; j < i; j++) { if (vals[j] === null) eq.push(`${keys[j].expr} IS NULL`); else { eq.push(`${keys[j].expr} = ?`); eqArgs.push(vals[j]); } }
    const push = (cond, ord, args = []) => terms.push({ sql: `(${[...eq, cond].join(' AND ')})`, args: [...eqArgs, ...args], order: ord });
    if (k.dir === 'ASC') { if (vals[i] === null) push(`${k.expr} IS NOT NULL`, order(i)); else push(`${k.expr} > ?`, order(i), [vals[i]]); } // ASC: NULL が先頭
    else if (vals[i] !== null) { push(`${k.expr} < ?`, order(i), [vals[i]]); push(`${k.expr} IS NULL`, order(i + 1)); } // DESC: NULL が末尾。値の小さい行の後に NULL の行が続く（NULL の項はこのキーが全部 NULL なので次のキーから）
  }
  return terms;
}

// ---- 全文索引（#126 第3段。migration 0027 の sites_fts = search_text の FTS5 trigram）----
// 3 文字以上の検索語は、まず索引の該当数を上限付きで数え、TOTAL_CAP 以下なら一覧も件数も索引（MATCH）から引く（読み取りは該当数に比例）。
// 超えるときは現行の「並びの索引を走査して instr で確かめる」形のまま（該当が多い語は 41 件で止まるこの形の方が安い）。1〜2 文字は trigram が 0 件を返す（エラーにならない）ので必ず instr。
// 索引が未構築（fts_state.ready = 0）・表が無い（ロールバック後）なら instr の経路に落ちる。FTS は大小の畳み込みが instr と少し違う（σ と ς など）ので、索引で絞った行にも instr を重ねて結果を instr と完全に一致させる。
export const FTS_MIN_CHARS = 3;
// 絞り込み（範囲・カテゴリ・タグ）を併用するときは、索引の該当数をここまで数える。超えた分は索引を使わない（総件数は現行どおり instr で数える）。ほぼ全件に出る語で読み取りが増えないよう小さめにしてある。
export const FTS_EXTRA_PROBE = 3000;
// MATCH の引数は FTS5 の文字列リテラル（" で囲み、中の " は二重にする）。trigram では空白も含めて部分文字列の一致になる。
export const ftsQuery = q => '"' + q.replace(/"/g, '""') + '"';
const ftsTerms = q => queryTerms(q).filter(t => [...t].length >= FTS_MIN_CHARS).map(ftsQuery).join(' AND '); // 肯定語だけ（除外語は MATCH に入れず、filters の instr NOT 条件で重ねる。#349）

// ---- 検索の関連度（#301。migration 0041 の site_search_keys）----
// 検索語があるときだけ、検索語と「完全に一致する」サイトを段として先に出す（完全一致の段 > その他。同じ段の中は今の並び = 段は bulk_import より前）。
// 完全一致の段の中の順（rank。小さいほど上）: 0 ホスト名（www. を除く）が一致・トップ / 1 ホスト名が一致・パスあり / 2・3 ドメインの主要部（x.com の x）が一致・トップ / パスあり / 4 サイト名（name・name_ja・name_en）が一致。
// 同義・読み展開（#348）で候補に足した同義の形だけで一致したサイトは、字面の候補（検索語そのもの・そのひらがな形）で一致したサイトより後ろに置く
//   （段の値は、字面で一致した鍵は rank のまま、同義の形の鍵は rank + 5 として最小を取る。#301 の「探しているそのもの」を先に出すため。
//   例: 「ネコ」で探すと、名前が字面どおり「ネコ」のサイトが、ドメインの主要部が同義形 cat のサイトより前に来る）。
// 鍵は sites のトリガが作る（定義は 0041 の先頭のコメント）。検索語との比較は「鍵 = 検索語（cleanQuery 済み = NFKC + 小文字化 + ひらがな→カタカナ寄せ）」の等値で、索引（主キー key, site_id）で引く。
// ただし鍵側のかなはトリガの lower() では寄らないので、候補（relevanceKeys）はひらがな形も足して両形の鍵に当てる（#230）。
// 前方一致の段（完全一致の段の次。githu → github.com、yaho → Yahoo! JAPAN）: 候補の最後の語（URL の形なら除いた語）で始まり、それより長い鍵を持つサイト。
//   段の中の順は日付でなく「語に近い順」: 一致した鍵の長さの短い順 → rank（ドメインのトップ > パスあり > 名前）→ 今の並び（score = 鍵の長さ × 8 + rank。サイトごとに最小）。
//   段に入るのは「長さ T 以下の前方一致の鍵を持つサイト」（サイトごとに決まる条件）。T は先頭ページで、長さ T 以下の前方一致の鍵が PREFIX_MAX 行以下に
//   なる最大の長さに決め（prefixT。鍵が PREFIX_MAX 行以下の語は KEY_LEN_MAX = 全部）、カーソルに入れて続きのページも同じ T を使う（Worker・計画のキャッシュに依らない）。
//   短い鍵から段に入るので、前方一致の多い短い語でも段をまるごと諦めないが、T より長い鍵（本命の名前が長いなど）のサイトは「その他」に今の並びで出る。
//   最短の長さだけで PREFIX_MAX 行を超える語（サイ → サイト が数千行）は T = 0（前方一致の段なし）。
//   読み方: T を決めるときは主キーの範囲で PREFIX_MAX + 1 行まで読み、超えたら式インデックス（0042。長さ → 鍵）を短い順に PREFIX_MAX + 1 行目まで引く。
//   段の一覧は T < KEY_LEN_MAX なら 0042 を `length(key) IN (…T)` で引き（鍵の行数だけ読む）、T = KEY_LEN_MAX なら主キーの範囲（もともと PREFIX_MAX 行以下）。
//   0042 が無い（未適用・DROP 後）ときは、T を決める段階で PREFIX_MAX を超える語は T = 0。続きのページで 0042 が消えていたら主キーの範囲で読む（同じ集合。読み取りは
//   その語で始まる鍵の数に比例する縮退）。鍵がページの間に増えても集合は「長さ T 以下」のまま（重複・欠落なし）で、読み取りは増えた鍵の行数だけ増える。
//   段の一覧で読む鍵は PREFIX_HARD 行で止める（1 回の閲覧の途中で同じ語の鍵が PREFIX_HARD − PREFIX_MAX 行以上増えたときだけ、上限を超えた鍵のサイトは段にも「その他」にも出ない）。
//   段の語は prefixWord（URL の形の語は scheme・www. などを除いた語）。段の語が検索語と同じなら、鍵がその語で始まるサイトは部分一致にも入る。
//   違う（URL の形の語）ときは完全一致の段と同じく loose の扱い（段を部分一致で絞らず、部分一致の外の分を総件数に足す。下の relevanceKeys）。
// 部分一致（前方以外）の段は作らない: 段の中を語に近い順に並べる鍵が無く、該当を全部読む必要があるため。
// 完全一致が RELEVANCE_MAX 件を超える語（ありふれた名前）は段を使わず今の並び（段の中の並べ替えが該当数に比例するので上限を置く。100 件も同名なら「その 1 件を探す」検索ではない）。
// 段のあとの「その他」は、今の並び・今の計画のまま、鍵が一致したサイトだけを相関の `NOT EXISTS`（主キーの点引き。ほかの条件を通った行だけを確かめ、一致しなければ読み取りは 0 行）で除く。
//   `s.id NOT IN (SELECT …)` は走査する行ごとに一時表を引くぶん読み取りに数えられ、ローカル D1 で走査の読み取りがほぼ倍になった（1,490 → 2,984 行）。URL の形の語を除き、総件数は段の有無で変わらない（同じ集合）。
// 表が無い（migration 未適用・ロールバック後）ときは段を使わない（今の並び）。
// 鍵を引く候補（relevanceKeys）: 検索語そのものに加え、URL の形で打たれた語（`https://x.com/`・`www.x.com`・`www.yahoo.co.jp`）から scheme://・末尾の /・先頭の www.
//   （残りに . があるときだけ。鍵の www. の扱いと同じ）を除いた語も引く。除いた語でだけ一致するサイトは、検索語の部分一致の集合（その他の段・総件数の母数）に
//   入らないことがある（x.com の search_text に www.x.com は無い）。そのため候補が 2 つのときは、完全一致の段を部分一致で絞らず（範囲・カテゴリ・タグでは絞る）、
//   部分一致に入らない段のサイトの数を総件数に足す（数え方は runQuery の total）。一覧は「完全一致の段 + （部分一致 − 段）」で重複・欠落はない。
//   候補が検索語だけのときは、段も部分一致で絞る（鍵 = 検索語のサイトは部分一致に必ず入るので集合は今と同じ。総件数の読み足しもしない）。
//   かなの両形を足した候補も loose になるが、埋め直し済みの行ではかな違いのサイトは部分一致に必ず入るので同じく集合・総件数は変わらない。
//   暫定 search_text（lower のみ）の行では部分一致に入らない分があるが、その分は outsideHits で総件数に足し込まれるため総件数はそちらでも合う（relevanceKeys のコメント参照）。
const relevanceBase = q => {
  const s = q.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/\/+$/, ''), t = /^www\..*\./.test(s) ? s.slice(4) : s;
  return t && t !== q ? [q, t] : [q];
};
// 鍵はトリガが lower(trim()) だけで作るので、名前のかなは元の形（ひらがな/カタカナ）のまま残る。一方、検索語は normalizeSearch で
// カタカナに寄るため、そのままだとひらがな表記の名前の鍵と等値で一致しない（#230）。そこで候補ごとにひらがな形も足し、両形の鍵に当てる。
// 同義・読み展開（#348）: 候補が辞書の語と全体一致するときは、同義の形（と、そのひらがな形）も候補に足す（猫 で探して名前が「ネコ」「cat」の
// サイトも完全一致の段に入る）。前方一致の段の語（prefixWord）は展開しない（打っている途中の語を別概念の接頭辞に広げない）。
// 候補が増えると loose（段を部分一致で絞らない扱い）になる。埋め直し済みの行では、かな違いのサイトは search_text 側もカタカナに
// 寄っているので部分一致に必ず入り、outsideHits の足し込みは 0 のまま（集合・総件数は変わらない）。暫定 search_text（lower のみ）の
// 行では「部分一致に必ず入る」は成り立たず、完全一致の段のサイトが部分一致に入らないことがあるが、その場合は outsideHits で
// 足し込まれる（loose 扱いで段を部分一致で絞らないため、一覧・総件数の結果は正しい）。
export const relevanceKeys = q => {
  const out = [];
  const push = k => { if (k && !out.includes(k)) out.push(k); };
  for (const k of relevanceBase(q)) {
    push(k);
    const fs = synonymForms(k);
    for (const f of fs) push(f);
    push(toHiragana(k));
    for (const f of fs) push(toHiragana(f));
  }
  return out;
};
// 字面の候補（relevanceKeys から同義の形を除いたもの）: 検索語そのもの・URL の形から除いた語と、そのひらがな形。
// 完全一致の段の中の順で、字面で一致したサイトを同義の形だけで一致したサイトより前に置くために使う（tierParts）。
export const relevanceLiteralKeys = q => {
  const out = [];
  const push = k => { if (k && !out.includes(k)) out.push(k); };
  for (const k of relevanceBase(q)) { push(k); push(toHiragana(k)); }
  return out;
};
// 前方一致の段の語: 候補の最後の語から、さらに先頭の www. を除く（打っている途中の www.githu でも github.com に届くように。残りが空なら除かない）。
// かなはカタカナ形（検索語そのまま）で引くので、ひらがな表記の名前の鍵は前方一致の段には入らない（部分一致の「その他」には出る。
// 両形で前方一致を引くには鍵側のかな畳み込み＝ migration が必要。#230 の報告参照）。
export const prefixWord = q => { const t = relevanceBase(q).at(-1); return t.startsWith('www.') && t.length > 4 ? t.slice(4) : t; };
export const RELEVANCE_MAX = 100;
export const RANK_REST = 10; // カーソルの段の値で「その他」を表す（完全一致の段の値は 0〜9 = 字面の一致は rank 0〜4・同義の形だけの一致は rank + 5、前方一致の段は PREFIX_BASE + score）
export const PREFIX_MAX = 100, PREFIX_HARD = 1000, PREFIX_BASE = 11, KEY_LEN_MAX = 200; // T を決める鍵の行数・段の一覧で読む鍵の上限・カーソルの段の値の起点・鍵の長さの上限
const prefixKeys = keys => [{ expr: 'p.sc', dir: 'ASC', type: 'number' }, ...keys];
const REL_MAX = PREFIX_BASE + KEY_LEN_MAX * 8 + 4; // カーソルの段の値の上限
// 前方一致の段の T（0 = 段なし）。語 c で始まり c より長い鍵（長さ KEY_LEN_MAX まで）が PREFIX_MAX 行以下なら KEY_LEN_MAX、超えたら長さの短い順の PREFIX_MAX + 1 行目の長さ − 1。
const NO_INDEX = /no such index/i;
export async function prefixT(db, c) {
  const hi = c + '\u{10FFFF}', L = [...c].length;
  if (L >= KEY_LEN_MAX) return 0;
  const n = (await db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM site_search_keys WHERE key > ?1 AND key < ?2 AND length(key) <= ${KEY_LEN_MAX} LIMIT ${PREFIX_MAX + 1})`).bind(c, hi).first())?.n ?? 0;
  if (n === 0) return 0;
  if (n <= PREFIX_MAX) return KEY_LEN_MAX;
  try {
    const l = (await db.prepare(`SELECT length(key) AS l FROM site_search_keys INDEXED BY idx_site_search_keys_len WHERE length(key) IN (${lenList(L, KEY_LEN_MAX)}) AND key > ?1 AND key < ?2 ORDER BY length(key), key LIMIT 1 OFFSET ${PREFIX_MAX}`).bind(c, hi).first())?.l;
    return l - 1 > L ? l - 1 : 0;
  } catch (e) { if (NO_INDEX.test(String(e?.message))) return 0; throw e; }
}
const lenList = (L, T) => Array.from({ length: T - L }, (_, i) => L + 1 + i).join(',');
// 前方一致の段の集合（site_id, sc）の SQL。useIdx: T < KEY_LEN_MAX のとき 0042 を引く（無ければ呼び出し側が false でやり直す）。読む鍵は PREFIX_HARD 行まで。
const prefixSrc = (c, T, useIdx) => `SELECT site_id, MIN(length(key) * 8 + rank) AS sc FROM (SELECT key, site_id, rank FROM site_search_keys ${useIdx && T < KEY_LEN_MAX ? `INDEXED BY idx_site_search_keys_len WHERE length(key) IN (${lenList([...c].length, T)}) AND` : `WHERE length(key) <= ${T} AND`} key > ? AND key < ? ORDER BY length(key), key LIMIT ${PREFIX_HARD}) GROUP BY site_id`;
const relKeys = keys => [{ expr: 'k.rank', dir: 'ASC', type: 'number' }, ...keys];
const REL_ERR = /no such table: site_search_keys/i;

// ---- 検索計画（#126 第2段）----
// SQLite の計画器は件数を知らないので、重い経路は件数に応じてアプリが形を選ぶ。結果と並びはどの形でも同じ（読み取り行数だけが変わる）。
//   カテゴリ: 小さい（直下の所属サイトが少ない）→ `IN (所属サイト)` で所属から引いて並べ替える / 大きい → 並びの索引を走査して `EXISTS` で確かめ、1 ページ分で止まる。
//   タグ: 稀（該当サイトが TAG_DRIVE_MAX 以下）→ タグの索引（0023・0024）から引く / よく使われる → 並びの索引を走査して `EXISTS`。
// 費用の見積り（10 万件の実測から。Issue #126）: IN 形 ≒ 所属数 × 7 行、EXISTS 形 ≒ 41 件が見つかるまでの走査 = 41 × 母数 ÷ 該当数 × 3 行。
const CATEGORY_IN_COST = 7, CATEGORY_EXISTS_COST = 3;
// 計画は先頭ページ（カーソルなし）で決めて覚え、続きのページ（カーソルあり）はそれを使う。ページごとにタグの該当数を数え直さない（よく使うタグ 5 個で 1 ページ約 1 万行）。
// 計画は読み取りの形を選ぶだけで結果は変えないので、isolate ごとのメモリに短時間覚えるだけでよい（別の isolate に当たったら計画し直す）。件数が変わって古くなっても結果は同じ。
const PLAN_TTL_MS = 10 * 60 * 1000, PLAN_CACHE_MAX = 500, planCache = new Map();
// q も鍵に含める（q の該当数で索引を使うかが決まる。続きのページが先頭ページと同じ判断になる）。
const planKey = ({ cc, region, category, tags, q }) => JSON.stringify([cc ?? null, region ?? null, category ?? null, tags ?? [], q ?? null]);
async function planFor(db, o, fresh) {
  const key = planKey(o), hit = planCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < PLAN_TTL_MS) {
    // 索引の経路で覚えた計画は、使う前に ready を 1 行で確かめる（索引の作り直し中 = ready 0 の空の索引を MATCH すると 0 件になる・DROP 後は表が無い）。失敗したら計画し直して instr にする。
    if (hit.plan.qMode !== 'fts') return hit.plan;
    try { if ((await db.prepare(`SELECT ready FROM fts_state WHERE name = 'sites_fts'`).first())?.ready === 1) return hit.plan; } catch (_) { /* 表なし → 計画し直し */ }
  }
  const plan = await planQuery(db, o);
  if (planCache.size >= PLAN_CACHE_MAX) planCache.clear();
  planCache.set(key, { plan, at: Date.now() });
  return plan;
}
export async function planQuery(db, { cc = null, region = null, category = null, tags = [], q = null }) {
  // qMode: 'fts'（一覧も件数も索引）/ 'instr'。qOver: 索引の該当数が TOTAL_CAP を超えると分かった。qCountViaFts: 併用ありで総件数だけ索引から数える（該当が TOTAL_CAP 超〜FTS_EXTRA_PROBE 以下）。
  const plan = { categoryMode: 'in', categoryLeafCount: null, categoryAll: null, driveTag: null, tagsOverCap: false, qMode: 'instr', qOver: false, qCountViaFts: false, relevance: false, prefixT: 0 };
  const jobs = [];
  // 関連度の段（#301）: 候補の鍵に一致するサイトを RELEVANCE_MAX + 1 件まで数える（鍵の索引で 候補数 × (RELEVANCE_MAX + 1) 行まで。1 サイトは候補ごとに高々 1 行なので、
  // この行数で打ち切っても「異なるサイトが RELEVANCE_MAX 以下」は正しく判定できる）。1〜RELEVANCE_MAX 件なら段を使う。
  // 関連度の段は肯定語だけで決める（除外語は段・鍵に絶対に入れない。#349）。除外だけの検索（肯定語なし）は段なし・通常の並び。
  const posQ = q ? queryTerms(q).join(' ') : '';
  if (posQ) jobs.push((async () => {
    const ks = relevanceKeys(posQ);
    // 完全一致が RELEVANCE_MAX 件を超える語は、前方一致の段も作らない（ありふれた語。完全一致のサイトより前方一致のサイトが上に来てしまうため）。
    try {
      const n = (await db.prepare(`SELECT COUNT(DISTINCT site_id) AS n FROM (SELECT site_id FROM site_search_keys WHERE key IN (${ks.map(() => '?').join(', ')}) LIMIT ?)`).bind(...ks, ks.length * (RELEVANCE_MAX + 1)).first())?.n ?? 0;
      if (n <= RELEVANCE_MAX) { plan.prefixT = await prefixT(db, prefixWord(posQ)); plan.relevance = n >= 1 || plan.prefixT > 0; }
    }
    catch (e) { if (!REL_ERR.test(String(e?.message))) throw e; /* 表なし → 段なし */ }
  })());
  if (category) jobs.push((async () => {
    const scope = scopeKeyOf({ cc, region });
    const r = await db.prepare(`SELECT (SELECT n FROM category_counts WHERE category_id = ?1 AND scope = 'all') AS n_all, (SELECT n FROM category_counts WHERE category_id = ?1 AND scope = ?2) AS n_scope, (SELECT n FROM scope_counts WHERE scope = ?2) AS n_base, EXISTS (SELECT 1 FROM categories WHERE parent_id = ?1) AS has_child`).bind(category, scope).first();
    const nAll = r?.n_all ?? 0, nScope = r?.n_scope ?? 0, base = r?.n_base ?? 0;
    plan.categoryAll = nAll;
    // 葉カテゴリの category_counts は「直下の所属サイト数」と同じ（子孫が無いので）。総件数はこれをそのまま使える。
    if (r && !r.has_child) plan.categoryLeafCount = nScope;
    const costIn = nAll * CATEGORY_IN_COST, costExists = nScope > 0 ? CATEGORY_EXISTS_COST * 41 * Math.max(base, 1) / nScope : Infinity;
    plan.categoryMode = costExists < costIn ? 'exists' : 'in';
  })());
  if (tags.length) jobs.push((async () => {
    // タグごとに該当サイト数を TAG_DRIVE_MAX + 1 まで数え（索引 0023・0024 で最大 TAG_DRIVE_MAX + 1 行）、一番稀なものを索引から引く（超えたタグは対象外）。
    const counts = await Promise.all(tags.map(t => db.prepare(`SELECT COUNT(*) AS n FROM (SELECT site_id FROM site_tags WHERE label_ja = ?1 UNION SELECT site_id FROM site_tags WHERE label_en = ?1 LIMIT ?2)`).bind(t, TAG_DRIVE_MAX + 1).first()));
    let best = null;
    tags.forEach((t, i) => { const n = counts[i]?.n ?? 0; if (n <= TAG_DRIVE_MAX && (best === null || n < best.n)) best = { t, n }; });
    plan.driveTag = best?.t ?? null; plan.driveN = best?.n ?? null;
    plan.tagsOverCap = tags.length === 1 && best === null; // 単独のタグが上限を超える（他の絞り込みが無ければ総件数は上限付きと分かる）
  })());
  await Promise.all(jobs);
  // 全文索引を使うか。稀なタグで引ける（タグの索引から ≤TAG_DRIVE_MAX 件）・小さいカテゴリ（IN 形で ≤TOTAL_CAP 件）のときは、そちらが既に該当数に比例して小さいので索引の該当数を数える分だけ損になる。使わない。
  // 同義・読み展開（#348）する肯定語があるときも使わない: trigram 索引は 1〜2 文字の形（猫・犬など）を引けず、3 文字以上の形だけの OR では
  // instr の展開と結果が食い違う（索引の行に instr を重ねても、索引で落ちた行は戻らない）。展開する語の検索は instr の経路で結果を同一に保つ。
  const small = !!plan.driveTag || (category && plan.categoryMode === 'in' && plan.categoryAll <= TOTAL_CAP);
  if (q && ftsTerms(q) && !small && !queryTerms(q).some(t => synonymForms(t).length > 1)) {
    const extras = !!(cc || region || category || tags.length), cap = extras ? FTS_EXTRA_PROBE : TOTAL_CAP;
    try { // 表が無い（ロールバック後）・未構築のときは instr に落ちる
      const r = await db.prepare(`SELECT (SELECT ready FROM fts_state WHERE name = 'sites_fts') AS ready, (SELECT COUNT(*) FROM (SELECT rowid FROM sites_fts WHERE sites_fts MATCH ?1 LIMIT ?2)) AS n`).bind(ftsTerms(q), cap + 1).first();
      if (r?.ready === 1) {
        if (r.n <= TOTAL_CAP) plan.qMode = 'fts';
        // 除外語があるとき qOver（数えずに上限付きで返す）は使わない: 除外で上限以下になりうるので、数える経路（qCountViaFts は filters 経由で除外 NOT 条件も含むので正しい。それ以外は通常の数え方）に落とす（#349）。
        else if (queryTerms(q).length === 1) { plan.qOver = !splitQuery(q).exclude.length; plan.qCountViaFts = extras && r.n <= cap; }
      }
    } catch (e) { if (!FTS_ERR.test(String(e?.message))) throw e; /* 表なし・未構築 → instr */ }
  }
  return plan;
}

export function filters({ cc, region, category, q, tags, recent }, plan = {}) {
  const where = [], args = [];
  // 区画は国の部分集合（region_code は country_code が必須で先頭 2 文字が一致する）ので、区画があれば区画だけで絞る（国だけ分かって区画 NULL のサイトは出ない）。
  if (region) { where.push('s.region_code = ?'); args.push(region); }
  else if (cc) { where.push('s.country_code = ?'); args.push(cc); }
  if (recent) where.push('s.bulk_import = 0', `datetime(s.registered_at) > datetime('now', '-${RECENT_DAYS} days')`, "datetime(s.registered_at) <= datetime('now')");
  if (category) {
    if (plan.categoryMode === 'exists') where.push('EXISTS (SELECT 1 FROM site_categories sc WHERE sc.category_id = ? AND sc.site_id = s.id)');
    else where.push('s.id IN (SELECT site_id FROM site_categories WHERE category_id = ?)');
    args.push(category);
  }
  if (q && plan.qMode === 'fts') { where.push('s.rowid IN (SELECT rowid FROM sites_fts WHERE sites_fts MATCH ?)'); args.push(ftsTerms(q)); }
  if (q) { // 肯定語は含むこと、除外語（#349）は含まないこと。どちらも同義・読み展開（#348）の形で判定する。FTS 経路でもこの instr の重ねで除外・展開が効く（MATCH は肯定語だけ）。
    for (const term of queryTerms(q)) { const m = termMatch(term, true); where.push(m.sql); args.push(...m.args); }
    for (const term of splitQuery(q).exclude) { const m = termMatch(term, false); where.push(m.sql); args.push(...m.args); }
  }
  for (const t of tags ?? []) { // 複数タグは AND（タグごとに 1 条件）
    if (t === plan.driveTag) { where.push('s.id IN (SELECT site_id FROM site_tags WHERE label_ja = ? UNION SELECT site_id FROM site_tags WHERE label_en = ?)'); args.push(t, t); }
    else { where.push('EXISTS (SELECT 1 FROM site_tags t WHERE t.site_id = s.id AND (t.label_ja = ? OR t.label_en = ?))'); args.push(t, t); }
  }
  return { where, args };
}

// 画面に出す列。bulk_import は並びのほか NEW タグの抑止に画面が使うので含める。並びだけに使う列は SORT_KEYS で足りるのでここには要らない。
const COLUMNS = `s.id, s.name, s.name_ja, s.name_en, s.url, s.description_ja, s.description_en, s.favicon_path, s.favicon_v, s.thumb_path, s.thumb_lqip, s.thumb_captured_at, s.registered_at, s.bulk_import, s.source_updated_at, s.last_crawled_at, s.country_code, s.region_code, (SELECT json_group_array(json_object('ja',t.label_ja,'en',t.label_en)) FROM site_tags t WHERE t.site_id=s.id) AS tags_json, (SELECT json_group_array(c.category_id) FROM site_categories c WHERE c.site_id=s.id) AS category_ids_json, (SELECT json_group_array(json_object('cat',cm.cat,'ja',cm.text_ja,'en',cm.text_en)) FROM site_comments cm WHERE cm.site_id=s.id) AS comments_json`;
// favicon_path は列の値のまま返す（app.js が favicon_url の無いときに静的な /icons/… の値へ戻す経路で読むため。消さない）。配信 URL を favicon_url に足す（取れていなければ null）。favicon_v は favicon_url の ?v= になるので出さない。
// thumb_path（サイト固定のキー名）・thumb_captured_at は返さず、配信 URL（`?v=` に撮影時刻由来のバージョン）を thumb_url、極小プレースホルダを thumb_lqip に出す（どちらも無ければ null。画像が無いのにプレースホルダだけは出さない）。
const LQIP = /^data:image\/(webp|jpeg|png);base64,[A-Za-z0-9+/=]{1,400}$/;
// 猫コメント（#307、0047）の形。DB の行をそのまま信じず、猫は固定の 3 匹・本文（日本語）が空でない行だけに絞り、
// 猫の固定順（白猫・黒猫・よもぎ猫）に並べ直す（json_group_array の順は行の挿入順で、表示の順を保証しないため）。
// コメントが 1 件も無いサイトには comments 自体を付けない（大半のサイトは当面コメント無しで、応答を太らせない）。
const COMMENT_CATS = ['shiro', 'kuro', 'yomogi'];
const shapeComments = json => {
  let rows; try { rows = JSON.parse(json || '[]'); } catch (_) { return []; }
  if (!Array.isArray(rows)) return [];
  const byCat = new Map();
  for (const r of rows) {
    if (!r || !COMMENT_CATS.includes(r.cat) || byCat.has(r.cat)) continue;
    if (typeof r.ja !== 'string' || !r.ja.trim()) continue;
    byCat.set(r.cat, { cat: r.cat, ja: r.ja, en: typeof r.en === 'string' && r.en.trim() ? r.en : null });
  }
  return COMMENT_CATS.filter(c => byCat.has(c)).map(c => byCat.get(c));
};
const shape = ({ category_ids_json, comments_json, favicon_v, thumb_path, thumb_lqip, thumb_captured_at, _r, ...r }) => { for (const k of Object.keys(r)) if (k.startsWith('_k')) delete r[k]; const thumb_url = thumbUrl(thumb_path, thumb_captured_at); const comments = shapeComments(comments_json); return { ...r, favicon_url: faviconUrl(r.favicon_path, favicon_v), thumb_url, thumb_lqip: thumb_url && typeof thumb_lqip === 'string' && LQIP.test(thumb_lqip) ? thumb_lqip : null, category_ids: JSON.parse(category_ids_json || '[]'), ...(comments.length ? { comments } : {}) }; };

// 1 ページ分。cursor は decodeCursor の結果、offset は ?page=N（SSR・直リンクの開始位置）用でカーソルが無いときだけ使う。
// total は先頭ページ（カーソルなし）のときだけ入れる。q は cleanQuery 済み、tags は cleanTags 済みであること。
// total の出し方（読み取りが件数に比例しないように。#126 第2段）:
//   1. 末尾まで届いた（次ページなし）なら、読んだ行数から正確に分かる（追加の読み取りなし。0 ヒットも 1 回の走査で済む）
//   2. 範囲（国・区画）だけの絞り込みは集計表 scope_counts、直下が葉のカテゴリだけの絞り込みは category_counts（どちらも正確）
//   2.5. q が 3 文字以上で索引の該当が TOTAL_CAP 超（かつ他の絞り込みなし）は、数えずに上限付き。TOTAL_CAP 以下なら索引から正確に数える。絞り込み併用で該当が FTS_EXTRA_PROBE 以下なら総件数だけ索引から数える
//   3. それ以外（q・tag・葉でないカテゴリ）は TOTAL_CAP + 1 件で数えるのをやめる（単独のタグが上限を超えると分かっているときは数えもしない）。超えたら total = TOTAL_CAP、total_capped = true（画面は「1,000+」）
// 索引の経路が「索引がまだ無い・消えた・壊れている」で失敗したときのエラー（これだけ instr でやり直す）。D1 の一時エラー・本番だけで出る SQL エラー（too many terms in compound SELECT など）は握らず投げる（握ると毎回「索引で失敗 → instr」の二重実行になり気づけない）。
const FTS_ERR = /no such table|sites_fts|fts5|CORRUPT_VTAB|malformed/i;
const usesFts = p => p.qMode === 'fts' || p.qCountViaFts;
const ftsReady = async db => { try { return (await db.prepare(`SELECT ready FROM fts_state WHERE name = 'sites_fts'`).first())?.ready === 1; } catch (_) { return false; } };
export async function querySites(db, o) {
  if (o.category === RECENT_CATEGORY) o = { ...o, category: null, recent: true };
  const hasCursor = o.cursor && !o.cursor.none, pk = { cc: o.cc, region: o.region, category: o.category, tags: o.tags, q: o.q };
  const basePlan = await planFor(db, pk, !hasCursor);
  if (!usesFts(basePlan)) return runQuery(db, o, basePlan);
  const fallback = async why => { // instr の経路でやり直す（結果は同じ）。計画も instr にして覚える。
    console.error('sites_fts の経路を使えず instr でやり直す:', why instanceof Error ? why.message : why);
    const plan = { ...basePlan, qMode: 'instr', qOver: false, qCountViaFts: false };
    planCache.set(planKey(pk), { plan, at: Date.now() });
    try { return await runQuery(db, o, plan); }
    catch (e2) { if (why instanceof Error && e2 instanceof Error) e2.message += `（先に索引の経路が失敗: ${why.message}）`; throw e2; }
  };
  let res;
  try { res = await runQuery(db, o, basePlan); }
  catch (e) { if (!FTS_ERR.test(String(e?.message))) throw e; return fallback(e); }
  // 実行の「後」に ready を確かめる。作り直しは ready = 0 と delete-all を同じ文でこの順に流すので、実行が空・作りかけの索引を見ても、ここを読む前に構築が終わっていなければ ready = 0 が見える（残る窓: 実行が作りかけを見てからここを読むまでの D1 1 往復［数 ms］の間に、残りのチャンク全部と ready = 1 が終わり切る場合。最後のチャンクは秒単位なので実際上は起きない）
  // （実行の前の確認だけだと、確認と実行の間に作り直しが始まる窓で一覧が途中で切れる・0 件になる）。
  if (!await ftsReady(db)) return fallback('ready が 1 でない（作り直し中・表なし）');
  return res;
}
async function runQuery(db, o, basePlan) {
  const { cc = null, region = null, category = null, q = null, tags = [], limit = PAGE_SIZE, cursor = null, offset = 0, recent = false } = o;
  const hasCursor = cursor && !cursor.none, start = hasCursor ? 0 : offset;
  // 関連度の段を使うか: 先頭ページは計画で決め、続きのページはカーソルの形（段の値の有無）に従う（途中で計画が変わっても並びを変えない）。
  const rel = !!q && (hasCursor ? !!cursor.rel : !!basePlan.relevance);
  if (hasCursor && cursor.rel && !rel) return runQuery(db, { ...o, cursor: { vals: cursor.vals.slice(1) } }, basePlan); // 検索語の無い段つきカーソル: 今の並びの位置として読む
  const T = !rel ? 0 : hasCursor ? cursor.T : basePlan.prefixT; // 前方一致の段の長さの上限（続きのページはカーソルの値。計画のキャッシュに依らない）
  // 稀なタグの索引（IN）は、先頭ページでは件数を該当数に比例して数えられるので使う。続きのページでは該当数が TAG_IN_MAX を超えるなら使わない
  // （ページごとに該当サイトの全件を取り出し直すより、並びの索引を走査して EXISTS で確かめる方が安い。779 件のタグで全ページ合計が main の 1.4 倍だった）。
  const plan = hasCursor && basePlan.driveTag && basePlan.driveN > TAG_IN_MAX ? { ...basePlan, driveTag: null } : basePlan;
  const keys = recent ? RECENT_SORT_KEYS : SORT_KEYS;
  const { where, args } = filters({ cc, region, category, q, tags, recent }, plan);
  // 「その他」の段（段を使わないときは全体）。excl は一覧だけに足す条件（完全一致の段のサイトを除く）。総件数の where には入れない。
  const listRest = async (cur, lim, off, excl, exclArgs) => {
    const run = async (extra, extraArgs, lim2, off2, order = siteOrder(keys)) => {
      const conds = [...where, ...excl, ...extra];
      return (await db.prepare(`SELECT ${COLUMNS}, ${keyCols(keys)} FROM sites s ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''} ${order} LIMIT ? OFFSET ?`).bind(...args, ...exclArgs, ...extraArgs, lim2, off2).all()).results;
    };
    // IN（所属サイト・稀なタグの索引）で引く計画は、範囲条件を足すと SQLite が並びの索引の走査に切り替えて IN が効かなくなる。1 本の `A OR B OR C`（afterCursor）なら IN で引いたまま並べ替える。
    const inDriven = (category && plan.categoryMode === 'in') || !!plan.driveTag || plan.qMode === 'fts'; // 索引（MATCH）も IN で引く計画
    if (cur && inDriven) { const c = afterCursor(cur, keys); return run([c.sql], c.args, lim, 0); }
    if (cur) { const res = []; for (const t of cursorTerms(cur, keys)) { if (res.length >= lim) break; res.push(...await run([t.sql], t.args, lim - res.length, 0, t.order)); } return res; } // 項ごとに索引を引いて前から連結（cursorTerms）
    return run([], [], lim, off);
  };
  let results;
  if (!rel) results = await listRest(hasCursor ? cursor.vals : null, limit + 1, start, [], []);
  else {
    try { results = await listRelevance(); }
    catch (e) { if (!REL_ERR.test(String(e?.message))) throw e; console.error('site_search_keys が無いので段なしで続ける:', e.message); return runQuery(db, { ...o, cursor: hasCursor ? { vals: cursor.vals.slice(1) } : cursor }, { ...basePlan, relevance: false }); }
  }
  // 段の SQL。完全一致の段の k は候補の鍵ごとの一致を 1 サイト 1 行（小さい段の値。字面の候補は rank・同義の形は rank + 5）にまとめたもの。前方一致の段の p は長さ T 以下の前方一致の鍵（prefixSrc）を 1 サイト 1 行に。
  // loose のときは段を部分一致で絞らない（relevanceKeys の説明）。前方一致の段からは完全一致の段のサイトを除く（主キーの点引き）。
  // 「その他」からは、完全一致のサイトを主キーの点引きで、前方一致の段のサイトを「長さ T 以下の前方一致の鍵がある」の相関（site_id の索引。ほかの条件を通った行だけ、1 行あたり鍵数行）で除く。
  function tierParts(useIdx = true) {
    // 段の鍵・前方一致の語は肯定語だけから作る（除外語を入れない。#349）。絞り込み（ex）も肯定語は posQ で組み、除外の NOT 条件は loose（段を部分一致で絞らない）ときも落ちないよう別に足す。
    const posQ = queryTerms(q).join(' '), ks = relevanceKeys(posQ), litKs = relevanceLiteralKeys(posQ), pw = prefixWord(posQ), loose = ks.length > 1 || pw !== posQ, ph = ks.map(() => '?').join(', '), litPh = litKs.map(() => '?').join(', '), hi = pw + '\u{10FFFF}';
    const ex = filters({ cc, region, category, q: loose ? null : posQ, tags, recent }, { ...plan, categoryMode: 'exists', driveTag: null, qMode: 'instr' });
    for (const term of splitQuery(q).exclude) { const m = termMatch(term, false); ex.where.push(m.sql); ex.args.push(...m.args); }
    const notExact = `NOT EXISTS (SELECT 1 FROM site_search_keys x WHERE x.key IN (${ph}) AND x.site_id = s.id)`;
    // 鍵の表を引く前に、行の値だけで「その語で始まる鍵を持ちうるか」（ホスト名の先頭・www. の後・名前の先頭。鍵の作り方 0041 と同じ lower / trim）を確かめ、持ちうる行だけ site_id の索引を引く
    // （必要条件なので結果は同じ。1 文字の語でも鍵の表を引く行はその文字で始まるホスト・名前の行だけになる）。
    const Lp = [...pw].length, head = `lower(substr(s.url, instr(s.url, '://') + 3))`;
    const notPrefix = T > 0 ? { sql: `NOT (COALESCE(substr(${head}, 1, ${Lp}) = ? OR substr(${head}, 1, ${Lp + 4}) = 'www.' || ? OR substr(lower(trim(s.name)), 1, ${Lp}) = ? OR substr(lower(trim(s.name_ja)), 1, ${Lp}) = ? OR substr(lower(trim(s.name_en)), 1, ${Lp}) = ?, 0) AND EXISTS (SELECT 1 FROM site_search_keys y WHERE y.site_id = s.id AND y.key > ? AND y.key < ? AND length(y.key) <= ?))`, args: [pw, pw, pw, pw, pw, pw, hi, T] } : null;
    const exact = {
      // 段の値: 一致した鍵ごとに、字面の候補（litKs）の鍵は rank、同義の形の鍵は rank + 5 とし、サイトごとに最小を取る。
      // 字面の鍵が 1 つでもあれば値は 0〜4（その字面の rank が勝つ）、同義の形だけで一致したサイトは 5〜9 になり、字面の一致が段の中で必ず前に来る。
      sql: (sel, extra = []) => `SELECT ${sel} FROM (SELECT site_id, MIN(CASE WHEN key IN (${litPh}) THEN rank ELSE rank + 5 END) AS rank FROM site_search_keys WHERE key IN (${ph}) GROUP BY site_id) k CROSS JOIN sites s ON s.id = k.site_id${[...ex.where, ...extra].length ? ' WHERE ' + [...ex.where, ...extra].join(' AND ') : ''}`,
      args: extraArgs => [...litKs, ...ks, ...ex.args, ...extraArgs], keys: relKeys(keys), col: 'k.rank', toVals: v => v, fromSc: sc => sc,
    };
    const prefix = T > 0 && {
      sql: (sel, extra = []) => `SELECT ${sel} FROM (${prefixSrc(pw, T, useIdx)}) p CROSS JOIN sites s ON s.id = p.site_id WHERE ${[...ex.where, notExact, ...extra].join(' AND ')}`,
      args: extraArgs => [pw, hi, ...ex.args, ...ks, ...extraArgs], keys: prefixKeys(keys), col: 'p.sc', toVals: v => [v[0] - PREFIX_BASE, ...v.slice(1)], fromSc: sc => sc + PREFIX_BASE,
    };
    return { ks, loose, notExact, notPrefix, tiers: [exact, prefix || null] };
  }
  // 0042 が無い（DROP 後など）ときだけ、前方一致の段を主キーの範囲で読み直す（同じ集合）。
  async function withIdx(fn) { try { return await fn(tierParts(true)); } catch (e) { if (!NO_INDEX.test(String(e?.message))) throw e; return fn(tierParts(false)); } }
  // 総件数に足す分: loose のとき、部分一致の集合に入らない段のサイトの数（段はそれぞれ上限付きなので、読むのも鍵と段のサイトだけ）。
  // 「部分一致の集合」は同義・読み展開（#348）込みの一致で判定する（展開で集合に入る段のサイトを二重に数えないため、notHit も展開した形で作る）。
  const outsideHits = async () => {
    if (!rel || !tierParts().loose) return 0;
    const groups = queryTerms(q).map(t => termMatch(t, true)), notHit = `NOT (${groups.map(g => g.sql).join(' AND ')})`, missArgs = groups.flatMap(g => g.args);
    return withIdx(async ({ tiers }) => { let n = 0; for (const t of tiers) if (t) n += (await db.prepare(t.sql('COUNT(*) AS n', [notHit])).bind(...t.args(missArgs)).first())?.n ?? 0; return n; });
  };
  // 完全一致の段 → 前方一致の段 → その他 の順に limit + 1 行まで集める。段は鍵の索引から引き（CROSS JOIN で外側に固定）、絞り込みは 1 行ずつ確かめる形（EXISTS・instr）にする。
  // カーソルの段の値: 0〜9 = 完全一致の段（字面の一致は rank 0〜4、同義の形だけの一致は rank + 5 = 5〜9）、PREFIX_BASE 以上 = 前方一致の段（PREFIX_BASE + score）、RANK_REST = その他。D1 の文の数は段ごとに高々 2（一覧・?page=N の件数）+ その他。
  async function listRelevance() {
    const r0 = hasCursor ? cursor.vals[0] : null;
    const at = r0 === null ? 0 : r0 < RANK_REST ? 0 : r0 >= PREFIX_BASE ? 1 : 2; // 0 完全一致 / 1 前方一致 / 2 その他
    const out = [];
    let off = start;
    for (const i of [0, 1]) {
      if (i < at) continue;
      const res = await withIdx(async ({ tiers }) => {
        const t = tiers[i];
        if (!t) return { rows: [], n: 0 };
        const need = limit + 1 - out.length, c = hasCursor && i === at ? afterCursor(t.toVals(cursor.vals), t.keys) : null;
        // 並べ替えは id と段の値・並びのキーだけで行い、画面の列（タグ・カテゴリの副問い合わせを含む）は残った 1 ページ分だけで作る（並べ替える全行で作ると、段の該当数 × タグ数を読む）。
        const page = `${t.sql(`s.id AS sid, ${t.col} AS rk`, c ? [c.sql] : [])} ${siteOrder(t.keys)} LIMIT ? OFFSET ?`;
        const rows = (await db.prepare(`SELECT ${COLUMNS}, ${keyCols(keys)}, k.rk AS _r FROM (${page}) k CROSS JOIN sites s ON s.id = k.sid ORDER BY k.rk, ${siteOrder(keys).slice('ORDER BY '.length)}`).bind(...t.args(c?.args ?? []), need, off).all()).results;
        // ?page=N（offset）が段を越えたら、段の件数を引いた位置から次を読む。
        const n = !hasCursor && off > 0 && !rows.length ? (await db.prepare(t.sql('COUNT(*) AS n')).bind(...t.args([])).first())?.n ?? 0 : 0;
        return { rows: rows.map(r => ({ ...r, _r: t.fromSc(r._r) })), n };
      });
      out.push(...res.rows);
      if (out.length > limit) return out;
      off = !hasCursor && off > 0 && !res.rows.length ? Math.max(0, off - res.n) : 0;
    }
    const { ks, notExact, notPrefix } = tierParts();
    const rows = await listRest(hasCursor && at === 2 ? cursor.vals.slice(1) : null, limit + 1 - out.length, off, [notExact, ...(notPrefix ? [notPrefix.sql] : [])], [...ks, ...(notPrefix?.args ?? [])]);
    return [...out, ...rows.map(r => ({ ...r, _r: RANK_REST }))];
  }
  const more = results.length > limit, rows = results.slice(0, limit);
  const next_cursor = more ? encodeCursor([...(rel ? [rows.at(-1)._r, T] : []), ...keys.map((_, i) => rows.at(-1)[`_k${i}`] ?? null)]) : null;
  const out = { items: rows.map(shape), next_cursor };
  if (!hasCursor) {
    const plain = !category && !q && !tags?.length;
    if (!more && (start === 0 || rows.length > 0)) { out.total = start + rows.length; out.total_capped = false; }
    else if (plain && !recent) { out.total = (await db.prepare(`SELECT COALESCE((SELECT n FROM scope_counts WHERE scope = ?), 0) AS total`).bind(scopeKeyOf({ cc, region })).first())?.total ?? 0; out.total_capped = false; }
    else if (plan.categoryLeafCount !== null && !q && !tags?.length) { out.total = plan.categoryLeafCount; out.total_capped = false; }
    else if (plan.tagsOverCap && !q && !category && !cc && !region && !recent) { out.total = TOTAL_CAP; out.total_capped = true; } // 単独のタグが上限超え: 数えない
    else if (plan.qOver && !category && !cc && !region && !tags?.length && !recent) { out.total = TOTAL_CAP; out.total_capped = true; } // q だけで索引の該当が上限超え: 数えない
    else if (plan.qCountViaFts) { // 併用ありで q の該当が上限超え〜FTS_EXTRA_PROBE 以下: 一覧は instr の走査のまま、総件数だけ索引から数える
      const f2 = filters({ cc, region, category, q, tags, recent }, { ...plan, qMode: 'fts' });
      const n = ((await db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM sites s WHERE ${f2.where.join(' AND ')} LIMIT ${TOTAL_CAP + 1})`).bind(...f2.args).first())?.n ?? 0) + await outsideHits();
      out.total = Math.min(n, TOTAL_CAP); out.total_capped = n > TOTAL_CAP;
    }
    else {
      const n = ((await db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM sites s ${where.length ? 'WHERE ' + where.join(' AND ') : ''} LIMIT ${TOTAL_CAP + 1})`).bind(...args).first())?.n ?? 0) + await outsideHits(); // 段の部分一致に入らない分（relevanceKeys）
      out.total = Math.min(n, TOTAL_CAP); out.total_capped = n > TOTAL_CAP;
    }
  }
  return out;
}

// ピックアップ用: 範囲内からランダムに n 件。ピックアップは「発見」の表示なので、台帳などの一括投入（bulk_import=1）は除く。
// 読み取りが件数に比例しないよう、`ORDER BY RANDOM()`（全件を読む）をやめ、乱数の rowid を PICK_BATCHES[0] 個（足りなければ増やして引き直し）まとめて `rowid IN (…)` で引き、条件（一括投入でない・範囲内）に合う行だけを残す棄却抽選にする（#126 第2段）。
// 各 rowid は同じ確率で選ばれ、合う行だけが残るので、合う行の中で一様になる（「乱数位置の次の該当行」方式は、一括投入の塊の直後の 1 件に偏った）。足りなければ PICK_BATCHES の回数まで引き直す（引くたびに増やす）。
// 範囲内の件数が PICK_RANDOM_MAX 以下（棄却が多く、全件でも少ない）なら従来の `ORDER BY RANDOM()`。それでも n 件に足りなければ、足りない分だけ `ORDER BY RANDOM()` で補う（件数が少ないときだけ起きる）。
const PICK_BATCHES = [40, 80], PICK_RANDOM_MAX = 50; // 1 回に引く rowid の数（D1 のバインド値は 1 文 100 個まで）。合う行が少ない範囲（本番では日本の非一括は 3%）ほど引き直しが要る
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }; // Fisher-Yates
// region（例 JP-13）があれば区画内、無ければ cc（国）内、どちらも無ければ全世界。区画があるとき cc は使わない（区画は国の部分集合）。
// ORDER BY RANDOM() で引く SQL。?1 = 区画コード（region あり）または国コード（無ければ null で全世界）、除外 id は ?2〜。region があるときは region_code の等値だけ（idx_sites_region_sort を使う）。
export const randomPickSql = ({ region = null, nExclude = 0, k = 3 }) => `SELECT ${COLUMNS} FROM sites s WHERE s.bulk_import = 0 AND ${region ? 's.region_code = ?1' : '(?1 IS NULL OR s.country_code = ?1)'}${nExclude ? ` AND s.id NOT IN (${Array.from({ length: nExclude }, (_, i) => '?' + (i + 2)).join(',')})` : ''} ORDER BY RANDOM() LIMIT ${Number(k)}`;
export async function randomSites(db, cc, n = 3, region = null) {
  let scopeN = null;
  if (cc || region) { scopeN = (await db.prepare(`SELECT n FROM scope_counts WHERE scope = ?`).bind(region ?? cc).first())?.n ?? 0; if (!(scopeN > 0)) return []; }
  const byRandom = async (excludeIds, k) => (await db.prepare(randomPickSql({ region, nExclude: excludeIds.length, k })).bind(region ?? cc, ...excludeIds).all()).results;
  // 区画は全体のごく一部なので、乱数の rowid で引くと当たりが少ない。区画の索引（0026）で区画内の行だけを読んで並べ替える（区画の件数に比例。最大でも数千行）。
  // 区画のときだけ `s.region_code = ?1` を書く（`(?2 IS NULL OR …)` の形だと索引が使われず activity の索引＋一時 B-tree になった。filters() と同じ方針）。
  if (scopeN !== null && (region || scopeN <= PICK_RANDOM_MAX)) return shuffle(await byRandom([], n)).map(shape);
  const max = (await db.prepare(`SELECT MAX(rowid) AS m FROM sites`).bind().first())?.m ?? 0;
  if (!max) return [];
  // `+s.bulk_import` は、並びの索引（bulk_import が先頭）を選ばせず rowid の点引きにするため（ローカルの D1 で、付けないと非一括の全件を走査して 300 行余り読んだ）。
  const found = new Map();
  for (let round = 0; round < PICK_BATCHES.length && found.size < n; round++) {
    const rowids = Array.from({ length: PICK_BATCHES[round] }, () => Math.floor(Math.random() * max) + 1);
    const { results } = await db.prepare(`SELECT ${COLUMNS} FROM sites s WHERE s.rowid IN (${rowids.map((_, i) => '?' + (i + 2)).join(',')}) AND +s.bulk_import = 0 AND (?1 IS NULL OR s.country_code = ?1)`).bind(cc, ...rowids).all();
    for (const r of results) if (!found.has(r.id)) found.set(r.id, r);
  }
  const rows = shuffle([...found.values()]).slice(0, n);
  if (rows.length < n) rows.push(...await byRandom(rows.map(r => r.id), n - rows.length));
  return shuffle(rows).map(shape);
}

// ---- 縦フィードの「おまかせ」（mix）のサーバー側抽選（#160） ----
// それまでは feed.js が「範囲の新しい方から最大 500 件」を読んでクライアントで混ぜていたため、10 万件規模では古いサイトが永遠に出なかった。
// ここでは範囲・カテゴリ・タグ・検索語に合う母集団全体から抽選する。並びの重み（更新が新しいサイトの優遇）は feed-lib.js の order と同じ
//   （Efraimidis-Spirakis。key = u^(1/w)、w = 1 + FRESH_BOOST * 0.5^(経過日 / 半減期)）。u は seed から決まる決定論の乱数（feed-lib.js の hash32 / rngOf と同じ計算）で引くので、
//   同じ seed・同じデータなら再読み込みでも「並びを変えてもう一度」（seed を変える）でも再現する。ただし重みは現在時刻で計算するので、再現は「同じ seed・同じデータ・近い時刻」の範囲で、時間が経てば並びは変わりうる。データや時刻が変われば結果も変わる（カーソルと同じ考え方）。
// 母集団の数え方と抽選（読み取りが母集団に比例しないように）:
//   - 該当が FEED_MIX_EXACT_MAX 以下: 軽い列（id・日付）だけを id 順に全部読み、重み付き抽選で選ぶ（該当数に比例する読み取りで済む範囲）。
//   - それより多い: seed から決まる乱数 rowid の棄却抽選（randomSites と同じ流儀。rowid の点引きだけで引き、絞り込みは JS で確かめる）で候補プールを作り、プールに重み付き抽選をかける。
//     プールは一様抽出なので古いサイトも出る。重みはプールの中で効くので、母集団全体への重み付き抽選と厳密には一致しない（二段抽選）。抽選回数には上限があり、上限までに上限件数が集まらなければ集まった分だけ返す（more は母集団 > 上限 ≥ 返却数のため true に倒す）。
// bulk_import は除外しない（フィードは台帳の一括投入も含めて出すのが従来の挙動）。
export const FEED_MIX_MAX = 500; // 1 回で返す上限（feed.js の MAX_SITES と同じ）
const FEED_MIX_EXACT_MAX = 6000; // この件数以下なら母集団を軽い列で全部読む（棄却抽選は密度が低い範囲では引き直しが増え、数千件規模では全部読む方が安い。実測: JP-13 の 5,762 件は抽選経路で約 18,800 行、全読み経路で約 12,500 行〔500 件分の全列取得を含む〕）
const FEED_MIX_BATCH = 40, FEED_MIX_ROUNDS_MAX = 400; // 棄却抽選: 1 回に引く rowid 数（D1 のバインド値は 1 文 100 個まで。randomSites の PICK_BATCHES と同じ）と引き直しの上限（最大 16,000 回抽選）。最悪ケースは 400 ラウンド × 最大 3 文 ≒ 1,200 文の逐次実行で、読み取り行数は小さいが応答時間の上限はこのラウンド数が決める。密度の低い絞り込みでは上限まで回りうることを承知で置く（上限到達時は集まった分だけ返し、more は true に倒す）
const MIX_BOOST = 1.5, MIX_HALF_LIFE_DAYS = 60; // feed.js の FRESH_BOOST / FRESH_HALF_LIFE_DAYS と同じ値（変えるときは両方）
function mixHash32(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function mixRngOf(seedStr) { let a = mixHash32(String(seedStr)); return () => { a = (a + 0x6D2B79F5) | 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }
const mixUpdatedOf = s => Date.parse(s.source_updated_at || s.registered_at);
// 重み付き抽選。rows の並び順に乱数を割り当てるので、呼び出し側は決定的な並び（id 順・抽選順）で渡すこと。
export function mixOrder(rows, seed, now = Date.now()) {
  const rnd = mixRngOf(seed);
  return rows.map(s => {
    const upd = mixUpdatedOf(s), days = Math.max(0, (now - (upd || 0)) / 86400000), fresh = Number.isFinite(upd) ? Math.pow(.5, days / MIX_HALF_LIFE_DAYS) : 0;
    return { s, key: Math.pow(rnd(), 1 / (1 + MIX_BOOST * fresh)) };
  }).sort((a, b) => b.key - a.key || (a.s.id < b.s.id ? -1 : 1)).map(x => x.s);
}
// o: { cc, region, category（RECENT_CATEGORY 可）, tags, q, seed, limit }。戻り値 { items, total（数えられたときだけ。それ以外は null）, more, sampled }。
export async function feedMix(db, o) {
  const recent = o.category === RECENT_CATEGORY, category = recent ? null : (o.category ?? null);
  const { cc = null, region = null, tags = [], q = null, seed, limit = FEED_MIX_MAX } = o;
  const plan = await planQuery(db, { cc, region, category, tags, q });
  const { where, args } = filters({ cc, region, category, q, tags, recent }, plan);
  const cond = where.length ? 'WHERE ' + where.join(' AND ') : '';
  // 該当件数: 絞り込みが範囲だけなら集計表（scope_counts）から。条件があるときは上限付きで数える（数える読み取りも上限で止める）。
  let total = null;
  if (!category && !recent && !q && !tags.length) total = (await db.prepare(`SELECT n FROM scope_counts WHERE scope = ?`).bind(scopeKeyOf({ cc, region })).first())?.n ?? 0;
  else total = (await db.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM sites s ${cond} LIMIT ${FEED_MIX_EXACT_MAX + 1})`).bind(...args).first())?.n ?? 0;
  const exact = total !== null && total <= FEED_MIX_EXACT_MAX;
  let chosen, sampled = false;
  if (exact) {
    const rows = (await db.prepare(`SELECT s.id, s.source_updated_at, s.registered_at FROM sites s ${cond} ORDER BY s.id`).bind(...args).all()).results;
    total = rows.length;
    chosen = mixOrder(rows, seed).slice(0, limit);
  } else {
    sampled = true;
    const max = (await db.prepare(`SELECT MAX(rowid) AS m FROM sites`).bind().first())?.m ?? 0;
    if (!max) return { items: [], total: 0, more: false, sampled };
    // 棄却抽選の 1 回は rowid の点引きだけにする（絞り込みを SQL に足すと、計画器が範囲・カテゴリの索引走査に切り替えて 1 回で数千行読む。実測: JP-13 で 230 回 × 約 5,500 行）。
    // 絞り込みは filters() と同じ意味を JS で確かめる: 範囲は行の列、カテゴリ・タグは主キー（site_id 先頭）の点引き、検索語は instr と同じ部分文字列＋同義・読み展開（#348。synonymForms で filters と同じ形に広げる。FTS 経路でも最終結果は instr と一致させる決まりなので同じ）。
    const rnd = mixRngOf(seed + ':draw'), pool = new Map();
    const incTerms = q ? queryTerms(q) : [], excTerms = q ? splitQuery(q).exclude : [];
    const nowMs = Date.now(); // 時刻は 1 回だけ取る（文・候補ごとにずれると、SQL 側の recent 境界と食い違う）
    const recentFrom = recent ? nowMs - RECENT_DAYS * 86400000 : null;
    for (let round = 0; round < FEED_MIX_ROUNDS_MAX && pool.size < limit; round++) {
      const rowids = Array.from({ length: FEED_MIX_BATCH }, () => Math.floor(rnd() * max) + 1);
      const rows = (await db.prepare(`SELECT s.id, s.source_updated_at, s.registered_at, s.country_code, s.region_code, s.bulk_import${q ? ', s.search_text' : ''} FROM sites s WHERE s.rowid IN (${rowids.map((_, i) => '?' + (i + 1)).join(',')})`).bind(...rowids).all()).results;
      const cand = rows.filter(r =>
        (region ? r.region_code === region : !cc || r.country_code === cc)
        && (!recent || (r.bulk_import === 0 && (t => Number.isFinite(t) && t > recentFrom && t <= nowMs)(Date.parse(r.registered_at))))
        && incTerms.every(t => synonymForms(t).some(f => (r.search_text || '').includes(f))) && excTerms.every(t => synonymForms(t).every(f => !(r.search_text || '').includes(f))));
      if (cand.length && category) {
        const ids = cand.map(r => r.id), hit = new Set((await db.prepare(`SELECT site_id FROM site_categories WHERE category_id = ? AND site_id IN (${ids.map((_, i) => '?' + (i + 2)).join(',')})`).bind(category, ...ids).all()).results.map(r => r.site_id));
        for (let i = cand.length - 1; i >= 0; i--) if (!hit.has(cand[i].id)) cand.splice(i, 1);
      }
      if (cand.length && tags.length) {
        const ids = cand.map(r => r.id), tagRows = (await db.prepare(`SELECT site_id, label_ja, label_en FROM site_tags WHERE site_id IN (${ids.map((_, i) => '?' + (i + 1)).join(',')})`).bind(...ids).all()).results;
        const bySite = new Map(); for (const t of tagRows) { if (!bySite.has(t.site_id)) bySite.set(t.site_id, new Set()); bySite.get(t.site_id).add(t.label_ja); bySite.get(t.site_id).add(t.label_en); }
        for (let i = cand.length - 1; i >= 0; i--) { const have = bySite.get(cand[i].id); if (!have || !tags.every(t => have.has(t))) cand.splice(i, 1); }
      }
      for (const r of cand) if (!pool.has(r.id)) pool.set(r.id, r);
    }
    // プールの挿入順は D1 の行順（保証されない）に依存するので、mixOrder の前に id 順へ整列して決定的にする（同じ seed・同じデータで同じ並び）
    chosen = mixOrder([...pool.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0), seed).slice(0, limit);
  }
  if (!chosen.length) return { items: [], total, more: false, sampled };
  const full = [];
  for (let i = 0; i < chosen.length; i += 90) { const part = chosen.slice(i, i + 90); full.push(...(await db.prepare(`SELECT ${COLUMNS} FROM sites s WHERE s.id IN (${part.map((_, j) => '?' + (j + 1)).join(',')})`).bind(...part.map(r => r.id)).all()).results); } // バインド上限 100 に分ける
  const byId = new Map(full.map(r => [r.id, r]));
  const items = chosen.map(r => byId.get(r.id)).filter(Boolean).map(shape);
  // more: 正確に数えられたときは total と比べる。抽選のときは母集団 > EXACT_MAX ≥ limit ≥ 返却数なので、返却し切れていない分が常にある（ラウンド上限で集め切れなかった場合も、母集団が残っている側に倒す）。
  return { items, total: exact ? total : null, more: exact ? total > items.length : true, sampled };
}
