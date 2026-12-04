// Side-profile calico cat (16x16 pixel art; walk 2-frame + crouch/air/fall jump poses, plus front-facing grooming poses and a back-turned tail-swaying pose it sometimes stops for); detailed character design remains undecided.
const cat = document.querySelector('#walking-cat');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const metricsContext = document.createElement('canvas').getContext('2d');
const selectors = '.logo-caption, .category a, .category .sub, #breadcrumbs, .site-content a, .site-content p, #result-title, .picks h2';
let platforms=[], from=null, target=null, state='hidden', started=0, duration=0, animation=0, dirty=true, x=0, y=0, walkEnd=0, step=0, stepAt=0, pose='', landedAt=-1, landedFlip=1, groomFlip=1, groomKind='';
const random=(min,max)=>min+Math.random()*(max-min);
function measure() {
  const found=[];
  for(const el of document.querySelectorAll(selectors)) {
    if(!el.getClientRects().length || !el.textContent.trim() || el.closest('.pick-idle')) continue; // 不可視のピックアップ（#297）は足場にしない
    const range=document.createRange(); range.selectNodeContents(el);
    metricsContext.font=getComputedStyle(el).font;
    const m=metricsContext.measureText(el.textContent.trim());
    const offset=Math.max(0,Math.min(4,(m.fontBoundingBoxAscent||m.actualBoundingBoxAscent)-m.actualBoundingBoxAscent));
    for(const r of range.getClientRects()) {
      if(r.width<14 || r.height<3 || r.top<24 || r.top>innerHeight-10 || r.right<20 || r.left>innerWidth-20) continue;
      found.push({x:Math.max(10,Math.min(innerWidth-10,r.left+Math.min(r.width/2,40))),y:r.top+offset,width:r.width});
    }
  }
  platforms=found; dirty=false;
}
function phase(next,now,ms) { state=next; started=now; duration=ms; cat.dataset.phase=next; }
function reset() {
  dirty=true;
  if(state!=='hidden' && state!=='retire' && state!=='dormant') phase('retire',performance.now(),300);
  start();
}
function chooseTarget() {
  const choices=platforms.filter(p=>p!==from && Math.abs(p.y-from.y)>4 && Math.abs(p.y-from.y)<110 && Math.abs(p.x-from.x)<120);
  return choices.length ? choices[Math.floor(Math.random()*choices.length)] : null;
}
function draw(opacity=1) {
  cat.removeAttribute('hidden'); cat.style.opacity=String(opacity);
  if(cat.dataset.pose!==pose) cat.dataset.pose=pose;
  const bob=state==='walk' && step===1 ? -1 : 0; // lift 1px on the alternate leg frame
  const sink=pose==='crouch' ? 1 : 0; // crouch sits 1px lower against the platform
  const flip=state==='groom' ? groomFlip : target ? (target.x>=from.x ? -1 : 1) : ((state==='retire' && landedAt>0 && started-landedAt<150) || (state==='wait' && pose==='crouch') ? landedFlip : 1); // sprite faces left unflipped; flip follows the from.x -> target.x direction, landing crouch and a retire interrupting it keep landedFlip, grooming mirrors at random
  cat.style.transform=`translate(${Math.round(x-10)}px, ${Math.floor(y-21)+bob+sink}px) scaleX(${flip})`;
}
function loop(now) {
  animation=0;
  if(document.hidden || motion.matches) { cat.setAttribute('hidden',''); state='hidden'; dirty=true; return; }
  if(state==='retire') {
    pose='';
    const t=Math.min(1,(now-started)/duration); draw(1-t);
    if(t>=1) { cat.setAttribute('hidden',''); phase('dormant',now,500); from=null; target=null; }
  } else if(state==='dormant') {
    if(now-started>=duration) state='hidden';
  } else if(state==='hidden') {
    if(dirty) measure();
    const viable=platforms.filter(p=>platforms.some(q=>q!==p && Math.abs(q.y-p.y)>4 && Math.abs(q.y-p.y)<110 && Math.abs(q.x-p.x)<120));
    if(viable.length) { from=viable[Math.floor(Math.random()*viable.length)]; x=from.x; y=from.y; phase('appear',now,300); draw(0); }
  } else if(state==='appear') {
    pose='';
    const t=Math.min(1,(now-started)/duration); draw(t);
    if(t>=1) phase('wait',now,random(300,1100));
  } else if(state==='wait') {
    pose=(landedAt>0 && now-landedAt<150) ? 'crouch' : ''; // brief landing crouch right after a jump
    draw();
    if(now-started>=duration) {
      if(Math.random()<0.25) { // sometimes it stops to groom itself, front-facing, before wandering on
        const roll=Math.random(); groomKind=roll<0.28 ? 'sniff' : roll<0.78 ? 'wash' : 'back'; groomFlip=Math.random()<0.5 ? -1 : 1; pose='groom-sit';
        phase('groom',now,groomKind==='sniff' ? random(2400,3200) : random(2800,3600));
      } else {
        target=chooseTarget();
        if(!target) phase('retire',now,300);
        else { const direction=target.x<x?-1:1; walkEnd=x+Math.min(random(3,10),from.width/4)*direction; step=0; stepAt=now; cat.dataset.step='0'; phase('walk',now,random(400,1000)); }
      }
    }
  } else if(state==='groom') {
    const e=now-started;
    if(groomKind==='wash') pose=e<450||e>duration-300 ? 'groom-sit' : (Math.floor((e-450)/380)%2 ? 'groom-wash2' : 'groom-wash'); // paw rubs the cheek back and forth
    else if(groomKind==='back') pose=e<450||e>duration-300 ? 'groom-sit' : (Math.floor((e-450)/550)%2 ? 'groom-back2' : 'groom-back'); // turns its back to you, tail swaying side to side
    else pose=e<450||e>duration-400 ? 'groom-sit' : 'groom-sniff'; // hind leg held up beside the face
    draw();
    if(e>=duration) { pose=''; phase('wait',now,random(300,1100)); }
  } else if(state==='walk') {
    pose='';
    const t=Math.min(1,(now-started)/duration); x=from.x+(walkEnd-from.x)*t; y=from.y; cat.dataset.platformTop=String(from.y);
    if(now-stepAt>=140) { step^=1; stepAt=now; cat.dataset.step=String(step); }
    draw();
    if(t>=1) { step=0; cat.dataset.step='0'; phase('jump',now,random(1000,1400)); }
  } else if(state==='jump') {
    const t=Math.min(1,(now-started)/duration);
    if(t<0.14) { pose='crouch'; x=walkEnd; y=from.y; } // anticipation: crouch in place before takeoff
    else {
      const u=(t-0.14)/0.86;
      pose=u<0.55 ? 'air' : 'fall'; // legs tucked while rising, reaching down while falling
      x=walkEnd+(target.x-walkEnd)*u; y=from.y+(target.y-from.y)*u-Math.sin(Math.PI*u)*randomArc;
    }
    draw();
    if(t>=1) { landedFlip=target.x>=from.x ? -1 : 1; from=target; target=null; x=from.x; y=from.y; landedAt=now; pose='crouch'; phase('wait',now,random(300,1100)); randomArc=random(26,44); }
  }
  animation=requestAnimationFrame(loop);
}
let randomArc=random(26,44);
function start() { if(!animation && !document.hidden && !motion.matches) animation=requestAnimationFrame(loop); else if(motion.matches) cat.setAttribute('hidden',''); }
window.addEventListener('scroll',reset,{passive:true}); window.addEventListener('resize',reset);
document.addEventListener('visibilitychange',()=>{reset();if(!document.hidden)start();});
motion.addEventListener('change',()=>{reset();start();});
new MutationObserver(reset).observe(document.querySelector('main'),{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['hidden']});
start();
