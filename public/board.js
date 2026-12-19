const STATUSES = window.__BOOT__.statuses;
const boardTitle = document.title;
let rev = -1, SPAWNING = new Set(), lastSpawnKey = "", LIVE = {};
let repaint = false, pendingEdits = 0, writes = Promise.resolve();
const search=document.getElementById('search');
let filter='all', cards=new Map();
const dateLabel=new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});

// All three board endpoints return snapshots. Alerts must still update when
// a field is in use, but replacing the cards would destroy the active editor.
function syncBoard(d){
  if(!d.board || d.rev<rev) return;
  var key=(d.spawning||[]).join(',')+'|'+JSON.stringify(d.live||{});
  // omp names a transcript in place, without writing a board event.
  const changed=d.board.tasks.some(t=>{
    if(!t.session) return false;
    const prev=cards.get(t.id);
    return !prev || prev.title!==t.title || prev.project!==t.project || prev.preview!==t.preview ||
      Math.floor(prev.activity/60000)!==Math.floor(t.activity/60000);
  });
  if(d.rev!==rev || key!==lastSpawnKey || changed){
    rev=d.rev; lastSpawnKey=key;
    SPAWNING=new Set(d.spawning||[]); LIVE=d.live||{};
    checkWaits(d.board.tasks);
    repaint=true;
  }
  if(!repaint || pendingEdits || drag || document.querySelector('[data-unsaved], [data-id] :is(input,textarea,select,[contenteditable]):focus')) return;
  paint(d.board);
  repaint=false;
}

async function post(edits){
  pendingEdits++;
  // Keep successive blurs in submission order, even over a slow tunnel.
  var request=writes.then(async function(){
    const r=await fetch('/api/edit',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({edits})});
    const d=await r.json();
    if(!r.ok || !d.ok || d.applied!==edits.length) throw new Error(d.error||'Not all edits were saved');
    return d;
  });
  writes=request.then(function(){ return true; },function(){ repaint=true; return false; });
  try{ var d=await request; }
  catch(e){ alert('Could not save: '+e.message); return false; }
  finally{ pendingEdits--; }
  syncBoard(d);
  return true;
}
function edit(e){ return post([e]); }
function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];}); }
function isSess(t){ return !!t.session || !!LIVE[t.id] || t.status==='doing' || SPAWNING.has(t.id) || (t.artifacts&&t.artifacts.length>0); }
// omp accepts an id prefix for --resume; ids are UUIDv7, whose first 12 hex
// digits are the creation time in ms, so 13 chars (with the dash) stay unique.
function resumeId(t){ var m=String(t.session||'').match(/_([0-9a-f]{8}-[0-9a-f]{4})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i); return m?m[1]:''; }
function stSel(t){ return '<select class="st st-'+t.status+'" title="status">'+STATUSES.map(function(s){return '<option '+(s===t.status?'selected':'')+' value="'+s+'">'+s+'</option>';}).join('')+'</select>'; }
function prioSel(t){ return '<select class="prio" title="priority">'+[0,1,2,3].map(function(p){return '<option '+(p===t.priority?'selected':'')+' value="'+p+'">p'+p+'</option>';}).join('')+'</select>'; }

function openLink(id, label){
  return '<a class="open" href="/task/'+esc(id)+'" data-open="'+esc(id)+'" title="Open session · Cmd/Ctrl-click for a new tab">'+label+'</a>';
}

