export const money = amount => {
  if (amount<0n) return '-'+money(-amount);
  const whole = amount / 1_000_000n;
  const fraction = String(amount % 1_000_000n).padStart(6,'0').replace(/0+$/,'');
  return String(whole) + (fraction ? '.' + fraction : '');
};

export function micro(value) {
  if (typeof value !== 'string' || !/^\d{1,7}(?:\.\d{1,6})?$/.test(value))
    throw new RangeError('Enter a USDC amount with up to six decimal places.');
  const [whole,fraction=''] = value.split('.');
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6,'0'));
}

export const lots = [
  {label:'Apple lot', count:30, assets:{AAPLc:15_000_000n}, bid:16_000_000n},
  {label:'NVIDIA lot', count:20, assets:{NVDAc:10_000_000n}, bid:18_000_000n},
  {label:'Apple + NVIDIA basket', count:10, assets:{AAPLc:20_000_000n,NVDAc:5_000_000n}, bid:21_000_000n},
];

const sum=values=>values.reduce((total,value)=>total+value,0n);
const descending=(a,b)=>a===b?0:a>b?-1:1;

export function cashOutcomes(bids,price) {
  if (!bids.length) return null;
  const ordered=[...bids].sort(descending);
  const min=ordered.at(-1), max=ordered[0];
  return {minimumBid:money(min),maximumBid:money(max),averageBid:money(sum(bids)/BigInt(bids.length)),
    minimumDelta:money(min-price),maximumDelta:money(max-price),
    atLeastEntryCount:bids.filter(bid=>bid>=price).length,lotCount:bids.length};
}

export function evaluateRound({threshold, price, budget}) {
  const bids=lots.flatMap(lot=>Array(lot.count).fill(lot.bid));
  if (!Number.isInteger(threshold) || threshold<2 || threshold>bids.length)
    throw new RangeError('Choose a threshold between 2 and '+bids.length+' wallets.');
  const priceRaw=micro(price), budgetRaw=micro(budget);
  if (priceRaw===0n) throw new RangeError('Enter a pack price above zero.');
  const ordered=[...bids].sort(descending);
  const reserve=sum(bids);
  return {threshold,price:money(priceRaw),budget:money(budgetRaw),lotCount:bids.length,
    reserve:money(reserve),shortfall:money(reserve>budgetRaw?reserve-budgetRaw:0n),
    minimumBid:money(ordered.at(-1)),grossAtThreshold:money(priceRaw*BigInt(threshold)),
    maxAssignedBids:money(sum(ordered.slice(0,threshold))),canOpen:budgetRaw>=reserve};
}
