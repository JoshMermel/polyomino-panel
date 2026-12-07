// SVG board renderer. One SVG unit = one cell, so all geometry below is in
// cell units and the whole board scales via CSS (--cell-size).
//
// The board is "dumb": it draws what it's told and reports gestures through
// callbacks. Game rules and history live in main.js.
//
// Input: pointer events on the whole SVG, decoded geometrically. Where a press
// lands decides the kind of gesture:
//   on an edge  -> a tap: onEdgePress when the pointer is released without having moved
//                  more than the topology's tapSlop (cell units). A press that does move turns into a "cell"
//                  gesture (below) that starts in the cell the press landed in, so a drag that
//                  happens to start on an edge still works.
//   on a cell   -> a "cell" gesture: onCellPress, then onCellEnter for every
//                  other open cell dragged across, then onRelease (or onCancel if the
//                  browser cancels the pointer).
import {
  EDGE_LINE, EDGE_CROSS, OPEN, isOpen, getEdge, isGivenEdge, playableEdges, topologyOf, edgeCells, closedRegions,
  wrapCell, wrapEdgeBetween,
} from './logic.js';
import { edgeEnds as topoEdgeEnds, shapeBox } from './topology.js';

const NS = 'http://www.w3.org/2000/svg';
const SHAPE_COLORS = 4;     // how many shapes have their own color (--shape-N in style.css)
const BAD_DELAY_MS = 300;   // how long a wrong-shape (red) tint waits, so a double-click can finish first
const WRAP_COLLAR = 2;      // ghost cells shown outside each glued seam (Torus / Mobius / Klein)

function el(tag, attrs = {}, parent = null) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (parent) parent.appendChild(node);
  return node;
}

// The points of a polygon as an SVG `points` / path string.
const pointsOf = poly => poly.map(([x, y]) => `${x},${y}`).join(' ');

export class Board {
  // callbacks: { onEdgePress(kind, r, c),
  //              onCellPress(i), onCellEnter(i), onRelease(), onCancel(),
  //              onEdgeContext(kind, r, c) }
  constructor(container, callbacks) {
    this.container = container;
    this.cb = callbacks;
    this.svg = null;
    this.panR = 0;
    this.panC = 0;
  }

