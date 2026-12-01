"""robots.txt の解釈(RFC 9309 / Google と同じ照合)。urllib.robotparser の置き換え(#304)。

urllib.robotparser は規則のパスを urlparse -> urlunparse で正規化するため、`Disallow: /?`(クエリ付き URL の拒否)が `Disallow: /`
(全面拒否)に化ける。さらに `*` と `$` を解さず、最初に一致した規則を採る(最長一致でない)。ここでは:

- グループ: 連続する `User-agent:` 行とそれに続く規則。自分のトークン(大小無視。UA の `/` より前)に一致するグループを全部合わせて使い、
  一つも無ければ `*` のグループ。グループの名前も `/` より前だけを比べる(完全一致。部分一致では他のボット向けの規則を拾ってしまう)。
- 照合: パス + (クエリがあれば `?` + クエリ) に対して、`Allow` / `Disallow` の前方一致(`*` は任意の文字列、末尾の `$` は終端)。
  一致した規則のうち最も長いものが勝ち、同じ長さなら Allow。空の `Disallow:` は規則なし。`/robots.txt` 自体は常に許可。
- 比較は両側をパーセントエンコードの正規形(非 ASCII と空白をエンコード、%xx は大文字)にそろえてから行う。
- `Crawl-delay` は一致したグループの値(数値でなければ無視)。

使い方は旧来と同じ: `p = RobotsTxt(); p.parse(lines); p.can_fetch(ua, url); p.crawl_delay(ua)`。
"""
import re
import urllib.parse

_ENC = re.compile(r'%[0-9a-fA-F]{2}')
SAFE = "/?=&;:@!$'()*+,-._~%"


def _norm(s):
    """パーセントエンコードの正規形。既存の %xx は大文字にそろえ、それ以外の非 ASCII・空白はエンコードする。"""
    s = urllib.parse.quote(s, safe=SAFE)
    return _ENC.sub(lambda m: m.group(0).upper(), s)


def _compile(pattern):
    """規則のパス -> 正規表現(先頭からの一致)。`*` は任意、末尾の `$` は終端。"""
    anchored = pattern.endswith('$')
    if anchored:
        pattern = pattern[:-1]
    body = '.*'.join(re.escape(part) for part in _norm(pattern).split('*'))
    return re.compile(body + ('$' if anchored else ''), re.S)


class _Group:
    def __init__(self):
        self.agents = []
        self.rules = []      # (allow, pattern, regex)
        self.delay = None


class RobotsTxt:
    def __init__(self):
        self.groups = []

    def parse(self, lines):
        self.groups = []
        cur, in_agents = None, False
        for raw in lines:
            line = raw.split('#', 1)[0].strip()
            if ':' not in line:
                continue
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
            in_agents = False
            if key in ('allow', 'disallow'):
                if not val:
                    continue  # 空の Disallow は「規則なし」(空の Allow も同じく意味を持たない)
                cur.rules.append((key == 'allow', val, _compile(val)))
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
            for allow, pattern, rx in g.rules:
                if rx.match(target):
                    cand = (len(pattern), allow)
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
