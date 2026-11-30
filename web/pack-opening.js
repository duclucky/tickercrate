const wrapperFragments=[
  ['0 0,48% 0,51% 43%','33% 14%',-98,-75,-64],
  ['0 0,51% 43%,0 48%','17% 30%',-128,-31,-94],
  ['48% 0,100% 0,51% 43%','66% 14%',56,-113,52],
  ['100% 0,100% 52%,51% 43%','84% 32%',124,-59,83],
  ['0 48%,51% 43%,0 100%','17% 64%',-122,29,-76],
  ['51% 43%,46% 100%,0 100%','32% 81%',-74,74,-112],
  ['51% 43%,100% 52%,100% 100%','84% 65%',124,33,101],
  ['51% 43%,100% 100%,46% 100%','66% 81%',69,76,124],
];
const foilScatter=[[-112,53,-100],[-89,-32,124],[-64,104,155],[-41,-45,-68],[-18,119,-154],
  [42,-48,110],[69,101,160],[91,-22,185],[115,54,-130],[106,16,90]];
const revealScatter=[[-123,-13,-12],[-105,-48,18],[-93,46,-35],[-52,-68,36],[-38,67,31],
  [48,-65,40],[64,62,-30],[102,-35,-19],[109,47,24],[129,3,6]];

export function mountPackOpening(host) {
  const copy=document.createElement('div');
  copy.className='pack-opening-copy';
  const headline=document.createElement('strong');
  const detail=document.createElement('p');
  const announcement=document.createElement('div');
  announcement.setAttribute('role','status');
  announcement.append(headline,detail);
  const replay=document.createElement('button');
  replay.type='button';
  replay.className='pack-replay';
  replay.innerHTML='<span aria-hidden="true">↻</span> Replay opening';
  copy.append(announcement,replay);
  host.append(copy);

  let key, phase, assets, artwork;

  function draw(play,firstReveal=false) {
    const stage=document.createElement('div');
    stage.className='pack-artwork';
    stage.setAttribute('aria-hidden','true');
    if (assets) stage.dataset.opened='';
    if (play) stage.dataset.play='';
    if (firstReveal) stage.dataset.firstReveal='';
    if (play&&!firstReveal) stage.dataset.manualReplay='';
    stage.innerHTML='<span class="pack-halo"></span><span class="pack-prism"></span><span class="pack-floor"></span>'+
      '<span class="pack-wave pack-wave-tear"></span><span class="pack-wave pack-wave-reveal"></span><span class="pack-seam"></span>'+
      '<span class="pack-sleeve"><span class="pack-pull-tab"></span><span class="pack-foil">'+
      '<span class="pack-brand"><span class="mark"></span><strong>TickerCrate</strong></span></span></span>'+
      '<span class="pack-card"><span class="pack-card-side pack-card-back"><span class="mark"></span></span>'+
      '<span class="pack-card-side pack-card-face"><span class="pack-card-kind"></span><span class="pack-card-id"></span>'+
      '<span class="pack-card-units"></span></span></span>';
    if (assets) {
      const isBasket=assets.length>1;
      if (isBasket) stage.dataset.basket='';
      stage.querySelector('.pack-card-kind').textContent=isBasket?'Stock basket':'Stock position';
      stage.querySelector('.pack-card-id').textContent=isBasket?assets.map(asset=>asset.symbol).join(' + '):assets[0].symbol;
      stage.querySelector('.pack-card-units').textContent=isBasket?assets.length+' assets':assets[0].quantity+' units';
    }
    if (play) {
      const sleeve=stage.querySelector('.pack-sleeve');
      const fragments=document.createElement('span');
      fragments.className='pack-breakup';
      for (const [shape,pivot,x,y,angle] of wrapperFragments) {
        const fragment=document.createElement('span');
        fragment.className='pack-wrapper-fragment';
        fragment.style.clipPath='polygon('+shape+')';
        fragment.style.transformOrigin=pivot;
        fragment.style.setProperty('--x',x+'px');
        fragment.style.setProperty('--y',y+'px');
        fragment.style.setProperty('--turn',angle+'deg');
        fragment.append(...Array.from(sleeve.children,layer=>layer.cloneNode(true)));
        fragments.append(fragment);
      }
      stage.append(fragments);
      for (const [variant,paths] of [['foil',foilScatter],['light',revealScatter]]) {
        const burst=document.createElement('span');
        burst.className='pack-burst pack-burst-'+variant;
        for (const [index,[x,y,angle]] of paths.entries()) {
          const piece=document.createElement('i');
          piece.style.setProperty('--x',x+'px');
          piece.style.setProperty('--y',y+'px');
          piece.style.setProperty('--turn',angle+'deg');
          piece.style.setProperty('--delay',(index%4)*25+'ms');
          burst.append(piece);
        }
        stage.append(burst);
      }
    }
    if (artwork) artwork.replaceWith(stage);
    else host.prepend(stage);
    artwork=stage;
  }
  replay.addEventListener('click',()=>draw(true));

  return {
    update(nextKey,{waiting,assigned}={}) {
      if (!waiting&&!assigned) {
        host.hidden=true;
        key=phase=undefined;
        assets=undefined;
        return;
      }
      const nextPhase=assigned?'opened':waiting;
      const message=assigned?assigned.map(asset=>asset.quantity+' '+asset.symbol).join(' + '):waiting;
      if (nextKey===key&&nextPhase===phase&&detail.textContent===message) return;
      const liveReveal=nextKey===key&&!!assigned&&phase!=='opened';
      key=nextKey;
      phase=nextPhase;
      assets=assigned;
      host.hidden=false;
      replay.hidden=!assigned;
      headline.textContent=assigned?'Pack opened':'Pack sealed';
      detail.textContent=message;
      draw(liveReveal,liveReveal);
    },
  };
}