function sessCard(t){
  const run=SPAWNING.has(t.id), intr=t.interrupted&&!run, wt=WAIT[t.waiting];
  const resume=resumeId(t), date=new Date(t.activity||t.updated);
  const preview=wt?.urgent && t.waitText || t.notes || t.preview;
  return '<article class="card'+(run?' running':'')+(intr?' intr':'')+(wt?.urgent?' waitq':'')+'" data-id="'+esc(t.id)+'">'
    + '<div class="ctop"><span class="grip" title="Drag to reorder">&#10303;</span>'
    + '<span class="project" title="'+esc(t.project)+'">'+esc(t.project||'Session')+'</span>'
    + '<time title="'+esc(date.toLocaleString())+'">'+(Number.isFinite(+date)?esc(dateLabel.format(date)):'')+'</time></div>'
    + '<div class="title" contenteditable="plaintext-only" title="Click to rename">'+esc(t.title||'Untitled session')+'</div>'
    + (preview?'<div class="preview">'+esc(preview)+'</div>':'')
    + '<div class="signals">'+stSel(t)
    + (run?'<span class="spin">Running</span>':'')
    + (intr?'<span class="ibadge">Interrupted</span>':'')
    + (LIVE[t.id]?'<span class="tbadge" title="Reviews go to this terminal">In terminal</span>':'')
    + (wt?'<span class="wbadge w-'+t.waiting+'" title="'+esc(t.waitText)+'">'+wt.label+'</span>':'')
    + (t.artifacts?.length?'<span class="attachments">'+t.artifacts.length+' files</span>':'')+'</div>'
    + '<div class="cfoot">'+openLink(t.id,'Open')
    + (!run&&!LIVE[t.id]?'<button class="b res run">Resume</button>':'')
    + (resume?'<button class="ridc" data-cmd="omp --resume '+resume+'" title="Copy omp --resume '+resume+'">Copy resume</button>':'')
    + '<button class="icon more" title="Details" aria-label="Details" aria-expanded="false">&hellip;</button></div>'
    + '<div class="exp"><div class="sub">'+esc(t.session||t.id)+'</div>'
    + '<label class="fl">Priority '+prioSel(t)+'</label>'
    + '<input class="own" value="'+esc(t.owner)+'" placeholder="Owner">'
    + '<textarea class="notes" placeholder="Notes">'+esc(t.notes)+'</textarea>'
    + '<button class="icon drop">Drop session</button></div>'
    + '</article>';
}
function roadItem(t){
  return '<div class="ritem p'+t.priority+'" data-id="'+esc(t.id)+'">'
    + '<span class="grip" title="drag to reorder">&#10303;</span><span class="pchip p'+t.priority+'">p'+t.priority+'</span>'
    + '<div class="rbody">'
      + '<div class="title" contenteditable="plaintext-only" title="click to rename">'+esc(t.title)+'</div>'
      + '<div class="ractions">'
        + '<button class="b go run">&#9654; start session</button>'
        + openLink(t.id,'Open')
        + '<button class="b more">notes</button>'
        + '<span class="sp"></span>'+stSel(t)
        + '<button class="icon drop" title="drop">&#215;</button></div>'
      + '<div class="exp"><label class="fl">priority '+prioSel(t)+'</label><textarea class="notes" placeholder="notes">'+esc(t.notes)+'</textarea></div>'
    + '</div></div>';
}
function doneRow(t){
  var arc=!!t.archived && t.status==='done';
  return '<div class="drow" data-id="'+esc(t.id)+'"><span class="pill st-'+(arc?'archived':t.status)+'"'+(arc?' title="auto-archived '+esc(t.archived)+'"':'')+'>'+(arc?'archived':t.status)+'</span>'
    + '<span class="title" contenteditable="plaintext-only">'+esc(t.title)+'</span>'
    + '<a class="restore" title="reopen task" data-status="'+(arc?'doing':'todo')+'">restore</a>'
    + openLink(t.id,'open')
    + (t.status==='dropped'?'':'<button class="icon drop" title="drop">&#215;</button>')+'</div>';
}
function setNum(id,n){ var e=document.getElementById(id); if(e) e.textContent=n; }

function filterSessions(){
  const query=search.value.trim().toLowerCase();
  let shown=0;
  document.querySelectorAll('#sesswrap .card').forEach(el=>{
    const t=cards.get(el.dataset.id);
    const matches=filter==='all' || (filter==='waiting' && WAIT[t.waiting]) ||
      (filter==='live' && LIVE[t.id]) || (filter==='running' && SPAWNING.has(t.id));
    el.hidden=!matches || (!!query && ![t.title,t.preview,t.project,t.session,t.id,t.notes].some(v=>v && v.toLowerCase().includes(query)));
    if(!el.hidden) shown++;
  });
  const empty=document.getElementById('no-results');
  if(empty) empty.hidden=shown>0;
  if(kid && document.querySelector('.card[hidden].kfoc')) { kid=null; applyKfoc(); }
}
search.addEventListener('input',filterSessions);
document.querySelector('.filters').addEventListener('click',e=>{
  const btn=e.target.closest('[data-filter]');
  if(!btn) return;
  filter=btn.dataset.filter;
  document.querySelectorAll('[data-filter]').forEach(b=>b.setAttribute('aria-pressed',String(b===btn)));
  filterSessions();
});

