"""取得しない段(オンライン補強パイプライン A')(#305): robots 拒否・HTTP 403 でページを取得しなかった 'blocked' 行に、
対象ページを取らずに名前と説明の材料を付け、判定段が読める 'fetched' の形にして渡す。

方針(#305):
- 拒否されたページは取得しない。User-Agent の偽装もしない。拒否されたオリジンの favicon・サムネイルも取らない
  (掲載段が material_source のある行のメディアジョブを 'excluded' にする。publish_stage 参照)。
- 材料は (1) Wikidata(公式サイト URL の一致。日英のラベルと説明。CC0)だけを実装する。
  (2) リンク元ページのリンク文字と周辺の文章は、現在の保存先が無い(発見は source / source_detail に
  発見元しか残しておらず、リンク文字は保存していない)ため収集基盤から作る話になり、この段では扱わない。
  (3) LLM の知識は「広く知られたサービス」の線引きが決められないため使わない。
  材料が無ければ内容を推測で作らず、理由を notes の接頭辞 'nofetch_hold=<理由>' に残して 'blocked' のまま保留する。
- HTTP 403 の行も同じ経路に入れる。根拠: 取得段で robots 拒否と同じ 'blocked' に振り分けられており、
  decisions.md の #306 の行が「robots 拒否と 403 の扱いは #305」と一体で委ねている。403 はサーバー側の
  取得拒否であり、ページを取らずに済ませる理由は robots 拒否と同じ。
- 説明の出所は url_candidates.material_source に記録する(migration 0045。例 'wikidata:Q866')。
  判定段の書き込みはこの列に触れないので、再処理や訂正でも通常の取得行と区別できる。
- 審査は従来どおり: この段は材料を title / description / text_head に置いて 'fetched' にするだけで、
  スパム・成人向けの判定は判定段(LLM + approve_policy)、ブロックリスト・取り下げ申請のガードは掲載段が担う。
  知名度・規模で対象を絞らない(identity_key の機械順)。

状態遷移(url_progress.state): blocked -> fetched(材料が付いた行)。材料が無い行は blocked のまま(notes に保留理由)。
claim は状態を変えず updated_at の比較交換で行う('blocked' のまま。判定段の 'reviewing' とは衝突しない)。
Wikidata への問い合わせは対象サイトへの取得ではない(公開データの参照)。対象オリジンへは一切リクエストしない。
ローカルファイル・キャッシュは作らない(メモリのみ)。Wikidata 取得は引数 wikidata= で差し替え可能(テスト用)。
"""
import datetime
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'pipeline'))
import fetcher
from hostnames import host_key, normalize_host

TARGET_REASONS = ('robots', 'http_403')   # fetch_stage.classify が 'blocked' に付ける理由のうち、この経路の対象
TITLE_MAX = 300                            # 取得経路(features.py)と同じ上限
DESCRIPTION_MAX = 500                      # 取得経路(features.py)と同じ上限
TEXT_HEAD_MAX = 300                        # fetch_stage と同じ上限
HOLD_PREFIX = 'nofetch_hold='
WDQS_ENDPOINT = 'https://query.wikidata.org/sparql'
WDQS_TIMEOUT = 60                          # discover_wikidata と同じ(WDQS のサーバー側も 60 秒)
WDQS_INTERVAL = 5.0                        # ネットワークに出る呼び出しの最小間隔(秒)。discover_wikidata の作法に合わせる
WDQS_PAGE_SIZE = 50                        # 1 ページの行数。ORDER BY(選択変数全体)で全順序にし、OFFSET で全ページをたどる
WDQS_MAX_PAGES = 20                        # ページングの上限(50 x 20 = 1,000 行)。超えたら「材料なし」にせず LookupError で次回に回す
FMT = '%Y-%m-%d %H:%M:%S'


def _utcnow():
    return datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)


def host_of(url):
    """候補 URL のホスト。P856 側と同じ normalize_host を通す(小文字化・末尾ドット除去・ポート除去)。
    片側だけ正規化すると 'example.jp.' やポート付きの候補が一致せず永久保留になる。不正なホストは ''。"""
    try:
        return normalize_host(urllib.parse.urlsplit(url).hostname) or ''
    except ValueError:
        return ''


# ------------------------------------------------------------------ Wikidata(材料 1)
class WikidataAbort(Exception):
    """429/503 など、これ以上叩いてはいけないとき(discover_wikidata.WdqsAbort と同じ扱い)。"""


