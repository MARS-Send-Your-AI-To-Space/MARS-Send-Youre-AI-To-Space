import copy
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


if __name__ == "__main__":
    case = "test_" + sys.argv[1].replace("-", "_")
    if case not in unittest.defaultTestLoader.getTestCaseNames(RealBugs):
        sys.exit(2)
    sys.path.insert(0, "/workspace")
    result = unittest.TextTestRunner().run(RealBugs(case))
    sys.exit(0 if result.wasSuccessful() else 1)
