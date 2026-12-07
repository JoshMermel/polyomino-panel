// Generate wrapped-surface puzzles (torus, mobius, klein) with unique solutions whose
// tiles genuinely cross the wrapped seam(s).
//
//   node tools/make_wrap_puzzles.mjs torus  [--count 200] [--jobs 8] [--seed 1] [--out tools/books/bonus_torus.csv]
//   node tools/make_wrap_puzzles.mjs mobius [--count 200] [--jobs 8] [--seed 1] [--out tools/books/bonus_mobius.csv]
//   node tools/make_wrap_puzzles.mjs klein  [--count 200] [--jobs 8] [--seed 1] [--out tools/books/bonus_klein.csv]
import os from 'node:os';
import { writeFileSync } from 'node:fs';
import { Worker, isMainThread, parentPort } from 'node:worker_threads';
import {
  toCsv, edgeCells, isPlayableEdge, WRAPS,
} from '../js/logic.js';
import { generatePuzzle, mulberry32, holeLadder, canonicalGrid } from '../js/generator.js';
import { ratePuzzle, TIERS } from '../js/rating.js';
import { spreadByTier } from './lib/pick.mjs';

const SPECS = [
  // Single shapes (chiral shapes shine especially on Mobius/Klein twists!)
  { tile: 'L', sizes: [6, 7, 8], weight: 2.5 },
  { tile: 'T', sizes: [6, 7, 8], weight: 1.8 },
  { tile: 'S', sizes: [6, 7, 8], weight: 1.6 },
  { tile: 'V3', sizes: [6, 7], weight: 1.3 },
  { tile: 'F5', sizes: [6, 7, 8], weight: 1.5 },
  { tile: 'L5', sizes: [6, 7, 8], weight: 1.6 },
  { tile: 'N5', sizes: [6, 7, 8], weight: 1.5 },
  { tile: 'P5', sizes: [6, 7, 8], weight: 1.6 },
  { tile: 'W5', sizes: [6, 7, 8], weight: 1.4 },
  { tile: 'Y5', sizes: [6, 7, 8], weight: 1.5 },
  { tile: 'U5', sizes: [6, 7, 8], weight: 1.1 },
  { tile: 'Z5', sizes: [6, 7, 8], weight: 1.1 },
  // Pairs (great for Medium/Hard/Expert variety)
  { tile: 'L+T', sizes: [6, 7, 8], weight: 1.8 },
  { tile: 'L+S', sizes: [6, 7, 8], weight: 1.6 },
  { tile: 'V3+L', sizes: [6, 7, 8], weight: 1.5 },
  { tile: 'F5+P5', sizes: [6, 7, 8], weight: 1.3 },
  { tile: 'L5+N5', sizes: [6, 7, 8], weight: 1.3 },
  { tile: 'P5+W5', sizes: [6, 7, 8], weight: 1.3 },
];

// Count how many distinct tiles cross the horizontal (left<->right) and vertical (top<->bottom) seams.
function seamCrossings(puzzle) {
  const { rows, cols, wrap, solution } = puzzle;
  const hTiles = new Set(), vTiles = new Set();
  for (let r = 0; r < rows; r++) {
    if (!isPlayableEdge(puzzle, 'v', r, 0)) continue;
    const [a, b] = edgeCells(puzzle, 'v', r, 0);
    if (solution[a] === solution[b]) hTiles.add(solution[a]);
  }
  if (wrap !== 'mobius') {
    for (let c = 0; c < cols; c++) {
      if (!isPlayableEdge(puzzle, 'h', 0, c)) continue;
      const [a, b] = edgeCells(puzzle, 'h', 0, c);
      if (solution[a] === solution[b]) vTiles.add(solution[a]);
    }
  }
  return { hCross: hTiles.size, vCross: vTiles.size };
}

function makeOne(task) {
  const { wrap, size, tile, seed, minFrac, maxFrac } = task;
  const rng = mulberry32(seed);
  // Need at least 1 blocked cell on torus/mobius/klein to break translational symmetry cleanly
  const ladder = holeLadder(size, size, tile, maxFrac).filter(h => h >= Math.max(1, Math.floor(size * size * minFrac)));
  if (!ladder.length) return null;
  const holes = ladder[Math.floor(rng() * ladder.length)];
  const maxMs = size === 6 ? 1200 : size === 7 ? 2000 : 3000;
  const res = generatePuzzle({
    rows: size, cols: size, tile, holes, rng, wrap,
    cap: 40, budget: 120000, maxMs, restartAfter: 500,
  });
  if (!res) return null;
  const p = res.puzzle;
  const { hCross, vCross } = seamCrossings(p);
  if (wrap === 'mobius') {
    if (hCross < 1) return null;
  } else {
    if (hCross < 1 || vCross < 1) return null;
  }
  const r = ratePuzzle(p);
  p.rules = r.rules; p.tier = r.tier; p.score = r.score;
  return {
    puzzle: p,
    key: `${tile}|${canonicalGrid(p.grid, size, size, tile, '', wrap)}`,
    hCross, vCross,
  };
}