def build_query(host, limit=WDQS_PAGE_SIZE, offset=0):
    """公式サイト(P856)の URL にホスト文字列を含む項目と、日英のラベル・説明を取る。
    ホストの一致そのものは文字列の含有では決めず、結果の URL を Python 側で正規化して突き合わせる(parse_results)。
    決定的で漏れのない取得のため、discover_wikidata と同じ作法で ORDER BY + LIMIT/OFFSET のページングにする。
    ORDER BY は選択変数全体(?item ?url ?label_ja ?label_en ?desc_ja ?desc_en)にかける: (?item, ?url) だけでは、
    同じ項目・同じ URL でラベル/説明の有無だけが違う行(OPTIONAL の組み合わせ)が同点になり、同点行の並びは
    WDQS の実装依存でページ境界を跨ぐと重複・欠落がありうる。選択変数全体で全順序にすれば、残る同点は
    全変数が等しい完全な重複行だけになり、それは parse_results の統合で区別が付かないので欠落しても材料は変わらない。
    LIMIT だけの打ち切りは、返る集合が不定で枠から漏れた行が「材料なし(永久保留)」になるため使わない。"""
    needle = host.replace('\\', '\\\\').replace('"', '\\"')
    return ('SELECT ?item ?url ?label_ja ?label_en ?desc_ja ?desc_en WHERE { ?item wdt:P856 ?url . '
            f'FILTER(CONTAINS(LCASE(STR(?url)), "{needle}")) '
            "OPTIONAL { ?item rdfs:label ?label_ja . FILTER(LANG(?label_ja) = 'ja') } "
            "OPTIONAL { ?item rdfs:label ?label_en . FILTER(LANG(?label_en) = 'en') } "
            "OPTIONAL { ?item schema:description ?desc_ja . FILTER(LANG(?desc_ja) = 'ja') } "
            "OPTIONAL { ?item schema:description ?desc_en . FILTER(LANG(?desc_en) = 'en') } } "
            f'ORDER BY ?item ?url ?label_ja ?label_en ?desc_ja ?desc_en LIMIT {int(limit)} OFFSET {int(offset)}')


def _qid(item_uri):
    m = re.search(r'/(Q[1-9]\d*)$', item_uri or '')
    return m.group(1) if m else None


def parse_results(data, host):
    """SPARQL JSON -> 材料 dict または None。P856 の URL を正規化し、ホストキー(host_key)が対象と一致する項目だけが材料。
    複数一致したら、日英のラベルと説明がそろっているものを優先し、最後は QID の数値順で決める(機械的な順序。知名度は見ない)。"""
    want = host_key(host) if host else None
    if not want:
        return None
    cands = {}
    for b in (data.get('results') or {}).get('bindings') or []:
        url = (b.get('url') or {}).get('value', '')
        try:
            h = normalize_host(urllib.parse.urlsplit(url).hostname)
        except ValueError:
            h = None
        qid = _qid((b.get('item') or {}).get('value', ''))
        if not h or not qid or host_key(h) != want:
            continue
        row = cands.setdefault(qid, {'qid': qid})
        for src, dst in (('label_ja', 'label_ja'), ('label_en', 'label_en'), ('desc_ja', 'description_ja'), ('desc_en', 'description_en')):
            v = (b.get(src) or {}).get('value')
            if v and not row.get(dst):
                row[dst] = v
    if not cands:
        return None

    def rank(r):
        return (-bool(r.get('label_ja') and r.get('description_ja')), -bool(r.get('label_en') and r.get('description_en')),
                -bool(r.get('label_ja') or r.get('label_en')), int(r['qid'][1:]))

    return sorted(cands.values(), key=rank)[0]


