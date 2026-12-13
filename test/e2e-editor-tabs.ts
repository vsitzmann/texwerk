/**
 * Tabs for the open files, in a real browser against a running server:
 *
 *   node test/e2e-editor-tabs.ts <serverOrigin>   (CHROMIUM=/usr/bin/chromium by default)
 *
 * - opening files adds a tab each, with the folder shown where two share a
 *   name and MAIN on the main document; the keyboard reaches them;
 * - coming back to a tab puts the caret and the scroll back, also after others
 *   added lines above them, and after the file was renamed;
 * - following a collaborator into a file still goes to their caret, not to
 *   where this tab last was;
 * - × and a middle click close tabs, and a neighbour takes the active one's place;
 * - tabs follow a folder that is renamed, close when their file is deleted,
 *   and are there again after a reload, also after the project was renamed;
 * - many tabs in a narrow window scroll, and do not widen the page.
 */
import { strict as assert } from 'node:assert';
import { chromium, type Page } from 'playwright-core';

const origin = process.argv[2] ?? 'http://127.0.0.1:5810';
let project = `tabs-test-${Date.now().toString(36)}`;
const q = () => `?project=${encodeURIComponent(project)}`;
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${origin}${path}`, { method, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${j.error}`);
  return j;
};

const long = Array.from({ length: 300 }, (_, i) => `Line number ${i + 1}`).join('\n');
await api('POST', '/api/projects', { name: project, blank: true });
for (const [path, text] of Object.entries({
  'main.tex': '\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n',
  'sections/intro.tex': 'The paper\'s introduction.\n',
  'appendix/intro.tex': 'The appendix\'s introduction.\n',
  'long.tex': long,
  ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`chapters/chapter-${i + 1}-with-a-long-name.tex`, `Chapter ${i + 1}.\n`])),
})) await api('PUT', `/api/file${q()}&path=${encodeURIComponent(path)}`, text);
await api('POST', `/api/settings${q()}`, { mainFile: 'main.tex', autoCompile: false });

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium', args: ['--no-sandbox'] });
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const check = (ok: boolean, what: string) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); assert.ok(ok, what); };
const tabs = (page: Page) => page.evaluate(() => [...document.querySelectorAll('.editor-tabs .etab')].map((t) => (t as HTMLElement).title));
const active = (page: Page) => page.evaluate(() => (document.querySelector('.editor-tabs .etab.active') as HTMLElement | null)?.title ?? null);
const waitActive = (page: Page, path: string) => page.waitForFunction((p) => document.querySelector('.editor-tabs .etab.active')?.getAttribute('title') === p, path, { timeout: 5000 });
const scrollTop = (page: Page) => page.evaluate(() => document.querySelector('.cm-scroller')!.scrollTop);
const caretLine = (page: Page) => page.evaluate(() => Number(/Ln (\d+)/.exec(document.querySelector('.statusbar')!.textContent ?? '')?.[1]));
/** The caret is drawn inside the part of the file on screen. */
const caretInView = (page: Page) => page.evaluate(() => {
  const caret = document.querySelector('.cm-cursor-primary')?.getBoundingClientRect();
  const view = document.querySelector('.cm-scroller')!.getBoundingClientRect();
  return Boolean(caret && caret.top >= view.top && caret.bottom <= view.bottom);
});
const openPage = async (name: string, file: string, width = 1500) => {
  const page = await (await browser.newContext({ viewport: { width, height: 900 } })).newPage();
  await page.addInitScript((n) => localStorage.setItem('texwerk-name', n), name);
  await page.goto(`${origin}/${q()}&file=${encodeURIComponent(file)}`);
  await page.waitForSelector('.cm-content');
  return page;
};
const tab = (page: Page, path: string) => page.locator(`.editor-tabs .etab[title="${path}"]`);
const openTab = async (page: Page, path: string) => { await tab(page, path).locator('.etab-name').click(); await waitActive(page, path); await page.waitForTimeout(150); };

