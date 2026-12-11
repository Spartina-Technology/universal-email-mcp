"""Deterministic stdlib Sunlit-Paper Draw.io XML -> portable SVG compiler & validator.

100% generic (contains zero repository-specific private identifiers).
Compiles editable Draw.io XML (`mxfile` / `mxGraphModel`) into crisp, GitHub-safe
standalone SVGs using pure `<text>`/`<tspan>` (zero `<foreignObject>`), opaque
Sunlit Paper (`#F7F5F0`) backgrounds, soft card elevation, semantic multi-accent
zones, circular numbered step badges (`01..06`), orthogonal rounded connectors,
white-pill edge labels, and a built-in static `--check` validator.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass, field
from html import escape, unescape
from html.parser import HTMLParser
import math
from pathlib import Path
import re
import sys
import xml.etree.ElementTree as ET

SVG_NS_URI = "http://www.w3.org/2000/svg"
SVG_NS = {"svg": SVG_NS_URI}

PAPER_BG = "#f7f5f0"
CARD_BG = "#fffdf9"
FOOTER_BG = "#efece4"
BORDER_HAIRLINE = "#d6d1c4"
INK_PRIMARY = "#1b1e23"
INK_BODY = "#2e3440"
INK_MUTED = "#525b6b"

FONT_SANS = "'Inter', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei', system-ui, -apple-system, sans-serif"
FONT_MONO = "'JetBrains Mono', 'Cascadia Code', 'SFMono-Regular', Consolas, ui-monospace, monospace"

# Approved Sunlit Paper semantic accent hues (solid / zone-fill / border / deep-ink)
SEMANTIC_HUE_FAMILIES: dict[str, set[str]] = {
    "cobalt": {"#1d4ed8", "#eef4ff", "#eff6ff", "#93c5fd", "#1e3a8a"},
    "terracotta": {"#ea580c", "#fff3ec", "#fff7ed", "#fdba74", "#9a3412"},
    "emerald": {"#15803d", "#ecfdf3", "#f0fdf4", "#86efac", "#166534"},
    "ochre": {"#ca8a04", "#fef9e7", "#fefce8", "#fde047", "#854d0e"},
    "indigo": {"#4338ca", "#eef2ff", "#a5b4fc", "#3730a3"},
    "crimson": {"#b91c1c", "#fef2f2", "#fca5a5", "#7f1d1d"},
}

# Strictly generic leak check (RFC 1918 LAN IPs, OS user/data paths, generic secret prefixes).
GENERIC_LEAK_RE = re.compile(
    r"(?<!\d)(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?!\d)"
    r"|(?<![A-Za-z0-9_])/(?:home|Users|data|opt)/[A-Za-z0-9._-]+"
    r"|(?i:[A-Z]:\\(?:Users|Desktop)\\[^\s\"'<>]+)"
    r"|\b(?:ghp_[A-Za-z0-9]{20,}|ghu_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b"
    r"|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"
)

ZONE_PREFIXES = ("zone", "lane", "pool", "group", "panel")
CHROME_PREFIXES = ("hdr", "ftr", "title", "subtitle", "legend", "bg")
BADGE_PREFIXES = ("badge", "step")


@dataclass(frozen=True)
class TextSpan:
    text: str
    bold: bool = False
    italic: bool = False
    code: bool = False
    color: str | None = None
    font_size: float | None = None


@dataclass
class VertexNode:
    cell_id: str
    parent_id: str
    value: str
    style: dict[str, str]
    x: float
    y: float
    w: float
    h: float
    role: str = "card"  # header | footer | zone | card | step-badge | edge-label


@dataclass
class EdgeLink:
    cell_id: str
    source: str | None
    target: str | None
    value: str
    style: dict[str, str]
    points: list[tuple[float, float]] = field(default_factory=list)
    source_pt: tuple[float, float] | None = None
    target_pt: tuple[float, float] | None = None
    label_pos: tuple[float, float] | None = None
    label_offset: tuple[float, float] = (0.0, 0.0)


class _HtmlLiteParser(HTMLParser):
    """Parse Draw.io HTML-lite value strings into styled text lines preserving spaces."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=False)
        self.lines: list[list[TextSpan]] = [[]]
        self.bold_depth = 0
        self.italic_depth = 0
        self.code_depth = 0
        self.color_stack: list[str] = []
        self.size_stack: list[float] = []

    def _newline(self) -> None:
        self.lines.append([])

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if t in ("b", "strong"):
            self.bold_depth += 1
        elif t in ("i", "em"):
            self.italic_depth += 1
        elif t == "code":
            self.code_depth += 1
        elif t in ("font", "span"):
            col = attr_map.get("color", "").strip()
            style_str = attr_map.get("style", "")
            if not col and "color:" in style_str:
                m = re.search(r"color\s*:\s*([^;]+)", style_str, re.I)
                if m:
                    col = m.group(1).strip()
            if col:
                self.color_stack.append(col)
            m_sz = re.search(r"font-size\s*:\s*([0-9.]+)", style_str, re.I)
            if m_sz:
                self.size_stack.append(float(m_sz.group(1)))
        elif t == "br":
            self._newline()
        elif t in ("div", "p") and self.lines[-1]:
            self._newline()

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in ("b", "strong") and self.bold_depth > 0:
            self.bold_depth -= 1
        elif t in ("i", "em") and self.italic_depth > 0:
            self.italic_depth -= 1
        elif t == "code" and self.code_depth > 0:
            self.code_depth -= 1
        elif t in ("font", "span"):
            if self.color_stack:
                self.color_stack.pop()
            if self.size_stack:
                self.size_stack.pop()
        elif t in ("div", "p") and self.lines[-1]:
            self._newline()

    def handle_data(self, data: str) -> None:
        self._push_text(data)

    def handle_entityref(self, name: str) -> None:
        if name == "nbsp":
            self._push_text(" ")
        else:
            self._push_text(unescape(f"&{name};"))

    def handle_charref(self, name: str) -> None:
        self._push_text(unescape(f"&#{name};"))

    def _push_text(self, chunk: str) -> None:
        parts = chunk.replace("\r\n", "\n").replace("\r", "\n").split("\n")
        for idx, part in enumerate(parts):
            if idx > 0:
                self._newline()
            if not part:
                continue
            self.lines[-1].append(
                TextSpan(
                    text=part,
                    bold=self.bold_depth > 0,
                    italic=self.italic_depth > 0,
                    code=self.code_depth > 0,
                    color=self.color_stack[-1] if self.color_stack else None,
                    font_size=self.size_stack[-1] if self.size_stack else None,
                )
            )


