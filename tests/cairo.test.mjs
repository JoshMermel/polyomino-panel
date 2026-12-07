// The Cairo pentagonal grid (js/topology.js, js/cairo_shapes.js): equilateral pentagons (p4g),
// symmetries, polyform enumeration, solver, hints, rating, CSV round-trip and shaped boards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CAIRO, SQUARE, HEX, TRI, edgeEnds, edgeBetween, edgeCellsOf, topologyOfTile, shapeBox } from '../js/topology.js';
import { CAIRO_PATTERNS, CAIRO_ORDER } from '../js/cairo_shapes.js';
import {
  getOrientations, shapeName, tileSpecs, tileSize, searchTilings, solve, parseCsv, toCsv, newEdges, playableEdges,
  edgesFromSolution, checkMarks, analyze, tileOutline, tileInterior, cellsFormTile, shapeIndexOf, isPlayableEdge,
  boardPlacements, countSolutions, forcedTile, openCellsConnected, hasSwastika, EDGE_LINE, getEdge,
  findPocketContradiction,
} from '../js/logic.js';
import { ratePuzzle } from '../js/rating.js';
import { canonicalGrid } from '../js/generator.js';
import { boardShape } from '../tools/lib/board_shapes.mjs';

const close = (a, b) => Math.abs(a - b) < 1e-9;
const key = ([x, y]) => `${x.toFixed(6)},${y.toFixed(6)}`;
const EXPECTED_SIDE = 1.4 * (1 - 2 * ((4 - Math.sqrt(7)) / 6));

test('cairo topology: equilateral pentagons, 5 neighbours, edges, sides and cellAt agree', () => {
  const rows = 6, cols = 12;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const dirs = CAIRO.dirsAt(r, c);
      const poly = CAIRO.polygon(r, c);
      assert.equal(dirs.length, 5);
      assert.equal(poly.length, 5);
      const [cx, cy] = CAIRO.center(r, c);
      assert.deepEqual(CAIRO.cellAt(cx, cy), [r, c], 'cell center is inside its own cell');
      for (const [px, py] of poly) {
        assert.deepEqual(CAIRO.cellAt(cx + (px - cx) * 0.9, cy + (py - cy) * 0.9), [r, c], 'near each corner is inside');
      }
      for (const d of dirs) {
        const nr = r + d.dr, nc = c + d.dc;
        const er = r + d.kr, ec = c + d.kc;
        assert.ok(CAIRO.hasEdge(d.kind, er, ec), 'edge exists');
        assert.ok(CAIRO.dist(d.dr, d.dc) <= 1, 'dist never overestimates a single Cairo step');
        const cells = edgeCellsOf(CAIRO, cols, d.kind, er, ec).sort((x, y) => x - y);
        assert.deepEqual(cells, [r * cols + c, nr * cols + nc].sort((x, y) => x - y));
        if (nr >= 0 && nr < rows && nc >= 0 && nc < cols) {
          assert.deepEqual(edgeBetween(CAIRO, cols, r * cols + c, nr * cols + nc), [d.kind, er, ec]);
        }
        // both adjacent pentagons share the exact same segment of length EXPECTED_SIDE
        const a = [poly[d.side], poly[(d.side + 1) % 5]].map(key).sort();
        const other = CAIRO.polygon(nr, nc).map(key).filter(p => a.includes(p));
        assert.deepEqual(other.sort(), a, 'neighbours share an edge');
        const e = edgeEnds(CAIRO, d.kind, er, ec);
        assert.deepEqual([[e.x1, e.y1], [e.x2, e.y2]].map(key).sort(), a);
        assert.ok(close(Math.hypot(e.x2 - e.x1, e.y2 - e.y1), EXPECTED_SIDE), 'every pentagon side is equilateral');
      }
    }
  }
});

