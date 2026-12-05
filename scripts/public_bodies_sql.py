#!/usr/bin/env python3
"""台帳(ledger.csv)から D1 投入用 migration を生成する(Issue #37 第2段)。台帳が正本で、SQL は派生物。LLM・ネットワークは使わない。

  # 初回: active の全団体を投入
  uv run python3 scripts/public_bodies_sql.py > migrations/0015_public_bodies.sql
  # 以降の追従: 適用済みの時点の台帳(git show <commit>:data/public-bodies/ledger.csv > /tmp/old.csv)との差分だけを出す
  uv run python3 scripts/public_bodies_sql.py --since /tmp/old.csv > migrations/00NN_public_bodies_update.sql

投入する範囲: status=active の都道府県・市・町・村・特別区・国の機関・独立行政法人。政令市の行政区は市サイトの配下で
出典の裏付けも弱いため既定では投入しない(--include-wards で含める。掲載単位は Issue #37 で要判断)。
適用済みの migration は書き換えない。台帳が変わったら --since で新しい migration を足す。
  新設 -> INSERT / 廃止・合併・要確認へ降格(active でなくなった) -> 掲載から DELETE / 名称・URL の変更 -> UPDATE /
  種別の変更(町->市など) -> UPDATE(紹介文も種別に依存する部分がある)に加え、種別の葉カテゴリと種別タグを付け替える
  (旧葉・旧タグを当該サイト分だけ DELETE してから child_sql と同じ流儀で INSERT OR IGNORE。再適用しても結果は変わらない)。
id は台帳の団体コードから決まる(pb-<コード>)。ホスト(www. 除去・小文字)+パスが既に別の掲載サイトにある団体は INSERT しない(重複掲載しない)。
その既存サイトには種別の葉カテゴリ(--since。初回の 0015 は旧カテゴリ政府機関。0021 で葉へ移した #114)だけを追加する(カテゴリは多重所属できる)。
"""
import argparse, csv, pathlib, re, sys
from public_bodies_common import clean_url

ROOT = pathlib.Path(__file__).resolve().parent.parent / 'data' / 'public-bodies'
CATEGORY = 'government-government-agencies'  # 初回(0015)が付けた旧カテゴリ。0021(#114)で消えたので、--since の差分では下の LEAF を使う
# 差分 migration で付ける葉(#114 第1段の「行政・公的機関 > 種別」。正本は data/categories.csv)
LEAF = {'都道府県': 'prefectures', '市': 'cities', '特別区': 'special-wards', '町': 'towns', '村': 'villages',
        '国の機関': 'national-agencies', '独立行政法人': 'independent-agencies', '行政区': 'cities'}
LOCAL = ('都道府県', '市', '町', '村', '特別区')
NATIONAL = ('国の機関', '独立行政法人')
TYPE_EN = {'都道府県': 'Prefecture', '市': 'City', '町': 'Town', '村': 'Village', '特別区': 'Special ward', '行政区': 'Ward',
           '国の機関': 'National government', '独立行政法人': 'Incorporated administrative agency'}

def q(s):
    return "'" + s.replace("'", "''") + "'"

def norm(u):
    """重複判定キー: 小文字化・scheme 除去・'www.' 除去・index系/末尾スラッシュ除去。SQL の NORM_SQL と同じ変換にする。"""
    return clean_url(u).lower().replace('https://', '').replace('http://', '').replace('www.', '').rstrip('/')

def norm_sql(col):
    return f"rtrim(replace(replace(replace(lower({col}),'https://',''),'http://',''),'www.',''),'/')"

def site_id(code):
    return 'pb-' + code.replace(':', '-')

def load(path):
    return list(csv.DictReader(open(path, encoding='utf-8')))

def listed(rows, include_wards):
    types = LOCAL + NATIONAL + (('行政区',) if include_wards else ())
    return {r['code']: r for r in rows if r['status'] == 'active' and r['type'] in types}

def pref_en(rows):
    """都道府県名 -> 英語名(台帳の都道府県行から)。"""
    return {r['name_ja']: r['name_en'] for r in rows if r['type'] == '都道府県' and r['name_en']}