def parse_style(style_str: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for token in (style_str or "").split(";"):
        token = token.strip()
        if not token:
            continue
        if "=" in token:
            k, v = token.split("=", 1)
            out[k.strip()] = v.strip()
        else:
            out[token] = "1"
    return out


def parse_html_lines(raw_value: str) -> list[list[TextSpan]]:
    if not raw_value:
        return []
    parser = _HtmlLiteParser()
    parser.feed(raw_value)
    parser.close()
    # Trim trailing completely empty lines while keeping intentional blank spacers between lines
    lines = parser.lines
    while lines and not any(s.text.strip() for s in lines[-1]):
        lines.pop()
    while lines and not any(s.text.strip() for s in lines[0]):
        lines.pop(0)
    return lines


def is_cjk(ch: str) -> bool:
    cp = ord(ch)
    return (
        0x4E00 <= cp <= 0x9FFF
        or 0x3400 <= cp <= 0x4DBF
        or 0x3000 <= cp <= 0x303F
        or 0xFF00 <= cp <= 0xFFEF
    )


def estimate_text_px(text: str, font_px: float, bold: bool = False) -> float:
    """Estimate rendered pixel width proportional to font_px (7.6px Latin / 13.5px CJK at 13px)."""
    scale = font_px / 13.0
    bold_factor = 1.04 if bold else 1.0
    total = 0.0
    for ch in text:
        if is_cjk(ch):
            total += 13.5 * scale
        elif ch in "ilI1.,:;|!`' ":
            total += 4.2 * scale
        elif ch in "mwMW@%":
            total += 9.8 * scale
        else:
            total += 7.6 * scale
    return total * bold_factor


def _wrap_spans(spans: list[TextSpan], max_width_px: float, default_font_px: float) -> list[list[TextSpan]]:
    """Word-wrap styled spans while strictly preserving inter-word spaces (zero glued words)."""
    if not spans:
        return [[]]
    # Tokenize each span into space-preserving atoms (words, spaces, or single CJK chars)
    atoms: list[TextSpan] = []
    for sp in spans:
        buf = ""
        for ch in sp.text:
            if is_cjk(ch):
                if buf:
                    atoms.append(TextSpan(buf, sp.bold, sp.italic, sp.code, sp.color, sp.font_size))
                    buf = ""
                atoms.append(TextSpan(ch, sp.bold, sp.italic, sp.code, sp.color, sp.font_size))
            elif ch == " ":
                if buf:
                    atoms.append(TextSpan(buf, sp.bold, sp.italic, sp.code, sp.color, sp.font_size))
                    buf = ""
                atoms.append(TextSpan(" ", sp.bold, sp.italic, sp.code, sp.color, sp.font_size))
            else:
                buf += ch
        if buf:
            atoms.append(TextSpan(buf, sp.bold, sp.italic, sp.code, sp.color, sp.font_size))

    wrapped: list[list[TextSpan]] = [[]]
    cur_w = 0.0
    for atom in atoms:
        fp = atom.font_size or default_font_px
        aw = estimate_text_px(atom.text, fp, atom.bold)
        if wrapped[-1] and cur_w + aw > max_width_px and atom.text != " ":
            # Strip trailing pure-space atom on previous line
            while wrapped[-1] and wrapped[-1][-1].text == " ":
                wrapped[-1].pop()
            wrapped.append([])
            cur_w = 0.0
        if not wrapped[-1] and atom.text == " ":
            continue
        # Merge adjacent atoms with identical formatting to keep SVG clean
        if wrapped[-1]:
            prev = wrapped[-1][-1]
            if (
                prev.bold == atom.bold
                and prev.italic == atom.italic
                and prev.code == atom.code
                and prev.color == atom.color
                and prev.font_size == atom.font_size
            ):
                wrapped[-1][-1] = TextSpan(
                    prev.text + atom.text,
                    prev.bold,
                    prev.italic,
                    prev.code,
                    prev.color,
                    prev.font_size,
                )
            else:
                wrapped[-1].append(atom)
        else:
            wrapped[-1].append(atom)
        cur_w += aw
    return [ln for ln in wrapped if ln] or [[]]


def _classify_vertex(cell_id: str, style: dict[str, str]) -> str:
    cid = cell_id.lower()
    if style.get("edgeLabel") == "1":
        return "edge-label"
    if style.get("stepBadge") == "1" or (
        style.get("ellipse") == "1" and (cid.startswith(BADGE_PREFIXES) or style.get("aspect") == "fixed")
    ):
        return "step-badge"
    if style.get("role") in ("header", "footer", "zone", "card", "step-badge"):
        return style["role"]
    if cid.startswith(("hdr", "title", "subtitle")):
        return "header"
    if cid.startswith(("ftr", "legend")):
        return "footer"
    if style.get("container") == "1" or style.get("swimlane") == "1" or cid.startswith(ZONE_PREFIXES):
        return "zone"
    if style.get("fillColor", "").lower() == "none" and style.get("strokeColor", "").lower() == "none":
        return "header"
    return "card"


def _parse_drawio(drawio_path: Path) -> tuple[float, float, str, list[VertexNode], list[EdgeLink]]:
    raw = drawio_path.read_text(encoding="utf-8")
    root = ET.fromstring(raw)
    model = root.find(".//mxGraphModel")
    if model is None:
        raise ValueError(f"{drawio_path.name}: missing <mxGraphModel>")
    width = float(model.get("pageWidth", "1160"))
    height = float(model.get("pageHeight", "680"))
    bg = (model.get("background") or PAPER_BG).strip()

    raw_vertices: dict[str, VertexNode] = {}
    edge_labels_by_parent: dict[str, tuple[str, tuple[float, float]]] = {}
    edges: list[EdgeLink] = []

    for cell in model.findall(".//mxCell"):
        cid = cell.get("id", "")
        if cid in ("0", "1") or not cid:
            continue
        parent_id = cell.get("parent", "1")
        style = parse_style(cell.get("style", ""))
        val = cell.get("value", "")
        geom = cell.find("mxGeometry")

        if cell.get("vertex") == "1":
            role = _classify_vertex(cid, style)
            if role == "edge-label":
                ox, oy = 0.0, 0.0
                if geom is not None:
                    off = geom.find("mxPoint[@as='offset']")
                    if off is not None:
                        ox = float(off.get("x", "0"))
                        oy = float(off.get("y", "0"))
                edge_labels_by_parent[parent_id] = (val, (ox, oy))
                continue
            if geom is None:
                continue
            x = float(geom.get("x", "0"))
            y = float(geom.get("y", "0"))
            w = float(geom.get("width", "0"))
            h = float(geom.get("height", "0"))
            raw_vertices[cid] = VertexNode(cid, parent_id, val, style, x, y, w, h, role=role)
        elif cell.get("edge") == "1":
            pts: list[tuple[float, float]] = []
            src_pt: tuple[float, float] | None = None
            tgt_pt: tuple[float, float] | None = None
            lbl_off = (0.0, 0.0)
            if geom is not None:
                for p_el in geom.findall("mxPoint"):
                    as_attr = p_el.get("as", "")
                    px = float(p_el.get("x", "0"))
                    py = float(p_el.get("y", "0"))
                    if as_attr == "sourcePoint":
                        src_pt = (px, py)
                    elif as_attr == "targetPoint":
                        tgt_pt = (px, py)
                    elif as_attr == "offset":
                        lbl_off = (px, py)
                arr = geom.find("Array[@as='points']")
                if arr is not None:
                    for mp in arr.findall("mxPoint"):
                        pts.append((float(mp.get("x", "0")), float(mp.get("y", "0"))))
            edges.append(
                EdgeLink(
                    cell_id=cid,
                    source=cell.get("source"),
                    target=cell.get("target"),
                    value=val,
                    style=style,
                    points=pts,
                    source_pt=src_pt,
                    target_pt=tgt_pt,
                    label_offset=lbl_off,
                )
            )

    # Resolve parent-relative coordinates cleanly for children nested inside containers/zones
    resolved_cache: dict[str, tuple[float, float]] = {}

    def _abs_origin(vid: str) -> tuple[float, float]:
        if vid in resolved_cache:
            return resolved_cache[vid]
        node = raw_vertices[vid]
        if node.parent_id in raw_vertices and node.parent_id != vid:
            px, py = _abs_origin(node.parent_id)
            res = (px + node.x, py + node.y)
        else:
            res = (node.x, node.y)
        resolved_cache[vid] = res
        return res

    vertices: list[VertexNode] = []
    for vid, node in raw_vertices.items():
        ax, ay = _abs_origin(vid)
        node.x, node.y = ax, ay
        vertices.append(node)

    # Attach separate Draw.io edgeLabel child cells onto their parent edge
    for edge in edges:
        if edge.cell_id in edge_labels_by_parent:
            lval, loff = edge_labels_by_parent[edge.cell_id]
            if not edge.value:
                edge.value = lval
            if edge.label_offset == (0.0, 0.0):
                edge.label_offset = loff

    return width, height, bg, vertices, edges


def _anchor_point(node: VertexNode, fx: float | None, fy: float | None, toward: tuple[float, float]) -> tuple[float, float]:
    if fx is not None and fy is not None:
        return (node.x + node.w * fx, node.y + node.h * fy)
    cx, cy = node.x + node.w / 2.0, node.y + node.h / 2.0
    dx, dy = toward[0] - cx, toward[1] - cy
    if abs(dx) >= abs(dy):
        return (node.x + node.w if dx >= 0 else node.x, cy)
    return (cx, node.y + node.h if dy >= 0 else node.y)


def _build_orthogonal_polyline(edge: EdgeLink, vmap: dict[str, VertexNode]) -> list[tuple[float, float]]:
    src_node = vmap.get(edge.source or "")
    tgt_node = vmap.get(edge.target or "")
    exit_x = float(edge.style["exitX"]) if "exitX" in edge.style else None
    exit_y = float(edge.style["exitY"]) if "exitY" in edge.style else None
    entry_x = float(edge.style["entryX"]) if "entryX" in edge.style else None
    entry_y = float(edge.style["entryY"]) if "entryY" in edge.style else None

    if src_node and tgt_node:
        tgt_c = edge.points[0] if edge.points else (tgt_node.x + tgt_node.w / 2.0, tgt_node.y + tgt_node.h / 2.0)
        src_c = edge.points[-1] if edge.points else (src_node.x + src_node.w / 2.0, src_node.y + src_node.h / 2.0)
        p0 = _anchor_point(src_node, exit_x, exit_y, tgt_c)
        p1 = _anchor_point(tgt_node, entry_x, entry_y, src_c)
    else:
        p0 = edge.source_pt or (edge.points[0] if edge.points else (0.0, 0.0))
        p1 = edge.target_pt or (edge.points[-1] if edge.points else p0)

    pts = [p0, *edge.points, p1]
    # Remove consecutive duplicate points
    dedup: list[tuple[float, float]] = []
    for p in pts:
        if not dedup or math.hypot(p[0] - dedup[-1][0], p[1] - dedup[-1][1]) > 0.5:
            dedup.append(p)
    # If only 2 points and neither horizontal nor vertical, add a clean orthogonal dogleg
    if len(dedup) == 2 and abs(dedup[0][0] - dedup[1][0]) > 2 and abs(dedup[0][1] - dedup[1][1]) > 2:
        mx = (dedup[0][0] + dedup[1][0]) / 2.0
        dedup = [dedup[0], (mx, dedup[0][1]), (mx, dedup[1][1]), dedup[1]]
    return dedup


def _rounded_svg_path(pts: list[tuple[float, float]], radius: float = 8.0) -> str:
    if not pts:
        return ""
    if len(pts) == 1:
        return f"M {pts[0][0]:.1f} {pts[0][1]:.1f}"
    parts = [f"M {pts[0][0]:.1f} {pts[0][1]:.1f}"]
    for i in range(1, len(pts) - 1):
        p_prev, p_cur, p_next = pts[i - 1], pts[i], pts[i + 1]
        v1 = (p_cur[0] - p_prev[0], p_cur[1] - p_prev[1])
        v2 = (p_next[0] - p_cur[0], p_next[1] - p_cur[1])
        l1 = math.hypot(*v1)
        l2 = math.hypot(*v2)
        if l1 < 1.0 or l2 < 1.0:
            parts.append(f"L {p_cur[0]:.1f} {p_cur[1]:.1f}")
            continue
        r = min(radius, l1 / 2.0, l2 / 2.0)
        b_start = (p_cur[0] - v1[0] / l1 * r, p_cur[1] - v1[1] / l1 * r)
        b_end = (p_cur[0] + v2[0] / l2 * r, p_cur[1] + v2[1] / l2 * r)
        parts.append(f"L {b_start[0]:.1f} {b_start[1]:.1f}")
        parts.append(f"Q {p_cur[0]:.1f} {p_cur[1]:.1f} {b_end[0]:.1f} {b_end[1]:.1f}")
    parts.append(f"L {pts[-1][0]:.1f} {pts[-1][1]:.1f}")
    return " ".join(parts)


def _polyline_midpoint(pts: list[tuple[float, float]]) -> tuple[float, float]:
    if not pts:
        return (0.0, 0.0)
    if len(pts) == 1:
        return pts[0]
    segs = [math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) for i in range(len(pts) - 1)]
    total = sum(segs)
    if total <= 0.0:
        return pts[0]
    half = total / 2.0
    acc = 0.0
    for i, slen in enumerate(segs):
        if acc + slen >= half and slen > 0:
            t = (half - acc) / slen
            return (
                pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t,
                pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t,
            )
        acc += slen
    return pts[-1]


