"""取り下げ・除外でサイトの画像(ファビコン+サムネイル)をまとめて消す統合経路と、R2 の孤児キーの軽い点検(Issue #163 残件)。手元で実行する。

これまで取り下げ時は `scripts/favicon/favicon.py delete` と `scripts/thumbnail/thumbnail.py delete` を別々に実行し、
D1 の画像列の NULL 化も人が別々にそろえる必要があった。このスクリプトは 1 本で次の順序を扱う。

  remove  手順はこの順: ① D1 の画像列を NULL にする SQL を出す(このスクリプトは D1 へ書かない。人が確認して適用する)
          → ② 両方の R2 オブジェクト(icon/<k>.webp と thumb/<k>.webp)を消す。
          キーはサイト固定(<k> = sha256(site_id) 先頭 32 桁)なので、他サイトの参照確認は要らない(それが固定キー化の目的)。
          既定は dry-run(計画の表示だけ)。実際に消すのは --apply のときだけ(R2 は --store r2)。
          R2 の --apply は、① の SQL を D1 へ適用済みである確認 --d1-done が無いと実行しない(各ツールの delete と同じ。
          D1 が先、R2 が後。逆だと一覧が一瞬 404 になる)。本番 R2 は --r2-remote を明示したときだけ(無ければ wrangler の --local 模擬)。
          台帳(var/favicons.sqlite / var/thumbnails.sqlite)が手元にあれば、各ツールの delete_sites に台帳専用の
          ダミー保存先を渡して「除外にして内容ハッシュを空にする」台帳側の処理もそちらへ寄せる(実データの削除はこのスクリプトが済ませている)。
  inspect R2 の icon/・thumb/ 配下のキーのうち、D1 に存在しないサイトのものを報告するだけの軽い点検。**何も消さない**(--apply 自体が無い)。
          「存在するサイト」は運営者が渡す読み取り専用の入力(--sites。D1 のダンプ JSON / JSONL / 1 行 1 id のテキスト)で判定する。
          あるキーは、そのサイトのサイト固定キーか、sites.favicon_path / sites.thumb_path の値がそのまま指すキー(旧形式の安全側)なら「想定内」。
          キーの一覧は保存先(store)から取る: ローカルはディレクトリ走査、R2 は lister(下の WranglerLister)。
          手元で完結させたいとき・一覧の取得手段が別にあるときは --keys(1 行 1 キーのテキスト、またはキーの JSON)で一覧そのものを渡せる。

保存先の削除は各ツールの保存先クラスを再利用する: ファビコンは favicon.R2Store / favicon.LocalDirStore、
サムネイルは thumbnail.R2Store(どちらも runner 差し替え可)。サイト固定キーの計算も favicon.site_key / favicon.site_name /
thumbnail.thumb_name を使う(このスクリプトでは再実装しない)。
一方、R2 のキー一覧(list)は既存ツールに手段が無い(wrangler r2 object には get/put/delete しかなく、rekey.py も台帳から
旧キーを数えるだけで R2 を一覧しない)ため、このスクリプトにだけ WranglerLister を足す。lister は差し替え可能で、
テストは偽の lister / 偽の保存先 / ローカルディレクトリで完結する。

実行: uv run python3 scripts/requests/remove_images.py remove --site <id> [--out f.sql] [--apply [--store local --store-dir <dir>] | --apply --store r2 --d1-done [--r2-remote]]
      uv run python3 scripts/requests/remove_images.py inspect --sites sites.json [--keys keys.txt | --store local --store-dir var/media | --store r2 [--r2-remote]]
      (--d1-done は --store r2 の --apply のときだけ必須。--store local の --apply には要らない)
"""
import argparse
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts' / 'favicon'))
sys.path.insert(0, str(ROOT / 'scripts' / 'thumbnail'))
import favicon  # noqa: E402  (site_key / site_name / R2Store / LocalDirStore / delete_sites を共用)
import thumbnail  # noqa: E402  (thumb_name / R2Store / delete_sites を共用)

R2_BUCKET = favicon.R2_BUCKET   # 'mise-media'(wrangler.jsonc の r2_buckets と同じ)
PREFIXES = ('icon/', 'thumb/')   # 点検・削除の対象はこの 2 接頭辞だけ


# ---- D1 向け SQL(このスクリプトは D1 へ書かない。出して人が適用する) ----