def describe(r, pen):
    """紹介文(定型。ページの内容は読んでいない)。(日本語, 英語 or None)"""
    if r['type'] in NATIONAL:
        kind = '国の機関' if r['type'] == '国の機関' else '独立行政法人'
        return f'{kind}「{r["name_ja"]}」の公式サイト。', None
    place = r['name_ja'] if r['type'] == '都道府県' else r['prefecture'] + r['name_ja']
    ja = f'{place}の公式サイト。'
    en = None
    if r['name_en']:
        en = f'Official website of {r["name_en"]}' + ('' if r['type'] == '都道府県' or not pen.get(r['prefecture']) else f', {pen[r["prefecture"]]}') + ', Japan.'
    return ja, en

def tags(r, pen):
    out = [(r['type'], TYPE_EN[r['type']])]
    if r['prefecture'] and r['type'] != '都道府県': out.append((r['prefecture'], pen.get(r['prefecture'])))
    return out

def region(r):
    return 'JP-' + r['code'][:2] if re.fullmatch(r'\d{6}', r['code']) and 1 <= int(r['code'][:2]) <= 47 else None

def confirmed_at(r):
    """registered_at: 台帳の sources にある出典確認日の最新(YYYY-MM-DD)。投入時刻ではなく、出典で確認した日。"""
    days = re.findall(r'@(\d{4}-\d{2}-\d{2})', r['sources'])
    return (max(days) if days else '1970-01-01') + 'T00:00:00Z'

def insert_sql(r, pen):
    ja, en = describe(r, pen)
    reg = region(r)
    cols = "id,url,name,description_ja,description_en,country_code,registered_at,bulk_import" + (",region_code" if reg else "")
    vals = f"{q(site_id(r['code']))},{q(r['url'])},{q(r['name_ja'])},{q(ja)},{q(en) if en else 'NULL'},'JP',{q(confirmed_at(r))},1" + (f",{q(reg)}" if reg else "")
    # URL が既にあるサイトと重複する場合は何も入れない(後続の category/tag は id で結合するので空振りになる)
    return f"INSERT INTO sites ({cols}) SELECT {vals} WHERE NOT EXISTS (SELECT 1 FROM sites WHERE {norm_sql('url')}={q(norm(r['url']))});"

def child_sql(rs, pen, leaf=False):
    """カテゴリとタグ。投入された id にだけ付くよう sites と結合する。leaf=True は種別ごとの葉(0021 以降)、False は初回の旧カテゴリ。"""
    out = []
    # カテゴリは URL の正規化キーで付ける: 新規に入れた行と、すでに別 id で掲載されている同じサイト(例: 国立国会図書館)の両方に付く
    by = {}
    for r in rs: by.setdefault(LEAF[r['type']] if leaf else CATEGORY, []).append(r)
    for cat, grp in by.items():
        for i in range(0, len(grp), 150):
            keys = ','.join(q(norm(r['url'])) for r in grp[i:i + 150])
            out.append(f"INSERT OR IGNORE INTO site_categories (site_id,category_id) SELECT id,{q(cat)} FROM sites WHERE {norm_sql('url')} IN ({keys});")
    for i in range(0, len(rs), 100):
        vals = ','.join(f"({q(site_id(r['code']))},{q(ja)},{q(en) if en else 'NULL'})" for r in rs[i:i + 100] for ja, en in tags(r, pen))
        out.append(f"INSERT OR IGNORE INTO site_tags (site_id,label_ja,label_en) SELECT v.a,v.b,v.c FROM (SELECT column1 AS a,column2 AS b,column3 AS c FROM (VALUES {vals})) v WHERE v.a IN (SELECT id FROM sites);")
    return out

