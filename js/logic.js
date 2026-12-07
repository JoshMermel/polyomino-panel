// Pure puzzle logic: no DOM access, so it runs in the browser and in node
// (tools/build_csvs.mjs uses it to verify puzzles).
//
// Puzzle model
//   rows, cols : grid size
//   grid       : string of rows*cols chars, row-major. '#' = blocked (red)
//                cell, '.' = open cell.
//   tile       : name of the tile shape the open cells must be cut into
//                (a key of SHAPES). Only "L" is used for now; the others are
//                here so variants don't need new plumbing.
//   solution   : optional string, same layout as grid; each open cell holds a
//                tile label (any char other than '.' / '#'), blocked cells '#'.
//
// Edge model
//   A player's lines live on grid edges. h[r*cols + c]       is the edge ABOVE
//   cell (r,c), r in 0..rows; v[r*(cols+1) + c] is the edge LEFT of cell
//   (r,c), c in 0..cols. Each holds EMPTY, LINE or CROSS.
//   Only "interior" edges (between two open cells) are playable; edges next to
//   a blocked cell or the outer border are implicit walls.

import { SQUARE, HEX, TRI, CAIRO, topologyOfTile, specBody, edgeBetween as topoEdgeBetween, edgeCellsOf } from './topology.js';
import { HEX_PATTERNS, HEX_LABELS, HEX_ORDER } from './hex_shapes.js';
import { TRI_PATTERNS, TRI_LABELS, TRI_ORDER } from './tri_shapes.js';
import { CAIRO_PATTERNS, CAIRO_LABELS, CAIRO_ORDER } from './cairo_shapes.js';

// each topology's named shapes
const SHAPE_TABLES = {
  square: null,
  hex: { patterns: HEX_PATTERNS, labels: HEX_LABELS, order: HEX_ORDER },
  tri: { patterns: TRI_PATTERNS, labels: TRI_LABELS, order: TRI_ORDER },
  cairo: { patterns: CAIRO_PATTERNS, labels: CAIRO_LABELS, order: CAIRO_ORDER },
};

export { topologyOfTile };
// The topology (square, hex...) a puzzle lives on, from its tile spec: see topology.js.
export const topologyOf = puzzle => topologyOfTile(puzzle.tile);

export const BLOCKED = '#';
export const OPEN = '.';

export const EDGE_EMPTY = 0;
export const EDGE_LINE = 1;
export const EDGE_CROSS = 2;

// Named tile shapes. Any rotation/reflection is allowed. Other shapes can be
// given inline as patterns (see resolveShape): rows of 'X' and '.' separated
// by '/'. The one-letter names (L I O T S) are the tetrominoes and are used
// by existing puzzle files; the rest are named by letter + size.
const NAMED_PATTERNS = {
  // tetrominoes
  L: 'X./X./XX',  I: 'X/X/X/X',  O: 'XX/XX',  T: 'XXX/.X.',  S: '.XX/XX.',
  // domino, trominoes
  I2: 'XX',  I3: 'XXX',  V3: 'X./XX',
  // pentominoes
  F5: '.XX/XX./.X.',  I5: 'XXXXX',  L5: 'X./X./X./XX',  N5: '.X/.X/XX/X.',
  P5: 'XX/XX/X.',  T5: 'XXX/.X./.X.',  U5: 'X.X/XXX',  V5: 'X../X../XXX',
  W5: 'X../XX./.XX',  X5: '.X./XXX/.X.',  Y5: '.X/XX/.X/.X',  Z5: 'XX./.X./.XX',
};

// Human-readable names for the named shapes.
const SHAPE_LABELS = {
  L: 'L tetromino', I: 'I tetromino', O: 'O tetromino', T: 'T tetromino', S: 'S tetromino',
  I2: 'domino', I3: 'I tromino', V3: 'V tromino',
  F5: 'F pentomino', I5: 'I pentomino', L5: 'L pentomino', N5: 'N pentomino',
  P5: 'P pentomino', T5: 'T pentomino', U5: 'U pentomino', V5: 'V pentomino',
  W5: 'W pentomino', X5: 'X pentomino', Y5: 'Y pentomino', Z5: 'Z pentomino',
};

// The order shapes are listed in menus (the O tetromino is deliberately absent).
export const SHAPE_ORDER = ['I2', 'I3', 'V3', 'L', 'I', 'T', 'S',
  'F5', 'I5', 'L5', 'N5', 'P5', 'T5', 'U5', 'V5', 'W5', 'X5', 'Y5', 'Z5'];

function patternCells(pattern) {
  const cells = [];
  pattern.split('/').forEach((row, r) => {
    [...row].forEach((ch, c) => { if (ch !== '.') cells.push([r, c]); });
  });
  return cells;
}

// name -> [row, col] cell list
export const SHAPES = Object.fromEntries(
  Object.entries(NAMED_PATTERNS).map(([name, pat]) => [name, patternCells(pat)]));

// --- Shapes ----------------------------------------------------------------

