const panels = {
  history: ['长时段历史', 'Deep history', './history-lab.js', 'renderHistory'],
  space: ['太空足迹', 'Spaceflight', './space-lab.js', 'renderSpace'],
  markets: ['证券日历', 'Market history', './markets.js', 'renderMarkets'],
  coverage: ['数据愿望清单', 'Data wishlist', './wishlist.js', 'renderWishlist'],
};

export const researchModes = Object.keys(panels);
const importRetries = new Map();
let nextId = 0;

async function importPanel(path) {
  const attempt = importRetries.get(path) ?? 0;
  try {
    return await import(attempt ? `${path}?retry=${attempt}` : path);
  } catch (error) {
    // The browser remembers module fetch failures for the lifetime of the page.
    importRetries.set(path, Math.max(attempt + 1, importRetries.get(path) ?? 0));
    throw error;
  }
}

export async function renderResearch(host, ctx, initialMode = 'history') {
  if (ctx.signal?.aborted) return;
  const id = `research-${++nextId}`;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const views = new Map();
  const tabs = document.createElement('nav');
  tabs.className = 'research-tabs';
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', ctx.t('研究专题', 'Research collections'));
  host.replaceChildren(tabs);

  for (const [mode, [zh, en]] of Object.entries(panels)) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.dataset.mode = mode;
    tab.id = `${id}-tab-${mode}`;
    tab.textContent = ctx.t(zh, en);
    tab.setAttribute('role', 'tab');
    const panel = document.createElement('section');
    panel.className = 'research-page';
    panel.id = `${id}-panel-${mode}`;
    panel.tabIndex = 0;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
    tab.setAttribute('aria-controls', panel.id);
    tab.addEventListener('click', () => void show(mode), { signal });
    tabs.append(tab);
    host.append(panel);
    views.set(mode, { tab, panel });
  }

  tabs.addEventListener('keydown', (event) => {
    const index = researchModes.indexOf(event.target.dataset.mode);
    if (index < 0) return;
    const count = researchModes.length;
    let next;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = count - 1;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const forward = getComputedStyle(tabs).direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
      next = (index + (event.key === forward ? 1 : -1) + count) % count;
    } else return;
    event.preventDefault();
    const mode = researchModes[next];
    views.get(mode).tab.focus();
    void show(mode);
  }, { signal });

  const observer = new MutationObserver(() => { if (!tabs.isConnected) lifetime.abort(); });
  observer.observe(document.body, { childList: true, subtree: true });
  ctx.signal?.addEventListener('abort', () => lifetime.abort(), { once: true, signal });
  signal.addEventListener('abort', () => {
    observer.disconnect();
    views.clear();
  }, { once: true });

  let current;
  function show(mode) {
    if (signal.aborted || mode === current) return;
    const { panel, tab } = views.get(mode);
    if (views.get(current)?.panel.contains(document.activeElement)) tab.focus();
    current = mode;
    // Keep opened panels attached so their data loads and local files survive tab changes.
    for (const [key, { tab, panel }] of views) {
      const selected = key === mode;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panel.hidden = !selected;
      panel.inert = !selected;
    }
    if (!panel.hasChildNodes()) return mount(mode, panel, tab);
  }

  async function mount(mode, panel, tab) {
    const target = document.createElement('div');
    target.textContent = ctx.t('载入数据…', 'Loading data…');
    panel.replaceChildren(target);
    panel.setAttribute('aria-busy', 'true');
    try {
      const [, , path, method] = panels[mode];
      const mod = await importPanel(path);
      if (signal.aborted || !target.isConnected) return;
      const dispose = await mod[method](target, { ...ctx, signal });
      if (typeof dispose === 'function') {
        if (signal.aborted) dispose();
        else signal.addEventListener('abort', dispose, { once: true });
      }
    } catch (error) {
      if (signal.aborted || !target.isConnected) return;
      console.error(error);
      const message = document.createElement('p');
      message.setAttribute('role', 'status');
      message.textContent = ctx.t('专题暂未能载入。', 'This collection could not be loaded.');
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'panel-action';
      retry.textContent = ctx.t('重试', 'Retry');
      retry.addEventListener('click', () => {
        tab.focus();
        void mount(mode, panel, tab);
      }, { once: true, signal });
      target.replaceChildren(message, retry);
    } finally {
      panel.removeAttribute('aria-busy');
    }
  }

  await show(views.has(initialMode) ? initialMode : 'history');
}
