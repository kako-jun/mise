"""取り下げ画像の統合削除と R2 孤児点検(#163 残件)。no wrangler / no network — runners and stores are faked。
実行: uv run python3 -m unittest tests.test_remove_images -v"""
import contextlib
import hashlib
import io
import json
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / 'scripts' / 'requests'))
import remove_images as R


# ---- 偽の保存先・runner・lister(実 wrangler・本番 R2/D1・実 var/ 台帳には一切触れない) ----

def r2_runner(calls, rc=0):
    """favicon / thumbnail の R2Store 用 runner: args -> 終了コード(int)。"""
    def run(args):
        calls.append(list(args))
        return rc
    return run


def lister_runner(calls, out='', rc=0):
    """remove_images.WranglerLister 用 runner: args -> (終了コード, 標準出力)。"""
    def run(args):
        calls.append(list(args))
        return rc, out
    return run


class RecordingStore:
    """delete / list を記録する偽の保存先。list の戻りは prefix ごとの dict で渡す。fail: key -> 例外。"""
    label = 'fake'

    def __init__(self, listed=None, fail=None):
        self.listed = listed or {}
        self.fail = fail or {}
        self.list_calls = []
        self.delete_calls = []

    def list(self, prefix):
        self.list_calls.append(prefix)
        return list(self.listed.get(prefix, []))

    def delete(self, key):
        self.delete_calls.append(key)
        if key in self.fail:
            raise self.fail[key]
        return True


class FakeToolR2Store:
    """favicon / thumbnail の R2Store の差し替え。remote の伝播と、delete が組み立てるフラグを記録する。"""
    instances = []

    def __init__(self, remote=False, runner=None, **kw):
        self.remote = remote
        self.calls = []
        FakeToolR2Store.instances.append(self)

    def delete(self, name):
        self.calls.append((name, '--remote' if self.remote else '--local'))
        return True


def write(path, text):
    path = Path(path)
    path.write_text(text, encoding='utf-8')
    return str(path)


