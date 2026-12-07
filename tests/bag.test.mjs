import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseCsv, toCsv, parseBag, bagString, puzzleHash, analyze, isSolutionOf,
  searchTilings, solve, labelString, solutionShapeCounts, newEdges, setEdge,
  edgesFromSolution, consistentPlacements, bagForcedTile, bagEdgeDeduction,
  bagLookaheadTile, checkMarks, EDGE_LINE,
} from '../js/logic.js';
import { ratePuzzle, RULES } from '../js/rating.js';
import { mulberry32, randomInitial } from '../js/generator.js';

test('bag CSV round-trip, validation, and distinct puzzleHash', () => {
  // 4x4 open board = 16 cells = 2 L + 2 T
  const p = { name: 'b1', rows: 4, cols: 4, tile: 'L+T', grid: '.'.repeat(16), solution: '', bag: [2, 2] };
  assert.equal(bagString(p), '2+2');
  const csv = toCsv([p]);
  assert.ok(csv.split('\n')[0].endsWith(',bag'));
  const back = parseCsv(csv)[0];
  assert.deepEqual(back.bag, [2, 2]);
  assert.notEqual(puzzleHash(p), puzzleHash({ ...p, bag: undefined }), 'bag is part of puzzle identity');
  assert.notEqual(puzzleHash(p), puzzleHash({ ...p, bag: [1, 3] }), 'different bag counts hash differently');

  // Validation errors
  assert.throws(() => parseBag('2', p), /bad bag/);
  assert.throws(() => parseBag('0+4', p), /bad bag/);
  assert.throws(() => parseBag('2+3', p), /covers 20 cells, board has 16/);
});

test('searchTilings with bag agrees 100% with filtering unlimited tilings on random boards', () => {
  const rng = mulberry32(42);
  let checked = 0;
  for (const [rows, cols, tile, holes] of [
    [4, 4, 'L+T', 0],
    [4, 4, 'V3+L', 1],
    [5, 5, 'L+T+S', 1],
    [5, 5, 'V3+L+T', 2],
    [6, 6, 'L+T', 4],
  ]) {
    for (let t = 0; t < 8; t++) {
      const init = randomInitial(rows, cols, tile, holes, rng, 100);
      if (!init) continue;
      const grid = Array.from(init.mask, h => (h ? '#' : '.')).join('');
      const base = { name: 'r', rows, cols, tile, grid };
      const all = searchTilings(base, { limit: 200, ignoreBag: true });
      if (all.count >= 200) continue;
      const byBag = new Map();
      for (const assign of all.tilings) {
        const counts = solutionShapeCounts(base, labelString(assign));
        const key = counts.join('+');
        byBag.set(key, (byBag.get(key) ?? 0) + 1);
      }
      for (const [key, want] of byBag) {
        const bag = key.split('+').map(Number);
        if (bag.some(n => n === 0)) continue;
        const got = searchTilings({ ...base, bag }, { limit: 200 });
        assert.equal(got.count, want, `${rows}x${cols} ${tile} bag=${key}: got ${got.count}, want ${want}`);
        for (const assign of got.tilings) {
          assert.ok(isSolutionOf({ ...base, bag }, labelString(assign)));
        }
        checked++;
      }
    }
  }
  assert.ok(checked >= 25, `checked ${checked} bag queries`);
});

test('analyze and isSolutionOf enforce exact bag counts', () => {
  // 4x4 = 16 cells with L+I: has both 4xL and 2xL+2xI tilings
  const base = { name: 'a', rows: 4, cols: 4, tile: 'L+I', grid: '.'.repeat(16) };
  const all = searchTilings(base, { limit: 200, ignoreBag: true });
  let sol4L = null, sol2L2I = null;
  for (const assign of all.tilings) {
    const sol = labelString(assign);
    const c = solutionShapeCounts(base, sol);
    if (c[0] === 4 && c[1] === 0 && !sol4L) sol4L = sol;
    if (c[0] === 2 && c[1] === 2 && !sol2L2I) sol2L2I = sol;
  }
  assert.ok(sol4L && sol2L2I, 'found both 4L and 2L+2I tilings of 4x4');

  const bagged = { ...base, bag: [2, 2] };
  assert.equal(isSolutionOf(bagged, sol2L2I), true);
  assert.equal(isSolutionOf(bagged, sol4L), false, '4xL tiling is rejected for bag 2+2');

  const e4L = edgesFromSolution(bagged, sol4L);
  const a4L = analyze(bagged, e4L);
  assert.equal(a4L.solved, false, 'wrong bag counts do not solve the puzzle');
  assert.equal(a4L.bagMatch, false);
  assert.equal(a4L.bagOver, true);
  assert.deepEqual(a4L.shapeCounts, [4, 0]);

  const e22 = edgesFromSolution(bagged, sol2L2I);
  const a22 = analyze(bagged, e22);
  assert.equal(a22.solved, true);
  assert.equal(a22.bagMatch, true);
  assert.equal(a22.bagOver, false);
  assert.deepEqual(a22.shapeCounts, [2, 2]);
});