// Slide a shape to the origin (the grid's own origin: triangles may only move by even offsets, see
// topology.js originShift) and sort row-major.
function normalize(cells, topo = SQUARE) {
  const minR = Math.min(...cells.map(p => p[0]));
  const minC = Math.min(...cells.map(p => p[1]));
  const [sr, sc] = topo.originShift(minR, minC);
  return cells
    .map(([r, c]) => [r - sr, c - sc])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

const cellsKey = cells => cells.map(p => p.join(',')).join(';');

const shapeCache = new Map();

// Resolve a tile spec to a cell list. A spec is either a name in SHAPES or an
// inline pattern: rows of 'X' (tile cell) and '.' (empty) separated by '/',
// e.g. "X./X./XX" is the L tetromino and "XX/XX/X." is the P pentomino. The
// pattern form contains no commas, so it can sit in a CSV column. Patterns
// must be connected (on the spec's own grid: a "hex:" spec lists axial rows, see topology.js).
export function resolveShape(spec) {
  if (shapeCache.has(spec)) return shapeCache.get(spec);
  const topo = topologyOfTile(spec), body = specBody(spec);
  const named = topo === SQUARE ? NAMED_PATTERNS[body] : SHAPE_TABLES[topo.name].patterns[body];
  if (!named && !/^[Xx.]+(\/[Xx.]+)*$/.test(body)) throw new Error(`Unknown tile shape "${spec}"`);
  const cells = patternCells(named ?? body);
  if (!cells.length) throw new Error(`Tile pattern "${spec}" has no cells`);
  // connectivity check
  const key = ([r, c]) => `${r},${c}`;
  const all = new Set(cells.map(key));
  const seenCells = new Set([key(cells[0])]);
  const stack = [cells[0]];
  while (stack.length) {
    const [r, c] = stack.pop();
    for (const d of topo.dirsAt(r, c)) {
      const n = [r + d.dr, c + d.dc];
      if (all.has(key(n)) && !seenCells.has(key(n))) { seenCells.add(key(n)); stack.push(n); }
    }
  }
  if (seenCells.size !== cells.length) throw new Error(`Tile pattern "${spec}" is not connected`);
  shapeCache.set(spec, cells);
  return cells;
}

const orientationCache = new Map();

// All distinct orientations (rotations + reflections) of a shape spec, each
// normalized and sorted row-major.
export function getOrientations(spec) {
  if (orientationCache.has(spec)) return orientationCache.get(spec);
  const base = resolveShape(spec);
  const topo = topologyOfTile(spec);
  const seen = new Map();
  let cur = base;
  for (let flip = 0; flip < 2; flip++) {
    for (let rot = 0; rot < topo.rotations; rot++) {
      const norm = normalize(cur, topo);
      seen.set(cellsKey(norm), norm);
      cur = cur.map(topo.rotate);
    }
    cur = cur.map(topo.reflect);
  }
  const result = [...seen.values()];
  orientationCache.set(spec, result);
  return result;
}

export function tileSize(spec) {
  return resolveShape(spec).length;
}

// --- Several allowed tiles ----------------------------------------------------
// A puzzle's `tile` is one shape spec ("L", "XX/X.") or several joined with '+' ("L+T"):
// every tile of the solution is then one of those shapes (rotations and reflections
// allowed; each may be used any number of times). One shape is just the special case N=1.
const specsCache = new Map();

// The shape specs of a (possibly multi-shape) tile spec, validated and pairwise different.
export function tileSpecs(spec) {
  if (specsCache.has(spec)) return specsCache.get(spec);
  const topo = topologyOfTile(spec);
  const specs = spec.split('+').map(sp => (topo.prefix && !sp.startsWith(topo.prefix) ? topo.prefix + sp : sp));
  const keys = new Set();
  for (const sp of specs) {
    resolveShape(sp);
    keys.add(canonicalKey(sp));
  }
  if (keys.size !== specs.length) throw new Error(`Tile "${spec}" lists the same shape twice`);
  specsCache.set(spec, specs);
  return specs;
}

// Every orientation of every allowed shape (the placements a tile can take).
const allOrientationsCache = new Map();
export function allOrientations(spec) {
  if (!allOrientationsCache.has(spec)) allOrientationsCache.set(spec, tileSpecs(spec).flatMap(getOrientations));
  return allOrientationsCache.get(spec);
}

// The distinct tile sizes (cell counts), ascending.
const tileSizesCache = new Map();
export function tileSizes(spec) {
  let sizes = tileSizesCache.get(spec);
  if (!sizes) {
    sizes = [...new Set(tileSpecs(spec).map(tileSize))].sort((a, b) => a - b);
    tileSizesCache.set(spec, sizes);
  }
  return sizes;
}
export const minTileSize = spec => tileSizes(spec)[0];
export const maxTileSize = spec => tileSizes(spec).at(-1);

// Can n cells be made of whole tiles, i.e. is n a sum of allowed tile sizes?
const feasibleCache = new Map();
export function sizeFeasible(spec, n) {
  let ok = feasibleCache.get(spec);
  if (!ok) { ok = [true]; feasibleCache.set(spec, ok); }
  const sizes = tileSizes(spec);
  while (ok.length <= n) {
    const k = ok.length;
    ok.push(sizes.some(z => z <= k && ok[k - z]));
  }
  return ok[n];
}

// Which allowed shape (index into tileSpecs) is this set of cells, or -1.
// Pass `puzzle` when the board may wrap (torus / mobius / klein).
export function shapeIndexOf(spec, cells, cols, puzzle = null) {
  const norm = puzzle?.wrap ? unfoldRegion(puzzle, cells) : normalize(cells.map(i => [Math.floor(i / cols), i % cols]), topologyOfTile(spec));
  if (!norm) return -1;
  const key = cellsKey(norm);
  return tileSpecs(spec).findIndex(sp => getOrientations(sp).some(o => cellsKey(o) === key));
}

// How many tiles of each allowed shape the solution uses: [count of shape 0, count of shape 1, ...].
export function solutionShapeCounts(puzzle, solution) {
  const counts = new Array(tileSpecs(puzzle.tile).length).fill(0);
  const byLabel = new Map();
  for (let i = 0; i < solution.length; i++) {
    if (solution[i] === BLOCKED) continue;
    if (!byLabel.has(solution[i])) byLabel.set(solution[i], []);
    byLabel.get(solution[i]).push(i);
  }
  for (const cells of byLabel.values()) {
    const k = shapeIndexOf(puzzle.tile, cells, puzzle.cols, puzzle);
    if (k >= 0) counts[k]++;
  }
  return counts;
}

// Orientation-independent identity of a shape (same for all rotations/reflections).
function canonicalKey(spec) {
  return getOrientations(spec).map(cellsKey).sort()[0];
}

const labelsByCanonical = new Map();     // topology name -> Map(canonical key -> label)

// Display name for a tile spec: a name from the library if the shape matches
// one (in any orientation), else "N-cell shape".
export function shapeName(spec) {
  if (spec.includes('+')) return tileSpecs(spec).map(shapeName).join(' + ');
  const topo = topologyOfTile(spec);
  let labels = labelsByCanonical.get(topo.name);
  if (!labels) {
    const table = topo === SQUARE ? SHAPE_LABELS : SHAPE_TABLES[topo.name].labels;
    labels = new Map(Object.keys(table).map(n => [canonicalKey(topo.prefix + n), table[n]]));
    labelsByCanonical.set(topo.name, labels);
  }
  const n = tileSize(spec);
  return labels.get(canonicalKey(spec)) ?? (n === 1 ? (topo === SQUARE ? 'monomino' : topo === HEX ? 'monohex' : topo === TRI ? 'triangle' : topo === CAIRO ? 'pentagon' : 'cell') : `${n}-cell shape`);
}

// The named shapes of a topology in menu order, as full specs ("L", "hex:h4a").
export const shapeOrder = topo => (topo === SQUARE ? SHAPE_ORDER : SHAPE_TABLES[topo.name].order.map(n => topo.prefix + n));

// --- Parsing ---------------------------------------------------------------

// Parse puzzle CSV text. Needs a header row whose first column is "name".
// Columns: name, rows, cols, grid  (required); tile, solution, rules, tier, score (optional).
// Blank lines and lines starting with '#' are ignored.
// Returns [{name, rows, cols, tile, grid, solution}].
// Given edges: marks that are part of the puzzle (pre-drawn for the player, who can't change them). A
// puzzle with just a few distinct tilings can be made unique by giving an edge or two. In the CSV they
// are one `given` column: items joined by `;`, each `<L or X>:<h or v>:<row>:<col>` (L = a line, X = a
// cross, i.e. "these two cells are in the same tile"; the edge is named as in the rest of the code:
// h = above cell (row, col), v = left of it). In memory: puzzle.givens = [['L', 'v', 2, 3], ...].
export function parseGivens(text, puzzle) {
  const out = [];
  for (const item of text.split(';').map(x => x.trim()).filter(Boolean)) {
    const [type, kind, r, c] = item.split(':');
    const row = Number(r), col = Number(c);
    if (!['L', 'X'].includes(type) || !topologyOfTile(puzzle.tile).kinds.includes(kind) || !Number.isInteger(row) || !Number.isInteger(col)) {
      throw new Error(`Puzzle "${puzzle.name}": bad given edge "${item}"`);
    }
    if (!isPlayableEdge(puzzle, kind, row, col)) throw new Error(`Puzzle "${puzzle.name}": given edge "${item}" is not between two open cells`);
    out.push([type, kind, row, col]);
  }
  return out;
}
// Do the puzzle's given edges rule these cells out as one tile? A given line inside them would cut it in
// two, and a given cross on their outline says a neighbouring cell is in the same tile.
export function givensRuleOutTile(puzzle, cells) {
  if (!puzzle.givens?.length) return false;
  const has = (type, [kind, r, c]) => puzzle.givens.some(g => g[0] === type && g[1] === kind && g[2] === r && g[3] === c);
  return tileInterior(puzzle, cells).some(e => has('L', e)) || tileOutline(puzzle, cells).some(e => has('X', e));
}
export const givensString = puzzle => (puzzle.givens ?? []).map(g => g.join(':')).join(';');
export const isGivenEdge = (puzzle, kind, r, c) => (puzzle.givens ?? []).some(g => g[1] === kind && g[2] === r && g[3] === c);

// Exact bag: an optional inventory of how many copies of each allowed shape the solution must use.
// In CSV it is a `bag` column parallel to `tile` (`tile` = "L+T", `bag` = "3+5"). In memory: puzzle.bag = [3, 5].
export function parseBag(text, puzzle) {
  const specs = tileSpecs(puzzle.tile);
  const parts = text.split('+').map(x => x.trim()).filter(Boolean);
  if (parts.length !== specs.length || parts.some(p => !/^[1-9]\d*$/.test(p))) {
    throw new Error(`Puzzle "${puzzle.name}": bad bag "${text}" (expected ${specs.length} positive counts joined with '+')`);
  }
  const bag = parts.map(Number);
  let open = 0;
  for (let i = 0; i < puzzle.grid.length; i++) if (puzzle.grid[i] === OPEN) open++;
  const covered = bag.reduce((sum, n, i) => sum + n * tileSize(specs[i]), 0);
  if (covered !== open) {
    throw new Error(`Puzzle "${puzzle.name}": bag "${text}" covers ${covered} cells, board has ${open} open cells`);
  }
  return bag;
}
export const bagString = puzzle => (puzzle.bag ?? []).join('+');

// --- Quotient surfaces (torus, mobius, klein) --------------------------------
// A square board can glue its opposite borders into a closed or non-orientable surface:
//   torus  : left <-> right parallel, top <-> bottom parallel
//   mobius : left <-> right twisted (r <-> rows-1-r), top/bottom solid walls
//   klein  : left <-> right twisted (r <-> rows-1-r), top <-> bottom parallel
// Universal-cover coordinates (r, c) in Z x Z map onto the canonical rows x cols grid via wrapCell.
export const WRAPS = new Set(['torus', 'mobius', 'klein']);
export const WRAP_LABELS = { torus: 'Torus', mobius: 'Möbius strip', klein: 'Klein bottle' };

export function wrapCell(wrap, rows, cols, r, c) {
  if (!wrap) return r >= 0 && r < rows && c >= 0 && c < cols ? { r, c, flip: 1 } : null;
  if (wrap === 'mobius' && (r < 0 || r >= rows)) return null;
  const tc = Math.floor(c / cols);
  const mc = ((c % cols) + cols) % cols;
  const flip = (wrap === 'mobius' || wrap === 'klein') && (tc & 1) ? -1 : 1;
  const rawR = flip === 1 ? r : rows - 1 - r;
  const cr = wrap === 'mobius' ? rawR : ((rawR % rows) + rows) % rows;
  return { r: cr, c: mc, flip };
}

// Canonical edge [kind, er, ec] separating two adjacent universal-cover cells (r1, c1) and (r2, c2).
// Seam edges reuse row 0 of `h` (top <-> bottom) and col 0 of `v` (left <-> right).
export function wrapEdgeBetween(wrap, rows, cols, r1, c1, r2, c2) {
  const a = wrapCell(wrap, rows, cols, r1, c1), b = wrapCell(wrap, rows, cols, r2, c2);
  if (!a || !b) return null;
  if (r1 === r2) {
    if (Math.abs(a.c - b.c) === 1) return ['v', a.r, Math.max(a.c, b.c)];
    return ['v', a.c === 0 ? a.r : b.r, 0];
  }
  if (Math.abs(a.r - b.r) === 1) return ['h', Math.max(a.r, b.r), a.c];
  return ['h', 0, a.c];
}

const WRAP_STEPS = [[-1, 0], [1, 0], [0, -1], [0, 1]];

// Neighbours of canonical cell `i`: [{ j, kind, er, ec, dr, dc, flip }] (open cells only).
export function openNeighborsOf(puzzle, i) {
  const { rows, cols, wrap } = puzzle;
  const r = Math.floor(i / cols), c = i % cols;
  const out = [];
  if (!wrap) {
    const topo = topologyOf(puzzle);
    for (const d of topo.dirsAt(r, c)) {
      const nr = r + d.dr, nc = c + d.dc;
      if (!isOpen(puzzle, nr, nc)) continue;
      out.push({ j: nr * cols + nc, kind: d.kind, er: r + d.kr, ec: c + d.kc, dr: d.dr, dc: d.dc, flip: 1 });
    }
    return out;
  }
  for (const [dr, dc] of WRAP_STEPS) {
    const nb = wrapCell(wrap, rows, cols, r + dr, c + dc);
    if (!nb) continue;
    const j = nb.r * cols + nb.c;
    if (puzzle.grid[j] !== OPEN) continue;
    const [kind, er, ec] = wrapEdgeBetween(wrap, rows, cols, r, c, r + dr, c + dc);
    out.push({ j, kind, er, ec, dr, dc, flip: nb.flip });
  }
  return out;
}

// Shortest Manhattan distance between two cells on the surface.
export function cellDist(puzzle, r1, c1, r2, c2) {
  const { rows, cols, wrap } = puzzle;
  if (!wrap) return topologyOf(puzzle).dist(r1 - r2, c1 - c2);
  const dc = Math.abs(c1 - c2), dcWrap = cols - dc;
  const dr = Math.abs(r1 - r2);
  if (wrap === 'torus') return Math.min(dr, rows - dr) + Math.min(dc, dcWrap);
  const drFlip = Math.abs(r1 - (rows - 1 - r2));
  if (wrap === 'mobius') return Math.min(dr + dc, drFlip + dcWrap);
  return Math.min(Math.min(dr, rows - dr) + dc, Math.min(drFlip, rows - drFlip) + dcWrap);
}

// Does the surface admit a consistent chessboard 2-colouring?
export function isTwoColorable(puzzle) {
  if (!puzzle.wrap) return topologyOf(puzzle).twoColor;
  const { rows, cols, wrap } = puzzle;
  if (wrap === 'torus') return rows % 2 === 0 && cols % 2 === 0;
  if (wrap === 'mobius') return (rows + cols) % 2 === 1;
  if (wrap === 'klein') return rows % 2 === 0 && cols % 2 === 1;
  return false;
}

// Lift a set of cells on a wrapped surface into flat local universal-cover coordinates (normalized),
// respecting optional `edges` (skipping EDGE_LINE) and Möbius/Klein vertical flips. Returns null if
// disconnected or self-wrapping.
export function unfoldRegion(puzzle, cells, edges = null) {
  if (!cells.length) return null;
  if (!puzzle.wrap) return normalize(cells.map(i => [Math.floor(i / puzzle.cols), i % puzzle.cols]), topologyOf(puzzle));
  const inside = new Set(cells);
  const pos = new Map([[cells[0], [0, 0, 1]]]);   // cell -> [lr, lc, flip]
  const queue = [cells[0]];
  for (let qi = 0; qi < queue.length; qi++) {
    const u = queue[qi];
    const [lr, lc, fp] = pos.get(u);
    for (const nb of openNeighborsOf(puzzle, u)) {
      if (!inside.has(nb.j)) continue;
      if (edges && getEdge(puzzle, edges, nb.kind, nb.er, nb.ec) === EDGE_LINE) continue;
      const nlr = lr + fp * nb.dr, nlc = lc + nb.dc, nfp = fp * nb.flip;
      const prev = pos.get(nb.j);
      if (prev) {
        if (prev[0] !== nlr || prev[1] !== nlc || prev[2] !== nfp) return null;   // wrapped around onto itself
      } else {
        pos.set(nb.j, [nlr, nlc, nfp]);
        queue.push(nb.j);
      }
    }
  }
  if (pos.size !== cells.length) return null;
  return normalize([...pos.values()].map(([lr, lc]) => [lr, lc]), SQUARE);
}

export function parseCsv(text) {
  const puzzles = [];
  let headers = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const cols = line.split(',').map(s => s.trim());
    if (cols[0] === 'name') { headers = cols; continue; }
    if (!headers) throw new Error('CSV must start with a header row beginning with "name"');
    const rec = {};
    headers.forEach((h, i) => { rec[h] = cols[i] ?? ''; });
    const rows = parseInt(rec.rows, 10);
    const ncols = parseInt(rec.cols, 10);
    const grid = rec.grid;
    if (!(rows > 0 && ncols > 0)) throw new Error(`Puzzle "${rec.name}": bad rows/cols`);
    if (grid.length !== rows * ncols) {
      throw new Error(`Puzzle "${rec.name}": grid has ${grid.length} chars, expected ${rows * ncols}`);
    }
    if (/[^.#]/.test(grid)) throw new Error(`Puzzle "${rec.name}": grid may only contain '.' and '#'`);
    const tile = rec.tile || 'L';
    try { tileSpecs(tile); } catch (err) { throw new Error(`Puzzle "${rec.name}": ${err.message}`); }
    const solution = rec.solution && rec.solution.length === grid.length ? rec.solution : '';
    const puzzle = {
      name: rec.name, rows, cols: ncols, tile, grid, solution,
      rules: rec.rules || '', tier: rec.tier || '',
      score: rec.score === undefined || rec.score === '' ? null : Number(rec.score),
    };
    if (rec.wrap) {
      if (!WRAPS.has(rec.wrap)) throw new Error(`Puzzle "${rec.name}": bad wrap "${rec.wrap}"`);
      if (topologyOfTile(tile) !== SQUARE) throw new Error(`Puzzle "${rec.name}": wrap is only supported on square grids`);
      const need = maxTileSize(tile) + 1;
      if (ncols < need || (rec.wrap !== 'mobius' && rows < need)) {
        throw new Error(`Puzzle "${rec.name}": wrapped dimension must be at least ${need}`);
      }
      puzzle.wrap = rec.wrap;
    }
    if (rec.given) puzzle.givens = parseGivens(rec.given, puzzle);
    if (rec.bag) puzzle.bag = parseBag(rec.bag, puzzle);
    // Optional `outside` column: a string like the grid, 'x' for a cell outside the board's shape (a plus sign, an octagon...
    // cut out of a rectangle). Those cells are blocked in the grid and play no part; they are just not drawn.
    if (rec.outside) {
      if (rec.outside.length !== grid.length || /[^.x]/.test(rec.outside)) throw new Error(`Puzzle "${rec.name}": bad outside column`);
      for (let i = 0; i < grid.length; i++) if (rec.outside[i] === 'x' && grid[i] !== '#') throw new Error(`Puzzle "${rec.name}": an outside cell must be blocked`);
      puzzle.outside = rec.outside;
    }
    puzzles.push(puzzle);
  }
  return puzzles;
}

export function toCsv(puzzles) {
  // Optional `rules` column: which deduction rules solve the puzzle (see rating.js).
  const withRules = puzzles.some(p => p.rules);
  const withTier = puzzles.some(p => p.tier);
  const withScore = puzzles.some(p => p.score !== undefined && p.score !== null);
  const withGiven = puzzles.some(p => p.givens?.length);
  const withOutside = puzzles.some(p => p.outside);
  const withBag = puzzles.some(p => p.bag?.length);
  const withWrap = puzzles.some(p => p.wrap);
  const lines = [`name,rows,cols,tile,grid,solution${withRules ? ',rules' : ''}${withTier ? ',tier' : ''}${withScore ? ',score' : ''}${withGiven ? ',given' : ''}${withOutside ? ',outside' : ''}${withBag ? ',bag' : ''}${withWrap ? ',wrap' : ''}`];
  for (const p of puzzles) {
    const row = [p.name, p.rows, p.cols, p.tile, p.grid, p.solution || ''];
    if (withRules) row.push(p.rules || '');
    if (withTier) row.push(p.tier || '');
    if (withScore) row.push(p.score ?? '');
    if (withGiven) row.push(givensString(p));
    if (withOutside) row.push(p.outside || '');
    if (withBag) row.push(bagString(p));
    if (withWrap) row.push(p.wrap || '');
    lines.push(row.join(','));
  }
  return lines.join('\n') + '\n';
}

// Stable 64-bit identifier (16 hex chars) for a puzzle's content: tile, size,
// grid and given edges. Independent of name and position in any set, so saved progress
// survives renumbering/reordering. (cyrb53-style non-cryptographic hash.)
export function puzzleHash(puzzle) {
  const str = `${puzzle.tile}|${puzzle.rows}x${puzzle.cols}|${puzzle.grid}${puzzle.givens?.length ? '|' + givensString(puzzle) : ''}${puzzle.bag?.length ? '|bag:' + bagString(puzzle) : ''}${puzzle.wrap ? '|wrap:' + puzzle.wrap : ''}`;
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

// --- Edges -----------------------------------------------------------------

// A blank set of marks: nothing drawn except the puzzle's given edges, if it has any. The marks are one
// Uint8Array per edge kind of the puzzle's topology (square: h and v).
export function newEdges(puzzle) {
  const topo = topologyOf(puzzle);
  const edges = {};
  for (const kind of topo.kinds) edges[kind] = new Uint8Array(topo.edgeLength(puzzle.rows, puzzle.cols, kind));
  for (const [type, kind, r, c] of puzzle.givens ?? []) edges[kind][topo.edgeIndex(puzzle.cols, kind, r, c)] = type === 'L' ? EDGE_LINE : EDGE_CROSS;
  return edges;
}

export function cloneEdges(e) {
  const out = {};
  for (const kind in e) out[kind] = e[kind].slice();
  return out;
}

export const edgeIndex = (puzzle, kind, r, c) => topologyOf(puzzle).edgeIndex(puzzle.cols, kind, r, c);

export const isOpen = (puzzle, r, c) =>
  r >= 0 && r < puzzle.rows && c >= 0 && c < puzzle.cols &&
  puzzle.grid[r * puzzle.cols + c] === OPEN;

// An edge is playable when both cells it separates are open: the cell (r, c) it is named for and the
// neighbour across it (square 'h': the cell above, 'v': the cell to the left; see topology.js).
export function isPlayableEdge(puzzle, kind, r, c) {
  if (puzzle.wrap) {
    const { rows, cols, wrap } = puzzle;
    if (r < 0 || r >= rows || c < 0 || c >= cols) return false;
    if (kind === 'h' && r === 0 && wrap === 'mobius') return false;
    const [a, b] = edgeCells(puzzle, kind, r, c);
    return puzzle.grid[a] === OPEN && puzzle.grid[b] === OPEN;
  }
  const topo = topologyOf(puzzle);
  const [dr, dc] = topo.kindOffset[kind];
  return topo.hasEdge(kind, r, c) && isOpen(puzzle, r + dr, c + dc) && isOpen(puzzle, r, c);
}

export function getEdge(puzzle, edges, kind, r, c) {
  return edges[kind][topologyOf(puzzle).edgeIndex(puzzle.cols, kind, r, c)];
}

export function setEdge(puzzle, edges, kind, r, c, state) {
  edges[kind][topologyOf(puzzle).edgeIndex(puzzle.cols, kind, r, c)] = state;
}

// --- Checking --------------------------------------------------------------

// Group open cells into regions connected through edges that are not LINEs
// (crosses are just reminders and don't separate anything), and test each
// region against the puzzle's tile shape.
// Returns { regions: [{cells: [idx...], valid, shape, wrong}], validCount, total, solved }
// (shape = index into tileSpecs(tile) of a valid region's shape, else -1)
// where total = number of tiles a solution needs: open cells / tile size when every allowed
// shape has the same size, else the number in the stored solution (null if there is none).
export function analyze(puzzle, edges) {
  const { rows, cols, tile } = puzzle;
  const topo = topologyOf(puzzle);
  const sizes = tileSizes(tile);
  const specs = tileSpecs(tile);
  const minSize = sizes[0];
  const keys = new Set(allOrientations(tile).map(cellsKey));
  const seen = new Uint8Array(rows * cols);
  const regions = [];
  const shapeCounts = new Array(specs.length).fill(0);
  let openCount = 0;

  for (let start = 0; start < rows * cols; start++) {
    if (puzzle.grid[start] !== OPEN) continue;
    openCount++;
    if (seen[start]) continue;
    const cells = [];
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const i = stack.pop();
      cells.push(i);
      for (const nb of openNeighborsOf(puzzle, i)) {
        if (seen[nb.j]) continue;
        if (edges[nb.kind][topo.edgeIndex(cols, nb.kind, nb.er, nb.ec)] === EDGE_LINE) continue;
        seen[nb.j] = 1;
        stack.push(nb.j);
      }
    }
    let valid = false, shape = -1;               // shape: which allowed shape (index into tileSpecs) a valid tile is
    if (sizes.includes(cells.length)) {
      const norm = puzzle.wrap ? unfoldRegion(puzzle, cells, edges) : normalize(cells.map(i => [Math.floor(i / cols), i % cols]), topo);
      valid = norm !== null && keys.has(cellsKey(norm));
      if (valid) {
        shape = specs.length === 1 ? 0 : shapeIndexOf(tile, cells, cols, puzzle);
        if (shape >= 0) shapeCounts[shape]++;
      }
    }
    // A region walled in by lines and blocked cells that can never be tiled is "wrong" (hatched on the board): one too
    // small to cut into two tiles that isn't a tile itself (too small, or tile-sized but the wrong shape), or one whose
    // size no set of tiles adds up to. (Other regions might still be cut up later.)
    regions.push({ cells, valid, shape, wrong: !valid && (cells.length < 2 * minSize || !sizeFeasible(tile, cells.length)) });
  }

  const validCount = regions.filter(r => r.valid).length;
  const bag = puzzle.bag;
  const bagMatch = !bag || bag.every((n, i) => shapeCounts[i] === n);
  const bagOver = bag ? bag.some((n, i) => shapeCounts[i] > n) : false;
  if (bag && !bagOver) {
    const rem = bag.map((n, i) => n - shapeCounts[i]);
    const remMin = specs.reduce((m, sp, i) => (rem[i] > 0 ? Math.min(m, tileSize(sp)) : m), Infinity);
    for (const r of regions) {
      if (!r.valid && !r.wrong) {
        if (r.cells.length < 2 * remMin || !bagSizeFeasible(tile, rem, r.cells.length)) r.wrong = true;
      }
    }
  }
  const total = bag ? bag.reduce((a, b) => a + b, 0)
    : sizes.length === 1 ? Math.floor(openCount / minSize)
      : puzzle.solution ? new Set(puzzle.solution.replaceAll(BLOCKED, '')).size : null;
  const solved = regions.length > 0 && validCount === regions.length && bagMatch;
  return { regions, validCount, total, solved, shapeCounts, bagMatch, bagOver };
}

// Convert a solution string (tile labels per cell) into edge lines: a LINE on
// every playable edge whose two cells carry different labels.
export function edgesFromSolution(puzzle, solution) {
  const edges = newEdges(puzzle);
  for (const [kind, r, c] of playableEdges(puzzle)) {
    const [a, b] = edgeCells(puzzle, kind, r, c);
    if (solution[a] !== solution[b]) setEdge(puzzle, edges, kind, r, c, EDGE_LINE);
  }
  return edges;
}

// --- Solver ----------------------------------------------------------------

const LABELS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
// Past 62 tiles (big boards in a loaded file), labels go on into the CJK block: still one character each, and none
// that means anything in a CSV. Two tiles must never share a label.
const MORE_LABELS = 0x4e00, MORE_COUNT = 0x9fff - 0x4e00 + 1;
const labelOf = i => {
  if (i < LABELS.length) return LABELS[i];
  if (i - LABELS.length >= MORE_COUNT) throw new Error(`too many tiles to label (${i + 1})`);
  return String.fromCharCode(MORE_LABELS + i - LABELS.length);
};

// Turn a per-cell tile-id array (negative = blocked) into a label string,
// labelling tiles in order of first appearance, '#' for blocked cells.
export function labelString(assign) {
  const map = new Map();
  let out = '';
  for (let k = 0; k < assign.length; k++) {
    if (assign[k] < 0) { out += BLOCKED; continue; }
    if (!map.has(assign[k])) map.set(assign[k], map.size);
    out += labelOf(map.get(assign[k]));
  }
  return out;
}

// Exact-cover search for tilings of a puzzle's open cells: Knuth's Algorithm X
// with dancing links. Items are the open cells; options are all placements of
// the tile on open cells. It always branches on the cell with the fewest
// remaining placements (0 = dead end, 1 = forced), which is what makes it
// several times faster than filling cells in row-major order.
//   limit   stop after this many tilings
//   rng     optional () => [0,1) ; when given, placements are shuffled first,
//           so the first tiling found is a random one
//   budget  max search nodes; exceeding it aborts the search
//   keep    store each tiling (per-cell tile ids, -1 for blocked cells) in
//           result.tilings
// Returns { count, aborted, tilings, nodes }.
// Every placement of the tile that fits inside a rows x cols board (open or not), as cell
// lists, in a fixed order (orientation, then row, then column). Cached per tile and board size:
// a search only has to drop the placements that touch a blocked cell.
const placementsCache = new Map();
const placementsWithShapeCache = new Map();
export function boardPlacementsWithShape(tile, rows, cols, wrap = '') {
  const key = `${tile}|${rows}x${cols}|${wrap}`;
  let all = placementsWithShapeCache.get(key);
  if (!all) {
    all = [];
    const topo = topologyOfTile(tile);
    const specs = tileSpecs(tile);
    const seen = wrap ? new Set() : null;
    for (let shape = 0; shape < specs.length; shape++) {
      for (const o of getOrientations(specs[shape])) {
        const anchors = wrap ? o : [o[0]];
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            if (!wrap && !topo.okShift(r, c - o[0][1])) continue;      // (triangles must keep pointing the same way)
            for (const [ar, ac] of anchors) {
              const cells = [];
              let ok = true;
              for (const [dr, dc] of o) {
                const cr = r - ar + dr, cc = c - ac + dc;
                if (wrap) {
                  const w = wrapCell(wrap, rows, cols, cr, cc);
                  if (!w) { ok = false; break; }
                  cells.push(w.r * cols + w.c);
                } else {
                  if (cr < 0 || cr >= rows || cc < 0 || cc >= cols) { ok = false; break; }
                  cells.push(cr * cols + cc);
                }
              }
              if (!ok || cells.length !== o.length) continue;
              if (wrap) {
                const sorted = [...cells].sort((a, b) => a - b);
                let dup = false;
                for (let k = 1; k < sorted.length; k++) if (sorted[k] === sorted[k - 1]) { dup = true; break; }
                if (dup) continue;
                const sk = sorted.join(',');
                if (seen.has(sk)) continue;
                seen.add(sk);
                all.push({ cells: sorted, shape });
              } else {
                all.push({ cells, shape });
              }
            }
          }
        }
      }
    }
    placementsWithShapeCache.set(key, all);
  }
  return all;
}

