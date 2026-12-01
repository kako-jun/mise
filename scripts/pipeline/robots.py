"""robots.txt の解釈(RFC 9309 / Google と同じ照合)。urllib.robotparser の置き換え(#304)。

urllib.robotparser は規則のパスを urlparse -> urlunparse で正規化するため、`Disallow: /?`(クエリ付き URL の拒否)が `Disallow: /`
(全面拒否)に化ける。さらに `*` と `$` を解さず、最初に一致した規則を採る(最長一致でない)。ここでは:

- グループ: 連続する `User-agent:` 行とそれに続く規則(間に `Sitemap` や `Crawl-delay` があっても並びは続く。迷う形は拒否側に倒す。BOM は除く)。自分のトークン(大小無視。UA の `/` より前)に一致するグループを全部合わせて使い、
  一つも無ければ `*` のグループ。グループの名前も `/` より前だけを比べる(完全一致。部分一致では他のボット向けの規則を拾ってしまう)。
- 照合: パス + (クエリがあれば `?` + クエリ) に対して、`Allow` / `Disallow` の前方一致(`*` は任意の文字列、末尾の `$` は終端)。
  一致した規則のうち最も長いものが勝ち、同じ長さなら Allow。空の `Disallow:` は規則なし。`/robots.txt` 自体は常に許可。
- 比較は両側をパーセントエンコードの正規形(非 ASCII と空白をエンコード、非予約文字の %xx は文字に戻し、他は大文字)にそろえてから行う。
- `*` の照合は部分文字列を順に探すだけで、後戻りしない(相手が書く規則で止まらない)。
- `Crawl-delay` は一致したグループの値(数値でなければ無視)。

使い方は旧来と同じ: `p = RobotsTxt(); p.parse(lines); p.can_fetch(ua, url); p.crawl_delay(ua)`。
"""
import re
import urllib.parse

_ENC = re.compile(r'%[0-9a-fA-F]{2}')
_STARS = re.compile(r'\*+')
SAFE = "/?=&;:@!$'()*+,-._~%"
UNRESERVED = frozenset('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~')


def _escape(m):
    """非予約文字の %xx は文字に戻し(RFC 3986: 同じ URL)、それ以外は大文字の %XX にそろえる。"""
    ch = chr(int(m.group(0)[1:], 16))
    return ch if ch in UNRESERVED else m.group(0).upper()


def _norm(s):
    """パーセントエンコードの正規形。非 ASCII・空白はエンコードし、既存の %xx は _escape でそろえる。"""
    return _ENC.sub(_escape, urllib.parse.quote(s, safe=SAFE))


def _compile(pattern):
    """規則のパス -> (`*` で分けた部分の列, 末尾 `$` の有無)。連続する `*` は 1 つと同じ。"""
    anchored = pattern.endswith('$')
    if anchored:
        pattern = pattern[:-1]
    return _STARS.sub('*', _norm(pattern)).split('*'), anchored


def _match(compiled, target):
    """先頭からの一致。各部分を順に最も左で探すだけで、戻らない(正規表現の `.*` の連なりは指数的な後戻りになる)。"""
    parts, anchored = compiled
    if not target.startswith(parts[0]):
        return False
    if len(parts) == 1:
        return not anchored or len(target) == len(parts[0])
    pos = len(parts[0])
    for part in parts[1:-1]:
        i = target.find(part, pos)
        if i < 0:
            return False
        pos = i + len(part)
    if anchored:   # 最後の部分は末尾に置く
        return len(target) - len(parts[-1]) >= pos and target.endswith(parts[-1])
    return target.find(parts[-1], pos) >= 0


class _Group:
    def __init__(self):
        self.agents = []
        self.rules = []      # (allow, length, compiled)
        self.delay = None


class RobotsTxt:
    def __init__(self):
        self.groups = []

    def parse(self, lines):
        self.groups = []
        cur, in_agents = None, False
        for raw in lines:
            line = raw.replace('\ufeff', '').split('#', 1)[0].strip()   # BOM があると先頭の User-agent を読み落とす
            if ':' not in line:
                m = re.match(r'(user-?agent|allow|disallow)\s+(\S.*)$', line, re.I)   # コロン忘れも規則として読む
                if not m:
                    continue
                line = m.group(1) + ':' + m.group(2)
            key, _, val = line.partition(':')
            key, val = key.strip().lower(), val.strip()
            if key in ('user-agent', 'useragent'):
                if not in_agents:
                    cur = _Group()
                    self.groups.append(cur)
                    in_agents = True
                cur.agents.append(val.split('/')[0].strip().lower())
                continue
            if cur is None:
                continue      # 規則が User-agent より前にある: どのグループにも属さない(RFC 9309)
            if key in ('allow', 'disallow'):
                in_agents = False   # User-agent の並びを終えるのは規則だけ。Sitemap や Crawl-delay が間にあっても同じグループ(拒否側に倒れる)
                if not val:
                    continue  # 空の Disallow は「規則なし」(空の Allow も同じく意味を持たない)
                cur.rules.append((key == 'allow', len(_STARS.sub('*', val)), _compile(val)))
            elif key == 'crawl-delay':
                try:
                    cur.delay = float(val)
                except ValueError:
                    pass
        return self

    def _groups_for(self, useragent):
        token = (useragent or '').split('/')[0].strip().lower()
        mine = [g for g in self.groups if token and token in g.agents]
        if mine:
            return mine
        return [g for g in self.groups if '*' in g.agents]

    def can_fetch(self, useragent, url):
        parts = urllib.parse.urlsplit(url)
        path = parts.path or '/'
        if path == '/robots.txt':
            return True
        target = _norm(path + ('?' + parts.query if parts.query else ''))
        best = None    # (length, allow)
        for g in self._groups_for(useragent):
            for allow, length, compiled in g.rules:
                if _match(compiled, target):
                    cand = (length, allow)
                    if best is None or cand > best:
                        best = cand
        return True if best is None else best[1]

    def crawl_delay(self, useragent):
        for g in self._groups_for(useragent):
            if g.delay is not None:
                return g.delay
        return None


def parse(lines):
    return RobotsTxt().parse(lines)