test('exhausted shape filtering and bagForced / bagEdges / bagLookahead deductions', () => {
  // 2x5 with 1 blocked cell at (1,4) -> 9 open cells = 1xT(4) + 1xP5(5)
  // Layout: ..... / ....#
  // T can sit at (0,0)-(0,1)-(0,2)-(1,1) or (0,1)-(0,2)-(0,3)-(1,2) or (1,0)-(1,1)-(1,2)-(0,1) etc.
  // Construct a board where one shape has only 1 valid spot left:
  // 3x4 with corners blocked: #..# / .... / #..# -> 8 open cells; tile = T+I, bag = 1+1
  // Row 1 is 4 straight cells -> I ONLY fits horizontally in row 1? Wait: T needs 3-in-a-row + 1 bump -> T can use row 1 too,
  // whereas I (4-in-a-row) ONLY fits in row 1! So bagForced immediately finds the unique spot for I!
  const p = { name: 'bf', rows: 3, cols: 4, tile: 'I+O', grid: '#..#....#..#', bag: [1, 1] };
  // Wait: O is 2x2 so O fits at cols 1-2 rows 0-1 or 1-2; I fits ONLY at row 1 cols 0-3!
  // Let's verify bagForced finds I immediately on an empty board (actually wait: I in row 1 splits rows 0 and 2 into 2+2 = not O, so make it solvable!):
  // 4x4 with (0,3),(1,3),(2,3),(3,3) blocked except row 3 open? Better: 3x4 with #..# / .... / .... -> 10 cells; tile = I+L? No, 8 cells:
  // 4x4: #..# / .... / #..# / #### -> 8 cells; tile = I+I2+I2 -> let's use 4x4: .#.. / .... / .... / #..# (13 cells)
  // Cleanest exact construction: 3x4 grid '..##/..../..##' (8 cells):
  //   0 1 # #
  //   4 5 6 7
  //   8 9 # #
  // Tile = I+O? Wait: I fits ONLY at row 1 (4,5,6,7) -> splits into (0,1) and (8,9) (not O).
  // Instead: 4x4 grid '..../..##/..##/####' (8 cells):
  //   0 1 2 3
  //   4 5 # #
  //   8 9 # #
  //   # # # #
  // Tile = I + O, bag = [1, 1]:
  //   I (1x4) ONLY fits at row 0 (0,1,2,3) -> leaving (4,5,8,9) which IS an O!
  //   Meanwhile cells 0,1 could ALSO be covered by O (0,1,4,5), so cell 0 is NOT forced by forcedTile!
  //   bagForcedTile MUST find I at (0,1,2,3)!
  const pForced = { name: 'bf', rows: 4, cols: 4, tile: 'I+O', grid: '......##..######', bag: [1, 1] };
  assert.equal(solve(pForced, 2).length, 1);
  const e0 = newEdges(pForced);
  const bf = bagForcedTile(pForced, e0);
  assert.ok(bf, 'bagForcedTile finds the unique spot for I');
  assert.equal(bf.shape, 0);
  assert.deepEqual(bf.cells, [0, 1, 2, 3]);

  // Exhausted-shape filtering: on a 3x4 board (12 cells = 1xI + 2xO), once I is drawn on row 0,
  // row 1-2 is still an unfinished 2x4 region, and consistentPlacements on cell 4 returns ONLY O (not I)!
  const pExhaust = { name: 'ex', rows: 3, cols: 4, tile: 'I+O', grid: '.'.repeat(12), bag: [1, 2] };
  const eEx = newEdges(pExhaust);
  for (let c = 0; c < 4; c++) setEdge(pExhaust, eEx, 'h', 1, c, EDGE_LINE); // outline I on row 0
  const opts4 = consistentPlacements(pExhaust, eEx, 4);
  assert.ok(opts4.length > 0 && opts4.every(p => p.shape === 1), 'exhausted I is filtered out of remaining open cells');

  // bagEdges: 2x5 board with tile = I+I2, bag = [1, 3]? Or 2x5 grid '...../.....' (10 cells) with I+I2, bag = [1, 3]:
  // I (1x4) fits in 4 spots, let's block (1,0) and (1,4) -> '...../#...#' (8 cells), tile = I+I2, bag = [1, 2]:
  // I fits in ONLY 2 spots: (0,0..3) and (0,1..4) — both share interior edges (0,1)-(0,2) and (0,2)-(0,3), and outline at row 0/1!
  const pEdges = { name: 'be', rows: 2, cols: 5, tile: 'I+I2', grid: '.....#...#', bag: [1, 2] };
  const be = bagEdgeDeduction(pEdges, newEdges(pEdges));
  assert.ok(be, 'bagEdgeDeduction finds shared edges of the 2 spots for I');
  assert.equal(be.shape, 0);
  assert.equal(be.options, 2);
  assert.ok(be.crosses.length >= 2, 'shares interior crosses across the middle of row 0');

  // bagLookahead: 3x5 grid '...../#.#../#..##' (10 open cells), tile = I+V3, bag = [1, 2]:
  // I has ONLY 2 spots: (0,0..3) and (0,1..4).
  // Placing I at (0,1..4) strands (0,0) (no neighbors left!) -> contradiction!
  // Placing I at (0,0..3) leaves two V3s: {4,8,9} and {6,11,12} -> unique solution!
  const pLook = { name: 'bl', rows: 3, cols: 5, tile: 'I+V3', grid: '.....#.#..#..##', bag: [1, 2] };
  assert.equal(solve(pLook, 2).length, 1);
  const bl = bagLookaheadTile(pLook, newEdges(pLook));
  assert.ok(bl, 'bagLookaheadTile rules out the spot of I that strands cell (0,0)');
  assert.equal(bl.shape, 0);
  assert.deepEqual(bl.cells, [0, 1, 2, 3]);
});