export function boardPlacements(tile, rows, cols, wrap = '') {
  const key = `${tile}|${rows}x${cols}|${wrap}`;
  let all = placementsCache.get(key);
  if (!all) {
    all = boardPlacementsWithShape(tile, rows, cols, wrap).map(p => p.cells);
    placementsCache.set(key, all);
  }
  return all;
}

// The search's linked-list arrays, reused between calls (every entry in use is rewritten).
let dlx = null;
function dlxArrays(total, m) {
  if (!dlx || total > dlx.size) {
    const size = Math.max(total, 2 * (dlx?.size ?? 0));
    const make = () => new Int32Array(size);
    dlx = { size, L: make(), R: make(), U: make(), D: make(), C: make(), S: make(), rowOf: make() };
  }
  dlx.S.fill(0, 0, m + 1);
  return dlx;
}

// `givens` (optional, the puzzle's given edges): only placements that agree with them are used, so the
// search finds exactly the tilings that match (a line: the two cells are in different tiles; a cross:
// the same tile). When `puzzle.bag` is set (and `ignoreBag` is false), only tilings using those exact
// counts of each shape are accepted.
export function searchTilings(puzzle, { limit = 2, rng = null, budget = Infinity, keep = true, givens = null, ignoreBag = false } = {}) {
  const { rows, cols, grid, tile } = puzzle;
  const n = rows * cols;
  const result = { count: 0, aborted: false, tilings: [], nodes: 0 };

  const itemOf = new Int32Array(n).fill(-1);
  let m = 0;
  for (let i = 0; i < n; i++) if (grid[i] === OPEN) itemOf[i] = ++m;   // items 1..m
  const bag = !ignoreBag && puzzle.bag?.length ? puzzle.bag : null;
  if (bag) {
    const specs = tileSpecs(tile);
    const covered = bag.reduce((sum, cnt, i) => sum + cnt * tileSize(specs[i]), 0);
    if (covered !== m) return result;
  } else if (!sizeFeasible(tile, m)) return result;

  // All placements of the tile on open cells, as lists of cell indices (with shape index when bag is active).
  const pls = [];
  const plShapes = bag ? [] : null;
  const rules = (givens ?? []).map(([type, kind, r, c]) => [type === 'L', ...edgeCells(puzzle, kind, r, c)]);
  for (const { cells, shape } of boardPlacementsWithShape(tile, rows, cols, puzzle.wrap || '')) {
    if (bag && bag[shape] <= 0) continue;
    let open = true;
    for (let k = 0; k < cells.length; k++) if (itemOf[cells[k]] < 0) { open = false; break; }
    if (open && rules.every(([isLine, a, b]) => {
      const hasA = cells.includes(a), hasB = cells.includes(b);
      return isLine ? !(hasA && hasB) : hasA === hasB;
    })) {
      pls.push(cells);
      if (plShapes) plShapes.push(shape);
    }
  }
  if (rng) {
    for (let i = pls.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [pls[i], pls[j]] = [pls[j], pls[i]];
      if (plShapes) [plShapes[i], plShapes[j]] = [plShapes[j], plShapes[i]];
    }
  }

  // Dancing-links matrix. Node 0 is the root, 1..m are column headers.
  let total = m + 1;
  for (const cells of pls) total += cells.length;
  // L, R, U, D, C: the links and column of each node; S: column sizes; rowOf: node -> placement index
  const { L, R, U, D, C, S, rowOf } = dlxArrays(total, m);
  for (let j = 0; j <= m; j++) {
    L[j] = j === 0 ? m : j - 1; R[j] = j === m ? 0 : j + 1; U[j] = D[j] = j; C[j] = j;
  }
  let nn = m + 1;
  pls.forEach((cells, pid) => {
    const first = nn;
    for (let k = 0; k < cells.length; k++, nn++) {
      const col = itemOf[cells[k]];
      C[nn] = col; rowOf[nn] = pid;
      U[nn] = U[col]; D[nn] = col; D[U[col]] = nn; U[col] = nn; S[col]++;
      if (k === 0) { L[nn] = R[nn] = nn; } else { L[nn] = nn - 1; R[nn] = first; R[nn - 1] = nn; L[first] = nn; }
    }
  });

  const shapeOf = plShapes ? Int32Array.from(plShapes) : null;
  const rem = bag ? Int32Array.from(bag) : null;
  const shapeAvail = bag ? new Int32Array(bag.length) : null;
  if (shapeAvail) for (let i = 0; i < shapeOf.length; i++) shapeAvail[shapeOf[i]]++;

  const cover = c => {
    L[R[c]] = L[c]; R[L[c]] = R[c];
    for (let i = D[c]; i !== c; i = D[i]) {
      if (shapeAvail) shapeAvail[shapeOf[rowOf[i]]]--;
      for (let j = R[i]; j !== i; j = R[j]) { U[D[j]] = U[j]; D[U[j]] = D[j]; S[C[j]]--; }
    }
  };
  const uncover = c => {
    for (let i = U[c]; i !== c; i = U[i]) {
      for (let j = L[i]; j !== i; j = L[j]) { S[C[j]]++; U[D[j]] = j; D[U[j]] = j; }
      if (shapeAvail) shapeAvail[shapeOf[rowOf[i]]]++;
    }
    L[R[c]] = c; R[L[c]] = c;
  };

  const chosen = [];   // placement ids of the current partial tiling
  let exhausted = 0;
  // Returns true when the search should stop (limit reached or budget blown).
  // On stopping we return without uncovering: the matrix is discarded anyway.
  const search = () => {
    if (++result.nodes > budget) { result.aborted = true; return true; }
    if (R[0] === 0) {
      if (rem) { for (let s = 0; s < rem.length; s++) if (rem[s] !== 0) return false; }
      result.count++;
      if (keep) {
        const assign = new Int16Array(n).fill(-1);
        chosen.forEach((pid, id) => { for (const cell of pls[pid]) assign[cell] = id; });
        result.tilings.push(assign);
      }
      return result.count >= limit;
    }
    if (rem) {
      for (let s = 0; s < rem.length; s++) if (rem[s] > 0 && shapeAvail[s] < rem[s]) return false;
    }
    let c = R[0], best = Infinity;
    if (!rem || exhausted === 0) {
      best = S[c];
      for (let j = R[c]; j !== 0 && best > 1; j = R[j]) if (S[j] < best) { best = S[j]; c = j; }
    } else {
      for (let j = R[0]; j !== 0 && best > 1; j = R[j]) {
        let cnt = 0;
        for (let r = D[j]; r !== j; r = D[r]) {
          if (rem[shapeOf[rowOf[r]]] > 0 && ++cnt >= best) break;
        }
        if (cnt < best) { best = cnt; c = j; if (best === 0) break; }
      }
    }
    if (best === 0) return false;
    cover(c);
    for (let r = D[c]; r !== c; r = D[r]) {
      const pid = rowOf[r];
      const sh = shapeOf ? shapeOf[pid] : -1;
      if (rem && rem[sh] === 0) continue;
      if (rem && --rem[sh] === 0) exhausted++;
      for (let j = R[r]; j !== r; j = R[j]) cover(C[j]);
      chosen.push(pid);
      if (search()) return true;
      chosen.pop();
      for (let j = L[r]; j !== r; j = L[j]) uncover(C[j]);
      if (rem && rem[sh]++ === 0) exhausted--;
    }
    uncover(c);
    return false;
  };
  search();
  return result;
}

