import runpy
import struct
import tempfile
import unittest
import zlib
from pathlib import Path
from unittest.mock import Mock, patch

icons = runpy.run_path(str(Path(__file__).with_name("make-icons.py")))
same = icons["_same"]


def png(alpha):
    return icons["encode_png"](icons["Image"](1, 1, [0.0], [alpha]))


def icns(payload):
    return icons["build_icns"](lambda _: payload)


class BrandCheck(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def test_identical_files_need_no_pixel_decode(self):
        for name, data in [("a.png", png(1)), ("a.icns", icns(png(1)))]:
            path = self.root / name
            path.write_bytes(data)
            with patch.dict(same.__globals__, decode_rgba=Mock(side_effect=AssertionError)):
                self.assertTrue(same(path, data))

    def test_metadata_can_differ_but_pixels_must_match(self):
        original = png(1)
        text = b"tEXtAuthor\x001ma"
        chunk = struct.pack(">I", len(text) - 4) + text + struct.pack(">I", zlib.crc32(text))
        alternative = original[:-12] + chunk + original[-12:]
        for extension, wrap in [("png", bytes), ("icns", icns)]:
            path = self.root / f"a.{extension}"
            path.write_bytes(wrap(alternative))
            self.assertTrue(same(path, wrap(original)))
            path.write_bytes(wrap(png(0)))
            self.assertFalse(same(path, wrap(original)))

    def test_transparent_source_keeps_its_opacity(self):
        path = self.root / "source.png"
        path.write_bytes(png(1))
        self.assertIsNone(icons["load_image"](path).alpha)
        path.write_bytes(png(0))
        self.assertEqual(list(icons["load_image"](path).alpha), [0.0])


if __name__ == "__main__":
    unittest.main()
