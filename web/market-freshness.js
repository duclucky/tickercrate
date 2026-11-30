export const refreshMarketMessage='Live data is unavailable. Wait for the market to refresh.';

export function mountMarketFreshness(notice,updateControls) {
  let recentBlock, stale=false;
  function setStale(value) {
    if (stale===value) return;
    stale=value;
    notice.hidden=!stale;
    notice.textContent=stale?refreshMarketMessage+' Showing the last confirmed block '+recentBlock+'.':'';
    updateControls();
  }
  return {
    get stale() { return stale; },
    confirm(block) {
      recentBlock=block;
      setStale(false);
    },
    fail() {
      if (recentBlock!==undefined) setStale(true);
    },
  };
}