test('shipped bonus-bag book meets exact-bag invariants, needs the bag for uniqueness, and hints stay sound', () => {
  const manifest = JSON.parse(readFileSync(new URL('../data/manifest.json', import.meta.url), 'utf8'));
  const entry = manifest.books.find(b => b.id === 'bonus-bag');
  assert.ok(entry, 'bonus-bag is listed in manifest.json');
  const puzzles = parseCsv(readFileSync(new URL(`../data/${entry.file}`, import.meta.url), 'utf8'));
  assert.equal(puzzles.length, entry.count);
  assert.ok(puzzles.length >= 200);

  // Every puzzle has a valid bag and valid stored solution
  for (const p of puzzles) {
    assert.ok(p.bag?.length >= 2, `${p.name}: must have a multi-shape bag`);
    assert.ok(isSolutionOf(p, p.solution), `${p.name}: stored solution matches bag`);
  }

  // Sample across all tiers: unique WITH bag, non-unique WITHOUT bag, stored rating matches ratePuzzle, hints sound
  const step = Math.max(1, Math.floor(puzzles.length / 24));
  for (let i = 0; i < puzzles.length; i += step) {
    const p = puzzles[i];
    assert.equal(solve(p, 2).length, 1, `${p.name}: unique with bag`);
    assert.ok(searchTilings(p, { limit: 2, keep: false, ignoreBag: true }).count >= 2, `${p.name}: non-unique without bag (bag constraint matters!)`);
    const r = ratePuzzle(p);
    assert.equal(r.rules, p.rules, `${p.name}: stored rules match`);
    assert.equal(r.tier, p.tier, `${p.name}: stored tier matches`);
    assert.equal(r.score, p.score, `${p.name}: stored score matches`);

    // Step through rules verifying soundness
    const edges = newEdges(p);
    for (let s = 0; s < 12; s++) {
      let found = null;
      for (const rule of RULES) { found = rule.find(p, edges); if (found) break; }
      if (!found) break;
      for (const [k, rr, cc] of found.lines ?? []) setEdge(p, edges, k, rr, cc, EDGE_LINE);
      for (const [k, rr, cc] of found.crosses ?? []) setEdge(p, edges, k, rr, cc, 2);
      assert.deepEqual(checkMarks(p, edges, p.solution), [], `${p.name}: rule step contradicted solution`);
    }
  }
});
