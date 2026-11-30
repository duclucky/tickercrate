import { zeroHash } from 'viem';
import { money } from './economics.mjs';

export function serializeCommitTerms([termsHash,bid,core]) {
  if (termsHash===zeroHash) return null;
  return {termsHash,minimumBuyback:money(bid),minimumBuybackRaw:String(bid),
    minimumHoldings:core.map(({token,amount})=>({token,amountRaw:String(amount)})),
  };
}

export function confirmedTermsHash(terms,expectedHash) {
  if (!terms) throw new RangeError('Confirmed terms are unavailable for this round.');
  if (expectedHash!==undefined) {
    if (typeof expectedHash!=='string'||!/^0x[a-f\d]{64}$/i.test(expectedHash))
      throw new RangeError('Provide the confirmed round terms hash.');
    if (terms.termsHash.toLowerCase()!==expectedHash.toLowerCase())
      throw new RangeError('The round terms changed. Refresh the pack and try again.');
  }
  return terms.termsHash;
}
