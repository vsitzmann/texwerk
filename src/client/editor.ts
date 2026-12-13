import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import { colorFor, detectMoves } from '@shared/files.ts';
import { Provider } from '@shared/provider.ts';
import { formatMegabytes, GITHUB_MAX_FILE_BYTES, LARGE_FILE_BYTES, pdfSizeLevel, PDF_SIZE_BAD, PDF_SIZE_WARN, type BinInfo, type CompileSummary, type Identity, type ProjectSettings, type ServerEvent } from '@shared/protocol.ts';
import { CodeEditor } from './codeEditor.ts';
import { FileTree } from './tree.ts';
import { EditorTabs } from './editorTabs.ts';
import { HistoryView } from './historyView.ts';
import { Viewer, type FigureClick, type PdfPin, type SlowPage } from './viewer.ts';
import { EditorView } from '@codemirror/view';
import { Comments } from './comments.ts';
import { Chat } from './chat.ts';
import { authorRuns } from '@shared/provenance.ts';
import { findInclude, graphicsPaths, resolveGraphic } from '@shared/figures.ts';
import type { AuthorInfo } from '@shared/protocol.ts';
import type { CommentThread } from '@shared/comments.ts';
import { api, ApiError, copyText, dialog, h, initials, menu, menuAt, storedName, storeName, toast, withName } from './ui.ts';
import { showPicker, showShareDialog, type Me } from './picker.ts';

/**
 * The project editor: file tree | code editor | PDF viewer, with live
 * collaboration over one WebSocket. Everyone's caret and selection show in
 * the editor; everyone's current file shows in the tree and the toolbar.
 */

interface PeerState {
  user?: { name: string; color: string; colorLight: string; agent?: boolean };
  file?: string | null;
  cursor?: unknown;
}