// Find up to `limit` ways to cut the open cells into tiles of the puzzle's
// shape. Returns an array of solution strings (tile labels per cell, '#' for
// blocked cells).
export function solve(puzzle, limit = 2) {
  return searchTilings(puzzle, { limit }).tilings.map(labelString);
}

// Does a solution agree with the puzzle's given edges (a line where the solution has a tile boundary,
// a cross where both cells are in the same tile)?
export function matchesGivens(puzzle, solution) {
  return (puzzle.givens ?? []).every(([type, kind, r, c]) => {
    const [a, b] = edgeCells(puzzle, kind, r, c);
    return type === 'L' ? solution[a] !== solution[b] : solution[a] === solution[b];
  });
}

// The solutions of a puzzle that has given edges: the tilings that agree with the givens (an exact search
// over the placements that do). At most `limit` are returned; with a `budget` (search nodes) a search that
// runs out stops early, so only trust "fewer than limit" when no budget was given.
export function solveWithGivens(puzzle, limit = 2, budget = Infinity) {
  return searchTilings(puzzle, { limit, budget, givens: puzzle.givens }).tilings.map(labelString);
}

// Number of tilings, counted up to `cap`. Returns cap if the node budget is
// exhausted first (treat as "at least cap").
// The generator tools can swap in a faster counter (tools/lib/wasm_counter.mjs); it must give the
// same answer for every input.
let customCounter = null;
export function useCounter(fn) { customCounter = fn; }
export function countSolutions(puzzle, cap = 2, budget = Infinity) {
  if (customCounter && !puzzle.bag?.length && !puzzle.wrap) return customCounter(puzzle, cap, budget);
  const res = searchTilings(puzzle, { limit: cap, budget, keep: false });
  return res.aborted ? cap : res.count;
}

// --- Marks, hints ----------------------------------------------------------

// Every playable edge as [kind, r, c].
export function playableEdges(puzzle) {
  const out = [];
  if (puzzle.wrap) {
    for (const kind of ['h', 'v']) {
      for (let r = 0; r < puzzle.rows; r++) {
        for (let c = 0; c < puzzle.cols; c++) {
          if (isPlayableEdge(puzzle, kind, r, c)) out.push([kind, r, c]);
        }
      }
    }
    return out;
  }
  const topo = topologyOf(puzzle);
  for (const kind of topo.kinds) {
    const [dr, dc] = topo.kindOffset[kind];
    // every cell (r, c) of the board owns the edge on its `kind` side (when the neighbour across it exists)
    for (let r = Math.max(0, -dr); r < puzzle.rows; r++) {
      for (let c = Math.max(0, -dc); c < puzzle.cols; c++) {
        if (isPlayableEdge(puzzle, kind, r, c)) out.push([kind, r, c]);
      }
    }
  }
  return out;
}

// Is `solution` really a solution: blocked cells where the board has them, every group of touching cells with the same label
// one of the tile shapes, and the given edges respected? (Whether it is the only one is not checked.)
export function isSolutionOf(puzzle, solution) {
  const { grid } = puzzle;
  if (solution.length !== grid.length || [...grid].some((ch, i) => (ch === BLOCKED) !== (solution[i] === BLOCKED))) return false;
  const seen = new Set();
  for (let start = 0; start < grid.length; start++) {
    if (grid[start] === BLOCKED || seen.has(start)) continue;
    const tile = [start];
    seen.add(start);
    for (let k = 0; k < tile.length; k++) {
      for (const nb of openNeighborsOf(puzzle, tile[k])) {
        if (!seen.has(nb.j) && solution[nb.j] === solution[start]) { seen.add(nb.j); tile.push(nb.j); }
      }
    }
    if (!cellsFormTile(puzzle, tile)) return false;
  }
  if (!matchesGivens(puzzle, solution)) return false;
  if (puzzle.bag?.length) {
    const counts = solutionShapeCounts(puzzle, solution);
    if (!puzzle.bag.every((n, i) => counts[i] === n)) return false;
  }
  return true;
}

// The puzzle's solution string: the stored one if it is a solution, otherwise computed when the puzzle has exactly one.
// null if neither is available. The search is bounded (it runs on the page's main thread, and a hand-made file can hold a
// board it would chew on for minutes): a puzzle too hard to settle within the budget has no solution to give.
export const SOLVE_BUDGET = 5e6;     // search nodes: under a second here, a few on a slow phone; shipped puzzles need a few thousand at most
export function getSolution(puzzle, budget = SOLVE_BUDGET) {
  if (puzzle.solution && isSolutionOf(puzzle, puzzle.solution)) return puzzle.solution;
  const { tilings, aborted } = searchTilings(puzzle, { limit: 2, budget, givens: puzzle.givens });
  return !aborted && tilings.length === 1 ? labelString(tilings[0]) : null;
}

// Compare the player's marks with the solution. A line is wrong where the
// solution has no line (both cells in one tile); a cross is wrong where the
// solution does have a line. Returns [{kind, r, c, state}] of wrong marks.
export function checkMarks(puzzle, edges, solution) {
  const expected = edgesFromSolution(puzzle, solution);
  const wrong = [];
  for (const [kind, r, c] of playableEdges(puzzle)) {
    const mark = getEdge(puzzle, edges, kind, r, c);
    const needsLine = getEdge(puzzle, expected, kind, r, c) === EDGE_LINE;
    if ((mark === EDGE_LINE && !needsLine) || (mark === EDGE_CROSS && needsLine)) {
      wrong.push({ kind, r, c, state: mark });
    }
  }
  return wrong;
}

// The two cell indices an interior edge separates (the neighbour first, then cell (r, c)).
export function edgeCells(puzzle, kind, r, c) {
  if (puzzle.wrap) {
    const { rows, cols, wrap } = puzzle;
    if (kind === 'h' && r === 0) return [(rows - 1) * cols + c, c];
    if (kind === 'v' && c === 0) {
      const lr = wrap === 'mobius' || wrap === 'klein' ? rows - 1 - r : r;
      return [lr * cols + cols - 1, r * cols];
    }
  }
  return edgeCellsOf(topologyOf(puzzle), puzzle.cols, kind, r, c);
}