function paint(board){
  var tasks=board.tasks;
  cards=new Map(tasks.map(t=>[t.id,t]));
  var expanded=document.querySelectorAll('.open-exp[data-id]');
  var live=tasks.filter(function(t){return t.status!=='done'&&t.status!=='dropped';});
  var done=tasks.filter(function(t){return t.status==='done'||t.status==='dropped';});
  var sessions=live.filter(isSess);
  var road=live.filter(function(t){return !isSess(t);});
  sessions.sort((a,b)=>byRank(a,b) || Number(!!WAIT[b.waiting]?.urgent)-Number(!!WAIT[a.waiting]?.urgent) ||
    Number(SPAWNING.has(b.id))-Number(SPAWNING.has(a.id)) || (b.activity||Date.parse(b.updated))-(a.activity||Date.parse(a.updated)));
  road.sort(function(a,b){ return byRank(a,b) || (a.priority-b.priority) || (a.order-b.order); });
  done.sort(function(a,b){ return (b.updated<a.updated?-1:b.updated>a.updated?1:0); });

  var running=sessions.filter(function(t){return SPAWNING.has(t.id);}).length;
  setNum('h-run',running); setNum('h-sess',sessions.length);
  setNum('h-live',sessions.filter(t=>LIVE[t.id]).length);
  setNum('h-wait',sessions.filter(t=>WAIT[t.waiting]).length);
  setNum('sesscount',sessions.length); setNum('roadcount',road.length);

  document.getElementById('sesswrap').innerHTML = sessions.length
    ? sessions.map(sessCard).join('')+'<div class="muted" id="no-results" hidden>No sessions match. Try a different filter or search.</div>'
    : '<div class="muted">No active sessions. Open a new omp session or start a roadmap item below.</div>';
  document.getElementById('roadwrap').innerHTML = road.map(roadItem).join('');
  document.getElementById('roadempty').hidden = road.length!==0;
  document.getElementById('donewrap').innerHTML = done.map(doneRow).join('');
  document.getElementById('donebox').hidden = done.length===0;
  document.querySelector('#donebox>summary').textContent='Done / dropped / archived ('+done.length+')';
  document.getElementById('empty').hidden = tasks.length!==0;
  expanded.forEach(function(old){
    var card=document.querySelector('[data-id="'+CSS.escape(old.dataset.id)+'"]');
    if(card){ card.classList.add('open-exp'); card.querySelector('.more')?.setAttribute('aria-expanded','true'); }
  });
  applyKfoc();
  filterSessions();
  if(panes.childElementCount) syncWorkspace();
}

/* ---- waiting-on-you alerts ----
   The omp hook writes `waiting` (approval | question | idle) + waitText +
   waitSince on the session's card. Each new wait raises an in-page toast and,
   if permitted, a desktop notification; clicking either opens that card.
   Approvals/questions stay up until answered or dismissed; turn-finished
   toasts fade. Waits already pending at page load only re-alert if they are
   approvals/questions under an hour old. Answering still happens in the
   terminal: the board can show the prompt but cannot press enter for you. */
var WAIT={ approval:{icon:'&#9888;', label:'needs approval', urgent:true},
           question:{icon:'&#10067;', label:'has a question', urgent:true},
           idle:{icon:'&#9998;', label:'your turn', urgent:false} };