def null_sql(site_ids):
    """手順 ①: sites の画像列を全部 NULL にする冪等な UPDATE を、サイトごとに 1 文ずつ出す。
    favicon 側(favicon_path / favicon_v)とサムネイル側(thumb_path / thumb_lqip / thumb_captured_at)を 1 文にまとめる。
    すでに全部 NULL の行は書かない(何度流しても安全)。"""
    lines = []
    for sid in site_ids:
        q = favicon._q(sid)
        lines.append(
            'UPDATE sites SET favicon_path=NULL, favicon_v=NULL, thumb_path=NULL, thumb_lqip=NULL, thumb_captured_at=NULL '
            f'WHERE id={q} AND (favicon_path IS NOT NULL OR favicon_v IS NOT NULL OR thumb_path IS NOT NULL '
            'OR thumb_lqip IS NOT NULL OR thumb_captured_at IS NOT NULL);')
    return '\n'.join(lines) + ('\n' if lines else '')


def site_keys(site_id):
    """手順 ② で消すキー(フルキー)。サイト固定キーなのでサイト ID だけで決まる。"""
    return [f'icon/{favicon.site_name(site_id)}', f'thumb/{thumbnail.thumb_name(site_id)}']


# ---- 保存先(差し替え可能。delete(full_key) と list(prefix)) ----

class LocalImageStore:
    """ローカルのディレクトリ(<root>/icon/... と <root>/thumb/...)。テスト・模擬用。label は各ツールの台帳の印の名前。"""
    label = 'local'

    def __init__(self, root):
        self.root = Path(root)

    def delete(self, key):
        # 接頭辞だけでは不十分: 'icon/../secret.txt' は接頭辞を満たしたまま保存先ルートの外を指す。
        # 区切り要素に '' / '.' / '..' を含むキーも弾く(正規のキーは icon/<名前>.webp の形だけ)。
        if not key.startswith(PREFIXES) or any(p in ('', '.', '..') for p in key.split('/')):
            raise ValueError(f'対象外のキー: {key}')
        f = self.root / key
        if f.is_file():
            f.unlink(); return True
        return False

    def list(self, prefix):
        # delete と同じ traversal 対策: 接頭辞を満たしたままルートの外を指す接頭辞('../' や 'icon/../' 等)を弾く。
        # 末尾の '/' が作る空要素だけは正常なので除いてから、区切り要素に '' / '.' / '..' を含むものを拒む。
        parts = prefix.split('/')
        if prefix.endswith('/'):
            parts = parts[:-1]
        if not prefix.startswith(PREFIXES) or any(p in ('', '.', '..') for p in parts):
            raise ValueError(f'対象外の接頭辞: {prefix}')
        d = self.root / prefix.rstrip('/')
        if not d.is_dir():
            return []
        return sorted(prefix + p.name for p in d.iterdir() if p.is_file())


class WranglerLister:
    """R2 のキー一覧を取る役(既存ツールに無いのでこのスクリプトにだけ足す)。

    実体は `runner(args) -> (終了コード, 標準出力)` で差し替える。既定の runner は `npx wrangler r2 object list
    <bucket>/<prefix> ...` を呼び、出力行からキーらしい行だけ拾う形にしてあるが、wrangler の版によっては
    object の一覧サブコマンド自体が無い。その場合は終了コード非 0 で OSError にする(黙って「孤児なし」にしない)。
    subprocess のエラー(タイムアウト等。OSError の仲間ではない)も OSError に直して投げる。
    手元で完結させる・別手段(S3 互換 API 等)で一覧が取れる場合は、--keys で一覧そのものを渡すか lister を差し替える。

    残る前提(正直な留保): 一覧のパースは「1 行に裸のキーが 1 本」という、想定した wrangler の出力形式に依存する。
    実際の形式が違えば、孤児でないキーを孤児と報告したり(誤検出)、キーを見落としたりしうる。
    形式に確信が持てないときは --keys で一覧そのものを渡すか、ローカルの保存先で点検するほうが確実。"""
    def __init__(self, bucket=R2_BUCKET, remote=False, runner=None, cwd=None):
        self.bucket = bucket; self.remote = remote; self.cwd = cwd or ROOT
        self.runner = runner or self._run

    def _run(self, args):
        import shutil
        try:
            p = subprocess.run([shutil.which('npx') or 'npx', 'wrangler'] + args,
                               cwd=self.cwd, capture_output=True, text=True, timeout=300)
        except subprocess.SubprocessError as e:   # TimeoutExpired 等は OSError ではないので、契約どおり OSError に直す
            raise OSError(f'wrangler の実行に失敗: {type(e).__name__}') from e
        return p.returncode, p.stdout

    def __call__(self, prefix):
        flag = '--remote' if self.remote else '--local'
        try:
            rc, out = self.runner(['r2', 'object', 'list', f'{self.bucket}/{prefix}', flag])
        except subprocess.SubprocessError as e:   # 差し替えた runner が subprocess エラーを投げた場合も同じ契約にする
            raise OSError(f'wrangler の実行に失敗: {type(e).__name__}') from e
        if rc != 0:
            raise OSError(f'wrangler r2 object list が失敗(終了コード {rc})。この wrangler では一覧が取れない場合は --keys で一覧を渡す')
        return [ln.strip() for ln in out.splitlines() if ln.strip().startswith(prefix)]