def _render_tspan_line(spans: list[TextSpan], default_color: str) -> str:
    pieces: list[str] = []
    for sp in spans:
        attrs: list[str] = []
        if sp.bold:
            attrs.append('font-weight="700"')
        if sp.italic:
            attrs.append('font-style="italic"')
        if sp.code:
            attrs.append(f'font-family="{FONT_MONO}"')
        if sp.color and sp.color.lower() != default_color.lower():
            attrs.append(f'fill="{escape(sp.color, quote=True)}"')
        if sp.font_size is not None:
            attrs.append(f'font-size="{sp.font_size:g}"')
        attr_str = (" " + " ".join(attrs)) if attrs else ""
        pieces.append(f'<tspan xml:space="preserve"{attr_str}>{escape(sp.text)}</tspan>')
    return "".join(pieces)


def _rects_overlap(a: tuple[float, float, float, float], b: tuple[float, float, float, float], pad: float = 0.0) -> bool:
    return (a[0] + pad) < (b[2] - pad) and (a[2] - pad) > (b[0] + pad) and (a[1] + pad) < (b[3] - pad) and (a[3] - pad) > (b[1] + pad)


def render_drawio_to_svg(
    drawio_path: Path,
    *,
    overflow_warnings: list[str] | None = None,
) -> str:
    width, height, bg, vertices, edges = _parse_drawio(drawio_path)
    vmap = {v.cell_id: v for v in vertices}

    # Collect unique arrow colors for crisp colored SVG markers
    arrow_colors: dict[str, str] = {}

    def _marker_id(hex_col: str) -> str:
        key = re.sub(r"[^a-zA-Z0-9]", "", hex_col.lower()) or "ink"
        mid = f"arrow-{key}"
        arrow_colors[mid] = hex_col
        return mid

    # Layer order: zones -> headers/footers -> cards -> edges -> step-badges
    zones = [v for v in vertices if v.role == "zone"]
    headers = [v for v in vertices if v.role == "header"]
    footers = [v for v in vertices if v.role == "footer"]
    cards = [v for v in vertices if v.role == "card"]
    badges = [v for v in vertices if v.role == "step-badge"]

    body_svg: list[str] = []

    # 1. Opaque Sunlit Paper background + crisp warm frame
    body_svg.append(
        f'  <rect data-role="canvas-bg" x="0" y="0" width="{width:g}" height="{height:g}" '
        f'rx="12" fill="{escape(bg, quote=True)}" stroke="{BORDER_HAIRLINE}" stroke-width="1"/>'
    )

    def _emit_box_text(
        node: VertexNode,
        *,
        pad_x: float,
        pad_y: float,
        default_font_px: float,
        default_color: str,
        valign: str,
        align: str,
        is_badge: bool = False,
    ) -> list[str]:
        raw_lines = parse_html_lines(node.value)
        if not raw_lines:
            return []
        avail_w = max(20.0, node.w - 2.0 * pad_x)
        # First line in a card is typically a bold 15px title when style doesn't override
        wrapped_lines: list[tuple[list[TextSpan], float]] = []
        for idx, spans in enumerate(raw_lines):
            first_bold = idx == 0 and node.role == "card" and all(s.bold for s in spans if s.text.strip())
            line_fp = (
                spans[0].font_size
                if spans and spans[0].font_size is not None
                else (15.0 if first_bold and default_font_px < 15.0 else default_font_px)
            )
            if is_badge:
                wrapped_lines.append((spans, line_fp))
            else:
                for wline in _wrap_spans(spans, avail_w / 1.15, line_fp):
                    wrapped_lines.append((wline, line_fp))

        # Clipping validation (font-scaled)
        total_h = sum(fp * 1.38 for _, fp in wrapped_lines)
        if overflow_warnings is not None and not is_badge and node.role in ("card", "zone", "footer"):
            if node.role == "zone" and len(wrapped_lines) > 1:
                overflow_warnings.append(
                    f"zone {node.cell_id!r} header wrapped to {len(wrapped_lines)} lines (keep zone headers concise on 1 line)"
                )
            if node.role == "card" and total_h > (node.h - 14.0):
                overflow_warnings.append(
                    f"node {node.cell_id!r} vertical text height {total_h:.1f}px exceeds box height {node.h - 14.0:.1f}px"
                )
            for wline, fp in wrapped_lines:
                plain = "".join(s.text for s in wline)
                any_bold = any(s.bold for s in wline)
                est_w = estimate_text_px(plain, fp, bold=any_bold) * 1.15
                limit_w = node.w - 20.0 if node.role == "card" else node.w - 16.0
                if est_w > limit_w:
                    overflow_warnings.append(
                        f"node {node.cell_id!r} line {plain[:40]!r} width {est_w:.1f}px exceeds {limit_w:.1f}px"
                    )

        if align == "center":
            tx = node.x + node.w / 2.0
            anchor = "middle"
        elif align == "right":
            tx = node.x + node.w - pad_x
            anchor = "end"
        else:
            tx = node.x + pad_x
            anchor = "start"

        if valign == "middle" or is_badge:
            start_y = node.y + (node.h - total_h) / 2.0
        else:
            start_y = node.y + pad_y

        out: list[str] = []
        cursor_y = start_y
        is_mono = is_badge or "mono" in node.style.get("fontFamily", "").lower()
        fam = FONT_MONO if is_mono else FONT_SANS
        role_weight = "700" if (is_badge or node.style.get("fontStyle") == "1") else "400"

        for wline, fp in wrapped_lines:
            baseline_y = cursor_y + fp * 0.92 if not is_badge else node.y + node.h / 2.0 + fp * 0.36
            out.append(
                f'    <text x="{tx:.1f}" y="{baseline_y:.1f}" text-anchor="{anchor}" '
                f'font-family="{fam}" font-size="{fp:g}" font-weight="{role_weight}" '
                f'fill="{escape(default_color, quote=True)}">{_render_tspan_line(wline, default_color)}</text>'
            )
            cursor_y += fp * 1.38
        return out

    # 2. Tinted Architectural Zones
    for z in zones:
        fill = z.style.get("fillColor", "#eef4ff")
        stroke = z.style.get("strokeColor", "#93c5fd")
        sw = z.style.get("strokeWidth", "1.5")
        fcol = z.style.get("fontColor", "#1e3a8a")
        fp = float(z.style.get("fontSize", "15"))
        dash = ' stroke-dasharray="6 4"' if z.style.get("dashed") == "1" else ""
        rx = "12"
        body_svg.append(
            f'  <g data-role="zone" data-vertex="{escape(z.cell_id, quote=True)}" '
            f'data-bbox="{z.x:g},{z.y:g},{z.w:g},{z.h:g}">'
        )
        body_svg.append(
            f'    <rect x="{z.x:g}" y="{z.y:g}" width="{z.w:g}" height="{z.h:g}" rx="{rx}" '
            f'fill="{escape(fill, quote=True)}" stroke="{escape(stroke, quote=True)}" stroke-width="{sw}"{dash}/>'
        )
        body_svg.extend(
            _emit_box_text(
                z,
                pad_x=float(z.style.get("spacingLeft", "16")),
                pad_y=float(z.style.get("spacingTop", "12")),
                default_font_px=fp,
                default_color=fcol,
                valign="top",
                align=z.style.get("align", "left"),
            )
        )
        body_svg.append("  </g>")

    # 3. Headers & Footers / Legends
    for hnode in headers + footers:
        fill = hnode.style.get("fillColor", "none" if hnode.role == "header" else FOOTER_BG)
        stroke = hnode.style.get("strokeColor", "none" if hnode.role == "header" else BORDER_HAIRLINE)
        fcol = hnode.style.get("fontColor", INK_PRIMARY if hnode.role == "header" else INK_MUTED)
        fp = float(hnode.style.get("fontSize", "22" if "title" in hnode.cell_id.lower() and "sub" not in hnode.cell_id.lower() else ("14" if hnode.role == "header" else "13")))
        body_svg.append(
            f'  <g data-role="{hnode.role}" data-vertex="{escape(hnode.cell_id, quote=True)}" '
            f'data-bbox="{hnode.x:g},{hnode.y:g},{hnode.w:g},{hnode.h:g}">'
        )
        if fill.lower() != "none" or stroke.lower() != "none":
            body_svg.append(
                f'    <rect x="{hnode.x:g}" y="{hnode.y:g}" width="{hnode.w:g}" height="{hnode.h:g}" rx="8" '
                f'fill="{escape(fill, quote=True)}" stroke="{escape(stroke, quote=True)}" stroke-width="1"/>'
            )
        body_svg.extend(
            _emit_box_text(
                hnode,
                pad_x=float(hnode.style.get("spacingLeft", "14" if hnode.role == "footer" else "2")),
                pad_y=float(hnode.style.get("spacingTop", "10" if hnode.role == "footer" else "2")),
                default_font_px=fp,
                default_color=fcol,
                valign=hnode.style.get("verticalAlign", "middle" if hnode.role == "footer" else "top"),
                align=hnode.style.get("align", "left"),
            )
        )
        body_svg.append("  </g>")

    # 4. Elevated Warm-Cream Component Cards
    for c in cards:
        fill = c.style.get("fillColor", CARD_BG)
        stroke = c.style.get("strokeColor", BORDER_HAIRLINE)
        sw = c.style.get("strokeWidth", "1.5")
        fcol = c.style.get("fontColor", INK_BODY)
        fp = float(c.style.get("fontSize", "13"))
        dash = ' stroke-dasharray="5 3"' if c.style.get("dashed") == "1" else ""
        accent = c.style.get("accentColor")
        body_svg.append(
            f'  <g data-role="card" data-vertex="{escape(c.cell_id, quote=True)}" '
            f'data-bbox="{c.x:g},{c.y:g},{c.w:g},{c.h:g}">'
        )
        body_svg.append(
            f'    <rect x="{c.x:g}" y="{c.y:g}" width="{c.w:g}" height="{c.h:g}" rx="10" '
            f'fill="{escape(fill, quote=True)}" stroke="{escape(stroke, quote=True)}" '
            f'stroke-width="{sw}"{dash} filter="url(#card-shadow)"/>'
        )
        if accent:
            body_svg.append(
                f'    <rect x="{c.x + 1:g}" y="{c.y + 8:g}" width="4" height="{max(8.0, c.h - 16):g}" '
                f'rx="2" fill="{escape(accent, quote=True)}"/>'
            )
        pad_l = float(c.style.get("spacingLeft", "16" if accent else "14"))
        body_svg.extend(
            _emit_box_text(
                c,
                pad_x=pad_l,
                pad_y=float(c.style.get("spacingTop", "11")),
                default_font_px=fp,
                default_color=fcol,
                valign=c.style.get("verticalAlign", "top"),
                align=c.style.get("align", "left"),
            )
        )
        body_svg.append("  </g>")

    # 5. Orthogonal Rounded Connectors & Non-Overlapping White-Pill Labels
    for e in edges:
        pts = _build_orthogonal_polyline(e, vmap)
        if len(pts) < 2:
            continue
        stroke = e.style.get("strokeColor", "#1d4ed8")
        sw = e.style.get("strokeWidth", "2")
        dashed = e.style.get("dashed") == "1"
        dash_pat = e.style.get("dashPattern", "6 4")
        dash_attr = f' stroke-dasharray="{escape(dash_pat, quote=True)}"' if dashed else ""
        mid_id = _marker_id(stroke)
        path_d = _rounded_svg_path(pts, radius=8.0)

        label_text = re.sub(r"<[^>]+>", "", unescape(e.value or "")).strip()
        pill_attr = ""
        pill_svg: list[str] = []
        if label_text:
            fp = float(e.style.get("fontSize", "13"))
            mx, my = _polyline_midpoint(pts)
            mx += e.label_offset[0]
            my += e.label_offset[1]
            pw = max(44.0, estimate_text_px(label_text, fp, bold=True) + 18.0)
            ph = max(24.0, fp * 1.75)
            px = mx - pw / 2.0
            py = my - ph / 2.0
            pill_bg = e.style.get("labelBackgroundColor", CARD_BG)
            pill_bd = e.style.get("labelBorderColor", stroke if dashed else BORDER_HAIRLINE)
            pill_col = e.style.get("fontColor", INK_PRIMARY)
            pill_attr = f' data-pill-bbox="{px:.1f},{py:.1f},{pw:.1f},{ph:.1f}"'
            pill_svg.append(
                f'    <rect x="{px:.1f}" y="{py:.1f}" width="{pw:.1f}" height="{ph:.1f}" rx="12" '
                f'fill="{escape(pill_bg, quote=True)}" stroke="{escape(pill_bd, quote=True)}" stroke-width="1.2"/>'
            )
            pill_svg.append(
                f'    <text x="{mx:.1f}" y="{my + fp * 0.35:.1f}" text-anchor="middle" '
                f'font-family="{FONT_SANS}" font-size="{fp:g}" font-weight="600" '
                f'fill="{escape(pill_col, quote=True)}">{escape(label_text)}</text>'
            )

        body_svg.append(f'  <g data-role="edge" data-edge="{escape(e.cell_id, quote=True)}"{pill_attr}>')
        body_svg.append(
            f'    <path d="{path_d}" fill="none" stroke="{escape(stroke, quote=True)}" '
            f'stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round"{dash_attr} '
            f'marker-end="url(#{mid_id})"/>'
        )
        body_svg.extend(pill_svg)
        body_svg.append("  </g>")

    # 6. Circular Numbered Step Badges (01..06)
    for b in badges:
        fill = b.style.get("fillColor", "#1d4ed8")
        stroke = b.style.get("strokeColor", CARD_BG)
        sw = b.style.get("strokeWidth", "2")
        fcol = b.style.get("fontColor", CARD_BG)
        fp = float(b.style.get("fontSize", "12"))
        cx = b.x + b.w / 2.0
        cy = b.y + b.h / 2.0
        r = min(b.w, b.h) / 2.0
        body_svg.append(
            f'  <g data-role="step-badge" data-vertex="{escape(b.cell_id, quote=True)}" '
            f'data-bbox="{b.x:g},{b.y:g},{b.w:g},{b.h:g}">'
        )
        body_svg.append(
            f'    <circle cx="{cx:.1f}" cy="{cy:.1f}" r="{r:.1f}" '
            f'fill="{escape(fill, quote=True)}" stroke="{escape(stroke, quote=True)}" stroke-width="{sw}"/>'
        )
        body_svg.extend(
            _emit_box_text(
                b,
                pad_x=2.0,
                pad_y=2.0,
                default_font_px=fp,
                default_color=fcol,
                valign="middle",
                align="center",
                is_badge=True,
            )
        )
        body_svg.append("  </g>")

    defs_lines = [
        "  <defs>",
        '    <filter id="card-shadow" x="-6%" y="-8%" width="112%" height="122%">',
        '      <feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#1b1e23" flood-opacity="0.06"/>',
        "    </filter>",
    ]
    for mid, col in sorted(arrow_colors.items()):
        defs_lines.append(
            f'    <marker id="{mid}" viewBox="0 0 10 10" refX="8.5" refY="5" '
            f'markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
            f'<path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="{escape(col, quote=True)}"/></marker>'
        )
    defs_lines.append("  </defs>")

    svg_lines = [
        f'<svg xmlns="{SVG_NS_URI}" viewBox="0 0 {width:g} {height:g}" width="{width:g}" height="{height:g}" role="img">',
        *defs_lines,
        *body_svg,
        "</svg>",
        "",
    ]
    return "\n".join(svg_lines)