var seenWait=new Set(), firstWaitPass=true, notifications=new Map();
function aPref(k, dflt){ try{ var v=localStorage.getItem('tb_alert_'+k); return v==null?dflt:v==='1'; }catch(_){ return dflt; } }
function setAPref(k, v){ try{ localStorage.setItem('tb_alert_'+k, v?'1':'0'); }catch(_){} syncPrefs(); }
function canNotify(){ return typeof Notification!=='undefined' && Notification.permission==='granted' && aPref('desk', true); }
function paintAlertBtns(){
  var n=document.getElementById('notifbtn'), i=document.getElementById('idlebtn');
  if(n) n.textContent='Desktop alerts: '+(typeof Notification==='undefined'?'unavailable':Notification.permission==='denied'?'blocked':canNotify()?'on':'off');
  if(i) i.textContent='Turn alerts: '+(aPref('idle', true)?'on':'off');
}
document.getElementById('notifbtn').onclick=async function(){
  if(typeof Notification==='undefined') return;
  if(Notification.permission==='default'){ try{ await Notification.requestPermission(); }catch(_){} setAPref('desk', true); return; }
  if(Notification.permission==='granted') setAPref('desk', !aPref('desk', true));
};
document.getElementById('idlebtn').onclick=function(){ setAPref('idle', !aPref('idle', true)); };
function syncPrefs(){
  paintAlertBtns();
  var idle=aPref('idle',true);
  if(!idle) document.querySelectorAll('#toasts .w-idle').forEach(function(el){ el.remove(); });
  var desk=canNotify();
  notifications.forEach(function(entry,key){ if(!desk || (!idle && !entry.urgent)) closeNotification(key); });
}
window.addEventListener('storage',function(e){
  if(!e.key || e.key.startsWith('tb_alert_')) syncPrefs();
  if(e.key && e.key.startsWith('tb_wd_') && e.newValue==='1') clearAlert(e.key.slice(6));
});
window.addEventListener('focus',syncPrefs);
paintAlertBtns();
function dismissed(key){ try{ return localStorage.getItem('tb_wd_'+key)==='1'; }catch(_){ return false; } }
function closeNotification(key){
  var entry=notifications.get(key);
  if(entry){ notifications.delete(key); entry.notice.close(); }
}
function clearAlert(key){
  closeNotification(key);
  var el=document.querySelector('#toasts .toast[data-key="'+CSS.escape(key)+'"]');
  if(el) el.remove();
}
function dismiss(key){ try{ localStorage.setItem('tb_wd_'+key,'1'); }catch(_){} clearAlert(key); }
function toast(t, key){
  var w=WAIT[t.waiting], el=document.createElement('div');
  el.className='toast w-'+t.waiting; el.dataset.key=key; el.dataset.task=t.id;
  el.innerHTML='<span class="tic">'+w.icon+'</span><div class="tbd"><div class="tt">'+esc(t.title||t.id)+'</div><div class="tx">'+w.label+(t.waitText?' &middot; '+esc(t.waitText):'')+'</div></div><button class="tcl" title="dismiss">&#215;</button>';
  document.getElementById('toasts').appendChild(el);
  if(!w.urgent) setTimeout(function(){ if(el.parentNode) el.remove(); }, 12000);
}
function sysNotify(t, key){
  if(!canNotify() || (document.hasFocus() && !document.hidden)) return;
  try{
    var w=WAIT[t.waiting];
    var n=new Notification((t.title||t.id)+' '+w.label, { body:t.waitText||'', tag:key, requireInteraction:!!w.urgent });
    notifications.set(key,{notice:n,urgent:w.urgent});
    n.onclose=function(){ notifications.delete(key); };
    n.onclick=function(){ window.focus(); if(openOverlay(t.id)) dismiss(key); };
  }catch(_){}
}
function checkWaits(tasks){
  var live=new Set(), urgent=0;
  tasks.forEach(function(t){
    if(!WAIT[t.waiting] || t.status==='done' || t.status==='dropped') return;
    var key=t.id+'|'+(t.waitSince||''); live.add(key);
    if(WAIT[t.waiting].urgent) urgent++;
    if(seenWait.has(key)) return;
    if(dismissed(key)) return;
    if(t.waiting==='idle' && !aPref('idle', true)) return;
    if(firstWaitPass && (t.waiting==='idle' || Date.now()-Date.parse(t.waitSince) > 3600e3)) return;
    toast(t, key); sysNotify(t, key);
  });
  seenWait.forEach(function(key){
    if(live.has(key)) return;
    clearAlert(key);
    try{ localStorage.removeItem('tb_wd_'+key); }catch(_){}
  });
  seenWait=live;
  document.title=(urgent?'('+urgent+') ':'')+boardTitle;
  firstWaitPass=false;
}
document.getElementById('toasts').addEventListener('click', function(e){
  var el=e.target.closest('.toast'); if(!el) return;
  var key=el.getAttribute('data-key');
  if(e.target.closest('.tcl')){ dismiss(key); return; }
  if(openOverlay(el.dataset.task)) dismiss(key);
});
/* ---- drag to reorder within Current sessions or Roadmap (grab the grip) ----
   The dropped order is saved as `rank` 1..n on every card in that section.
   Ranked cards keep your order; cards never placed by hand (new sessions)
   sort ahead of them by the automatic rules, so new work stays visible. */