class R2ImageStore:
    """R2 の保存先。削除は各ツールの R2Store(favicon / thumbnail。runner 差し替え可)に寄せ、一覧だけ WranglerLister が担う。"""
    def __init__(self, remote=False, runner=None, lister=None):
        self.remote = remote
        self.label = 'r2-remote' if remote else 'r2-local'
        self.icon_store = favicon.R2Store(remote=remote, runner=runner)
        self.thumb_store = thumbnail.R2Store(remote=remote, runner=runner)
        self.lister = lister if lister is not None else WranglerLister(remote=remote)

    def delete(self, key):
        prefix, _, name = key.partition('/')
        if prefix == 'icon':
            return self.icon_store.delete(name)
        if prefix == 'thumb':
            return self.thumb_store.delete(name)
        raise ValueError(f'対象外のキー: {key}')

    def list(self, prefix):
        return list(self.lister(prefix))


class _LedgerOnlyStore:
    """台帳側の処理(delete_sites)だけを借りるためのダミー保存先。実データはこのスクリプトが消し済みなので delete は何もしない。"""
    def __init__(self, label):
        self.label = label

    def delete(self, name):
        return True


def _dedupe(ids):
    """重複を除く(順序は保つ)。"""
    return list(dict.fromkeys(ids))


# ---- remove ----

def remove_images(store, site_ids, apply=False, log=print):
    """手順 ②: 各サイトの icon/thumb の 2 本を保存先から消す。戻り: (処理した件数, 失敗したキーのリスト)。
    処理した件数には、保存先に無くて delete が False を返したキーも含む(無いものを消すのは冪等な成功扱い。
    そのため件数の表示名は deleted ではなく deleted_or_absent)。
    dry-run では計画だけ出して何も消さない。1 本の失敗で全体は止めないのは OSError のときだけ
    (残りは消し、失敗は呼び出し側が終了コードで示す)。OSError 以外の例外はそのまま伝播して全体を止める。"""
    n = 0; failed = []
    for sid in site_ids:
        for key in site_keys(sid):
            log(f'{"delete" if apply else "[dry-run] delete"}\t{sid}\t{store.label}:{key}')
            if not apply:
                continue
            try:
                store.delete(key); n += 1
            except OSError as e:
                failed.append(key); log(f'{sid}\tdelete_failed\t{key}\t{type(e).__name__}')
    return n, failed


