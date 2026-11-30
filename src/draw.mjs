import { encodeAbiParameters, getAddress, keccak256, parseAbiParameters, zeroHash } from 'viem';

const lotTypes=parseAbiParameters('bytes32 previous, uint128 buyback, (address token, uint128 amount)[] assets');
const termsTypes=parseAbiParameters(
  'uint8 version, uint256 chainId, address campaign, address cash, address randomness, uint128 price, uint16 threshold, uint64 deadline, uint256 window, bytes32 inventoryHash',
);
const policyTypes=parseAbiParameters('bytes32 terms, uint8 policy');
const drawTypes=parseAbiParameters('uint256 seed, address campaign, uint256 requestId, uint256 ticket, uint256 attempt');
const rosterTypes=parseAbiParameters('bytes32 previous, address buyer');
const drawHashTypes=parseAbiParameters('bytes32 terms, bytes32 roster, uint256 requestId, uint256 seed');

function replayAssignments({lots,participants,campaign,seed,requestId}) {
  const pool=lots.map((_,index)=>index+1);
  const randomWord=BigInt(seed), drawId=BigInt(requestId);
  return participants.map((_,index)=>{
    const size=BigInt(pool.length-index);
    const minimum=(1n<<256n)%size;
    let attempt=0n, word;
    do {
      word=BigInt(keccak256(encodeAbiParameters(drawTypes,[randomWord,campaign,drawId,BigInt(index),attempt])));
      attempt++;
    } while (word<minimum);
    const next=index+Number(word%size), lot=pool[next];
    pool[next]=pool[index];
    return lot;
  });
}

export function verifyDraw(receipt) {
  const {version,chainId,campaign,cash,randomness,priceRaw,threshold,deadline,buybackWindow,termsHash,lots,participants}=receipt;
  if (![1,2].includes(version)||!Array.isArray(lots)||!Array.isArray(participants)||
      !Number.isInteger(threshold)||threshold<2||lots.length>100||lots.length<threshold||participants.length!==threshold)
    throw new RangeError('Invalid draw size or receipt version.');
  if (new Set(participants.map(({wallet})=>getAddress(wallet))).size!==threshold)
    throw new RangeError('The draw contains duplicate participants.');
  const roster=participants.reduce((hash,{wallet})=>
    keccak256(encodeAbiParameters(rosterTypes,[hash,wallet])),zeroHash);
  if (roster!==receipt.rosterHash) throw new RangeError('Participant order does not match the recorded roster.');
  let inventoryHash=zeroHash;
  const core=new Map();
  let floor;
  for (const [i,{bidRaw,assets}] of lots.entries()) {
    if (!Array.isArray(assets)||assets.length<1||assets.length>4) throw new RangeError('Invalid lot composition.');
    const positions=assets.map(({token,amountRaw})=>({token:getAddress(token),amount:BigInt(amountRaw)}));
    const bid=BigInt(bidRaw);
    if (bid<0n||positions.some(({amount})=>amount<=0n)) throw new RangeError('Invalid funded quantities.');
    const balances=new Map(positions.map(({token,amount})=>[token,amount]));
    if (balances.size!==positions.length) throw new RangeError('Invalid repeated stock in a lot.');
    if (i===0) for (const [token,amount] of balances) core.set(token,amount);
    for (const [token,amount] of core) {
      if (!balances.has(token)) core.delete(token);
      else if (balances.get(token)<amount) core.set(token,balances.get(token));
    }
    if (floor===undefined||bid<floor) floor=bid;
    inventoryHash=keccak256(encodeAbiParameters(lotTypes,[inventoryHash,bid,positions]));
  }
  let digest=keccak256(encodeAbiParameters(termsTypes,[
    version,BigInt(chainId),campaign,cash,randomness,BigInt(priceRaw),threshold,BigInt(deadline),BigInt(buybackWindow),inventoryHash,
  ]));
  if (version===2) {
    if (![0,1].includes(receipt.reservePolicy)) throw new RangeError('Invalid reserve policy.');
    digest=keccak256(encodeAbiParameters(policyTypes,[digest,receipt.reservePolicy]));
  }
  if (digest!==termsHash) throw new RangeError('The inventory or campaign terms do not match the frozen hash.');
  const recordedCore=receipt.minimumHoldings;
  const matched=Array.isArray(recordedCore)&&recordedCore.length===core.size&&
    new Set(recordedCore.map(({token})=>getAddress(token))).size===core.size&&
    recordedCore.every(({token,amountRaw})=>core.get(getAddress(token))===BigInt(amountRaw));
  if (!matched||floor!==BigInt(receipt.minimumBuybackRaw)) throw new RangeError('The guarantees do not match the inventory.');
  const drawHash=keccak256(encodeAbiParameters(drawHashTypes,[digest,roster,BigInt(receipt.requestId),BigInt(receipt.seed)]));
  if (drawHash!==receipt.drawHash) throw new RangeError('The request or seed does not match the recorded draw hash.');
  const assignments=replayAssignments(receipt);
  for (const [i,participant] of participants.entries()) {
    if (assignments[i]!==participant.lot) throw new RangeError('Assignment does not match the recorded draw at position '+i+'.');
  }
  return {termsHash:digest,lotCount:lots.length,participantCount:participants.length};
}

export async function readDrawReceipt({chainId,campaign,block,read}) {
  const [version,state]=await Promise.all([read('TERMS_VERSION'),read('state')]);
  if (![1,2].includes(version)||state!==5) throw new RangeError('Draw receipts require an allocated campaign with verifiable terms.');
  const [cash,randomness,price,threshold,deadline,window,id,seed,lotCount,buyerCount,terms,rosterHash,drawHash]=await Promise.all(
    ['cash','randomness','packPrice','threshold','deadline','BUYBACK_WINDOW','requestId','seed',
      'lotCount','committedCount','commitTerms','rosterHash','drawHash'].map(method=>read(method)),
  );
  if (buyerCount!==BigInt(threshold)||lotCount<buyerCount||lotCount>100n)
    throw new Error('The allocated inventory does not satisfy the round bounds.');
  const [lots,wallets]=await Promise.all([
    Promise.all(Array.from({length:Number(lotCount)},async (_,i)=>{
      const [lot,assets]=await Promise.all([read('lots',[BigInt(i)]),read('lotAssets',[BigInt(i)])]);
      return {bidRaw:String(lot[2]),assets:assets.map(({token,amount})=>({token,amountRaw:String(amount)}))};
    })),
    Promise.all(Array.from({length:Number(buyerCount)},(_,i)=>read('buyerAt',[BigInt(i)]))),
  ]);
  const participants=await Promise.all(wallets.map(async wallet=>({wallet,lot:Number(await read('assignment',[wallet]))})));
  const receipt={version,chainId,campaign,block:{number:String(block.number),hash:block.hash},
    ...(version===2?{reservePolicy:await read('RESERVE_POLICY')}:{}),
    cash,randomness,priceRaw:String(price),threshold,deadline:String(deadline),buybackWindow:String(window),
    termsHash:terms[0],minimumBuybackRaw:String(terms[1]),
    minimumHoldings:terms[2].map(({token,amount})=>({token,amountRaw:String(amount)})),
    rosterHash,drawHash,requestId:String(id),seed:String(seed),lots,participants,
  };
  verifyDraw(receipt);
  return receipt;
}
