// Generate the Bonus: Cairo showcase book (equilateral Cairo pentagonal tiling, p4g)
// with a curated mix of single polycairos (gentle Beginner openings), pairs (Medium/Hard)
// and triples (Hard/Expert) across rectangle, octagon, cross and diamond boards.
//
//   node tools/make_cairo_puzzles.mjs [--count 200] [--jobs 8] [--seed 1] [--out tools/books/bonus_cairo.csv]
import os from 'node:os';
import { writeFileSync } from 'node:fs';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import { toCsv, sizeFeasible, minTileSize } from '../js/logic.js';
import { generatePuzzle, mulberry32, canonicalGrid } from '../js/generator.js';
import { ratePuzzle, TIERS } from '../js/rating.js';
import { spreadByTier } from './lib/pick.mjs';
import { boardShape } from './lib/board_shapes.mjs';

// Curated Cairo tile specs:
// - Single shapes (tricairos + chiral dicairo c2b): approachable Beginner puzzles to learn the 5-sided grid
// - Pairs: rich Medium and Hard puzzles with two shapes
// - Triples: deep Hard and Expert puzzles using edgesWide, lookahead3, eliminate, chain
const TILE_SPECS = [
  // Single shapes (mostly Beginner)
  { tile: 'cairo:c2b', tiers: ['Beginner'], weight: 1.0 },
  { tile: 'cairo:c3a', tiers: ['Beginner'], weight: 1.4 },
  { tile: 'cairo:c3c', tiers: ['Beginner'], weight: 1.4 },
  // Pairs (Beginner / Medium / Hard)
  { tile: 'cairo:c3a+c3b', tiers: ['Beginner', 'Medium', 'Hard'], weight: 1.6 },
  { tile: 'cairo:c3b+c3d', tiers: ['Beginner', 'Medium', 'Hard'], weight: 1.6 },
  { tile: 'cairo:c3c+c3d', tiers: ['Beginner', 'Medium'], weight: 1.3 },
  { tile: 'cairo:c3a+c3d', tiers: ['Beginner', 'Medium'], weight: 1.3 },
  { tile: 'cairo:c3a+c3e', tiers: ['Beginner', 'Medium'], weight: 1.1 },
  { tile: 'cairo:c3b+c3c', tiers: ['Beginner', 'Medium', 'Hard'], weight: 1.4 },
  { tile: 'cairo:c4b+c4f', tiers: ['Beginner', 'Medium', 'Hard'], weight: 1.5 },
  { tile: 'cairo:c4c+c4j', tiers: ['Beginner', 'Medium', 'Hard'], weight: 1.5 },
  { tile: 'cairo:c4d+c4n', tiers: ['Medium', 'Hard'], weight: 1.4 },
  { tile: 'cairo:c4b+c4p', tiers: ['Beginner', 'Medium'], weight: 1.3 },
  { tile: 'cairo:c4f+c4m', tiers: ['Beginner', 'Medium'], weight: 1.3 },
  { tile: 'cairo:c4e+c4g', tiers: ['Beginner', 'Medium', 'Hard'], weight: 1.3 },
  { tile: 'cairo:c3a+c4m', tiers: ['Beginner', 'Medium'], weight: 1.2 },
  { tile: 'cairo:c3b+c4p', tiers: ['Beginner', 'Medium'], weight: 1.2 },
  // Triples (Medium / Hard / Expert)
  { tile: 'cairo:c3a+c3b+c3d', tiers: ['Medium', 'Hard', 'Expert'], weight: 1.4 },
  { tile: 'cairo:c3b+c3c+c3d', tiers: ['Medium', 'Hard', 'Expert'], weight: 1.4 },
  { tile: 'cairo:c3b+c3d+c3e', tiers: ['Medium', 'Hard', 'Expert'], weight: 1.4 },
  { tile: 'cairo:c4b+c4c+c4f', tiers: ['Medium', 'Hard', 'Expert'], weight: 1.5 },
  { tile: 'cairo:c4b+c4f+c4j', tiers: ['Medium', 'Hard', 'Expert'], weight: 1.5 },
  { tile: 'cairo:c4c+c4d+c4g', tiers: ['Medium', 'Hard', 'Expert'], weight: 1.4 },
  { tile: 'cairo:c4f+c4j+c4n', tiers: ['Medium', 'Hard', 'Expert'], weight: 1.5 },
  { tile: 'cairo:c4b+c4e+c4l', tiers: ['Medium', 'Hard', 'Expert'], weight: 1.3 },
  { tile: 'cairo:c3a+c3b+c4m', tiers: ['Medium', 'Hard', 'Expert'], weight: 1.3 },
  { tile: 'cairo:c3b+c3d+c4p', tiers: ['Hard', 'Expert'], weight: 1.5 },
];