def mark_ledgers_excluded(site_ids, store_label, favicon_db=None, thumbnail_db=None, log=print):
    """手元に台帳があれば、各ツールの delete_sites(台帳専用ダミー保存先つき)で台帳側も除外にする。
    台帳が無いサイト・台帳ファイル自体が無い場合は何もしない(オンライン経路は台帳を持たないため。失敗にはしない)。戻り: 処理した台帳の数。"""
    done = 0
    done_kinds = []
    jobs = ((favicon_db, favicon, 'favicon'), (thumbnail_db, thumbnail, 'thumbnail'))
    # 実際に処理する台帳(ファイルがあるもの)だけを先に確定させる。失敗時に「まだ試していない台帳」を
    # 正確に数えるため(先行する台帳が失敗すると後段は未試行で、それもやり直しが要る)。
    present = [(path, mod, kind) for path, mod, kind in jobs if path and Path(path).is_file()]
    for i, (path, mod, kind) in enumerate(present):
        db = None
        try:
            db = mod.connect(path)
            quiet = lambda *a: None  # noqa: E731  台帳側の行は remove 本体のログと重複するので出さない
            mod.delete_sites(db, _LedgerOnlyStore(store_label), list(site_ids), apply=True, log=quiet)
            done += 1
            done_kinds.append(kind)
            log(f'ledger\t{kind}\t{path}')
        except Exception as e:
            # 例外の型はそのまま伝播させつつ、どの台帳で・どこまで進んで失敗したかを呼び出し側へ運ぶ
            # (台帳は favicon → thumbnail の順なので、先行する台帳の失敗では後段は未試行で、そちらもやり直しが要る。
            # ledger_redo_kinds = 失敗した台帳 + まだ試していない台帳(存在するものだけ)。済んだ分は含めない)。
            e.ledger_kind = kind
            e.ledger_path = str(path)
            e.ledger_done_kinds = list(done_kinds)
            e.ledger_redo_kinds = [k for _, _, k in present[i:]]
            raise
        finally:
            if db is not None:
                db.close()
    return done


def plan_text(site_ids, sql):
    """dry-run / 実行前に対象へ見せる計画全体(手順 ① の SQL → 手順 ② のキーの順)。"""
    out = ['手順 1/2: D1 の画像列を NULL にする SQL(このスクリプトは D1 へ書かない。内容を確認して人が適用する)']
    out.append(sql.rstrip('\n'))
    out.append('手順 2/2: R2 から消すキー(サイト固定キー。他サイトの参照確認は要らない)')
    for sid in site_ids:
        for key in site_keys(sid):
            out.append(f'  {sid}\t{key}')
    return '\n'.join(out) + '\n'


# ---- inspect(報告のみ。消す経路は無い) ----

def load_site_rows(path, log=None):
    """運営者が渡す「存在するサイト」の入力を読む。戻り: 行のリスト(dict。id / favicon_path / thumb_path を持ちうる)。
    形式: wrangler d1 execute --json の出力([{results:[...]}] / {results:[...]} / 行の配列)、JSONL(1 行 1 オブジェクト)、
    1 行 1 id のテキスト。rekey.py の D1 スナップショットの読み方と同じ流儀。
    id の無い行・壊れた行は読み飛ばすが、黙って捨てずに読み飛ばした件数を log に出す
    (入力が壊れていて行が 0 件になったのに「全キーが孤児」と誤読する事故を防ぐため)。"""
    text = Path(path).read_text(encoding='utf-8')
    rows = []
    dropped = 0
    stripped = text.strip()
    if stripped.startswith(('[', '{')):
        try:
            data = json.loads(stripped)
        except ValueError:
            data = None
        if data is not None:
            if isinstance(data, dict):
                data = [data]
            for part in data if isinstance(data, list) else []:
                if isinstance(part, dict) and isinstance(part.get('results'), list):
                    for r in part['results']:
                        if isinstance(r, dict) and r.get('id'):
                            rows.append(r)
                        else:
                            dropped += 1
                elif isinstance(part, dict) and part.get('id'):
                    rows.append(part)
                elif isinstance(part, str) and part:
                    rows.append({'id': part})
                else:
                    dropped += 1
            if log is not None:
                log(f'load_sites\t読み込み {len(rows)} 件 / 読み飛ばし {dropped} 件')
            return rows
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        if line.startswith('{'):
            try:
                r = json.loads(line)
            except ValueError:
                dropped += 1
                continue
            if isinstance(r, dict) and r.get('id'):
                rows.append(r)
            else:
                dropped += 1
        else:
            sid = line.split(',')[0].strip()   # CSV の先頭列も id として受ける
            if sid:
                rows.append({'id': sid})
            else:
                dropped += 1
    if log is not None:
        log(f'load_sites\t読み込み {len(rows)} 件 / 読み飛ばし {dropped} 件')
    return rows