function byRank(a,b){ var ha=a.rank!=null, hb=b.rank!=null; if(ha&&hb) return a.rank-b.rank; if(ha!==hb) return ha?1:-1; return 0; }
var drag=null;
function wrapIds(w){ return Array.prototype.map.call(w.querySelectorAll(':scope > [data-id]'), function(x){ return x.getAttribute('data-id'); }); }
document.addEventListener('pointerdown', function(e){
  const c=e.target.closest('.grip')?.closest('.card,.ritem');
  if(c && !(c.matches('.card') && (filter!=='all'||search.value.trim()))) c.draggable=true;
});
document.addEventListener('pointerup', function(){ if(drag) return; var c=document.querySelectorAll('[draggable="true"]'); for(var n=0;n<c.length;n++) c[n].draggable=false; });
document.addEventListener('dragstart', function(e){
  var c=e.target.closest&&e.target.closest('.card[draggable="true"],.ritem[draggable="true"]'); if(!c) return;
  drag={el:c, wrap:c.parentNode, next:c.nextSibling}; drag.before=wrapIds(drag.wrap).join(',');
  try{ e.dataTransfer.effectAllowed='move'; e.dataTransfer.setData('text/plain', c.getAttribute('data-id')); }catch(_){}
  c.classList.add('dragging');
});
document.addEventListener('dragover', function(e){
  if(!drag) return;
  if(!(e.target.closest && e.target.closest('#'+drag.wrap.id))) return;
  e.preventDefault(); e.dataTransfer.dropEffect='move';
  var over=e.target.closest('.card,.ritem'); if(!over||over===drag.el||over.parentNode!==drag.wrap) return;
  var r=over.getBoundingClientRect(), grid=drag.wrap.id==='sesswrap';
  var after = grid ? e.clientX > r.left+r.width/2 : e.clientY > r.top+r.height/2;
  var ref = after ? over.nextSibling : over; if(ref!==drag.el && ref!==drag.el.nextSibling) drag.wrap.insertBefore(drag.el, ref);
});
document.addEventListener('drop', function(e){
  if(!drag) return;
  e.preventDefault(); drag.dropped=drag.wrap.contains(e.target);
});
document.addEventListener('dragend', function(){
  if(!drag) return; var d=drag; drag=null;
  d.el.classList.remove('dragging'); d.el.draggable=false;
  if(!d.dropped){ d.wrap.insertBefore(d.el,d.next); return; }
  var ids=wrapIds(d.wrap); if(ids.join(',')===d.before) return;
  post(ids.map(function(id,i){ return {op:'update', id:id, rank:i+1}; }));
});
function idOf(el){ var n=el.closest('[data-id]'); return n&&n.getAttribute('data-id'); }
document.addEventListener('change', function(ev){
  var el=ev.target, id=idOf(el); if(!id) return;
  if(el.classList.contains('st')) edit({op:'update',id,status:el.value});
  else if(el.classList.contains('prio')) edit({op:'update',id,priority:Number(el.value)});
  else return;
  el.blur();
});
function fieldValue(el){ return el.matches('.notes')?el.value:el.matches('.own')?el.value.trim():el.textContent.trim(); }
document.addEventListener('focusin',function(e){
  var el=e.target;
  if(el.matches('.own,.notes,.title') && !el.hasAttribute('data-unsaved')) el.dataset.saved=fieldValue(el);
});
document.addEventListener('keydown',function(e){
  var el=e.target;
  if(e.isComposing || !el.matches('.title,.own,.notes')) return;
  if(e.key==='Escape'){
    if(el.matches('.title')) el.textContent=el.dataset.saved;
    else el.value=el.dataset.saved;
    delete el.dataset.unsaved;
    el.blur();
  } else if(e.key==='Enter' && !el.matches('.notes')){ e.preventDefault(); el.blur(); }
});
document.addEventListener('blur', async function(ev){
  var el=ev.target;
  if(!el.matches('.own,.notes,.title')) return;
  var id=idOf(el), value=fieldValue(el);
  if(!id) return;
  if(el.matches('.title') && !value){ el.textContent=el.dataset.saved; value=el.dataset.saved; }
  if(value===el.dataset.saved && !el.hasAttribute('data-unsaved')) return;
  var change=el.matches('.notes')?{op:'note',id,text:value}:el.matches('.own')?{op:'update',id,owner:value}:{op:'update',id,title:value};
  var attempt=String(Number(el.dataset.unsaved||0)+1);
  el.dataset.unsaved=attempt;
  if(await edit(change)){
    el.dataset.saved=value;
    if(el.dataset.unsaved===attempt) delete el.dataset.unsaved;
  }
}, true);
document.addEventListener('click', function(ev){
  var t=ev.target;
  if(t.classList.contains('more')){ var c=t.closest('.card,.ritem'); if(c) t.setAttribute('aria-expanded',String(c.classList.toggle('open-exp'))); return; }
  if(t.classList.contains('drop')){ var id=idOf(t); if(id) edit({op:'drop',id}); return; }
  if(t.classList.contains('restore')){ var idr=idOf(t); if(idr) edit({op:'update',id:idr,status:t.dataset.status,archived:''}); return; }
  if(t.classList.contains('run')){ var id2=idOf(t); var node=t.closest('[data-id]'); var ttl=node&&node.querySelector('.title')?node.querySelector('.title').textContent:id2; if(id2) runTask(id2,ttl); return; }
  if(t.matches('a[data-open]') && !ev.metaKey && !ev.ctrlKey && !ev.shiftKey && !ev.altKey && ev.button===0){
    ev.preventDefault();
    openOverlay(t.dataset.open);
  }
});

