import { sampleAgentCamera, applyAgentCamera } from './replay-camera.mjs';
import { appendReplayChunk, replayBufferTime } from '../replay-chunks.mjs';
import { ReplayPages, savedReplayMove, saveReplayMove } from './replay-pages.mjs';
import { benchmarkFetch } from './benchmark-api.mjs';
const icon = path => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
const playIcon = 'm8 5 11 7-11 7z', pauseIcon = 'M6 5h4v14H6zM14 5h4v14h-4z';
const clock = ms => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

export class RunReplayPlayer {
  constructor(board, id, onPosition) {
    Object.assign(this,{board,id,onPosition,time:0,speed:1,generation:0,playing:false,mode:'3d',following:true,asciiCache:new Map()});
    this.chunkPath = `/api/benchmark/playback/runs/${encodeURIComponent(id)}/chunk`;
    this.container = document.createElement('div');this.container.className='run-replay-player';this.container.tabIndex=-1;
    this.container.innerHTML=`
      <div class="run-replay-toolbar"><div class="run-replay-views" role="group" aria-label="Replay view"><button data-view="3d" aria-pressed="true">3D</button><button data-view="ascii" aria-pressed="false">ASCII</button></div><span class="run-replay-source"></span><button data-command="live" aria-pressed="true" title="Follow new moves automatically">Live</button>
        <details class="run-replay-settings"><summary aria-label="View options" title="View options">ⓘ</summary><div class="run-replay-camera"><label class="run-replay-camera-toggle"><input type="checkbox" data-setting="agent-camera" checked> Agent camera</label><label class="run-replay-camera-toggle"><input type="checkbox" data-setting="neighbors"> Show neighboring rooms</label><div class="run-replay-free-camera" hidden><button data-command="zoom-in" aria-label="Zoom in">+</button><button data-command="zoom-out" aria-label="Zoom out">−</button><button data-command="center" aria-label="Center camera">${icon('M12 3v4m0 10v4M3 12h4m10 0h4M8 8h8v8H8z')}</button></div></div></details>
        <details class="run-replay-download"><summary aria-label="Download replay" title="Download replay">${icon('M12 3v12m-5-5 5 5 5-5M5 16v5h14v-5')}</summary><div class="run-replay-download-menu"><p>Whole run · <span data-export-speed>1×</span></p>${['3d','ascii'].map(mode=>`<div><span>${mode==='3d'?'3D':'ASCII'}</span><button data-export="gif" data-export-view="${mode}" aria-label="Download ${mode==='3d'?'3D':'ASCII'} GIF">GIF</button><button data-export="video" data-export-view="${mode}" aria-label="Download ${mode==='3d'?'3D':'ASCII'} video">Video</button></div>`).join('')}</div></details>
      </div>
      <div class="run-replay-export-status" hidden><progress max="100" value="0" aria-label="Export progress"></progress><span role="status"></span><button data-command="cancel-export">Cancel</button><a hidden>Download again</a></div>
      <div class="run-replay-stage" data-view="3d"><canvas tabindex="0" aria-label="Animated run replay. Following the agent camera."></canvas><div class="run-replay-ascii" hidden aria-label="ASCII replay"></div>
        <div class="run-replay-loading" role="status"><progress max="100" value="0" aria-label="Run loading progress"></progress><span>Loading run…</span></div>
      </div>
      <div class="run-replay-gem" hidden>
        <span></span>
        <button type="button" data-command="gem-earlier"></button>
        <button type="button" data-command="gem-return">Back to gem</button>
        <button type="button" data-command="gem-close" aria-label="Close gem shortcuts">×</button>
      </div>
      <div class="run-replay-transport"><input class="run-replay-seek" type="range" min="0" max="1" step="0.001" value="0" aria-label="Replay position" disabled>
        <div class="run-replay-controls"><div><button data-command="play" aria-label="Play" disabled>${icon(playIcon)}</button><button data-command="previous" aria-label="Previous move" disabled>${icon('M5 5h2v14H5zm14 0L8 12l11 7z')}</button><button data-command="next" aria-label="Next move" disabled>${icon('M17 5h2v14h-2zM5 5l11 7-11 7z')}</button><output class="run-replay-time">0:00 / 0:00</output></div>
          <span class="run-replay-buffer-status" role="status" hidden></span><div class="run-replay-rates" role="group" aria-label="Playback speed">${[.5,1,2,4,10].map(rate=>`<button data-rate="${rate}" aria-pressed="${rate===1}">${rate}×</button>`).join('')}</div>
          <button data-command="fullscreen" aria-label="Fullscreen">${icon('M9 3H3v6m12-6h6v6M3 15v6h6m6 0h6v-6')}</button>
        </div>
      </div>`;
    board.replaceChildren(this.container);board.removeAttribute('role');board.removeAttribute('aria-label');board.closest('.board-panel').classList.add('tween-replay');
    this.canvas=this.container.querySelector('canvas');this.stage=this.container.querySelector('.run-replay-stage');this.seek=this.container.querySelector('.run-replay-seek');
    this.ascii=this.container.querySelector('.run-replay-ascii');this.agentCamera=this.container.querySelector('[data-setting=agent-camera]');this.neighbors=this.container.querySelector('[data-setting=neighbors]');
    this.agentCamera.addEventListener('change',()=>this.syncCameraMode());this.neighbors.addEventListener('change',()=>this.draw(this.time));
    this.notice=this.container.querySelector('.run-replay-loading');this.playButton=this.button('play');
    this.exportStatus=this.container.querySelector('.run-replay-export-status');
    for(const menu of this.container.querySelectorAll('details'))menu.addEventListener('toggle',()=>{if(menu.open)for(const other of this.container.querySelectorAll('details'))if(other!==menu)other.open=false;});
    this.container.addEventListener('keydown',event=>{if(event.key==='Escape')for(const menu of this.container.querySelectorAll('details'))menu.open=false;});
    this.outsideMenu=event=>{if(!this.container.querySelector('.run-replay-toolbar').contains(event.target))for(const menu of this.container.querySelectorAll('details'))menu.open=false;};
    document.addEventListener('pointerdown',this.outsideMenu);
    this.cancelExportOnLeave=()=>this.exportController?.abort();window.addEventListener('pagehide',this.cancelExportOnLeave);
    this.gemBar=this.container.querySelector('.run-replay-gem');
    this.bufferStatus=this.container.querySelector('.run-replay-buffer-status');
    this.seek.addEventListener('input',()=>this.seekPosition(Number(this.seek.value)));
    this.container.addEventListener('click',event=>{
      const button=event.target.closest('button');if(!button)return;
      if(button.dataset.export){void this.exportReplay(button.dataset.exportView,button.dataset.export);return;}
      if(button.dataset.view){void this.setMode(button.dataset.view).catch(error=>this.fail(error));return;}
      if(button.dataset.rate){this.speed=Number(button.dataset.rate);this.container.querySelector('[data-export-speed]').textContent=`${this.speed}×`;this.lastFrame=performance.now();for(const b of this.container.querySelectorAll('[data-rate]'))b.setAttribute('aria-pressed',String(b===button));}
      const command=button.dataset.command;
      if(command==='play')this.togglePlay();
      if(command==='gem-earlier')this.seekMove(Math.max(0,this.gemMove-300));
      if(command==='gem-return')this.seekMove(this.gemMove);
      if(command==='gem-close'){this.gemBar.hidden=true;this.playButton.focus({preventScroll:true});}
      if(command==='cancel-export')this.exportController?.abort();
      if(command==='previous'||command==='next')this.step(command==='previous'?-1:1);
      if(command==='live'){this.setFollowing(this.updateError||!this.following);if(this.following){this.pause();this.pendingSeek=null;if(this.pages){this.goToPage(this.totalActions+1);return;}this.catchupToLive=!this.complete;this.draw(this.movie?.duration||0);void this.refresh({background:Boolean(this.movie)}).catch(error=>this.fail(error));}}
      if(!this.agentCamera.checked&&command==='center')this.view?.center();
      if(!this.agentCamera.checked&&(command==='zoom-in'||command==='zoom-out'))this.view?.renderer.zoomBy(command==='zoom-in'?.8:1.25);
      if(command==='fullscreen')void(document.fullscreenElement?document.exitFullscreen():this.container.requestFullscreen()).catch(error=>this.fail(error));
    });
    this.container.addEventListener('keydown',event=>{
      if(event.target.closest('input, summary')||event.metaKey||event.ctrlKey||event.altKey||!this.movie)return;
      const key=event.key.toLowerCase();if(!['k',' ','j','l',',','.','home','end'].includes(key))return;
      if(key===' '&&event.target.closest('button')&&event.target!==this.playButton)return;
      event.preventDefault();event.stopPropagation();this.setFollowing(false);
      if(['k',' '].includes(key)){if(!event.repeat)this.togglePlay();}else if([',','.'].includes(key))this.step(key===','?-1:1);
      else if(key==='home'||key==='end')this.seekPosition(key==='home'?0:this.totalActions+1);
      else{this.pause();this.pendingSeek=null;this.skipTime(key==='j'?-5000:5000);}
    });
    this.resize=new ResizeObserver(()=>{if(this.mode==='3d'){this.view?.renderer.resize();if(this.agentCamera.checked)this.draw(this.time);}else this.fitAscii();});this.resize.observe(this.stage);
  }
  button(command){return this.container.querySelector(`[data-command="${command}"]`);}
  setFollowing(value){
    this.following=value;
    if(value)this.gemBar.hidden=true;
    else this.catchupToLive=false;
    this.button('live').setAttribute('aria-pressed',String(value));
  }
  async update(run){
    const changed=this.run&&run.history_epoch!==this.run.history_epoch;this.run=run;
    this.container.querySelector('.run-replay-source').title=`Agent observations: ${run.observation_mode==='vision'?'Vision':'ASCII'}`;
    if(!this.started){
      this.started=true;
      this.mode=run.observation_mode==='vision'?'3d':'ascii';
      this.restoreMove=savedReplayMove(this.id,run);
      this.setFollowing(this.restoreMove==null&&Boolean(run.runner_active));
      this.updateModeUI();
      await this.refresh();
    }
    else if(changed){
      this.gemBar.hidden=true;this.restoreMove=null;this.savedMove=null;
      this.generation++;this.pages=null;this.pageRequest=null;this.checkedWindows=false;this.pendingSeek=null;this.pause();this.refreshing=null;
      await this.refresh({background:Boolean(this.movie),restart:true});
    }
    else if(this.pages){
      this.totalActions=Math.max(this.totalActions,run.action_count);
      this.seek.max=String(this.totalActions+1);this.transport();
      if(this.following&&!this.playing&&!this.pageRequest&&this.totalActions>this.actionCount)this.goToPage(this.actionCount+1,{play:true});
    }
    else if(!this.movie||!this.complete||run.action_count>this.actionCount)await this.refresh({background:Boolean(this.movie)});
  }
  refresh(options={}){
    if(this.refreshing)return this.refreshing;
    const task=this.load(options).finally(()=>{if(this.refreshing===task)this.refreshing=null;});
    this.refreshing=task;return task;
  }
  async load({background=false,restart=false}={}){
    const generation=this.generation;
    if(!background){this.busy=true;this.notice.hidden=false;this.notice.classList.remove('replay-error');this.notice.querySelector('span').textContent='Loading run…';this.notice.querySelector('progress').value=0;this.playButton.disabled=true;}
    const [{locateReplay},{replayAscii,asciiFrameAt}]=await Promise.all([import('../../replays/v1/movie.mjs'),import('./replay-ascii.mjs')]);
    this.locate=locateReplay;this.replayAscii=replayAscii;this.asciiFrameAt=asciiFrameAt;
    do {
      const query=new URLSearchParams({after:this.actionCount??-1,epoch:this.epoch||'',templates:this.movie?.templates.length||0,layouts:this.movie?.layouts.length||0,limit:this.movie?256:32});
      if(restart){query.set('after','-1');query.delete('epoch');}
      if(!this.checkedWindows&&this.run.observation_mode!=='vision'&&this.run.action_count>=2048){
        const move=this.movie&&!restart?this.locate(this.movie,this.time).clip.move:(this.restoreMove??0);
        query.set('window',this.following?'live':String(move));
        if(!this.movie&&this.run.display?.level&&this.mode==='ascii'&&this.following){
          const pre=document.createElement('pre');pre.textContent=this.run.display.level;this.ascii.replaceChildren(pre);this.fitAscii();
        }
        this.notice.querySelector('span').textContent='Preparing replay…';
      }
      const response=await benchmarkFetch(`${this.chunkPath}?${query}`),data=await response.json();if(!response.ok)throw new Error(data.error||'Could not load replay.');if(generation!==this.generation)return;
      if(data.windowed){
        const resume=Boolean(this.playing&&!restart),previous=this.movie&&!restart?this.locate(this.movie,this.time):null;
        this.pause();
        if(data.world)this.installWorld(data.world);
        this.asciiCache.clear();this.asciiKey=null;
        this.pages=new ReplayPages(this.chunkPath,data);
        this.epoch=data.epoch;this.totalActions=data.total_action_count;
        let position=this.restoreMove??0;
        if(this.following)position=this.totalActions+1;
        else if(previous)position=previous.clip.move+previous.local/previous.clip.duration;
        this.showPage(data,Math.max(data.from,Math.min(position,data.action_count+1)));
        if(resume)this.startPlayback();
        if(this.mode==='3d'){await this.ensureView();this.draw(this.time);}
        return;
      }
      if(query.has('window'))this.checkedWindows=true;
      // A cold fallback reader can be behind our cursor. Keep the existing
      // movie and position intact until it can return a contiguous extension.
      if(this.movie&&!restart&&data.epoch===this.epoch&&data.from===0){
        if(data.action_count>=this.actionCount||data.action_count<=this.rebuildingThrough)throw new Error('Replay reader could not continue this buffer.');
        this.rebuildingThrough=data.action_count;
        await new Promise(resolve=>setTimeout(resolve,150));
        continue;
      }
      this.rebuildingThrough=-1;restart=false;
      await this.acceptChunk(data);if(generation!==this.generation)return;
      // Yield to playback and input before requesting the next verified batch.
      if(!data.complete)await new Promise(resolve=>setTimeout(resolve,0));
    } while(!this.complete&&!this.disposed&&generation===this.generation);
  }
  installWorld(world){
    world.blocks=world.blocks.map(block=>({...block,visual:{...block.visual,...(block.visual?.modelUrl?{modelUrl:new URL(block.visual.modelUrl,new URL('/level-data/v2/main-world/world.json',location.href)).href}:{})}}));
    world.blockDefinitions=new Map(world.blocks.map(block=>[block.id,block]));this.world=world;
    this.roomLabels=new Map(world.rooms.map(room=>[room.fileName,room.position.join('x')]));
  }
  showPage(page,position){
    const changed=this.movie!==page.movie;
    this.movie=page.movie;this.actionCount=page.action_count;this.totalActions=Math.max(this.totalActions,page.total_action_count);
    this.complete=true;this.pendingSeek=null;this.updateError=false;
    this.seek.max=String(this.totalActions+1);this.seek.disabled=false;this.playButton.disabled=false;
    this.busy=false;this.notice.hidden=true;this.button('live').title='Follow new moves automatically';
    if(changed&&this.view){
      const {renderer,lastCamera}=this.view;
      const pan=!this.agentCamera.checked&&lastCamera?[renderer.target.x-lastCamera[0],renderer.target.z-lastCamera[1]]:null;
      this.view.setMovie(this.movie);
      if(pan){renderer.target.x=this.view.lastCamera[0]+pan[0];renderer.target.z=this.view.lastCamera[1]+pan[1];}
    }
    this.draw(replayBufferTime(this.movie,position-page.from));this.updateBuffer();
  }
  goToPage(position,{play=false,skip=0}={}){
    const move=Math.min(this.totalActions,Math.floor(position));
    const from=this.movie.clips[0].move;
    if(move>=from&&move<=this.actionCount){
      this.pageRequest=null;this.pendingSeek=null;this.updateError=false;
      this.draw(replayBufferTime(this.movie,position-from));this.updateBuffer();
      if(play)this.startPlayback();
      return;
    }
    this.pageRequest={move,position,skip,retries:0};
    this.pendingSeek=position;
    this.playing=play;this.waitingForBuffer=play;this.transport();this.updateBuffer();
    if(!this.requestingPage)void this.loadPages();
  }
  async loadPages(){
    this.requestingPage=true;
    try{
      // Collapse rapid scrubbing into the newest requested position. A slow
      // reply must never rewind the playhead after another seek.
      while(this.pageRequest&&!this.disposed){
        const request=this.pageRequest;
        try{
          const page=await this.pages.get(request.move);
          if(request!==this.pageRequest||this.disposed)continue;
          this.showPage(page,request.position);
          this.pageRequest=null;
          if(request.skip)this.skipTime(request.skip);
          if(this.playing)this.startPlayback();
        }catch(error){
          if(request!==this.pageRequest||this.disposed)continue;
          if(request.retries++<1){
            await new Promise(resolve=>setTimeout(resolve,350));
            continue;
          }
          this.pageRequest=null;this.pendingSeek=null;this.pause();this.fail(error);
        }
      }
    }finally{this.requestingPage=false;}
  }
  skipTime(delta){
    const time=this.time+delta,first=this.movie.clips[0].move;
    if(this.pages&&time<0&&first>0)this.goToPage(first-.000001,{skip:time});
    else if(this.pages&&time>this.movie.duration&&this.actionCount<this.totalActions)this.goToPage(this.actionCount+1,{skip:time-this.movie.duration});
    else{this.pageRequest=null;this.draw(time);this.updateBuffer();}
  }
  async acceptChunk(data){
    const append=Boolean(this.movie&&data.from>0&&data.epoch===this.epoch),oldDuration=this.movie?.duration||0;
    if(data.world)this.installWorld(data.world);
    this.movie=appendReplayChunk(this.movie,this.epoch,data);this.actionCount=data.action_count;this.totalActions=data.total_action_count;this.epoch=data.epoch;this.complete=data.complete;
    if(!append){this.asciiCache.clear();this.asciiKey=null;this.pause();this.pendingSeek=null;this.catchupToLive=this.following&&!this.complete;this.time=this.following&&this.complete?this.movie.duration:0;}
    this.updateBuffer();
    if(this.view){if(append){this.view.movie=this.movie;this.view.gemState.gems=this.movie.gems;}else this.view.setMovie(this.movie);}
    if(this.mode==='3d')await this.ensureView();if(this.disposed)return;
    this.seek.max=String(this.totalActions+1);this.seek.disabled=false;this.playButton.disabled=false;this.busy=false;this.notice.hidden=true;
    this.updateError=false;this.button('live').title='Follow new moves automatically';
    if(this.pendingSeek!=null&&this.pendingSeek<=this.movie.clips.length){this.time=replayBufferTime(this.movie,this.pendingSeek);this.pendingSeek=null;}
    if(this.complete&&this.catchupToLive&&this.following){this.time=this.movie.duration;this.catchupToLive=false;}
    this.draw(this.time);this.updateBuffer();
    if(this.waitingForBuffer&&this.playing&&this.pendingSeek==null)this.startPlayback();
    else if(append&&this.following&&!this.catchupToLive&&this.movie.duration>oldDuration&&!this.playing)this.startPlayback();
  }
  updateBuffer(){
    if(this.pages){
      this.seek.style.setProperty('--buffered',`${100*(this.actionCount+1)/(this.totalActions+1)}%`);
      this.seek.dataset.buffered=String(this.movie.clips.length);
      this.bufferStatus.hidden=this.pendingSeek==null&&!this.updateError;
      this.bufferStatus.textContent=this.updateError?'Loading interrupted · seek or click Live to retry':'Buffering…';
      return;
    }
    const percent=100*(this.actionCount+1)/(this.totalActions+1);
    this.seek.style.setProperty('--buffered',`${percent}%`);this.seek.dataset.buffered=String(this.actionCount+1);
    this.notice.querySelector('progress').value=percent;this.notice.querySelector('span').textContent=`Loading run · ${Math.floor(percent)}%`;
    this.bufferStatus.hidden=Boolean(this.complete)&&this.pendingSeek==null;
    this.bufferStatus.textContent=this.updateError?'Loading interrupted · retry with Live':`${this.pendingSeek!=null||this.waitingForBuffer?'Buffering':'Loading'} · ${Math.floor(percent)}%`;
  }
  seekPosition(position){
    if(!this.movie)return;position=Math.max(0,Math.min(this.totalActions+1,position));this.setFollowing(false);this.pause();if(this.pages){this.goToPage(position);return;}this.pendingSeek=position>this.movie.clips.length?position:null;
    this.draw(replayBufferTime(this.movie,position));this.updateBuffer();
  }
  async ensureView(){
    if(this.view)return;if(this.creatingView)return this.creatingView;
    this.creatingView=(async()=>{
      const [{ReplayView},{prepareBrowserModels,paintLoadProgress},{installFlyoverControls},{ReplayRoomVisibility}]=await Promise.all([
        import('../../replays/v1/view.mjs'),import('../../ui/browser-world.mjs'),import('../../ui/flyover-controls.mjs'),import('./replay-room-visibility.mjs')]);
      await prepareBrowserModels(new Set(this.world.blocks.map(block=>block.visual?.modelUrl).filter(Boolean)));await paintLoadProgress();
      if(this.disposed)return;
      this.installCameraControls=installFlyoverControls;this.view=new ReplayView(this.canvas,this.world,this.movie);
      this.view.renderer.disposeFlyoverControls();this.view.renderer.disposeFlyoverControls=null;this.roomVisibility=new ReplayRoomVisibility(this.view.renderer);this.syncCameraMode(false);this.view.renderer.resize();
    })().finally(()=>this.creatingView=null);return this.creatingView;
  }
  updateModeUI(){
    for(const button of this.container.querySelectorAll('[data-view]'))if(button.tagName==='BUTTON')button.setAttribute('aria-pressed',String(button.dataset.view===this.mode));
    this.stage.dataset.view=this.mode;this.ascii.hidden=this.mode!=='ascii';this.container.querySelector('.run-replay-settings').hidden=this.mode!=='3d';
  }
  async setMode(mode){
    if(this.mode===mode)return;this.mode=mode;this.updateModeUI();
    if(this.movie&&mode==='3d')await this.ensureView();this.syncCameraMode(false);this.view?.renderer.resize();this.asciiKey=null;this.draw(this.time);
  }
  syncCameraMode(redraw=true){
    const locked=this.agentCamera.checked;this.container.querySelector('.run-replay-free-camera').hidden=locked;
    this.canvas.setAttribute('aria-label',locked?'Animated run replay. Following the agent camera.':'Animated run replay. Drag to orbit; Q and E zoom.');this.canvas.dataset.agentCamera=String(locked);
    if(!this.view)return;const renderer=this.view.renderer;renderer.disposeFlyoverControls?.();renderer.disposeFlyoverControls=null;renderer.cancelCameraMotion();
    if(!locked&&this.mode==='3d')renderer.disposeFlyoverControls=this.installCameraControls(renderer,{window:this.container,document});if(redraw)this.draw(this.time);
  }
  fail(error){
    this.updateError=true;
    if(this.movie){this.button('live').title=`Update failed: ${error.message} Click Live to retry.`;this.updateBuffer();this.bufferStatus.hidden=false;return;}
    this.pause();this.busy=false;this.notice.hidden=false;this.notice.classList.add('replay-error');this.notice.querySelector('span').textContent=`${error.message} Click Live to retry.`;
    if(this.mode==='ascii'&&this.run?.display?.level){
      const pre=document.createElement('pre');
      pre.textContent=this.run.display.level;
      this.ascii.replaceChildren(pre);this.fitAscii();
    }
  }
  draw(time){
    if(!this.movie)return;let location=this.locate(this.movie,time);this.time=location.time;
    if(this.mode==='ascii')void this.drawAscii(location).catch(error=>this.fail(error));
    else if(this.view){
      const renderer=this.view.renderer;
      if(this.agentCamera.checked){applyAgentCamera(renderer,sampleAgentCamera(location.clip,location.local));if(this.view.lastCamera){renderer.target.x=this.view.lastCamera[0];renderer.target.z=this.view.lastCamera[1];}}
      renderer.renderSuspended=(renderer.renderSuspended||0)+1;
      try{location=this.view.show(time);this.roomVisibility.update(this.neighbors.checked,this.view.scene,location);}finally{renderer.renderSuspended--;}
      renderer.render();
    }
    this.transport(location);
  }
  async drawAscii({clip,local}){
    const frame=this.asciiFrameAt(clip,local),key=`${this.epoch}:${clip.move}:${frame.at}`;if(this.asciiKey===key)return;this.asciiKey=key;
    let rendered=this.asciiCache.get(key);if(!rendered){rendered=await this.replayAscii(this.movie,this.world,clip,local);this.asciiCache.set(key,rendered);while(this.asciiCache.size>100)this.asciiCache.delete(this.asciiCache.keys().next().value);}
    if(this.asciiKey!==key||this.mode!=='ascii')return;
    const pre=document.createElement('pre');
    for(const pixels of rendered.pixels){const row=document.createElement('div');let span,color;
      for(const pixel of pixels){if(!span||color!==pixel.color){span=document.createElement('span');color=pixel.color;span.style.color=color;row.append(span);}span.textContent+=pixel.glyph;}pre.append(row);}
    this.ascii.replaceChildren(pre);this.ascii.dataset.replayMove=String(clip.move);this.fitAscii();
  }
  fitAscii(){
    // Use the world's fixed tile grid, never the current projection's bounds.
    // Camera turns and live moves must not zoom the letters in or out.
    const cells=4*Math.max(this.world?.roomWidth||16,this.world?.roomHeight||16);
    this.ascii.style.fontSize=`${Math.max(3,Math.min(12,(this.stage.clientWidth-28)/(cells*.61),(this.stage.clientHeight-28)/(cells*.86)))}px`;
  }
  transport(location=this.movie&&this.locate(this.movie,this.time)){
    if(!location)return;const{clip,local,index}=location;
    const position=this.pendingSeek??(clip.move+local/clip.duration);
    if(this.pages&&this.pendingSeek==null){
      const saved=this.following?null:clip.move;
      if(saved!==this.savedMove){
        this.savedMove=saved;
        saveReplayMove(this.id,this.epoch,saved);
      }
    }
    const progress=this.pages?position:Math.min(position,this.movie.clips.length);
    this.seek.value=String(position);this.seek.style.setProperty('--played',`${100*progress/(this.totalActions+1)}%`);
    const value=`Move ${Math.min(this.totalActions,Math.floor(position))} of ${this.totalActions}`;
    this.seek.setAttribute('aria-valuetext',this.pages?value:`${value}, buffered through move ${this.actionCount}`);
    this.container.querySelector('output').textContent=this.pages?`${clip.move.toLocaleString()} / ${this.totalActions.toLocaleString()}`:`${clock(this.time)} / ${this.complete?clock(this.movie.duration):'…'}`;
    this.playButton.setAttribute('aria-label',this.playing?'Pause':'Play');this.playButton.querySelector('path').setAttribute('d',this.playing?pauseIcon:playIcon);
    this.button('previous').disabled=position<=0;this.button('next').disabled=position>=this.totalActions+1;
    const room=this.roomLabels.get(local>=clip.settledAt?clip.to:clip.room);
    this.container.querySelector('.run-replay-source').textContent=`${room||'—'} · move ${clip.move.toLocaleString()}`;
    this.onPosition({move:clip.move,room,index:this.pages?clip.move:index,mode:this.mode});
  }
  togglePlay(){if(!this.movie||this.busy)return;this.setFollowing(false);if(this.playing){this.pause();this.updateBuffer();return;}if(this.complete&&this.time>=this.movie.duration&&this.pendingSeek==null){
      if(this.pages){this.goToPage(this.actionCount<this.totalActions?this.actionCount+1:0,{play:true});return;}
      this.draw(0);
    }this.startPlayback();}
  startPlayback(){
    if((this.playing&&!this.waitingForBuffer)||!this.movie||document.hidden||!this.container.getClientRects().length)return;
    if(this.pendingSeek!=null||(!this.complete&&this.time>=this.movie.duration)){this.playing=true;this.waitingForBuffer=true;this.transport();this.updateBuffer();return;}
    if(this.time>=this.movie.duration){this.pause();return;}
    if(this.pages&&this.actionCount<this.totalActions)void this.pages.get(this.actionCount+1).catch(()=>{ /* Retry at the boundary. */ });
    this.playing=true;this.waitingForBuffer=false;this.lastFrame=performance.now();this.transport();this.updateBuffer();
    const tick=now=>{if(!this.playing)return;const time=this.time+Math.max(0,now-this.lastFrame)*this.speed;this.lastFrame=now;this.draw(time);
      if(this.time>=this.movie.duration){
        if(this.pages&&this.actionCount<this.totalActions)this.goToPage(this.actionCount+1,{play:true});
        else if(this.complete)this.pause();else{this.waitingForBuffer=true;this.updateBuffer();}}else this.frame=requestAnimationFrame(tick);};this.frame=requestAnimationFrame(tick);
  }
  pause(){this.playing=false;this.waitingForBuffer=false;cancelAnimationFrame(this.frame);this.view?.renderer.cancelCameraMotion();this.transport();}
  step(direction){if(!this.movie)return;const{clip}=this.locate(this.movie,this.time),index=clip.move;this.seekPosition(direction<0?this.time>clip.start?index:Math.max(0,index-1):Math.min(this.totalActions+1,index+1));}
  seekMove(move){this.seekPosition(move);}
  seekGem({room,move}){
    if(!this.movie||!Number.isSafeInteger(move)||move<1||move>this.totalActions)return;
    // Stop at the beginning of the credited command so Play shows the pickup.
    this.seekMove(move);
    this.gemMove=move;
    this.gemBar.querySelector('span').textContent=`◆ ${room} · Move ${move.toLocaleString()}`;
    this.button('gem-earlier').textContent=move<=300?'From the start':'300 moves earlier';
    this.gemBar.hidden=false;
    this.playButton.focus({preventScroll:true});
    this.container.scrollIntoView({block:'center',behavior:'instant'});
  }
  async exportReplay(mode,format){
    if(this.exportController)return;
    const controller=new AbortController();this.exportController=controller;
    const status=this.exportStatus,link=status.querySelector('a'),cancel=this.button('cancel-export');status.hidden=false;cancel.hidden=false;link.hidden=true;
    if(this.exportURL){URL.revokeObjectURL(this.exportURL);this.exportURL=null;}
    for(const menu of this.container.querySelectorAll('details'))menu.open=false;
    for(const button of this.container.querySelectorAll('[data-export]'))button.disabled=true;
    const progress=({percent=0,message})=>{status.querySelector('progress').value=percent;status.querySelector('span').textContent=message;};
    progress({message:'Preparing export…'});
    try{
      const {exportRunReplay}=await import('./replay-export.mjs');
      const {blob,extension,speed}=await exportRunReplay(this,{mode,format,signal:controller.signal,onProgress:progress});controller.signal.throwIfAborted();
      this.exportURL=URL.createObjectURL(blob);link.href=this.exportURL;link.download=`${this.id}-${mode}-${speed}x.${extension}`;link.hidden=false;
      progress({percent:100,message:`${mode==='3d'?'3D':'ASCII'} ${extension.toUpperCase()} ready · ${(blob.size/1024/1024).toFixed(1)} MB`});link.click();
    }catch(error){progress({message:controller.signal.aborted?'Export cancelled.':`Export failed: ${error.message}`});}
    finally{this.exportController=null;cancel.hidden=true;for(const button of this.container.querySelectorAll('[data-export]'))button.disabled=false;}
  }
  dispose(){this.disposed=true;this.generation++;this.pause();this.exportController?.abort();if(this.exportURL)URL.revokeObjectURL(this.exportURL);document.removeEventListener('pointerdown',this.outsideMenu);window.removeEventListener('pagehide',this.cancelExportOnLeave);this.resize.disconnect();this.view?.renderer.disposeFlyoverControls?.();this.view?.scene?.dispose();this.view?.sceneCache?.clear();}
}
