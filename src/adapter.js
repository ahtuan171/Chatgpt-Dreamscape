  // Conservative ChatGPT DOM adapter. Never touches chat message contents.
  let composer=null;
  let observer=null;
  let resizeObserver=null;
  let queued=false;
  let activeDockNodes=[];
  let activeStageNodes=[];
  let activeDotBubbles=new Map();
  const dotPath=()=>/^\/dots(?:\/|$)/.test(location.pathname);
  let resizeListener=null;
  function getComposer(){
    // ChatGPT may render a centered composer on New Chat and a fixed dock in a
    // conversation. Some builds also leave an invisible, older composer mounted.
    // Search ALL candidates, rather than letting a hidden first match block us.
    const visibleRect=el=>{
      if(!el||!el.isConnected)return null;
      const r=el.getBoundingClientRect();
      if(r.width<220||r.height<29||r.height>620 ||r.bottom<=0||
         r.top>=innerHeight||r.right<=0||r.left>=innerWidth)return null;
      const s=getComputedStyle(el);
      if(s.display==='none'||s.visibility==='hidden')return null;
      return r;
    };
    const visibleEditable=el=>{
      if(!el)return false;
      const r=el.getBoundingClientRect();
      const style=getComputedStyle(el);
      return style.display!=='none'&&style.visibility!=='hidden'&&
        r.width>=18&&r.height>=10&&r.bottom>0&&r.top<innerHeight;
    };
    const editorSelector='#prompt-textarea,[data-testid="composer-text-input"],[contenteditable="true"][role="textbox"],textarea';
    const candidates=[];
    for(const selector of [
      '[data-composer-surface="true"]',
      '#composer-background',
      '[data-testid="composer-background"]',
      '[data-testid="composer-root"]',
      'form:has(#prompt-textarea)',
      'form:has([data-testid="composer-text-input"])',
      'form:has([contenteditable="true"])'
    ]){
      for(const el of document.querySelectorAll(selector)){
        const rect=visibleRect(el);
        if(!rect||!Array.from(el.querySelectorAll(editorSelector)).some(visibleEditable))continue;
        if(!candidates.some(c=>c.element===el))candidates.push({element:el,rect});
      }
    }
    // Surface IDs differ between ChatGPT builds (including Work Mode). Even
    // when a known form exists, inspect the editor's ancestors for the actual
    // rounded input surface. Otherwise we style the full-width form and leave
    // its opaque children painted underneath the input.
    for(const editor of document.querySelectorAll(editorSelector)){
      if(!visibleEditable(editor))continue;
      let node=editor.parentElement;
      for(let depth=0;node&&depth<18;node=node.parentElement,depth++){
        if(node.matches('#root,main,[role="main"],body'))break;
        const rect=visibleRect(node);
        if(!rect||!node.querySelector('button,[role="button"]'))continue;
        const style=getComputedStyle(node);
        const radius=Math.max(...['borderTopLeftRadius','borderTopRightRadius',
          'borderBottomLeftRadius','borderBottomRightRadius'].map(k=>parseFloat(style[k])||0));
        if(radius<12)continue;
        if(!candidates.some(c=>c.element===node))candidates.push({element:node,rect});
        break;
      }
    }
    // The New Chat landing can use a div-based composer with no form/testid.
    // Find a compact wrapper around a visible textbox AND its controls.
    if(!candidates.length){
      for(const editor of document.querySelectorAll(editorSelector)){
        if(!visibleEditable(editor))continue;
        let node=editor.parentElement;
        for(let depth=0;node&&depth<7;node=node.parentElement,depth++){
          if(node.matches('#root,main,[role="main"],body'))break;
          const rect=visibleRect(node);
          if(rect&&node.querySelector('button,[role="button"]')){
            candidates.push({element:node,rect});break;
          }
        }
      }
    }
    // Prefer a dock near the bottom if more than one composer is genuinely
    // visible; otherwise use the centered new-chat composer.
    candidates.sort((a,b)=>{
      // A form may wrap the full-width dock; its nested painted surface is
      // the actual input. Prefer that surface over its containing form.
      if(a.element.contains(b.element))return 1;
      if(b.element.contains(a.element))return -1;
      return b.rect.bottom-a.rect.bottom;
    });
    return candidates[0]?.element||null;
  }
  function clearDockClasses(){
    for(const e of activeDockNodes)e.classList.remove('ds-dock');
    activeDockNodes=[];
  }
  // Bottom dock wrappers can be replaced or reparented when the composer expands
  // (for example, an image attachment). Do not depend on the composer identity.
  // Mark only compact ancestors around the input: never mark the chat transcript.
  function markDock(el){
    const next=new Set();
    if(el){
      const c=el.getBoundingClientRect();
      let node=el.parentElement;
      let depth=0;
      let visited=0;
      while(node && depth<18 && visited<128 && node!==document.body && node!==document.documentElement){
        visited++;
        if(node.matches('main,[role="main"],#root,#sidebar,[data-testid="sidebar"]'))break;
        // display:contents wrappers have no box. Their zero rect must not
        // terminate discovery or consume the rendered-ancestor budget. Actual
        // conversation DOM can have more than 20 ancestors, mostly contents
        // wrappers, before reaching the footer (unlike the New Chat landing).
        // Keep a separate hard traversal cap as well as the geometry guards.
        if(getComputedStyle(node).display==='contents'){
          node=node.parentElement;continue;
        }
        const rect=node.getBoundingClientRect();
        // A real dock can span the full width, but must be near the composer
        // and short enough that it cannot be the whole conversation viewport.
        if(rect.height>Math.max(540,c.height+230) ||
           rect.top<c.top-Math.max(220,c.height+50) ||
           rect.bottom<c.top-8)break;
        next.add(node);
        node=node.parentElement;
        depth++;
      }
      for(const selector of ['#thread-bottom','#thread-bottom-container']){
        const e=document.querySelector(selector);
        if(e&&e.contains(el)){
          const r=e.getBoundingClientRect();
          if(r.height<=Math.max(540,c.height+230) && r.top>=c.top-Math.max(220,c.height+50))next.add(e);
        }
      }
      // Backdrops need not declare aria-hidden or pointer-events:none. Require
      // an empty decorative subtree instead: never strip controls or messages.
      const contentSelector='button,a,input,textarea,select,iframe,canvas,img,video,svg,[role="button"],[role="textbox"],[role="log"],[tabindex],[contenteditable]:not([contenteditable="false"]),article,[data-message-author-role]';
      const decorative=node=>!node.matches(contentSelector)&&
        !node.querySelector(contentSelector)&&!node.textContent.trim();
      const markDecoration=(node,depth=0)=>{
        next.add(node);
        if(depth<6)for(const child of node.children){
          if(!child.matches('script,style')&&decorative(child))markDecoration(child,depth+1);
        }
      };
      for(const wrapper of [...next]){
        const dockRect=wrapper.getBoundingClientRect();
        for(const sibling of wrapper.children){
          if(sibling===el||sibling.contains(el)||sibling.matches('script,style'))continue;
          if(!decorative(sibling))continue;
          const r=sibling.getBoundingClientRect();
          if(r.width>=c.width*.9 && r.height>0 &&
             r.height<=Math.max(540,c.height+230) &&
             r.top<dockRect.bottom && r.bottom>dockRect.top)markDecoration(sibling);
        }
      }
    }
    const previous=new Set(activeDockNodes);
    for(const e of previous)if(!next.has(e))e.classList.remove('ds-dock');
    for(const e of next)if(!previous.has(e))e.classList.add('ds-dock');
    activeDockNodes=[...next];
  }

  // ChatGPT's 2026 Chat/Work shell introduces full-height painted panes that
  // are neither #root nor main. Discover only screen-sized ancestors of the
  // visible composer/reading region; preserve small controls and the side rail.
  function clearStageClasses(){
    for(const node of activeStageNodes)node.classList.remove('ds-stage');
    activeStageNodes=[];
  }
  function markStage(el){
    const next=new Set();
    let dotScope=null;
    if(el){
      const seeds=[el,...document.querySelectorAll(
        'main,[role="main"],#thread,[data-testid="conversation-turns"],[data-testid="chat-scroll-container"],.thread-scroll-container')];
      const minWidth=Math.max(300,innerWidth*.48);
      const stageSized=node=>{
        const r=node.getBoundingClientRect();
        return r.width>=minWidth && r.height>=innerHeight*.55 &&
          r.top<=innerHeight*.25 && r.bottom>=innerHeight*.76 &&
          r.left<innerWidth*.6 && r.right>innerWidth*.52;
      };
      for(const seed of new Set(seeds)){
        if(!seed.isConnected||seed.closest('#dreamscape-app,[role="dialog"],[role="menu"]'))continue;
        let node=seed;
        let visited=0;
        while(node && visited++<96 && node!==document.body && node!==document.documentElement){
          // Do not traverse through navigation or popup portals.
          if(node.matches('#sidebar,[data-testid="sidebar"],aside,nav,header,[role="dialog"],[role="menu"],#dreamscape-app'))break;
          const style=getComputedStyle(node);
          if(style.display!=='none'&&style.display!=='contents'&&
             style.visibility!=='hidden'&&stageSized(node))next.add(node);
          node=node.parentElement;
        }
      }
      // Dot conversations (/dots/...) can keep the opaque transcript pane in
      // a different branch from the composer. Look in the conversation gutters
      // for viewport-sized panes, not at the bubbles or native controls.
      if(dotPath()){
        dotScope=markDotPanes(el,next,stageSized);
      }
      // A full-viewport decorative backdrop may be a sibling instead of an
      // ancestor. Only touch truly empty, equally-sized panes without controls.
      for(const stage of [...next]){
        for(const child of stage.children){
          if(next.has(child)||child===el||child.contains(el)||
             child.matches('nav,header,aside,[role="dialog"],[role="menu"],#dreamscape-app'))continue;
          if(child.textContent.trim()||
             child.querySelector('button,a,input,textarea,select,iframe,canvas,video,[role="button"],[role="textbox"],[contenteditable],article,nav,header,aside'))continue;
          if(stageSized(child))next.add(child);
        }
      }
    }
    const previous=new Set(activeStageNodes);
    for(const node of previous)if(!next.has(node))node.classList.remove('ds-stage');
    for(const node of next)if(!previous.has(node))node.classList.add('ds-stage');
    activeStageNodes=[...next];
    syncDotBubbles(dotScope,el);
  }
  function markDotPanes(el,next,stageSized){
    const excluded='aside,nav,header,#sidebar,[data-testid="sidebar"],[role="dialog"],[aria-modal="true"],[role="menu"],[role="complementary"],#dreamscape-app';
    if(el.closest(excluded))return;
    let stage=null;
    for(let node=el.parentElement,depth=0;node&&node!==document.body&&depth++<96;node=node.parentElement){
      if(node.matches(excluded))break;
      if(node.id==='root'&&stage)break;
      if(stageSized(node))stage=node;
    }
    if(!stage)return;
    const bounds=stage.getBoundingClientRect();
    const c=el.getBoundingClientRect();
    const left=Math.max(0,bounds.left),right=Math.min(innerWidth,bounds.right);
    const top=Math.max(0,bounds.top),bottom=Math.min(innerHeight,c.top);
    if(right<=left||bottom<=top)return;
    // The desktop Dot thread is centered with gutters around the bubbles. On
    // a narrow layout, fall back to samples inside the edge of the pane.
    const xs=[left+(right-left)*.2,right-(right-left)*.2];
    const ys=[top+(bottom-top)*.35,top+(bottom-top)*.65];
    for(const x of xs)for(const y of ys){
      for(const node of document.elementsFromPoint(x,y)){
        if(!stage.contains(node)||node.closest(excluded+',article,[data-message-author-role]')||!stageSized(node))continue;
        if(node.matches('button,[role="button"],[contenteditable]'))continue;
        next.add(node);
      }
    }
    return stage;
  }
  let dotColorProbe;
  function dotRgba(color){
    const legacy=color.match(/^rgba?\(([0-9.]+), ([0-9.]+), ([0-9.]+)(?:, ([0-9.]+))?\)$/);
    if(legacy)return [+legacy[1],+legacy[2],+legacy[3],Number(legacy[4]??1)];
    // Browsers preserve modern color spaces (e.g. oklab and color(srgb))
    // in computed styles. Convert only a CSS color, never content pixels.
    if(!CSS.supports('color',color))return null;
    if(!dotColorProbe){
      const canvas=document.createElement('canvas');
      canvas.width=canvas.height=1;
      dotColorProbe=canvas.getContext('2d',{willReadFrequently:true});
    }
    if(!dotColorProbe)return null;
    dotColorProbe.clearRect(0,0,1,1);
    dotColorProbe.fillStyle=color;
    dotColorProbe.fillRect(0,0,1,1);
    const [r,g,b,a]=dotColorProbe.getImageData(0,0,1,1).data;
    return [r,g,b,a/255];
  }
  function syncDotBubbles(scope,input){
    const next=new Map();
    if(scope&&input){
      const c=input.getBoundingClientRect();
      const safeInset=Math.min(42,Math.max(20,c.width*.065));
      const skip='aside,nav,header,footer,form,[role="dialog"],[aria-modal="true"],[role="menu"],[role="complementary"],[role="button"],button,[contenteditable],#dreamscape-app';
      for(const node of scope.querySelectorAll('div,article,[data-message-author-role]')){
        if(node===input||input.contains(node)||node.contains(input)||node.closest(skip))continue;
        const r=node.getBoundingClientRect();
        if(r.width<40||r.width>c.width+safeInset||r.height<24||r.bottom<=0||r.top>=c.top)continue;
        const left=Math.abs(r.left-c.left)<=safeInset;
        const right=Math.abs(r.right-c.right)<=safeInset;
        if(!left&&!right)continue;
        const style=getComputedStyle(node);
        const radius=Math.max(...['borderTopLeftRadius','borderTopRightRadius','borderBottomLeftRadius','borderBottomRightRadius'].map(k=>parseFloat(style[k])||0));
        if(radius<12||style.visibility!=='visible')continue;
        const fill=dotRgba(style.backgroundColor);
        if(!fill||fill[3]<.07)continue;
        const declared=node.closest('[data-message-author-role]')?.getAttribute('data-message-author-role');
        if(declared&&declared!=='user'&&declared!=='assistant')continue;
        if(!declared&&!node.querySelector('p,[role="paragraph"]')&&!Array.from(node.childNodes).some(n=>n.nodeType===3))continue;
        // Dot can omit author attributes. A filled, rounded surface aligned
        // with the input lane is a fallback; use alignment and the native
        // accent to distinguish outgoing messages without reading chat text.
        const colors=fill.slice(0,3);
        const distance=Math.max(...colors)-Math.min(...colors);
        const previous=activeDotBubbles.get(node);
        const kind=declared||(right&&(previous==='user'||distance>=35)?'user':left&&distance<35?'assistant':null);
        if(!kind)continue;
        let claimed=false;
        for(let parent=node.parentElement;parent&&parent!==scope;parent=parent.parentElement){
          if(next.has(parent)){claimed=true;break;}
        }
        if(!claimed)next.set(node,kind);
      }
    }
    for(const [node,kind] of activeDotBubbles){
      if(next.get(node)!==kind)node.classList.remove('ds-dot-'+kind+'-bubble');
    }
    for(const [node,kind] of next){
      if(activeDotBubbles.get(node)!==kind)node.classList.add('ds-dot-'+kind+'-bubble');
    }
    activeDotBubbles=next;
  }
  function syncComposer(){
    queued=false;
    const next=getComposer();
    if(next!==composer){
      if(composer)composer.classList.remove('ds-composer');
      composer=next;
      if(resizeObserver)resizeObserver.disconnect();
      if(composer){composer.classList.add('ds-composer');resizeObserver?.observe(composer);}
    }
    // Expansion/reparenting can change opaque wrappers while keeping the same
    // form element, so rediscover dock ancestors on every scheduled sync.
    markDock(composer);
    markStage(composer);
    positionVictor();
  }
  function scheduleSync(){if(queued)return;queued=true;requestAnimationFrame(syncComposer);}
  function startAdapter(){
    resizeObserver=new ResizeObserver(scheduleSync);
    observer=new MutationObserver(mutations=>{
      // SPA transitions can reveal a composer by changing CSS alone. Ignore
      // Dreamscape's own position/style mutations to prevent an update loop.
      if(mutations.some(m=>{
        const target=m.target;
        if(target instanceof Element && (target.id==='ds-victor'||target.closest('#dreamscape-app')))return false;
        return true;
      }))scheduleSync();
    });
    observer.observe(document.body,{childList:true,subtree:true,
      attributes:true,attributeFilter:['class','style','hidden','aria-hidden']});
    window.addEventListener('resize',scheduleSync,{passive:true});
    window.addEventListener('scroll',scheduleSync,{capture:true,passive:true});
    scheduleSync();
  }
  function stopAdapter(){
    observer?.disconnect();resizeObserver?.disconnect();clearDockClasses();clearStageClasses();syncDotBubbles(null,null);
    composer?.classList.remove('ds-composer');composer=null;
  }