def run_main(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = R.main(argv)
    return rc, out.getvalue(), err.getvalue()


def no_ledgers(d):
    """実 var/ 台帳を絶対に読まないよう、存在しない一時パスを明示する。"""
    return ['--favicon-db', str(Path(d) / 'no-favicons.sqlite'), '--thumbnail-db', str(Path(d) / 'no-thumbnails.sqlite')]


class OrphanClassification(unittest.TestCase):
    """A. expected_keys / find_orphans / inspect の孤児判定。"""
    def test_site_fixed_keys_never_orphans_even_with_all_columns_null(self):
        rows = [{'id': 'a', 'favicon_path': None, 'thumb_path': None}]
        self.assertEqual(R.find_orphans(R.site_keys('a'), rows), [])

    def test_unreferenced_keys_are_orphans_sorted_and_deduped(self):
        keys = ['thumb/z.webp', 'icon/b.webp', 'thumb/z.webp', 'icon/a.webp', 'icon/b.webp']
        self.assertEqual(R.find_orphans(keys, []), ['icon/a.webp', 'icon/b.webp', 'thumb/z.webp'])

    def test_legacy_content_hash_paths_protect_non_fixed_keys(self):
        rows = [{'id': 'a', 'favicon_path': 'deadbeef' * 4 + '.webp', 'thumb_path': 'cafebabe' * 4 + '.webp'}]
        keys = ['icon/' + 'deadbeef' * 4 + '.webp', 'thumb/' + 'cafebabe' * 4 + '.webp', 'icon/' + '0' * 32 + '.webp']
        self.assertEqual(R.find_orphans(keys, rows), ['icon/' + '0' * 32 + '.webp'])

    def test_path_values_with_slash_used_verbatim(self):
        rows = [{'id': 'a', 'favicon_path': 'thumb/weird.webp', 'thumb_path': 'icon/odd.webp'}]
        exp = R.expected_keys(rows)
        self.assertIn('thumb/weird.webp', exp)
        self.assertIn('icon/odd.webp', exp)
        self.assertNotIn('icon/thumb/weird.webp', exp)
        self.assertEqual(R.find_orphans(['thumb/weird.webp', 'icon/odd.webp'], rows), [])

    def test_whitespace_stripped_and_none_or_empty_add_nothing(self):
        base = R.expected_keys([{'id': 'a'}])
        rows = [{'id': 'a', 'favicon_path': None, 'thumb_path': ''}, {'favicon_path': '  padded.webp  '}]
        exp = R.expected_keys(rows)
        self.assertEqual(exp, base | {'icon/padded.webp'})

    def test_keys_outside_prefixes_ignored_case_sensitive(self):
        keys = ['other/x.webp', 'iconx/a.webp', 'ICON/a.webp', 'Thumb/a.webp', 'icon', 'thumb', '', 'icona']
        self.assertEqual(R.find_orphans(keys, []), [])

    def test_no_key_format_validation(self):
        keys = ['icon/short.webp', 'icon/' + 'A' * 32 + '.webp', 'icon/' + 'z' * 32 + '.png', 'thumb/x.jpg']
        self.assertEqual(R.find_orphans(keys, [{'id': 'a'}]), sorted(keys))
        upper = R.site_keys('a')[0].upper().replace('ICON/', 'icon/')   # 自サイトのキーの大文字版も孤児
        self.assertNotEqual(upper, R.site_keys('a')[0])
        self.assertEqual(R.find_orphans([upper], [{'id': 'a'}]), [upper])

    def test_both_prefixes_expected_for_every_site(self):
        exp = R.expected_keys([{'id': 'a'}, {'id': 'b'}])
        self.assertEqual(exp, set(R.site_keys('a')) | set(R.site_keys('b')))

    def test_inspect_logging_counts_and_sorted_orphan_lines(self):
        logs = []
        actual = ['icon/b.webp', 'icon/a.webp', 'icon/b.webp'] + R.site_keys('s1')
        orphans = R.inspect(actual, [{'id': 's1'}], log=logs.append)
        self.assertEqual(orphans, ['icon/a.webp', 'icon/b.webp'])
        self.assertEqual(logs[0], 'inspect\tキー 4 件 / サイト 1 件 / 孤児 2 件')   # 実キーは重複を除いた数
        self.assertEqual(logs[1:], ['orphan\ticon/a.webp', 'orphan\ticon/b.webp'])

    def test_inspect_via_store_lists_exactly_icon_then_thumb(self):
        store = RecordingStore({'icon/': ['icon/a.webp'], 'thumb/': []})
        orphans = R.inspect(store, [], log=lambda *_: None)
        self.assertEqual(store.list_calls, ['icon/', 'thumb/'])
        self.assertEqual(orphans, ['icon/a.webp'])
        self.assertEqual(store.delete_calls, [])


class TakedownScope(unittest.TestCase):
    """B. site_keys / remove_images の削除範囲。"""
    def test_site_keys_is_pure_sha256_of_site_id(self):
        k = hashlib.sha256('site-1'.encode('utf-8')).hexdigest()[:32]
        self.assertEqual(R.site_keys('site-1'), [f'icon/{k}.webp', f'thumb/{k}.webp'])
        for hostile in ('a/b', '..\\evil', 'x?y#z', '日本語/改行\n'):
            for key in R.site_keys(hostile):
                self.assertRegex(key, r'^(icon|thumb)/[0-9a-f]{32}\.webp$')

    def test_local_apply_deletes_exactly_target_site(self):
        with tempfile.TemporaryDirectory() as d:
            store = R.LocalImageStore(d)
            files = {}
            for sid in ('a', 'b'):
                for key in R.site_keys(sid):
                    p = Path(d) / key
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_bytes(f'{sid}:{key}'.encode())
                    files[key] = p.read_bytes()
            n, failed = R.remove_images(store, ['a'], apply=True, log=lambda *_: None)
            self.assertEqual((n, failed), (2, []))
            for key in R.site_keys('a'):
                self.assertFalse((Path(d) / key).exists())
            for key in R.site_keys('b'):
                self.assertEqual((Path(d) / key).read_bytes(), files[key])   # 他サイトはバイト単位で無事

    def test_r2_dispatch_routes_prefix_bucket_name_and_flag(self):
        for remote, flag, label in ((False, '--local', 'r2-local'), (True, '--remote', 'r2-remote')):
            calls = []
            store = R.R2ImageStore(remote=remote, runner=r2_runner(calls), lister=lambda p: [])
            self.assertEqual(store.label, label)
            icon_name = R.site_keys('a')[0].split('/', 1)[1]
            thumb_name = R.site_keys('a')[1].split('/', 1)[1]
            store.delete(f'icon/{icon_name}')
            store.delete(f'thumb/{thumb_name}')
            self.assertEqual(calls, [
                ['r2', 'object', 'delete', f'mise-media/icon/{icon_name}', flag],
                ['r2', 'object', 'delete', f'mise-media/thumb/{thumb_name}', flag]])
            self.assertEqual(R.R2_BUCKET, 'mise-media')

    def test_r2_delete_rejects_other_prefixes_without_runner_calls(self):
        calls = []
        store = R.R2ImageStore(runner=r2_runner(calls), lister=lambda p: [])
        for key in ('other/x.webp', 'iconx/a.webp', '/icon/a.webp'):
            with self.assertRaises(ValueError):
                store.delete(key)
        self.assertEqual(calls, [])

    def test_missing_objects_are_not_failures_on_local_store(self):
        with tempfile.TemporaryDirectory() as d:
            n, failed = R.remove_images(R.LocalImageStore(d), ['ghost'], apply=True, log=lambda *_: None)
            self.assertEqual((n, failed), (2, []))   # 冪等な再実行でも成功扱い

    def test_one_oserror_does_not_stop_the_rest(self):
        bad = R.site_keys('b')[0]
        store = RecordingStore(fail={bad: OSError('disk gone')})
        logs = []
        n, failed = R.remove_images(store, ['a', 'b'], apply=True, log=logs.append)
        self.assertEqual((n, failed), (3, [bad]))
        self.assertEqual(len(store.delete_calls), 4)
        self.assertTrue(any('delete_failed' in l and bad in l for l in logs))

    def test_non_oserror_propagates(self):
        store = RecordingStore(fail={R.site_keys('a')[0]: ValueError('bug')})
        with self.assertRaises(ValueError):
            R.remove_images(store, ['a'], apply=True, log=lambda *_: None)

    def test_duplicate_site_args_deduped_first_seen_order(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / 'o.sql'
            rc, stdout, _ = run_main(['remove', '--site', 'b', '--site', 'a', '--site', 'b',
                                      '--store', 'local', '--store-dir', d, '--out', str(out)] + no_ledgers(d))
            self.assertEqual(rc, 0)
            sql = out.read_text(encoding='utf-8')
            self.assertEqual(sql.count('UPDATE sites'), 2)   # 一意な id ごとに 1 文
            self.assertLess(sql.index("'b'"), sql.index("'a'"))   # 初出の順序を保つ
            self.assertIn('消すキー 4 件', stdout)


class NullSqlAndDryRun(unittest.TestCase):
    """C. null_sql / plan_text / main の dry-run と D1 非接触。"""
    def test_null_sql_exact_form(self):
        expected = ("UPDATE sites SET favicon_path=NULL, favicon_v=NULL, thumb_path=NULL, thumb_lqip=NULL, thumb_captured_at=NULL "
                    "WHERE id='a' AND (favicon_path IS NOT NULL OR favicon_v IS NOT NULL OR thumb_path IS NOT NULL "
                    "OR thumb_lqip IS NOT NULL OR thumb_captured_at IS NOT NULL);\n")
        self.assertEqual(R.null_sql(['a']), expected)
        self.assertEqual(R.null_sql([]), '')
        self.assertEqual(R.null_sql(['a', 'b']).count('UPDATE sites'), 2)

    def test_null_sql_idempotent_by_execution(self):
        db = sqlite3.connect(':memory:')
        db.execute('CREATE TABLE sites(id TEXT PRIMARY KEY, favicon_path TEXT, favicon_v TEXT, thumb_path TEXT, thumb_lqip TEXT, thumb_captured_at TEXT)')
        db.executemany('INSERT INTO sites VALUES(?,?,?,?,?,?)', [
            ('full', 'f.webp', 'v', 't.webp', 'l', '2026-01-01T00:00:00Z'),
            ('null', None, None, None, None, None),
            ('part', 'f.webp', None, None, 'l', None)])
        sql = R.null_sql(['full', 'null', 'part'])
        base = db.total_changes
        db.executescript(sql)
        self.assertEqual(db.total_changes - base, 2)   # full と part(部分的に NULL)だけ書く
        self.assertEqual(db.execute("SELECT favicon_path, thumb_lqip FROM sites WHERE id='part'").fetchone(), (None, None))
        n = db.total_changes
        db.executescript(sql)
        self.assertEqual(db.total_changes, n)   # 2 回目は 0 行(冪等)
        db.close()

    def test_null_sql_quote_escaping(self):
        self.assertIn("WHERE id='o''x' ", R.null_sql(["o'x"]))

    def test_dry_run_deletes_nothing_and_out_file_is_exactly_the_sql(self):
        with tempfile.TemporaryDirectory() as d:
            store = R.LocalImageStore(d)
            for key in R.site_keys('a'):
                p = Path(d) / key
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(b'x')
            logs = []
            n, failed = R.remove_images(store, ['a'], apply=False, log=logs.append)
            self.assertEqual((n, failed), (0, []))
            self.assertTrue(all(l.startswith('[dry-run] delete') for l in logs))
            self.assertTrue(all((Path(d) / k).is_file() for k in R.site_keys('a')))
            plan = R.plan_text(['a'], R.null_sql(['a']))
            self.assertLess(plan.index('手順 1/2'), plan.index('手順 2/2'))   # SQL の段がキーの段より前
            self.assertLess(plan.index('UPDATE sites'), plan.index(R.site_keys('a')[0]))
            out = Path(d) / 'o.sql'
            rc, stdout, _ = run_main(['remove', '--site', 'a', '--store', 'local', '--store-dir', d,
                                      '--out', str(out)] + no_ledgers(d))
            self.assertEqual(rc, 0)
            self.assertEqual(out.read_text(encoding='utf-8'), R.null_sql(['a']))   # --out は SQL ちょうど
            self.assertIn('[dry-run] delete', stdout)
            self.assertTrue(all((Path(d) / k).is_file() for k in R.site_keys('a')))

    def test_no_d1_access_anywhere_in_recorded_calls(self):
        calls, lister_calls = [], []

        def lister(prefix):
            lister_calls.append(prefix)
            return ['icon/orphan.webp']
        store = R.R2ImageStore(runner=r2_runner(calls), lister=lister)
        R.remove_images(store, ['a'], apply=True, log=lambda *_: None)
        R.inspect(store, [], log=lambda *_: None)
        flat = [a for call in calls for a in call]
        self.assertTrue(flat)
        self.assertFalse(any('d1' in a for a in flat))
        self.assertEqual(lister_calls, ['icon/', 'thumb/'])


class R2SafetyGates(unittest.TestCase):
    """D. R2 の安全ゲート(--d1-done / --r2-remote)。"""
    def test_r2_apply_without_d1_done_refused_before_any_store(self):
        with tempfile.TemporaryDirectory() as d:
            out = Path(d) / 'o.sql'
            with mock.patch.object(R, 'make_store', side_effect=AssertionError('store built')) as ms:
                rc, stdout, stderr = run_main(['remove', '--site', 'a', '--apply', '--store', 'r2',
                                               '--out', str(out)] + no_ledgers(d))
            self.assertEqual(rc, 2)
            self.assertEqual(ms.call_count, 0)   # 保存先は作られず runner も呼ばれない
            self.assertIn('手順 1/2', stdout)     # 計画は標準出力に出る
            self.assertIn('UPDATE sites', stdout)
            self.assertIn('--d1-done', stderr)    # 拒否理由は標準エラー
            self.assertFalse(out.exists())        # 同じ実行の --out も作らない

    def test_gate_is_r2_only_local_apply_proceeds_without_d1_done(self):
        with tempfile.TemporaryDirectory() as d:
            for key in R.site_keys('a'):
                p = Path(d) / key
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(b'x')
            rc, stdout, _ = run_main(['remove', '--site', 'a', '--apply', '--store', 'local',
                                      '--store-dir', d] + no_ledgers(d))
            self.assertEqual(rc, 0)
            self.assertIn('deleted_or_absent=2', stdout)   # 保存先に無いキーも冪等に成功扱いなので deleted ではなく deleted_or_absent
            self.assertNotIn('deleted=2', stdout)
            self.assertFalse(any((Path(d) / k).exists() for k in R.site_keys('a')))

    def test_dry_run_r2_needs_no_d1_done(self):
        with tempfile.TemporaryDirectory() as d:
            rc, stdout, _ = run_main(['remove', '--site', 'a', '--store', 'r2'] + no_ledgers(d))
            self.assertEqual(rc, 0)
            self.assertIn('[dry-run] delete', stdout)

    def test_r2_remote_flag_inversion(self):
        for remote, want, unwanted in ((False, '--local', '--remote'), (True, '--remote', '--local')):
            calls = []
            store = R.R2ImageStore(remote=remote, runner=r2_runner(calls), lister=lambda p: [])
            for key in R.site_keys('a'):
                store.delete(key)
            self.assertTrue(all(want in c for c in calls))
            self.assertFalse(any(unwanted in c for c in calls))


class InspectCannotDelete(unittest.TestCase):
    """E. inspect は何があっても消さない。"""
    def test_inspect_apply_is_argparse_error(self):
        with tempfile.TemporaryDirectory() as d:
            sites = write(Path(d) / 's.txt', 'a\n')
            with mock.patch.object(R, 'make_store', side_effect=AssertionError('store built')):
                with contextlib.redirect_stderr(io.StringIO()):
                    with self.assertRaises(SystemExit) as c:
                        R.main(['inspect', '--sites', sites, '--apply'])
            self.assertEqual(c.exception.code, 2)

    def test_zero_delete_calls_under_all_three_key_sources(self):
        rows = [{'id': 'a'}]
        orphans = R.inspect(['icon/orphan.webp'], rows, log=lambda *_: None)   # ① キーのリスト直接
        self.assertEqual(orphans, ['icon/orphan.webp'])
        with tempfile.TemporaryDirectory() as d:   # ② ローカル保存先(孤児ファイルあり)
            store = R.LocalImageStore(d)
            p = Path(d) / 'icon' / 'orphan.webp'
            p.parent.mkdir(parents=True)
            p.write_bytes(b'x')
            self.assertEqual(R.inspect(store, rows, log=lambda *_: None), ['icon/orphan.webp'])
            self.assertTrue(p.is_file())
        calls = []   # ③ R2 保存先(偽 runner + lister)
        store = R.R2ImageStore(runner=r2_runner(calls), lister=lambda p: ['icon/orphan.webp'] if p == 'icon/' else [])
        self.assertEqual(R.inspect(store, rows, log=lambda *_: None), ['icon/orphan.webp'])
        self.assertEqual(calls, [])   # delete の runner 呼び出し自体が無い

    def test_inspect_exit_zero_with_orphans_and_out_gets_report(self):
        with tempfile.TemporaryDirectory() as d:
            sites = write(Path(d) / 's.txt', 'a\n')
            keys = write(Path(d) / 'k.txt', 'icon/orphan.webp\n')
            out = Path(d) / 'report.txt'
            rc, stdout, _ = run_main(['inspect', '--sites', sites, '--keys', keys, '--out', str(out)])
            self.assertEqual(rc, 0)
            self.assertIn('wrote', stdout)
            report = out.read_text(encoding='utf-8')
            self.assertIn('orphan\ticon/orphan.webp', report)
            self.assertIn('孤児 1 件', report)

    def test_keys_short_circuits_the_store(self):
        with tempfile.TemporaryDirectory() as d:
            sites = write(Path(d) / 's.txt', 'a\n')
            keys = write(Path(d) / 'k.txt', R.site_keys('a')[0] + '\n')
            with mock.patch.object(R, 'make_store', side_effect=AssertionError('store built')):
                rc, stdout, _ = run_main(['inspect', '--sites', sites, '--keys', keys])
            self.assertEqual(rc, 0)
            self.assertIn('孤児 0 件', stdout)

    def test_wrangler_lister_failure_raises_and_parsing_filters(self):
        calls = []
        lister = R.WranglerLister(runner=lister_runner(calls, out='  icon/a.webp \n\nthumb/b.webp\nother/c.webp\nicon/d.webp\n'))
        self.assertEqual(lister('icon/'), ['icon/a.webp', 'icon/d.webp'])   # 空白を落とし接頭辞で絞る
        self.assertEqual(calls[0], ['r2', 'object', 'list', 'mise-media/icon/', '--local'])
        remote = R.WranglerLister(remote=True, runner=lister_runner(calls, out='thumb/x.webp\n'))
        self.assertEqual(remote('thumb/'), ['thumb/x.webp'])
        self.assertEqual(calls[1], ['r2', 'object', 'list', 'mise-media/thumb/', '--remote'])
        bad = R.WranglerLister(runner=lister_runner([], rc=1))
        with self.assertRaises(OSError):   # 黙って「孤児なし」にしない
            bad('icon/')

    def test_wrangler_lister_timeout_becomes_oserror(self):
        def timeout_runner(args):
            raise subprocess.TimeoutExpired('wrangler', 300)   # OSError の仲間ではない
        lister = R.WranglerLister(runner=timeout_runner)
        with self.assertRaises(OSError):   # 文書どおりの契約(subprocess エラーは OSError に直す)
            lister('icon/')

    def test_local_store_delete_rejects_keys_outside_prefixes(self):
        with tempfile.TemporaryDirectory() as d:
            store = R.LocalImageStore(d)
            outside = Path(d).parent / 'outside.webp'
            for key in ('other/x.webp', 'iconx/a.webp', '/icon/a.webp', '../outside.webp'):
                with self.assertRaises(ValueError):
                    store.delete(key)
            self.assertFalse(outside.exists())

    def test_local_store_delete_rejects_traversal_inside_prefix(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'media'
            (root / 'icon').mkdir(parents=True)
            (root / 'thumb').mkdir(parents=True)
            secret = root / 'secret.txt'          # icon/../ で届く、保存先ルート直下のファイル
            secret.write_bytes(b'secret')
            victim = Path(d) / 'victim.txt'      # icon/../../ で届く、保存先ルートの外のファイル
            victim.write_bytes(b'victim')
            dotted = root / 'thumb' / 'x.webp'    # thumb/./x.webp の正規化先(消えてはいけない)
            dotted.write_bytes(b'x')
            store = R.LocalImageStore(root)
            for key in ('icon/../secret.txt', 'icon/../../victim.txt', 'thumb/./x.webp', 'icon//x.webp', 'icon/./x.webp'):
                with self.assertRaises(ValueError):
                    store.delete(key)
            self.assertEqual(secret.read_bytes(), b'secret')
            self.assertEqual(victim.read_bytes(), b'victim')
            self.assertEqual(dotted.read_bytes(), b'x')
            legit = root / 'icon' / 'a.webp'      # 正規のキーはこれまでどおり消える
            legit.write_bytes(b'a')
            self.assertTrue(store.delete('icon/a.webp'))
            self.assertFalse(legit.exists())

    def test_local_store_list_direct_files_only_sorted(self):
        with tempfile.TemporaryDirectory() as d:
            store = R.LocalImageStore(d)
            self.assertEqual(store.list('icon/'), [])   # 接頭辞ディレクトリが無ければ空
            idir = Path(d) / 'icon'
            (idir / 'sub').mkdir(parents=True)
            (idir / 'b.webp').write_bytes(b'2')
            (idir / 'a.webp').write_bytes(b'1')
            (idir / 'sub' / 'c.webp').write_bytes(b'3')   # 直下だけ(サブディレクトリは含めない)
            self.assertEqual(store.list('icon/'), ['icon/a.webp', 'icon/b.webp'])
            self.assertTrue(store.delete('icon/a.webp'))
            self.assertFalse(store.delete('icon/a.webp'))
            self.assertFalse(store.delete('icon/missing.webp'))

    def test_local_store_list_rejects_traversal_prefixes_like_delete(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'media'
            (root / 'icon').mkdir(parents=True)
            (root / 'icon' / 'a.webp').write_bytes(b'a')
            secret = root / 'secret.txt'          # icon/../ で届く、保存先ルート直下のファイル
            secret.write_bytes(b'secret')
            outside = Path(d) / 'outside.txt'     # ../ で届く、保存先ルートの外のファイル
            outside.write_bytes(b'outside')
            store = R.LocalImageStore(root)
            for prefix in ('../', 'icon/../', 'icon/../../', 'thumb/./', 'icon//', '', 'other/'):
                with self.assertRaises(ValueError, msg=prefix):
                    store.list(prefix)
            self.assertEqual(store.list('icon/'), ['icon/a.webp'])   # 正規の接頭辞はこれまでどおり列挙できる
            self.assertEqual(secret.read_bytes(), b'secret')
            self.assertEqual(outside.read_bytes(), b'outside')


def make_ledgers(d, sid='a', label='local'):
    """両台帳に sid と other の行・印を用意し、(favicon_db, thumbnail_db) のパスを返す。"""
    d = Path(d)
    fpath, tpath = str(d / 'favicons.sqlite'), str(d / 'thumbnails.sqlite')
    fdb = R.favicon.connect(fpath)
    R.favicon.import_sites(fdb, [(sid, 'https://a.example/'), ('other', 'https://o.example/')])
    fdb.execute("UPDATE favicons SET icon_hash='hash.webp', status='ok' WHERE site_id=?", (sid,))
    R.favicon._mark(fdb, sid, label, 'hash.webp')
    R.favicon._mark(fdb, 'other', label, 'hash.webp')
    fdb.commit(); fdb.close()
    tdb = R.thumbnail.connect(tpath)
    R.thumbnail.import_sites(tdb, [(sid, 'https://a.example/'), ('other', 'https://o.example/')])
    tdb.execute("UPDATE thumbs SET thumb_hash='th', lqip='lq', bytes=123, state='ok' WHERE site_id=?", (sid,))
    R.thumbnail._mark(tdb, R.thumbnail.thumb_name(sid), label, 'th')
    R.thumbnail._mark(tdb, R.thumbnail.thumb_name('other'), label, 'th')
    tdb.commit(); tdb.close()
    return fpath, tpath


class LedgerMarking(unittest.TestCase):
    """F. mark_ledgers_excluded の台帳側の除外。"""
    def test_both_ledgers_marked_excluded_and_marks_removed(self):
        with tempfile.TemporaryDirectory() as d:
            fpath, tpath = make_ledgers(d)
            done = R.mark_ledgers_excluded(['a'], 'local', fpath, tpath, log=lambda *_: None)
            self.assertEqual(done, 2)
            fdb = R.favicon.connect(fpath)
            r = fdb.execute("SELECT exclude, exclude_reason, icon_hash, status FROM favicons WHERE site_id='a'").fetchone()
            self.assertEqual(tuple(r), (1, 'deleted', None, 'excluded'))
            self.assertFalse(R.favicon._marked(fdb, 'a', 'local'))
            self.assertTrue(R.favicon._marked(fdb, 'other', 'local'))   # 他サイトの印は残る
            fdb.close()
            tdb = R.thumbnail.connect(tpath)
            r = tdb.execute("SELECT exclude, exclude_reason, thumb_hash, lqip, bytes, state FROM thumbs WHERE site_id='a'").fetchone()
            self.assertEqual(tuple(r), (1, 'deleted', None, None, None, 'pending'))
            self.assertFalse(R.thumbnail._marked(tdb, R.thumbnail.thumb_name('a'), 'local'))
            self.assertTrue(R.thumbnail._marked(tdb, R.thumbnail.thumb_name('other'), 'local'))
            tdb.close()

    def test_marking_deletes_no_real_files(self):
        self.assertTrue(R._LedgerOnlyStore('local').delete('anything.webp'))   # ダミー保存先は no-op
        with tempfile.TemporaryDirectory() as d:
            fpath, tpath = make_ledgers(d)
            sentinel = Path(d) / 'icon' / 'keep.webp'
            sentinel.parent.mkdir()
            sentinel.write_bytes(b'real')
            R.mark_ledgers_excluded(['a'], 'local', fpath, tpath, log=lambda *_: None)
            self.assertEqual(sentinel.read_bytes(), b'real')

    def test_absent_ledgers_skipped_and_not_created(self):
        with tempfile.TemporaryDirectory() as d:
            fpath, tpath = str(Path(d) / 'f.sqlite'), str(Path(d) / 't.sqlite')
            self.assertEqual(R.mark_ledgers_excluded(['a'], 'local', fpath, tpath, log=lambda *_: None), 0)
            self.assertFalse(Path(fpath).exists())
            self.assertFalse(Path(tpath).exists())
            self.assertEqual(R.mark_ledgers_excluded(['a'], 'local', None, None, log=lambda *_: None), 0)

    def test_mixed_presence_processes_only_existing(self):
        with tempfile.TemporaryDirectory() as d:
            fpath, _ = make_ledgers(d)
            missing = str(Path(d) / 'none.sqlite')
            self.assertEqual(R.mark_ledgers_excluded(['a'], 'local', fpath, missing, log=lambda *_: None), 1)
            self.assertFalse(Path(missing).exists())

    def test_site_absent_from_present_ledger_creates_no_row(self):
        with tempfile.TemporaryDirectory() as d:
            fpath, tpath = make_ledgers(d)
            done = R.mark_ledgers_excluded(['ghost'], 'local', fpath, tpath, log=lambda *_: None)
            self.assertEqual(done, 2)
            fdb = R.favicon.connect(fpath)
            self.assertIsNone(fdb.execute("SELECT 1 FROM favicons WHERE site_id='ghost'").fetchone())
            self.assertEqual(fdb.execute("SELECT exclude FROM favicons WHERE site_id='other'").fetchone()[0], 0)
            fdb.close()

    def test_label_coupling_row_excluded_but_other_label_marks_remain(self):
        with tempfile.TemporaryDirectory() as d:
            fpath, tpath = make_ledgers(d, label='r2-remote')
            R.mark_ledgers_excluded(['a'], 'local', fpath, tpath, log=lambda *_: None)
            fdb = R.favicon.connect(fpath)
            self.assertEqual(fdb.execute("SELECT exclude FROM favicons WHERE site_id='a'").fetchone()[0], 1)   # ラベルによらず行は除外
            self.assertTrue(R.favicon._marked(fdb, 'a', 'r2-remote'))   # 別ラベルの印は残る
            fdb.close()
            tdb = R.thumbnail.connect(tpath)
            self.assertTrue(R.thumbnail._marked(tdb, R.thumbnail.thumb_name('a'), 'r2-remote'))
            tdb.close()

    def test_corrupt_ledger_raises_database_error(self):
        with tempfile.TemporaryDirectory() as d:
            bad = Path(d) / 'favicons.sqlite'
            bad.write_bytes(b'this is not a sqlite file at all' * 4)
            with self.assertRaises(sqlite3.DatabaseError):   # 現行挙動の固定(黙って読み飛ばさない)
                R.mark_ledgers_excluded(['a'], 'local', str(bad), None, log=lambda *_: None)

    def test_cli_marks_ledgers_only_on_apply(self):
        with tempfile.TemporaryDirectory() as d:
            fpath, tpath = make_ledgers(d)
            store_dir = str(Path(d) / 'media')
            argv = ['remove', '--site', 'a', '--store', 'local', '--store-dir', store_dir,
                    '--favicon-db', fpath, '--thumbnail-db', tpath]
            rc, _, _ = run_main(argv)   # dry-run
            self.assertEqual(rc, 0)
            fdb = R.favicon.connect(fpath)
            self.assertEqual(tuple(fdb.execute("SELECT exclude, icon_hash FROM favicons WHERE site_id='a'").fetchone()), (0, 'hash.webp'))
            fdb.close()
            rc, _, _ = run_main(argv + ['--apply'])
            self.assertEqual(rc, 0)
            fdb = R.favicon.connect(fpath)
            self.assertEqual(fdb.execute("SELECT exclude FROM favicons WHERE site_id='a'").fetchone()[0], 1)
            fdb.close()


class InputParsing(unittest.TestCase):
    """G. load_site_rows / load_keys の入力形式。"""
    def load(self, d, text, log=None):
        return R.load_site_rows(write(Path(d) / 'sites.txt', text), log=log)

    def test_wrangler_json_shapes(self):
        with tempfile.TemporaryDirectory() as d:
            rows = self.load(d, json.dumps([{'results': [{'id': 'a', 'favicon_path': 'f.webp'}], 'success': True}]))
            self.assertEqual(rows, [{'id': 'a', 'favicon_path': 'f.webp'}])
            self.assertEqual(self.load(d, json.dumps({'results': [{'id': 'b', 'thumb_path': 't.webp'}]})),
                             [{'id': 'b', 'thumb_path': 't.webp'}])
            logs = []
            self.assertEqual([r['id'] for r in self.load(d, json.dumps([{'id': 'c'}, {'nope': 1}, {'id': 'd'}]), log=logs.append)], ['c', 'd'])
            self.assertTrue(any('読み飛ばし 1 件' in l for l in logs))   # id の無い要素は黙って捨てず件数を出す
            self.assertEqual([r['id'] for r in self.load(d, json.dumps(['e', 'f']))], ['e', 'f'])
            self.assertEqual(self.load(d, json.dumps({'id': 'g', 'thumb_path': 't.webp'})), [{'id': 'g', 'thumb_path': 't.webp'}])
            self.assertEqual(self.load(d, json.dumps([{'results': []}, {'id': 'h'}])), [{'id': 'h'}])

    def test_jsonl_skips_malformed_and_blank_lines(self):
        with tempfile.TemporaryDirectory() as d:
            text = '{"id": "a", "favicon_path": "x.webp"}\n{"id": broken\n\n{"id": "b"}\n'
            logs = []
            rows = self.load(d, text, log=logs.append)
            self.assertEqual([r['id'] for r in rows], ['a', 'b'])
            self.assertEqual(rows[0]['favicon_path'], 'x.webp')
            self.assertTrue(any('読み飛ばし 1 件' in l for l in logs))   # 壊れた行の件数が見える(空行は数えない)

    def test_plain_text_one_id_per_line(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual([r['id'] for r in self.load(d, 'a\nb\n\n c \n')], ['a', 'b', 'c'])

    def test_csv_fallback_first_column_is_id(self):
        with tempfile.TemporaryDirectory() as d:
            rows = self.load(d, 'a,https://a.example/\nb,https://b.example/\n')
            self.assertEqual([r['id'] for r in rows], ['a', 'b'])

    def test_broken_whole_file_json_falls_back_to_line_mode(self):
        with tempfile.TemporaryDirectory() as d:
            logs = []
            rows = self.load(d, '{"id": "a"\n{"id": "b"}\n', log=logs.append)   # 全体としては壊れた JSON(現行挙動の固定)
            self.assertEqual([r['id'] for r in rows], ['b'])
            self.assertTrue(any('読み飛ばし 1 件' in l for l in logs))   # 壊れた 1 行目も読み飛ばしとして見える

    def test_zero_rows_loaded_and_inspect_cli_fails_loudly(self):
        with tempfile.TemporaryDirectory() as d:
            logs = []
            self.assertEqual(self.load(d, '\n\n', log=logs.append), [])
            self.assertTrue(any('読み込み 0 件' in l for l in logs))
            sites = write(Path(d) / 'empty.txt', '{"id": broken\n')   # 全行壊れていて 0 件になる入力
            keys = write(Path(d) / 'k.txt', 'icon/orphan.webp\n')
            rc, stdout, stderr = run_main(['inspect', '--sites', sites, '--keys', keys])
            self.assertEqual(rc, 2)   # 全キーを孤児と報告して 0 で終えたりしない
            self.assertIn('サイト行が 0 件', stderr)
            self.assertNotIn('orphan', stdout)

    def test_load_keys_text_and_json(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'k.txt'
            self.assertEqual(R.load_keys(write(p, ' icon/a.webp \n\nthumb/b.webp\n')), ['icon/a.webp', 'thumb/b.webp'])
            self.assertEqual(R.load_keys(write(p, json.dumps(['icon/a.webp', 'thumb/b.webp']))), ['icon/a.webp', 'thumb/b.webp'])
            items = [{'key': '', 'name': 'n1.webp', 'Key': 'K0'}, {'name': '', 'Key': 'K2'}, {'key': 'k3.webp'},
                     {'other': 1}, {'key': ''}, 42, None, 'plain.webp']
            self.assertEqual(R.load_keys(write(p, json.dumps(items))), ['n1.webp', 'K2', 'k3.webp', 'plain.webp'])

    def test_duplicate_site_rows_not_deduped_by_loader(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertEqual([r['id'] for r in self.load(d, 'a\na\nb\n')], ['a', 'a', 'b'])   # 現行挙動の固定


def make_two_site_ledgers(d):
    """make_ledgers の台帳(a + other)に、もう 1 サイト b の行と印も足す。"""
    fpath, tpath = make_ledgers(d, sid='a')
    fdb = R.favicon.connect(fpath)
    R.favicon.import_sites(fdb, [('b', 'https://b.example/')])
    R.favicon._mark(fdb, 'b', 'local', 'hash.webp')
    fdb.commit(); fdb.close()
    tdb = R.thumbnail.connect(tpath)
    R.thumbnail.import_sites(tdb, [('b', 'https://b.example/')])
    R.thumbnail._mark(tdb, R.thumbnail.thumb_name('b'), 'local', 'th')
    tdb.commit(); tdb.close()
    return fpath, tpath


class CliLevelFlows(unittest.TestCase):
    """H. main の CLI レベルの流れ(--r2-remote の伝播 / 削除失敗時の終了コードと台帳範囲 / 台帳失敗時の記録)。"""
    def test_r2_remote_flows_through_make_store_into_runner_flags(self):
        for remote, flag in ((False, '--local'), (True, '--remote')):
            FakeToolR2Store.instances = []
            with tempfile.TemporaryDirectory() as d:
                argv = ['remove', '--site', 'a', '--apply', '--store', 'r2', '--d1-done'] + no_ledgers(d)
                if remote:
                    argv.append('--r2-remote')
                with mock.patch.object(R.favicon, 'R2Store', FakeToolR2Store), \
                        mock.patch.object(R.thumbnail, 'R2Store', FakeToolR2Store):
                    rc, stdout, _ = run_main(argv)
            self.assertEqual(rc, 0)
            self.assertIn('deleted_or_absent=2', stdout)
            self.assertEqual(len(FakeToolR2Store.instances), 2)   # icon / thumb の各ツールの保存先
            for inst in FakeToolR2Store.instances:
                self.assertEqual(inst.remote, remote)   # --r2-remote が make_store 経由で各保存先へ届く
                self.assertEqual(len(inst.calls), 1)
                self.assertEqual(inst.calls[0][1], flag)

    def test_cli_exit_1_on_delete_failure_and_failed_site_not_marked(self):
        with tempfile.TemporaryDirectory() as d:
            fpath, tpath = make_two_site_ledgers(d)
            bad = R.site_keys('b')[0]   # b は icon だけ失敗する(サムネイルは消える)
            store = RecordingStore(fail={bad: OSError('disk gone')})
            with mock.patch.object(R, 'make_store', return_value=store):
                rc, stdout, _ = run_main(['remove', '--site', 'a', '--site', 'b', '--apply', '--store', 'local',
                                          '--favicon-db', fpath, '--thumbnail-db', tpath])
            self.assertEqual(rc, 1)
            self.assertIn('deleted_or_absent=3', stdout)
            fdb = R.favicon.connect(fpath)
            self.assertEqual(fdb.execute("SELECT exclude FROM favicons WHERE site_id='a'").fetchone()[0], 1)
            self.assertEqual(fdb.execute("SELECT exclude FROM favicons WHERE site_id='b'").fetchone()[0], 0)   # 削除が一部でも失敗したサイトは台帳も除外にしない
            fdb.close()
            tdb = R.thumbnail.connect(tpath)
            self.assertEqual(tdb.execute("SELECT exclude FROM thumbs WHERE site_id='b'").fetchone()[0], 0)
            tdb.close()

    def test_cli_no_ledger_marking_when_every_site_failed(self):
        with tempfile.TemporaryDirectory() as d:
            fpath, tpath = make_ledgers(d)
            store = RecordingStore(fail={k: OSError('disk gone') for k in R.site_keys('a')})
            with mock.patch.object(R, 'make_store', return_value=store):
                rc, stdout, _ = run_main(['remove', '--site', 'a', '--apply', '--store', 'local',
                                          '--favicon-db', fpath, '--thumbnail-db', tpath])
            self.assertEqual(rc, 1)
            self.assertIn('deleted_or_absent=0', stdout)
            fdb = R.favicon.connect(fpath)
            self.assertEqual(fdb.execute("SELECT exclude FROM favicons WHERE site_id='a'").fetchone()[0], 0)
            fdb.close()

    def test_cli_ledger_failure_after_deletion_keeps_the_record(self):
        with tempfile.TemporaryDirectory() as d:
            store_dir = Path(d) / 'media'
            for key in R.site_keys('a'):
                p = store_dir / key
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(b'x')
            bad = Path(d) / 'favicons.sqlite'
            bad.write_bytes(b'this is not a sqlite file at all' * 4)   # 台帳が壊れていて除外処理が例外になる
            rc, stdout, stderr = run_main(['remove', '--site', 'a', '--apply', '--store', 'local',
                                           '--store-dir', str(store_dir),
                                           '--favicon-db', str(bad), '--thumbnail-db', str(Path(d) / 'none.sqlite')])
            self.assertEqual(rc, 1)   # 台帳の失敗は成功で握りつぶさない
            self.assertIn('deleted_or_absent=2', stdout)   # 削除の要約は台帳処理より先に出ている
            self.assertIn('台帳の除外に失敗', stderr)
            self.assertIn('削除自体は済んでいる', stderr)   # 何が消えて何が残ったかが分かる
            self.assertNotIn('Traceback', stderr)   # 生のトレースバックだけが記録になることはない
            self.assertFalse(any((store_dir / k).exists() for k in R.site_keys('a')))   # 画像は実際に消えている

    def test_cli_second_ledger_failure_names_thumbnail_and_favicon_is_done(self):
        with tempfile.TemporaryDirectory() as d:
            fpath, tpath = make_ledgers(d)
            Path(tpath).write_bytes(b'this is not a sqlite file at all' * 4)   # 後段の thumbnail 台帳だけ壊す
            store_dir = Path(d) / 'media'
            for key in R.site_keys('a'):
                p = store_dir / key
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(b'x')
            rc, stdout, stderr = run_main(['remove', '--site', 'a', '--apply', '--store', 'local',
                                           '--store-dir', str(store_dir),
                                           '--favicon-db', fpath, '--thumbnail-db', tpath])
            self.assertEqual(rc, 1)
            self.assertIn('deleted_or_absent=2', stdout)   # 削除の要約は台帳処理より先に出ている
            self.assertIn('失敗した台帳は thumbnail', stderr)   # どの台帳で失敗したかが分かる
            self.assertIn('favicon 台帳の除外は済んでいる', stderr)   # 前段は処理済みで、やり直しは thumbnail だけと分かる
            self.assertIn('やり直しが要るのは thumbnail 台帳についてサイト a', stderr)   # やり直し対象は thumbnail だけと分かる
            self.assertNotIn('まだ試していない台帳も含む', stderr)   # 未試行の台帳は無いので、その旨は言わない
            self.assertIn('台帳の除外は冪等なので、全部をやり直しても安全', stderr)   # 冪等なので再実行が安全な点は残る
            self.assertNotIn('Traceback', stderr)
            fdb = R.favicon.connect(fpath)
            self.assertEqual(fdb.execute("SELECT exclude FROM favicons WHERE site_id='a'").fetchone()[0], 1)   # favicon 側の除外は実際に済んでいる
            fdb.close()
            self.assertFalse(any((store_dir / k).exists() for k in R.site_keys('a')))

    def test_cli_single_ledger_failure_has_no_unattempted_claim(self):
        with tempfile.TemporaryDirectory() as d:
            fpath, _ = make_ledgers(d)
            Path(fpath).write_bytes(b'this is not a sqlite file at all' * 4)   # 存在する台帳は favicon だけ(thumbnail は無い)で、それが失敗する
            store_dir = Path(d) / 'media'
            for key in R.site_keys('a'):
                p = store_dir / key
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(b'x')
            rc, stdout, stderr = run_main(['remove', '--site', 'a', '--apply', '--store', 'local',
                                           '--store-dir', str(store_dir),
                                           '--favicon-db', fpath, '--thumbnail-db', str(Path(d) / 'none.sqlite')])
            self.assertEqual(rc, 1)
            self.assertIn('deleted_or_absent=2', stdout)
            self.assertIn('失敗した台帳は favicon', stderr)
            self.assertIn('済んでいる台帳はない', stderr)
            self.assertIn('やり直しが要るのは favicon 台帳についてサイト a', stderr)   # やり直し対象は失敗した台帳だけと分かる
            self.assertNotIn('まだ試していない台帳も含む', stderr)   # 未試行の台帳は無いので、その旨は言わない
            self.assertIn('台帳の除外は冪等なので、全部をやり直しても安全', stderr)   # 冪等なので再実行が安全な点は残る
            self.assertNotIn('Traceback', stderr)
            self.assertFalse(any((store_dir / k).exists() for k in R.site_keys('a')))

    def test_cli_first_ledger_failure_names_both_ledgers_as_redo(self):
        with tempfile.TemporaryDirectory() as d:
            fpath, tpath = make_ledgers(d)
            Path(fpath).write_bytes(b'this is not a sqlite file at all' * 4)   # 先行する favicon 台帳だけ壊す(thumbnail は未試行になる)
            store_dir = Path(d) / 'media'
            for key in R.site_keys('a'):
                p = store_dir / key
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(b'x')
            rc, stdout, stderr = run_main(['remove', '--site', 'a', '--apply', '--store', 'local',
                                           '--store-dir', str(store_dir),
                                           '--favicon-db', fpath, '--thumbnail-db', tpath])
            self.assertEqual(rc, 1)
            self.assertIn('deleted_or_absent=2', stdout)
            self.assertIn('失敗した台帳は favicon', stderr)
            self.assertIn('済んでいる台帳はない', stderr)   # 先行台帳の失敗なので済んだ台帳は無い
            self.assertIn('やり直しが要るのは favicon・thumbnail 台帳', stderr)   # 未試行の thumbnail もやり直しが要ると分かる
            self.assertIn('まだ試していない台帳も含む', stderr)   # 未試行の thumbnail があるので、その旨を言う
            self.assertIn('全部をやり直しても安全', stderr)   # 冪等なので一括の再実行が安全だと分かる
            self.assertNotIn('favicon 台帳についてサイト a だけ', stderr)   # 「favicon だけ」という不正確な言い方をしない
            self.assertNotIn('Traceback', stderr)
            tdb = R.thumbnail.connect(tpath)
            self.assertEqual(tdb.execute("SELECT exclude FROM thumbs WHERE site_id='a'").fetchone()[0], 0)   # thumbnail は実際に未処理
            tdb.close()
            self.assertFalse(any((store_dir / k).exists() for k in R.site_keys('a')))


if __name__ == '__main__':
    unittest.main()