class Wikidata:
    """WDQS への問い合わせ(直列・間隔・UA は discover_wikidata の作法と同じ。キャッシュファイルは作らない)。"""

    def __init__(self, http_get=None, sleep=time.sleep, clock=time.monotonic, interval=WDQS_INTERVAL):
        self.http_get = http_get or self._urllib_get
        self.sleep, self.clock, self.interval = sleep, clock, interval
        self.last = None

    @staticmethod
    def _urllib_get(url):
        req = urllib.request.Request(url, headers={'User-Agent': fetcher.USER_AGENT, 'Accept': 'application/sparql-results+json'})
        try:
            with urllib.request.urlopen(req, timeout=WDQS_TIMEOUT) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()[:2000]

    def _fetch_page(self, host, offset):
        """1 ページ分の SPARQL JSON を返す。429/503 は WikidataAbort、その他の失敗は LookupError(discover_wikidata と同じ扱い)。"""
        if self.last is not None:
            wait = self.interval - (self.clock() - self.last)
            if wait > 0:
                self.sleep(wait)
        q = WDQS_ENDPOINT + '?' + urllib.parse.urlencode({'query': build_query(host, WDQS_PAGE_SIZE, offset), 'format': 'json'})
        try:
            status, body = self.http_get(q)
        finally:
            self.last = self.clock()
        if status in (429, 503):
            raise WikidataAbort(f'WDQS {status}')
        if status != 200:
            raise LookupError(f'WDQS http_{status}')
        try:
            return json.loads(body)
        except ValueError:
            raise LookupError('WDQS bad_json') from None

    def lookup(self, host, url=None):
        """ホストの公式サイトである Wikidata 項目 -> 材料 dict | None。失敗は例外(呼び出し側が保留・停止を決める)。
        全ページをたどってから突き合わせる: 途中のページで一致が無くても「材料なし」とは決めない。
        ページングの上限(WDQS_MAX_PAGES)に達したら、材料の有無が確定していないので LookupError にし、
        呼び出し側が保留印を付けず次回に回す(一時的な混雑を恒久的な掲載漏れにしない)。"""
        bindings = []
        for page in range(WDQS_MAX_PAGES):
            data = self._fetch_page(host, page * WDQS_PAGE_SIZE)
            got = (data.get('results') or {}).get('bindings') or []
            bindings += got
            if len(got) < WDQS_PAGE_SIZE:      # 最後のページ(SPARQL の行数 < LIMIT)
                return parse_results({'results': {'bindings': bindings}}, host)
        raise LookupError(f'WDQS too_many_results (>{WDQS_MAX_PAGES * WDQS_PAGE_SIZE} rows for one host)')


def build_material(wd):
    """材料 dict -> (title, description, text_head, lang, material_source) または None(ラベルが無ければ名前を作れない)。"""
    if not wd:
        return None
    title = (wd.get('label_ja') or wd.get('label_en') or '').strip()[:TITLE_MAX]
    if not title:
        return None
    description = ((wd.get('description_ja') or wd.get('description_en') or '').strip() or None)
    if description:
        description = description[:DESCRIPTION_MAX]
    head = '\n'.join(x for x in (title, (wd.get('description_ja') or '').strip(), (wd.get('description_en') or '').strip()) if x)
    lang = 'ja' if (wd.get('label_ja') or wd.get('description_ja')) else 'en'
    return title, description, head[:TEXT_HEAD_MAX], lang, f"wikidata:{wd['qid']}"


# ------------------------------------------------------------------ 行の選択・claim・書き込み
def select_rows(client, limit):
    """対象: 'blocked' かつ理由が robots / http_403、未判定、材料未記録、保留の印が無い行。identity_key の機械順。"""
    return client.query(
        "SELECT p.identity_key, p.url, p.updated_at, c.reject_reason, c.notes FROM url_progress p "
        "JOIN url_candidates c ON c.identity_key=p.identity_key "
        "WHERE p.state='blocked' AND c.reject_reason IN (?,?) AND (c.review_state IS NULL OR c.review_state='') "
        "AND c.material_source IS NULL AND COALESCE(c.notes,'') NOT LIKE ? ORDER BY p.identity_key LIMIT ?",
        [TARGET_REASONS[0], TARGET_REASONS[1], HOLD_PREFIX + '%', int(limit)])


def claim(client, rows, now):
    """状態は 'blocked' のまま、updated_at の比較交換で claim する。勝った行だけ返す(fetch_stage.claim と同じ作法)。"""
    mine, stamp = [], now.strftime(FMT)
    for r in rows:
        got = client.query("UPDATE url_progress SET updated_at=? WHERE identity_key=? AND state='blocked' AND updated_at=? RETURNING identity_key",
                           [stamp, r['identity_key'], r['updated_at']])
        if got:
            r['claimed_at'] = stamp
            mine.append(r)
    return mine