def _parse_bbox(raw: str) -> tuple[float, float, float, float]:
    x, y, w, h = (float(v) for v in raw.split(","))
    return (x, y, x + w, y + h)


def validate_svg_and_drawio(
    drawio_path: Path,
    svg_text: str,
    overflow_warnings: list[str] | None = None,
) -> list[str]:
    """Generic static validator: XML, 1160px width, 0 foreignObject, font floor, palette, overlaps, generic leaks."""
    errors: list[str] = []
    raw_xml = drawio_path.read_text(encoding="utf-8")
    try:
        ET.fromstring(raw_xml)
    except ET.ParseError as exc:
        errors.append(f"{drawio_path.name}: malformed Draw.io XML ({exc})")
    try:
        root = ET.fromstring(svg_text)
    except ET.ParseError as exc:
        errors.append(f"{drawio_path.name}: malformed SVG XML ({exc})")
        return errors

    if "<foreignObject" in svg_text:
        errors.append(f"{drawio_path.name}: forbidden <foreignObject> in SVG")
    if "&amp;amp;" in svg_text:
        errors.append(f"{drawio_path.name}: double-escaped &amp;amp; entity in SVG")

    for label, blob in (("drawio", raw_xml), ("svg", svg_text)):
        m = GENERIC_LEAK_RE.search(blob)
        if m:
            errors.append(f"{drawio_path.name} ({label}): generic leak pattern matched {m.group(0)!r}")

    # ViewBox width == 1160 and 580 <= height <= 760
    vb = root.get("viewBox", "").split()
    if len(vb) != 4:
        errors.append(f"{drawio_path.name}: missing/invalid viewBox {root.get('viewBox')!r}")
    else:
        vb_w, vb_h = float(vb[2]), float(vb[3])
        if abs(vb_w - 1160.0) > 0.5:
            errors.append(f"{drawio_path.name}: viewBox width must be 1160 (got {vb_w:g})")
        if not (580.0 <= vb_h <= 760.0):
            errors.append(f"{drawio_path.name}: viewBox height {vb_h:g} outside [580, 760]")

    # Opaque Sunlit Paper canvas background + >= 3 semantic hue families
    bg_rects = [
        r for r in root.findall("svg:rect", SVG_NS)
        if r.get("data-role") == "canvas-bg" and (r.get("fill") or "").strip().lower() == PAPER_BG
    ]
    if not bg_rects:
        errors.append(f"{drawio_path.name}: missing opaque Sunlit Paper ({PAPER_BG}) canvas background")

    hex_colors = {c.lower() for c in re.findall(r"#[0-9a-fA-F]{6}\b", svg_text)}
    matched_hues = [fam for fam, cols in SEMANTIC_HUE_FAMILIES.items() if hex_colors & cols]
    if len(matched_hues) < 3:
        errors.append(
            f"{drawio_path.name}: monochrome/under-colored palette — need >= 3 Sunlit Paper semantic hues, found {matched_hues}"
        )

    # Font floor (>= 13px for body/labels/pills/legend; >= 12px for step-badge)
    cards: list[tuple[str, tuple[float, float, float, float]]] = []
    pills: list[tuple[str, tuple[float, float, float, float]]] = []
    for g in root.findall("svg:g", SVG_NS):
        role = g.get("data-role", "")
        min_px = 12.0 if role == "step-badge" else 13.0
        for t in g.findall("svg:text", SVG_NS):
            fs_raw = t.get("font-size", "0")
            try:
                fs = float(fs_raw)
            except ValueError:
                fs = 0.0
            if fs < min_px:
                errors.append(
                    f"{drawio_path.name}: text font-size {fs:g}px < {min_px:g}px in role={role!r} ({g.get('data-vertex') or g.get('data-edge')})"
                )
        if role == "card" and g.get("data-bbox"):
            cards.append((g.get("data-vertex", ""), _parse_bbox(g.get("data-bbox", ""))))
        if role == "edge" and g.get("data-pill-bbox"):
            pills.append((g.get("data-edge", ""), _parse_bbox(g.get("data-pill-bbox", ""))))

    # Zero sibling card-card overlaps, pill-card overlaps, pill-pill overlaps
    for i in range(len(cards)):
        for j in range(i + 1, len(cards)):
            if _rects_overlap(cards[i][1], cards[j][1], pad=0.5):
                errors.append(f"{drawio_path.name}: card {cards[i][0]!r} overlaps card {cards[j][0]!r}")
    for pid, pbox in pills:
        for cid, cbox in cards:
            if _rects_overlap(pbox, cbox, pad=0.5):
                errors.append(f"{drawio_path.name}: edge pill {pid!r} overlaps card {cid!r}")
    for i in range(len(pills)):
        for j in range(i + 1, len(pills)):
            if _rects_overlap(pills[i][1], pills[j][1], pad=0.5):
                errors.append(f"{drawio_path.name}: edge pill {pills[i][0]!r} overlaps pill {pills[j][0]!r}")

    for warn in overflow_warnings or ():
        errors.append(f"{drawio_path.name}: {warn}")

    return errors