def load_keys(path):
    """--keys の一覧を読む。1 行 1 キーのテキスト、またはキーの JSON(文字列の配列 / {key|name|Key} の配列)。"""
    text = Path(path).read_text(encoding='utf-8')
    stripped = text.strip()
    if stripped.startswith('['):
        try:
            data = json.loads(stripped)
        except ValueError:
            data = None
        if isinstance(data, list):
            out = []
            for item in data:
                if isinstance(item, str):
                    out.append(item)
                elif isinstance(item, dict):
                    k = item.get('key') or item.get('name') or item.get('Key')
                    if k:
                        out.append(k)
            return out
    return [ln.strip() for ln in text.splitlines() if ln.strip()]


def expected_keys(rows):
    """想定内のキーの集合: 各サイトのサイト固定キー + favicon_path / thumb_path の値が指すキー(旧形式の安全側)。
    D1 の値はファイル名だけ(<k>.webp / 旧 <hash>.webp)なので、接頭辞を付けてフルキーにする。すでに / を含む値はそのまま使う。"""
    out = set()
    for r in rows:
        sid = r.get('id')
        if sid:
            out.update(site_keys(sid))
        for col, prefix in (('favicon_path', 'icon/'), ('thumb_path', 'thumb/')):
            v = r.get(col)
            if v:
                v = str(v).strip()
                out.add(v if '/' in v else prefix + v)
    return out


def find_orphans(actual_keys, rows):
    """保存先にあるキーのうち、想定内でないもの(icon/・thumb/ 配下だけを見る)。戻り: 並べ替えたリスト。"""
    exp = expected_keys(rows)
    return sorted({k for k in actual_keys if k.startswith(PREFIXES) and k not in exp})


def inspect(store_or_keys, rows, log=print):
    """点検の本体。store_or_keys は保存先(delete/list を持つ)か、キーのリストそのもの(テスト・--keys 用)。
    戻り: 孤児キーのリスト。**消す処理はここにも呼び出し側にも無い**。"""
    if isinstance(store_or_keys, (list, tuple, set)):
        actual = list(store_or_keys)
    else:
        actual = []
        for prefix in PREFIXES:
            actual += store_or_keys.list(prefix)
    orphans = find_orphans(actual, rows)
    log(f'inspect\tキー {len(set(actual))} 件 / サイト {len(rows)} 件 / 孤児 {len(orphans)} 件')
    for k in orphans:
        log(f'orphan\t{k}')
    return orphans


# ---- CLI ----

