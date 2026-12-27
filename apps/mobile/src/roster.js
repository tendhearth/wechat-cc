// 正面上半「现在」(设计稿 2026-11-18-cc-two-sides-design.md §3–4):一个地方一行,点行筛说话,「›」打开那一件。只给配对设备。
var rPlaces=[],rStop=null,rSelected=null,cPlace=null
function rTime(p,now){
 if(p.progress?p.progress.state==='working':p.moving)return '现在'
 var at=p.progress?p.progress.at:p.updatedAt
 if(at==null)return ''
 if(now-at<36e5)return ago(at,now)
 return mobileTime(at,now)
}
function rLine(p){
 var l=(p.line||'').trim(),g=p.progress,o=g&&g.other,n=(p.alsoChanged||0)-(o?1:0)
 if(!l)return p.opensTopic?'还没有可核实的进展，打开话题看记录':l
 if(!p.waiting)l=g?g.summary+(p.opensTopic?' · '+l+'，'+g.next:'，'+g.next+' · '+l)+(o?'。'+o.line+'（'+o.summary+'）':''):p.status==='working'?(/…$/.test(l)?l:l+'…'):p.status==='failed'?l+'（没做成）':p.status==='stopped'?l+'（停了）':l
 return l+(n>0?'，另有 '+n+' 件也动过':'')
}
function rTarget(p){
 var w=p.waiting||{},t=p.progress&&p.progress.target
 if(p.opensTopic)return {kind:'topic',id:p.opensTopic}
 if(w.kind==='terminal'&&w.sessionId)return {kind:'terminal',id:w.sessionId}
 if(w.matterId)return {kind:'matter',id:w.matterId}
 if(w.sessionId)return {kind:'terminal',id:w.sessionId}
 if(t)return (t.kind==='matter'?p.matterIds:p.sessionIds).includes(t.id)?t:null
 return p.matterIds[0]?{kind:'matter',id:p.matterIds[0]}:p.sessionIds[0]?{kind:'terminal',id:p.sessionIds[0]}:null
}
function renderPlacesStrip(places,o){
 var stale=!!o.stale
 return (stale?'<small role="status">家里的电脑暂时连不上，下面是上一次的样子</small>':'')+places.map(function(p){
  var on=p.key===o.selected,w=!!p.waiting&&!stale,l=rLine(p),k=esc(p.key)
  return '<div class="place'+(w?' waiting':'')+(p.unseen?' unseen':'')+(p.moving?' moving':'')+(p.progress?' progress':'')+(on?' selected':'')+'"><button type="button" data-place="'+k+'" aria-pressed="'+on+'" aria-label="'+esc(p.name+(w?'，在等你':'')+(l?'，'+l:''))+'"><i></i><b>'+esc(p.name)+'</b><span>'+esc(l)+'</span><small>'+esc(rTime(p,o.now||Date.now()))+'</small></button>'+(!stale&&rTarget(p)?'<button type="button" data-place-open="'+k+'" aria-label="打开 '+esc(p.name)+' 那一件">›</button>':'')+'</div>'
 }).join('')
}
function cInPlace(m){return !cPlace||cPlace.messageIds.indexOf(m.id)>=0||!!m.matterId&&cPlace.matterIds.indexOf(m.matterId)>=0}
function cRefInPlace(r){return !cPlace||cPlace.matterIds.indexOf(r.id)>=0||!!r.originMessageId&&cPlace.messageIds.indexOf(r.originMessageId)>=0}
function startRoster(opts){
 if(!opts.isDevice)return function(){}
 var root=document.getElementById('roster-strip'),etag=null,timer=null,stopped=false,busy=false,stale=false,mark=''
 function draw(){root.innerHTML=renderPlacesStrip(rPlaces,{selected:rSelected,stale:stale});root.hidden=!rPlaces.length&&!stale}
 function clear(){stopped=true;clearTimeout(timer);root.hidden=true;rPlaces=[];rSelected=null;opts.onSelect(null);root.replaceChildren();document.removeEventListener('visibilitychange',visible)}
 function live(){return !stopped&&isDevice}
 function seen(p){var m=p.key+p.updatedAt;if(m!==mark){mark=m;/* link-scan: device-only */ api('/v1/places/seen',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({key:p.key})}).catch(function(){mark=''})}}
 root.addEventListener('click',function(ev){
  // @ts-expect-error 点在按钮里的字上:target 是元素
  var b=ev.target.closest('button'),key=b&&(b.dataset.place||b.dataset.placeOpen),p=key&&rPlaces.find(function(x){return x.key===key});if(!p)return
  if(b.dataset.placeOpen){var t=rTarget(p);if(!stale&&t){seen(p);opts.onOpen(t)}return}
  rSelected=rSelected===p.key?null:p.key;draw();opts.onSelect(rSelected?p:null);if(rSelected)seen(p)
 })
 async function poll(){
  if(!live()){clear();return}if(document.hidden||busy)return;busy=true
  try{
   var r=await opts.call(etag);if(!live())return
   if(r.status===401){onUnauthorized(T);clear();return}
   if(r.status===304){if(stale){stale=false;draw()}return}
   if(r.status!==200)throw Error('unavailable')
   var b=await r.json();if(!live())return
   rPlaces=b.places;etag=r.headers&&r.headers.get('etag');stale=false
   var cur=rSelected&&rPlaces.find(function(x){return x.key===rSelected})
   if(rSelected&&!cur)rSelected=null;opts.onSelect(cur||null);draw();if(cur)seen(cur)
  }catch(e){if(live()){stale=true;draw()}}
  finally{busy=false;if(live()&&!document.hidden)timer=setTimeout(poll,5000)}
 }
 function visible(){clearTimeout(timer);if(!document.hidden)poll()}
 document.addEventListener('visibilitychange',visible);poll();return clear
}
function rOpen(t){if(t.kind==='topic')return tOpen(t.id);mRosterTarget=t.kind==='terminal'?{agents:[],terminal:{sessionId:t.id}}:null;openMatter(t.kind==='terminal'?'terminal:'+t.id:t.id)}
function rSelect(p){var sig=function(x){return x?x.key+JSON.stringify([x.matterIds,x.messageIds]):''};if(sig(p)===sig(cPlace))return;cPlace=p;if(typeof cRender==='function')cRender()}
function rStart(){if(!isDevice||rStop)return;rStop=startRoster({isDevice:true,call:function(etag){return /* link-scan: device-only */ api('/v1/places',{headers:etag?{'If-None-Match':etag}:{}})},onOpen:rOpen,onSelect:rSelect})}
rStart()