def material_statements(row, mat):
    """材料が付いた行: 候補に材料を書き、url_progress と url_candidates の両方を 'fetched' にする(claim の条件つき)。"""
    title, description, text_head, lang, source = mat
    k, at = row['identity_key'], row['claimed_at']
    guard = "WHERE identity_key=? AND EXISTS (SELECT 1 FROM url_progress WHERE identity_key=? AND state='blocked' AND updated_at=?)"
    return [("UPDATE url_candidates SET title=?, description=?, text_head=?, lang=?, material_source=?, reject_reason=NULL, "
             "state='fetched', updated_at=datetime('now') " + guard, [title, description, text_head, lang, source, k, k, at]),
            ("UPDATE url_progress SET state='fetched', reason_code=NULL, reason_text=NULL, updated_at=datetime('now') WHERE identity_key=? AND state='blocked' AND updated_at=?",
             [k, at])]


def hold_statements(row, reason):
    """材料が無い行: 保留理由を notes の接頭辞に残し、'blocked' のままにする(claim の条件つき)。推測で内容は作らない。"""
    old = (row.get('notes') or '').strip()
    note = f"{HOLD_PREFIX}{reason}" + (f"; {old}" if old and not old.startswith(HOLD_PREFIX) else '')
    k, at = row['identity_key'], row['claimed_at']
    return [("UPDATE url_candidates SET notes=?, updated_at=datetime('now') WHERE identity_key=? "
             "AND EXISTS (SELECT 1 FROM url_progress WHERE identity_key=? AND state='blocked' AND updated_at=?)",
             [note[:300], k, k, at]),
            ("UPDATE url_progress SET updated_at=datetime('now') WHERE identity_key=? AND state='blocked' AND updated_at=?", [k, at])]


def run(client, *, limit, apply, log=print, wikidata=None, now=_utcnow, heartbeat=None):
    """取得しない段の 1 回分。戻り: 件数の dict。apply=False は選択のみ(問い合わせも書き込みもしない)。"""
    rows = select_rows(client, limit)
    stats = {'selected': len(rows), 'moved': 0, 'held': 0, 'lookup_failed': 0, 'verify_failed': 0, 'lost_claim': 0, 'stopped': None, 'dry_run': not apply}
    if not apply:
        log(f'nofetch dry-run: {len(rows)} 件が対象(問い合わせ・書き込みなし)')
        return stats
    wikidata = wikidata or Wikidata().lookup
    for group_start in range(0, len(rows), 5):
        if heartbeat:
            heartbeat()   # raises when the runner lost its lease
        for r in rows[group_start:group_start + 5]:
            # claim は処理の直前に 1 行ずつ行う(グループ一括 claim だと、中断時に未処理行の updated_at だけが進んでしまう)
            mine = claim(client, [r], now())
            if not mine:
                stats['lost_claim'] += 1   # 他の処理が先に触った行。selected と各カウンタの差分でなく名前で残す(他段の流儀)
                continue
            r = mine[0]
            host = host_of(r['url'])
            try:
                wd = wikidata(host, r['url'])
            except WikidataAbort as e:
                stats['stopped'] = str(e)
                log(f'nofetch: Wikidata が中断を要求({e})。残りは次回')
                log('nofetch stage: ' + ', '.join(f'{k}={v}' for k, v in sorted(stats.items())))
                return stats
            except Exception as e:   # 一時的な失敗: 印を付けず次回また試す(行を宙に浮かせない)
                stats['lookup_failed'] += 1
                log(f"nofetch: lookup of {r['identity_key']} failed ({type(e).__name__})")
                continue
            mat = build_material(wd)
            stmts = material_statements(r, mat) if mat else hold_statements(r, 'no_material' if wd is None else 'wikidata_no_label')
            client.batch(stmts)
            back = client.query("SELECT p.state AS pstate, c.material_source, c.notes FROM url_progress p "
                                "JOIN url_candidates c ON c.identity_key=p.identity_key WHERE p.identity_key=?", [r['identity_key']])
            b = back[0] if back else {}
            if mat and b.get('pstate') == 'fetched' and b.get('material_source') == mat[4]:
                stats['moved'] += 1
            elif not mat and b.get('pstate') == 'blocked' and (b.get('notes') or '').startswith(HOLD_PREFIX):
                stats['held'] += 1
            else:
                stats['verify_failed'] += 1
                log(f"nofetch: verify failed: {r['identity_key']} got {dict(b)}")
    log('nofetch stage: ' + ', '.join(f'{k}={v}' for k, v in sorted(stats.items())))
    return stats