def make_store(a):
    if a.store == 'local':
        return LocalImageStore(a.store_dir)
    return R2ImageStore(remote=a.r2_remote)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    p = sub.add_parser('remove', help='取り下げ・除外: 手順 ① D1 の画像列 NULL の SQL を出し、手順 ② icon/thumb の両方を保存先から消す(--apply が無ければ計画だけ)')
    p.add_argument('--site', action='append', required=True, help='サイト id(複数回指定可)')
    p.add_argument('--out', help='手順 ① の SQL の出力先ファイル(無ければ標準出力の計画に含める)')
    p.add_argument('--apply', action='store_true', help='実際に保存先から消す(既定は dry-run)')
    p.add_argument('--store', choices=['local', 'r2'], default='r2', help='保存先(既定 r2。local は --store-dir のディレクトリ)')
    p.add_argument('--store-dir', default=str(ROOT / 'var' / 'media'), help='--store local のルート(icon/ と thumb/ を含む)')
    p.add_argument('--r2-remote', action='store_true', help='--store r2 で本番/リモートの R2 から消す(明示したときだけ。無ければ wrangler の --local 模擬)')
    p.add_argument('--d1-done', action='store_true', help='手順 ① の SQL を D1 へ適用済みであることの確認(--store r2 の --apply に必須。D1 が先、R2 が後)')
    p.add_argument('--favicon-db', default=str(favicon.DEFAULT_DB), help='ファビコンの台帳(あれば --apply で除外にする)')
    p.add_argument('--thumbnail-db', default=str(thumbnail.DEFAULT_DB), help='サムネイルの台帳(あれば --apply で除外にする)')
    p = sub.add_parser('inspect', help='R2 の icon/・thumb/ のうち D1 に存在しないサイトのキーを報告する(報告のみ。何も消さない)')
    p.add_argument('--sites', required=True, help='存在するサイトの入力(読み取り専用): D1 ダンプの JSON / JSONL / 1 行 1 id のテキスト')
    p.add_argument('--keys', help='キーの一覧そのものを渡す(1 行 1 キー、またはキーの JSON)。指定時は保存先へ問い合わせない')
    p.add_argument('--store', choices=['local', 'r2'], default='local', help='キーの一覧の取得先(既定 local)')
    p.add_argument('--store-dir', default=str(ROOT / 'var' / 'media'), help='--store local のルート(icon/ と thumb/ を含む)')
    p.add_argument('--r2-remote', action='store_true', help='--store r2 で本番/リモートの R2 を見る(明示したときだけ)')
    p.add_argument('--out', help='報告の出力先ファイル(無ければ標準出力)')
    a = ap.parse_args(argv)

    if a.cmd == 'remove':
        ids = _dedupe(a.site)
        if a.apply and a.store == 'r2' and not a.d1_done:
            print('R2 から消す前に、手順 ① の SQL(下の計画)を D1 へ適用する。済んでいたら --d1-done を付けて再実行する(D1 が先、R2 が後)', file=sys.stderr)
            sys.stdout.write(plan_text(ids, null_sql(ids)))
            return 2
        sql = null_sql(ids)
        if a.out:
            Path(a.out).write_text(sql, encoding='utf-8')
            print(f'wrote {a.out} (手順 1/2 の SQL {len(ids)} 文。適用は人が行う)')
        else:
            sys.stdout.write(plan_text(ids, sql))
        store = make_store(a)
        n, failed = remove_images(store, ids, a.apply)
        if a.apply:
            print(f'deleted_or_absent={n}')   # 削除の記録は台帳処理より先に出す(台帳で失敗しても記録が残るように)
            failed_keys = set(failed)
            ok_ids = [sid for sid in ids if not any(k in failed_keys for k in site_keys(sid))]   # 2 本とも消えたサイトだけ台帳も除外にする
            if ok_ids:
                try:
                    mark_ledgers_excluded(ok_ids, store.label, a.favicon_db, a.thumbnail_db)
                except Exception as e:
                    kind = getattr(e, 'ledger_kind', None)
                    if kind:
                        done_kinds = getattr(e, 'ledger_done_kinds', [])
                        redo_kinds = getattr(e, 'ledger_redo_kinds', None) or [kind]
                        done_note = (f'{"・".join(done_kinds)} 台帳の除外は済んでいる。' if done_kinds
                                     else '済んでいる台帳はない。')
                        unattempted_kinds = [k for k in redo_kinds if k != kind]   # やり直し対象のうち失敗した台帳以外 = まだ試していない台帳
                        redo_note = ('(失敗した台帳だけでなく、まだ試していない台帳も含む。台帳の除外は冪等なので、全部をやり直しても安全)'
                                     if unattempted_kinds else '(台帳の除外は冪等なので、全部をやり直しても安全)')
                        detail = (f'失敗した台帳は {kind}({getattr(e, "ledger_path", "")})。'
                                  f'{done_note}やり直しが要るのは {"・".join(redo_kinds)} 台帳についてサイト {", ".join(ok_ids)}'
                                  f'{redo_note}')
                    else:
                        detail = f'台帳未処理のサイト {", ".join(ok_ids)}'
                    print(f'台帳の除外に失敗した(画像の削除自体は済んでいる: deleted_or_absent={n}、{detail})。'
                          f'台帳を直してから、除外だけをやり直すこと: {type(e).__name__}: {e}', file=sys.stderr)
                    return 1
        else:
            print(f'[dry-run] 消すキー {len(ids) * 2} 件(--apply で実行。R2 は --d1-done も要る。本番は --r2-remote も明示)')
        return 1 if failed else 0

    # inspect
    rows = load_site_rows(a.sites, log=lambda m: print(m, file=sys.stderr))
    if not rows:
        print('inspect: サイト行が 0 件のため点検できない(--sites の内容を確認する。このまま点検すると全キーが孤児になってしまう)', file=sys.stderr)
        return 2
    lines = []
    if a.keys:
        orphans = inspect(load_keys(a.keys), rows, log=lines.append)
    else:
        orphans = inspect(make_store(a), rows, log=lines.append)
    text = '\n'.join(lines) + '\n'
    if a.out:
        Path(a.out).write_text(text, encoding='utf-8')
        print(f'wrote {a.out} (孤児 {len(orphans)} 件)')
    else:
        sys.stdout.write(text)
    return 0


if __name__ == '__main__':
    sys.exit(main())
