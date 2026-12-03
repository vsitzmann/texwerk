import { h } from './ui.ts';

/**
 * A tab for each text file opened in the editor, to switch between them
 * without going back to the file tree. Each browser keeps its own tabs per
 * project. The editor tells the tabs when files move or go.
 */

export interface EditorTabsOptions {
  project: () => string;
  exists: (path: string) => boolean;
  mainFile: () => string;
  /** Show `path` in the editor. */
  onSelect: (path: string) => void;
  /** The tab being edited was closed and no tab is left. */
  onEmpty: () => void;
  /** A tab was closed by the person. */
  onClose?: (path: string) => void;
}

const keyFor = (project: string) => `texwerk-tabs:${project}`;

export class EditorTabs {
  readonly root = h('div', { class: 'editor-tabs' });
  private paths: string[] = [];
  private ready = false;
  /** The tab being edited. */
  active: string | null = null;
  private readonly opts: EditorTabsOptions;

  constructor(opts: EditorTabsOptions) {
    this.opts = opts;
    try {
      const saved = JSON.parse(localStorage.getItem(keyFor(opts.project())) ?? '[]') as unknown;
      if (Array.isArray(saved)) this.paths = [...new Set(saved.filter((p): p is string => typeof p === 'string'))];
    } catch { /* none */ }
    // A mouse wheel scrolls a row of tabs too wide for the pane sideways.
    this.root.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const scale = e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? this.root.clientWidth : 1;
      this.root.scrollLeft += e.deltaY * scale;
      e.preventDefault();
    }, { passive: false });
    this.render();
  }

  private save(): void {
    try { localStorage.setItem(keyFor(this.opts.project()), JSON.stringify(this.paths)); } catch { /* private mode */ }
  }

  /** The project was renamed from `oldProject`: keep the tabs under its new name. */
  projectMoved(oldProject: string): void {
    try { localStorage.removeItem(keyFor(oldProject)); } catch { /* private mode */ }
    this.save();
  }

  /** `path` is now in the editor: its tab, added next to the current one if new. */
  open(path: string): void {
    this.ready = true;
    if (!this.paths.includes(path)) {
      const at = this.active ? this.paths.indexOf(this.active) : -1;
      this.paths.splice(at < 0 ? this.paths.length : at + 1, 0, path);
      this.save();
    }
    this.active = path;
    this.render(true);
  }

  /** Closed by the person: the next tab, or nothing, takes its place. */
  close(path: string): void {
    const wasActive = this.active === path;
    const next = this.remove(path);
    if (wasActive) {
      if (next) this.opts.onSelect(next); else this.opts.onEmpty();
    }
    this.opts.onClose?.(path);
  }

  /**
   * Take `path`'s tab away. If it was the active one, returns the nearest
   * surviving tab that should take its place: to the right first, else to the
   * left.
   */
  remove(path: string): string | null {
    const at = this.paths.indexOf(path);
    if (at < 0) return null;
    this.paths.splice(at, 1);
    this.save();
    let next: string | null = null;
    if (this.active === path) {
      for (let i = at; i < this.paths.length && !next; i++) {
        if (this.opts.exists(this.paths[i])) next = this.paths[i];
      }
      for (let i = at - 1; i >= 0 && !next; i--) {
        if (this.opts.exists(this.paths[i])) next = this.paths[i];
      }
      this.active = null;
    }
    this.render();
    return next;
  }

  /** A file (or a folder holding it) moved: its tab moves with it. */
  rename(from: string, to: string): void {
    const at = this.paths.indexOf(from);
    if (at < 0) return;
    if (this.paths.includes(to)) this.paths.splice(at, 1);
    else this.paths[at] = to;
    if (this.active === from) this.active = to;
    this.save();
    this.render();
  }

  /** Close the tabs of files that are gone since they were saved (on opening the project). */
  prune(): void {
    this.ready = true;
    const kept = this.paths.filter((p) => this.opts.exists(p));
    if (kept.length !== this.paths.length) {
      this.paths = kept;
      if (this.active && !kept.includes(this.active)) this.active = null;
      this.save();
    }
    this.render();
  }

  render(revealActive = false): void {
    if (!this.ready) {
      this.root.replaceChildren(h('span', { class: 'label' }, 'Editor'));
      return;
    }
    const focused = this.root.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    const focusedEl = focused?.closest('.etab') ?? null;
    const focusedTab = focusedEl?.getAttribute('title') ?? null;
    const focusedAt = focusedEl ? [...this.root.querySelectorAll('.etab')].indexOf(focusedEl) : -1;
    const focusedClose = focused?.classList.contains('close') ?? false;
    const scroll = this.root.scrollLeft;
    const folders = folderLabels(this.paths);
    const main = this.opts.mainFile();
    this.root.replaceChildren(...this.paths.map((path) => {
      const name = path.split('/').pop()!;
      const dir = folders.get(path);
      const isMain = path === main;
      const isActive = path === this.active;
      // Buttons, as the viewer's tabs are, so the keyboard reaches them; the ×
      // is a button of its own beside the tab's.
      const select = h('button', {
        class: 'etab-name',
        'aria-current': isActive ? 'true' : null,
        'aria-label': `${name}${dir ? `, ${dir}` : ''}${isMain ? ', main document' : ''}`,
      },
        h('span', { class: 'fname' }, name),
        dir ? h('span', { class: 'dir' }, dir) : '',
        isMain ? h('span', { class: 'main-badge', title: 'Main document' }, 'MAIN') : '');
      const close = h('button', { class: 'close', title: `Close ${path}`, 'aria-label': `Close ${path}` }, '×');
      const tab = h('div', { class: `etab${isActive ? ' active' : ''}`, title: path }, select, close);
      select.addEventListener('click', () => { if (path !== this.active && this.opts.exists(path)) this.opts.onSelect(path); });
      close.addEventListener('click', () => this.close(path));
      // Middle-click closes, as in a browser.
      tab.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
      tab.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); this.close(path); } });
      return tab;
    }));
    if (!this.paths.length) this.root.append(h('span', { class: 'label' }, 'Editor'));
    this.root.scrollLeft = scroll;
    if (revealActive) this.root.querySelector('.etab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (focusedTab) {
      const sel = focusedClose ? '.close' : '.etab-name';
      const rendered = [...this.root.querySelectorAll('.etab')];
      const same = rendered.find((t) => t.getAttribute('title') === focusedTab)?.querySelector(sel);
      const neighbour = focusedAt >= 0 ? rendered[Math.min(focusedAt, rendered.length - 1)]?.querySelector('.etab-name') : null;
      const target = same ?? neighbour ?? this.root.querySelector('.etab.active .etab-name');
      (target as HTMLElement | null)?.focus({ preventScroll: true });
    }
  }
}

/**
 * For open files that share a name, the end of their folder paths that tells
 * them apart: `sections` and `appendix`, or `a/method` and `b/method`.
 */
export function folderLabels(paths: string[]): Map<string, string> {
  const byName = new Map<string, string[]>();
  for (const p of paths) {
    const name = p.split('/').pop()!;
    byName.set(name, [...(byName.get(name) ?? []), p]);
  }
  const labels = new Map<string, string>();
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    const dirs = group.map((p) => p.split('/').slice(0, -1));
    const deepest = Math.max(...dirs.map((d) => d.length));
    for (let parts = 1; parts <= deepest; parts++) {
      const tails = dirs.map((d) => d.slice(-parts).join('/'));
      if (new Set(tails).size === tails.length || parts === deepest) {
        group.forEach((p, i) => labels.set(p, tails[i] || '/'));
        break;
      }
    }
  }
  return labels;
}