// Cell -> id (index in `regions`, from analyze) of the closed region it is in: a region fully walled in by lines and
// blocked cells that is as big as one tile or smaller. A cross between two cells of one of these tells the player nothing.
export function closedRegions(puzzle, regions) {
  const size = maxTileSize(puzzle.tile), closed = new Map();
  regions.forEach((reg, id) => { if (reg.cells.length <= size) reg.cells.forEach(i => closed.set(i, id)); });
  return closed;
}

// Edges where the solution has no line and the player has made no mark:
// candidates for a "place a cross" hint. Edges inside an already closed shape
// (a region fully walled in, as big as one tile or smaller) are skipped: a
// cross there tells the player nothing. Returns [[kind, r, c], ...].
export function crossHints(puzzle, edges, solution) {
  const expected = edgesFromSolution(puzzle, solution);
  const closed = closedRegions(puzzle, analyze(puzzle, edges).regions);
  return playableEdges(puzzle).filter(([kind, r, c]) => {
    if (getEdge(puzzle, expected, kind, r, c) === EDGE_LINE) return false;
    if (getEdge(puzzle, edges, kind, r, c) !== EDGE_EMPTY) return false;
    const [a, b] = edgeCells(puzzle, kind, r, c);
    return !(closed.has(a) && closed.get(a) === closed.get(b));     // inside a closed shape
  });
}

// The edge between two adjacent cells (cell indices), as [kind, r, c], or null if they aren't adjacent.
function edgeBetween(puzzle, a, b) {
  return topoEdgeBetween(topologyOf(puzzle), puzzle.cols, a, b);
}

// --- Placements covering a cell --------------------------------------------
// The geometry of "every way the tile can sit on the board so that it covers
// this cell" never changes for a puzzle, so it is computed once per puzzle and
// cell (lazily) and reused. Each placement is
//   { cells, outline, inner, innerIdx, outIdx }
// where outline = edges between the placement and the open cells around it,
// inner = edges between two of its own cells, both as [kind, r, c], and the
// typed arrays (one per edge kind) hold the same edges as indices into edges[kind]
// for fast checking.
const placementCache = new WeakMap();   // puzzle -> per-cell placement lists

function buildPlacements(puzzle, cell) {
  const { rows, cols, tile, wrap } = puzzle;
  const topo = topologyOf(puzzle);
  const specs = tileSpecs(tile);
  const r0 = Math.floor(cell / cols), c0 = cell % cols;
  const seen = new Set();
  const out = [];
  for (let shape = 0; shape < specs.length; shape++) {
    for (const o of getOrientations(specs[shape])) {
      for (const [ar, ac] of o) {            // which tile cell lands on `cell`
        if (!wrap && !topo.okShift(r0 - ar, c0 - ac)) continue;
        const cells = [];
        let ok = true;
        for (const [dr, dc] of o) {
          const r = r0 - ar + dr, c = c0 - ac + dc;
          if (wrap) {
            const w = wrapCell(wrap, rows, cols, r, c);
            if (!w || puzzle.grid[w.r * cols + w.c] !== OPEN) { ok = false; break; }
            cells.push(w.r * cols + w.c);
          } else {
            if (!isOpen(puzzle, r, c)) { ok = false; break; }
            cells.push(r * cols + c);
          }
        }
        if (!ok) continue;
        cells.sort((x, y) => x - y);
        if (wrap) {
          let dup = false;
          for (let k = 1; k < cells.length; k++) if (cells[k] === cells[k - 1]) { dup = true; break; }
          if (dup) continue;
        }
        const key = cells.join(',');
        if (seen.has(key)) continue;
        seen.add(key);

        const inside = new Set(cells);
        const outline = [], inner = [];
        for (const a of cells) {
          for (const nb of openNeighborsOf(puzzle, a)) {
            const edge = [nb.kind, nb.er, nb.ec];
            if (!inside.has(nb.j)) outline.push(edge);
            else if (nb.j > a) inner.push(edge);   // each inner edge once
          }
        }
        const idx = (list, kind) => Int32Array.from(list.filter(e => e[0] === kind).map(([k, r, c]) => topo.edgeIndex(cols, k, r, c)));
        out.push({
          cells, outline, inner, shape,
          innerIdx: topo.kinds.map(k => idx(inner, k)), outIdx: topo.kinds.map(k => idx(outline, k)),   // per edge kind (topo.kinds order), as indices into edges[kind]
        });
      }
    }
  }
  return out;
}

function placementsFor(puzzle, cell) {
  let perCell = placementCache.get(puzzle);
  if (!perCell) { perCell = new Array(puzzle.rows * puzzle.cols); placementCache.set(puzzle, perCell); }
  return perCell[cell] ??= buildPlacements(puzzle, cell);
}

// Can n cells be made from a subset of the remaining bag counts `rem`?
export function bagSizeFeasible(tile, rem, n) {
  if (n === 0) return true;
  const specs = tileSpecs(tile);
  const ok = new Uint8Array(n + 1);
  ok[0] = 1;
  for (let s = 0; s < specs.length; s++) {
    const sz = tileSize(specs[s]), cnt = rem[s];
    if (cnt <= 0 || sz > n) continue;
    for (let c = 0; c < cnt; c++) {
      for (let k = n; k >= sz; k--) if (ok[k - sz]) ok[k] = 1;
    }
  }
  return ok[n] === 1;
}

function boardState(puzzle, edges) {
  const a = analyze(puzzle, edges);
  const done = new Uint8Array(puzzle.rows * puzzle.cols);
  for (const region of a.regions) if (region.valid) for (const i of region.cells) done[i] = 1;
  const rem = puzzle.bag?.length ? puzzle.bag.map((n, i) => n - a.shapeCounts[i]) : null;
  return { a, done, rem };
}

export function remainingBag(puzzle, edges) {
  if (!puzzle.bag?.length) return null;
  const a = analyze(puzzle, edges);
  return puzzle.bag.map((n, i) => n - a.shapeCounts[i]);
}

function placementFitsEdges(puzzle, edges, p) {
  const kinds = topologyOf(puzzle).kinds;
  for (let k = 0; k < kinds.length; k++) {
    const marks = edges[kinds[k]], inner = p.innerIdx[k], outer = p.outIdx[k];
    for (let i = 0; i < inner.length; i++) if (marks[inner[i]] === EDGE_LINE) return false;
    for (let i = 0; i < outer.length; i++) if (marks[outer[i]] === EDGE_CROSS) return false;
  }
  return true;
}

// Placements of the tile that cover cell `cell` and don't contradict the
// player's marks (and remaining bag counts, when `puzzle.bag` is set): no line between
// two of its cells, no cross on its outline.
// Returns [{cells, outline, inner, shape, ...}] (shared, read-only objects: see above).
// With `firstOnly`, stops after finding one (enough to test whether any fits).
export function consistentPlacements(puzzle, edges, cell, firstOnly = false, rem = undefined) {
  const bagRem = rem !== undefined ? rem : remainingBag(puzzle, edges);
  const out = [];
  for (const p of placementsFor(puzzle, cell)) {
    if (bagRem && bagRem[p.shape] <= 0) continue;
    if (placementFitsEdges(puzzle, edges, p)) {
      out.push(p);
      if (firstOnly) return out;
    }
  }
  return out;
}

// All distinct consistent placements of `shape` on unfinished open cells.
function bagConsistentPlacements(puzzle, edges, shape, done, rem) {
  if (!rem || rem[shape] <= 0) return [];
  const out = [];
  for (let cell = 0; cell < puzzle.rows * puzzle.cols; cell++) {
    if (puzzle.grid[cell] !== OPEN || done[cell]) continue;
    for (const p of placementsFor(puzzle, cell)) {
      if (p.shape !== shape || p.cells[0] !== cell) continue;
      if (p.cells.some(i => done[i])) continue;
      if (placementFitsEdges(puzzle, edges, p)) out.push(p);
    }
  }
  return out;
}

// Cells that are already inside a finished tile: a region walled in by lines (and blocked
// cells) that is exactly one valid tile. Hints that reason about "every way to cover this
// cell" skip them: nothing is left to deduce there. (With several allowed shapes a cell in a
// finished big tile can still look as if a smaller tile might cover it, e.g. an L inside a
// finished P, which would only strand the remaining cell.) Returns a 0/1 array per cell.
export function finishedTileCells(puzzle, edges) {
  return boardState(puzzle, edges).done;
}

// Rudimentary deduction: find an open cell that only one placement of the tile
// can cover (given the marks so far) whose outline isn't fully drawn yet.
// Returns { cell, cells, lines } where lines are the outline edges still
// missing a line, or null. (Assumes the existing marks are correct.)
export function* forcedTiles(puzzle, edges) {
  const seen = new Set();                     // several cells can be forced into one tile
  const { done, rem } = boardState(puzzle, edges);
  for (let cell = 0; cell < puzzle.rows * puzzle.cols; cell++) {
    if (puzzle.grid[cell] !== OPEN || done[cell]) continue;
    const options = consistentPlacements(puzzle, edges, cell, false, rem);
    if (options.length !== 1) continue;
    const { cells, outline } = options[0];
    const key = cells.join(',');
    if (seen.has(key)) continue;
    const lines = outline.filter(([kind, r, c]) => getEdge(puzzle, edges, kind, r, c) !== EDGE_LINE);
    if (!lines.length) continue;
    seen.add(key);
    yield { cell, cells, lines };
  }
}

export function forcedTile(puzzle, edges) {
  return forcedTiles(puzzle, edges).next().value ?? null;
}

// Every such deduction available right now (one per tile), in board order.
export function allForcedTiles(puzzle, edges) {
  return [...forcedTiles(puzzle, edges)];
}

// --- Contradictions ------------------------------------------------------------
// Ways a position can be proven impossible (used to eliminate hypothetical tiles):
//   cell    some open cell has no placement of the tile left
//   size    a region walled in by lines (cells connected through non-line edges;
//           tiles can't cross lines) has a size that isn't a multiple of the tile size
//   parity  such a region has a chessboard black/white imbalance that no set of
//           tiles can produce
// "mode" says which to test: 'cell' < 'size' < 'parity' (each includes the ones before).

// Chessboard imbalance (even-coloured cells minus odd-coloured) one placed tile can
// have: +i or -i for each orientation's i, depending on which colour it starts on.
const imbalanceCache = new Map();
function tileImbalances(spec) {
  if (!imbalanceCache.has(spec)) {
    const set = new Set();
    const flips = topologyOfTile(spec).flipsColor;      // moving a tile by one cell swaps its colours (squares) or not (triangles)
    for (const o of getOrientations(spec)) {
      let i = 0;
      for (const [r, c] of o) i += ((r + c) & 1) === 0 ? 1 : -1;
      set.add(i);
      if (flips) set.add(-i);
    }
    imbalanceCache.set(spec, [...set]);
  }
  return imbalanceCache.get(spec);
}

// Imbalances that tiles with n cells in total can add up to (any mix of the allowed
// shapes): reach[k] is the set for k cells.
const reachableCache = new Map();
function reachableImbalances(spec, n) {
  let reach = reachableCache.get(spec);
  if (!reach) { reach = [new Set([0])]; reachableCache.set(spec, reach); }
  const shapes = tileSpecs(spec).map(sp => ({ size: tileSize(sp), d: tileImbalances(sp) }));
  while (reach.length <= n) {
    const k = reach.length, set = new Set();
    for (const { size, d } of shapes) {
      if (size > k) continue;
      for (const s0 of reach[k - size]) for (const x of d) set.add(s0 + x);
    }
    reach.push(set);
  }
  return reach[n];
}

function reachableBagImbalances(tile, rem, n) {
  const specs = tileSpecs(tile);
  const dp = Array.from({ length: n + 1 }, () => null);
  dp[0] = new Set([0]);
  for (let s = 0; s < specs.length; s++) {
    const sz = tileSize(specs[s]), cnt = rem[s];
    if (cnt <= 0 || sz > n) continue;
    const imbs = tileImbalances(specs[s]);
    for (let c = 0; c < cnt; c++) {
      for (let k = n; k >= sz; k--) {
        const prev = dp[k - sz];
        if (!prev) continue;
        const cur = (dp[k] ??= new Set());
        for (const v of prev) for (const d of imbs) cur.add(v + d);
      }
    }
  }
  return dp[n] ?? new Set();
}

