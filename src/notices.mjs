import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isAddress, verifyMessage } from 'viem';
import { sendNotification } from 'web-push';

const endpointHosts=new Set(['fcm.googleapis.com','updates.push.services.mozilla.com']);
const validKey=(input,size)=>typeof input==='string'&&input.length<100&&/^[A-Za-z0-9_-]+$/.test(input)&&
  Buffer.from(input,'base64url').length===size;
const digest=value=>createHash('sha256').update(value).digest('hex');

function normalize({wallet,campaign,operation,subscription}) {
  if (!isAddress(wallet??'')||!isAddress(campaign??'')||!['subscribe','revoke'].includes(operation))
    throw new RangeError('Select the wallet, campaign and notification action.');
  let endpoint;
  try { endpoint=new URL(subscription?.endpoint); }
  catch { throw new RangeError('Invalid push endpoint.'); }
  const host=endpoint.hostname;
  if (endpoint.protocol!=='https:'||endpoint.port||endpoint.username||endpoint.password||endpoint.hash||
      endpoint.href.length>2048||!(endpointHosts.has(host)||host.endsWith('.notify.windows.com')))
    throw new RangeError('This browser push provider is unsupported.');
  const keys=subscription?.keys;
  if (operation==='subscribe'&&(!validKey(keys?.auth,16)||!validKey(keys?.p256dh,65)))
    throw new RangeError('Invalid browser push keys.');
  return {wallet:wallet.toLowerCase(),campaign:campaign.toLowerCase(),operation,
    subscription:{endpoint:endpoint.href,...(operation==='subscribe'?{keys:{auth:keys.auth,p256dh:keys.p256dh}}:{})}};
}

export function openNotices({path,publicKey,privateKey,subject,origin,send,now=Date.now,verify=verifyMessage}) {
  const db=new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS notice_challenge (nonce TEXT PRIMARY KEY, expires INTEGER);
    CREATE TABLE IF NOT EXISTS notice_subscription (
      id TEXT PRIMARY KEY, wallet TEXT, campaign TEXT, subscription TEXT);
    CREATE TABLE IF NOT EXISTS notice_outbox (
      id TEXT PRIMARY KEY, accepted INTEGER DEFAULT 0, lease INTEGER DEFAULT 0);`);
  const query=(sql)=>db.prepare(sql);
  const deliver=send??((subscription,message,ttl)=>sendNotification(subscription,JSON.stringify(message),{
    vapidDetails:{subject,publicKey,privateKey},TTL:ttl,topic:message.tag,timeout:10_000,
  }));

  function challenge(body) {
    const choice=normalize(body);
    const nonce=randomUUID(), expires=now()+300_000;
    query('DELETE FROM notice_challenge WHERE expires<=?').run(now());
    query('INSERT INTO notice_challenge VALUES (?,?)').run(nonce,expires);
    return {nonce,message:message(choice,nonce,expires)};
  }
  function message(choice,nonce,expires) {
    return ['GroupPacks browser notifications',origin,'Base Sepolia · 84532',choice.operation,
      choice.wallet,choice.campaign,digest(JSON.stringify(choice.subscription)),nonce,
      new Date(expires).toISOString()].join('\n');
  }

  async function apply(body) {
    const choice=normalize(body);
    if (typeof body.nonce!=='string'||body.nonce.length>40||typeof body.signature!=='string'||
        !/^0x[0-9a-f]{130}$/i.test(body.signature)) throw new RangeError('Provide the signed notification consent.');
    const challenge=query('SELECT expires FROM notice_challenge WHERE nonce=?').get(body.nonce);
    if (!challenge||challenge.expires<=now()) throw new RangeError('The consent challenge expired.');
    if (!await verify({address:choice.wallet,message:message(choice,body.nonce,challenge.expires),signature:body.signature}))
      throw new RangeError('The notification signature did not match the wallet.');
    const id=digest([choice.wallet,choice.campaign,choice.subscription.endpoint].join('|'));
    db.exec('BEGIN IMMEDIATE');
    try {
      if (query('DELETE FROM notice_challenge WHERE nonce=? AND expires>?').run(body.nonce,now()).changes!==1)
        throw new RangeError('The consent challenge was already used.');
      if (choice.operation==='subscribe') {
        query('INSERT OR REPLACE INTO notice_subscription VALUES (?,?,?,?)')
          .run(id,choice.wallet,choice.campaign,JSON.stringify(choice.subscription));
      } else query('DELETE FROM notice_subscription WHERE id=?').run(id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return {enabled:choice.operation==='subscribe'};
  }

  async function dispatch({read,validate}) {
    for (const row of query('SELECT * FROM notice_subscription').all()) {
      const status=await read(row.campaign,row.wallet);
      if (!status?.drawHash||!status.assigned) continue;
      const seconds=status.until-Math.floor(now()/1000);
      const kinds=['allocation',...(seconds>0&&seconds<=300&&!status.sold?['expiry']:[])];
      for (const kind of kinds) {
        const id=digest([row.id,status.drawHash,kind].join('|'));
        const lease=now()+30_000;
        const acquired=query(`INSERT INTO notice_outbox(id,lease) VALUES (?,?) ON CONFLICT(id)
          DO UPDATE SET lease=excluded.lease WHERE notice_outbox.accepted=0 AND notice_outbox.lease<=?`)
          .run(id,lease,now()).changes===1;
        if (!acquired||!query('SELECT id FROM notice_subscription WHERE id=?').get(row.id)) continue;
        if (validate&&!await validate(status)) continue;
        const payload={tag:id.slice(0,32),round:row.campaign,kind,until:status.until};
        try {
          await deliver(JSON.parse(row.subscription),payload,kind==='expiry'?Math.max(1,seconds):1800);
          query('UPDATE notice_outbox SET accepted=1 WHERE id=?').run(id);
        } catch (error) {
          if (error.statusCode===404||error.statusCode===410)
            query('DELETE FROM notice_subscription WHERE id=?').run(row.id);
        }
      }
    }
  }
  return {publicKey,challenge,apply,dispatch,close:()=>db.close()};
}

export function configuredNotices({origin}={}) {
  const {PACKS_NOTICES_DB:path,PACKS_VAPID_PUBLIC:publicKey,PACKS_VAPID_PRIVATE:privateKey,
    PACKS_VAPID_SUBJECT:subject,PACKS_NOTICES_ORIGIN:configuredOrigin}=process.env;
  if (!(path&&publicKey&&privateKey&&subject)) return null;
  return openNotices({path,publicKey,privateKey,subject,origin:configuredOrigin??origin});
}
