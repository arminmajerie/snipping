import { For, Show, createEffect, createSignal, onCleanup, onMount } from 'solid-js';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open, save } from '@tauri-apps/plugin-dialog';
import { ArrowRight, Camera, Check, Circle, Crop, Eraser, FileText, Highlighter, ImagePlus, Minus, MousePointer2, Pencil, Redo2, RotateCcw, Save, Scissors, Settings, Share2, Square, TextCursorInput, Undo2, X } from 'lucide-solid';
type Tool = 'select' | 'pen' | 'highlighter' | 'line' | 'arrow' | 'rectangle' | 'ellipse' | 'text' | 'crop' | 'eraser';
type Point = { x: number; y: number };
type Stroke = { tool: Tool; points: Point[]; color: string; width: number; text?: string; eraserShape?: 'circle' | 'square' };
type EditorSnapshot = { image: string; strokes: Stroke[] };
type Rect = { x: number; y: number; width: number; height: number };
type CaptureKind = 'rectangle' | 'freeform' | 'window' | 'fullscreen' | 'video';

const sample = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="720"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="#d8e9ff"/><stop offset="1" stop-color="#f8d7c9"/></linearGradient></defs><rect width="1200" height="720" fill="url(#g)"/><rect x="120" y="100" width="960" height="520" rx="24" fill="white" opacity=".88"/><text x="180" y="190" font-family="sans-serif" font-size="24" fill="#75839a">DESKTOP CAPTURE</text><text x="180" y="290" font-family="sans-serif" font-weight="700" font-size="72" fill="#17233d">Make ideas visible.</text><text x="180" y="355" font-family="sans-serif" font-size="28" fill="#5e6d83">A clean starting point for your next snip.</text><circle cx="180" cy="480" r="38" fill="#ff7b62"/><circle cx="280" cy="480" r="38" fill="#ffd166"/><circle cx="380" cy="480" r="38" fill="#5bc0a8"/></svg>`);
const tools: { id: Tool; label: string; icon: any; key?: string }[] = [
  { id: 'select', label: 'Pointer', icon: MousePointer2, key: 'V' }, { id: 'pen', label: 'Pen', icon: Pencil, key: 'P' },
  { id: 'highlighter', label: 'Highlighter', icon: Highlighter, key: 'H' }, { id: 'line', label: 'Line', icon: Minus, key: 'L' }, { id: 'arrow', label: 'Arrow', icon: ArrowRight, key: 'A' },
  { id: 'rectangle', label: 'Rectangle', icon: Square, key: 'R' }, { id: 'ellipse', label: 'Ellipse', icon: Circle, key: 'O' },
  { id: 'text', label: 'Text', icon: TextCursorInput, key: 'T' }, { id: 'crop', label: 'Crop', icon: Crop }, { id: 'eraser', label: 'Eraser', icon: Eraser }
];
const CopySvgIcon = () => <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M20.829 12.861c.171-.413.171-.938.171-1.986s0-1.573-.171-1.986a2.25 2.25 0 0 0-1.218-1.218c-.413-.171-.938-.171-1.986-.171H11.1c-1.26 0-1.89 0-2.371.245a2.25 2.25 0 0 0-.984.984C7.5 9.209 7.5 9.839 7.5 11.1v6.525c0 1.048 0 1.573.171 1.986c.229.551.667.99 1.218 1.218c.413.171.938.171 1.986.171s1.573 0 1.986-.171m7.968-7.968a2.25 2.25 0 0 1-1.218 1.218c-.413.171-.938.171-1.986.171s-1.573 0-1.986.171a2.25 2.25 0 0 0-1.218 1.218c-.171.413-.171.938-.171 1.986s0 1.573-.171 1.986a2.25 2.25 0 0 1-1.218 1.218m7.968-7.968a11.68 11.68 0 0 1-7.75 7.9l-.218.068M16.5 7.5v-.9c0-1.26 0-1.89-.245-2.371a2.25 2.25 0 0 0-.983-.984C14.79 3 14.16 3 12.9 3H6.6c-1.26 0-1.89 0-2.371.245a2.25 2.25 0 0 0-.984.984C3 4.709 3 5.339 3 6.6v6.3c0 1.26 0 1.89.245 2.371c.216.424.56.768.984.984c.48.245 1.111.245 2.372.245H7.5"/></svg>;

export default function App() {
  const [image, setImage] = createSignal(sample);
  const [tool, setTool] = createSignal<Tool>('select');
  const [color, setColor] = createSignal('#ff5b45');
  const [width, setWidth] = createSignal(4);
  const [strokes, setStrokes] = createSignal<Stroke[]>([]);
  const [history, setHistory] = createSignal<EditorSnapshot[]>([]);
  const [future, setFuture] = createSignal<EditorSnapshot[]>([]);
  const [original, setOriginal] = createSignal<EditorSnapshot>({ image: sample, strokes: [] });
  const [drawing, setDrawing] = createSignal(false);
  const [captureMode, setCaptureMode] = createSignal(false);
  const [captureKind, setCaptureKind] = createSignal<CaptureKind>('rectangle');
  const [delay, setDelay] = createSignal(0);
  const [customDelay, setCustomDelay] = createSignal('');
  const [customDelayMode, setCustomDelayMode] = createSignal(false);
  const [delayMenu, setDelayMenu] = createSignal(false);
  const [selection, setSelection] = createSignal<Rect | null>(null);
  const [status, setStatus] = createSignal('Ready for a new snip');
  const [settings, setSettings] = createSignal(false);
  const [about, setAbout] = createSignal(false);
  const [autostart, setAutostart] = createSignal(false);
  const [stayInTray, setStayInTray] = createSignal(false);
  const [captureShortcut, setCaptureShortcut] = createSignal('Super+Shift+S');
  const [clipboardFlash, setClipboardFlash] = createSignal(false);
  const [ocrText, setOcrText] = createSignal('');
  const [ocrTable, setOcrTable] = createSignal<string[][]>([]);
  const [ocrMode, setOcrMode] = createSignal<'text' | 'table'>('text');
  const [ocrBusy, setOcrBusy] = createSignal(false);
  const [ocrLanguage, setOcrLanguage] = createSignal('eng');
  const [zoom, setZoom] = createSignal(1);
  const [panning, setPanning] = createSignal(false);
  const [frameSize, setFrameSize] = createSignal({ width: 0, height: 0 });
  const [textMenu, setTextMenu] = createSignal<{ index: number; x: number; y: number } | null>(null);
  const [recentColors, setRecentColors] = createSignal<string[]>([]);
  const [gifInterval, setGifInterval] = createSignal('500');
  const [gifScale, setGifScale] = createSignal<'milliseconds' | 'seconds'>('milliseconds');
  const [gifPlaying, setGifPlaying] = createSignal(true);
  const [eraserShape, setEraserShape] = createSignal<'circle' | 'square'>('circle');
  const [eraserMenu, setEraserMenu] = createSignal(false);
  const [selectedText, setSelectedText] = createSignal<number | null>(null);
  const [editingText, setEditingText] = createSignal<number | null>(null);
  const [textBoxes, setTextBoxes] = createSignal<Record<number, Rect>>({});
  const [marchingOffset, setMarchingOffset] = createSignal(0);
  const [canvas, setCanvas] = createSignal<HTMLCanvasElement>();
  let imageElement: HTMLImageElement | undefined;
  let start: Point = { x: 0, y: 0 };
  let textDrag: { index: number; mode: 'move' | 'resize'; start: Point; original: Rect } | undefined;
  let scrollEl: HTMLDivElement | undefined;
  let frameEl: HTMLDivElement | undefined;
  let frameObserver: ResizeObserver | undefined;
  let panDrag: { pointerId: number; startX: number; startY: number; scrollLeft: number; scrollTop: number } | undefined;
  const cloneStrokes = (items: Stroke[]) => items.map(stroke => ({ ...stroke, points: stroke.points.map(point => ({ ...point })) }));
  const currentSnapshot = (): EditorSnapshot => ({ image: image(), strokes: cloneStrokes(strokes()) });
  const recordHistory = () => { setHistory([...history(), currentSnapshot()]); setFuture([]); };
  const textRect = (stroke: Stroke): Rect => { const first = stroke.points[0] ?? { x: 0, y: 0 }; const last = stroke.points.at(-1) ?? first; return { x: Math.min(first.x, last.x), y: Math.min(first.y, last.y), width: Math.max(40, Math.abs(last.x - first.x)), height: Math.max(40, Math.abs(last.y - first.y)) }; };
  const textBox = (index: number, stroke: Stroke): Rect => textBoxes()[index] ?? textRect(stroke);
  const textInputs = new Map<number, HTMLTextAreaElement>();
  const beginTextEditing = (index: number) => { setSelectedText(index); setEditingText(index); requestAnimationFrame(() => { const input = textInputs.get(index); input?.focus(); input?.setSelectionRange(input.value.length, input.value.length); }); };
  const autoSizeText = (stroke: Stroke, value: string, current: Rect): Rect => { const c = canvas(); const context = c?.getContext('2d'); const fontSize = Math.max(14, stroke.width * 5); if (!context) return current; context.font = `${fontSize}px sans-serif`; const lines = value.split('\n'); const measuredWidth = Math.max(0, ...lines.map(line => context.measureText(line).width)); return { ...current, width: Math.min(700, Math.max(40, measuredWidth + 16)), height: Math.max(40, lines.length * fontSize * 1.25 + 10) }; };
  const textPointerDown = (event: PointerEvent, index: number, mode: 'move' | 'resize') => { if (event.ctrlKey || event.button === 1 || event.button === 2) return; event.stopPropagation(); if (mode === 'move' && event.detail > 1) { textDrag = undefined; beginTextEditing(index); return; } const stroke = strokes()[index]; if (!stroke) return; setSelectedText(index); recordHistory(); const point = pointFromEvent(event); textDrag = { index, mode, start: point, original: textBox(index, stroke) }; (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId); };
  const textPointerMove = (event: PointerEvent) => { if (!textDrag) return; const point = pointFromEvent(event); const dx = point.x - textDrag.start.x; const dy = point.y - textDrag.start.y; const next = [...strokes()]; const stroke = next[textDrag.index]; if (!stroke) return; const box = textDrag.original; const updated = textDrag.mode === 'move' ? { x: box.x + dx, y: box.y + dy, width: box.width, height: box.height } : { x: box.x, y: box.y, width: Math.max(40, box.width + dx), height: Math.max(40, box.height + dy) }; stroke.points = [{ x: updated.x, y: updated.y }, { x: updated.x + updated.width, y: updated.y + updated.height }]; setTextBoxes(previous => ({ ...previous, [textDrag!.index]: updated })); setStrokes(next); };
  const textPointerUp = (event: PointerEvent) => { if (textDrag) { try { (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId); } catch { /* pointer already released */ } textDrag = undefined; } };
  const zoomWheel = (event: WheelEvent) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    const current = zoom();
    const next = Math.min(8, Math.max(.5, current + (event.deltaY < 0 ? .1 : -.1)));
    if (next === current) return;
    const stage = event.currentTarget as HTMLElement | null;
    const wrapper = scrollEl?.getBoundingClientRect();
    if (!stage || !wrapper) { setZoom(next); return; }
    const contentX = (event.clientX - wrapper.left) / current;
    const contentY = (event.clientY - wrapper.top) / current;
    setZoom(next);
    requestAnimationFrame(() => {
      // Keep the content point under the cursor fixed while zooming. The
      // stage is the scroll container; the wrapper supplies the content rect.
      stage.scrollLeft = wrapper.left + stage.scrollLeft - event.clientX + contentX * next;
      stage.scrollTop = wrapper.top + stage.scrollTop - event.clientY + contentY * next;
    });
  };
  const panStart = (event: PointerEvent) => {
    if (event.button !== 1 && !(event.button === 0 && event.ctrlKey)) return;
    const stage = event.currentTarget as HTMLElement;
    event.preventDefault(); event.stopPropagation();
    setPanning(true);
    panDrag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, scrollLeft: stage.scrollLeft, scrollTop: stage.scrollTop };
    stage.setPointerCapture(event.pointerId);
  };
  const panMove = (event: PointerEvent) => {
    if (!panDrag) return;
    const stage = event.currentTarget as HTMLElement;
    stage.scrollLeft = panDrag.scrollLeft - (event.clientX - panDrag.startX);
    stage.scrollTop = panDrag.scrollTop - (event.clientY - panDrag.startY);
  };
  const panEnd = (event: PointerEvent) => { if (!panDrag) return; try { (event.currentTarget as HTMLElement).releasePointerCapture(panDrag.pointerId); } catch { /* pointer already released */ } panDrag = undefined; setPanning(false); };
  const setFrameRef = (element: HTMLDivElement) => {
    frameEl = element;
    if (!frameObserver) frameObserver = new ResizeObserver(() => { if (frameEl) setFrameSize({ width: frameEl.offsetWidth, height: frameEl.offsetHeight }); });
    frameObserver.disconnect();
    frameObserver.observe(element);
    setFrameSize({ width: element.offsetWidth, height: element.offsetHeight });
  };
  const deleteText = (index: number) => {
    if (!strokes()[index] || strokes()[index].tool !== 'text') return;
    recordHistory();
    setStrokes(previous => cloneStrokes(previous.filter((_, position) => position !== index)));
    setTextBoxes(previous => { const next: Record<number, Rect> = {}; Object.entries(previous).forEach(([key, value]) => { const position = Number(key); if (position < index) next[position] = value; else if (position > index) next[position - 1] = value; }); return next; });
    const editing = editingText(); if (editing !== null) setEditingText(editing === index ? null : editing > index ? editing - 1 : editing);
    const selected = selectedText(); if (selected !== null) setSelectedText(selected === index ? null : selected > index ? selected - 1 : selected);
    setTextMenu(null);
    setStatus('Deleted text box');
  };
  const recordShortcut = (event: KeyboardEvent) => { if (['Control', 'Alt', 'Shift', 'Meta'].includes(event.key)) { event.preventDefault(); return; } const parts: string[] = []; if (event.ctrlKey) parts.push('Ctrl'); if (event.altKey) parts.push('Alt'); if (event.shiftKey) parts.push('Shift'); if (event.metaKey) parts.push('Super'); const key = event.key === ' ' ? 'Space' : event.key.length === 1 ? event.key.toUpperCase() : event.key; if (!parts.length || !key) return; event.preventDefault(); const value = [...parts, key].join('+'); void invoke('set_capture_shortcut', { shortcut: value }).then(() => { setCaptureShortcut(value); setStatus(`Shortcut changed to ${value}`); }).catch(error => setStatus(String(error))); };
  const displayLayout = () => { const c = canvas(); if (!c) return { x: 1, y: 1, left: 8, top: 8 }; return { x: c.offsetWidth / c.width, y: c.offsetHeight / c.height, left: c.offsetLeft, top: c.offsetTop }; };
  const textElements = new Map<number, HTMLDivElement>();
  createEffect(() => { const boxes = textBoxes(); const items = strokes(); const layout = displayLayout(); textElements.forEach((element, index) => { const stroke = items[index]; if (!stroke) return; const box = boxes[index] ?? textRect(stroke); element.style.left = `${layout.left + box.x * layout.x}px`; element.style.top = `${layout.top + box.y * layout.y}px`; element.style.width = `${box.width * layout.x}px`; element.style.height = `${box.height * layout.y}px`; }); });

  const drawStroke = (ctx: CanvasRenderingContext2D, stroke: Stroke) => {
    if (!stroke.points.length) return;
    ctx.save(); ctx.strokeStyle = stroke.color; ctx.lineWidth = stroke.width; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (stroke.tool === 'highlighter') { ctx.globalAlpha = .28; ctx.lineWidth *= 3; }
    if (stroke.tool === 'eraser') { ctx.globalCompositeOperation = 'destination-out'; ctx.lineWidth *= 3; if (stroke.eraserShape === 'square') ctx.lineCap = 'butt'; }
    const [first, ...rest] = stroke.points; const last = stroke.points.at(-1)!;
    if (stroke.tool === 'line' || stroke.tool === 'arrow') { ctx.beginPath(); ctx.moveTo(first.x, first.y); ctx.lineTo(last.x, last.y); if (stroke.tool === 'arrow') { const angle = Math.atan2(last.y - first.y, last.x - first.x); const head = Math.max(10, stroke.width * 3); ctx.moveTo(last.x, last.y); ctx.lineTo(last.x - head * Math.cos(angle - Math.PI / 6), last.y - head * Math.sin(angle - Math.PI / 6)); ctx.moveTo(last.x, last.y); ctx.lineTo(last.x - head * Math.cos(angle + Math.PI / 6), last.y - head * Math.sin(angle + Math.PI / 6)); } }
    else if (stroke.tool === 'rectangle') ctx.strokeRect(first.x, first.y, last.x - first.x, last.y - first.y);
    else if (stroke.tool === 'ellipse') { ctx.beginPath(); ctx.ellipse((first.x + last.x) / 2, (first.y + last.y) / 2, Math.abs(last.x - first.x) / 2, Math.abs(last.y - first.y) / 2, 0, 0, Math.PI * 2); }
    else if (stroke.tool === 'text') { const boxWidth = Math.max(40, Math.abs(last.x - first.x)); const fontSize = Math.max(14, stroke.width * 5); const lineHeight = fontSize * 1.25; ctx.font = `${fontSize}px sans-serif`; ctx.fillStyle = stroke.color; let y = first.y + fontSize; for (const paragraph of (stroke.text ?? '').split('\n')) { let line = ''; for (const word of paragraph.split(/\s+/)) { const test = line ? `${line} ${word}` : word; if (ctx.measureText(test).width > boxWidth && line) { ctx.fillText(line, first.x, y); line = word; y += lineHeight; } else line = test; } if (line) ctx.fillText(line, first.x, y); y += lineHeight; } ctx.restore(); return; }
    else if (stroke.tool === 'eraser' && stroke.eraserShape === 'square') { const size = stroke.width * 3; for (const point of stroke.points) ctx.fillRect(point.x - size / 2, point.y - size / 2, size, size); ctx.restore(); return; }
    else { ctx.beginPath(); ctx.moveTo(first.x, first.y); rest.forEach(point => ctx.lineTo(point.x, point.y)); }
    ctx.stroke(); ctx.restore();
  };
  const redraw = () => {
    const c = canvas(); if (!c) return; const ctx = c.getContext('2d')!; ctx.clearRect(0, 0, c.width, c.height);
    if (imageElement && (!image().startsWith('data:image/gif') || !gifPlaying())) ctx.drawImage(imageElement, 0, 0, c.width, c.height);
    strokes().forEach(stroke => drawStroke(ctx, stroke));
    const rect = selection();
    if ((captureMode() || tool() === 'crop') && rect) {
      ctx.save(); ctx.fillStyle = 'rgba(13, 24, 42, .48)'; ctx.fillRect(0, 0, c.width, c.height); ctx.clearRect(rect.x, rect.y, rect.width, rect.height);
      if (imageElement) ctx.drawImage(imageElement, rect.x, rect.y, rect.width, rect.height, rect.x, rect.y, rect.width, rect.height);
      ctx.save(); ctx.beginPath(); ctx.rect(rect.x, rect.y, rect.width, rect.height); ctx.clip(); strokes().forEach(stroke => drawStroke(ctx, stroke)); ctx.restore();
      const rainbow = ctx.createLinearGradient(rect.x, rect.y, rect.x + Math.max(rect.width, 1), rect.y + Math.max(rect.height, 1));
      const shift = marchingOffset() % 360;
      for (let index = 0; index <= 6; index += 1) rainbow.addColorStop(index / 6, `hsl(${(shift + index * 60) % 360} 100% 52%)`);
      ctx.setLineDash([9, 6]); ctx.lineDashOffset = -marchingOffset(); ctx.lineWidth = 5; ctx.strokeStyle = '#fff'; ctx.strokeRect(rect.x, rect.y, rect.width, rect.height); ctx.lineWidth = 3; ctx.strokeStyle = rainbow; ctx.strokeRect(rect.x, rect.y, rect.width, rect.height); ctx.restore();
    }
  };
  createEffect(() => { const animated = captureMode() || tool() === 'crop'; if (!animated) return; const timer = window.setInterval(() => setMarchingOffset(value => value + 2), 40); onCleanup(() => window.clearInterval(timer)); });
  createEffect(() => { image(); strokes(); selection(); captureMode(); tool(); marchingOffset(); gifPlaying(); redraw(); });
  const pointFromEvent = (event: PointerEvent): Point => { const c = canvas()!, r = c.getBoundingClientRect(); return { x: (event.clientX - r.left) * c.width / r.width, y: (event.clientY - r.top) * c.height / r.height }; };
  const normalize = (a: Point, b: Point): Rect => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) });
  const startPointer = (event: PointerEvent) => {
    if (event.ctrlKey || event.button === 1) return;
    setSelectedText(null);
    start = pointFromEvent(event); setDrawing(true);
    if (captureMode() || tool() === 'crop') { setSelection({ x: start.x, y: start.y, width: 0, height: 0 }); return; }
    if (tool() === 'select') { setDrawing(false); return; }
    if (tool() === 'text') { recordHistory(); const nextIndex = strokes().length; setStrokes([...strokes(), { tool: 'text', points: [start, start], color: color(), width: width(), text: '' }]); setTextBoxes(previous => ({ ...previous, [nextIndex]: { x: start.x, y: start.y, width: 40, height: 40 } })); setSelectedText(nextIndex); setEditingText(nextIndex); setTool('select'); return; }
    recordHistory(); setStrokes([...strokes(), { tool: tool(), points: [start], color: color(), width: width(), eraserShape: tool() === 'eraser' ? eraserShape() : undefined }]);
  };
  const movePointer = (event: PointerEvent) => {
    if (!drawing()) return; const nextPoint = pointFromEvent(event);
    if (captureMode() || tool() === 'crop') { setSelection(normalize(start, nextPoint)); return; }
    const next = [...strokes()]; const current = next.at(-1)!;
    current.points = ['line', 'arrow', 'rectangle', 'ellipse'].includes(tool()) ? [start, nextPoint] : [...current.points, nextPoint]; setStrokes(next);
  };
  const finishCrop = async () => {
    const c = canvas(), rect = selection(); if (!c || !rect || rect.width < 4 || rect.height < 4) { setSelection(null); return; }
    const source = document.createElement('canvas'); source.width = c.width; source.height = c.height; const sourceContext = source.getContext('2d')!; if (imageElement) sourceContext.drawImage(imageElement, 0, 0, c.width, c.height); strokes().forEach(stroke => drawStroke(sourceContext, stroke));
    const output = document.createElement('canvas'); output.width = Math.round(rect.width); output.height = Math.round(rect.height); output.getContext('2d')!.drawImage(source, rect.x, rect.y, rect.width, rect.height, 0, 0, output.width, output.height);
    recordHistory(); setSelection(null); setCaptureMode(false); loadImage(output.toDataURL('image/png'), 'Cropped image', false);
    try { await invoke('copy_image', { dataUrl: output.toDataURL('image/png') }); setStatus('Rectangle captured and copied'); } catch { /* clipboard is optional */ }
  };
  const finishPointer = () => { if (!drawing()) return; setDrawing(false); if (captureMode() || tool() === 'crop') { void finishCrop(); return; } };
  const restore = (snapshot: EditorSnapshot, message = 'Restored edit') => loadImage(snapshot.image, message, false, cloneStrokes(snapshot.strokes));
  const undo = () => { const previous = history().at(-1); if (!previous) return; setFuture([currentSnapshot(), ...future()]); setHistory(history().slice(0, -1)); restore(previous, 'Undid last edit'); };
  const redo = () => { const next = future()[0]; if (!next) return; setHistory([...history(), currentSnapshot()]); setFuture(future().slice(1)); restore(next, 'Redid edit'); };
  const resetEditor = () => { if (!history().length && image() === original().image && !strokes().length) return; setFuture([...history().slice(1), currentSnapshot(), ...future()]); setHistory([]); restore(original(), 'Reset to original capture'); };
  const loadImage = (src: string, message = 'Image loaded', resetHistory = true, nextStrokes: Stroke[] = []) => { const next = new Image(); next.onload = () => { imageElement = next; const c = canvas(); if (c) { c.width = next.naturalWidth; c.height = next.naturalHeight; } setGifPlaying(true); setImage(src); setStrokes(cloneStrokes(nextStrokes)); setTextBoxes({}); if (resetHistory) { setHistory([]); setFuture([]); setOriginal({ image: src, strokes: [] }); } setStatus(message); }; next.src = src; };
  const capture = async () => { setStatus(delay() > 0 ? `Capture starts in ${delay()} seconds…` : 'Preparing all monitors…'); try { const intervalMs = Math.max(10, Number(gifInterval()) * (gifScale() === 'seconds' ? 1000 : 1)); await invoke('begin_capture', { mode: captureKind(), delay: delay(), intervalMs }); } catch (error) { console.warn(error); setStatus(String(error)); } };
  const openImage = async () => { const selected = await open({ multiple: false, filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] }); if (typeof selected === 'string') loadImage(URL.createObjectURL(await fetch(selected).then(response => response.blob()))); };
  const exportImage = async () => { const c = canvas(); if (!c) return; const animated = image().startsWith('data:image/gif'); const path = await save({ defaultPath: animated ? 'snip.gif' : 'snip.png', filters: [{ name: 'PNG image', extensions: ['png'] }, { name: 'GIF animation', extensions: ['gif'] }, { name: 'JPEG image', extensions: ['jpg', 'jpeg'] }, { name: 'WebP image', extensions: ['webp'] }] }); if (path) { await invoke('save_image', { path, dataUrl: animated ? image() : c.toDataURL('image/png') }); setStatus('Saved capture'); } };
  let clipboardFlashTimer: number | undefined;
  const copyImage = async () => { const c = canvas(); if (!c) return; try { await invoke('copy_image', { dataUrl: c.toDataURL('image/png') }); setStatus('Copied image to clipboard'); setClipboardFlash(true); if (clipboardFlashTimer) window.clearTimeout(clipboardFlashTimer); clipboardFlashTimer = window.setTimeout(() => setClipboardFlash(false), 850); } catch { setStatus('Clipboard copy unavailable'); } };
  const copySvg = async () => { const c = canvas(); if (!c) return; const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${c.width}" height="${c.height}" viewBox="0 0 ${c.width} ${c.height}"><image href="${image()}" width="${c.width}" height="${c.height}"/></svg>`; try { await navigator.clipboard.writeText(svg); setStatus('Copied SVG to clipboard'); setClipboardFlash(true); if (clipboardFlashTimer) window.clearTimeout(clipboardFlashTimer); clipboardFlashTimer = window.setTimeout(() => setClipboardFlash(false), 850); } catch { setStatus('SVG copy unavailable'); } };
  const extractText = async () => { const c = canvas(); if (!c) return; setOcrBusy(true); setOcrMode('text'); try { const text = await invoke<string>('extract_text', { dataUrl: c.toDataURL('image/png'), language: ocrLanguage() }); setOcrText(text); setOcrTable([]); setStatus(text ? 'Text extracted locally' : 'No text found'); } catch (error) { setOcrText(''); setStatus(String(error)); } finally { setOcrBusy(false); } };
  const extractTable = async () => { const c = canvas(); if (!c) return; setOcrBusy(true); setOcrMode('table'); try { const result = await invoke<{ rows: string[][] }>('extract_table', { dataUrl: c.toDataURL('image/png'), language: ocrLanguage() }); setOcrTable(result.rows); setOcrText(''); setStatus(result.rows.length ? 'Table extracted locally' : 'No table text found'); } catch (error) { setOcrTable([]); setStatus(String(error)); } finally { setOcrBusy(false); } };
  const copyOcr = async () => { const value = ocrMode() === 'table' ? ocrTable().map(row => row.join('\t')).join('\n') : ocrText(); if (!value) return; await navigator.clipboard.writeText(value); setStatus('Copied extracted text'); };
  const pickColor = (value: string) => { setColor(value); setRecentColors(previous => [value, ...previous.filter(item => item !== value)].slice(0, 8)); };
  const colorDetails = () => { const hex = color().replace('#',''); const r=parseInt(hex.slice(0,2),16), g=parseInt(hex.slice(2,4),16), b=parseInt(hex.slice(4,6),16); const rf=r/255,gf=g/255,bf=b/255,max=Math.max(rf,gf,bf),min=Math.min(rf,gf,bf),d=max-min; let h=0; if(d){if(max===rf)h=((gf-bf)/d)%6;else if(max===gf)h=(bf-rf)/d+2;else h=(rf-gf)/d+4;h=Math.round(h*60);if(h<0)h+=360;} const l=(max+min)/2,s=d===0?0:d/(1-Math.abs(2*l-1)); return `RGB ${r}, ${g}, ${b} · HSL ${h}°, ${Math.round(s*100)}%, ${Math.round(l*100)}%`; };
  const printImage = async () => { const c = canvas(); if (!c) return; try { await invoke('print_image', { dataUrl: c.toDataURL('image/png') }); setStatus('Sent to printer'); } catch (error) { setStatus(String(error)); } };
  const shareImage = async () => { const c = canvas(); if (!c) return; try { await invoke('share_image', { dataUrl: c.toDataURL('image/png') }); setStatus('Opened capture for sharing'); } catch (error) { setStatus(String(error)); } };
  const dismissTextMenu = (event: PointerEvent) => { const target = event.target; if (!(target instanceof Element && target.closest('.text-context-menu'))) setTextMenu(null); };
  const keyboard = (event: KeyboardEvent) => { const match = tools.find(item => item.key?.toLowerCase() === event.key.toLowerCase()); if (match && !captureMode()) setTool(match.id); const editingNativeText = event.target instanceof HTMLTextAreaElement && editingText() !== null; if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c' && !editingNativeText) { event.preventDefault(); void copyImage(); } if ((event.ctrlKey || event.metaKey) && event.key === 'z') { event.preventDefault(); undo(); } if ((event.ctrlKey || event.metaKey) && event.key === 'y') { event.preventDefault(); redo(); } if (event.key === 'Escape') setTextMenu(null); if (event.key === 'Escape' && captureMode()) { setCaptureMode(false); setSelection(null); setStatus('Capture cancelled'); } };
  onMount(async () => { window.addEventListener('keydown', keyboard); window.addEventListener('pointerdown', dismissTextMenu); loadImage(sample); if (!(typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window)) return; setAutostart(await invoke<boolean>('get_autostart')); setStayInTray(await invoke<boolean>('get_close_to_tray')); const registeredShortcut = await invoke<string>('get_capture_shortcut'); setCaptureShortcut(registeredShortcut.split('+').map(part => part[0].toUpperCase() + part.slice(1)).join('+')); const unlisten = await listen<string>('capture-complete', event => loadImage(event.payload, 'Rectangle captured and copied')); const unlistenError = await listen<string>('capture-error', event => setStatus(event.payload)); const unlistenColor = await listen<string>('color-picked', event => { setColor(event.payload); setStatus(`Picked ${event.payload}`); }); const unlistenVideo = await listen<string>('recording-complete', event => loadImage(event.payload, 'GIF captured')); const unlistenShortcut = await listen('global-shortcut', () => void capture()); const unlistenAbout = await listen('show-about', () => setAbout(true)); const unlistenSettings = await listen('open-settings', () => setSettings(true)); const unlistenMcpSetting = await listen<{ key: string; value: unknown }>('mcp-ui-setting', event => { const { key, value } = event.payload; if (key === 'capture_mode' && typeof value === 'string') setCaptureKind(value as CaptureKind); else if (key === 'delay_seconds' && typeof value === 'number') setDelay(Math.max(0, Math.floor(value))); else if (key === 'gif_interval_ms' && typeof value === 'number') { setGifScale('milliseconds'); setGifInterval(String(Math.max(10, Math.floor(value)))); } else if (key === 'gif_scale' && (value === 'milliseconds' || value === 'seconds')) setGifScale(value); else if (key === 'color' && typeof value === 'string') pickColor(value); else if (key === 'brush_size' && typeof value === 'number') setWidth(Math.max(1, Math.min(24, Math.floor(value)))); }); const unlistenMcp = await listen<{ action: string; args?: Record<string, unknown> }>('mcp-ui-action', event => { const action = event.payload.action; if (action === 'new_capture' || action === 'capture') void capture(); else if (action === 'undo') undo(); else if (action === 'redo') redo(); else if (action === 'reset') resetEditor(); else if (action === 'copy_image' || action === 'copy') void copyImage(); else if (action === 'copy_svg') void copySvg(); else if (action === 'extract_text') void extractText(); else if (action === 'extract_table') void extractTable(); else if (action === 'print') void printImage(); else if (action === 'share') void shareImage(); else if (action === 'open_settings') setSettings(true); else if (action === 'close_settings') setSettings(false); else if (action === 'set_tool' && typeof event.payload.args?.tool === 'string') setTool(event.payload.args.tool as Tool); else setStatus(`Unknown editor action: ${action}`); }); onCleanup(() => { void unlisten(); void unlistenError(); void unlistenColor(); void unlistenVideo(); void unlistenShortcut(); void unlistenAbout(); void unlistenSettings(); void unlistenMcpSetting(); void unlistenMcp(); }); });
  onCleanup(() => { window.removeEventListener('keydown', keyboard); window.removeEventListener('pointerdown', dismissTextMenu); });
  onMount(async () => { if (!(typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window)) return; const unlisten = await listen<{ action: string; args?: { path?: string } }>('mcp-ui-action', async event => { if (event.payload.action === 'save') void exportImage(); if (event.payload.action === 'save_to_path' && event.payload.args?.path) { const c = canvas(); if (!c) return; const dataUrl = image().startsWith('data:image/gif') ? image() : c.toDataURL('image/png'); try { await invoke('save_image', { path: event.payload.args.path, dataUrl }); setStatus('Saved capture'); } catch (error) { setStatus(String(error)); } } }); onCleanup(() => void unlisten()); });

  return <main class="app">
    <header class="top"><div class="brand"><button class="mark" aria-label="New capture" title="New capture" onClick={capture}><Scissors size={18}/></button></div><div class="top-controls"><select aria-label="Capture mode" title="Capture mode" value={captureKind()} onChange={event => setCaptureKind(event.currentTarget.value as CaptureKind)}><option value="rectangle">Rectangle</option><option value="freeform">Freeform</option><option value="window">Window</option><option value="fullscreen">Fullscreen</option><option value="video">Video</option></select><div class="delay-picker"><button class="delay-trigger" aria-label="Delay" onClick={() => setDelayMenu(!delayMenu())}>{customDelayMode() ? (customDelay() || "Custom") + " Sec Delay" : delay() ? delay() + " Sec Delay" : "Delay"}</button><Show when={delayMenu()}><div class="delay-menu"><button onClick={() => { setDelay(3); setCustomDelayMode(false); setCustomDelay(""); setDelayMenu(false); }}>3 Sec Delay</button><button onClick={() => { setDelay(5); setCustomDelayMode(false); setCustomDelay(""); setDelayMenu(false); }}>5 Sec Delay</button><button onClick={() => { setDelay(10); setCustomDelayMode(false); setCustomDelay(""); setDelayMenu(false); }}>10 Sec Delay</button><div class="delay-custom"><span>Custom</span><input aria-label="Custom delay in seconds" inputmode="numeric" pattern="[0-9]*" min="1" step="1" placeholder="Seconds" value={customDelay()} onInput={event => { const value = event.currentTarget.value; if (/^\d*$/.test(value)) { setCustomDelay(value); if (value) setDelay(Number(value)); } else setStatus("Delay in seconds only accepts integer values"); }} onKeyDown={event => { if (event.key === "Enter" && customDelay() && Number(customDelay()) > 0) { setCustomDelayMode(true); setDelayMenu(false); } }} onBlur={() => { if (customDelay() && Number(customDelay()) > 0) setCustomDelayMode(true); }}/></div></div></Show></div><Show when={!captureMode()}><label>Color <input title={`${color()} · ${colorDetails()}`} type="color" value={color()} onInput={event => pickColor(event.currentTarget.value)}/></label><label>Size <input type="range" min="1" max="24" value={width()} onInput={event => setWidth(+event.currentTarget.value)}/>{width()}px</label><Show when={captureKind() === 'video'}><label>Frame every <input aria-label="GIF frame interval" class="gif-interval" type="text" inputmode="numeric" maxlength="7" value={gifInterval()} onInput={event => setGifInterval(event.currentTarget.value.replace(/\D/g, "").slice(0, 7))}/><select aria-label="Interval time scale" value={gifScale()} onChange={event => setGifScale(event.currentTarget.value as 'milliseconds' | 'seconds')}><option value="milliseconds">Milliseconds</option><option value="seconds">Seconds</option></select></label></Show><button class="zoom" onClick={() => setZoom(Math.max(.5, zoom()-.1))}>−</button><span>{Math.round(zoom()*100)}%</span><button class="zoom" onClick={() => setZoom(Math.min(8, zoom()+.1))}>+</button></Show></div><div class="top-actions"><button class="icon" aria-label="Open image" title="Open image" onClick={openImage}><ImagePlus size={18}/></button><button class="icon" onClick={() => setSettings(!settings())}><Settings size={19}/></button></div></header>
    <section class="workspace">
      <div class="editor"><div class="toolbar"><div class="tool-strip"><For each={tools}>{item => <button classList={{ "tool-icon": true, active: tool() === item.id && !captureMode() }} aria-label={item.label} title={item.label} onClick={() => { setCaptureMode(false); setTool(item.id); setEraserMenu(false); }}><item.icon size={16}/></button>}</For></div><button class="icon copy-svg" aria-label="Copy SVG" title="Copy SVG" onClick={copySvg}><CopySvgIcon/></button><div class="grow"/><Show when={captureMode()}><button class="secondary" onClick={() => { setCaptureMode(false); setSelection(null); setStatus('Capture cancelled'); }}>Cancel</button></Show><button class="icon" disabled={!history().length || captureMode()} onClick={undo}><Undo2 size={18}/></button><button class="icon" disabled={!future().length || captureMode()} onClick={redo}><Redo2 size={18}/></button><button class="secondary" onClick={resetEditor}><RotateCcw size={15}/>Reset</button><button class="primary" onClick={exportImage}><Save size={15}/>Save</button></div>
        <div class="stage" classList={{ panning: panning() }} onWheel={zoomWheel} onPointerDown={panStart} onPointerMove={panMove} onPointerUp={panEnd} onPointerCancel={panEnd}><div class="frame-scroll" ref={element => { scrollEl = element; }} style={{ width: `${frameSize().width * zoom()}px`, height: `${frameSize().height * zoom()}px` }}><div classList={{ frame: true, 'clipboard-flash-image': clipboardFlash() }} ref={setFrameRef} style={{ transform: `scale(${zoom()})`, 'transform-origin': '0 0' }}><Show when={image().startsWith('data:image/gif')}><img class="gif-preview" src={gifPlaying() ? image() : undefined} alt="Captured GIF"/></Show><canvas ref={setCanvas} onPointerDown={startPointer} onPointerMove={movePointer} onPointerUp={finishPointer} onPointerLeave={finishPointer}/><Show when={image().startsWith('data:image/gif')}><div class="gif-editor-controls"><button class="secondary" onClick={() => setGifPlaying(!gifPlaying())}>{gifPlaying() ? 'Ⅱ Pause' : '▶ Play'}</button></div></Show><div class="text-layer" classList={{ hidden: captureMode() || tool() === 'crop' }}><For each={strokes()}>{(stroke, index) => stroke.tool === 'text' ? (() => { const box = textBox(index(), stroke); const layout = displayLayout(); return <div ref={element => textElements.set(index(), element)} classList={{ 'text-object': true, editing: editingText() === index(), selected: selectedText() === index() }} style={{ left: `${layout.left + box.x * layout.x}px`, top: `${layout.top + box.y * layout.y}px`, width: `${box.width * layout.x}px`, height: `${box.height * layout.y}px` }} onPointerDown={event => textPointerDown(event, index(), 'move')} onPointerMove={textPointerMove} onPointerUp={textPointerUp} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); setSelectedText(index()); setTextMenu({ index: index(), x: event.clientX, y: event.clientY }); }}><textarea ref={element => { textInputs.set(index(), element); requestAnimationFrame(() => { if (editingText() === index()) { element.focus(); element.setSelectionRange(element.value.length, element.value.length); } }); }} readOnly={editingText() !== index()} value={stroke.text ?? ''} onFocus={() => setSelectedText(index())} onBlur={() => setEditingText(null)} onPointerDown={event => { if (editingText() !== index()) { event.preventDefault(); event.stopPropagation(); textPointerDown(event, index(), 'move'); } }} onInput={event => { const value = event.currentTarget.value; stroke.text = value; const updated = autoSizeText(stroke, value, textBox(index(), stroke)); stroke.points = [{ x: updated.x, y: updated.y }, { x: updated.x + updated.width, y: updated.y + updated.height }]; setTextBoxes(previous => ({ ...previous, [index()]: updated })); setStrokes([...strokes()]); }}/><button class="text-resize" aria-label="Resize text" onPointerDown={event => { event.stopPropagation(); textPointerDown(event, index(), 'resize'); }} onPointerMove={textPointerMove} onPointerUp={textPointerUp}/></div>; })() : null}</For></div><Show when={captureMode()}><div class="hint">Drag to select · Esc to cancel</div></Show><Show when={!captureMode() && tool() === 'crop'}><div class="hint">Drag the animated box to crop · Esc to cancel</div></Show><Show when={!captureMode() && tool() === 'select'}><div class="hint"><MousePointer2 size={15}/>Choose a tool to annotate</div></Show></div></div></div><Show when={textMenu()}><div class="text-context-menu" style={{ left: `${textMenu()!.x}px`, top: `${textMenu()!.y}px` }}><button onClick={() => deleteText(textMenu()!.index)}>Delete text</button></div></Show><Show when={ocrText() || ocrTable().length}><aside class="ocr-panel"><div><b>Recognized text</b><button class="icon" onClick={() => { setOcrText(''); setOcrTable([]); }}><X size={15}/></button></div><label>Language <select value={ocrLanguage()} onChange={event => setOcrLanguage(event.currentTarget.value)}><option value="eng">English</option><option value="swe">Swedish</option><option value="deu">German</option><option value="fra">French</option></select></label><Show when={ocrMode() === 'text'}><textarea value={ocrText()} onInput={event => setOcrText(event.currentTarget.value)}/></Show><Show when={ocrMode() === 'table'}><div class="ocr-table-wrap"><table><tbody><For each={ocrTable()}>{row => <tr><For each={row}>{cell => <td>{cell}</td>}</For></tr>}</For></tbody></table></div></Show><div class="ocr-actions"><button class="secondary" onClick={copyOcr}>{ocrMode() === 'table' ? 'Copy table' : 'Copy all'}</button><button class="secondary" onClick={() => setOcrText(ocrText().replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|\+?\d[\d ()-]{7,}\d/g, '[REDACTED]'))}>Redact email/phone</button></div></aside></Show>
        <footer><span><i/> {status()}</span><div><button onClick={extractText} disabled={ocrBusy()}><FileText size={14}/>{ocrBusy() ? 'Reading…' : 'Extract text'}</button><button onClick={extractTable} disabled={ocrBusy()}>Extract table</button><button onClick={printImage}>Print</button><button onClick={shareImage}><Share2 size={14}/>Share</button><small>{canvas()?.width ?? 1200} × {canvas()?.height ?? 720}</small></div></footer>
      </div></section>
    <Show when={settings()}><div class="backdrop" onClick={() => setSettings(false)}><section class="panel" onClick={event => event.stopPropagation()}><div class="panel-head"><div><h2>Capture settings</h2><p>Configure how Snip behaves on your desktop.</p></div><button class="icon" onClick={() => setSettings(false)}><X size={18}/></button></div><div class="setting"><div><b>Capture shortcut</b><span>Press a key combination to replace the global shortcut</span></div><input class="shortcut-input" aria-label="Capture shortcut" readonly value={captureShortcut()} onKeyDown={recordShortcut} onClick={event => (event.currentTarget as HTMLInputElement).select()}/></div><button class="setting setting-button" onClick={async () => { const next = !autostart(); await invoke('set_autostart', { enabled: next }); setAutostart(next); setStatus(next ? 'Snip will start at login' : 'Snip will not start at login'); }}><div><b>Start Snip at login</b><span>Keep the tray icon available after signing in</span></div><div class="toggle">{autostart() ? <Check size={14}/> : null}</div></button><button class="setting setting-button" onClick={async () => { const next = !stayInTray(); await invoke('set_close_to_tray', { enabled: next }); setStayInTray(next); setStatus(next ? 'Snip will stay in the tray when closed' : 'Closing Snip will quit the app'); }}><div><b>Keep Snip in tray when closing</b><span>Hide the editor while leaving capture available</span></div><div class="toggle">{stayInTray() ? <Check size={14}/> : null}</div></button><div class="setting"><div><b>Copy after capture</b><span>Copy selected rectangles automatically</span></div><div class="toggle"><Check size={14}/></div></div><div class="note">Local OCR uses Tesseract. GIF capture supports region selection, pause, and resume. X11 capture is active; Wayland portal capture is still required.</div></section></div></Show>
    <Show when={about()}><div class="backdrop" onClick={() => setAbout(false)}><section class="panel about-panel" onClick={event => event.stopPropagation()}><div class="panel-head"><div><h2>About Snip</h2><p>Linux screen capture</p></div><button class="icon" onClick={() => setAbout(false)}><X size={18}/></button></div><div class="about-mark"><Scissors size={28}/></div><h3>Snip</h3><p>Capture, annotate, extract text, save, print, and share screen regions.</p><small>Version 0.1.0</small></section></div></Show>
  </main>;
}
