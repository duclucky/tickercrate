import assert from 'node:assert/strict';
import { createECDH } from 'node:crypto';
import { test } from 'node:test';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { openNotices } from '../src/notices.mjs';

test('wallet consent binds one browser and one edition, and sends at most one alert per draw state', async ()=>{
  const account=privateKeyToAccount(generatePrivateKey());
  const keys=generateVAPIDKeys(), receiver=createECDH('prime256v1');
  const endpoint='https://fcm.googleapis.com/fcm/send/group-packs-test';
  const subscription={endpoint,keys:{auth:Buffer.alloc(16).toString('base64url'),
    p256dh:receiver.generateKeys().toString('base64url')}};
  const campaign='0x0000000000000000000000000000000000000001';
  const body={wallet:account.address,campaign,operation:'subscribe',subscription};
  const received=[];
  let time=1_000_000;
  const notices=openNotices({path:':memory:',origin:'http://127.0.0.1',...keys,subject:'mailto:fixture@example.com',
    now:()=>time,send:async (sub,payload,ttl)=>{
      const request=generateRequestDetails(sub,JSON.stringify(payload),{TTL:ttl,topic:payload.tag,
        vapidDetails:{...keys,subject:'mailto:fixture@example.com'}});
      assert(request.body.length>0);
      received.push(payload);
    }});
  try {
    const {nonce,message}=notices.challenge(body);
    const signed={...body,nonce,signature:await account.signMessage({message})};
    assert.throws(()=>notices.challenge({...body,subscription:{...subscription,endpoint:'https://127.0.0.1'}}),/unsupported/);
    await assert.rejects(notices.apply({...signed,campaign:'0x0000000000000000000000000000000000000002'}),/signature/);
    assert.deepEqual(await notices.apply(signed),{enabled:true});
    await assert.rejects(notices.apply(signed),/expired/);
    const read=async()=>({drawHash:'one',until:1400,assigned:true,sold:false});
    await Promise.all([notices.dispatch({read}),notices.dispatch({read})]);
    assert.deepEqual(received.map(item=>item.kind),['allocation']);
    time+=150_000;
    await notices.dispatch({read:async()=>({...await read(),sold:true})});
    assert.deepEqual(received.map(item=>item.kind),['allocation']);
    await notices.dispatch({read});
    await notices.dispatch({read});
    assert.deepEqual(received.map(item=>item.kind),['allocation','expiry']);
    const remove={...body,operation:'revoke'};
    const revoke=notices.challenge(remove);
    assert.deepEqual(await notices.apply({...remove,nonce:revoke.nonce,
      signature:await account.signMessage({message:revoke.message})}),{enabled:false});
    await notices.dispatch({read:async()=>({...await read(),drawHash:'another'})});
    assert.equal(received.length,2);
  } finally { notices.close(); }
});
