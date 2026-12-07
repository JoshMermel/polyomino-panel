import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseCsv, toCsv, puzzleHash, wrapCell, wrapEdgeBetween, openNeighborsOf,
  edgeCells, playableEdges, isPlayableEdge, cellDist, isTwoColorable,
  unfoldRegion, cellsFormTile, analyze, isSolutionOf, edgesFromSolution,
  solve, newEdges, setEdge, checkMarks, topologyOf, boardPlacements, EDGE_LINE, EDGE_CROSS,
} from '../js/logic.js';
import { Board } from '../js/board.js';
import { generatePuzzle, canonicalGrid, mulberry32 } from '../js/generator.js';
import { ratePuzzle, RULES } from '../js/rating.js';

test('wrapCell, wrapEdgeBetween, edgeCells, and openNeighborsOf are mutually consistent on Torus, Mobius, and Klein', () => {
  for (const [wrap, rows, cols] of [
    ['torus', 6, 6], ['torus', 6, 7],
    ['mobius', 6, 6], ['mobius', 6, 7],
    ['klein', 6, 6], ['klein', 6, 7],
  ]) {
    const p = { name: 'w', rows, cols, tile: 'L', grid: '.'.repeat(rows * cols), wrap };

    // Every shifted window [panR..panR+rows-1] x [panC..panC+cols-1] is an exact bijection onto 0..N-1!
    for (const [panR, panC] of [[0, 0], [0, 1], [0, 3], [0, cols], [2, 3], [-1, -2]]) {
      if (wrap === 'mobius' && panR !== 0) continue;
      const seen = new Set();
      for (let ly = 0; ly < rows; ly++) {
        for (let lx = 0; lx < cols; lx++) {
          const w = wrapCell(wrap, rows, cols, ly + panR, lx + panC);
          assert.ok(w, `${wrap} pan (${panR},${panC}) cell (${ly},${lx})`);
          seen.add(w.r * cols + w.c);
        }
      }
      assert.equal(seen.size, rows * cols, `${wrap} ${rows}x${cols} pan (${panR},${panC}) is a bijection`);
    }

    // Plaquette consistency: stepping right -> down -> left -> up in the universal cover returns to the exact start cell
    for (let r = -2; r <= rows + 1; r++) {
      for (let c = -2; c <= cols + 1; c++) {
        const a = wrapCell(wrap, rows, cols, r, c);
        const b = wrapCell(wrap, rows, cols, r, c + 1);
        if (a && b) {
          const e1 = wrapEdgeBetween(wrap, rows, cols, r, c, r, c + 1);
          const e2 = wrapEdgeBetween(wrap, rows, cols, r, c + 1, r, c);
          assert.deepEqual(e1, e2, `${wrap} horizontal edge symmetry`);
          assert.ok(isPlayableEdge(p, ...e1));
          const [u, v] = edgeCells(p, ...e1);
          assert.deepEqual([u, v].sort((x, y) => x - y), [a.r * cols + a.c, b.r * cols + b.c].sort((x, y) => x - y));
        }
        const d = wrapCell(wrap, rows, cols, r + 1, c);
        if (a && d) {
          const e1 = wrapEdgeBetween(wrap, rows, cols, r, c, r + 1, c);
          const e2 = wrapEdgeBetween(wrap, rows, cols, r + 1, c, r, c);
          assert.deepEqual(e1, e2, `${wrap} vertical edge symmetry`);
          assert.ok(isPlayableEdge(p, ...e1));
          const [u, v] = edgeCells(p, ...e1);
          assert.deepEqual([u, v].sort((x, y) => x - y), [a.r * cols + a.c, d.r * cols + d.c].sort((x, y) => x - y));
        }
      }
    }

    // Playable edge count: torus & klein = 2*R*C; mobius = R*C (vertical) + (R-1)*C (horizontal)
    const wantEdges = wrap === 'mobius' ? rows * cols + (rows - 1) * cols : 2 * rows * cols;
    assert.equal(playableEdges(p).length, wantEdges, `${wrap} ${rows}x${cols} playable edges`);

    // Mutual openNeighborsOf
    for (let i = 0; i < rows * cols; i++) {
      for (const nb of openNeighborsOf(p, i)) {
        const back = openNeighborsOf(p, nb.j).find(x => x.j === i);
        assert.ok(back, `${wrap} neighbor ${i} -> ${nb.j} is mutual`);
        assert.deepEqual([nb.kind, nb.er, nb.ec], [back.kind, back.er, back.ec]);
      }
    }
  }

  // Two-colourability check
  assert.equal(isTwoColorable({ rows: 6, cols: 6, tile: 'L', wrap: 'torus' }), true);
  assert.equal(isTwoColorable({ rows: 6, cols: 7, tile: 'L', wrap: 'torus' }), false);
  assert.equal(isTwoColorable({ rows: 6, cols: 6, tile: 'L', wrap: 'mobius' }), false);
  assert.equal(isTwoColorable({ rows: 6, cols: 7, tile: 'L', wrap: 'mobius' }), true);
  assert.equal(isTwoColorable({ rows: 6, cols: 6, tile: 'L', wrap: 'klein' }), false);
  assert.equal(isTwoColorable({ rows: 6, cols: 7, tile: 'L', wrap: 'klein' }), true);
});

