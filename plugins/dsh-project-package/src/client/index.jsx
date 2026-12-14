import React from 'react';
import { dshRegisterMainPanel } from '../../../../shared/sidebar-entry.js';

export const inject = ['slots', 'uiWorkspace', 'sessions'];
const PANEL = 'dsh-project-package';
let panelPromise, panelModule;

/* global PANEL_VERSION -- injected by scripts/build.mjs from package.json */
export function loadPanel() {
  if (globalThis.__dshProjectPackagePanelVersion === PANEL_VERSION && globalThis.__dshProjectPackagePanelFactory) {
    if (!panelModule) panelModule = globalThis.__dshProjectPackagePanelFactory(name => {
    if (name === 'react') return React;
    throw new Error('Unsupported panel module: ' + name);
    });
    return Promise.resolve(panelModule);
  }
  if (!panelPromise) panelPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/dsh-project-package/panel.js?v=' + encodeURIComponent(PANEL_VERSION);
    script.dataset.plugin = PANEL;
    const timer = setTimeout(() => { script.remove(); panelPromise = null; reject(new Error('面板加载超时')); }, 15000);
    script.onload = () => { clearTimeout(timer); script.remove(); panelPromise = null; loadPanel().then(resolve, reject); };
    script.onerror = () => { clearTimeout(timer); script.remove(); panelPromise = null; reject(new Error('面板加载失败，请重试')); };
    document.head.appendChild(script);
  });
  return panelPromise;
}
function BoxIcon({ size = 16 } = {}) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5Z M3 8v9l9 5 9-5V8 M12 13v9 M7.5 5.5l9 5"/></svg>;
}
function LazyPanel({ctx}) {
  const [module, setModule] = React.useState(null);
  const [error, setError] = React.useState('');
  const [retry, setRetry] = React.useState(0);
  React.useEffect(() => {
    let alive = true;
    loadPanel().then(value => { if (alive) setModule(value); }, reason => { if (alive) setError(reason.message); });
    return () => { alive = false; };
  }, [retry]);
  if (module) return <module.PackagePanel ctx={ctx}/>;
  return <div style={{padding: 28, fontSize: 14}} role="status">{error || '正在打开项目打包看板…'}{error && <button onClick={() => {setError(''); setRetry(x => x + 1);}}>重试</button>}</div>;
}
export function apply(ctx) {
  dshRegisterMainPanel(ctx, {
    id: PANEL,
    order: 20,
    label: '项目打包',
    Icon: ({ size }) => <BoxIcon size={size}/>,
    Panel: () => <LazyPanel ctx={ctx}/>,
  });
}