test('cairo symmetries: 4 rotations and reflection preserve adjacency and shift lattice', () => {
  for (const [r, c] of [[0, 0], [0, 1], [0, 2], [0, 3], [2, 5], [3, 6]]) {
    let p = [r, c];
    for (let i = 0; i < 4; i++) {
      const before = new Set(CAIRO.dirsAt(...p).map(d => `${p[0] + d.dr},${p[1] + d.dc}`));
      const q = CAIRO.rotate(p);
      const after = new Set(CAIRO.dirsAt(...q).map(d => `${q[0] + d.dr},${q[1] + d.dc}`));
      for (const n of before) assert.ok(after.has(CAIRO.rotate(n.split(',').map(Number)).join(',')), 'rotation preserves adjacency');
      p = q;
    }
    assert.deepEqual(p, [r, c], 'four rotations are the identity');
    assert.deepEqual(CAIRO.reflect(CAIRO.reflect([r, c])), [r, c], 'two reflections are the identity');
    const q = CAIRO.reflect([r, c]);
    for (const d of CAIRO.dirsAt(r, c)) {
      const [nr, nc] = CAIRO.reflect([r + d.dr, c + d.dc]);
      assert.ok(CAIRO.dirsAt(...q).some(e => q[0] + e.dr === nr && q[1] + e.dc === nc), 'reflection preserves adjacency');
    }
  }
  // originShift always produces a valid lattice shift with non-negative normalized coordinates
  for (let r = -5; r <= 5; r++) {
    for (let c = -6; c <= 6; c++) {
      const [sr, sc] = CAIRO.originShift(r, c);
      assert.ok(CAIRO.okShift(sr, sc), `originShift(${r}, ${c}) = [${sr}, ${sc}] must be a valid shift`);
      assert.ok(r - sr === 0 && c - sc >= 0 && c - sc < 4);
    }
  }
});

test('cairo shapes: 1, 2, 5 and 17 free polycairos up to size 4, with orientations dividing 8', () => {
  const counts = {};
  for (const name of Object.keys(CAIRO_PATTERNS)) counts[tileSize('cairo:' + name)] = (counts[tileSize('cairo:' + name)] ?? 0) + 1;
  assert.deepEqual(counts, { 1: 1, 2: 2, 3: 5, 4: 17 });
  const seen = new Set();
  for (const name of Object.keys(CAIRO_PATTERNS)) {
    const os = getOrientations('cairo:' + name);
    assert.equal(8 % os.length, 0, `${name}: ${os.length} orientations`);
    const canon = os.map(o => o.map(p => p.join(',')).join(';')).sort()[0];
    assert.ok(!seen.has(canon), `${name} is distinct`);
    seen.add(canon);
    for (const o of os) assert.ok(o[0][0] === 0 && o.every(([r, c]) => c >= 0), 'normalised');
  }
  assert.equal(getOrientations('cairo:c1').length, 4, 'a single pentagon has 4 directions (N, S, W, E)');
  assert.equal(getOrientations('cairo:c2a').length, 2, 'waist-joined pair has 2 directions (NS, WE)');
  assert.equal(getOrientations('cairo:c2b').length, 8, 'side-joined pair is chiral with 8 orientations');
  assert.equal(getOrientations('cairo:c4m').length, 2, '4-pentagon pinwheel has 2 chiral orientations');
  assert.equal(getOrientations('cairo:c4p').length, 2, '4-pentagon flower has 2 orientations');
  assert.equal(topologyOfTile('cairo:c4a'), CAIRO);
  assert.equal(topologyOfTile('tri:i4a'), TRI);
  assert.equal(topologyOfTile('hex:h2'), HEX);
  assert.equal(topologyOfTile('L'), SQUARE);
  assert.deepEqual(tileSpecs('cairo:c3a+c4m'), ['cairo:c3a', 'cairo:c4m']);
  assert.equal(CAIRO_ORDER.length, 24, 'sizes 2 to 4: 2 + 5 + 17');
  assert.equal(shapeName('cairo:c1'), 'pentagon');
  assert.equal(shapeName('cairo:c2a'), 'dicairo A');
  assert.throws(() => tileSpecs('cairo:X.../..X.'), /not connected/);
});

