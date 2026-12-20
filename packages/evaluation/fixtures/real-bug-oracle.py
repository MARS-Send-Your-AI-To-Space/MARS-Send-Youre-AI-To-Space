import copy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class RealBugs(unittest.TestCase):
    def test_unicode_lines(self):
        from boltons.strutils import iter_splitlines

        self.assertEqual(list(iter_splitlines("a\u2028b\u2029c\r\nd")), ["a", "b", "c", "d"])

    def test_complement_order(self):
        from boltons.setutils import complement

        cab = complement("ab")
        self.assertTrue(cab <= complement("a"))
        self.assertFalse(complement("a") <= cab)
        self.assertTrue(complement("a") >= cab)
        self.assertTrue(cab >= cab)

    def test_bits_width(self):
        from boltons.mathutils import Bits

        self.assertEqual(Bits(3, 2).as_bin(), "11")
        for value, width in [(4, 2), (1, 0)]:
            with self.assertRaises(ValueError):
                Bits(value, width)

    def test_table_headers(self):
        from boltons.tableutils import Table

        self.assertEqual(Table([[]]).to_text(), "")
        self.assertEqual(Table([[], [1]]).to_text(), "1")
        self.assertEqual(Table([[None, "b"], [1, 2]]).to_text().splitlines()[0].split("|")[0].strip(), "None")
        table = Table([[1, 2]], headers=[])
        table.headers = ["a"]
        self.assertEqual([part.strip() for part in table.to_text().splitlines()[0].split("|")], ["a", "None"])

    def test_constant_backoff(self):
        from boltons.iterutils import backoff

        self.assertEqual(backoff(2, 10, count=3, factor=1), [2, 2, 2])
        self.assertEqual(backoff(5, 5, factor=1), [5])
        with self.assertRaises(ValueError):
            backoff(1, 10, factor=1)

    def test_singular_double_s(self):
        from boltons.strutils import singularize

        for word in ("glass", "BOSS", "class", "kiss", "address"):
            self.assertEqual(singularize(word), word)
        self.assertEqual(singularize("Glasses"), "Glass")
        self.assertEqual(singularize("addresses"), "address")

    def test_atomic_pathlike(self):
        from boltons.fileutils import AtomicSaver

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "output.bin"
            with AtomicSaver(path) as handle:
                handle.write(b"data")
            self.assertEqual(path.read_bytes(), b"data")

    def test_multidict_copy(self):
        from boltons.dictutils import OrderedMultiDict

        source = OrderedMultiDict([("x", [1]), ("x", [2])])
        self.assertEqual(copy.copy(source).getlist("x"), [[1], [2]])
        deep = copy.deepcopy(source)
        self.assertEqual(deep.getlist("x"), [[1], [2]])
        deep.getlist("x")[0].append(3)
        self.assertEqual(source.getlist("x"), [[1], [2]])

    def test_indexedset_negative(self):
        from boltons.setutils import IndexedSet

        items = IndexedSet(range(10))
        items.pop(2)
        self.assertEqual(items[-9], 0)
        self.assertEqual(items[-1], 9)
        with self.assertRaises(IndexError):
            items[-10]
        with self.assertRaises(IndexError):
            items.pop(-15)

    def test_indexedset_slicing(self):
        from boltons.setutils import IndexedSet

        items = IndexedSet(range(10))
        items.pop(2)
        self.assertIsInstance(items[1:4], IndexedSet)
        self.assertEqual(list(items[1:4]), [1, 3, 4])
        self.assertEqual(list(items[-3:]), [7, 8, 9])
        self.assertEqual(list(items[2:-1]), [3, 4, 5, 6, 7, 8])

    def test_zero_maxsplit(self):
        from boltons.iterutils import split

        values = [1, None, 2]
        self.assertEqual(split(values, maxsplit=0), [values])
        self.assertEqual(split(iter(values), maxsplit=0), [values])

    def test_human_byte_boundary(self):
        from boltons.strutils import bytes2human

        self.assertEqual(bytes2human(1023), "1023B")
        self.assertEqual(bytes2human(1024), "1K")
        self.assertEqual(bytes2human(1024 ** 2), "1M")
        self.assertEqual(bytes2human(-1024), "-1K")
        self.assertEqual(bytes2human(1024, 2), "1.00K")

    def test_empty_interpose(self):
        from toolz import interpose

        self.assertEqual(list(interpose(".", [])), [])
        self.assertEqual(list(interpose(".", ["a", "b"])), ["a", ".", "b"])

    def run_probe(self, argv, source=None):
        try:
            result = subprocess.run(argv, input=source, text=True, stdout=subprocess.PIPE)
        except FileNotFoundError as exc:
            print(exc, file=sys.stderr)
            self.skipTest(str(exc))
        self.assertEqual(result.returncode, 0)
        return result.stdout

    def javascript(self, checks):
        source = """
            const _ = require('./underscore.js');
            const assert = require('node:assert/strict');
        """ + checks + "\nconsole.log('ok');"
        self.assertEqual(self.run_probe(["node", "--jitless", "-e", source]), "ok\n")

    def test_array_null_wrapper(self):
        self.javascript("""
            assert.equal(_(null).push(3), null);
            assert.equal(_(undefined).join(','), undefined);
            assert.equal(_.chain(null).shift().slice(1).value(), null);
            assert.deepEqual(_.chain([1, 2]).push(3).slice(1).value(), [2, 3]);
        """)

    def test_array_end_count(self):
        self.javascript("""
            for (const pick of [_.first, _.last]) {
                assert.deepEqual(pick([], 2), []);
                assert.deepEqual(pick(null, 0), []);
                assert.equal(pick([]), undefined);
                assert.equal(pick(null), undefined);
            }
            assert.deepEqual(_.first([1, 2, 3], 2), [1, 2]);
            assert.deepEqual(_.last([1, 2, 3], 2), [2, 3]);
        """)

    def test_distinct_iteratee(self):
        self.javascript("""
            const key = function (n) { return n % this.mod; };
            assert.deepEqual(_.uniq([1, 2, 3, 4, 5], true, key, {mod: 2}), [1, 2]);
            assert.deepEqual(_.unique([-2, -1, 0, 1, 2], true, Math.abs), [-2, -1, 0]);
            assert.deepEqual(_.uniq([0, 0, 1, 1, 3], true), [0, 1, 3]);
        """)

    def test_invoke_receiver(self):
        self.javascript("""
            const a = {x: 4, f(n) { return this.x + n; }};
            const b = {x: 6, f(n) { return this.x * n; }};
            assert.deepEqual(_.invoke([a, b], 'f', 2), [6, 12]);
            assert.deepEqual(_.invoke([{a}, {a:b}, {}], ['a', 'f'], 3), [7, 18, undefined]);
            assert.deepEqual(_.invoke([a, b], a.f, 1), [5, 7]);
        """)

    def test_symbol_isnan(self):
        self.javascript("""
            for (const x of [Symbol('not a number'), 'NaN', undefined, 0, Infinity])
                assert.equal(_.isNaN(x), false);
            assert.equal(_.isNaN(NaN), true);
            assert.equal(_.isNaN(Object(NaN)), true);
        """)

    def test_astral_to_array(self):
        self.javascript(r"""
            assert.deepEqual(_.toArray('a\u{1D11E}b\u{20000}'), ['a', '\u{1D11E}', 'b', '\u{20000}']);
            assert.deepEqual(_.toArray('\uD800x\uDC00'), ['\uD800', 'x', '\uDC00']);
            assert.deepEqual(_.toArray(''), []);
            const values = [1, 2];
            assert.deepEqual(_.toArray(values), values);
            assert.notEqual(_.toArray(values), values);
        """)

    def test_nan_search_offset(self):
        self.javascript("""
            const values = [NaN, 1, 2, NaN, 4];
            assert.equal(_.indexOf(values, NaN, 1), 3);
            assert.equal(_.indexOf(values, NaN, -2), 3);
            assert.equal(_.indexOf(values, NaN, 4), -1);
            assert.equal(_.indexOf(values, NaN), 0);
            assert.equal(_.indexOf(values, 4, 2), 4);
        """)

    def test_last_index_inclusive(self):
        self.javascript("""
            const values = [1, 3, 1, 1];
            assert.equal(_.lastIndexOf(values, 1, 0), 0);
            assert.equal(_.lastIndexOf(values, 1, 2), 2);
            assert.equal(_.lastIndexOf(values, 1, -2), 2);
            assert.equal(_.lastIndexOf(values, 1, 30), 3);
            assert.equal(_.lastIndexOf(values, 2, 3), -1);
        """)

    def cjson(self, checks, helpers=""):
        source = """
            #include <assert.h>
            #include <limits.h>
            #include <stdio.h>
            #include <stdlib.h>
            #include <string.h>
            #include "cJSON.h"
        """ + helpers + """
            int main(void) {
        """ + checks + """
                puts("ok");
                return 0;
            }
        """
        self.run_probe(["gcc", "-std=c99", "-I.", "cJSON.c", "-x", "c", "-", "-lm", "-o", "/tmp/check"], source)
        self.assertEqual(self.run_probe(["/tmp/check"]), "ok\n")

    def compare_json(self, checks):
        self.cjson(checks, """
            static int equal(const char *left, const char *right, int sensitive) {
                cJSON *a = cJSON_Parse(left), *b = cJSON_Parse(right);
                assert(a && b);
                int same = cJSON_Compare(a, b, sensitive);
                cJSON_Delete(a);
                cJSON_Delete(b);
                return same;
            }
        """)

    def test_compare_array_length(self):
        self.compare_json("""
            assert(!equal("[1]", "[1,2]", 1));
            assert(!equal("[1,2]", "[1]", 1));
            assert(!equal("[[]]", "[[null]]", 0));
            assert(!equal("[1,2]", "[2,1]", 1));
            assert(equal("[1,[2],true]", "[1,[2],true]", 1));
            assert(equal("[]", "[]", 1));
        """)

    def test_compare_object_keys(self):
        self.compare_json(r"""
            assert(!equal("{\"x\":1}", "{\"x\":1,\"y\":2}", 1));
            assert(!equal("{\"x\":1,\"y\":2}", "{\"x\":1}", 1));
            assert(!equal("{\"k\":{}}", "{\"k\":{\"v\":false}}", 0));
            assert(!equal("{\"k\":1}", "{\"K\":1}", 1));
            assert(equal("{\"k\":1}", "{\"K\":1}", 0));
            assert(equal("{\"x\":1,\"y\":2}", "{\"y\":2,\"x\":1}", 1));
        """)

    def test_object_replacement_name(self):
        self.cjson(r"""
            cJSON *object = cJSON_Parse("{\"one\":1,\"Two\":2}");
            cJSON *first = cJSON_CreateNumber(11), *second = cJSON_CreateNumber(22);
            cJSON_ReplaceItemInObject(object, "ONE", first);
            assert(first->string && strcmp(first->string, "ONE") == 0);
            cJSON_ReplaceItemInObjectCaseSensitive(object, "Two", second);
            assert(second->string && strcmp(second->string, "Two") == 0);
            assert(cJSON_GetObjectItem(object, "one") == first);
            assert(cJSON_GetObjectItemCaseSensitive(object, "Two") == second);
            cJSON_Delete(object);
        """)

    def test_double_roundtrip(self):
        self.cjson("""
            double samples[] = {1.2345678901234567, -0.000000123456789, 0.25, 100};
            for (size_t i = 0; i < sizeof(samples) / sizeof(samples[0]); ++i) {
                cJSON *number = cJSON_CreateNumber(samples[i]);
                char *text = cJSON_PrintUnformatted(number);
                char *end = NULL;
                assert(text && strtod(text, &end) == samples[i] && *end == 0);
                if (samples[i] == 0.25) assert(strcmp(text, "0.25") == 0);
                if (samples[i] == 100) assert(strcmp(text, "100") == 0);
                cJSON_free(text);
                cJSON_Delete(number);
            }
        """)

    def test_number_integer_field(self):
        self.cjson("""
            cJSON *n = cJSON_CreateNumber(0);
            assert(cJSON_SetNumberValue(n, -42.75) == -42.75);
            assert(n->valueint == -42 && n->valuedouble == -42.75);
            cJSON_SetNumberValue(n, 17.5);
            assert(n->valueint == 17 && n->valuedouble == 17.5);
            cJSON_SetNumberValue(n, 1e20);
            assert(n->valueint == INT_MAX && n->valuedouble == 1e20);
            cJSON_SetNumberValue(n, -1e20);
            assert(n->valueint == INT_MIN && n->valuedouble == -1e20);
            cJSON_Delete(n);
        """)

    def perl(self, checks):
        source = checks + '\nprint "ok\\n";'
        self.assertEqual(self.run_probe(["perl", "-Ilib", "-MYAML::Tiny", "-e", source]), "ok\n")

    def test_block_indentation(self):
        self.perl(r"""
            my $doc = YAML::Tiny->read_string("a: |\n  first\n     nested\n  last\nb: next\n");
            die unless $doc->[0]{a} eq "first\n   nested\nlast\n";
            die unless $doc->[0]{b} eq "next";
            my $list = YAML::Tiny->read_string("- |\n  a\n    b\n- |\n    c\n     d\n");
            die unless $list->[0][0] eq "a\n  b\n" && $list->[0][1] eq "c\n d\n";
        """)

    def test_document_final_newline(self):
        self.perl(r"""
            for my $suffix ("", "\n") {
                my $docs = YAML::Tiny->read_string("---\na: first\n---\n- last" . $suffix);
                die unless @$docs == 2 && $docs->[0]{a} eq "first" && $docs->[1][0] eq "last";
            }
        """)

    def test_dump_special_keys(self):
        self.perl(r"""
            my $text = YAML::Tiny->new({"two words" => "a", "#tag" => "b", plain => "c"})->write_string;
            die unless $text =~ /^'two words': a$/m && $text =~ /^'#tag': b$/m && $text =~ /^plain: c$/m;
            my $doc = YAML::Tiny->read_string($text);
            die unless $doc->[0]{"#tag"} eq "b" && $doc->[0]{"two words"} eq "a";
        """)

    def test_colon_key(self):
        self.perl(r"""
            my $doc = YAML::Tiny->read_string("dbi:SQLite::\n  name: demo\nplain: value\n");
            die unless $doc->[0]{"dbi:SQLite:"}{name} eq "demo" && $doc->[0]{plain} eq "value";
        """)


if __name__ == "__main__":
    case = "test_" + sys.argv[1].replace("-", "_")
    if case not in unittest.defaultTestLoader.getTestCaseNames(RealBugs):
        sys.exit(2)
    sys.path.insert(0, "/workspace")
    result = unittest.TextTestRunner().run(RealBugs(case))
    if result.skipped:
        sys.exit(2)
    sys.exit(0 if result.wasSuccessful() else 1)
