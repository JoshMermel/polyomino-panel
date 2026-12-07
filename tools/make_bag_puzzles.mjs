// Generate Exact Bag puzzles: boards with >= 2 tilings under unlimited shapes, but
// EXACTLY 1 tiling under a specific tile-count bag (`bag` column, e.g. tile=L+T, bag=3+5).
// Every puzzle uses every listed shape at least once, has connected open cells, and has no swastika.
//
//   node tools/make_bag_puzzles.mjs [--count 300] [--jobs 8] [--seed 1] [--out tools/books/bonus_bag.csv]
import os from 'node:os';
import { writeFileSync } from 'node:fs';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import {
  toCsv, searchTilings, labelString, solutionShapeCounts, openCellsConnected, hasSwastika, isSolutionOf, solve,
} from '../js/logic.js';
import { generatePuzzle, mulberry32, holeLadder, canonicalGrid } from '../js/generator.js';
import { ratePuzzle, TIERS } from '../js/rating.js';
import { spreadByTier } from './lib/pick.mjs';

const SPECS = [
  // Same-size pairs (tetrominoes & pentominoes)
  { tile: 'L+T', sizes: [6, 8, 10], weight: 2.2 },
  { tile: 'L+S', sizes: [6, 8, 10], weight: 2.0 },
  { tile: 'T+S', sizes: [6, 8, 10], weight: 1.6 },
  { tile: 'L+I', sizes: [6, 8], weight: 1.4 },
  { tile: 'T+I', sizes: [6, 8], weight: 1.2 },
  { tile: 'V3+I3', sizes: [6, 8], weight: 1.4 },
  { tile: 'F5+P5', sizes: [6, 8, 10], weight: 1.5 },
  { tile: 'L5+N5', sizes: [6, 8, 10], weight: 1.5 },
  { tile: 'P5+W5', sizes: [6, 8, 10], weight: 1.5 },
  { tile: 'L5+Y5', sizes: [6, 8, 10], weight: 1.5 },
  { tile: 'P5+U5', sizes: [6, 8, 10], weight: 1.4 },
  { tile: 'L5+U5', sizes: [6, 8], weight: 1.2 },
  { tile: 'F5+L5', sizes: [6, 8, 10], weight: 1.2 },
  { tile: 'N5+Y5', sizes: [6, 8, 10], weight: 1.2 },
  { tile: 'N5+W5', sizes: [6, 8, 10], weight: 1.2 },
  // Mixed-size pairs
  { tile: 'V3+L', sizes: [6, 8, 10], weight: 2.2 },
  { tile: 'V3+T', sizes: [6, 8, 10], weight: 1.6 },
  { tile: 'V3+S', sizes: [6, 8, 10], weight: 1.5 },
  { tile: 'I3+L', sizes: [6, 8], weight: 1.4 },
  { tile: 'I3+T', sizes: [6, 8], weight: 1.2 },
  { tile: 'V3+P5', sizes: [6, 8, 10], weight: 1.5 },
  { tile: 'L+P5', sizes: [6, 8, 10], weight: 1.5 },
  { tile: 'T+P5', sizes: [6, 8, 10], weight: 1.2 },
  // Triples
  { tile: 'L+T+S', sizes: [6, 8, 10], weight: 1.8 },
  { tile: 'V3+L+T', sizes: [6, 8, 10], weight: 1.6 },
  { tile: 'V3+L+S', sizes: [6, 8, 10], weight: 1.3 },
  { tile: 'F5+P5+U5', sizes: [8, 10], weight: 1.2 },
  { tile: 'L5+N5+Y5', sizes: [8, 10], weight: 1.2 },
  { tile: 'F5+L5+P5', sizes: [8, 10], weight: 1.2 },
];