test('wrap CSV round-trip, validation, puzzleHash, and canonicalGrid under shifts', () => {
  const p = { name: 't1', rows: 6, cols: 6, tile: 'L', grid: '#'.padEnd(36, '.'), solution: '', wrap: 'torus' };
  const csv = toCsv([p]);
  assert.ok(csv.split('\n')[0].endsWith(',wrap'));
  const back = parseCsv(csv)[0];
  assert.equal(back.wrap, 'torus');
  assert.notEqual(puzzleHash(p), puzzleHash({ ...p, wrap: undefined }));
  assert.notEqual(puzzleHash(p), puzzleHash({ ...p, wrap: 'klein' }));

  // Validation errors
  assert.throws(() => parseCsv('name,rows,cols,tile,grid,wrap\nx,6,6,L,' + '.'.repeat(36) + ',sphere\n'), /bad wrap/);
  assert.throws(() => parseCsv('name,rows,cols,tile,grid,wrap\nx,4,4,L,' + '.'.repeat(16) + ',torus\n'), /at least 5/);

  // canonicalGrid recognizes translated copies on Torus and glide-shifted copies on Mobius/Klein!
  const gridA = Array(36).fill('.'); gridA[0] = '#'; gridA[1] = '#';
  const gridB = Array(36).fill('.'); gridB[2 * 6 + 3] = '#'; gridB[2 * 6 + 4] = '#';
  assert.equal(canonicalGrid(gridA.join(''), 6, 6, 'L', '', 'torus'), canonicalGrid(gridB.join(''), 6, 6, 'L', '', 'torus'));

  // Mobius: (0,5) and (1,5) shifted right by 1 col -> flipped to (5,0) and (4,0)!
  const mA = Array(36).fill('.'); mA[0 * 6 + 5] = '#'; mA[1 * 6 + 5] = '#';
  const mB = Array(36).fill('.'); mB[5 * 6 + 0] = '#'; mB[4 * 6 + 0] = '#';
  assert.equal(canonicalGrid(mA.join(''), 6, 6, 'L', '', 'mobius'), canonicalGrid(mB.join(''), 6, 6, 'L', '', 'mobius'));
});

