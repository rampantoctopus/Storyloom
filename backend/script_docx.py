"""Write an editable, two-column Word script."""
from io import BytesIO
import re
from xml.etree import ElementTree as ET
from zipfile import ZIP_DEFLATED, ZipFile

from pydantic import BaseModel

WORD_NAMESPACE = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


class ScriptRun(BaseModel):
    text: str
    strike: bool = False


class ScriptRow(BaseModel):
    video: str
    audio: list[str] = []
    audio_runs: list[list[ScriptRun]] = []


class ScriptDocument(BaseModel):
    title: str
    rows: list[ScriptRow]


def script_docx(script: ScriptDocument) -> bytes:
    def element(parent, name, **attributes):
        return ET.SubElement(parent, f"w:{name}", {f"w:{key}": value for key, value in attributes.items()})

    def paragraph(parent, content, bold=False):
        p = element(parent, "p")
        runs = [ScriptRun(text=content)] if isinstance(content, str) else content
        for part in runs:
            run = element(p, "r")
            if bold or part.strike:
                properties = element(run, "rPr")
                if bold:
                    element(properties, "b")
                if part.strike:
                    element(properties, "strike")
            for index, line in enumerate(part.text.replace("\r\n", "\n").replace("\r", "\n").split("\n")):
                if index:
                    element(run, "br")
                text = element(run, "t")
                text.set("xml:space", "preserve")
                text.text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]", "", line)

    document = ET.Element("w:document", {"xmlns:w": WORD_NAMESPACE})
    body = element(document, "body")
    paragraph(body, script.title, bold=True)
    table = element(body, "tbl")
    properties = element(table, "tblPr")
    element(properties, "tblW", w="5000", type="pct")
    borders = element(properties, "tblBorders")
    for side in ("top", "left", "bottom", "right", "insideH", "insideV"):
        element(borders, side, val="single", sz="4", color="A2A2A2")
    element(properties, "tblLayout", type="fixed")
    grid = element(table, "tblGrid")
    for _ in range(2):
        element(grid, "gridCol", w="4680")

    for index, row in enumerate([ScriptRow(video="Video", audio=["Audio"]), *script.rows]):
        tr = element(table, "tr")
        if index == 0:
            element(element(tr, "trPr"), "tblHeader")
        for paragraphs in ([row.video], row.audio_runs or row.audio or [""]):
            cell = element(tr, "tc")
            cell_properties = element(cell, "tcPr")
            element(cell_properties, "tcW", w="4680", type="dxa")
            if index == 0:
                element(cell_properties, "shd", fill="E9EDF2")
            for content in paragraphs:
                paragraph(cell, content, bold=index == 0)

    section = element(body, "sectPr")
    element(section, "pgSz", w="12240", h="15840")
    element(section, "pgMar", top="1440", right="1440", bottom="1440", left="1440",
            header="720", footer="720", gutter="0")
    result = BytesIO()
    with ZipFile(result, "w", ZIP_DEFLATED) as package:
        package.writestr("[Content_Types].xml", """<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>""")
        package.writestr("_rels/.rels", """<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>""")
        package.writestr("word/document.xml", ET.tostring(document, encoding="utf-8", xml_declaration=True))
    return result.getvalue()
