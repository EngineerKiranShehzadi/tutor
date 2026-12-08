import io
import json
import unittest
import tempfile
import subprocess
from pathlib import Path
from unittest.mock import patch

from render_document_visuals import visual_pages, slide_visual_indexes, identify_docx_pages


class VisualDocumentTest(unittest.TestCase):
    def test_pdf_with_vector_flowchart(self):
        import fitz
        document = fitz.open()
        page = document.new_page(width=400, height=300)
        for x in (20, 125, 230):
            page.draw_rect(fitz.Rect(x, 70, x + 85, 125), color=(0, 0, 0))
        page.draw_line((105, 96), (125, 96), color=(0, 0, 0))
        page.draw_line((210, 96), (230, 96), color=(0, 0, 0))
        data = document.tobytes()
        visual = visual_pages(data, ".pdf", 30)["pages"]
        self.assertEqual(len(visual), 1)
        self.assertEqual(visual[0]["locator"], "Page 1")
        self.assertTrue(len(visual[0]["image"]) > 100)
        self.assertEqual(visual_pages(data, ".pdf", 30)["pages"][0]["locator"], "Page 1")
        report = visual_pages(data, ".pdf", 1)
        self.assertEqual(report["total"], 1)
        self.assertEqual(visual_pages(data, ".pdf", 1, offset=1)["pages"], [])

    def test_pdf_text_only_does_not_trigger_vision(self):
        import fitz
        document = fitz.open()
        page = document.new_page(width=300, height=300)
        page.insert_text((40, 40), "Lecture on variables and loops", fontsize=14)
        self.assertEqual(visual_pages(document.tobytes(), ".pdf", 30)["pages"], [])

    def test_docx_gate_skips_native_text_and_tables_keeps_images(self):
        # A Word page whose content is native text or a table (vector grid, no
        # raster image) is already captured by python-docx, so it must not be
        # sent to vision; only real embedded images or blank/scanned pages do.
        import fitz
        document = fitz.open()
        # Page 1: text only
        document.new_page().insert_text((72, 100), "Course Learning Outcomes\nPoint one")
        # Page 2: text + a table grid drawn as vector rectangles
        table = document.new_page()
        table.insert_text((72, 60), "Sample 24 Hours Schedule")
        for r in range(11):
            table.draw_rect(fitz.Rect(72, 80 + r * 18, 320, 98 + r * 18))
        # Page 3: text + an embedded raster image
        image = document.new_page()
        image.insert_text((72, 60), "A figure")
        pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 40, 40))
        pix.set_rect(pix.irect, (200, 120, 80))
        image.insert_image(fitz.Rect(72, 80, 152, 160), pixmap=pix)
        # Page 4: blank (no text, no image) — scanned-like
        document.new_page()
        selected, skipped = identify_docx_pages(document)
        self.assertEqual(selected, [2, 3])  # image page + blank page
        self.assertEqual(skipped, [0, 1])   # text page + table page

    def test_pptx_detects_flowchart_shapes(self):
        from pptx import Presentation
        from pptx.enum.shapes import MSO_SHAPE
        from pptx.util import Inches
        deck = Presentation()
        slide = deck.slides.add_slide(deck.slide_layouts[6])
        slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(1), Inches(1), Inches(2), Inches(1))
        slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(4), Inches(1), Inches(2), Inches(1))
        deck.slides.add_slide(deck.slide_layouts[6])
        output = io.BytesIO()
        deck.save(output)
        self.assertEqual(slide_visual_indexes(output.getvalue(), ".pptx"), [0])

    def test_rendered_pptx_and_legacy_ppt_preserve_slide_locator(self):
        import pymupdf
        from pptx import Presentation
        from pptx.enum.shapes import MSO_SHAPE
        from pptx.util import Inches
        from extract_document import extract

        deck = Presentation()
        slide = deck.slides.add_slide(deck.slide_layouts[6])
        for index, label in enumerate(("Start", "End")):
            slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(index + 1), Inches(1), Inches(2), Inches(1)).text = label
        pptx = io.BytesIO()
        deck.save(pptx)
        pdf = pymupdf.open()
        pdf.new_page().insert_text((30, 30), "Start")
        pdf_bytes = pdf.tobytes()
        legacy = bytes.fromhex("D0CF11E0A1B11AE1") + b"test-content"

        def office(command, **kwargs):
            self.assertIn("--headless", command)
            self.assertTrue(any(arg.startswith("-env:UserInstallation=file:") for arg in command))
            self.assertEqual(kwargs["timeout"], 25)
            source = Path(command[-1])
            dest = Path(command[command.index("--outdir") + 1])
            target = command[command.index("--convert-to") + 1]
            if target == "pptx":
                self.assertEqual(source.read_bytes(), legacy)
                (dest / f"{source.stem}.pptx").write_bytes(pptx.getvalue())
            else:
                self.assertEqual(target, "pdf:impress_pdf_Export")
                (dest / f"{source.stem}.pdf").write_bytes(pdf_bytes)
            return subprocess.CompletedProcess(command, 0, stdout=b"", stderr=b"")

        with patch("shutil.which", return_value="/fake/soffice"), patch("subprocess.run", side_effect=office):
            for raw, extension in [(pptx.getvalue(), ".pptx"), (legacy, ".ppt")]:
                self.assertEqual(extract(raw, extension, include_empty=True)["units"][0]["locator"], "Slide 1")
                result = visual_pages(raw, extension, 1)
                self.assertEqual(result["total"], 1)
                self.assertEqual([page["locator"] for page in result["pages"]], ["Slide 1"])
                self.assertEqual(visual_pages(raw, extension, 1, offset=1)["pages"], [])

    def test_legacy_ppt_rejects_non_ole(self):
        with self.assertRaisesRegex(ValueError, "not a legacy PowerPoint"):
            visual_pages(b"invalid ppt", ".ppt", 30)


if __name__ == "__main__":
    unittest.main(verbosity=2)