const overlay=document.getElementById('ov');
const panes=document.getElementById('panes');
const picker=document.getElementById('split');
const divider=document.getElementById('divider');
const maxPanes=4;
let expandedPane=null, returnFocus=null;

function syncWorkspace(){
  const count=panes.childElementCount;
  const openIds=new Set();
  panes.dataset.count=count;
  panes.classList.toggle('expanded',!!expandedPane);
  for(const pane of panes.children){
    const id=pane.dataset.task;
    openIds.add(id);
    const title=cards.get(id)?.title||'Session';
    pane.hidden=!!expandedPane && expandedPane!==pane;
    pane.querySelector('iframe').title=title;
    pane.querySelector('.pane-label').textContent=title;
    pane.querySelector('.close-pane').setAttribute('aria-label','Close '+title);
    pane.querySelector('.expand').textContent=expandedPane?'Show all':'Expand';
  }
  document.getElementById('pane-count').textContent=count+' of '+maxPanes+' open';
  document.getElementById('ovx').textContent=count===1?'Close':'Close all';
  const options=[new Option(count===maxPanes?'Split view full':'+ Split view','')];
  for(const node of document.querySelectorAll('main [data-id]')){
    const t=cards.get(node.dataset.id);
    if(!t || openIds.has(t.id)) continue;
    const prefix=t.project ? t.project+' · ' : '';
    options.push(new Option(prefix+(t.title||'Untitled session'),t.id));
  }
  picker.replaceChildren(...options);
  picker.disabled=count===maxPanes || options.length===1;
}

// A taller pane can clamp its old scroll offset. Keep readers who were at
// the end there when the pane shrinks again; leave other readers in place.
function preserveEnd(){
  for(const frame of panes.querySelectorAll('.pane:not([hidden]) iframe')){
    const doc=frame.contentDocument;
    const scroller=doc?.scrollingElement;
    if(!scroller || !doc.querySelector('.turn')) continue;
    if(scroller.scrollHeight-scroller.clientHeight-scroller.scrollTop<=2){
      requestAnimationFrame(()=>{
        if(frame.isConnected && !frame.parentElement.hidden) scroller.scrollTop=scroller.scrollHeight;
      });
    }
  }
}

