// All settings pages share one navigation stack. Existing form loaders stay lazy.
export function settingsNavigation(actions) {
  const root = document.getElementById('settings-modal');
  const children = {backup:'Backup',notifications:'Notifications',sessions:'Sessions',tokens:'Tokens',audit:'Audit',proxy:'Proxy'};
  const overlays = ['settings', ...Object.keys(children)].map(key => document.getElementById(`${key}-modal`));
  const nav = root.querySelector('nav');
  let dirty = false, origin, current = '';
  const valid = key => Object.hasOwn(children,key) || [...root.querySelectorAll('[data-view]')].some(e=>e.dataset.view===key);
  const route = () => location.hash.match(/^#settings\/([a-z]+)/)?.[1] || '';
  function go(key, write=true) {
    if (key && !valid(key)) return;
    if (dirty && !confirm('Leave this section with unsaved changes?')) {
      window.history.replaceState(null,'','#settings/'+current); return;
    }
    if (!current) origin=document.activeElement;
    dirty=false;
    if (children[current]) actions['close'+children[current]+'Modal']();
    overlays.forEach(el=>el.classList.add('hidden'));
    current=key;
    if (write && route()!==key) window.history.pushState(null,'',key?'#settings/'+key:location.pathname+location.search);
    if (!key) {origin?.focus();actions.refreshAll();return;}
    const active=children[key]?document.getElementById(key+'-modal'):root;
    root.querySelectorAll('[data-view]').forEach(el=>el.hidden=el.dataset.view!==key);
    if (active!==root) actions['open'+children[key]+'Modal']();
    else {root.classList.remove('hidden');actions.openSettingsModal();}
    active.querySelector('.modal-header').after(nav);
    nav.querySelectorAll('button').forEach(btn=>btn.setAttribute('aria-current',btn.dataset.page===key?'page':'false'));
    active.querySelector('.modal').scrollTop=0;
    active.querySelector('.modal-close-x')?.focus();
    if(location.hash.endsWith('/opencode')) document.getElementById('opencode-modal').open=true;
  }
  document.addEventListener('settings-saved',()=>{dirty=false;});
  for(const el of overlays){
    el.addEventListener('input',e=>{if(!e.target.dataset.featureFlag && e.target.id!=='theme-select')dirty=true;});
    el.addEventListener('click',e=>{if(e.target===el){e.stopImmediatePropagation();go('');}},true);
  }
  document.addEventListener('click',e=>{
    const b=e.target.closest('button');if(!b)return;
    const a=b.dataset.action;
    const child=Object.keys(children).find(k=>a==='open'+children[k]+'Modal');
    if(b.dataset.page||child||a==='openSettingsModal'||(a?.startsWith('close')&&overlays.includes(b.closest('.modal-overlay')))){
      e.stopImmediatePropagation();go(b.dataset.page||child||(a==='openSettingsModal'?'integrations':''));
    }
  },true);
  document.addEventListener('keydown',e=>{
    if(!current)return;
    if(e.key==='Escape'){go('');return;}
    if(e.key!=='Tab')return;
    const active=overlays.find(el=>!el.classList.contains('hidden'));
    if(!active)return;
    const nodes=[...active.querySelectorAll('button,input,select,textarea,a,summary')].filter(el=>!el.disabled&&el.getClientRects().length);
    if(document.activeElement===(e.shiftKey?nodes[0]:nodes.at(-1))){e.preventDefault();(e.shiftKey?nodes.at(-1):nodes[0]).focus();}
  });
  window.addEventListener('popstate',()=>go(route(),false));
  if(route())go(route(),false);
}
