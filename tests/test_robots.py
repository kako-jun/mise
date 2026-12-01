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


if __name__ == '__main__':
    unittest.main()
