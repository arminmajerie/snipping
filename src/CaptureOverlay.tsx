import { createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

type Mode = 'rectangle' | 'freeform' | 'window' | 'fullscreen' | 'video';
type WindowBox = { x: number; y: number; width: number; height: number; title: string };
type Payload = { data_url: string; x: number; y: number; width: number; height: number; mode: Mode; windows: WindowBox[]; interval_ms: number };
type Point = { x: number; y: number };
type Rect = { x: number; y: number; width: number; height: number };

export default function CaptureOverlay() {
  const [payload, setPayload] = createSignal<Payload>();
  const [selection, setSelection] = createSignal<Rect>();
  const [points, setPoints] = createSignal<Point[]>([]);
  const [dragging, setDragging] = createSignal(false);
  const [ready, setReady] = createSignal(false);
  const [recording, setRecording] = createSignal(false);
  const [paused, setPaused] = createSignal(false);
  const [recordingError, setRecordingError] = createSignal('');
  let canvas: HTMLCanvasElement | undefined;
  let image: HTMLImageElement | undefined;
  let start: Point = { x: 0, y: 0 };

  const redraw = () => {
    const c = canvas, p = payload(); if (!c || !p || !image) return;
    c.width = p.width; c.height = p.height; const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, c.width, c.height);
    if (p.mode !== 'video') ctx.drawImage(image, 0, 0);
    if (p.mode === 'video') {
      ctx.save(); ctx.strokeStyle = '#ff654e'; ctx.lineWidth = 3; ctx.setLineDash([8, 5]);
      ctx.strokeRect(1.5, 1.5, Math.max(0, c.width - 3), Math.max(0, c.height - 3)); ctx.restore();
      return;
    }
    const rect = selection(); const path = points();
    if (!rect && path.length < 2) { ctx.fillStyle = 'rgba(10,18,32,.54)'; ctx.fillRect(0, 0, c.width, c.height); return; }
    ctx.fillStyle = 'rgba(10,18,32,.54)'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.save(); ctx.globalCompositeOperation = 'destination-out'; ctx.beginPath();
    if (p.mode === 'freeform' && path.length > 2) { ctx.moveTo(path[0].x, path[0].y); path.slice(1).forEach(point => ctx.lineTo(point.x, point.y)); ctx.closePath(); ctx.fill(); }
    else if (rect) ctx.clearRect(rect.x, rect.y, rect.width, rect.height);
    ctx.restore();
    if (p.mode === 'freeform' && path.length > 1) { ctx.strokeStyle = '#ff654e'; ctx.lineWidth = 3; ctx.setLineDash([8,5]); ctx.beginPath(); ctx.moveTo(path[0].x,path[0].y); path.slice(1).forEach(point=>ctx.lineTo(point.x,point.y)); ctx.stroke(); }
    else if (rect) { ctx.strokeStyle='#ff654e'; ctx.lineWidth=3; ctx.setLineDash([8,5]); ctx.strokeRect(rect.x,rect.y,rect.width,rect.height); }
  };
  // Redraw after Solid has committed selection/recording state. The first
  // payload arrives asynchronously from the native selector, so drawing
  // immediately after setSelection() can otherwise use the previous state
  // and leave the selected frame dimmed with no visible controls.
  createEffect(() => { payload(); selection(); points(); ready(); recording(); paused(); redraw(); });
  const point = (event: PointerEvent): Point => { const c=canvas!,r=c.getBoundingClientRect(); return {x:(event.clientX-r.left)*c.width/r.width,y:(event.clientY-r.top)*c.height/r.height}; };
  const normalize = (a: Point,b: Point): Rect => ({x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.abs(b.x-a.x),height:Math.abs(b.y-a.y)});
  const down = (event: PointerEvent) => { const p=payload(); if(!ready()||!p||p.mode==='video')return; start=point(event); setDragging(true); if(p.mode==='freeform')setPoints([start]); else setSelection({x:start.x,y:start.y,width:0,height:0}); };
  const move = (event: PointerEvent) => { if(!dragging())return; const p=payload(),next=point(event); if(p?.mode==='freeform')setPoints([...points(),next]); else setSelection(normalize(start,next)); };
  const windowRect = (click: Point) => { const p=payload(); if(!p)return; const windows=p.windows.map(w=>({...w,x:w.x-p.x,y:w.y-p.y})).filter(w=>click.x>=w.x&&click.x<=w.x+w.width&&click.y>=w.y&&click.y<=w.y+w.height); const w=windows.at(-1); if(w)setSelection({x:w.x,y:w.y,width:w.width,height:w.height}); };
  const finish = async () => {
    if(!dragging())return; setDragging(false); const p=payload(),c=canvas; if(!p||!c)return;
    if(p.mode==='window') { windowRect(start); await new Promise(resolve=>requestAnimationFrame(resolve)); }
    const rect=selection(), path=points(); if(p.mode==='freeform'&&path.length<3)return; if(p.mode!=='freeform'&&(!rect||rect.width<4||rect.height<4))return;
    let box=rect; if(p.mode==='freeform'){const xs=path.map(v=>v.x),ys=path.map(v=>v.y);box={x:Math.min(...xs),y:Math.min(...ys),width:Math.max(...xs)-Math.min(...xs),height:Math.max(...ys)-Math.min(...ys)}}
    if(!box)return;
    if(p.mode==='video'){setSelection(box);setReady(true);return;}
    const out=document.createElement('canvas');out.width=Math.round(box.width);out.height=Math.round(box.height);const ctx=out.getContext('2d')!;
    if(p.mode==='freeform'){ctx.save();ctx.beginPath();ctx.moveTo(path[0].x-box.x,path[0].y-box.y);path.slice(1).forEach(v=>ctx.lineTo(v.x-box.x,v.y-box.y));ctx.closePath();ctx.clip();}
    ctx.drawImage(c,box.x,box.y,box.width,box.height,0,0,out.width,out.height);if(p.mode==='freeform')ctx.restore();setReady(false);await invoke('finish_capture',{dataUrl:out.toDataURL('image/png')});
  };
  const startGif=async()=>{let p=payload();if(!p){try{const pending=await invoke<Payload|null>('get_pending_capture');if(pending){p=pending;setPayload(pending);setSelection({x:0,y:0,width:pending.width,height:pending.height});}}catch(error){setRecordingError(String(error));return;}}const box=selection() ?? (p ? {x:0,y:0,width:p.width,height:p.height} : undefined);if(!p||!box||recording())return;setRecordingError('');setRecording(true);setPaused(false);setReady(false);try{await invoke('start_recording',{x:Math.round(box.x)+p.x,y:Math.round(box.y)+p.y,width:Math.round(box.width),height:Math.round(box.height),interval_ms:p.interval_ms});}catch(error){setRecording(false);setReady(true);setRecordingError(String(error));console.error('Could not start GIF recording',error);}};
  const stopGif=()=>{setRecording(false);void invoke('stop_recording');};
  const togglePause=()=>{const next=!paused();setPaused(next);void invoke('set_recording_paused',{paused:next});};
  const cancel=()=>{setReady(false);if(recording())stopGif();else void invoke('cancel_capture')};
  onMount(async()=>{const applyPayload=(next:Payload)=>{setPayload(next);setSelection(next.mode==='video'?{x:0,y:0,width:next.width,height:next.height}:undefined);setPoints([]);setRecording(false);setPaused(false);const img=new Image();img.onload=()=>{image=img;if(next.mode==='fullscreen'){setReady(false);void invoke('finish_capture',{dataUrl:next.data_url});return}setReady(true);redraw()};img.onerror=()=>{if(next.mode==='video'){setReady(true);return}setRecordingError('The captured image failed to load. Press Exit or Esc to cancel.')};img.src=next.data_url};const unlistenStarted=await listen('capture-started',()=>{setPayload(undefined);setSelection(undefined);setPoints([]);setReady(false);setRecording(false);setPaused(false);setRecordingError('');image=undefined});const unlisten=await listen<Payload>('capture-ready',event=>applyPayload(event.payload));const poll=window.setInterval(()=>{if(payload())return;void invoke<Payload|null>('get_pending_capture').then(pending=>{if(pending)applyPayload(pending)}).catch(()=>{});},150);try{const pending=await invoke<Payload|null>('get_pending_capture');if(pending)applyPayload(pending);}catch{/* overlay may be opened outside Tauri */}const key=(event:KeyboardEvent)=>{if(event.key==='Escape')cancel();if(event.key==='Enter'&&recording())stopGif();if(event.key===' '&&recording()){event.preventDefault();togglePause()}};window.addEventListener('keydown',key);onCleanup(()=>{void unlistenStarted();void unlisten();window.clearInterval(poll);window.removeEventListener('keydown',key)})});
  return <div class="capture-overlay" classList={{ready:ready(),recording:recording(),'video-live':payload()?.mode==='video'}}>{payload()?.mode !== 'video' && payload() ? <img class="overlay-frame" src={payload()!.data_url} alt="Selected capture area" /> : null}<button class="overlay-exit" aria-label="Exit capture" onClick={cancel}>Exit</button><canvas ref={canvas} onPointerDown={down} onPointerMove={move} onPointerUp={()=>void finish()} onPointerLeave={()=>void finish()}/><div class="overlay-help">{recording()?(paused()?'Paused':'Recording'):payload()?.mode==='video'?'Ready — press Start to record':payload()?.mode==='window'?'Click a window · Esc to cancel':payload()?.mode==='freeform'?'Draw a freeform shape · Esc to cancel':'Drag to capture · Esc to cancel'}</div>{recordingError()?<div class="overlay-error">{recordingError()}</div>:null}{payload()?.mode==='video'&&!recording()?<div class="gif-controls" style={{position:'absolute',left:'50%',bottom:'8px',display:'flex',gap:'8px',padding:'8px 10px',transform:'translateX(-50%)','z-index':9999}}><button aria-label="Start GIF recording" onClick={()=>void startGif()}>▶ Start</button><button onClick={cancel}>Cancel</button></div>:null}{payload()?.mode==='video'&&recording()?<div class="gif-controls" style={{position:'absolute',left:'50%',bottom:'8px',display:'flex',gap:'8px',padding:'8px 10px',transform:'translateX(-50%)','z-index':9999}}><button onClick={togglePause}>{paused()?'▶ Resume':'Ⅱ Pause'}</button><button aria-label="Stop GIF recording" onClick={stopGif}>■ Stop</button></div>:null}</div>;
}