test('cairo solver and placements: pinwheel, waist pairs, and full board placement count', () => {
  // 2x2 unit squares = 2 rows x 4 cols = 8 pentagons (N,S at (0,0), W,E at (0,1), W,E at (1,0), N,S at (1,1))
  const sq2 = { name: 'sq2', rows: 2, cols: 4, grid: '.'.repeat(8), solution: '' };
  assert.equal(searchTilings({ ...sq2, tile: 'cairo:c1' }, { limit: 10 }).count, 1, 'monopentagon: 1 tiling');
  assert.equal(searchTilings({ ...sq2, tile: 'cairo:c2a' }, { limit: 10 }).count, 1, 'waist pairs: each square pairs uniquely');
  // The 4 pentagons meeting at the central 4-valent vertex (1, 1): S(0,0), W(0,1), E(1,0), N(1,1) = indices 1, 2, 5, 6
  const pinwheel = { name: 'pw', rows: 2, cols: 4, grid: '#..##..#', solution: '' };
  assert.equal(searchTilings({ ...pinwheel, tile: 'cairo:c4m' }, { limit: 10 }).count, 1, 'pinwheel tiled by c4m once');
  assert.equal(searchTilings({ ...pinwheel, tile: 'cairo:c4p' }, { limit: 10 }).count, 0, 'pinwheel not tiled by c4p');
  assert.equal(searchTilings({ ...pinwheel, tile: 'cairo:c2b' }, { limit: 10 }).count, 2, 'pinwheel splits into 2 side-pairs in 2 ways');

  // Every playable edge of a Cairo board is either a c2a (waist) or a c2b (side) placement
  const rows = 4, cols = 8;
  const edges = playableEdges({ rows, cols, tile: 'cairo:c2a', grid: '.'.repeat(rows * cols) });
  const p2a = boardPlacements('cairo:c2a', rows, cols);
  const p2b = boardPlacements('cairo:c2b', rows, cols);
  assert.equal(p2a.length + p2b.length, edges.length, 'c2a + c2b placements partition all playable edges');
  assert.equal(boardPlacements('cairo:c1', rows, cols).length, rows * cols, 'c1 fits every cell once');
});

test('cairo marks, hints, CSV round-trip, canonicalGrid, rating and shaped boards', () => {
  // 2x2 squares tiled uniquely by 4 waist-pairs (c2a)
  const p = { name: 'sq2', rows: 2, cols: 4, tile: 'cairo:c2a', grid: '.'.repeat(8), solution: '' };
  const e = newEdges(p);
  assert.deepEqual(Object.keys(e), ['w1', 'w2', 'n0', 'n1']);
  for (const [k, r, c] of playableEdges(p)) assert.ok(isPlayableEdge(p, k, r, c));
  const [sol] = solve(p, 1);
  assert.ok(sol);
  const full = edgesFromSolution(p, sol);
  assert.deepEqual(checkMarks(p, full, sol), []);
  const an = analyze(p, full);
  assert.equal(an.solved, true);
  assert.equal(an.regions.length, 4);
  for (const reg of an.regions) {
    assert.ok(cellsFormTile(p, reg.cells));
    assert.equal(shapeIndexOf('cairo:c2a', reg.cells, p.cols), 0);
    assert.equal(tileInterior(p, reg.cells).length, 1);
    assert.ok(tileOutline(p, reg.cells).length >= 1);
  }
  assert.ok(forcedTile(p, newEdges(p)), 'unique c2a tiling has forced tiles');
  assert.ok(ratePuzzle({ ...p, solution: sol }).tier);
  assert.equal(hasSwastika(p, sol), false);
  assert.ok(openCellsConnected(p));
  // Size contradiction in pocket test
  const odd = { name: 'odd', rows: 2, cols: 4, tile: 'cairo:c2a', grid: '...#####', solution: '' };
  assert.equal(findPocketContradiction(odd, newEdges(odd), 'size')?.kind, 'size');

  // CSV round-trip
  const back = parseCsv(toCsv([{ ...p, solution: sol, rules: 'forced', tier: 'Beginner' }]))[0];
  assert.equal(back.tile, 'cairo:c2a');
  assert.equal(back.solution, sol);

  // Shaped boards & canonicalGrid
  for (const [name, expectedCells] of [['cairorect4x4', 32], ['cairorect5x5', 50], ['cairooct5', 42], ['cairooct6', 64], ['cairocross6', 40], ['cairodiamond6', 48]]) {
    const { rows, cols, fixed, outside } = boardShape(name);
    assert.equal(fixed.filter(f => !f).length, expectedCells, name);
    const [x0, y0, x1, y1] = shapeBox(CAIRO, rows, cols, outside);
    assert.ok(x1 > x0 && y1 > y0);
    assert.equal(
      canonicalGrid('#'.repeat(rows * cols), rows, cols, 'cairo:c4a', outside),
      canonicalGrid('#'.repeat(rows * cols), rows, cols, 'cairo:c4a', outside),
    );
  }
  assert.equal(countSolutions(p, 5), 1);
});