// Board shapes of 32 to 64 pentagons: clean rectangles plus octagonal, cross and diamond cutouts.
const BOARDS = [
  { name: 'cairorect4x4', weight: 1.4, tiers: ['Beginner', 'Medium'] },
  { name: 'cairorect4x5', weight: 1.3, tiers: ['Beginner', 'Medium', 'Hard'] },
  { name: 'cairocross6', weight: 1.2, tiers: ['Beginner', 'Medium', 'Hard'] },
  { name: 'cairooct5', weight: 1.6, tiers: ['Beginner', 'Medium', 'Hard'] },
  { name: 'cairodiamond6', weight: 1.4, tiers: ['Medium', 'Hard', 'Expert'] },
  { name: 'cairorect5x5', weight: 1.6, tiers: ['Medium', 'Hard', 'Expert'] },
  { name: 'cairooct6', weight: 1.4, tiers: ['Hard', 'Expert'] },
];

// Blocked-cell cap as a share of the cells belonging to the board shape.
const CAP = { Beginner: 0.22, Medium: 0.17, Hard: 0.17, Expert: 0.22 };

function blockedShare(p) {
  let real = 0, blocked = 0;
  for (let i = 0; i < p.grid.length; i++) {
    if (p.outside?.[i] === 'x') continue;
    real++;
    if (p.grid[i] === '#') blocked++;
  }
  return blocked / real;
}

function makeOne(task) {
  const { boardName, tile, seed, minFrac, maxFrac } = task;
  const rng = mulberry32(seed);
  const { rows, cols, fixed, outside } = boardShape(boardName);
  const fixedCount = fixed.filter(Boolean).length;
  const realCells = rows * cols - fixedCount;
  const minSz = minTileSize(tile);
  const ladder = [];
  for (let h = Math.floor(realCells * minFrac); h <= Math.floor(realCells * maxFrac); h++) {
    const open = realCells - h;
    if (open >= minSz && sizeFeasible(tile, open)) ladder.push(h);
  }
  if (!ladder.length) return null;
  const holes = ladder[Math.floor(rng() * ladder.length)];
  const maxMs = realCells <= 42 ? 800 : realCells <= 50 ? 1200 : 1800;
  const res = generatePuzzle({
    rows, cols, tile, holes, rng, fixed,
    cap: 40, budget: 120000, maxMs, restartAfter: 400,
  });
  if (!res) return null;
  const p = res.puzzle;
  if (outside.includes('x')) p.outside = outside;
  const r = ratePuzzle(p);
  if (blockedShare(p) > CAP[r.tier]) return null;
  p.rules = r.rules; p.tier = r.tier; p.score = r.score;
  return {
    puzzle: p,
    boardName,
    key: `${tile}|${canonicalGrid(p.grid, rows, cols, tile, p.outside ?? '')}`,
  };
}

