import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cashOutcomes, evaluateRound } from '../src/economics.mjs';

test('60 lots require 1,050 USDC up front even if 50 paid packs cover 1,000 USDC', () => {
  const report = evaluateRound({ threshold: 50, price: '20', budget: '1000' });
  assert.deepEqual([report.lotCount, report.reserve, report.shortfall, report.maxAssignedBids], [60, '1050', '50', '890']);
  assert.equal(report.canOpen, false);
  assert.equal(report.minimumBid, '16');
});

test('decimal inputs stay exact and invalid thresholds fail', () => {
  assert.equal(evaluateRound({ threshold: 50, price: '20.125', budget: '1050' }).grossAtThreshold, '1006.25');
  assert.throws(() => evaluateRound({ threshold: 61, price: '20', budget: '1000' }));
  assert.throws(() => evaluateRound({ threshold: 50, price: '1.0000001', budget: '1000' }));
});

test('cash outcomes use actual per-lot bids, signed USDC deltas and exact outcome counts', () => {
  assert.deepEqual(cashOutcomes([600_000n,750_000n,900_000n],1_000_000n),{
    minimumBid:'0.6',maximumBid:'0.9',averageBid:'0.75',
    minimumDelta:'-0.4',maximumDelta:'-0.1',atLeastEntryCount:0,lotCount:3,
  });
  const mixed=cashOutcomes([19_999_999n,20_000_000n,20_000_002n],20_000_000n);
  assert.equal(mixed.minimumDelta,'-0.000001');
  assert.equal(mixed.averageBid,'20');
  assert.equal(mixed.atLeastEntryCount,2);
  assert.equal(cashOutcomes([],20_000_000n),null);
});