// Never reparent or rebuild a loaded iframe: its scroll position, review
// drafts and in-flight requests belong exclusively to that session.
function openOverlay(id){
  let pane=panes.querySelector('[data-task="'+CSS.escape(id)+'"]');
  if(!pane && panes.childElementCount===maxPanes){
    window.open('/task/'+id,'_blank','noopener');
    return true;
  }
  if(!panes.childElementCount){
    returnFocus=document.activeElement;
    document.querySelector('main').inert=true;
    document.querySelector('header').inert=true;
    overlay.classList.add('on');
  }
  preserveEnd();
  expandedPane=null;
  if(!pane){
    pane=document.getElementById('pane-template').content.firstElementChild.cloneNode(true);
    pane.dataset.task=id;
    const url='/task/'+id;
    pane.querySelector('a').href=url;
    pane.querySelector('iframe').src=url;
    panes.append(pane);
  }
  syncWorkspace();
  pane.scrollIntoView({block:'nearest'});
  pane.querySelector('iframe').focus({preventScroll:true});
  return true;
}

function closeOverlay(pane){
  if(!panes.childElementCount) return;
  const closing=pane?[pane]:Array.from(panes.children);
  const dirty=closing.filter(p=>p.querySelector('iframe').contentDocument?.defaultView?.hasDrafts?.());
  if(dirty.length && !confirm('Discard unsaved changes in '+dirty.map(p=>p.querySelector('iframe').title).join(', ')+'?')) return;
  preserveEnd();
  for(const p of closing) p.remove();
  expandedPane=null;
  if(panes.childElementCount){
    syncWorkspace();
    panes.querySelector('iframe').focus();
    return;
  }
  overlay.classList.remove('on');
  document.querySelector('main').inert=false;
  document.querySelector('header').inert=false;
  returnFocus?.focus({preventScroll:true});
  returnFocus=null;
  setSplit(50);
}

picker.addEventListener('change',()=>{ if(picker.value) openOverlay(picker.value); });
panes.addEventListener('click',e=>{
  const pane=e.target.closest('.pane');
  if(e.target.matches('.pane-label')){
    const title=pane.querySelector('iframe').contentDocument?.getElementById('title');
    if(title?.isContentEditable) title.focus({preventScroll:true});
  }
  if(e.target.matches('.close-pane')) closeOverlay(pane);
  if(e.target.matches('.expand')){
    preserveEnd();
    expandedPane=expandedPane?null:pane;
    syncWorkspace();
    pane.scrollIntoView({block:'nearest'});
  }
});
document.getElementById('ovx').onclick=()=>closeOverlay();
overlay.addEventListener('click',e=>{ if(e.target===overlay) closeOverlay(); });

function setSplit(value){
  const split=Math.min(70,Math.max(30,Math.round(value)));
  divider.setAttribute('aria-valuenow',split);
  divider.parentElement.style.setProperty('--split',split+'%');
}
divider.addEventListener('pointerdown',e=>{
  if(e.button!==0) return;
  e.preventDefault();
  divider.focus({preventScroll:true});
  divider.setPointerCapture(e.pointerId);
  panes.classList.add('resizing');
});
divider.addEventListener('pointermove',e=>{
  if(!divider.hasPointerCapture(e.pointerId)) return;
  const rect=panes.getBoundingClientRect();
  setSplit((e.clientX-rect.left)*100/rect.width);
});
divider.addEventListener('lostpointercapture',()=>panes.classList.remove('resizing'));
divider.addEventListener('dblclick',()=>setSplit(50));
divider.addEventListener('keydown',e=>{
  if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
    e.preventDefault();
    setSplit(Number(divider.getAttribute('aria-valuenow'))+(e.key==='ArrowRight'?5:-5));
  } else if(e.key==='Enter') setSplit(50);
});
var kid = null;
function navEls(){ return Array.from(document.querySelectorAll('#sesswrap .card:not([hidden]), #roadwrap [data-id]')); }
function applyKfoc(){ var f=document.querySelectorAll('.kfoc'); for(var n=0;n<f.length;n++) f[n].classList.remove('kfoc'); if(kid){ var el=document.querySelector('[data-id="'+kid+'"]'); if(el) el.classList.add('kfoc'); else kid=null; } }
function moveFoc(d){ var els=navEls(); if(!els.length) return; var idx=-1; for(var n=0;n<els.length;n++){ if(els[n].getAttribute('data-id')===kid){ idx=n; break; } } idx = idx<0 ? (d>0?0:els.length-1) : Math.max(0,Math.min(els.length-1, idx+d)); kid=els[idx].getAttribute('data-id'); applyKfoc(); els[idx].scrollIntoView({block:'nearest'}); }
document.getElementById('khbtn').onclick=function(){ document.getElementById('kh').classList.toggle('on'); };
document.getElementById('kh').addEventListener('click', function(){ this.classList.remove('on'); });
document.addEventListener('keydown', function(e){
  if(e.key==='Escape'){ document.getElementById('kh').classList.remove('on'); closeOverlay(); return; }
  var ae=document.activeElement;
  if(ae && (ae.matches('input,textarea,select,button,a[href]') || ae.isContentEditable)) return;
  if(document.getElementById('ov').classList.contains('on')) return;
  if(e.metaKey||e.ctrlKey||e.altKey) return;
  if(e.key==='j'||e.key==='ArrowDown'){ e.preventDefault(); moveFoc(1); }
  else if(e.key==='k'||e.key==='ArrowUp'){ e.preventDefault(); moveFoc(-1); }
  else if(e.key==='o'||e.key==='Enter'){ if(kid){ e.preventDefault(); openOverlay(kid); } }
  else if(e.key==='r'){ if(kid){ var el=document.querySelector('[data-id="'+kid+'"]'); var ttl=el&&el.querySelector('.title')?el.querySelector('.title').textContent:kid; e.preventDefault(); runTask(kid,ttl); } }
  else if(e.key==='?'){ e.preventDefault(); document.getElementById('kh').classList.toggle('on'); }
});