if (!isMainThread) {
  parentPort.on('message', task => parentPort.postMessage(makeOne(task)));
} else {
  const argv = process.argv.slice(2);
  const arg = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def; };
  const target = Number(arg('count', 200));
  const jobs = Math.max(1, Number(arg('jobs', Math.min(8, Math.max(1, os.availableParallelism() - 1)))));
  const seed0 = Number(arg('seed', 1));
  const outPath = arg('out', 'tools/books/bonus_cairo.csv');

  // Gentle hex/tri-style tier shares: 20% Beginner, 50% Medium, 24% Hard, 6% Expert.
  const want = {
    Beginner: Math.round(target * 0.20),
    Medium: Math.round(target * 0.50),
    Hard: Math.round(target * 0.24),
    Expert: target - Math.round(target * 0.20) - Math.round(target * 0.50) - Math.round(target * 0.24),
  };

  const buckets = Object.fromEntries(TIERS.map(t => [t, []]));
  const seen = new Set();
  const tileCount = new Map();
  const boardCount = new Map();
  const rng = mulberry32(seed0 * 7919 + 42);

  const pickWeighted = (list, countMap, keyFn) => {
    const weights = list.map(item => (item.weight ?? 1) / (1 + (countMap.get(keyFn(item)) ?? 0) * 0.45));
    const total = weights.reduce((a, b) => a + b, 0);
    let r = rng() * total;
    for (let i = 0; i < list.length; i++) { r -= weights[i]; if (r <= 0) return list[i]; }
    return list[list.length - 1];
  };

  const neededTiers = () => TIERS.filter(t => buckets[t].length < want[t]);
  let attempts = 0, accepted = 0, nextSeed = seed0 * 100000;
  const maxAttempts = target * 120;

  function nextTask() {
    const need = neededTiers();
    if (!need.length || attempts >= maxAttempts) return null;
    attempts++;
    const focusHard = !need.includes('Beginner') && !need.includes('Medium');
    const focusEasy = !need.includes('Hard') && !need.includes('Expert');
    const eligibleBoards = BOARDS.filter(b => b.tiers.some(t => need.includes(t)));
    const eligibleTiles = TILE_SPECS.filter(s => s.tiers.some(t => need.includes(t)));
    const board = pickWeighted(eligibleBoards.length ? eligibleBoards : BOARDS, boardCount, b => b.name);
    const tileObj = pickWeighted(eligibleTiles.length ? eligibleTiles : TILE_SPECS, tileCount, x => x.tile);
    const minFrac = focusHard ? 0.04 : 0.05;
    const maxFrac = focusHard ? 0.16 : focusEasy ? 0.21 : 0.18;
    return { boardName: board.name, tile: tileObj.tile, seed: ++nextSeed, minFrac, maxFrac };
  }

  const start = Date.now();
  const workers = Array.from({ length: jobs }, () => new Worker(new URL(import.meta.url)));
  let inflight = 0, done = false;

  const summary = () => TIERS.map(t => `${t}:${buckets[t].length}/${want[t]}`).join(' ');

  function finish() {
    if (done) return;
    done = true;
    for (const w of workers) w.terminate();
    const chosen = TIERS.flatMap(t => buckets[t]);
    const ordered = spreadByTier(chosen);
    ordered.forEach((p, i) => { p.name = `bonus-cairo_${String(i + 1).padStart(3, '0')}`; });
    const header = '# Bonus: Cairo — equilateral Cairo pentagonal tiling (p4g) with single, pair and triple polycairo tiles across rectangle, octagon, cross and diamond boards.\n';
    writeFileSync(outPath, header + toCsv(ordered));
    const sec = ((Date.now() - start) / 1000).toFixed(1);
    const byTile = new Map();
    for (const p of ordered) byTile.set(p.tile, (byTile.get(p.tile) ?? 0) + 1);
    console.log(`\nWrote ${ordered.length} puzzles to ${outPath} in ${sec}s (${attempts} attempts)`);
    console.log('Tiers:', summary());
    console.log('Distinct tile specs:', byTile.size, '| Boards:', [...boardCount.entries()].map(([k, v]) => `${k}:${v}`).join(' '));
  }

  function dispatch(w) {
    const task = nextTask();
    if (!task) {
      if (inflight === 0) finish();
      return;
    }
    inflight++;
    w.postMessage(task);
  }

  for (const w of workers) {
    w.on('message', res => {
      inflight--;
      if (res && !seen.has(res.key)) {
        const t = res.puzzle.tier;
        if (buckets[t].length < want[t]) {
          seen.add(res.key);
          buckets[t].push(res.puzzle);
          tileCount.set(res.puzzle.tile, (tileCount.get(res.puzzle.tile) ?? 0) + 1);
          boardCount.set(res.boardName, (boardCount.get(res.boardName) ?? 0) + 1);
          accepted++;
          if (accepted % 20 === 0 || !neededTiers().length) {
            const sec = ((Date.now() - start) / 1000).toFixed(1);
            console.log(`[${sec}s] ${accepted}/${target} (${attempts} tries)  ${summary()}`);
          }
        }
      }
      if (!neededTiers().length || attempts >= maxAttempts) {
        if (inflight === 0) finish();
      } else {
        dispatch(w);
      }
    });
    w.on('error', err => { console.error(err); process.exit(1); });
    dispatch(w);
  }
}