export async function renderEditor(app: HTMLElement, project: string, meInfo: Me): Promise<void> {
  const access = meInfo.access;
  // `project` changes when the project is renamed from here or elsewhere
  // (followMove); everything reads it at the time of use.
  let projectName = project.split('/').pop()!;
  document.title = `${projectName} — TeXWerk`;
  let readOnly = false;
  const doc = new Y.Doc();
  const texts = doc.getMap<Y.Text>('text');
  const bins = doc.getMap<BinInfo>('bin');
  const dirs = doc.getMap<boolean>('dirs');
  const awareness = new Awareness(doc);
  let me: Identity = { login: '', name: storedName() || 'Anonymous', color: colorFor(storedName()) };
  let settings: ProjectSettings = { mainFile: '', engine: 'pdflatex', autoCompile: true };
  let compile: CompileSummary | null = null;
  let current: CodeEditor | null = null;
  let currentPath: string | null = null;
  let currentText: Y.Text | null = null;
  let pendingMove: string | null = null;
  let historyView: HistoryView | null = null;

  // ------------------------------------------------------------ chrome
  const presenceEl = h('div', { class: 'presence' });
  const brand = h('a', { class: 'brand', href: './', title: 'All projects' }, '‹ TEXWERK');
  brand.addEventListener('click', (e) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    showPicker({ me: meInfo, dismissable: true, current: project });
  });
  const compileBtn = h('button', { class: 'primary', title: 'Compile (Ctrl+S / Ctrl+Enter)' }, '▶ Recompile');
  const compileMore = h('button', { class: 'primary', title: 'Compile settings' }, '▾');
  // The compiled PDF's size, and a warning when pages are slow to draw.
  const pdfInfoBtn = h('button', { class: 'pdf-info', hidden: true });
  const historyBtn = h('button', { title: 'Full edit history, labelled versions' }, 'History');
  const labelBtn = h('button', { title: 'Save a named version (a git commit)' }, 'Label version');
  const gitBtn = h('button', { title: 'Git remote, push and pull' }, 'Git…');
  const agentBtn = h('button', { title: 'Mirror this project to your computer for your editor or agent' }, 'Agent…');
  const downloadBtn = h('button', { title: 'Download' }, 'Download ▾');
  const shareBtn = h('button', { title: 'Who can open and edit this project' }, 'Share…');
  // Narrow windows show one of editor and viewer at a time.
  const paneToggle = h('button', { class: 'pane-toggle', title: 'Switch between the editor and the PDF' }, 'PDF');
  paneToggle.addEventListener('click', () => {
    if (!body.classList.contains('show-viewer')) saveViewState();
    const showing = body.classList.toggle('show-viewer');
    paneToggle.textContent = showing ? 'Editor' : 'PDF';
    if (!showing && !historyView && currentPath && !restoreViewState(currentPath) && current) {
      current.view.dispatch({ effects: EditorView.scrollIntoView(current.view.state.selection.main.head, { y: 'center' }) });
      current.view.focus();
    }
  });
  const roBadge = h('span', { class: 'readonly-badge', title: 'You have view-only access to this project', hidden: true }, 'view only');
  const titleEl = h('span', { class: 'title', title: project }, projectName);
  const toolbar = h('div', { class: 'toolbar' },
    brand,
    h('span', { class: 'sep' }),
    titleEl,
    roBadge,
    h('span', { class: 'group' }, compileBtn, compileMore),
    pdfInfoBtn,
    h('span', { class: 'spacer' }),
    presenceEl,
    h('span', { class: 'sep' }),
    historyBtn, labelBtn, gitBtn, agentBtn, ...(access ? [shareBtn] : []), downloadBtn, paneToggle);

  const statusConn = h('span', {}, h('span', { class: 'dot' }), 'connecting');
  const statusCompile = h('span', {});
  const statusBusy = h('span', { class: 'busy' });
  const statusCursor = h('span', {});
  const statusbar = h('div', { class: 'statusbar' }, statusConn, statusCompile, statusBusy, h('span', { class: 'spacer' }), statusCursor);

  const setStatus = (text: string | null) => { statusBusy.textContent = text ?? ''; };

  const tabs = new EditorTabs({
    project: () => project,
    exists: (path) => texts.has(path),
    mainFile: () => settings.mainFile,
    onSelect: (path) => openFile(path),
    onEmpty: () => showPlaceholder(),
    onClose: (path) => viewStates.delete(path),
  });
  // The editor's own switches, beside the tabs while a file is open.
  const editorTools = h('span', { class: 'editor-tools', hidden: true });
  const editorHead = h('div', { class: 'pane-head editor-head' }, tabs.root);
  // Authors: colour the text by who last wrote each part of it.
  const authorsMap = doc.getMap<AuthorInfo>('authors');
  let showAuthors = false;
  try { showAuthors = localStorage.getItem('texwerk-show-authors') === '1'; } catch { /* default off */ }
  const authorsBtn = h('button', { class: `ghost icon authors-toggle${showAuthors ? ' on' : ''}`, title: 'Colour the text by who last wrote it' }, 'Authors');
  const authorsLegend = h('span', { class: 'authors-legend' });
  authorsBtn.addEventListener('click', () => {
    showAuthors = !showAuthors;
    authorsBtn.classList.toggle('on', showAuthors);
    try { localStorage.setItem('texwerk-show-authors', showAuthors ? '1' : '0'); } catch { /* ignore */ }
    updateAuthors();
  });
  let authorsTimer: number | undefined;
  function scheduleAuthors(): void {
    if (!showAuthors) return;
    window.clearTimeout(authorsTimer);
    authorsTimer = window.setTimeout(updateAuthors, 250);
  }
  function updateAuthors(): void {
    if (!current || !currentPath) return;
    const ytext = texts.get(currentPath);
    if (!showAuthors || !ytext) {
      current.setAuthors(null);
      authorsLegend.replaceChildren();
      return;
    }
    const runs = authorRuns(ytext, authorsMap);
    const total = runs.reduce((n, r) => n + (r.to - r.from), 0) || 1;
    const share = new Map<string, { chars: number; color: string }>();
    for (const r of runs) {
      const s = share.get(r.author) ?? { chars: 0, color: r.color };
      s.chars += r.to - r.from;
      share.set(r.author, s);
    }
    current.setAuthors(runs.map((r) => ({ from: r.from, to: r.to, color: r.color, label: `Last written by ${r.author}` })));
    authorsLegend.replaceChildren(...[...share.entries()].sort((a, b) => b[1].chars - a[1].chars).map(([name, s]) =>
      h('span', { class: 'authors-chip', style: `--c:${s.color}`, title: `${name}: ${(s.chars / total * 100).toFixed(1)}% of this file` },
        `${name} ${Math.round(s.chars / total * 100)}%`)));
  }
  doc.getMap('text').observeDeep(() => scheduleAuthors());
  // Spelling and grammar, per browser; on unless turned off.
  let spellOn = true;
  try { spellOn = localStorage.getItem('texwerk-spellcheck') !== '0'; } catch { /* default on */ }
  const spellBtn = h('button', { class: `ghost icon authors-toggle${spellOn ? ' on' : ''}`, title: 'Check spelling and grammar (right-click a flagged word for suggestions)' }, 'Spell');
  spellBtn.addEventListener('click', () => {
    spellOn = !spellOn;
    spellBtn.classList.toggle('on', spellOn);
    try { localStorage.setItem('texwerk-spellcheck', spellOn ? '1' : '0'); } catch { /* ignore */ }
    current?.setSpellcheck(spellOn);
  });

  // Vim keybindings, per browser.
  let vimOn = false;
  try { vimOn = localStorage.getItem('texwerk-vim') === '1'; } catch { /* default off */ }
  const vimBtn = h('button', { class: `ghost icon authors-toggle${vimOn ? ' on' : ''}`, title: 'Vim keybindings (:w compiles)' }, 'Vim');
  vimBtn.addEventListener('click', () => {
    vimOn = !vimOn;
    vimBtn.classList.toggle('on', vimOn);
    try { localStorage.setItem('texwerk-vim', vimOn ? '1' : '0'); } catch { /* ignore */ }
    current?.setVim(vimOn);
    current?.view.focus();
  });
  authorsMap.observe(() => scheduleAuthors());
  editorTools.append(authorsBtn, spellBtn, vimBtn);
  editorHead.append(authorsLegend, editorTools);
  const editorHost = h('div', { class: 'editor-host' });
  const editorPane = h('div', { class: 'pane' }, editorHead, editorHost);

  const tree = new FileTree({
    project: () => project, texts, bins, dirs,
    onOpen: (path) => openFile(path),
    setStatus,
    getMainFile: () => settings.mainFile,
    setMainFile: (path) => void saveSettings({ mainFile: path }),
  });
  const viewer = new Viewer({
    project: () => project,
    onJumpToSource: (file, line) => openFile(file, line),
    onCloseFile: () => tree.setViewing(null),
    onSyncFromCursor: () => void syncToPdf(),
    onPinClick: (id, rect) => comments.openThread(id, rect),
    onPdfLoaded: () => schedulePins(0),
    onTabChange: (tab) => { if (tab === 'chat') chat.shown(); },
    onSlowPages: (pages) => { slowPages = pages; renderPdfInfo(); },
    onFigureDoubleClick: (click) => void figureMenu(click),
  });

  /**
   * A double-click on an included figure: a small menu right there, to open
   * the figure's file or go to the \includegraphics that places it. Anything
   * else (or a figure we cannot trace) jumps to the source as before.
   */
  async function figureMenu(click: FigureClick): Promise<void> {
    const at = await viewer.sourceAt(click.page, click.x, click.y);
    if (!at) return;
    const source = texts.get(at.file)?.toString();
    const include = source ? findInclude(source, at.line, click.index, click.count) : null;
    if (!include) { openFile(at.file, at.line); return; }
    const files = [...texts.keys(), ...bins.keys()];
    const graphic = resolveGraphic(include.name, files, graphicsPaths([...texts.values()].map((t) => t.toString())));
    menuAt(click.clientX, click.clientY, [
      h('div', { class: 'menu-head figure-name', title: graphic ?? include.name }, graphic ?? include.name),
      h('button', {
        disabled: !graphic,
        title: graphic ? `Show ${graphic}` : `No file in the project matches "${include.name}"`,
        onclick: () => graphic && openFile(graphic),
      }, 'Jump into figure'),
      h('button', { onclick: () => openFile(at.file, include.line) },
        'Jump to where it is included', h('span', { class: 'hint' }, `${at.file.split('/').pop()}:${include.line}`)),
    ]);
  }

  // ------------------------------------------------------------ PDF weight
  let slowPages: SlowPage[] = [];
  const pageList = (pages: SlowPage[]) => {
    const numbers = pages.map((p) => p.page);
    return `page${numbers.length === 1 ? '' : 's'} ${numbers.length > 3 ? `${numbers.slice(0, 3).join(', ')}…` : numbers.join(', ')}`;
  };

  function renderPdfInfo(): void {
    const bytes = compile?.hasPdf ? compile.pdfBytes : undefined;
    pdfInfoBtn.hidden = bytes === undefined && !slowPages.length;
    if (pdfInfoBtn.hidden) return;
    const level = bytes === undefined ? 'ok' : pdfSizeLevel(bytes);
    pdfInfoBtn.className = `pdf-info ${slowPages.length ? 'bad' : level}`;
    pdfInfoBtn.replaceChildren(
      bytes !== undefined ? h('span', { class: `size ${level}` }, formatMegabytes(bytes)) : '',
      slowPages.length ? h('span', { class: 'slow' }, `⚠ slow ${pageList(slowPages)}`) : '');
    pdfInfoBtn.title = [
      bytes !== undefined ? `The compiled PDF is ${formatMegabytes(bytes)}. Everyone opening the project downloads all of it.` : '',
      slowPages.length ? `Some pages take long to draw: ${pageList(slowPages)}.` : '',
      'Click for details.',
    ].filter(Boolean).join(' ');
  }

  pdfInfoBtn.addEventListener('click', () => {
    const bytes = compile?.hasPdf ? compile.pdfBytes : undefined;
    const heavy = compile?.heaviestInputs ?? [];
    dialog((close) => [
      h('h2', {}, 'PDF size and speed'),
      ...(bytes !== undefined ? [
        h('p', {}, 'The compiled PDF is ', h('b', { class: `pdf-size-text ${pdfSizeLevel(bytes)}` }, formatMegabytes(bytes)), '. ',
          'Everyone opening the project downloads all of it, which is slow on a home connection; after a compile, viewers only download what changed, usually much less unless a figure changed. ',
          `The size shows green below ${PDF_SIZE_WARN / 1e6} MB, yellow below ${PDF_SIZE_BAD / 1e6} MB, and red above.`),
        ...(heavy.length && pdfSizeLevel(bytes) !== 'ok' ? [
          h('h3', {}, 'Largest files the paper includes'),
          h('ul', {}, ...heavy.map((f) => h('li', {}, h('code', {}, f.path), ` — ${formatMegabytes(f.bytes)}`))),
          h('p', { class: 'muted' }, 'Figures exported at print resolution with losslessly stored images are the usual culprits. 300 dpi JPEG images are plenty for a paper: re-export them, or shrink a PDF figure with ',
            h('code', {}, 'gs -sDEVICE=pdfwrite -dPDFSETTINGS=/printer -sColorConversionStrategy=RGB -o small.pdf big.pdf'), '.'),
        ] : []),
      ] : []),
      ...(slowPages.length ? [
        h('h3', {}, 'Slow pages'),
        h('ul', {}, ...slowPages.map((p) => h('li', {},
          `Page ${p.page}: ${(p.ms / 1000).toFixed(1)} s to draw here`,
          p.ops ? `, ${p.ops.toLocaleString('en-US')} drawing operations` : '', '.'))),
        h('p', {}, 'Usually a plot with very many vector elements, such as a scatter plot with tens of thousands of points: every viewer redraws each one. ',
          'Rasterize the dense part (matplotlib: ', h('code', {}, 'rasterized=True'), ' on the scatter, then save the PDF with ', h('code', {}, 'dpi=300'), '), or save the figure as a PNG.'),
      ] : []),
      h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: close }, 'OK')),
    ]);
  });

  // ------------------------------------------------------------ comments
  let pinsTimer: number | undefined;
  let pinsRequest = 0;
  const comments = new Comments({
    project: () => project,
    doc,
    me: () => me,
    canModerate: () => meInfo.admin,
    reveal: (t) => revealThread(t),
    onChange: () => {
      updateEditorComments();
      viewer.setCommentsPanel(comments.panel, comments.openCount);
      schedulePins(500);
    },
  });
  viewer.setCommentsPanel(comments.panel, comments.openCount);

  // ------------------------------------------------------------ chat
  const chat = new Chat({
    project: () => project,
    doc,
    me: () => me,
    present: () => [...new Set([...(awareness.getStates() as Map<number, PeerState>).values()].map((s) => s.user?.name).filter((n): n is string => Boolean(n)))],
    visible: () => viewer.activeTab === 'chat',
    isFile: (path) => texts.has(path) || bins.has(path),
    openRef: (ref) => {
      if ('commentId' in ref) goToThread(ref.commentId);
      else if (texts.has(ref.file)) openFile(ref.file, ref.line);
      else toast(`"${ref.file}" is not a text file in this project.`);
    },
    onChange: () => {
      viewer.setChatPanel(chat.panel, chat.unread, chat.mentioned > 0);
      updateDocumentTitle();
    },
  });
  viewer.setChatPanel(chat.panel, chat.unread, chat.mentioned > 0);
  function updateDocumentTitle(): void {
    document.title = `${chat.titlePrefix}${projectName} — TeXWerk`;
  }

  function updateEditorComments(): void {
    if (!current || !currentPath) return;
    current.setComments(comments.visible(currentPath).map((t) => ({
      id: t.id, from: t.from!, to: t.to!, color: colorFor(t.login.replace(/:agent$/, '')), replies: t.messages.length,
    })));
  }

  /** Open a thread from a chat reference or a comment link: its card and its text. */
  function goToThread(id: string): void {
    const t = comments.find(id);
    if (!t) { toast('That comment no longer exists.'); return; }
    viewer.showTab('comments');
    comments.select(t.id);
    revealThread(t);
  }

  function revealThread(t: CommentThread): void {
    if (t.from === null) { toast('The text this comment was on has been deleted.'); return; }
    viewStates.delete(t.path);
    openFile(t.path);
    setTimeout(() => current?.selectRange(t.from!, t.to!), 0);
  }

  function schedulePins(delay: number): void {
    window.clearTimeout(pinsTimer);
    pinsTimer = window.setTimeout(() => void refreshPins(), delay);
  }
  async function refreshPins(): Promise<void> {
    const threads = comments.visible();
    if (!viewer.pdfLoaded || !threads.length) { viewer.setPins([]); return; }
    const request = ++pinsRequest;
    try {
      const r = await api<{ results: Array<{ page: number; x: number; top: number; bottom: number } | null> }>('POST', `/api/synctex/lines?project=${encodeURIComponent(project)}`,
        { items: threads.map((t) => ({ file: t.path, line: t.line })) });
      if (request !== pinsRequest) return;
      const pins: PdfPin[] = [];
      for (const [i, t] of threads.entries()) {
        const pos = r.results[i];
        if (!pos) continue;
        // SyncTeX knows the paragraph; the PDF's own text says where the words are.
        const spot = await viewer.locate(pos.page, pos.top, pos.bottom, t.quote, pos.x);
        if (!spot) continue;
        pins.push({ id: t.id, page: pos.page, x: spot.x, y: spot.y, width: spot.width, height: spot.height, color: colorFor(t.login.replace(/:agent$/, '')), title: `${t.messages[0]?.author}: ${t.messages[0]?.text ?? ''}`.slice(0, 200) });
      }
      if (request !== pinsRequest) return;
      viewer.setPins(pins);
    } catch { /* no synctex: no pins */ }
  }

  const leftSplit = h('div', { class: 'splitter' });
  const rightSplit = h('div', { class: 'splitter right' });
  const body = h('div', { class: 'body' }, tree.root, leftSplit, editorPane, rightSplit, viewer.root);
  const shell = h('div', { class: 'shell' }, toolbar, h('div'), body, statusbar);
  app.replaceChildren(shell);
  restoreLayout(body);
  bindSplitter(leftSplit, body, 'left');
  bindSplitter(rightSplit, body, 'right');

  if (!access) {
    // A small way to change the typed name without leaving the project.
    const nameInput = h('input', { value: storedName(), spellcheck: 'false' });
    const rename = () => {
      const v = nameInput.value.trim();
      if (!v || v === storedName()) return;
      storeName(v);
      location.reload();
    };
    nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') rename(); });
    statusbar.insertBefore(h('span', {}, 'you: ', nameInput), statusCursor);
    nameInput.style.cssText = 'width:120px;padding:0 5px;height:18px;font-size:11px';
  }

  // ------------------------------------------------------------ connection
  const wsUrl = () => {
    const url = new URL(withName(`/ws?project=${encodeURIComponent(project)}`), location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.href;
  };
  let synced = false;
  let pendingOpen: string | null = new URLSearchParams(location.search).get('file');
  // A comment link (?comment=<id>): opened once the document is here.
  const pendingComment = new URLSearchParams(location.search).get('comment');
  const provider = new Provider({
    url: wsUrl(),
    doc,
    awareness,
    onStatus: (status, detail) => {
      const dot = status === 'connected' ? 'ok' : status === 'connecting' ? 'warn' : 'bad';
      statusConn.replaceChildren(h('span', { class: `dot ${dot}` }), status === 'connected' ? 'live' : status === 'connecting' ? 'connecting…' : `offline${detail ? ` — ${detail}` : ' — reconnecting'}`);
    },
    onSynced: () => {
      if (synced) return;
      synced = true;
      // Tabs kept from last time, less those whose files are gone since.
      tabs.prune();
      const initial = pendingOpen && (texts.has(pendingOpen) || bins.has(pendingOpen)) ? pendingOpen
        : settings.mainFile && texts.has(settings.mainFile) ? settings.mainFile
          : [...texts.keys()].find((p) => p.endsWith('.tex')) ?? null;
      pendingOpen = null;
      if (initial) openFile(initial);
      else showPlaceholder();
      if (pendingComment) {
        goToThread(pendingComment);
        const url = new URL(location.href);
        url.searchParams.delete('comment');
        history.replaceState(null, '', url);
      }
    },
    onEvent: (event) => onServerEvent(event),
    // The server restarted and reloaded the project: this tab's copy belongs
    // to the old document. Start over from the server's.
    onReset: () => {
      statusConn.replaceChildren(h('span', { class: 'dot warn' }), 'server restarted — reloading…');
      setTimeout(() => location.reload(), 600);
    },
  });
  window.addEventListener('beforeunload', () => provider.destroy());

  function onServerEvent(event: ServerEvent): void {
    if (event.t === 'hello') {
      me = event.you;
      settings = event.settings;
      if (event.readOnly !== readOnly) {
        readOnly = event.readOnly;
        applyReadOnly();
      }
      awareness.setLocalStateField('user', { name: me.name, color: me.color, colorLight: `${me.color}33` });
      setCompile(event.compile);
      void api<{ compile: CompileSummary; output: string; log: string }>('GET', `/api/compile?project=${encodeURIComponent(project)}`)
        .then((r) => viewer.setCompile(r.compile, r.output, r.log));
      tree.render();
      tabs.render();
    } else if (event.t === 'compile') {
      setCompile(event.compile);
      if (event.compile.state === 'done') {
        void api<{ compile: CompileSummary; output: string; log: string }>('GET', `/api/compile?project=${encodeURIComponent(project)}`)
          .then((r) => viewer.setCompile(r.compile, r.output, r.log));
      }
    } else if (event.t === 'settings') {
      settings = event.settings;
      tree.render();
      tabs.render();
    } else if (event.t === 'history' || event.t === 'git') {
      if (historyView) scheduleHistoryRefresh();
    } else if (event.t === 'renamed') {
      // Sent after the server finished copying the moved file's text, so open
      // it immediately; texts.observe already moved the tab and view state.
      if ((event.from === currentPath || event.to === pendingMove) && texts.has(event.to)) {
        openFile(event.to, undefined, true);
      }
    } else if (event.t === 'moved') {
      followMove(event.to);
    } else if (event.t === 'notice') {
      toast(event.message);
    }
  }

  /** View-only access: nothing on screen may look like it changes the project. */
  function applyReadOnly(): void {
    roBadge.hidden = !readOnly;
    updateTitleAffordance();
    for (const b of [compileMore, labelBtn, gitBtn, agentBtn]) b.hidden = readOnly;
    tree.setReadOnly(readOnly);
    if (currentPath && texts.has(currentPath)) {
      const path = currentPath;
      saveViewState();
      currentPath = null;
      currentText = null;
      openFile(path, undefined, true);
    }
  }

  shareBtn.addEventListener('click', () => showShareDialog(project, meInfo));

  // ------------------------------------------------------------ renaming
  /**
   * The project now lives at `to` — renamed from this tab or another. The
   * server closes our socket once the folder has moved; pointing the provider
   * at the new id first makes the reconnect resume the same document.
   */
  function followMove(to: string): void {
    if (to === project) return;
    const from = project;
    project = to;
    tabs.projectMoved(from);
    projectName = to.split('/').pop()!;
    if (!titleEl.querySelector('input')) titleEl.textContent = projectName;
    updateDocumentTitle();
    const params = new URLSearchParams(location.search);
    params.set('project', to);
    history.replaceState(history.state, '', `${location.pathname}?${params}`);
    provider.setUrl(wsUrl());
  }

  // Click the name to rename the project in place. Only the owner may (the
  // server checks too); a view-only person or a non-owner just sees the name.
  let canRename = !access;
  const updateTitleAffordance = () => {
    titleEl.classList.toggle('editable', canRename && !readOnly);
    titleEl.title = canRename && !readOnly ? `${project} — click to rename` : project;
  };
  if (access) {
    void api<{ canManage?: boolean }>('GET', `/api/access?project=${encodeURIComponent(project)}`)
      .then((r) => { canRename = Boolean(r.canManage); updateTitleAffordance(); }, () => {});
  }
  updateTitleAffordance();
  titleEl.addEventListener('click', () => {
    if (!canRename || readOnly || titleEl.querySelector('input')) return;
    const input = h('input', { class: 'title-input', value: projectName, spellcheck: 'false', maxlength: '120', 'aria-label': 'Project name' });
    // As wide as the name, so the toolbar does not jump while typing.
    const fit = () => { input.style.width = `${Math.max(8, input.value.length + 2)}ch`; };
    fit();
    titleEl.replaceChildren(input);
    input.focus();
    input.select();
    let done = false;
    const finish = async (commit: boolean) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      if (commit && name && name !== projectName) {
        input.disabled = true;
        setStatus('Renaming…');
        try {
          const r = await api<{ id: string }>('POST', `/api/projects/rename?project=${encodeURIComponent(project)}&newName=${encodeURIComponent(name)}`);
          followMove(r.id);
          toast(`Renamed to ${projectName}`, 'ok');
        } catch (err) {
          toast((err as Error).message, 'bad');
        } finally {
          setStatus(null);
        }
      }
      titleEl.replaceChildren(projectName);
      updateTitleAffordance();
    };
    input.addEventListener('input', fit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); void finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); void finish(false); }
      e.stopPropagation();
    });
    input.addEventListener('blur', () => void finish(true));
  });

  // ------------------------------------------------------------ files
  function showPlaceholder(): void {
    saveViewState();
    current?.destroy();
    current = null;
    currentPath = null;
    currentText = null;
    pendingMove = null;
    editorTools.hidden = true;
    authorsLegend.replaceChildren();
    editorHost.replaceChildren(h('div', { class: 'editor-placeholder' },
      h('div', {}, h('div', {}, 'No file open.'), h('div', { class: 'muted' }, 'Pick a file on the left, or drop files there to upload.'))));
    awareness.setLocalStateField('file', null);
    awareness.setLocalStateField('cursor', null);
    statusCursor.textContent = '';
    tree.select(null);
    const url = new URL(location.href);
    url.searchParams.delete('file');
    history.replaceState(null, '', url);
  }

  function openFile(path: string, line?: number, keepHistory = false): void {
    const ytext = texts.get(path);
    if (!ytext) {
      const info = bins.get(path);
      if (!info) { toast(`${path} is not in the project`, 'bad'); return; }
      if (historyView && !keepHistory) closeHistory();
      viewer.showFile(path, info.hash);
      tree.setViewing(path);
      return;
    }
    const rebind = currentPath !== path || currentText !== ytext;
    if (historyView && !keepHistory) closeHistory(!rebind && !line);
    pendingMove = null;
    if (rebind) {
      saveViewState();
      current?.destroy();
      // Our caret leaves the old file before it appears in the new one.
      awareness.setLocalStateField('cursor', null);
      editorHost.replaceChildren();
      current = new CodeEditor(editorHost, {
        path,
        ytext,
        readOnly,
        awareness,
        vim: vimOn,
        spellcheck: spellOn,
        project: {
          texts: () => [...texts.entries()].map(([p, t]) => [p, () => t.toString()] as [string, () => string]),
          files: () => [...texts.keys(), ...bins.keys()],
        },
        onCursor: (l, c) => { statusCursor.textContent = `Ln ${l}, Col ${c}`; },
        onCompile: () => void runCompile(),
        onSyncToPdf: (line) => void syncToPdf(line),
        onComment: (from, to, rect) => {
          const quote = ytext.toString().slice(from, to);
          comments.compose(path, from, to, quote, rect, () => current?.view.focus());
        },
        onOpenThread: (ids, rect) => comments.openThread(ids[0], rect),
      });
      currentPath = path;
      currentText = ytext;
      updateEditorComments();
      awareness.setLocalStateField('file', path);
      tabs.open(path);
      editorTools.hidden = false;
      updateAuthors();
      tree.select(path);
      const url = new URL(location.href);
      url.searchParams.set('file', path);
      history.replaceState(null, '', url);
      if (!line && restoreViewState(path)) return;
    }
    if (line) {
      viewStates.delete(path);
      setTimeout(() => current?.goToLine(line), 0);
    } else if (!historyView) current!.view.focus();
  }

  // ------------------------------------------------------------ tab state
  // Where the caret and the scroll were in each file, for coming back to it
  // from its tab. Both are kept as positions in the shared text, so they stay
  // on their words while others edit above them: the caret, and the line at
  // the top of the view with how far it was scrolled past. A moved file is a
  // new text on the server, where those positions mean nothing: then the
  // plain offsets kept beside them, as the text is the same, place them.
  type Spot = { rel: Y.RelativePosition | null; index: number };
  type ViewState = { anchor: Spot; head: Spot; top: Spot; past: number };
  const viewStates = new Map<string, ViewState>();

  function captureViewState(): ViewState | null {
    if (!current || !currentPath) return null;
    const ytext = currentText;
    const spot = (index: number): Spot => ({ rel: ytext ? Y.createRelativePositionFromTypeIndex(ytext, index) : null, index });
    const { view } = current;
    const { anchor, head } = view.state.selection.main;
    // Hidden (History view, or PDF view on a narrow screen): layout reads 0, so
    // keep the last captured scroll instead of overwriting it with the top.
    if (view.scrollDOM.clientHeight === 0) {
      const prev = viewStates.get(currentPath);
      return prev ? { ...prev, anchor: spot(anchor), head: spot(head) } : null;
    }
    const height = Math.max(0, view.scrollDOM.getBoundingClientRect().top - view.documentTop);
    const line = view.lineBlockAtHeight(height);
    return { anchor: spot(anchor), head: spot(head), top: spot(line.from), past: Math.max(0, height - line.top) };
  }

  function saveViewState(): void {
    const state = captureViewState();
    if (state && currentPath && texts.has(currentPath)) viewStates.set(currentPath, state);
  }

  /** Put the caret and the scroll back where they were in `path`; false if there is nothing to restore. */
  function restoreViewState(path: string): boolean {
    const state = viewStates.get(path);
    const ytext = texts.get(path);
    if (!state || !current || !ytext) return false;
    const len = current.view.state.doc.length;
    const at = ({ rel, index }: Spot) => {
      const abs = rel && Y.createAbsolutePositionFromRelativePosition(rel, doc);
      return Math.min(len, abs && abs.type === ytext ? abs.index : index);
    };
    current.view.dispatch({
      selection: { anchor: at(state.anchor), head: at(state.head) },
      // A scroll asked for after this one (following someone, opening a comment) wins.
      effects: EditorView.scrollIntoView(at(state.top), { y: 'start', yMargin: -state.past }),
    });
    if (!historyView) current.view.focus();
    return true;
  }

  // Files leaving the project. The server moves a file or folder in one
  // change that takes the old paths away and adds the new ones (each a new
  // text, filled in the changes right after): then tabs, caret and scroll go
  // along. Paths that went without coming back elsewhere were deleted; their
  // tabs close, unless the file is back within a moment (an editor or agent
  // saving by replacing the file).
  texts.observe((event) => {
    const removed: string[] = [];
    const added: string[] = [];
    for (const [key, change] of event.changes.keys) {
      if (change.action === 'delete') removed.push(key);
      else if (change.action === 'add') added.push(key);
    }
    // Active file replaced by a new Y.Text (e.g. deleted and recreated within
    // the grace window by an editor or agent saving atomically): rebind the
    // editor to the new text while keeping the tab and caret/scroll offsets.
    if (currentPath && event.keysChanged.has(currentPath)) {
      const live = texts.get(currentPath);
      if (live && live !== currentText) {
        const path = currentPath;
        const state = captureViewState();
        if (state) viewStates.set(path, state);
        currentPath = null;
        currentText = null;
        openFile(path, undefined, true);
      }
    }
    if (!removed.length) return;
    const activeBefore = pendingMove ?? currentPath;
    const moves = detectMoves(removed, added);
    for (const [from, to] of moves) {
      const state = from === currentPath ? captureViewState() : viewStates.get(from);
      viewStates.delete(from);
      if (state) viewStates.set(to, state);
      tabs.rename(from, to);
    }
    const moved = activeBefore ? moves.get(activeBefore) : undefined;
    if (moved) {
      pendingMove = moved;
      // Fallback if the `renamed` event does not open it first (e.g. a move
      // arriving in a sync batch without a separate event).
      setTimeout(() => { if (pendingMove === moved && texts.has(moved)) openFile(moved, undefined, true); }, 250);
    }
    const deleted = removed.filter((p) => !moves.has(p));
    if (deleted.length) {
      setTimeout(() => {
        const gone = deleted.filter((p) => !texts.has(p));
        const active = pendingMove ?? currentPath;
        // Close background tabs before the active one, so a deleted neighbour
        // (e.g. from deleting a folder) is not picked to replace it.
        for (const p of gone) {
          if (p === active) continue;
          viewStates.delete(p);
          tabs.remove(p);
        }
        if (active && gone.includes(active)) {
          pendingMove = null;
          viewStates.delete(active);
          const next = tabs.remove(active);
          if (next) openFile(next, undefined, true); else showPlaceholder();
        }
      }, 60);
    }
  });
  bins.observe((event) => {
    const viewing = viewer.viewingFile;
    if (viewing && event.keysChanged.has(viewing)) {
      const info = bins.get(viewing);
      if (info) viewer.showFile(viewing, info.hash);
      else { viewer.closeFile(); tree.setViewing(null); }
    }
  });

  // ------------------------------------------------------------ presence
  function renderPresence(): void {
    // One avatar per person, not per tab: the same person in two tabs or on
    // two machines is one entry (name and colour, which comes from the login;
    // a mirror is "… · agent", so it stays separate). Following a person goes
    // to the session that moved most recently.
    const states = awareness.getStates() as Map<number, PeerState>;
    const personKey = (u: NonNullable<PeerState['user']>) => `${u.name}|${u.color}`;
    const mine = states.get(doc.clientID)?.user;
    const myKey = mine ? personKey(mine) : null;
    const lastUpdated = (id: number) => awareness.meta.get(id)?.lastUpdated ?? 0;
    const people = new Map<string, { isMe: boolean; user: NonNullable<PeerState['user']>; sessions: Array<{ id: number; state: PeerState }> }>();
    const byFile = new Map<string, string[]>();
    for (const [id, state] of states) {
      if (!state.user) continue;
      const key = personKey(state.user);
      const isMe = id === doc.clientID || key === myKey;
      const person = people.get(key) ?? { isMe, user: state.user, sessions: [] };
      person.sessions.push({ id, state });
      people.set(key, person);
      if (!isMe && state.file) {
        const list = byFile.get(state.file) ?? [];
        if (!list.includes(key)) list.push(key);
        byFile.set(state.file, list);
      }
    }
    tree.setPresence(byFile);
    const sorted = [...people.values()].sort((a, b) => (a.isMe ? -1 : b.isMe ? 1 : a.user.name.localeCompare(b.user.name)));
    presenceEl.replaceChildren(...sorted.map(({ isMe, user: u, sessions }) => {
      const agent = Boolean(u.agent) || / · agent$/.test(u.name);
      const active = sessions.filter((s) => s.id !== doc.clientID && s.state.file).sort((a, b) => lastUpdated(b.id) - lastUpdated(a.id))[0];
      const files = [...new Set(sessions.map((s) => s.state.file).filter(Boolean))].join(', ');
      const elsewhere = isMe && sessions.length > 1 ? `, also open in ${sessions.length - 1} other window${sessions.length > 2 ? 's' : ''}` : '';
      const node = h('span', {
        class: `person${isMe ? ' me' : ''}${agent ? ' agent' : ''}`,
        style: `background:${u.color}`,
        title: `${u.name}${isMe ? ` (you${elsewhere})` : ''}${files ? ` — ${files}` : ''}`,
      }, agent ? '⚙' : initials(u.name));
      if (!isMe && active) node.addEventListener('click', () => followPeer(active.state));
      return node;
    }));
  }
  awareness.on('change', renderPresence);

  /** Jump to where someone is working. */
  function followPeer(state: PeerState): void {
    if (!state.file) return;
    openFile(state.file);
    viewStates.delete(state.file);
    const cursor = state.cursor as { head?: unknown } | null | undefined;
    const ytext = texts.get(state.file);
    if (cursor?.head && ytext && current) {
      try {
        const rel = Y.createRelativePositionFromJSON(cursor.head);
        const abs = Y.createAbsolutePositionFromRelativePosition(rel, doc);
        if (abs && abs.type === ytext) current.revealPosition(abs.index);
      } catch { /* stale */ }
    }
  }

  // ------------------------------------------------------------ compile
  let compileClickedAt = 0;
  let compileLabelTimer: number | undefined;
  function setCompile(summary: CompileSummary): void {
    compile = summary;
    viewer.setCompile(summary);
    renderPdfInfo();
    const running = summary.state === 'running';
    // A compile with nothing to do finishes in a tenth of a second; keep the
    // busy state up long enough to be seen, so a click visibly did something.
    window.clearTimeout(compileLabelTimer);
    const shownFor = Date.now() - compileClickedAt;
    if (running || shownFor < 700) {
      compileBtn.textContent = '… Compiling';
      compileBtn.classList.add('busy');
      if (!running) compileLabelTimer = window.setTimeout(() => setCompile(summary), 700 - shownFor);
      if (!running) return;
    } else {
      compileBtn.textContent = '▶ Recompile';
      compileBtn.classList.remove('busy');
    }
    const errors = summary.issues.filter((i) => i.level === 'error').length;
    if (running) statusCompile.replaceChildren(h('span', { class: 'dot warn' }), `compiling${summary.by ? ` (${summary.by})` : ''}…`);
    else if (summary.rev === 0) statusCompile.replaceChildren(h('span', { class: 'dot' }), 'not compiled');
    else statusCompile.replaceChildren(h('span', { class: `dot ${summary.ok ? 'ok' : errors ? 'bad' : 'warn'}` }),
      summary.ok
        ? (summary.upToDate ? `up to date — nothing changed since the last compile (${new Date(summary.finishedAt).toLocaleTimeString()})` : `compiled ${new Date(summary.finishedAt).toLocaleTimeString()}`)
        : `${errors} error${errors === 1 ? '' : 's'}`);
    if (!running && compileClickedAt && Date.now() - compileClickedAt < 5 * 60_000 && summary.by === me.name) {
      compileClickedAt = 0;
      if (summary.upToDate && summary.ok) toast('Already up to date — nothing changed since the last compile.', '', 2200);
      statusCompile.classList.remove('flash');
      void statusCompile.offsetWidth;
      statusCompile.classList.add('flash');
    }
  }

  async function runCompile(clean = false): Promise<void> {
    compileClickedAt = Date.now();
    viewer.noteCompileClicked(me.name);
    compileBtn.textContent = '… Compiling';
    compileBtn.classList.add('busy');
    try {
      await api('POST', `/api/compile?project=${encodeURIComponent(project)}${clean ? '&clean=1' : ''}`);
    } catch (err) { toast((err as Error).message, 'bad'); }
  }

  async function saveSettings(patch: Partial<ProjectSettings>): Promise<void> {
    try {
      const r = await api<{ settings: ProjectSettings }>('POST', `/api/settings?project=${encodeURIComponent(project)}`, patch);
      settings = r.settings;
      tree.render();
      tabs.render();
    } catch (err) { toast((err as Error).message, 'bad'); }
  }

  /**
   * Show a source line in the PDF: the cursor's (Ctrl+Alt+→), or a
   * double-clicked one — which stays quiet where the PDF has nothing, since
   * double-clicking is also how people select a word.
   */
  async function syncToPdf(clicked?: number): Promise<void> {
    if (!current || !currentPath) return;
    const line = clicked ?? current.currentLine();
    const r = await api<{ page: number | null; y?: number }>('GET', `/api/synctex/view?project=${encodeURIComponent(project)}&file=${encodeURIComponent(currentPath)}&line=${line}`);
    if (r.page) viewer.revealInPdf(r.page, r.y ?? 0);
    else if (clicked === undefined) toast('No position in the PDF for this line (compile first).');
  }

  compileBtn.addEventListener('click', () => void runCompile());
  compileMore.addEventListener('click', () => {
    const mainSelect = h('select', {});
    for (const p of [...texts.keys()].filter((f) => f.endsWith('.tex')).sort()) {
      mainSelect.append(h('option', { value: p, selected: p === settings.mainFile }, p));
    }
    mainSelect.addEventListener('change', () => void saveSettings({ mainFile: mainSelect.value }));
    const engine = h('select', {});
    for (const e of ['pdflatex', 'xelatex', 'lualatex'] as const) engine.append(h('option', { value: e, selected: e === settings.engine }, e));
    engine.addEventListener('change', () => void saveSettings({ engine: engine.value as ProjectSettings['engine'] }));
    const auto = h('input', { type: 'checkbox', checked: settings.autoCompile });
    auto.addEventListener('change', () => void saveSettings({ autoCompile: (auto as HTMLInputElement).checked }));
    menu(compileMore, [
      h('div', { class: 'menu-head' }, 'Compile'),
      h('label', { class: 'item' }, auto, 'Auto-compile after edits'),
      h('div', { class: 'menu-field' }, h('span', { class: 'muted' }, 'main'), mainSelect),
      h('div', { class: 'menu-field' }, h('span', { class: 'muted' }, 'engine'), engine),
      h('div', { class: 'menu-sep' }),
      h('button', { onclick: () => viewer.showTab('log') }, 'Show compile log'),
      h('button', { title: 'Delete all build files (aux, bbl, …) and compile again', onclick: () => void runCompile(true) }, 'Recompile from scratch'),
    ]);
  });

  // ------------------------------------------------------------ history
  let historyTimer: number | undefined;
  function scheduleHistoryRefresh(): void {
    window.clearTimeout(historyTimer);
    historyTimer = window.setTimeout(() => void historyView?.refresh(), 400);
  }

  function openHistory(): void {
    if (historyView) { closeHistory(); return; }
    saveViewState();
    historyView = new HistoryView({ project: () => project, onClose: () => closeHistory(), onLabel: openLabelDialog });
    editorPane.style.display = 'none';
    rightSplit.style.display = 'none';
    viewer.root.style.display = 'none';
    body.append(historyView.root);
    historyBtn.classList.add('on');
    void historyView.refresh().catch((err) => toast((err as Error).message, 'bad'));
  }

  function closeHistory(restore = true): void {
    historyView?.destroy();
    historyView?.root.remove();
    historyView = null;
    editorPane.style.display = '';
    rightSplit.style.display = '';
    viewer.root.style.display = '';
    historyBtn.classList.remove('on');
    if (restore && currentPath) restoreViewState(currentPath);
  }
  historyBtn.addEventListener('click', openHistory);

  // ------------------------------------------------------------ large files
  type LargeFile = { path: string; bytes: number };

  // "Don't ask again" holds for this project in this browser: another
  // project's repository may well need the warning.
  const largeFilesKey = () => `texwerk-large-files-ok:${project}`;
  const largeFilesAllowed = () => { try { return localStorage.getItem(largeFilesKey()) === '1'; } catch { return false; } };
  const setLargeFilesAllowed = (on: boolean) => {
    try { if (on) localStorage.setItem(largeFilesKey(), '1'); else localStorage.removeItem(largeFilesKey()); } catch { /* private mode: ask every time */ }
  };

  function confirmLargeFiles(files: LargeFile[]): Promise<boolean> {
    return new Promise((resolve) => {
      let proceed = false;
      const dontAsk = h('input', { type: 'checkbox' });
      const cancel = h('button', { class: 'primary' }, 'Cancel');
      const one = files.length === 1;
      const refused = files.some((f) => f.bytes > GITHUB_MAX_FILE_BYTES);
      const closeDialog = dialog((close) => [
        h('h2', {}, `Commit ${files.length === 1 ? 'a large file' : `${files.length} large files`}?`),
        h('ul', { class: 'large-files' }, ...files.map((f) => h('li', {},
          h('code', {}, f.path), ` — ${formatMegabytes(f.bytes)}`,
          f.bytes > GITHUB_MAX_FILE_BYTES ? h('span', { class: 'bad' }, ' (too big for GitHub)') : ''))),
        h('p', {}, `${one ? 'This file is' : 'These files are'} ${LARGE_FILE_BYTES / 1e6} MB or more. Git keeps every version of a file for good: once committed and pushed, `,
          `${one ? 'it stays' : 'they stay'} in the repository's history and every clone downloads ${one ? 'it' : 'them'}, even after you delete or shrink ${one ? 'it' : 'them'}. `,
          refused ? 'GitHub refuses files over 100 MB, so a push would fail.' : 'GitHub warns about files over 50 MB and refuses them over 100 MB.'),
        h('p', { class: 'muted' }, 'Shrinking a figure first is usually easy: 300 dpi JPEG images are plenty for a paper, and the PDF size button next to Recompile shows how.'),
        h('div', { class: 'actions' },
          h('label', { class: 'dont-ask', title: 'Commit large files in this project without asking, in this browser. Git… turns the question back on.' }, dontAsk, 'Don\'t ask again'),
          cancel,
          h('button', { class: 'danger', onclick: () => {
            proceed = true;
            if ((dontAsk as HTMLInputElement).checked) setLargeFilesAllowed(true);
            close();
          } }, 'Proceed anyway')),
      ], { onClose: () => resolve(proceed) });
      cancel.addEventListener('click', closeDialog);
      // Enter should never commit the large files: the safe answer has the focus.
      cancel.focus();
    });
  }

  /**
   * Send a request that commits. When the server answers with large files
   * instead, ask, and send it again with `allowLarge` — or return null.
   */
  async function committing<T>(send: (allowLarge: boolean) => Promise<T>): Promise<T | null> {
    if (largeFilesAllowed()) return send(true);
    try {
      return await send(false);
    } catch (err) {
      const files = err instanceof ApiError && err.status === 409 ? err.data.largeFiles as LargeFile[] | undefined : undefined;
      if (!files?.length) throw err;
      if (!await confirmLargeFiles(files)) return null;
      return send(true);
    }
  }

  function openLabelDialog(): void {
    dialog((close) => {
      const input = h('input', { placeholder: 'e.g. Submitted to NeurIPS', spellcheck: 'false' });
      const go = h('button', { class: 'primary' }, 'Label');
      const submit = async () => {
        const message = input.value.trim();
        if (!message) { input.focus(); return; }
        go.disabled = true;
        try {
          const done = await committing((allowLarge) => api('POST', `/api/label?project=${encodeURIComponent(project)}`, { message, allowLarge }));
          if (!done) { go.disabled = false; input.focus(); return; }
          close();
          toast(`Labelled "${message}"`, 'ok');
          if (historyView) scheduleHistoryRefresh();
        } catch (err) { toast((err as Error).message, 'bad'); go.disabled = false; }
      };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') void submit(); });
      go.addEventListener('click', () => void submit());
      return [
        h('h2', {}, 'Label this version'),
        h('p', { class: 'muted' }, 'Saves the whole project as a named version: a git commit authored by you. Labels show in the history, can be reverted to, and are what Git… pushes.'),
        input,
        h('div', { class: 'actions' }, h('button', { onclick: close }, 'Cancel'), go),
      ];
    });
  }
  labelBtn.addEventListener('click', openLabelDialog);

  // ------------------------------------------------------------ git
  gitBtn.addEventListener('click', () => {
    dialog((close) => {
      const info = h('div', { class: 'kv' }, h('span', {}, 'loading…'));
      const remote = h('input', { placeholder: 'git@github.com:you/paper.git', spellcheck: 'false' });
      const out = h('pre', { class: 'out', hidden: true });
      const keyBox = h('div', { class: 'deploy-key' });
      const run = async (label: string, work: () => Promise<{ output?: string }>) => {
        out.hidden = false;
        out.classList.remove('bad');
        out.textContent = `${label}…`;
        try {
          const r = await work();
          out.textContent = r.output || `${label}: done.`;
        } catch (err) {
          out.classList.add('bad');
          out.textContent = (err as Error).message;
        }
        await load();
      };
      const load = async () => {
        const r = await api<{ status: { branch: string; remote: string; ahead: number | null; behind: number | null; dirty: boolean; hasCommits: boolean }; deployKey: string | null; host: string }>('GET', `/api/git?project=${encodeURIComponent(project)}`);
        const { status } = r;
        // Filled on first load even though the field has focus; later only if untouched.
        if (!remote.dataset.loaded || document.activeElement !== remote) remote.value = status.remote;
        remote.dataset.loaded = '1';
        info.replaceChildren(
          h('span', {}, 'branch'), h('b', {}, status.branch),
          h('span', {}, 'since label'), h('b', {}, !status.hasCommits ? 'no labels yet — label a version to make the first commit' : status.dirty ? 'unlabelled changes' : 'nothing new'),
          h('span', {}, 'remote'), h('b', {}, status.ahead === null ? (status.remote ? 'not pushed yet' : 'none')
            : `${status.ahead} to push, ${status.behind} to pull`),
          ...(largeFilesAllowed() ? [h('span', {}, 'large files'), h('b', {}, 'committed without asking (this browser) ',
            h('button', { class: 'ghost', onclick: () => { setLargeFilesAllowed(false); void load(); } }, 'Ask again'))] : []));
        renderKey(r.deployKey, status.remote || remote.value.trim(), r.host);
      };
      /** GitHub owner/repo from a remote URL, when it is one. */
      const githubRepo = (url: string) => /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url);
      const renderKey = (key: string | null, url: string, host: string) => {
        const ssh = /^(git@|ssh:\/\/)/.test(url);
        if (url && !ssh) {
          keyBox.replaceChildren(h('p', { class: 'muted' }, 'This remote uses HTTPS: fine for pulling public repositories. To push, use the SSH address (git@github.com:owner/repo.git) and a deploy key.'));
          return;
        }
        if (!key) {
          keyBox.replaceChildren(
            h('p', { class: 'muted' }, 'To push to (or pull from) a private repository, this project gets its own SSH key, which you add to that one repository as a deploy key. It can reach that repository and nothing else, and it does not depend on anyone\'s personal account.'),
            h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: () => void api('POST', `/api/git/deploy-key?project=${encodeURIComponent(project)}`).then(load, (err) => toast((err as Error).message, 'bad')) }, 'Create this project\'s deploy key')));
          return;
        }
        const m = githubRepo(url);
        const repo = m ? `${m[1]}/${m[2]}` : 'OWNER/REPO';
        const title = `TeXWerk: ${projectName} (${host})`;
        const agentText = [
          `Please give the TeXWerk server push access to the GitHub repository ${repo}, using the GitHub CLI (gh).`,
          '',
          ...(m ? [] : [
            'The TeXWerk project has no GitHub remote yet. First create a private repository for it (ask me for the',
            `owner and name if unsure; suggested name: ${projectName.replace(/[^\w.-]+/g, '-')}), e.g.:`,
            '    gh repo create OWNER/REPO --private',
            'and tell me its SSH address (git@github.com:OWNER/REPO.git) so I can paste it into TeXWerk as the remote.',
            '',
          ]),
          `Then add this SSH public key to ${repo} as a deploy key WITH WRITE ACCESS:`,
          '',
          "cat > /tmp/texwerk-deploy-key.pub <<'EOF'",
          key,
          'EOF',
          `gh repo deploy-key add /tmp/texwerk-deploy-key.pub --repo ${repo} --allow-write --title "${title}"`,
          '',
          `Check it with: gh repo deploy-key list --repo ${repo}`,
          'It is a public key; it is safe to share. Do not generate a different key: TeXWerk already holds the private half.',
        ].join('\n');
        keyBox.replaceChildren(
          h('p', {}, 'This project\'s deploy key. Add it to ', m ? h('b', {}, repo) : 'the repository', ' with write access — once:'),
          h('pre', { class: 'cmd' }, key),
          h('ul', {},
            h('li', {}, 'By hand: on GitHub open the repository → Settings → Deploy keys → Add deploy key, paste the key, tick ', h('b', {}, 'Allow write access'), '.'),
            h('li', {}, 'Or let your agent do it (it needs the GitHub CLI, gh, logged in as someone who administers the repository): copy the instructions below into it.')),
          h('div', { class: 'actions' },
            h('button', { onclick: () => void copyText(key).then(() => toast('Key copied', 'ok', 1200)) }, 'Copy key'),
            h('button', { onclick: () => void copyText(agentText).then(() => toast('Instructions copied — paste them into your agent', 'ok', 2500)) }, 'Copy instructions for your agent'),
            h('button', { title: 'Check that the server can reach the repository with this key', onclick: () => void run('Testing the connection', () => api('POST', `/api/git/test?project=${encodeURIComponent(project)}`)) }, 'Test connection')),
          h('details', {}, h('summary', {}, 'Show the instructions for your agent'), h('pre', { class: 'cmd agent-text' }, agentText)));
      };
      void load();
      return [
        h('h2', {}, 'Git'),
        h('p', { class: 'muted' }, 'This project is a git repository on the server. Each label is a commit; push sends labels to the remote, pull merges the remote in (unlabelled changes are committed first).'),
        info,
        h('h3', {}, 'Remote (origin)'),
        h('div', { class: 'row' }, remote,
          h('button', { onclick: () => void run('Saving remote', () => api('POST', `/api/git/remote?project=${encodeURIComponent(project)}`, { url: remote.value.trim() })) }, 'Save')),
        h('div', { class: 'row' },
          h('button', { onclick: openLabelDialog }, 'Label version…'),
          h('span', { class: 'spacer' }),
          h('button', { onclick: () => void run('Pulling', async () => (await committing((allowLarge) => api<{ output?: string }>('POST', `/api/git/pull?project=${encodeURIComponent(project)}`, { allowLarge })))
            ?? { output: 'Pull cancelled: nothing was committed or pulled.' }) }, 'Pull'),
          h('button', { class: 'primary', onclick: () => void run('Pushing', () => api('POST', `/api/git/push?project=${encodeURIComponent(project)}`)) }, 'Push')),
        out,
        h('h3', {}, 'Deploy key'),
        keyBox,
        h('div', { class: 'actions' }, h('button', { onclick: close }, 'Close')),
      ];
    }, { wide: true });
  });

  // ------------------------------------------------------------ agent
  agentBtn.addEventListener('click', () => {
    const origin = location.origin;
    const session = `${origin}/?project=${encodeURIComponent(project)}${access ? '' : `&name=${encodeURIComponent(me.name)}`}`;
    const folder = project.replace(/[^\w.-]+/g, '-');
    const command = `curl -fsSL ${origin}/texwerk-connect.mjs -o texwerk-connect.mjs && node texwerk-connect.mjs '${session}' ${folder}`;
    dialog((close) => [
      h('h2', {}, 'Bring your own agent — or editor'),
      h('p', {}, 'Run this on your computer (needs Node 22+). It mirrors the project into ', h('code', {}, `./${folder}`), ' and keeps it in sync both ways, live, for as long as it runs.'),
      h('pre', { class: 'cmd' }, command),
      h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: () => void copyText(command).then(() => toast('Command copied', 'ok', 1500)) }, 'Copy command')),
      h('h3', {}, 'Then'),
      h('ul', {},
        h('li', {}, 'Start Claude Code, Codex or any agent in that folder. Every save it makes reaches everyone here within a fraction of a second, merged character by character with what people are typing, and shows in History as ', h('b', {}, `${me.name} · agent`), '.'),
        h('li', {}, 'Or open the folder in your own editor (VS Code, Vim, Emacs…). Turn on auto-reload of changed files so collaborators\' edits appear in your buffer.'),
        h('li', {}, 'The agent can compile and read the result: ', h('code', {}, 'node .texwerk/tw compile'), ' prints errors; the PDF lands in ', h('code', {}, '.texwerk/output.pdf'), '. Instructions are in ', h('code', {}, '.texwerk/AGENT.md'), '.'),
        h('li', {}, 'Talk to it in the Chat tab: write ', h('code', {}, '@agent'), '. An agent waiting with ', h('code', {}, 'node .texwerk/tw chat --wait'), ' gets the message and answers with ', h('code', {}, 'tw say "…"'), '; it reads the conversation in ', h('code', {}, '.texwerk/chat.md'), '.')),
      h('p', { class: 'muted' }, 'Nothing runs on the server on your behalf. Ctrl+C stops the mirror; the folder stays.'),
      h('div', { class: 'actions' }, h('button', { onclick: close }, 'Close')),
    ], { wide: true });
  });

  // ------------------------------------------------------------ download
  downloadBtn.addEventListener('click', () => {
    const go = (url: string) => { const a = h('a', { href: withName(url) }); document.body.append(a); a.click(); a.remove(); };
    menu(downloadBtn, [
      h('button', { onclick: () => go(`/api/zip?project=${encodeURIComponent(project)}`) }, 'Project as .zip'),
      h('button', { onclick: () => go(`/api/zip?project=${encodeURIComponent(project)}&comments=1`) }, 'Project as .zip + comments'),
      h('div', { class: 'menu-sep' }),
      h('button', { disabled: !compile?.hasPdf, onclick: () => go(`/pdf/${encodeURIComponent(project)}/output.pdf?download=1`) }, 'Compiled PDF'),
      h('button', { disabled: !compile?.hasPdf, title: 'The PDF with each open comment as a sticky note, for any PDF reader', onclick: () => void downloadAnnotated() }, 'Compiled PDF with comments'),
    ]);
  });

  async function downloadAnnotated(): Promise<void> {
    await refreshPins();
    const timer = window.setTimeout(() => setStatus('Adding comments to the PDF…'), 500);
    try {
      const r = await fetch(withName(`/pdf/${encodeURIComponent(project)}/output.pdf?comments=1`), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ positions: viewer.pinPositions() }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `${r.status}`);
      const url = URL.createObjectURL(await r.blob());
      const a = h('a', { href: url, download: `${projectName} (comments).pdf` });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      toast(`Could not build the PDF: ${(err as Error).message}`, 'bad');
    } finally {
      window.clearTimeout(timer);
      setStatus(null);
    }
  }

  // ------------------------------------------------------------ window-level drop
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    dragDepth++;
    if (!document.querySelector('.drop-overlay')) document.body.append(h('div', { class: 'drop-overlay' }, 'Drop to upload into the project root — or onto a folder in the file tree'));
  });
  window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.querySelector('.drop-overlay')?.remove(); });
  window.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
  window.addEventListener('drop', (e) => {
    dragDepth = 0;
    document.querySelector('.drop-overlay')?.remove();
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    void tree.dropFiles(e.dataTransfer, '');
  });

  // ------------------------------------------------------------ keys
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'Enter')) { e.preventDefault(); void runCompile(); }
    // Ctrl+F searches the pane last clicked in: the PDF, or the file being
    // edited (inside the editor, its own search handles the key first). The
    // browser's find sees neither: the PDF is drawn, and the editor only
    // renders the lines in view.
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f' && !e.defaultPrevented) {
      if (lastPane === 'viewer' && viewer.pdfLoaded) { e.preventDefault(); viewer.openFind(); }
      else if (current) { e.preventDefault(); current.openSearch(); }
    }
  });
  let lastPane: 'editor' | 'viewer' = 'editor';
  document.addEventListener('pointerdown', (e) => {
    const target = e.target as Node;
    if (viewer.root.contains(target)) lastPane = 'viewer';
    else if (editorPane.contains(target)) lastPane = 'editor';
  }, true);

}