def generate(rows, old_rows=None, include_wards=False):
    pen = pref_en(rows)
    new = listed(rows, include_wards)
    old = listed(old_rows, include_wards) if old_rows is not None else {}
    added = [new[c] for c in sorted(new) if c not in old]
    removed = [old[c] for c in sorted(old) if c not in new]
    # 種別だけの変更も changed に含める: 紹介文(describe)が種別に依存する部分(国の機関・独立行政法人など)があるため
    # UPDATE が要り、名称・URL変更と同時に起きても UPDATE が二重に出ないようにする。葉とタグの付け替えは下の type_changed で別に出す
    changed = [new[c] for c in sorted(new) if c in old and (new[c]['name_ja'], new[c]['url'], new[c]['type']) != (old[c]['name_ja'], old[c]['url'], old[c]['type'])]
    type_changed = [(old[c], new[c]) for c in sorted(new) if c in old and new[c]['type'] != old[c]['type']]
    # ヘッダの「名称・URL変更」の件数は type を除いた従来の条件で数え直す: changed は UPDATE の要否用に
    # 種別のみの変更も含むので、そのまま数えると種別変更と二重計上になる(#121)
    renamed = [new[c] for c in sorted(new) if c in old and (new[c]['name_ja'], new[c]['url']) != (old[c]['name_ja'], old[c]['url'])]
    out = ['-- 官公庁・自治体の公式サイト(Issue #37)。data/public-bodies/ledger.csv から scripts/public_bodies_sql.py が生成した派生物。手で編集しない。',
           '-- 根拠は台帳の sources 列(独立した2出典以上の一致)。紹介文は定型で、トップページの内容は読んでいない。last_crawled_at・source_updated_at は未設定。',
           '-- registered_at は出典の確認日。bulk_import=1 は一括投入の印で、直近登録の集計・ACTIVITY・NEW タグ・既定の並びの先頭から外す(ALTER は初回のみ)。',
           f'-- 新設/追加 {len(added)} 件' + (f' / 掲載から外す {len(removed)} 件 / 名称・URL変更 {len(renamed)} 件' if old_rows is not None else '') + (f' / 種別変更 {len(type_changed)} 件' if type_changed else '') + '。']
    if old_rows is None: out.append("ALTER TABLE sites ADD COLUMN bulk_import INTEGER NOT NULL DEFAULT 0 CHECK (bulk_import IN (0, 1));")
    for r in added: out.append(insert_sql(r, pen))
    if added: out += child_sql(added, pen, leaf=old_rows is not None)
    for r in changed:
        ja, en = describe(r, pen)
        out.append(f"UPDATE sites SET url={q(r['url'])},name={q(r['name_ja'])},description_ja={q(ja)},description_en={q(en) if en else 'NULL'} WHERE id={q(site_id(r['code']))};")
    # 種別変更: 旧種別の葉とタグを当該サイト分だけ消してから、新種別を child_sql と同じ流儀(URL 正規化キー・INSERT OR IGNORE)で付ける。
    # UPDATE の後に出すので、カテゴリ付けは変更後の URL で結合する。DELETE が先・INSERT OR IGNORE なので再適用しても同じ結果(冪等)
    # 葉の DELETE も付けるときと同じ URL 正規化キーで引く: 重複掲載で pb-<コード> の行が無く別 id の既存サイトに
    # 旧葉が付いている場合、id 指定では届かず新旧両方の葉が残る(#121)
    for o, r in type_changed:
        i = q(site_id(r['code']))
        out.append(f"DELETE FROM site_categories WHERE category_id={q(LEAF[o['type']])} AND site_id IN (SELECT id FROM sites WHERE {norm_sql('url')}={q(norm(r['url']))});")
        # タグの DELETE は「旧タグ集合にあって新タグ集合に無いもの」全部: 都道府県タグは種別でも決まる
        # (都道府県行・国の機関・独立行政法人には付けない)ので、種別タグだけ消すと都道府県タグが残る(#121)
        new_tag_names = {ja for ja, _ in tags(r, pen)}
        for ja, _ in tags(o, pen):
            if ja in new_tag_names: continue
            # DELETE の条件は label_ja のみにする: 差集合の判定は label_ja 基準なのに label_en(新台帳の pen で
            # 計算した値)を条件に含めると、都道府県の英語名が同じ差分で変わった場合に DB 内の旧タグと食い違って
            # 消し漏れる。site_tags の主キーは (site_id, label_ja)(migrations/0007)なので、label_ja だけでも
            # 対象が広がることはない(#121)
            out.append(f"DELETE FROM site_tags WHERE site_id={i} AND label_ja={q(ja)};")
        out += child_sql([r], pen, leaf=True)
    for r in removed:
        i = q(site_id(r['code']))
        out += [f"DELETE FROM site_tags WHERE site_id={i};", f"DELETE FROM site_categories WHERE site_id={i};", f"DELETE FROM sites WHERE id={i};"]
    return '\n'.join(out) + '\n'

def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--ledger', default=str(ROOT / 'ledger.csv'))
    ap.add_argument('--since', help='適用済みの時点の台帳 CSV。指定すると差分だけを出す')
    ap.add_argument('--include-wards', action='store_true', help='政令市の行政区も含める')
    a = ap.parse_args()
    sys.stdout.write(generate(load(a.ledger), load(a.since) if a.since else None, a.include_wards))

if __name__ == '__main__': main()