def _default_figures_dir(script_path: Path) -> Path:
    repo_root = script_path.resolve().parents[1]
    for rel in ("docs/figures", "assets/figures"):
        cand = repo_root / rel
        if cand.is_dir():
            return cand
    return repo_root / "docs" / "figures"


def compile_directory(
    figures_dir: Path,
    names: list[str] | None = None,
    *,
    check: bool = False,
    dry_run: bool = False,
) -> tuple[list[Path], list[str]]:
    targets = (
        [figures_dir / f"{stem}.drawio" for stem in names]
        if names
        else sorted(figures_dir.glob("*.drawio"))
    )
    outputs: list[Path] = []
    all_errors: list[str] = []
    for drawio_path in targets:
        if not drawio_path.is_file():
            all_errors.append(f"Missing Draw.io source: {drawio_path}")
            continue
        warnings: list[str] | None = [] if check else None
        svg_text = render_drawio_to_svg(drawio_path, overflow_warnings=warnings)
        if check:
            all_errors.extend(validate_svg_and_drawio(drawio_path, svg_text, warnings))
        out_path = drawio_path.with_suffix(".svg")
        if not dry_run:
            with out_path.open("w", encoding="utf-8", newline="\n") as fh:
                fh.write(svg_text)
        outputs.append(out_path)
    return outputs, all_errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Compile Sunlit-Paper Draw.io XML files to portable SVGs.")
    parser.add_argument("stems", nargs="*", help="Figure stems under figures dir (or explicit .drawio paths)")
    parser.add_argument("--all", action="store_true", help="Compile all *.drawio files in the figures directory")
    parser.add_argument("--no-embed-font", action="store_true", help="Accepted for CLI compatibility (system sans/mono used)")
    parser.add_argument("--check", action="store_true", help="Run full static XML, layout, typography, palette & generic leak checks")
    parser.add_argument("--dry-run", action="store_true", help="Validate without writing .svg files to disk")
    parser.add_argument("--figures-dir", type=Path, default=None, help="Override figures directory")
    args = parser.parse_args(argv)

    fig_dir = args.figures_dir or _default_figures_dir(Path(__file__))
    if args.stems:
        explicit_paths = [
            Path(s) for s in args.stems if s.endswith(".drawio") and (Path(s).is_file() or "/" in s or "\\" in s)
        ]
        if explicit_paths and len(explicit_paths) == len(args.stems):
            errors: list[str] = []
            for p in explicit_paths:
                warnings: list[str] | None = [] if args.check else None
                svg_text = render_drawio_to_svg(p, overflow_warnings=warnings)
                if args.check:
                    errors.extend(validate_svg_and_drawio(p, svg_text, warnings))
                out = p.with_suffix(".svg")
                if not args.dry_run:
                    with out.open("w", encoding="utf-8", newline="\n") as fh:
                        fh.write(svg_text)
                print(f"Compiled {out} ({len(svg_text.encode('utf-8'))} B)")
            if errors:
                for err in errors:
                    print(f"CHECK FAIL: {err}", file=sys.stderr)
                return 1
            if args.check:
                print(f"CHECK PASS: {len(explicit_paths)} diagram(s) verified clean.")
            return 0
        stems: list[str] | None = [Path(s).stem if s.endswith(".drawio") else s for s in args.stems]
    else:
        stems = None

    paths, errors = compile_directory(fig_dir, stems, check=args.check, dry_run=args.dry_run)
    for p in paths:
        size_info = f" ({p.stat().st_size} B)" if p.is_file() else ""
        print(f"Compiled {p}{size_info}")
    if errors:
        for err in errors:
            print(f"CHECK FAIL: {err}", file=sys.stderr)
        return 1
    if args.check:
        print(f"CHECK PASS: {len(paths)} diagram(s) verified clean.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