// ------------------------------------------------------------ layout

function restoreLayout(body: HTMLElement): void {
  try {
    const saved = JSON.parse(localStorage.getItem('texwerk-layout') ?? '{}') as { tree?: number; viewer?: number };
    if (saved.tree) body.style.setProperty('--tree-w', `${saved.tree}px`);
    if (saved.viewer) body.style.setProperty('--viewer-w', `${saved.viewer}px`);
  } catch { /* defaults */ }
}

function bindSplitter(handle: HTMLElement, body: HTMLElement, side: 'left' | 'right'): void {
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
    const rect = body.getBoundingClientRect();
    const move = (ev: PointerEvent) => {
      if (side === 'left') {
        const w = Math.max(140, Math.min(500, ev.clientX - rect.left));
        body.style.setProperty('--tree-w', `${w}px`);
      } else {
        const w = Math.max(240, Math.min(rect.width - 400, rect.right - ev.clientX));
        body.style.setProperty('--viewer-w', `${w}px`);
      }
    };
    const up = () => {
      handle.classList.remove('dragging');
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      try {
        localStorage.setItem('texwerk-layout', JSON.stringify({
          tree: parseInt(body.style.getPropertyValue('--tree-w')) || undefined,
          viewer: parseInt(body.style.getPropertyValue('--viewer-w')) || undefined,
        }));
      } catch { /* ignore */ }
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
}
