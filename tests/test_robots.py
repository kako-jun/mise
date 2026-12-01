"""robots.txt の照合(#304): urllib.robotparser は Disallow: /? を全面拒否にする。ネットワーク不要。"""
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).parents[1]
sys.path.insert(0, str(ROOT / 'scripts' / 'pipeline'))
import robots  # noqa: E402

UA = 'MiseResearchBot/0.1 (+https://github.com/kako-jun/mise)'


def can(lines, url, ua=UA):
    return robots.parse(lines).can_fetch(ua, url)


class Robots(unittest.TestCase):
    def test_disallow_query_only_blocks_query_urls(self):
        rules = ['User-agent: *', 'Disallow: /?']
        self.assertTrue(can(rules, 'https://www.google.co.jp/'))
        self.assertFalse(can(rules, 'https://www.google.co.jp/?q=1'))

    def test_disallow_root_still_blocks_everything(self):
        self.assertFalse(can(['User-agent: *', 'Disallow: /'], 'https://a.jp/'))
        self.assertFalse(can(['User-agent: *', 'Disallow: /'], 'https://a.jp/x'))
        self.assertTrue(can(['User-agent: *', 'Disallow: /'], 'https://a.jp/robots.txt'))

    def test_longest_match_and_allow_on_tie(self):
        rules = ['User-agent: *', 'Disallow: /', 'Allow: /$']
        self.assertTrue(can(rules, 'https://a.jp/'))
        self.assertFalse(can(rules, 'https://a.jp/page'))
        self.assertTrue(can(['User-agent: *', 'Disallow: /x', 'Allow: /x'], 'https://a.jp/x'))
        self.assertTrue(can(['User-agent: *', 'Disallow: /a', 'Allow: /a/b'], 'https://a.jp/a/b/c'))

    def test_wildcards(self):
        rules = ['User-agent: *', 'Disallow: /*.php$', 'Disallow: /*?sid=']
        self.assertFalse(can(rules, 'https://a.jp/x.php'))
        self.assertTrue(can(rules, 'https://a.jp/x.php5'))
        self.assertFalse(can(rules, 'https://a.jp/list?sid=3'))

    def test_groups_and_empty_disallow(self):
        rules = ['User-agent: Googlebot', 'Disallow: /', '', 'User-agent: MiseResearchBot', 'Disallow:', '', 'User-agent: *', 'Disallow: /']
        self.assertTrue(can(rules, 'https://a.jp/'))                 # our own group (empty Disallow = allowed)
        self.assertTrue(can(['User-agent: Googlebot', 'Disallow: /'], 'https://a.jp/'))   # another bot's group does not apply
        self.assertTrue(can([], 'https://a.jp/'))
        self.assertEqual(robots.parse(['User-agent: *', 'Crawl-delay: 5']).crawl_delay(UA), 5.0)

    def test_percent_encoding(self):
        self.assertFalse(can(['User-agent: *', 'Disallow: /日本'], 'https://a.jp/%e6%97%a5%e6%9c%ac/x'))

    def test_many_wildcards_do_not_backtrack(self):
        import time
        rules = ['User-agent: *', 'Disallow: /*a*a*a*a*a*a*a*a*a*a*b', 'Disallow: /' + '*' * 500 + 'zz']
        t = time.monotonic()
        self.assertTrue(can(rules, 'https://a.jp/' + 'a' * 5000))
        self.assertFalse(can(rules, 'https://a.jp/' + 'a' * 5000 + 'b'))
        self.assertLess(time.monotonic() - t, 1.0)

    def test_wildcard_matching_cases(self):
        for pattern, path, hit in (('/a*', '/a', True), ('/a*b$', '/ab', True), ('/a*b$', '/abc', False), ('/a*ab$', '/ab', False),
                                   ('/a*ab$', '/aab', True), ('/*.php', '/x.php?y=1', True), ('/$', '/', True), ('/$', '/x', False),
                                   ('/x**y', '/x-y-z', True), ('/*', '/', True)):
            self.assertEqual(not can(['User-agent: *', 'Disallow: ' + pattern], 'https://a.jp' + path), hit, (pattern, path))

    def test_bom_and_records_between_user_agents_stay_on_the_deny_side(self):
        self.assertFalse(can(['﻿User-agent: *', 'Disallow: /'], 'https://a.jp/'))
        for between in ('Sitemap: https://a.jp/sitemap.xml', 'Crawl-delay: 5', 'Host: a.jp'):
            rules = ['User-agent: MiseResearchBot', between, 'User-agent: Other', 'Disallow: /']
            self.assertFalse(can(rules, 'https://a.jp/'), between)
        self.assertFalse(can(['User-agent *', 'Disallow /'], 'https://a.jp/'))

    def test_unreserved_percent_escapes_are_the_same_character(self):
        self.assertFalse(can(['User-agent: *', 'Disallow: /%7Euser/'], 'https://a.jp/~user/x'))
        self.assertFalse(can(['User-agent: *', 'Disallow: /~user/'], 'https://a.jp/%7euser/x'))
        self.assertFalse(can(['User-agent: *', 'Disallow: /abc'], 'https://a.jp/%61bc'))
        self.assertTrue(can(['User-agent: *', 'Disallow: /a%2Fb'], 'https://a.jp/a/b'))   # reserved: not the same URL


if __name__ == '__main__':
    unittest.main()
