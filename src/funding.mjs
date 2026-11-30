export function fundingBatches(groups, fundedLots, lotLimit, assetLimit = lotLimit * 4) {
  const batches=[];
  let skip=fundedLots;
  let start=fundedLots;
  let pending=[];
  let size=0;
  let assetCount=0;
  function flush() {
    batches.push([pending,BigInt(start),false]);
    start+=size;
    pending=[];
    size=0;
    assetCount=0;
  }
  for (const group of groups) {
    const funded=Math.min(skip,group.count);
    skip-=funded;
    let remaining=group.count-funded;
    while (remaining>0) {
      const count=Math.min(lotLimit-size,Math.floor((assetLimit-assetCount)/group.assets.length),remaining);
      if (count===0) {
        if (size===0) throw new RangeError('A lot exceeds the funding batch limit.');
        flush();
        continue;
      }
      pending.push({...group,count});
      size+=count;
      assetCount+=count*group.assets.length;
      remaining-=count;
    }
  }
  if (pending.length||!batches.length) flush();
  batches.at(-1)[2]=true;
  return batches;
}