// The first region (see above) that cannot be tiled, as {kind, cells}, or null.
export function findPocketContradiction(puzzle, edges, mode = 'size', analysis = null, rem = null) {
  const { rows, cols, tile } = puzzle;
  const topo = topologyOf(puzzle);
  const parity = mode === 'parity' && isTwoColorable(puzzle);     // (a grid/surface without a two-colouring only has the size test)
  if (puzzle.bag?.length) {
    const a = analysis ?? analyze(puzzle, edges);
    const bagRem = rem ?? puzzle.bag.map((n, i) => n - a.shapeCounts[i]);
    for (let s = 0; s < bagRem.length; s++) if (bagRem[s] < 0) return { kind: 'bagOver', shape: s, cells: [] };
    for (const region of a.regions) {
      if (region.valid) continue;
      if (!bagSizeFeasible(tile, bagRem, region.cells.length)) return { kind: 'size', cells: region.cells };
      if (parity) {
        let balance = 0;
        for (const i of region.cells) balance += ((((i / cols) | 0) + (i % cols)) & 1) === 0 ? 1 : -1;
        if (!reachableBagImbalances(tile, bagRem, region.cells.length).has(balance)) return { kind: 'parity', cells: region.cells };
      }
    }
    return null;
  }
  const seen = new Uint8Array(rows * cols);
  const stack = [];
  for (let start = 0; start < rows * cols; start++) {
    if (puzzle.grid[start] !== OPEN || seen[start]) continue;
    const cells = [];
    let balance = 0;
    seen[start] = 1; stack.push(start);
    while (stack.length) {
      const i = stack.pop();
      cells.push(i);
      const r = (i / cols) | 0, c = i % cols;
      balance += ((r + c) & 1) === 0 ? 1 : -1;
      for (const nb of openNeighborsOf(puzzle, i)) {
        if (seen[nb.j] || edges[nb.kind][topo.edgeIndex(cols, nb.kind, nb.er, nb.ec)] === EDGE_LINE) continue;
        seen[nb.j] = 1; stack.push(nb.j);
      }
    }
    if (!sizeFeasible(tile, cells.length)) return { kind: 'size', cells };
    if (parity && !reachableImbalances(tile, cells.length).has(balance)) {
      return { kind: 'parity', cells };
    }
  }
  return null;
}

// Is the position impossible? Looks for a cell with no placement near `nearCells`
// (only cells within one tile's reach of a change can have lost a placement), and,
// for modes beyond 'cell', for an untileable region anywhere. Returns
// {kind, cells} or null.
export function findContradiction(puzzle, edges, nearCells, mode = 'size') {
  if (puzzle.bag?.length) {
    const { a, done, rem } = boardState(puzzle, edges);
    for (let s = 0; s < rem.length; s++) if (rem[s] < 0) return { kind: 'bagOver', shape: s, cells: [] };
    if (rem.some(v => v === 0)) {
      for (let i = 0; i < puzzle.rows * puzzle.cols; i++) {
        if (puzzle.grid[i] === OPEN && !done[i] && consistentPlacements(puzzle, edges, i, true, rem).length === 0) return { kind: 'cell', cells: [i] };
      }
    } else {
      const dead = findDeadCellNear(puzzle, edges, nearCells, maxTileSize(puzzle.tile), rem, done);
      if (dead !== -1) return { kind: 'cell', cells: [dead] };
    }
    for (let s = 0; s < rem.length; s++) {
      if (rem[s] <= 0) continue;
      const opts = bagConsistentPlacements(puzzle, edges, s, done, rem);
      if (opts.length < rem[s]) return { kind: 'bagStarved', shape: s, cells: [] };
      if (rem[s] === 2 && opts.length <= 8) {
        let pairOk = false;
        for (let i = 0; i < opts.length && !pairOk; i++) {
          const set = new Set(opts[i].cells);
          for (let j = i + 1; j < opts.length && !pairOk; j++) if (opts[j].cells.every(c => !set.has(c))) pairOk = true;
        }
        if (!pairOk) return { kind: 'bagStarved', shape: s, cells: [] };
      }
    }
    return mode === 'cell' ? null : findPocketContradiction(puzzle, edges, mode, a, rem);
  }
  const dead = findDeadCellNear(puzzle, edges, nearCells, maxTileSize(puzzle.tile));
  if (dead !== -1) return { kind: 'cell', cells: [dead] };
  return mode === 'cell' ? null : findPocketContradiction(puzzle, edges, mode);
}

// An open cell near `cells` that is left with no placement fitting the marks,
// or -1. Drawing lines around a tile can only affect placements within one
// tile's reach of it, so only cells within Manhattan distance `reach` are
// examined. (Stops at the first one found; see findDeadCellsNear for all.)
function findDeadCellNear(puzzle, edges, cells, reach, rem = undefined, done = null) {
  const { rows, cols } = puzzle;
  const pts = cells.map(i => [Math.floor(i / cols), i % cols]);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      if (!isOpen(puzzle, r, c) || (done && done[idx])) continue;
      if (!pts.some(([pr, pc]) => cellDist(puzzle, pr, pc, r, c) <= reach)) continue;
      if (consistentPlacements(puzzle, edges, idx, true, rem).length === 0) return idx;
    }
  }
  return -1;
}

// All open cells near `cells` that are left with no placement fitting the marks.
function findDeadCellsNear(puzzle, edges, cells, reach, rem = undefined, done = null) {
  const { rows, cols } = puzzle;
  const pts = cells.map(i => [Math.floor(i / cols), i % cols]);
  const dead = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      if (!isOpen(puzzle, r, c) || (done && done[idx])) continue;
      if (!pts.some(([pr, pc]) => cellDist(puzzle, pr, pc, r, c) <= reach)) continue;
      if (consistentPlacements(puzzle, edges, idx, true, rem).length === 0) dead.push(idx);
    }
  }
  return dead;
}

// Lookahead deduction: find an open cell with several
// placements consistent with the marks such that, for all but one of them,
// outlining the placement would leave some other cell with no possible
// placement at all (a contradiction). The one survivor must be right.
// Returns { cell, cells, lines, ruledOut, alternatives, sharedDead } or null:
// (alternatives[i].reason says why that placement fails: a {kind, cells} contradiction)
//   cell         the cell the deduction is about (the "origin")
//   cells, lines the surviving tile and the outline lines still to draw
//   alternatives [{cells, dead: [cell, ...]}] each ruled-out placement with the
//                cells it would strand
//   sharedDead   cells stranded by EVERY alternative, nearest the origin first
//                (often empty; then no single cell explains the deduction)
// An optional {minOptions, maxOptions} restricts which origin cells qualify, by
// their number of consistent placements (see LOOKAHEAD_2 / LOOKAHEAD_3).
// (Assumes the existing marks are correct.)
export function* lookaheadTiles(puzzle, edges, { minOptions = 2, maxOptions = Infinity, mode = 'size' } = {}) {
  const reach = maxTileSize(puzzle.tile);
  const { cols } = puzzle;
  const dist = topologyOf(puzzle).dist;
  const seen = new Set();                     // several origin cells can lead to one tile
  const { done, rem } = boardState(puzzle, edges);
  for (let cell = 0; cell < puzzle.rows * puzzle.cols; cell++) {
    if (puzzle.grid[cell] !== OPEN || done[cell]) continue;
    const options = consistentPlacements(puzzle, edges, cell, false, rem);
    // (1 option is forcedTile's job)
    if (options.length < Math.max(2, minOptions) || options.length > maxOptions) continue;

    const survivors = [], failed = [];
    for (const opt of options) {
      const trial = cloneEdges(edges);
      for (const [kind, r, c] of opt.outline) setEdge(puzzle, trial, kind, r, c, EDGE_LINE);
      // (only whether the placement fails matters at this stage)
      const reason = findContradiction(puzzle, trial, opt.cells, mode);
      (reason ? failed : survivors).push({ ...opt, trial, reason });
    }
    if (survivors.length !== 1) continue;

    const { cells, outline } = survivors[0];
    const key = cells.join(',');
    if (seen.has(key)) continue;
    const lines = outline.filter(([kind, r, c]) => getEdge(puzzle, edges, kind, r, c) !== EDGE_LINE);
    if (!lines.length) continue;
    seen.add(key);

    // Now that this deduction is going to be reported, work out which cells each
    // alternative strands, and which cells every alternative strands.
    const alternatives = failed.map(f => {
      const st = puzzle.bag?.length ? boardState(puzzle, f.trial) : null;
      return { cells: f.cells, dead: findDeadCellsNear(puzzle, f.trial, f.cells, reach, st?.rem, st?.done), reason: f.reason };
    });
    const candidates = new Set(alternatives.flatMap(a => a.dead));
    const [or, oc] = [Math.floor(cell / cols), cell % cols];
    const sharedDead = [...candidates]
      .filter(c => failed.every(f => {
        const st = puzzle.bag?.length ? boardState(puzzle, f.trial) : null;
        return !(st?.done[c]) && consistentPlacements(puzzle, f.trial, c, true, st?.rem).length === 0;
      }))
      .sort((a, b) => dist(Math.floor(a / cols) - or, a % cols - oc) - dist(Math.floor(b / cols) - or, b % cols - oc) || a - b);
    yield { cell, cells, lines, ruledOut: alternatives.length, alternatives, sharedDead };
  }
}

// "Eliminate, then compare": a cell with three or more possible tiles where SOME (not all but one)
// lead straight to a contradiction (a cell with no tile, or a pocket that can't be tiled: one
// step, no chain of consequences). Drop those tiles; the tiles that are left must agree: an edge on
// the outline of every one of them is a line, an edge inside every one of them is a cross. (With one
// survivor this is lookahead3, whose result is the whole tile.) Yields
// { cell, lines, crosses, ruledOut, survivors, alternatives: [{cells, dead, reason}], sharedDead }.
export function* eliminateTiles(puzzle, edges, { mode = 'size' } = {}) {
  const reach = maxTileSize(puzzle.tile);
  const { cols } = puzzle;
  const dist = topologyOf(puzzle).dist;
  const seen = new Set();
  const { done, rem } = boardState(puzzle, edges);
  const keyOf = ([kind, r, c]) => `${kind}${r}:${c}`;
  for (let cell = 0; cell < puzzle.rows * puzzle.cols; cell++) {
    if (puzzle.grid[cell] !== OPEN || done[cell]) continue;
    const options = consistentPlacements(puzzle, edges, cell, false, rem);
    if (options.length < 3) continue;                           // two tiles: lookahead2's job
    const survivors = [], failed = [];
    for (const opt of options) {
      const trial = cloneEdges(edges);
      for (const [kind, r, c] of opt.outline) setEdge(puzzle, trial, kind, r, c, EDGE_LINE);
      const reason = findContradiction(puzzle, trial, opt.cells, mode);
      (reason ? failed : survivors).push({ ...opt, trial, reason });
    }
    if (survivors.length < 2 || !failed.length) continue;       // none dropped: nothing learned; one left: lookahead3
    const outN = new Map(), inN = new Map(), edgeOf = new Map();
    for (const o of survivors) {
      o.outline.forEach(e => { outN.set(keyOf(e), (outN.get(keyOf(e)) ?? 0) + 1); edgeOf.set(keyOf(e), e); });
      o.inner.forEach(e => { inN.set(keyOf(e), (inN.get(keyOf(e)) ?? 0) + 1); edgeOf.set(keyOf(e), e); });
    }
    const lines = [...outN].filter(([, n]) => n === survivors.length).map(([k]) => edgeOf.get(k))
      .filter(([kind, r, c]) => getEdge(puzzle, edges, kind, r, c) !== EDGE_LINE);
    const crosses = [...inN].filter(([, n]) => n === survivors.length).map(([k]) => edgeOf.get(k))
      .filter(([kind, r, c]) => getEdge(puzzle, edges, kind, r, c) === EDGE_EMPTY);
    if (!lines.length && !crosses.length) continue;
    const key = [...lines.map(e => 'L' + keyOf(e)), ...crosses.map(e => 'X' + keyOf(e))].sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);

    const alternatives = failed.map(f => {
      const st = puzzle.bag?.length ? boardState(puzzle, f.trial) : null;
      return { cells: f.cells, dead: findDeadCellsNear(puzzle, f.trial, f.cells, reach, st?.rem, st?.done), reason: f.reason };
    });
    const candidates = new Set(alternatives.flatMap(a => a.dead));
    const [or, oc] = [Math.floor(cell / cols), cell % cols];
    const sharedDead = [...candidates]
      .filter(c => failed.every(f => {
        const st = puzzle.bag?.length ? boardState(puzzle, f.trial) : null;
        return !(st?.done[c]) && consistentPlacements(puzzle, f.trial, c, true, st?.rem).length === 0;
      }))
      .sort((a, b) => dist(Math.floor(a / cols) - or, a % cols - oc) - dist(Math.floor(b / cols) - or, b % cols - oc) || a - b);
    yield { cell, lines, crosses, ruledOut: failed.length, survivors: survivors.length, alternatives, sharedDead };
  }
}

export function eliminateTile(puzzle, edges, options) {
  return eliminateTiles(puzzle, edges, options).next().value ?? null;
}

export function allEliminateTiles(puzzle, edges, options) {
  return [...eliminateTiles(puzzle, edges, options)];
}