try {
  const page = await openPage('Tabs Test', 'main.tex');
  for (const path of ['sections/intro.tex', 'appendix/intro.tex', 'long.tex']) {
    await page.click(`.tree-row[title="${path}"]`);
    await waitActive(page, path);
  }
  check((await tabs(page)).join() === 'main.tex,sections/intro.tex,appendix/intro.tex,long.tex', 'each opened file gets a tab, in order');
  check((await tab(page, 'sections/intro.tex').locator('.dir').textContent()) === 'sections'
    && (await tab(page, 'appendix/intro.tex').locator('.dir').textContent()) === 'appendix', 'two files named intro.tex show their folders');
  check(await tab(page, 'main.tex').locator('.main-badge').count() === 1, 'the main document\'s tab says MAIN');

  // The keyboard: tabs are buttons, and so is their ×.
  await tab(page, 'main.tex').locator('.etab-name').focus();
  await page.keyboard.press('Tab'); // main.tex's ×
  await page.keyboard.press('Tab'); // the next tab
  check(await page.evaluate(() => document.activeElement?.closest('.etab')?.getAttribute('title')) === 'sections/intro.tex', 'Tab moves from a tab past its × to the next tab');
  await page.keyboard.press('Enter');
  await waitActive(page, 'sections/intro.tex');
  check(true, 'Enter on a focused tab opens it');

  // Leave long.tex at its end, go elsewhere, come back.
  await openTab(page, 'long.tex');
  await page.click('.cm-content');
  await page.keyboard.press(`${mod}+End`);
  await page.waitForTimeout(300);
  const [endLine, endScroll] = [await caretLine(page), await scrollTop(page)];
  await openTab(page, 'main.tex');
  await openTab(page, 'long.tex');
  check(await caretLine(page) === endLine, `the caret is back on line ${endLine}`);
  check(Math.abs(await scrollTop(page) - endScroll) < 5 && endScroll > 1000, `the scroll is back (${Math.round(await scrollTop(page))} px, was ${Math.round(endScroll)})`);

  // Bob adds lines at the top of long.tex while this tab is away from it.
  await page.keyboard.press(`${mod}+Home`);
  for (let i = 0; i < 150; i++) await page.keyboard.press('ArrowDown');
  const midLine = await caretLine(page);
  await openTab(page, 'main.tex');
  const bob = await openPage('Bob', 'long.tex');
  await bob.click('.cm-content');
  await bob.keyboard.press(`${mod}+Home`);
  await bob.keyboard.insertText('Added by Bob\n'.repeat(100));
  await bob.keyboard.press(`${mod}+Home`);
  await page.waitForTimeout(600);
  await openTab(page, 'long.tex');
  check(await caretLine(page) === midLine + 100 && await caretInView(page), `after Bob added 100 lines above, the caret is on line ${await caretLine(page)} (was ${midLine}) and on screen`);

  // Bob is at the top of long.tex; following him beats the remembered scroll.
  await openTab(page, 'main.tex');
  await page.waitForSelector('.presence .person:not(.me)');
  await page.click('.presence .person:not(.me)');
  await page.waitForTimeout(400);
  check(await active(page) === 'long.tex' && await scrollTop(page) < 100, `following Bob shows his place, not this tab's (${Math.round(await scrollTop(page))} px)`);
  await bob.context().close();

  // A renamed file keeps its caret, whether its tab is in the background or open.
  await page.keyboard.press(`${mod}+End`);
  await page.waitForTimeout(200);
  const lastLine = await caretLine(page);
  await openTab(page, 'main.tex');
  await api('POST', `/api/fs${q()}`, { op: 'move', path: 'long.tex', to: 'longer.tex' });
  await page.waitForSelector('.editor-tabs .etab[title="longer.tex"]');
  await openTab(page, 'longer.tex');
  check(await caretLine(page) === lastLine && await caretInView(page), `a file renamed in the background comes back with its caret on line ${lastLine}`);
  await api('POST', `/api/fs${q()}`, { op: 'move', path: 'longer.tex', to: 'long.tex' });
  await waitActive(page, 'long.tex');
  await page.waitForTimeout(300);
  check(await caretLine(page) === lastLine && await caretInView(page), 'the file being edited, renamed, stays open with its caret in place');

  // × closes the active tab; the one to its right takes its place.
  await openTab(page, 'appendix/intro.tex');
  await tab(page, 'appendix/intro.tex').locator('.close').click();
  check(await active(page) === 'long.tex' && !(await tabs(page)).includes('appendix/intro.tex'), '× closes the tab and the next one opens');
  await tab(page, 'main.tex').click({ button: 'middle' });
  check((await tabs(page)).join() === 'sections/intro.tex,long.tex' && await active(page) === 'long.tex', 'a middle click closes a tab in the background');

  // A renamed folder takes its open file's tab with it.
  await openTab(page, 'sections/intro.tex');
  await api('POST', `/api/fs${q()}`, { op: 'move', path: 'sections', to: 'parts' });
  await waitActive(page, 'parts/intro.tex');
  await page.waitForTimeout(200);
  check((await page.textContent('.cm-content'))!.includes('The paper\'s introduction.'), 'after a folder rename the tab follows and the file stays open');

  // Deleting the open file closes its tab and opens its neighbour, at once.
  await api('POST', `/api/fs${q()}`, { op: 'delete', path: 'parts/intro.tex' });
  await waitActive(page, 'long.tex');
  check((await tabs(page)).join() === 'long.tex', 'a deleted file\'s tab closes and the next one opens');

  // Deleting a folder with several open tabs (including the active one and its
  // neighbour) closes them all and falls back to a surviving tab without error.
  await api('PUT', `/api/file${q()}&path=${encodeURIComponent('gone/a.tex')}`, 'Gone A.\n');
  await api('PUT', `/api/file${q()}&path=${encodeURIComponent('gone/b.tex')}`, 'Gone B.\n');
  await page.waitForSelector('.tree-row[title="gone/b.tex"]');
  await page.click('.tree-row[title="gone/a.tex"]');
  await waitActive(page, 'gone/a.tex');
  await page.click('.tree-row[title="gone/b.tex"]');
  await waitActive(page, 'gone/b.tex');
  await openTab(page, 'gone/a.tex');
  await api('POST', `/api/fs${q()}`, { op: 'delete', path: 'gone' });
  await waitActive(page, 'long.tex');
  check((await tabs(page)).join() === 'long.tex' && await page.locator('.toast.bad').count() === 0,
    'deleting a folder with multiple open tabs closes them all and falls back cleanly');

  // Rapid sequential deletions (within the 60 ms grace window) also skip the
  // already-deleted neighbour instead of leaving the editor orphaned.
  await api('PUT', `/api/file${q()}&path=${encodeURIComponent('seq-a.tex')}`, 'Seq A.\n');
  await api('PUT', `/api/file${q()}&path=${encodeURIComponent('seq-b.tex')}`, 'Seq B.\n');
  await page.waitForSelector('.tree-row[title="seq-b.tex"]');
  await page.click('.tree-row[title="seq-a.tex"]');
  await waitActive(page, 'seq-a.tex');
  await page.click('.tree-row[title="seq-b.tex"]');
  await waitActive(page, 'seq-b.tex');
  await openTab(page, 'seq-a.tex');
  await api('POST', `/api/fs${q()}`, { op: 'delete', path: 'seq-a.tex' });
  await page.waitForTimeout(15);
  await api('POST', `/api/fs${q()}`, { op: 'delete', path: 'seq-b.tex' });
  await waitActive(page, 'long.tex');
  await page.waitForTimeout(100);
  check((await tabs(page)).join() === 'long.tex' && await page.locator('.toast.bad').count() === 0,
    'rapid sequential deletions skip the gone neighbour and fall back cleanly');

  // An active file deleted and recreated within the 60 ms grace window
  // (atomic replace by an editor or agent) keeps its tab and rebinds to the new text.
  await api('PUT', `/api/file${q()}&path=${encodeURIComponent('replace.tex')}`, 'Original text.\n');
  await page.waitForSelector('.tree-row[title="replace.tex"]');
  await page.click('.tree-row[title="replace.tex"]');
  await waitActive(page, 'replace.tex');
  await api('POST', `/api/fs${q()}`, { op: 'delete', path: 'replace.tex' });
  await page.waitForTimeout(20);
  await api('PUT', `/api/file${q()}&path=${encodeURIComponent('replace.tex')}`, 'Replaced text from agent.\n');
  await page.waitForTimeout(150);
  check(await active(page) === 'replace.tex' && (await page.textContent('.cm-content'))!.includes('Replaced text from agent.'),
    'a file deleted and recreated within the grace window keeps its tab and shows the new text');
  await tab(page, 'replace.tex').locator('.close').click();
  await waitActive(page, 'long.tex');

  // While History is open, a remote rename keeps History open and keeps the
  // editor's scroll position when returning from History.
  await page.click('.cm-content');
  await page.keyboard.press(`${mod}+End`);
  await page.waitForTimeout(200);
  const beforeHistoryScroll = await scrollTop(page);
  const beforeHistoryLine = await caretLine(page);
  await page.click('button:has-text("History")');
  await page.waitForSelector('.history');
  await api('POST', `/api/fs${q()}`, { op: 'move', path: 'long.tex', to: 'long-in-history.tex' });
  await page.waitForTimeout(200);
  check(await page.locator('.history').count() === 1, 'a remote rename does not close History view');
  await api('POST', `/api/fs${q()}`, { op: 'move', path: 'long-in-history.tex', to: 'long.tex' });
  await page.waitForTimeout(200);
  await page.click('button:has-text("History")');
  await page.waitForTimeout(200);
  check(await active(page) === 'long.tex' && await caretLine(page) === beforeHistoryLine && Math.abs(await scrollTop(page) - beforeHistoryScroll) < 10,
    'closing History after a remote rename restores the file and its scroll position');

  // The tabs outlive a reload, also after the project was renamed.
  await page.click('.tree-row[title="main.tex"]');
  await waitActive(page, 'main.tex');
  const renamed = await api('POST', `/api/projects/rename${q()}&newName=${encodeURIComponent(`${project}-renamed`)}`) as { id: string };
  project = renamed.id;
  await page.waitForFunction((p) => new URL(location.href).searchParams.get('project') === p, project, { timeout: 10_000 });
  await page.reload();
  await waitActive(page, 'main.tex');
  check((await tabs(page)).join() === 'long.tex,main.tex' && await active(page) === 'main.tex', 'the tabs are there again after the project was renamed and the page reloaded');

  // Closing the last tab clears ?file from the address bar.
  await tab(page, 'long.tex').locator('.close').click();
  await tab(page, 'main.tex').locator('.close').click();
  await page.waitForSelector('.editor-placeholder');
  check(!new URL(page.url()).searchParams.has('file'), 'with no tab left, the address names no file');

  // Many tabs in a narrow window: they scroll; the page stays as wide as the window.
  // (Narrow windows hide the file tree: the tabs come from an earlier visit.)
  const narrowContext = await browser.newContext({ viewport: { width: 800, height: 900 } });
  await narrowContext.addInitScript(([key, open]) => {
    localStorage.setItem('texwerk-name', 'Narrow');
    localStorage.setItem(key, open);
  }, [`texwerk-tabs:${project}`, JSON.stringify(['main.tex', 'long.tex', ...Array.from({ length: 6 }, (_, i) => `chapters/chapter-${i + 1}-with-a-long-name.tex`)])]);
  const narrow = await narrowContext.newPage();
  await narrow.goto(`${origin}/${q()}&file=long.tex`);
  await waitActive(narrow, 'long.tex');
  check((await tabs(narrow)).length === 8, 'eight tabs open in an 800 px window');
  const fit = await narrow.evaluate(() => ({
    page: document.documentElement.scrollWidth,
    shell: document.querySelector('.shell')!.getBoundingClientRect().width,
    tools: document.querySelector('.editor-tools')!.getBoundingClientRect().right,
    tabs: document.querySelector('.editor-tabs')!.scrollWidth > document.querySelector('.editor-tabs')!.clientWidth,
    closeMin: Math.min(...[...document.querySelectorAll('.editor-tabs .etab .close')].map((b) => b.getBoundingClientRect().width)),
  }));
  check(fit.page <= 800 && fit.shell <= 800 && fit.tools <= 800 && fit.tabs, `8 tabs at 800 px scroll inside the bar; the page stays ${fit.shell} px wide`);
  check(fit.closeMin >= 17.5, `long tab names do not shrink the × button (min width ${fit.closeMin.toFixed(1)} px)`);

  // Closing a background tab via × at the far left does not yank the tab bar back to the active tab.
  await openTab(narrow, 'chapters/chapter-6-with-a-long-name.tex');
  await narrow.evaluate(() => { document.querySelector('.editor-tabs')!.scrollLeft = 0; });
  await tab(narrow, 'main.tex').locator('.close').click();
  const tabScrollAfterClose = await narrow.evaluate(() => document.querySelector('.editor-tabs')!.scrollLeft);
  check(tabScrollAfterClose === 0 && await active(narrow) === 'chapters/chapter-6-with-a-long-name.tex',
    `closing a background tab via × keeps the tab bar scroll (${Math.round(tabScrollAfterClose)} px)`);

  // On a narrow screen, jumping from the viewer pane while the editor is hidden
  // survives toggling back to Editor instead of reverting to the pre-PDF scroll.
  await openTab(narrow, 'long.tex');
  await narrow.click('.cm-content');
  await narrow.keyboard.press(`${mod}+End`);
  await narrow.waitForTimeout(150);
  const { id: commentId } = await api('POST', `/api/comments${q()}`, { op: 'create', path: 'long.tex', quote: 'Added by Bob', text: 'Check top' });
  await narrow.click('.pane-toggle'); // Editor -> PDF
  await narrow.locator('.viewer-tabs .tab', { hasText: 'Comments' }).click();
  await narrow.locator(`.thread-card[data-id="${commentId}"]`).click();
  await narrow.waitForTimeout(150);
  await narrow.click('.pane-toggle'); // PDF -> Editor
  await narrow.waitForTimeout(150);
  check(await caretLine(narrow) === 1 && await caretInView(narrow),
    `toggling back from PDF keeps the comment jump (line ${await caretLine(narrow)}) in view`);

  // With Authors on in a tight pane, the legend yields before collapsing the tabs.
  await narrow.setViewportSize({ width: 420, height: 900 });
  await narrow.click('button:has-text("Authors")');
  await narrow.waitForSelector('.authors-chip');
  const authorsFit = await narrow.evaluate(() => ({
    tabsWidth: document.querySelector('.editor-tabs')!.getBoundingClientRect().width,
    toolsRight: document.querySelector('.editor-tools')!.getBoundingClientRect().right,
    vimRight: document.querySelector('.editor-tools button:last-child')!.getBoundingClientRect().right,
  }));
  check(authorsFit.tabsWidth >= 100 && authorsFit.toolsRight <= 420 && authorsFit.vimRight <= 420,
    `with Authors on at 420 px, tabs keep ${Math.round(authorsFit.tabsWidth)} px and tools stay inside the pane`);
} finally {
  await browser.close();
  await api('POST', `/api/projects/delete${q()}`).catch(() => undefined);
}
console.log('Editor tabs work');