test('unfoldRegion and cellsFormTile recognise tiles crossing Mobius twists and Klein corners', () => {
  // 6x6 Mobius: L tetromino crossing right->left seam!
  // On left of seam: (0,5) and (1,5) (vertical stem of 2).
  // Across the twisted seam, (0,5) connects to (5,0) and (1,5) connects to (4,0)!
  // Continuing right from (0,5)->(5,0)->(5,1) makes a 3-cell bar (0,5)-(5,0)-(5,1) with foot at (1,5) -> an L tetromino!
  const pMob = { name: 'm', rows: 6, cols: 6, tile: 'L', grid: '.'.repeat(36), wrap: 'mobius' };
  const cellsL = [0 * 6 + 5, 1 * 6 + 5, 5 * 6 + 0, 5 * 6 + 1];
  assert.equal(cellsFormTile(pMob, cellsL), true, 'L tetromino crossing Mobius twisted seam');
  assert.equal(unfoldRegion(pMob, cellsL)?.length, 4);

  // Regression: a Mobius-wrapped L ((0,-1)-(0,0)-(0,1) + (1,1)) whose o[0] lies outside [0..5] in both cover copies MUST be in boardPlacements!
  const twistedL = [0 * 6 + 0, 0 * 6 + 1, 1 * 6 + 1, 5 * 6 + 5].sort((a, b) => a - b);
  assert.equal(cellsFormTile(pMob, twistedL), true);
  assert.ok(boardPlacements('L', 6, 6, 'mobius').some(c => c.join(',') === twistedL.join(',')), 'boardPlacements includes Mobius twisted-seam L');

  // If instead we took (0,0),(0,1) (unflipped!), it is NOT connected across the Mobius seam!
  const wrongL = [0 * 6 + 5, 1 * 6 + 5, 0 * 6 + 0, 0 * 6 + 1];
  assert.equal(cellsFormTile(pMob, wrongL), false, 'unflipped wrap is not connected on Mobius');

  // 6x6 Klein: T tetromino straddling a corner (both vertical and twisted horizontal seams!)
  // Universal cover: (5,5), (6,5), (7,5) with center bump (6,6):
  //   (5,5) -> (5,5)
  //   (6,5) -> (0,5)
  //   (7,5) -> (1,5)
  //   (6,6) -> tc=1 (flip=-1), rawR = 5 - 6 = -1 -> mod 6 = 5, col 0 -> (5,0)!
  const pKlein = { name: 'k', rows: 6, cols: 6, tile: 'T', grid: '.'.repeat(36), wrap: 'klein' };
  const cellsT = [5 * 6 + 5, 0 * 6 + 5, 1 * 6 + 5, 5 * 6 + 0];
  assert.equal(cellsFormTile(pKlein, cellsT), true, 'T tetromino crossing Klein corner');
  assert.equal(cellDist(pKlein, 0, 5, 5, 0), 1, 'distance across Klein corner seam is 1');
});

test('generated Torus, Mobius, and Klein puzzles are unique, solve cleanly, and every deduction rule is sound', () => {
  for (const [wrap, tile, holes, seed] of [
    ['torus', 'L', 8, 7],
    ['torus', 'T', 4, 7],
    ['mobius', 'L', 8, 11],
    ['klein', 'T', 4, 19],
    ['mobius', 'L+T', 8, 23],
  ]) {
    const res = generatePuzzle({ rows: 6, cols: 6, tile, holes, rng: mulberry32(seed), wrap, maxMs: 5000, restartAfter: 500 });
    assert.ok(res, `generated 6x6 ${wrap} ${tile}`);
    const p = res.puzzle;
    assert.equal(p.wrap, wrap);
    assert.equal(solve(p, 2).length, 1, `${wrap} unique`);
    assert.equal(isSolutionOf(p, p.solution), true, `${wrap} valid solution`);
    const solEdges = edgesFromSolution(p, p.solution);
    assert.equal(analyze(p, solEdges).solved, true, `${wrap} analyze solved`);

    // Verify every hint rule step agrees with p.solution
    const r = ratePuzzle(p);
    assert.ok(r.tier, `${wrap} rated as ${r.tier}`);
    const edges = newEdges(p);
    for (let step = 0; step < 15; step++) {
      let found = null;
      for (const rule of RULES) { found = rule.find(p, edges); if (found) break; }
      if (!found) break;
      for (const [k, rr, cc] of found.lines ?? []) setEdge(p, edges, k, rr, cc, EDGE_LINE);
      for (const [k, rr, cc] of found.crosses ?? []) setEdge(p, edges, k, rr, cc, EDGE_CROSS);
      assert.deepEqual(checkMarks(p, edges, p.solution), [], `${wrap} ${tile}: hint contradicted solution`);
    }
  }
});