export function lookaheadTile(puzzle, edges, range) {
  return lookaheadTiles(puzzle, edges, range).next().value ?? null;
}

// Every such deduction available right now (one per tile), in board order.
export function allLookaheadTiles(puzzle, edges, range) {
  return [...lookaheadTiles(puzzle, edges, range)];
}

// The two flavours of lookahead, by how many placements the origin cell has:
//   LOOKAHEAD_2  exactly two placements, and one of them leads to a contradiction
//                (the easy case: "it's one or the other, and this one fails")
//   LOOKAHEAD_3  three or more placements, all but one of which fail
//   LOOKAHEAD_PARITY  any number of placements, but the contradiction may also be a
//                     region whose chessboard colours are unbalanced
// All three count regions whose size isn't a multiple of the tile as contradictions
// (the parity rule is only reached when the others find nothing).
export const LOOKAHEAD_2 = { minOptions: 2, maxOptions: 2, mode: 'size' };
export const LOOKAHEAD_3 = { minOptions: 3, mode: 'size' };
export const LOOKAHEAD_PARITY = { minOptions: 2, mode: 'parity' };

// --- Edge intersection -----------------------------------------------------------
// For a cell with several possible tiles, an edge that is on the outline of EVERY
// one of them must be a line, and an edge that lies inside EVERY one of them
// (both its cells in the tile) must not be: mark it with a cross. This makes
// progress without choosing between the tiles. (A cell with a single neighbour is
// the simplest case: the edge to that neighbour is inside every tile.)
// An optional {minOptions, maxOptions} restricts which cells qualify, by how many
// possible tiles they have. Yields { cell, lines, crosses, options } where lines/crosses are [[kind, r, c]]
// edges that aren't marked that way yet, one item per distinct set of edges.
export function* edgeDeductions(puzzle, edges, { minOptions = 2, maxOptions = Infinity } = {}) {
  const topo = topologyOf(puzzle), { cols } = puzzle;
  const kindNumber = Object.fromEntries(topo.kinds.map((k, i) => [k, i]));
  const seen = new Set();
  const { done, rem } = boardState(puzzle, edges);
  for (let cell = 0; cell < puzzle.rows * puzzle.cols; cell++) {
    if (puzzle.grid[cell] !== OPEN || done[cell]) continue;
    const options = consistentPlacements(puzzle, edges, cell, false, rem);
    // (one option is forcedTile's job)
    if (options.length < Math.max(2, minOptions) || options.length > maxOptions) continue;
    // count, per edge, how many of the options have it on their outline / inside
    // (numeric keys: each edge kind's edges offset by a multiple of 1e6)
    const keyOf = ([kind, r, c]) => kindNumber[kind] * 1e6 + topo.edgeIndex(cols, kind, r, c);
    const outCount = new Map(), inCount = new Map(), edgeOf = new Map();
    const bump = (m, e) => { const k = keyOf(e); m.set(k, (m.get(k) ?? 0) + 1); edgeOf.set(k, e); };
    for (const o of options) { o.outline.forEach(e => bump(outCount, e)); o.inner.forEach(e => bump(inCount, e)); }
    const lines = [...outCount].filter(([, n]) => n === options.length).map(([k]) => edgeOf.get(k))
      .filter(([kind, r, c]) => getEdge(puzzle, edges, kind, r, c) !== EDGE_LINE);
    const crosses = [...inCount].filter(([, n]) => n === options.length).map(([k]) => edgeOf.get(k))
      .filter(([kind, r, c]) => getEdge(puzzle, edges, kind, r, c) === EDGE_EMPTY);
    if (!lines.length && !crosses.length) continue;
    const key = [...lines.map(e => 'L' + e.join(':')), ...crosses.map(e => 'X' + e.join(':'))].sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    yield { cell, lines, crosses, options: options.length };
  }
}

export function edgeDeduction(puzzle, edges, range) {
  return edgeDeductions(puzzle, edges, range).next().value ?? null;
}

// Every such deduction available right now, in board order.
export function allEdgeDeductions(puzzle, edges, range) {
  return [...edgeDeductions(puzzle, edges, range)];
}

// "Try a line": the crosses among the edge deductions, over cells with any number of possible tiles.
// Suppose a line were drawn on the edge: some cell (anywhere on the board) would be left with no
// possible tile, because every tile that could cover it contains both cells beside the edge. So the
// edge takes a cross. (This is the cross half of the edge rule, here without a limit on how many tiles
// the cell has: a player doesn't compare the tiles, they just see that a line there strands the cell.)
// Yields { cell, lines: [], crosses, options }, where `cell` is the cell the line would strand.
export function* crossDeductions(puzzle, edges) {
  const seen = new Set();
  for (const d of edgeDeductions(puzzle, edges, { minOptions: 2 })) {
    if (!d.crosses.length) continue;
    const key = d.crosses.map(e => e.join(':')).sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    yield { cell: d.cell, lines: [], crosses: d.crosses, options: d.options };
  }
}

export function crossDeduction(puzzle, edges) {
  return crossDeductions(puzzle, edges).next().value ?? null;
}

export function allCrossDeductions(puzzle, edges) {
  return [...crossDeductions(puzzle, edges)];
}

// "Pocket": suppose a line were drawn on an empty edge. If that walls off a region (together with the
// lines already drawn) whose number of cells tiles cannot make up, the edge takes a cross. (A cell left
// with no tile is the try-a-line rule's business, above; edges beside a finished tile are skipped: a
// line there would cut the tile, which tells the player nothing.) Chessboard colours are not
// checked: that version applied to 3 of 2,267 Hard puzzles and re-binned none (see TODO.md).
// Yields { cell, cells, crosses } where `cell` is a cell beside the edge and `cells` the pocket.
export function* pocketDeductions(puzzle, edges) {
  if (findPocketContradiction(puzzle, edges, 'size')) return;      // the marks already wall off such a pocket (a mistake)
  const done = finishedTileCells(puzzle, edges);
  for (const [kind, r, c] of playableEdges(puzzle)) {
    if (getEdge(puzzle, edges, kind, r, c) !== EDGE_EMPTY) continue;
    const [a, b] = edgeCells(puzzle, kind, r, c);
    if (done[a] || done[b]) continue;
    const trial = cloneEdges(edges);
    setEdge(puzzle, trial, kind, r, c, EDGE_LINE);
    const pocket = findPocketContradiction(puzzle, trial, 'size');
    if (pocket && pocket.kind === 'size') yield { cell: a, cells: pocket.cells, crosses: [[kind, r, c]] };
  }
}

export function pocketDeduction(puzzle, edges) {
  return pocketDeductions(puzzle, edges).next().value ?? null;
}

export function allPocketDeductions(puzzle, edges) {
  return [...pocketDeductions(puzzle, edges)];
}

// --- Exact-bag deductions ----------------------------------------------------------
// When a puzzle specifies exact shape counts (`puzzle.bag`), a remaining shape with only
// as many valid spots left as copies remaining must occupy all of them ("hidden single").
export function* bagForcedTiles(puzzle, edges) {
  if (!puzzle.bag?.length) return;
  const { done, rem } = boardState(puzzle, edges);
  if (rem.some(v => v < 0)) return;
  const seen = new Set();
  for (let s = 0; s < rem.length; s++) {
    if (rem[s] <= 0) continue;
    const opts = bagConsistentPlacements(puzzle, edges, s, done, rem);
    if (opts.length !== rem[s]) continue;
    if (rem[s] > 1) {
      const used = new Set();
      let disjoint = true;
      for (const p of opts) for (const i of p.cells) { if (used.has(i)) disjoint = false; used.add(i); }
      if (!disjoint) continue;
    }
    for (const p of opts) {
      const key = p.cells.join(',');
      if (seen.has(key)) continue;
      const lines = p.outline.filter(([kind, r, c]) => getEdge(puzzle, edges, kind, r, c) !== EDGE_LINE);
      if (!lines.length) continue;
      seen.add(key);
      yield { cell: p.cells[0], cells: p.cells, lines, shape: s, rem: rem[s] };
    }
  }
}
export const bagForcedTile = (puzzle, edges) => bagForcedTiles(puzzle, edges).next().value ?? null;
export const allBagForcedTiles = (puzzle, edges) => [...bagForcedTiles(puzzle, edges)];

// When the last copy of a shape has 2 or 3 possible placements left anywhere on the board,
// any edge they all agree on (outline = line, interior = cross) is forced.
export function* bagEdgeDeductions(puzzle, edges) {
  if (!puzzle.bag?.length) return;
  const topo = topologyOf(puzzle), { cols } = puzzle;
  const kindNumber = Object.fromEntries(topo.kinds.map((k, i) => [k, i]));
  const { done, rem } = boardState(puzzle, edges);
  if (rem.some(v => v < 0)) return;
  const seen = new Set();
  for (let s = 0; s < rem.length; s++) {
    if (rem[s] !== 1) continue;
    const options = bagConsistentPlacements(puzzle, edges, s, done, rem);
    if (options.length < 2 || options.length > 3) continue;
    const keyOf = ([kind, r, c]) => kindNumber[kind] * 1e6 + topo.edgeIndex(cols, kind, r, c);
    const outCount = new Map(), inCount = new Map(), edgeOf = new Map();
    const bump = (m, e) => { const k = keyOf(e); m.set(k, (m.get(k) ?? 0) + 1); edgeOf.set(k, e); };
    for (const o of options) { o.outline.forEach(e => bump(outCount, e)); o.inner.forEach(e => bump(inCount, e)); }
    const lines = [...outCount].filter(([, n]) => n === options.length).map(([k]) => edgeOf.get(k))
      .filter(([kind, r, c]) => getEdge(puzzle, edges, kind, r, c) !== EDGE_LINE);
    const crosses = [...inCount].filter(([, n]) => n === options.length).map(([k]) => edgeOf.get(k))
      .filter(([kind, r, c]) => getEdge(puzzle, edges, kind, r, c) === EDGE_EMPTY);
    if (!lines.length && !crosses.length) continue;
    const key = [...lines.map(e => 'L' + e.join(':')), ...crosses.map(e => 'X' + e.join(':'))].sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    yield { cell: options[0].cells[0], lines, crosses, shape: s, options: options.length };
  }
}
export const bagEdgeDeduction = (puzzle, edges) => bagEdgeDeductions(puzzle, edges).next().value ?? null;
export const allBagEdgeDeductions = (puzzle, edges) => [...bagEdgeDeductions(puzzle, edges)];

// When the last copy of a shape has 2 possible placements left and one leads directly to
// a contradiction, the other placement must be right.
export function* bagLookaheadTiles(puzzle, edges, { mode = 'size' } = {}) {
  if (!puzzle.bag?.length) return;
  const reach = maxTileSize(puzzle.tile);
  const { cols } = puzzle;
  const dist = topologyOf(puzzle).dist;
  const { done, rem } = boardState(puzzle, edges);
  if (rem.some(v => v < 0)) return;
  const seen = new Set();
  for (let s = 0; s < rem.length; s++) {
    if (rem[s] !== 1) continue;
    const options = bagConsistentPlacements(puzzle, edges, s, done, rem);
    if (options.length !== 2) continue;
    const survivors = [], failed = [];
    for (const opt of options) {
      const trial = cloneEdges(edges);
      for (const [kind, r, c] of opt.outline) setEdge(puzzle, trial, kind, r, c, EDGE_LINE);
      const reason = findContradiction(puzzle, trial, opt.cells, mode);
      (reason ? failed : survivors).push({ ...opt, trial, reason });
    }
    if (survivors.length !== 1) continue;
    const { cells, outline } = survivors[0];
    const key = cells.join(',');
    if (seen.has(key)) continue;
    const lines = outline.filter(([kind, r, c]) => getEdge(puzzle, edges, kind, r, c) !== EDGE_LINE);
    if (!lines.length) continue;
    seen.add(key);
    const alternatives = failed.map(f => {
      const st = puzzle.bag?.length ? boardState(puzzle, f.trial) : null;
      return { cells: f.cells, dead: findDeadCellsNear(puzzle, f.trial, f.cells, reach, st?.rem, st?.done), reason: f.reason };
    });
    const [or, oc] = [Math.floor(cells[0] / cols), cells[0] % cols];
    const sharedDead = alternatives[0].dead
      .sort((a, b) => dist(Math.floor(a / cols) - or, a % cols - oc) - dist(Math.floor(b / cols) - or, b % cols - oc) || a - b);
    yield { cell: cells[0], cells, lines, shape: s, ruledOut: 1, alternatives, sharedDead };
  }
}
export const bagLookaheadTile = (puzzle, edges, opts) => bagLookaheadTiles(puzzle, edges, opts).next().value ?? null;
export const allBagLookaheadTiles = (puzzle, edges, opts) => [...bagLookaheadTiles(puzzle, edges, opts)];

