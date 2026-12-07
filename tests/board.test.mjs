// js/board.js's pointer handling without a browser: the SVG element is a stand-in that records listeners.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Board } from '../js/board.js';
import { topologyOf } from '../js/logic.js';

const PX = 10;   // pixels per cell

function board() {
  const puzzle = { rows: 3, cols: 4, tile: 'L', grid: '.'.repeat(12), solution: '' };
  const calls = [];
  const listeners = {};
  const svg = {
    style: {}, captured: new Set(),
    addEventListener: (type, fn) => { listeners[type] = fn; },
    setPointerCapture(id) { this.captured.add(id); },
    releasePointerCapture(id) { this.captured.delete(id); },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: puzzle.cols * PX, height: puzzle.rows * PX }),
    viewBox: { baseVal: { x: 0, y: 0, width: puzzle.cols, height: puzzle.rows } },
  };
  const record = name => (...args) => calls.push([name, ...args]);
  const b = Object.assign(Object.create(Board.prototype), {
    puzzle, topo: topologyOf(puzzle), svg, segs: new Map(), cellHoverEl: null,
    cb: Object.fromEntries(['onEdgePress', 'onCellPress', 'onCellEnter', 'onRelease', 'onCancel', 'onEdgeContext'].map(n => [n, record(n)])),
  });
  b._bindPointer(svg);
  // a pointer event at a cell's middle ([r, c]) or at a point in cell units ({ x, y })
  const at = (type, id, where) => {
    const [x, y] = Array.isArray(where) ? [where[1] + 0.5, where[0] + 0.5] : [where.x, where.y];
    listeners[type]({ pointerId: id, button: 0, clientX: x * PX, clientY: y * PX, preventDefault() {} });
  };
  return { b, svg, calls, at, names: () => calls.map(c => c[0]) };
}

test('board: a second finger neither moves nor ends the first finger\'s drag', () => {
  const { calls, at, names } = board();
  at('pointerdown', 1, [0, 0]);
  at('pointerdown', 2, [2, 3]);             // ignored: a gesture is under way
  at('pointermove', 2, [2, 2]);
  at('pointerup', 2, [2, 2]);
  assert.deepEqual(names(), ['onCellPress']);
  at('pointermove', 1, [0, 1]);
  at('pointerup', 1, [0, 1]);
  assert.deepEqual(calls, [['onCellPress', 0], ['onCellEnter', 1], ['onRelease']]);
});

test('board: cancelGesture drops a drag or an edge press, and the finger\'s later moves do nothing', () => {
  const { b, svg, at, names } = board();
  assert.equal(b.cancelGesture(), false);   // nothing to cancel
  at('pointerdown', 1, [0, 0]);
  assert.equal(b.cancelGesture(), true);
  assert.equal(svg.captured.size, 0);
  at('pointermove', 1, [0, 1]);
  at('pointerup', 1, [0, 1]);
  assert.deepEqual(names(), ['onCellPress']);
  at('pointerdown', 1, { x: 1, y: 0.5 });   // on the edge between the first two cells
  assert.equal(b.cancelGesture(), true);
  at('pointerup', 1, { x: 1, y: 0.5 });
  assert.deepEqual(names(), ['onCellPress']);
  at('pointerdown', 1, { x: 1, y: 0.5 });   // and without Escape, the same press is a tap
  at('pointerup', 1, { x: 1, y: 0.5 });
  assert.deepEqual(names(), ['onCellPress', 'onEdgePress']);
});