  render(puzzle, edges, { keepPan = false } = {}) {
    clearTimeout(this._badTimer);
    if (!keepPan || puzzle !== this.puzzle) { this.panR = 0; this.panC = 0; }
    this.puzzle = puzzle;
    this.topo = topologyOf(puzzle);
    if (puzzle.wrap) { this._renderWrapped(puzzle, edges); return; }

    const { rows, cols } = puzzle;
    const topo = this.topo;
    const [bx0, by0, bx1, by1] = shapeBox(topo, rows, cols, puzzle.outside);   // the board's box in cell units (a hex board is not cols x rows)
    const width = bx1 - bx0, height = by1 - by0;
    this.container.textContent = '';

    const pad = 0.08;
    const svg = el('svg', {
      viewBox: `${bx0 - pad} ${by0 - pad} ${width + 2 * pad} ${height + 2 * pad}`,
      class: `board-svg topo-${topo.name}`,
      role: 'img',
      'aria-label': `${rows} by ${cols} puzzle board`,
    });
    svg.style.setProperty('--grid-cols', width);
    svg.style.setProperty('--grid-rows', height);

    // Lines are thick with round caps, so one that ends on the grid's outer edge would poke
    // out past it. The line layers are clipped to the grid rectangle to keep them inside.
    const defs = el('defs', {}, svg);
    const clip = el('clipPath', { id: 'board-clip' }, defs);
    el('rect', { x: bx0, y: by0, width, height }, clip);
    this._addSharedDefs(defs, bx0, by0, bx1, by1, puzzle);
    const inside = { 'clip-path': 'url(#board-clip)' };

    // Layers, bottom to top.
    const cellLayer = el('g', { class: 'layer-cells' }, svg);
    const dashLayer = el('g', { class: 'layer-dash', ...inside }, svg);
    const blockedLayer = el('g', { class: 'layer-blocked' }, svg);
    const segLayer = el('g', { class: 'layer-seg', ...inside }, svg);
    const xLayer = el('g', { class: 'layer-x' }, svg);
    this.hintLayer = el('g', { class: 'layer-hint', ...inside }, svg);
    if (puzzle.outside || topo.name !== 'square') {
      const inShape = (r, c) => r >= 0 && r < rows && c >= 0 && c < cols && puzzle.outside?.[r * cols + c] !== 'x';
      let d = '';
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          if (!inShape(r, c)) continue;
          const poly = topo.polygon(r, c);
          for (const dir of topo.dirsAt(r, c)) {
            if (inShape(r + dir.dr, c + dir.dc)) continue;
            const [x1, y1] = poly[dir.side], [x2, y2] = poly[(dir.side + 1) % poly.length];
            d += `M${x1} ${y1}L${x2} ${y2}`;
          }
        }
      }
      const cap = topo.name === 'square' ? 'square' : 'round';
      el('path', { class: 'frame-glow', d, 'stroke-linecap': cap, 'clip-path': 'url(#board-outside)' }, svg);
      el('path', { class: 'frame', d, 'stroke-linecap': cap }, svg);
    } else {
      el('rect', { class: 'frame-glow', x: 0, y: 0, width: cols, height: rows, 'clip-path': 'url(#board-outside)' }, svg);
      el('rect', { class: 'frame', x: 0, y: 0, width: cols, height: rows }, svg);
    }

    this.cellEls = [];
    this.cellCopies = Array.from({ length: rows * cols }, () => []);
    this.cellCenters = Array.from({ length: rows * cols }, () => []);
    this.cellPolys = Array.from({ length: rows * cols }, () => []);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const open = puzzle.grid[idx] === OPEN;
        const outside = puzzle.outside?.[idx] === 'x';
        const poly = topo.polygon(r, c);
        const node = el('polygon', {
          class: open ? 'cell' : outside ? 'cell outside' : 'cell blocked',
          points: pointsOf(poly),
        }, open || outside ? cellLayer : blockedLayer);
        this.cellEls.push(node);
        this.cellCopies[idx].push(node);
        this.cellCenters[idx].push(topo.center(r, c));
        this.cellPolys[idx].push(poly);
      }
    }

    this.segs = new Map();
    this.xs = new Map();
    this.segCopies = new Map();
    this.xCopies = new Map();
    this.edgeCoords = new Map();
    this.crossOn = new Set();
    this.crossHidden = new Set();
    for (const [kind, r, c] of playableEdges(puzzle)) {
      const coords = topoEdgeEnds(topo, kind, r, c);
      this._buildEdgeCopy(`${kind}:${r}:${c}`, coords, { dashLayer, segLayer, xLayer }, '');
    }

    this.cellHoverLayer = el('g', { class: 'layer-hover' }, cellLayer);
    this.cellHoverEl = el('polygon', { class: 'cell-hover', visibility: 'hidden' }, this.cellHoverLayer);
    this.container.appendChild(svg);
    this.svg = svg;
    this._hoverKey = null;
    this._bindPointer(svg);
    this.setAllEdges(edges);
  }

  // Render a wrapped surface (torus, mobius, klein) with a 2-cell faded universal-cover ghost collar,
  // colour-coded seam guide lines + directional arrows, and support for panning (panR, panC).
  _renderWrapped(puzzle, edges) {
    const { rows, cols, wrap } = puzzle;
    const hasV = wrap !== 'mobius';                       // vertical wrap exists on torus & klein
    const padX = WRAP_COLLAR, padY = hasV ? WRAP_COLLAR : 0;
    const bx0 = -padX, by0 = -padY, bx1 = cols + padX, by1 = rows + padY;
    const width = bx1 - bx0, height = by1 - by0;
    this.container.textContent = '';

    const pad = 0.28;                                     // extra margin for seam arrows outside borders
    const svg = el('svg', {
      viewBox: `${bx0 - pad} ${by0 - pad} ${width + 2 * pad} ${height + 2 * pad}`,
      class: `board-svg topo-square wrap-${wrap}`,
      role: 'img',
      'aria-label': `${rows} by ${cols} ${wrap} puzzle board`,
    });
    svg.style.setProperty('--grid-cols', width + 0.5);
    svg.style.setProperty('--grid-rows', height + 0.5);

    const defs = el('defs', {}, svg);
    const clip = el('clipPath', { id: 'board-clip' }, defs);
    el('rect', { x: bx0, y: by0, width, height }, clip);
    this._addSharedDefs(defs, 0, 0, cols, rows, puzzle);
    const inside = { 'clip-path': 'url(#board-clip)' };

    const cellLayer = el('g', { class: 'layer-cells' }, svg);
    const dashLayer = el('g', { class: 'layer-dash', ...inside }, svg);
    const blockedLayer = el('g', { class: 'layer-blocked' }, svg);
    const segLayer = el('g', { class: 'layer-seg', ...inside }, svg);
    const xLayer = el('g', { class: 'layer-x' }, svg);

    // Group each ghost ring so SVG flattens the whole ring before applying opacity:
    // adjacent ghost blocked cells and meeting line caps never double-composite!
    const makeRingLayers = cls => {
      const g = el('g', { class: cls }, svg);
      return {
        cellLayer: el('g', { class: 'layer-cells' }, g),
        dashLayer: el('g', { class: 'layer-dash', ...inside }, g),
        blockedLayer: el('g', { class: 'layer-blocked' }, g),
        segLayer: el('g', { class: 'layer-seg', ...inside }, g),
        xLayer: el('g', { class: 'layer-x' }, g),
      };
    };
    const ringLayers = [
      { cellLayer, dashLayer, blockedLayer, segLayer, xLayer },
      makeRingLayers('ghost-ring-1'),
      makeRingLayers('ghost-ring-2'),
    ];
    // Move main layers above ghost rings so full-contrast main lines/blocks sit cleanly on top
    svg.append(cellLayer, dashLayer, blockedLayer, segLayer, xLayer);
    this.hintLayer = el('g', { class: 'layer-hint', ...inside }, svg);
    const frameLayer = el('g', { class: 'layer-frame' }, svg);

    // Ghost ring distance outside the central [0..cols] x [0..rows] fundamental domain (0 = main, 1 = inner collar, 2 = outer collar)
    const ringOf = (lx, ly) => {
      const dx = lx < 0 ? -lx : lx >= cols ? lx - cols + 1 : 0;
      const dy = ly < 0 ? -ly : ly >= rows ? ly - rows + 1 : 0;
      return Math.max(dx, dy);
    };

    this.cellEls = new Array(rows * cols);
    this.cellCopies = Array.from({ length: rows * cols }, () => []);
    this.cellCenters = Array.from({ length: rows * cols }, () => []);
    this.cellPolys = Array.from({ length: rows * cols }, () => []);

    for (let ly = -padY; ly < rows + padY; ly++) {
      for (let lx = -padX; lx < cols + padX; lx++) {
        const cr = ly + this.panR, cc = lx + this.panC;
        const w = wrapCell(wrap, rows, cols, cr, cc);
        if (!w) continue;
        const idx = w.r * cols + w.c;
        const open = puzzle.grid[idx] === OPEN;
        const ring = ringOf(lx, ly);
        const layers = ringLayers[ring];
        const poly = [[lx, ly], [lx + 1, ly], [lx + 1, ly + 1], [lx, ly + 1]];
        const node = el('polygon', {
          class: open ? 'cell' : 'cell blocked',
          points: pointsOf(poly),
        }, open ? layers.cellLayer : layers.blockedLayer);
        if (ring === 0) this.cellEls[idx] = node;
        this.cellCopies[idx].push(node);
        this.cellCenters[idx].push([lx + 0.5, ly + 0.5]);
        this.cellPolys[idx].push(poly);
      }
    }

    // Build all playable edges across the visible universal cover (main + ghost collar)
    this.segs = new Map();
    this.xs = new Map();
    this.segCopies = new Map();
    this.xCopies = new Map();
    this.edgeCoords = new Map();
    this.crossOn = new Set();
    this.crossHidden = new Set();

    const addCoverEdge = (lx1, ly1, lx2, ly2) => {
      const r1 = ly1 + this.panR, c1 = lx1 + this.panC;
      const r2 = ly2 + this.panR, c2 = lx2 + this.panC;
      const a = wrapCell(wrap, rows, cols, r1, c1), b = wrapCell(wrap, rows, cols, r2, c2);
      if (!a || !b) return;
      if (puzzle.grid[a.r * cols + a.c] !== OPEN || puzzle.grid[b.r * cols + b.c] !== OPEN) return;
      const e = wrapEdgeBetween(wrap, rows, cols, r1, c1, r2, c2);
      if (!e) return;
      const key = e.join(':');
      const coords = ly1 === ly2
        ? { x1: Math.max(lx1, lx2), y1: ly1, x2: Math.max(lx1, lx2), y2: ly1 + 1 }
        : { x1: lx1, y1: Math.max(ly1, ly2), x2: lx1 + 1, y2: Math.max(ly1, ly2) };
      // An edge on the boundary of the main box (ring 0 on one side, ring 1 on the other) draws in ring 0 (full contrast)!
      const ring = Math.min(ringOf(lx1, ly1), ringOf(lx2, ly2));
      this._buildEdgeCopy(key, coords, ringLayers[ring], '');
    };

    // Vertical edges between (lx-1, ly) and (lx, ly)
    for (let ly = -padY; ly < rows + padY; ly++) {
      for (let lx = -padX + 1; lx < cols + padX; lx++) addCoverEdge(lx - 1, ly, lx, ly);
    }
    // Horizontal edges between (lx, ly-1) and (lx, ly)
    for (let ly = -padY + 1; ly < rows + padY; ly++) {
      for (let lx = -padX; lx < cols + padX; lx++) addCoverEdge(lx, ly - 1, lx, ly);
    }

    // Fundamental domain frame [0..cols] x [0..rows] with fixed seam guide lines + directional arrows:
    // panning rolls the puzzle content smoothly underneath this fixed fundamental-domain viewport!
    const twisted = wrap === 'mobius' || wrap === 'klein';
    const seamVClass = twisted ? 'seam-line seam-twist' : 'seam-line seam-parallel';
    el('rect', { class: 'frame-glow', x: 0, y: 0, width: cols, height: rows, 'clip-path': 'url(#board-outside)' }, frameLayer);
    if (wrap === 'mobius') {
      // Top and bottom are solid walls: full contrast on the main domain, fading cleanly through the ghost rings
      for (const y of [0, rows]) {
        el('line', { class: 'frame', x1: 0, y1: y, x2: cols, y2: y }, frameLayer);
        el('line', { class: 'frame', x1: -1, y1: y, x2: 0, y2: y }, ringLayers[1].xLayer);
        el('line', { class: 'frame', x1: cols, y1: y, x2: cols + 1, y2: y }, ringLayers[1].xLayer);
        el('line', { class: 'frame', x1: -2, y1: y, x2: -1, y2: y }, ringLayers[2].xLayer);
        el('line', { class: 'frame', x1: cols + 1, y1: y, x2: cols + 2, y2: y }, ringLayers[2].xLayer);
      }
    } else {
      el('line', { class: 'seam-line seam-parallel-h', x1: 0, y1: 0, x2: cols, y2: 0 }, frameLayer);
      el('line', { class: 'seam-line seam-parallel-h', x1: 0, y1: rows, x2: cols, y2: rows }, frameLayer);
    }
    el('line', { class: seamVClass, x1: 0, y1: 0, x2: 0, y2: rows }, frameLayer);
    el('line', { class: seamVClass, x1: cols, y1: 0, x2: cols, y2: rows }, frameLayer);

    // Directional seam chevrons pinned to the fundamental domain boundary to show parallel vs twisted gluing at a glance
    const arrow = (x, y, dx, dy, cls) => {
      const s = 0.16;
      const px = -dy * s * 0.85, py = dx * s * 0.85;
      const pts = `${x + dx * s},${y + dy * s} ${x - dx * s + px},${y - dy * s + py} ${x - dx * s - px},${y - dy * s - py}`;
      el('polygon', { class: `seam-arrow ${cls}`, points: pts }, frameLayer);
    };
    const midY = rows / 2, midX = cols / 2;
    if (twisted) {
      arrow(0, midY, 0, 1, 'seam-twist');
      arrow(cols, midY, 0, -1, 'seam-twist');
    } else {
      arrow(0, midY, 0, 1, 'seam-parallel');
      arrow(cols, midY, 0, 1, 'seam-parallel');
    }
    if (hasV) {
      arrow(midX, 0, 1, 0, 'seam-parallel-h');
      arrow(midX, rows, 1, 0, 'seam-parallel-h');
    }

    this.cellHoverLayer = el('g', { class: 'layer-hover' }, cellLayer);
    this.cellHoverEl = null;
    this.container.appendChild(svg);
    this.svg = svg;
    this._hoverKey = null;
    this._bindPointer(svg);
    this.setAllEdges(edges);
  }

  _addSharedDefs(defs, bx0, by0, bx1, by1, puzzle) {
    const hatch = el('pattern', { id: 'bad-hatch', width: 0.2, height: 0.2, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, defs);
    el('rect', { class: 'pat-cell', width: 0.2, height: 0.2 }, hatch);
    el('rect', { class: 'hatch-bg', width: 0.2, height: 0.2 }, hatch);
    el('line', { class: 'hatch-line', x1: 0.1, y1: 0, x2: 0.1, y2: 0.2 }, hatch);

    const outsideClip = el('clipPath', { id: 'board-outside' }, defs);
    let outsideD = `M${bx0 - 3} ${by0 - 3}H${bx1 + 3}V${by1 + 3}H${bx0 - 3}Z`;
    if (puzzle.wrap) {
      outsideD += `M${bx0} ${by0}H${bx1}V${by1}H${bx0}Z`;
    } else {
      const { rows, cols } = puzzle;
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (puzzle.outside?.[r * cols + c] !== 'x') outsideD += `M${pointsOf(this.topo.polygon(r, c))}Z`;
    }
    el('path', { d: outsideD, 'clip-rule': 'evenodd' }, outsideClip);
  }

  _buildEdgeCopy(key, { x1, y1, x2, y2 }, layers, ghostCls) {
    el('line', { class: 'dash' + ghostCls, x1, y1, x2, y2 }, layers.dashLayer);
    const seg = el('line', { class: 'seg' + ghostCls, x1, y1, x2, y2 }, layers.segLayer);
    if (!this.segs.has(key)) this.segs.set(key, seg);
    if (!this.segCopies.has(key)) this.segCopies.set(key, []);
    this.segCopies.get(key).push(seg);

    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2, d = 0.11;
    const x = el('g', { class: 'xmark' + ghostCls, visibility: 'hidden' }, layers.xLayer);
    el('line', { x1: mx - d, y1: my - d, x2: mx + d, y2: my + d }, x);
    el('line', { x1: mx - d, y1: my + d, x2: mx + d, y2: my - d }, x);
    if (!this.xs.has(key)) this.xs.set(key, x);
    if (!this.xCopies.has(key)) this.xCopies.set(key, []);
    this.xCopies.get(key).push(x);

    if (!this.edgeCoords.has(key)) this.edgeCoords.set(key, []);
    this.edgeCoords.get(key).push({ x1, y1, x2, y2 });
  }

  // Shift the visible fundamental domain of a wrapped board by (dr, dc) cells.
  pan(dr, dc) {
    if (!this.puzzle?.wrap) return false;
    const { rows, cols, wrap } = this.puzzle;
    const periodC = wrap === 'torus' ? cols : 2 * cols;
    const nextC = ((this.panC + dc) % periodC + periodC) % periodC;
    const nextR = wrap === 'mobius' ? 0 : ((this.panR + dr) % rows + rows) % rows;
    if (nextR === this.panR && nextC === this.panC) return false;
    this.panR = nextR;
    this.panC = nextC;
    return true;
  }

  resetPan() {
    if (this.panR === 0 && this.panC === 0) return false;
    this.panR = 0;
    this.panC = 0;
    return true;
  }

  // --- Pointer handling ------------------------------------------------------

  // Pointer position in cell units.
  _point(e) {
    const r = this.svg.getBoundingClientRect();
    const vb = this.svg.viewBox.baseVal;
    return [(e.clientX - r.left) / r.width * vb.width + vb.x,
            (e.clientY - r.top) / r.height * vb.height + vb.y];
  }

  // The playable edge at a point, or null.
  _edgeAt(x, y) {
    const { puzzle, topo } = this;
    if (puzzle.wrap) {
      const { rows, cols, wrap } = puzzle;
      const padX = WRAP_COLLAR, padY = wrap === 'mobius' ? 0 : WRAP_COLLAR;
      const lx = Math.floor(x), ly = Math.floor(y);
      if (lx < -padX || lx >= cols + padX || ly < -padY || ly >= rows + padY) return null;
      const r = ly + this.panR, c = lx + this.panC;
      const a = wrapCell(wrap, rows, cols, r, c);
      if (!a || puzzle.grid[a.r * cols + a.c] !== OPEN) return null;
      const { half, inset } = topo.hit;
      for (const [dr, dc, x1, y1, x2, y2] of [
        [-1, 0, lx, ly, lx + 1, ly],
        [1, 0, lx, ly + 1, lx + 1, ly + 1],
        [0, -1, lx, ly, lx, ly + 1],
        [0, 1, lx + 1, ly, lx + 1, ly + 1],
      ]) {
        const b = wrapCell(wrap, rows, cols, r + dr, c + dc);
        if (!b || puzzle.grid[b.r * cols + b.c] !== OPEN) continue;
        const len = 1;
        const ux = x2 - x1, uy = y2 - y1;
        const along = (x - x1) * ux + (y - y1) * uy, across = Math.abs(-(x - x1) * uy + (y - y1) * ux);
        if (across <= half && along >= inset && along <= len - inset) {
          return wrapEdgeBetween(wrap, rows, cols, r, c, r + dr, c + dc);
        }
      }
      return null;
    }
    const [r, c] = topo.cellAt(x, y);
    if (!isOpen(puzzle, r, c)) return null;
    const { half, inset } = topo.hit;
    for (const d of topo.dirsAt(r, c)) {
      if (!isOpen(puzzle, r + d.dr, c + d.dc)) continue;
      const kind = d.kind, er = r + d.kr, ec = c + d.kc;
      const { x1, y1, x2, y2 } = topoEdgeEnds(topo, kind, er, ec);
      const len = Math.hypot(x2 - x1, y2 - y1);
      const ux = (x2 - x1) / len, uy = (y2 - y1) / len;
      const along = (x - x1) * ux + (y - y1) * uy, across = Math.abs(-(x - x1) * uy + (y - y1) * ux);
      if (across <= half && along >= inset && along <= len - inset) return [kind, er, ec];
    }
    return null;
  }

  // Index of the open cell at a point, or -1.
  _cellAt(x, y) {
    const { rows, cols, wrap } = this.puzzle;
    if (wrap) {
      const padX = WRAP_COLLAR, padY = wrap === 'mobius' ? 0 : WRAP_COLLAR;
      const lx = Math.floor(x), ly = Math.floor(y);
      if (lx < -padX || lx >= cols + padX || ly < -padY || ly >= rows + padY) return -1;
      const w = wrapCell(wrap, rows, cols, ly + this.panR, lx + this.panC);
      if (!w) return -1;
      const idx = w.r * cols + w.c;
      return this.puzzle.grid[idx] === OPEN ? idx : -1;
    }
    const [r, c] = this.topo.cellAt(x, y);
    return isOpen(this.puzzle, r, c) && r < rows && c < cols ? r * cols + c : -1;
  }

  _setHover(key) {
    if (key === this._hoverKey) return;
    if (this._hoverKey) for (const s of this.segCopies.get(this._hoverKey) ?? []) s.classList.remove('hover');
    this._hoverKey = key;
    if (key) {
      for (const s of this.segCopies.get(key) ?? []) {
        if (!s.classList.contains('given')) s.classList.add('hover');
      }
    }
  }

  // Show (or hide, for -1) the hover highlight over an open cell (and its wrapped twins).
  _setCellHover(cell) {
    if (this.puzzle?.wrap) {
      if (!this.cellHoverLayer) return;
      this.cellHoverLayer.textContent = '';
      if (cell < 0) return;
      for (const poly of this.cellPolys[cell] ?? []) {
        el('polygon', { class: 'cell-hover', points: pointsOf(poly) }, this.cellHoverLayer);
      }
      return;
    }
    if (!this.cellHoverEl) return;
    if (cell < 0) { this.cellHoverEl.setAttribute('visibility', 'hidden'); return; }
    const { cols } = this.puzzle;
    this.cellHoverEl.setAttribute('points', pointsOf(this.topo.polygon(Math.floor(cell / cols), cell % cols)));
    this.cellHoverEl.setAttribute('visibility', 'visible');
  }

  _bindPointer(svg) {
    let mode = null;          // 'edge' | 'cell' while a gesture is in progress
    let last = null;          // last pointer position (cell units)
    let lastCell = -1;
    let tap = null;           // an edge press waiting for its release: { edge, from: [x, y], moved, cell }
    let pointer = null;       // the pointer (finger) doing it: a second finger on the board is ignored

    // Drop the gesture in progress, if any (Escape); returns whether there was one.
    this._cancelGesture = () => {
      if (!mode) return false;
      try { svg.releasePointerCapture(pointer); } catch { /* ignore */ }
      mode = null; tap = null; pointer = null;
      return true;
    };

    svg.addEventListener('pointerdown', e => {
      if (e.button !== 0 || mode) return;
      this._setCellHover(-1);                      // the drag preview takes over
      const [x, y] = this._point(e);
      const edge = this._edgeAt(x, y);
      if (edge) {
        mode = 'edge';
        tap = { edge, from: [x, y], moved: 0, cell: this._cellAt(x, y) };
      } else {
        const cell = this._cellAt(x, y);
        if (cell < 0) return;
        mode = 'cell';
        lastCell = cell;
        this.cb.onCellPress(cell);
      }
      last = [x, y];
      pointer = e.pointerId;
      e.preventDefault();
      try { svg.setPointerCapture(e.pointerId); } catch { /* not an active pointer */ }
    });

    svg.addEventListener('pointermove', e => {
      const [x, y] = this._point(e);
      if (!mode) {
        const edge = this._edgeAt(x, y);
        this._setHover(edge ? edge.join(':') : null);
        const cell = edge ? -1 : this._cellAt(x, y);
        this._setCellHover(cell);
        svg.style.cursor = edge && !this.segs.get(edge.join(':'))?.classList.contains('given') ? 'pointer' : cell >= 0 ? 'cell' : '';
        return;
      }
      if (e.pointerId !== pointer) return;
      if (mode === 'edge') {
        tap.moved = Math.max(tap.moved, Math.hypot(x - tap.from[0], y - tap.from[1]));
        if (tap.moved < this.topo.tapSlop || tap.cell < 0) return;
        mode = 'cell';
        lastCell = tap.cell;
        last = tap.from;
        tap = null;
        this._setHover(null);
        this.cb.onCellPress(lastCell);
      }
      const steps = Math.max(1, Math.ceil(Math.hypot(x - last[0], y - last[1]) / 0.1));
      for (let i = 1; i <= steps; i++) {
        const px = last[0] + (x - last[0]) * i / steps, py = last[1] + (y - last[1]) * i / steps;
        const cell = this._cellAt(px, py);
        if (cell >= 0 && cell !== lastCell) { lastCell = cell; this.cb.onCellEnter(cell); }
      }
      last = [x, y];
    });

    const finish = cancelled => e => {
      if (!mode || e.pointerId !== pointer) return;
      const wasEdge = mode === 'edge';
      mode = null;
      pointer = null;
      try { svg.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      if (wasEdge) {
        const t = tap;
        tap = null;
        if (!cancelled && t.moved < this.topo.tapSlop) this.cb.onEdgePress(...t.edge);
        return;
      }
      if (cancelled) this.cb.onCancel(); else this.cb.onRelease();
    };
    svg.addEventListener('pointerup', finish(false));
    svg.addEventListener('pointercancel', finish(true));
    svg.addEventListener('pointerleave', () => { if (!mode) { this._setHover(null); this._setCellHover(-1); } });

    svg.addEventListener('contextmenu', e => {
      e.preventDefault();
      const edge = this._edgeAt(...this._point(e));
      if (edge) this.cb.onEdgeContext(...edge);
    });
  }

  cancelGesture() { return this._cancelGesture?.() ?? false; }

  setDrag(cells, shape = -1) {
    const inDrag = new Set(cells);
    this.cellCopies.forEach((copies, i) => {
      const on = inDrag.has(i);
      for (const rect of copies) {
        rect.classList.toggle('drag', on && shape < 0);
        rect.classList.toggle('drag-ok', on && shape >= 0);
        for (let n = 0; n < SHAPE_COLORS; n++) rect.classList.toggle(`drag-shape-${n}`, on && shape === n);
      }
    });
  }

  setAllEdges(edges) {
    for (const key of this.segs.keys()) {
      const [kind, r, c] = key.split(':');
      this.setEdge(kind, +r, +c, getEdge(this.puzzle, edges, kind, +r, +c));
    }
  }

  setEdge(kind, r, c, state) {
    const key = `${kind}:${r}:${c}`;
    const segs = this.segCopies.get(key);
    if (!segs) return;
    const given = isGivenEdge(this.puzzle, kind, r, c);
    for (const seg of segs) {
      seg.classList.toggle('given', given);
      seg.classList.toggle('on', state === EDGE_LINE);
      seg.classList.toggle('cross', state === EDGE_CROSS);
    }
    for (const x of this.xCopies.get(key) ?? []) x.classList.toggle('given', given);
    if (state === EDGE_CROSS) this.crossOn.add(key); else this.crossOn.delete(key);
    this.paintCross(key);
  }

  paintCross(key) {
    const [kind, r, c] = key.split(':');
    const hide = this.crossHidden.has(key) && !isGivenEdge(this.puzzle, kind, +r, +c);
    const vis = this.crossOn.has(key) && !hide ? 'visible' : 'hidden';
    for (const x of this.xCopies.get(key) ?? []) x.setAttribute('visibility', vis);
  }

  showErrors(wrong) {
    this.clearHint();
    for (const { kind, r, c, state } of wrong) {
      const key = `${kind}:${r}:${c}`;
      for (const node of (state === EDGE_LINE ? this.segCopies : this.xCopies).get(key) ?? []) node.classList.add('bad');
    }
  }

  showHint({ target = [], tile = [], lines = [], crosses = [], unknown = [], marker = null }) {
    this.clearHint();
    const mark = (cells, cls) => cells.forEach(i => { for (const node of this.cellCopies[i] ?? []) node.classList.add(cls); });
    mark(tile, 'hint-tile');
    mark(target, 'hint-target');
    const coordsFor = (kind, r, c) => this.edgeCoords.get(`${kind}:${r}:${c}`) ?? [topoEdgeEnds(this.topo, kind, r, c)];
    for (const [kind, r, c] of lines) {
      for (const { x1, y1, x2, y2 } of coordsFor(kind, r, c)) {
        el('line', { class: 'hint-line', x1, y1, x2, y2 }, this.hintLayer);
      }
    }
    for (const [kind, r, c] of crosses) {
      for (const { x1, y1, x2, y2 } of coordsFor(kind, r, c)) {
        const mx = (x1 + x2) / 2, my = (y1 + y2) / 2, d = 0.15;
        const g = el('g', { class: 'hint-x' }, this.hintLayer);
        el('line', { x1: mx - d, y1: my - d, x2: mx + d, y2: my + d }, g);
        el('line', { x1: mx - d, y1: my + d, x2: mx + d, y2: my - d }, g);
      }
    }
    for (const [kind, r, c] of unknown) {
      for (const { x1, y1, x2, y2 } of coordsFor(kind, r, c)) {
        const g = el('g', { class: 'hint-unknown' }, this.hintLayer);
        el('circle', { cx: (x1 + x2) / 2, cy: (y1 + y2) / 2, r: 0.22 }, g);
        const t = el('text', { x: (x1 + x2) / 2, y: (y1 + y2) / 2, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': 0.34 }, g);
        t.textContent = '?';
      }
    }
    if (marker !== null) {
      for (const [cx, cy] of this.cellCenters[marker] ?? []) {
        const g = el('g', { class: 'hint-marker' }, this.hintLayer);
        el('circle', { cx, cy, r: 0.26 }, g);
        const t = el('text', {
          x: cx, y: cy, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': 0.4,
        }, g);
        t.textContent = '!';
      }
    }
  }

  clearHint() {
    if (!this.svg) return;
    this.svg.querySelectorAll('.bad').forEach(n => n.classList.remove('bad'));
    for (const cls of ['hint-target', 'hint-tile']) {
      this.svg.querySelectorAll(`.${cls}`).forEach(n => n.classList.remove(cls));
    }
    this.hintLayer.textContent = '';
  }

  update(analysis, showTiles) {
    const valid = new Map(), wrong = new Set();
    if (showTiles) {
      for (const reg of analysis.regions) {
        if (reg.valid) reg.cells.forEach(i => valid.set(i, reg.shape));
        else if (reg.wrong) reg.cells.forEach(i => wrong.add(i));
      }
    }
    clearTimeout(this._badTimer);
    const newlyBad = [];
    this.cellCopies.forEach((copies, i) => {
      for (const rect of copies) {
        rect.classList.toggle('tile-ok', valid.has(i));
        for (let n = 0; n < SHAPE_COLORS; n++) rect.classList.toggle(`shape-${n}`, valid.get(i) === n);
        if (!wrong.has(i)) rect.classList.remove('tile-bad');
        else if (!rect.classList.contains('tile-bad')) newlyBad.push(rect);
      }
    });
    if (newlyBad.length) {
      this._badTimer = setTimeout(() => newlyBad.forEach(rect => rect.classList.add('tile-bad')), BAD_DELAY_MS);
    }
    this.svg.classList.toggle('solved', analysis.solved);
    const closed = closedRegions(this.puzzle, analysis.regions);
    for (const key of this.xs.keys()) {
      const [kind, r, c] = key.split(':');
      const [a, b] = edgeCells(this.puzzle, kind, +r, +c);
      const inside = closed.has(a) && closed.get(a) === closed.get(b);
      if (inside === this.crossHidden.has(key)) continue;
      if (inside) this.crossHidden.add(key); else this.crossHidden.delete(key);
      this.paintCross(key);
    }
  }
}