function makeOne(task) {
  const { size, tile, seed, minFrac, maxFrac, maxSol } = task;
  const rng = mulberry32(seed);
  const ladder = holeLadder(size, size, tile, maxFrac).filter(h => h >= Math.floor(size * size * minFrac));
  if (!ladder.length) return [];
  const holes = ladder[Math.floor(rng() * ladder.length)];
  const maxMs = size === 6 ? 700 : size === 8 ? 1300 : 2200;
  const res = generatePuzzle({
    rows: size, cols: size, tile, holes, rng,
    minSolutions: 2, maxSolutions: maxSol, cap: maxSol + 8, budget: 90000, maxMs,
  });
  if (!res) return [];
  const base = { rows: size, cols: size, tile, grid: res.puzzle.grid };
  if (!openCellsConnected(base)) return [];

  // Enumerate all unlimited tilings; only trust uniqueness when enumeration finishes below limit.
  const limit = maxSol + 5;
  const all = searchTilings(base, { limit, budget: 250000, keep: true, ignoreBag: true });
  if (all.aborted || all.count < 2 || all.count >= limit) return [];

  // Group tilings by shape count vector: any group of size 1 using every shape is a provably unique Exact Bag puzzle!
  const groups = new Map();
  for (const assign of all.tilings) {
    const sol = labelString(assign);
    const counts = solutionShapeCounts(base, sol);
    if (counts.some(c => c <= 0)) continue;
    const key = counts.join('+');
    if (!groups.has(key)) groups.set(key, { bag: counts, sols: [] });
    groups.get(key).sols.push(sol);
  }

  const out = [];
  for (const [bagKey, g] of groups) {
    if (g.sols.length !== 1) continue;
    const sol = g.sols[0];
    if (hasSwastika(base, sol)) continue;
    const p = { name: '', rows: size, cols: size, tile, grid: base.grid, solution: sol, bag: g.bag };
    if (!isSolutionOf(p, sol)) continue;
    const check = solve(p, 2);
    if (check.length !== 1) continue;
    const r = ratePuzzle(p);
    p.rules = r.rules; p.tier = r.tier; p.score = r.score;
    out.push({
      puzzle: p,
      key: `${tile}|${bagKey}|${canonicalGrid(p.grid, size, size, tile)}`,
      boardKey: `${tile}|${canonicalGrid(p.grid, size, size, tile)}`,
      unlimited: all.count,
      bagSteps: (r.counts.bagForced || 0) + (r.counts.bagEdges || 0) + (r.counts.bagLookahead || 0),
    });
  }
  return out;
}

