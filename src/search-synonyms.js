// 検索の同義・読み展開の辞書（#348）。検索語（空白区切り 1 語）がこの辞書の形と全体一致したときだけ、
// その語は「同じグループの形のどれかを含む」ことと等価に扱う（クエリ側の展開。search_text・索引・migration は変えない）。
// 部分一致とは別の軸: 語の一部が辞書に当たっても展開しない（例: 「猫カフェ」は「猫」のグループでは展開されない）。
//
// 辞書の出典と作り方（根拠）:
//   - 語彙は、タグ付けで実際に使っている同義の正本 data/tag-synonyms.csv のグループから採る（mise の実データ＝タグ語彙）。
//     広い一般辞書は採らない（kako-jun の決定: よく使う語の小さな手作り辞書から始める）。
//   - 検索語は空白区切りの 1 語なので、空白を含む形（video game・hot spring・art museum・photo book）はキーにできないため除く。
//     そのため英語の相方が空白入りだけの「美術館」のグループは採らない。
//   - gaming は賭博の意味もあるため「ゲーム」のグループに採らない（タグ付けより検索の等価は厳しく取る）。
//   - 形はすべて正規化済み（normalizeSearch を通した形: NFKC + 小文字化 + ひらがな→カタカナ寄せ）で書く。
//     例: 「ねこ」「いぬ」「お寺」は正規化で「ネコ」「イヌ」「オ寺」になるので、辞書には寄せた後の形だけを置く。
// 照合に使う形は、グループ内で「他の形の部分文字列になっている形」を落とした最小集合にする:
//   部分一致（instr）では短い形が長い形の該当をすべて含む（cat は cats にも当たる）ので、長い形は照合に要らない。
//   ただしキーとしては全形を引けるようにする（cats と打っても同じグループに届く）。
// 辞書を直すときは tests/search-synonyms.test.mjs の整合テスト（正規化済み・重複なし・最小集合の固定）も見ること。
export const SEARCH_SYNONYM_GROUPS = [
  ['猫', 'ネコ', 'cat', 'cats'],
  ['犬', 'イヌ', 'dog', 'dogs'],
  ['動画', '映像', 'ビデオ', 'video', 'videos'],
  ['音楽', 'ミュージック', 'music'],
  ['写真', 'フォト', 'フォトグラフ', 'photo', 'photos', 'photograph', 'photographs', 'photography'],
  ['イラスト', 'イラストレーション', 'illustration', 'illustrations'],
  ['漫画', 'マンガ', 'コミック', 'comic', 'comics', 'manga'],
  ['ゲーム', 'テレビゲーム', 'game', 'games'],
  ['本', '書籍', 'book', 'books'],
  ['図書館', 'library', 'libraries'],
  ['博物館', 'museum', 'museums'],
  ['学校', 'school', 'schools'],
  ['大学', 'university', 'universities'],
  ['病院', 'hospital', 'hospitals'],
  ['旅行', 'トラベル', 'travel', 'travelling', 'traveling'],
  ['レシピ', 'recipe', 'recipes'],
  ['ブログ', 'blog', 'blogs'],
  ['ニュース', 'news'],
  ['天気', 'weather'],
  ['地図', 'マップ', 'map', 'maps'],
  ['プログラミング', 'programming'],
  ['デザイン', 'design'],
  ['建築', 'architecture'],
  ['歴史', 'history'],
  ['科学', 'サイエンス', 'science'],
  ['数学', 'mathematics', 'math', 'maths'],
  ['教育', 'エデュケーション', 'education'],
  ['自然', 'ネイチャー', 'nature'],
  ['環境', 'environment'],
  ['スポーツ', 'sport', 'sports'],
  ['野球', 'ベースボール', 'baseball'],
  ['農業', 'agriculture', 'farming'],
  ['温泉', 'onsen'],
  ['神社', 'shrine', 'shrines'],
  ['寺院', 'オ寺', 'temple', 'temples'],
  ['アート', 'art', 'arts'],
  ['工芸', 'クラフト', 'craft', 'crafts', 'handicraft', 'handicrafts'],
  ['写真集', 'photobook', 'photobooks'],
];
// 照合用の最小集合: グループ内の他の形を部分文字列として含む形は落とす（含む側は含まれる側の該当をすべて含むため）。
const minimalForms = g => g.filter(f => !g.some(o => o !== f && f.includes(o)));
const BY_FORM = new Map();
for (const g of SEARCH_SYNONYM_GROUPS) { const m = minimalForms(g); for (const f of g) BY_FORM.set(f, m); }
// 語（cleanQuery・splitQuery を通した正規化済みの 1 語）→ 照合に使う形の配列。辞書に無い語はその語自身だけ（従来どおり）。
// 戻り値が 2 つ以上なら「展開する語」。呼び出し側はこの配列のどれかを含むことを一致条件にする。
export const synonymForms = term => BY_FORM.get(term) ?? [term];
