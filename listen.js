'use strict';
const tracks = Array.from(document.querySelectorAll('.track'));
const videos = Array.from(document.querySelectorAll('video'));
const byId = id => document.getElementById(id);
const notes = [byId('explain').textContent,
  'English captions guided the cast. Notice how the rain drops out while Aki and Ren speak.',
  'Studio heard Japanese without captions. Listen for the rain under the Hindi voices.'];
const lines = [
  [1.53,4.2,'Where did you put the station key?'],
  [4.70,7.64,'I put it inside the red box.'],
  [8,10.93,'The box was already empty.'],
  [11.63,15.8,'Hurry! The last train is leaving.']
];
let active=0, captions=true;
const movie=()=>videos[active];
const button=byId('play'), seek=byId('seek'), text=byId('subs');
function update() {
  const v=movie(), t=v.currentTime;
  byId('stamp').textContent='0:'+String(Math.floor(t)).padStart(2,'0');
  seek.value=t;
  const spoken=lines.find(([a,b])=>a<=t && t<b);
  text.hidden=!(captions && spoken);
  if(spoken) text.textContent=spoken[2];
  const paused=v.paused || v.ended;
  byId('start').hidden=!paused;
  button.setAttribute('aria-label',paused?'Play':'Pause');
  byId('glyph').setAttribute('d',paused?'M5 2L22 12 5 22Z':'M5 3H10V21H5Z M14 3H19V21H14Z');
}
function play() {
  const current=movie();
  if(current.ended)current.currentTime=0;
  current.play().catch(e=>{
    if(current!==movie()||e.name==='AbortError')return;
    byId('explain').textContent='Press play to resume. If playback is unavailable, open the demo video above.';
    update();
  });
}
function toggle(){if(movie().paused)play();else movie().pause()}
function choose(i){
  if(i===active)return;
  const last=movie(), keepPlaying=!last.paused, at=last.ended?0:last.currentTime;
  last.pause();
  active=i;
  tracks.forEach((b,j)=>b.setAttribute('aria-pressed',String(i===j)));
  videos.forEach((v,j)=>{v.hidden=j!==i});
  const next=movie();
  next.currentTime=at;
  byId('explain').textContent=notes[i];
  if(keepPlaying)play();
  update();
}
tracks.forEach((btn,i)=>btn.addEventListener('click',()=>choose(i)));
videos.forEach(v=>{
  v.addEventListener('click',toggle);
  for(const evt of ['timeupdate','play','pause','ended','seeked','loadedmetadata'])
    v.addEventListener(evt,()=>{if(v===movie())update()});
});
byId('cc').onclick=()=>{captions=!captions;byId('cc').setAttribute('aria-pressed',String(captions));update()};
byId('again').onclick=()=>{movie().currentTime=0;play()};
byId('start').onclick=button.onclick=toggle;
seek.oninput=()=>{movie().currentTime=Number(seek.value);update()};
window.addEventListener('pagehide',()=>videos.forEach(v=>v.pause()));
update();