if (!isMainThread) {
  await import('./lib/wasm_counter.mjs');
  parentPort.on('message', task => parentPort.postMessage(makeOne(task)));
} else {
  const argv = process.argv.slice(2);
  const arg = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def; };
  const target = Number(arg('count', 300));
  const jobs = Math.max(1, Number(arg('jobs', Math.min(8, Math.max(1, os.availableParallelism() - 1)))));
  const seed0 = Number(arg('seed', 1));
  const outPath = arg('out', new URL('./books/bonus_bag.csv', import.meta.url).pathname);

  // Target tier mix (300 puzzles: 30 Beginner, 120 Medium, 110 Hard, 40 Expert)
  const tierQuotas = {
    Beginner: Math.round(target * 0.10),
    Medium: Math.round(target * 0.40),
    Hard: Math.round(target * 0.37),
    Expert: target - Math.round(target * 0.10) - Math.round(target * 0.40) - Math.round(target * 0.37),
  };
  const maxPerCombo = Math.max(5, Math.ceil(target / 14));

  const taskRng = mulberry32(seed0 * 7919 + 17);
  const totalWeight = SPECS.reduce((a, s) => a + s.weight, 0);
  const pickSpec = () => {
    let x = taskRng() * totalWeight;
    for (const s of SPECS) { x -= s.weight; if (x <= 0) return s; }
    return SPECS[SPECS.length - 1];
  };

  const seenKeys = new Set();
  const seenBoards = new Set();
  const byTier = { Beginner: [], Medium: [], Hard: [], Expert: [] };
  const byCombo = new Map();
  let taskId = 0, tried = 0;
  const maxTries = target * 18;
  const t0 = Date.now();

  const tierFull = t => byTier[t].length >= tierQuotas[t];
  const allFull = () => TIERS.every(tierFull);
  const needEasy = () => !tierFull('Beginner') || !tierFull('Medium');
  const needHard = () => !tierFull('Hard') || !tierFull('Expert');

  // Dynamically generate tasks aimed at whichever tiers are still short!
  function nextTask() {
    const id = ++taskId;
    const spec = pickSpec();
    const easyMode = needEasy() && (!needHard() || taskRng() < 0.72);
    if (easyMode) {
      // Tighter boards (more blocked cells, 2..10 unlimited solutions) yield Beginner & Medium Exact Bag puzzles fast!
      const smallSizes = spec.sizes.filter(s => s <= 8);
      const size = (smallSizes.length ? smallSizes : spec.sizes)[Math.floor(taskRng() * (smallSizes.length || spec.sizes.length))];
      const veryDense = !tierFull('Beginner') && taskRng() < 0.55;
      return {
        size, tile: spec.tile, seed: seed0 * 100000 + id,
        minFrac: veryDense ? 0.24 : 0.16,
        maxFrac: veryDense ? 0.38 : 0.28,
        maxSol: veryDense ? 6 : 14,
      };
    }
    const size = spec.sizes[Math.floor(taskRng() * spec.sizes.length)];
    return {
      size, tile: spec.tile, seed: seed0 * 100000 + id,
      minFrac: size === 10 ? 0.12 : 0.08,
      maxFrac: size === 10 ? 0.22 : 0.20,
      maxSol: size === 10 ? 25 : 40,
    };
  }

  const workers = Array.from({ length: jobs }, () => new Worker(new URL(import.meta.url)));
  let active = 0;

  await new Promise((resolve, reject) => {
    const dispatch = w => {
      if (allFull() || taskId >= maxTries) {
        if (active === 0) resolve();
        return;
      }
      active++;
      w.postMessage(nextTask());
    };
    for (const w of workers) {
      w.on('message', candidates => {
        active--;
        tried++;
        if (candidates.length) {
          candidates.sort((a, b) => {
            const needA = tierFull(a.puzzle.tier) ? 1 : 0;
            const needB = tierFull(b.puzzle.tier) ? 1 : 0;
            return needA - needB || b.bagSteps - a.bagSteps || a.unlimited - b.unlimited;
          });
          for (const c of candidates) {
            if (seenKeys.has(c.key) || seenBoards.has(c.boardKey)) continue;
            const comboKey = `${c.puzzle.rows}x${c.puzzle.cols}|${c.puzzle.tile}`;
            if ((byCombo.get(comboKey) ?? 0) >= maxPerCombo) continue;
            const t = c.puzzle.tier;
            const cap = Math.ceil(tierQuotas[t] * 1.25);
            if (byTier[t].length >= cap) continue;
            seenKeys.add(c.key);
            seenBoards.add(c.boardKey);
            byCombo.set(comboKey, (byCombo.get(comboKey) ?? 0) + 1);
            byTier[t].push(c);
            break;
          }
        }
        if (tried % 100 === 0) {
          const counts = Object.fromEntries(TIERS.map(t => [t, byTier[t].length]));
          console.log(`[bag] tried=${tried} (${((Date.now() - t0) / 1000).toFixed(1)}s) have=${JSON.stringify(counts)}`);
        }
        dispatch(w);
      });
      w.on('error', reject);
      dispatch(w);
    }
  });
  await Promise.all(workers.map(w => w.terminate()));

  const picked = [];
  const leftover = [];
  for (const t of TIERS) {
    const list = byTier[t].sort((a, b) => a.puzzle.score - b.puzzle.score);
    const take = Math.min(list.length, tierQuotas[t]);
    if (list.length > take && take > 0) {
      const chosenIdx = new Set();
      for (let i = 0; i < take; i++) chosenIdx.add(take === 1 ? 0 : Math.round(i * (list.length - 1) / (take - 1)));
      list.forEach((item, idx) => (chosenIdx.has(idx) ? picked : leftover).push(item));
    } else {
      picked.push(...list);
    }
  }
  while (picked.length < target && leftover.length) {
    leftover.sort((a, b) => {
      const pref = t => (t === 'Medium' ? 0 : t === 'Hard' ? 1 : t === 'Beginner' ? 2 : 3);
      return pref(a.puzzle.tier) - pref(b.puzzle.tier) || a.puzzle.score - b.puzzle.score;
    });
    picked.push(leftover.shift());
  }

  const puzzles = picked.map(x => x.puzzle);
  puzzles.sort((a, b) => TIERS.indexOf(a.tier) - TIERS.indexOf(b.tier) || a.score - b.score || (a.grid < b.grid ? -1 : 1));
  const spread = spreadByTier(puzzles, TIERS, p => p.tile, 40, 3);
  const pad = String(spread.length).length;
  spread.forEach((p, i) => { p.name = `BAG_${String(i + 1).padStart(Math.max(3, pad), '0')}`; });

  writeFileSync(outPath, toCsv(spread));
  const finalTiers = Object.fromEntries(TIERS.map(t => [t, spread.filter(p => p.tier === t).length]));
  const finalSizes = Object.fromEntries([6, 8, 10].map(s => [`${s}x${s}`, spread.filter(p => p.rows === s).length]));
  const withBagRule = spread.filter(p => { const r = ratePuzzle(p); return (r.counts.bagForced || 0) + (r.counts.bagEdges || 0) + (r.counts.bagLookahead || 0) > 0; }).length;
  console.log(`Wrote ${spread.length} puzzles to ${outPath} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`Tiers: ${JSON.stringify(finalTiers)}`);
  console.log(`Sizes: ${JSON.stringify(finalSizes)}`);
  console.log(`Puzzles firing bag-specific rules directly: ${withBagRule}/${spread.length}`);
}
