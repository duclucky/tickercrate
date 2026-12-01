import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { keccak256 } from 'viem';

export function openSettlementJournal(path) {
  const db=new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS settlement_lease (scope TEXT PRIMARY KEY, owner TEXT, until INTEGER);
    CREATE TABLE IF NOT EXISTS settlement_pending (scope TEXT PRIMARY KEY, campaign TEXT, state INTEGER,
      requestId TEXT, nonce INTEGER, raw TEXT, hash TEXT, sourceHash TEXT);
    CREATE TABLE IF NOT EXISTS settlement_wait (scope TEXT, campaign TEXT, requestId TEXT, entered INTEGER,
      PRIMARY KEY(scope,campaign));`);
  const statement=(sql)=>db.prepare(sql);
  return {
    lock(scope,owner,now,until) {
      return statement(`INSERT INTO settlement_lease VALUES (?,?,?)
        ON CONFLICT(scope) DO UPDATE SET owner=excluded.owner,until=excluded.until
        WHERE settlement_lease.until<=?`).run(scope,owner,until,now).changes===1;
    },
    unlock(scope,owner) {
      statement('DELETE FROM settlement_lease WHERE scope=? AND owner=?').run(scope,owner);
    },
    pending(scope) {
      return statement('SELECT * FROM settlement_pending WHERE scope=?').get(scope);
    },
    record(scope,owner,entry,now) {
      const {campaign,state,requestId,nonce,raw,hash,sourceHash}=entry;
      return statement(`INSERT INTO settlement_pending
        SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (
          SELECT 1 FROM settlement_lease WHERE scope=? AND owner=? AND until>?
        ) ON CONFLICT(scope) DO NOTHING`)
        .run(scope,campaign,state,requestId,nonce,raw,hash,sourceHash,scope,owner,now).changes===1;
    },
    clear(scope,hash,owner) {
      statement(`DELETE FROM settlement_pending WHERE scope=? AND hash=? AND EXISTS (
        SELECT 1 FROM settlement_lease WHERE scope=? AND owner=?
      )`).run(scope,hash,scope,owner);
    },
    observe(scope,campaign,requestId,now) {
      statement(`INSERT INTO settlement_wait VALUES (?,?,?,?) ON CONFLICT(scope,campaign)
        DO UPDATE SET requestId=excluded.requestId,entered=excluded.entered
        WHERE settlement_wait.requestId<>excluded.requestId`).run(scope,campaign,requestId,now);
      return now-statement('SELECT entered FROM settlement_wait WHERE scope=? AND campaign=?')
        .get(scope,campaign).entered;
    },
    clearObservation(scope,campaign) {
      statement('DELETE FROM settlement_wait WHERE scope=? AND campaign=?').run(scope,campaign);
    },
    close:()=>db.close(),
  };
}

async function* settlementSteps(chain,blockNumber) {
  await chain.refreshCatalog();
  const campaigns=await chain.list();
  const batchSize=8;
  for (let offset=0;offset<campaigns.length;offset+=batchSize) {
    const batch=campaigns.slice(offset,offset+batchSize);
    const results=await Promise.allSettled(batch.map(async ({id})=>({
      campaign:id,...await chain.settlement(id,blockNumber),
    })));
    for (const result of results) {
      if (result.status==='rejected') throw result.reason;
      yield result.value;
    }
  }
}

export async function observeSettlement({chain,client,confirmations}) {
  const latest=await client.getBlockNumber({cacheTime:0});
  const depth=BigInt(confirmations);
  const pending=[];
  if (latest<depth) return {status:'observing',pending};
  const block=await client.getBlock({blockNumber:latest-depth});
  for await (const {campaign,state,requestId,next,reason} of settlementSteps(chain,block.number)) {
    if (next||reason) pending.push({campaign,state,requestId,ready:!!next,...(reason?{reason}:{})});
  }
  return {status:'observing',pending};
}

export function createSettlementWorker({chain,client,wallet,account,journal,confirmations=2,leaseMs=120_000}) {
  if (!Number.isSafeInteger(confirmations)||confirmations<0) throw new RangeError('Invalid settlement confirmations.');
  const scope=client.chain.id+':'+account.address.toLowerCase();
  const owner=randomUUID();
  async function broadcast(pending) {
    try {
      await client.sendRawTransaction({serializedTransaction:pending.raw});
      return {campaign:pending.campaign,status:'broadcast',hash:pending.hash};
    } catch {
      return {campaign:pending.campaign,status:'awaiting-reconciliation',hash:pending.hash};
    }
  }

  async function tick() {
    const now=Date.now();
    if (!journal.lock(scope,owner,now,now+leaseMs)) return {status:'busy'};
    try {
      const latest=await client.getBlockNumber({cacheTime:0});
      const depth=BigInt(confirmations);
      if (latest<depth) return {status:'observing'};
      const block=await client.getBlock({blockNumber:latest-depth});
      const pending=journal.pending(scope);
      if (pending) {
        const receipt=await client.getTransactionReceipt({hash:pending.hash}).catch(error=>{
          if (error.name==='TransactionReceiptNotFoundError') return null;
          throw error;
        });
        if (receipt&&receipt.blockNumber>block.number) return {status:'confirming',hash:pending.hash};
        if (receipt&&(await client.getBlock({blockNumber:receipt.blockNumber})).hash===receipt.blockHash) {
          journal.clear(scope,pending.hash,owner);
          return {status:receipt.status,hash:pending.hash};
        }
        const mined=await client.getTransactionCount({address:account.address,blockNumber:block.number});
        if (mined>pending.nonce) {
          journal.clear(scope,pending.hash,owner);
          return {status:'nonce-consumed',hash:pending.hash};
        }
        return broadcast(pending);
      }

      const waiting=[];
      for await (const {campaign:id,...step} of settlementSteps(chain,block.number)) {
        if (!step.next) {
          if (step.reason) {
            waiting.push({campaign:id,requestId:step.requestId,reason:step.reason,
              seconds:Math.floor(journal.observe(scope,id,step.requestId,now)/1000)});
          } else journal.clearObservation(scope,id);
          continue;
        }
        journal.clearObservation(scope,id);
        const nonce=await client.getTransactionCount({address:account.address,blockTag:'pending'});
        const {to,data}=step.next;
        let request;
        try {
          request=await wallet.prepareTransactionRequest({account,to,data,nonce});
        } catch (error) {
          if (error.walk?.(cause=>cause.name==='ExecutionRevertedError')) continue;
          throw error;
        }
        const raw=await account.signTransaction(request);
        const entry={campaign:id,state:step.state,requestId:step.requestId,nonce,raw,
          hash:keccak256(raw),sourceHash:block.hash};
        if ((await client.getBlock({blockNumber:block.number})).hash!==block.hash) return {status:'chain-changed'};
        if (!journal.record(scope,owner,entry,Date.now())) return {status:'lease-changed'};
        return broadcast(entry);
      }
      return {status:'observing',waiting};
    } finally {
      journal.unlock(scope,owner);
    }
  }
  return {tick};
}
