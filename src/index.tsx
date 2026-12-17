import { render } from 'solid-js/web';
import { getCurrentWindow } from '@tauri-apps/api/window';
import App from './App';
import CaptureOverlay from './CaptureOverlay';
import './styles.css';

const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
let isOverlay = false;
if (isTauri) {
  try { isOverlay = getCurrentWindow().label === 'overlay'; } catch { /* browser preview */ }
  if (isOverlay) document.documentElement.classList.add('overlay-window');
}
render(() => {
  if (!isTauri) return <App />;
  return isOverlay ? <CaptureOverlay /> : <App />;
}, document.getElementById('root')!);
