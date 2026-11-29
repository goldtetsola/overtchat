import unittest
from evidence import merge_discovery, public_links, usable_text


class EvidenceTests(unittest.TestCase):
    def test_rendered_citations_include_references_autolinks_html_and_parentheses(self):
        report = '''[inline](https://example.org/path_(name))
[reference][source]

[source]: https://example.org/reference "Title"

<https://example.org/auto#section>
<a href="https://example.org/html?a=1&amp;b=2">HTML</a>
Bare https://example.org/bare

```text
[not a citation](https://example.org/code)
```
'''
        self.assertEqual(public_links(report), {'https://example.org/path_(name)', 'https://example.org/reference',
            'https://example.org/auto', 'https://example.org/html?a=1&b=2', 'https://example.org/bare'})
        self.assertEqual(public_links('An uncited claim.'), set())

    def test_blocked_and_empty_pages_cannot_be_evidence(self):
        self.assertFalse(usable_text(None))
        self.assertFalse(usable_text('Too short'))
        self.assertFalse(usable_text('Checking your browser. ' * 100))
        self.assertFalse(usable_text('A required part of this site couldn’t load. Please check your connection, disable any ad blockers, or try using a different browser. ' * 2))
        self.assertTrue(usable_text('Original published source text with useful claims. ' * 20))

    def test_gap_fallback_contributes_new_evidence_with_a_full_free_result_set(self):
        primary = [{'href': f'https://free/{i}', 'body': ''} for i in range(3)]
        fallback = [{'href': 'https://free/0', 'body': ''}, {'href': 'https://extra/source', 'body': ''}]
        merged = merge_discovery(primary, fallback, 3, verification_gap=True)
        self.assertEqual(len(merged), 3)
        self.assertIn('https://extra/source', [row['href'] for row in merged])
        self.assertEqual(merge_discovery(primary, [], 3), primary)


if __name__ == '__main__':
    unittest.main()