test('Board wrapped hit-testing and pan/resetPan map ghost-collar coordinates accurately', () => {
  // 6x6 Mobius: right collar (lx = 6, ly = 0) wraps to canonical (5, 0) = cell 30!
  const pMob = { rows: 6, cols: 6, tile: 'L', grid: '.'.repeat(36), wrap: 'mobius' };
  const b = Object.assign(Object.create(Board.prototype), {
    puzzle: pMob, topo: topologyOf(pMob), panR: 0, panC: 0,
  });
  assert.equal(b._cellAt(6.5, 0.5), 5 * 6 + 0, 'right ghost collar flips vertically on Mobius');
  assert.equal(b._cellAt(-0.5, 0.5), 5 * 6 + 5, 'left ghost collar flips vertically on Mobius');
  assert.equal(b._cellAt(0.5, -0.5), -1, 'Mobius has no top collar');
  assert.deepEqual(b._edgeAt(6.0, 0.5), ['v', 5, 0], 'right seam edge at row 0 is v:5:0 on Mobius');

  // Panning right by 1 shifts cover coords: lx=0 now shows canonical col 1; panR stays 0 on Mobius!
  assert.equal(b.pan(2, 1), true);
  assert.equal(b.panR, 0);
  assert.equal(b.panC, 1);
  assert.equal(b._cellAt(0.5, 0.5), 0 * 6 + 1);
  assert.equal(b._cellAt(5.5, 0.5), 5 * 6 + 0, 'wrapped col slid inside the main box, flipped!');
  assert.equal(b.resetPan(), true);
  assert.equal(b.panC, 0);

  // 6x6 Klein: vertical pan works and corner collar (lx = 6, ly = -1) wraps properly
  const pKlein = { rows: 6, cols: 6, tile: 'L', grid: '.'.repeat(36), wrap: 'klein' };
  const bk = Object.assign(Object.create(Board.prototype), {
    puzzle: pKlein, topo: topologyOf(pKlein), panR: 0, panC: 0,
  });
  assert.equal(bk._cellAt(0.5, -0.5), 5 * 6 + 0, 'top collar wraps vertically');
  assert.equal(bk._cellAt(6.5, -0.5), 0 * 6 + 0, 'top-right Klein corner flips (5 - (-1) = 6 -> 0)');
  assert.equal(bk.pan(1, 2), true);
  assert.equal(bk.panR, 1);
  assert.equal(bk.panC, 2);
});

test('shipped wrapped Bonus books (Torus, Mobius, Klein) cross their seams and pass invariants', () => {
  const manifest = JSON.parse(readFileSync(new URL('../data/manifest.json', import.meta.url), 'utf8'));
  for (const [id, wrap] of [['bonus-torus', 'torus'], ['bonus-mobius', 'mobius'], ['bonus-klein', 'klein']]) {
    const entry = manifest.books.find(b => b.id === id);
    assert.ok(entry, `${id} in manifest`);
    const ps = parseCsv(readFileSync(new URL(`../data/${entry.file}`, import.meta.url), 'utf8'));
    assert.equal(ps.length, entry.count);
    for (const p of ps) {
      assert.equal(p.wrap, wrap);
      assert.ok(isSolutionOf(p, p.solution), `${p.name}: valid solution`);
      // Verify at least one tile crosses the glued seam(s)
      let hCross = false, vCross = false;
      for (let r = 0; r < p.rows; r++) {
        if (isPlayableEdge(p, 'v', r, 0)) {
          const [a, b] = edgeCells(p, 'v', r, 0);
          if (p.solution[a] === p.solution[b]) hCross = true;
        }
      }
      assert.ok(hCross, `${p.name}: solution crosses left<->right seam`);
      if (wrap !== 'mobius') {
        for (let c = 0; c < p.cols; c++) {
          if (isPlayableEdge(p, 'h', 0, c)) {
            const [a, b] = edgeCells(p, 'h', 0, c);
            if (p.solution[a] === p.solution[b]) vCross = true;
          }
        }
        assert.ok(vCross, `${p.name}: solution crosses top<->bottom seam`);
      }
    }
  }
});