// Edge intersection splits by how many candidate tiles have to be compared:
//   EDGES_NARROW  two or three (easy to keep in your head)
//   EDGES_WIDE    four or more
export const EDGES_NARROW = { minOptions: 2, maxOptions: 3 };
export const EDGES_WIDE = { minOptions: 4 };

// --- Forcing chains ----------------------------------------------------------------
// Suppose a tile were placed: draw its outline, then follow the consequences, checking for a
// contradiction after every step: a cell left with a single placement gets that tile's outline, and
// when none is left, an edge that every one of a cell's two or three tiles agrees on is drawn (or
// crossed), or an edge where a line would strand a cell (the Beginner and Medium rules, so a chain
// is a hypothesis followed with steps the player already knows). Returns { contradiction, steps }
// where contradiction is {kind, cells} if the assumption leads to an impossible position (within
// maxSteps steps), else null.
function propagateHypothesis(puzzle, edges, option, mode, maxSteps) {
  const reach = maxTileSize(puzzle.tile);
  const { rows, cols } = puzzle;
  const dist = topologyOf(puzzle).dist;
  const trial = cloneEdges(edges);
  for (const [kind, r, c] of option.outline) setEdge(puzzle, trial, kind, r, c, EDGE_LINE);
  let near = option.cells;
  let steps = 0;
  for (;;) {
    const contradiction = findContradiction(puzzle, trial, near, mode);
    if (contradiction) return { contradiction, steps };
    if (steps >= maxSteps) return { contradiction: null, steps };

    // a cell that now has exactly one placement (with lines still to draw): looked for near the last change first,
    // then anywhere (one change can force tiles far apart, and following one of them moves `near` away from the rest)
    const st = puzzle.bag?.length ? boardState(puzzle, trial) : null;
    const done = st?.done, rem = st ? st.rem : null;
    const forcedWhere = keep => {
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const idx = r * cols + c;
          if (!isOpen(puzzle, r, c) || (done && done[idx]) || !keep(r, c)) continue;
          const opts = consistentPlacements(puzzle, trial, idx, false, rem);
          if (opts.length === 1 && opts[0].outline.some(([k, er, ec]) => getEdge(puzzle, trial, k, er, ec) !== EDGE_LINE)) return opts[0];
        }
      }
      return null;
    };
    const pts = near.map(i => [(i / cols) | 0, i % cols]);
    const isNear = (r, c) => pts.some(([pr, pc]) => cellDist(puzzle, pr, pc, r, c) <= reach);
    const next = forcedWhere(isNear) ?? forcedWhere((r, c) => !isNear(r, c)) ?? (puzzle.bag?.length ? bagForcedTile(puzzle, trial) : null);
    if (!next) {
      const edge = edgeDeduction(puzzle, trial, EDGES_NARROW) ?? (puzzle.bag?.length ? bagEdgeDeduction(puzzle, trial) : null) ?? crossDeduction(puzzle, trial);
      if (!edge) return { contradiction: null, steps };
      const marks = [...(edge.lines ?? []).map(e => [...e, EDGE_LINE]), ...(edge.crosses ?? []).map(e => [...e, EDGE_CROSS])];
      for (const [kind, r, c, state] of marks) setEdge(puzzle, trial, kind, r, c, state);
      near = [...new Set(marks.flatMap(([kind, r, c]) => edgeCells(puzzle, kind, r, c)))];
      steps++;
      continue;
    }
    const outline = next.outline ?? next.lines;
    for (const [kind, r, c] of outline) setEdge(puzzle, trial, kind, r, c, EDGE_LINE);
    near = next.cells;
    steps++;
  }
}

// The hardest deduction: a cell with several possible tiles where, for all but one,
// assuming the tile and following the forced consequences ends in a contradiction
// (a cell with no placement, or a region that cannot be tiled, including the
// chessboard test). The survivor must be right. Yields
// { cell, cells, lines, ruledOut, alternatives, maxSteps } where alternatives =
// [{cells, steps, reason}] and maxSteps is the longest chain needed.
export function* chainTiles(puzzle, edges, { mode = 'parity', maxSteps = 60, maxOptions = Infinity } = {}) {
  const seen = new Set();
  const { done, rem } = boardState(puzzle, edges);
  for (let cell = 0; cell < puzzle.rows * puzzle.cols; cell++) {
    if (puzzle.grid[cell] !== OPEN || done[cell]) continue;
    const options = consistentPlacements(puzzle, edges, cell, false, rem);
    if (options.length < 2 || options.length > maxOptions) continue;
    const survivors = [], failed = [];
    for (const opt of options) {
      const res = propagateHypothesis(puzzle, edges, opt, mode, maxSteps);
      (res.contradiction ? failed : survivors).push({ opt, res });
    }
    if (survivors.length !== 1) continue;
    const { cells, outline } = survivors[0].opt;
    const key = cells.join(',');
    if (seen.has(key)) continue;
    const lines = outline.filter(([kind, r, c]) => getEdge(puzzle, edges, kind, r, c) !== EDGE_LINE);
    if (!lines.length) continue;
    seen.add(key);
    yield {
      cell, cells, lines, ruledOut: failed.length,
      alternatives: failed.map(f => ({ cells: f.opt.cells, steps: f.res.steps, reason: f.res.contradiction })),
      maxSteps: Math.max(...failed.map(f => f.res.steps)),
    };
  }
}

export function chainTile(puzzle, edges, options) {
  return chainTiles(puzzle, edges, options).next().value ?? null;
}

export function allChainTiles(puzzle, edges, options) {
  return [...chainTiles(puzzle, edges, options)];
}

// --- Drawing a tile by dragging across cells ---------------------------------

// Do these cells (indices) form exactly one tile of the puzzle's shape, in any
// rotation or reflection?
export function cellsFormTile(puzzle, cells) {
  const { tile } = puzzle;
  if (new Set(cells).size !== cells.length || !tileSizes(tile).includes(cells.length)) return false;
  const norm = unfoldRegion(puzzle, cells);
  if (!norm) return false;
  const keys = new Set(allOrientations(tile).map(cellsKey));
  return keys.has(cellsKey(norm));
}

// Every playable edge between one of `cells` and an open cell outside the set,
// i.e. the outline you would draw around that tile. Returns [[kind, r, c], ...].
export function tileOutline(puzzle, cells) {
  const inside = new Set(cells);
  const out = [];
  for (const a of cells) {
    for (const nb of openNeighborsOf(puzzle, a)) {
      if (!inside.has(nb.j)) out.push([nb.kind, nb.er, nb.ec]);
    }
  }
  return out;
}

// Every playable edge between two of `cells`, i.e. the edges inside the shape. A line
// here would cut the tile in two. Returns [[kind, r, c], ...].
export function tileInterior(puzzle, cells) {
  const inside = new Set(cells);
  const out = [];
  for (const a of cells) {
    for (const nb of openNeighborsOf(puzzle, a)) {
      if (nb.j > a && inside.has(nb.j)) out.push([nb.kind, nb.er, nb.ec]);   // each pair once
    }
  }
  return out;
}

// Erasing a finished tile: dragging over exactly the cells of a tile whose outline is already drawn takes
// that outline off again. Returns the [kind, r, c] edges whose lines to remove, or null when this is not
// an erase (the outline is not complete, or lines inside the cells cut the shape: drawing it is then the
// job). Only lines that belong to this tile alone go: a line shared with a finished (valid) neighbouring
// tile stays, whatever else walls that neighbour in. A line shared with a region that is not a finished
// tile (open, or closed in a wrong shape) goes, since only the erased tile used it.

export function tileErasure(puzzle, edges, cells) {
  const outline = tileOutline(puzzle, cells);
  if (!outline.length || !outline.every(([kind, r, c]) => getEdge(puzzle, edges, kind, r, c) === EDGE_LINE)) return null;
  if (tileInterior(puzzle, cells).some(([kind, r, c]) => getEdge(puzzle, edges, kind, r, c) === EDGE_LINE)) return null;
  const inside = new Set(cells);
  const finished = new Set();
  for (const region of analyze(puzzle, edges).regions) if (region.valid) for (const i of region.cells) finished.add(i);
  return outline.filter(([kind, r, c]) => {
    const [a, b] = edgeCells(puzzle, kind, r, c);
    return !finished.has(inside.has(a) ? b : a);
  });
}

// True when the open (white) cells form one orthogonally connected region, i.e. the board has no
// islands cut off from the rest by blocked cells. Puzzles that fail this are not generated or published.
export function openCellsConnected(puzzle) {
  const { rows, cols } = puzzle;
  let first = -1, total = 0;
  for (let i = 0; i < rows * cols; i++) if (puzzle.grid[i] === OPEN) { total++; if (first < 0) first = i; }
  if (total === 0) return false;
  const seen = new Set([first]), stack = [first];
  while (stack.length) {
    const a = stack.pop();
    for (const nb of openNeighborsOf(puzzle, a)) {
      if (!seen.has(nb.j)) { seen.add(nb.j); stack.push(nb.j); }
    }
  }
  return seen.size === total;
}

// --- Swastikas ---------------------------------------------------------------------
// A "swastika" is a pinwheel pattern in the drawn tile boundaries of a solution (the
// lines between different tiles): the 8 segments of a central cross with four hooks
// (in any rotation or mirror image) all present inside some 4x4 window of the board.
// It is ported from multiverse star battle (tools/filter.py), which rejects boards
// whose bold region boundaries form it. Generated puzzles whose solution contains one
// can be rejected.
//
// Star battle names edges ('v', r, c) = right of cell (r, c) and ('h', r, c) = below
// cell (r, c); this file's edges are 'v' = left of a cell and 'h' = above, so the
// pattern is stored in star battle's terms and boundary edges are converted.
const SWASTIKA_WINDOW = 4;
const SWASTIKA_BASE = [['v', 1, 0], ['v', 1, 1], ['v', 2, 1], ['v', 2, 2], ['h', 0, 2], ['h', 1, 1], ['h', 1, 2], ['h', 2, 1]];

function edgeToPoints(kind, r, c, n) {            // endpoints in grid-line coordinates, y up
  if (kind === 'v') return [[c + 1, n - 1 - r], [c + 1, n - r]];
  return [[c, n - 1 - r], [c + 1, n - 1 - r]];
}
function pointsToEdge([x0, y0], [x1, y1], n) {
  if (x0 === x1) return ['v', n - Math.max(y0, y1), x0 - 1];
  return ['h', n - 1 - y0, Math.min(x0, x1)];
}
const DIHEDRAL = [
  (x, y, n) => [x, y], (x, y, n) => [y, n - x], (x, y, n) => [n - x, n - y], (x, y, n) => [n - y, x],
  (x, y, n) => [n - x, y], (x, y, n) => [x, n - y], (x, y, n) => [y, x], (x, y, n) => [n - y, n - x],
];
const SWASTIKA_VARIANTS = (() => {
  const n = SWASTIKA_WINDOW, seen = new Set(), out = [];
  const base = SWASTIKA_BASE.map(([k, r, c]) => edgeToPoints(k, r, c, n));
  for (const fn of DIHEDRAL) {
    const edges = base.map(([p0, p1]) => pointsToEdge(fn(...p0, n), fn(...p1, n), n).join(':'));
    const key = [...edges].sort().join('|');
    if (!seen.has(key)) { seen.add(key); out.push(edges); }
  }
  return out;
})();

// Does this solution's drawn boundary contain a swastika? The outline of the black squares is part
// of what a player sees, so an edge between an open cell and a blocked one counts as a line of the
// pattern. (An edge between two blocked cells is invisible inside the black, and the board's own
// border is not part of any pattern.)
export function hasSwastika(puzzle, solution) {
  if (topologyOf(puzzle) !== SQUARE) return false;        // (a pattern of the square grid)
  const { rows, cols } = puzzle;
  const n = SWASTIKA_WINDOW;
  if (rows < n || cols < n) return false;
  const open = (r, c) => puzzle.grid[r * cols + c] === OPEN;
  const has = new Set();                         // in star battle's edge terms
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      if (c + 1 < cols && (open(r, c) !== open(r, c + 1) || (open(r, c) && solution[i] !== solution[i + 1]))) has.add(`v:${r}:${c}`);
      if (r + 1 < rows && (open(r, c) !== open(r + 1, c) || (open(r, c) && solution[i] !== solution[i + cols]))) has.add(`h:${r}:${c}`);
    }
  }
  for (let r0 = 0; r0 + n <= rows; r0++) {
    for (let c0 = 0; c0 + n <= cols; c0++) {
      for (const variant of SWASTIKA_VARIANTS) {
        if (variant.every(e => { const [k, r, c] = e.split(':'); return has.has(`${k}:${+r + r0}:${+c + c0}`); })) return true;
      }
    }
  }
  return false;
}