async function runTask(id, title){
  if(SPAWNING.has(id) || LIVE[id]) return;
  if(!confirm('Run an omp session for:\n\n'+title+'\n\nThis spends tokens and runs autonomously. Continue?')) return;
  try{
    if(pendingEdits){
      if(!(await writes)) return;
    } else if(document.querySelector('[data-id="'+CSS.escape(id)+'"] [data-unsaved]')){
      alert('Save your changes before starting this session.'); return;
    }
    const spawn=confirmation=>fetch('/api/spawn',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({taskId:id,confirmation})});
    var r=await spawn(), d=await r.json();
    if(d.confirmation){
      if(!confirm(d.error)) return;
      r=await spawn(d.confirmation);
      d=await r.json();
    }
    if(!d.ok) alert('Cannot run: '+(d.error||('HTTP '+r.status)));
    syncBoard(d);
  }catch(e){ alert('spawn request failed: '+e.message); }
}

window.addEventListener('beforeunload',function(e){
  var el=document.activeElement;
  if(pendingEdits || document.querySelector('[data-unsaved]') || document.getElementById('addt').value.trim() ||
      (el.matches('.own,.notes,.title') && fieldValue(el)!==el.dataset.saved)){
    e.preventDefault(); e.returnValue=true;
  }
});

async function addTask(){
  var i=document.getElementById('addt'); var title=i.value.trim(); if(!title) return;
  var priority=Number(document.getElementById('addp').value);
  var btn=document.getElementById('addb'); if(btn.disabled) return;
  btn.disabled=true;
  if(await edit({op:'add',title,priority}) && i.value.trim()===title) i.value='';
  btn.disabled=false;
}
document.getElementById('addb').onclick=addTask;
document.getElementById('addt').addEventListener('keydown', function(e){ if(e.key==='Enter' && !e.isComposing) addTask(); });

async function poll(){
  try{
    var r=await fetch('/api/board');
    if(!r.ok) throw new Error('HTTP '+r.status);
    var d=await r.json();
    document.getElementById('dot').textContent='Live';
    document.getElementById('dot').classList.remove('offline');
    syncBoard(d);
  }catch(e){
    const dot=document.getElementById('dot');
    dot.textContent='Offline';
    dot.classList.add('offline');
  }
  setTimeout(poll,1500);
}
document.addEventListener('click', function(e){
  var c=e.target.closest&&e.target.closest('.ridc'); if(!c) return;
  var cmd=c.getAttribute('data-cmd');
  if(navigator.clipboard&&navigator.clipboard.writeText) navigator.clipboard.writeText(cmd).then(function(){ var o=c.textContent; c.textContent='copied'; setTimeout(function(){ c.textContent=o; },1100); }, function(){});
});
poll();