if (!isMainThread) {
  parentPort.on('message', task => parentPort.postMessage(makeOne(task)));
} else {
  const wrap = process.argv[2];
  if (!WRAPS.has(wrap)) {
    console.error('usage: node tools/make_wrap_puzzles.mjs torus|mobius|klein [--count 200] [--jobs 8] [--seed 1] [--out path]');
    process.exit(1);
  }
  const argv = process.argv.slice(3);
  const arg = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : def; };
  const target = Number(arg('count', 200));
  const jobs = Math.max(1, Number(arg('jobs', Math.min(8, Math.max(1, os.availableParallelism() - 1)))));
  const seed0 = Number(arg('seed', 1));
  const outPath = arg('out', new URL(`./books/bonus_${wrap}.csv`, import.meta.url).pathname);
  const prefix = { torus: 'TOR', mobius: 'MOB', klein: 'KLN' }[wrap];

  const tierQuotas = {
    Beginner: Math.round(target * 0.12),
    Medium: Math.round(target * 0.44),
    Hard: Math.round(target * 0.32),
    Expert: target - Math.round(target * 0.12) - Math.round(target * 0.44) - Math.round(target * 0.32),
  };
  const maxPerCombo = Math.max(5, Math.ceil(target / 14));

  const taskRng = mulberry32(seed0 * 104729 + wrap.charCodeAt(0) * 997);
  const totalWeight = SPECS.reduce((a, s) => a + s.weight, 0);
  const pickSpec = () => {
    let x = taskRng() * totalWeight;
    for (const s of SPECS) { x -= s.weight; if (x <= 0) return s; }
    return SPECS[SPECS.length - 1];
  };

  const seenKeys = new Set();
  const byTier = { Beginner: [], Medium: [], Hard: [], Expert: [] };
  const byCombo = new Map();
  let taskId = 0, tried = 0;
  const maxTries = target * 16;
  const t0 = Date.now();

  const tierFull = t => byTier[t].length >= tierQuotas[t];
  const allFull = () => TIERS.every(tierFull);
  const needEasy = () => !tierFull('Beginner') || !tierFull('Medium');
  const needHard = () => !tierFull('Hard') || !tierFull('Expert');

  function nextTask() {
    const id = ++taskId;
    const spec = pickSpec();
    const size = spec.sizes[Math.floor(taskRng() * spec.sizes.length)];
    const easyMode = needEasy() && (!needHard() || taskRng() < 0.6);
    if (easyMode) {
      const veryDense = !tierFull('Beginner') && taskRng() < 0.55;
      return {
        wrap, size, tile: spec.tile, seed: seed0 * 100000 + id,
        minFrac: veryDense ? 0.24 : 0.16,
        maxFrac: veryDense ? 0.40 : 0.30,
      };
    }
    return {
      wrap, size, tile: spec.tile, seed: seed0 * 100000 + id,
      minFrac: wrap === 'mobius' ? 0.08 : 0.11,
      maxFrac: 0.24,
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
      w.on('message', item => {
        active--;
        tried++;
        if (item && !seenKeys.has(item.key)) {
          const comboKey = `${item.puzzle.rows}x${item.puzzle.cols}|${item.puzzle.tile}`;
          const t = item.puzzle.tier;
          const cap = Math.ceil(tierQuotas[t] * 1.25);
          if ((byCombo.get(comboKey) ?? 0) < maxPerCombo && byTier[t].length < cap) {
            seenKeys.add(item.key);
            byCombo.set(comboKey, (byCombo.get(comboKey) ?? 0) + 1);
            byTier[t].push(item);
          }
        }
        if (tried % 100 === 0) {
          const counts = Object.fromEntries(TIERS.map(t => [t, byTier[t].length]));
          console.log(`[${wrap}] tried=${tried} (${((Date.now() - t0) / 1000).toFixed(1)}s) have=${JSON.stringify(counts)}`);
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
  spread.forEach((p, i) => { p.name = `${prefix}_${String(i + 1).padStart(Math.max(3, pad), '0')}`; });

  writeFileSync(outPath, toCsv(spread));
  const finalTiers = Object.fromEntries(TIERS.map(t => [t, spread.filter(p => p.tier === t).length]));
  const finalSizes = Object.fromEntries([6, 7, 8].map(s => [`${s}x${s}`, spread.filter(p => p.rows === s).length]));
  console.log(`[${wrap}] Wrote ${spread.length} puzzles to ${outPath} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`[${wrap}] Tiers: ${JSON.stringify(finalTiers)} Sizes: ${JSON.stringify(finalSizes)}`);
}
