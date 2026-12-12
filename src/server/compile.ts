import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, delimiter, join, relative, resolve } from 'node:path';
import type { CompileIssue, ProjectSettings } from '../shared/protocol.ts';

/**
 * One latexmk run in the project folder, output into `.texwerk/build`.
 *
 * Runs non-stop and forced (-f) like Overleaf, so a document with errors
 * still produces as much PDF as TeX manages. Shell escape stays at TeX's
 * restricted default.
 *
 * A project is written by everyone who can edit it, so nothing in it may run
 * code on the server, and no compile may read another project: latexmk
 * ignores every latexmkrc (they are Perl), and the compile runs in a sandbox
 * (`setupCompileSandbox`). The combined latexmk output and the TeX log are kept
 * for the Log panel; the log is also parsed into a list of errors and
 * warnings with file and line.
 */

export const BUILD_DIR = join('.texwerk', 'build');
/** Packages that override buggy TeX Live ones (see tex/README.md). */
const TEX_OVERRIDES = resolve(import.meta.dirname, '..', '..', 'tex');
const TIMEOUT_MS = 240_000;

/**
 * TeX's `\input` opens any file it can name (`openin_any` does not apply to
 * it), so a document could print another project's files or this project's
 * deploy key into its PDF. Compiles therefore run under bubblewrap when it
 * works here: the system read-only, the projects root replaced by an empty
 * folder holding only this project, the project's `.texwerk/` hidden except
 * the build folder, no network. Where bubblewrap is missing or the service's
 * own sandbox forbids user namespaces, compiles run unconfined and the server
 * says so when it starts.
 */
let sandbox: { root: string; texmfVar: string | null } | null = null;

/** Sets up the sandbox; returns why compiles will run without one, or null. */
export function setupCompileSandbox(rootDir: string): string | null {
  let texmfVar: string | null = null;
  try { texmfVar = execFileSync('kpsewhich', ['-var-value', 'TEXMFVAR'], { encoding: 'utf8' }).trim() || null; } catch { /* no TeX */ }
  if (texmfVar) { try { mkdirSync(texmfVar, { recursive: true }); } catch { texmfVar = null; } }
  sandbox = { root: realpathSync(rootDir), texmfVar };
  try {
    const [command, args] = sandboxed('true', [], rootDir, null);
    execFileSync(command, args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 10_000 });
    return null;
  } catch (err) {
    sandbox = null;
    const e = err as { stderr?: Buffer; message: string };
    return (e.stderr?.toString().trim() || e.message).split('\n')[0];
  }
}

function sandboxed(command: string, args: string[], dir: string, out: string | null): [string, string[]] {
  if (!sandbox) return [command, args];
  const projectDir = realpathSync(dir);
  const outDir = out && realpathSync(out);
  const wrap = [
    // An empty /proc: a fresh one cannot be mounted under systemd's
    // ProtectKernelTunables=, and the real one would lead back out through
    // /proc/<server pid>/root. TeX and latexmk do not need it.
    '--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', '/proc', '--tmpfs', '/tmp',
    '--tmpfs', sandbox.root,
    ...(projectDir !== sandbox.root ? ['--bind', projectDir, projectDir, '--tmpfs', join(projectDir, '.texwerk')] : []),
    ...(outDir ? ['--bind', outDir, outDir] : []),
    '--ro-bind', TEX_OVERRIDES, TEX_OVERRIDES,
    // LuaTeX keeps its font cache here.
    ...(sandbox.texmfVar ? ['--bind', sandbox.texmfVar, sandbox.texmfVar] : []),
    '--unshare-all', '--die-with-parent', '--new-session', '--chdir', projectDir,
  ];
  return ['bwrap', [...wrap, '--', command, ...args]];
}

export interface CompileRun {
  ok: boolean;
  upToDate: boolean;
  /** latexmk had nothing to do after a failure, so it was rerun with -g. */
  forced?: boolean;
  pdf: string | null;
  output: string;
  log: string;
  issues: CompileIssue[];
}

const ENGINE_FLAG: Record<ProjectSettings['engine'], string> = {
  pdflatex: '-pdf',
  xelatex: '-pdfxe',
  lualatex: '-pdflua',
};

/**
 * `force` reruns TeX when latexmk would otherwise do nothing: after a failed
 * run the sources may be the same while the environment is not (a package
 * installed, a figure fixed outside the project), and latexmk declines to
 * rerun what "gave an error in previous invocation". Only then: forcing
 * every compile (-g) of a document that always has some error, a BibTeX
 * warning or a missing reference, reran BibTeX and TeX two or three extra
 * times for nothing. `clean` empties the build directory first ("Recompile
 * from scratch").
 */
export async function runLatexmk(projectDir: string, settings: ProjectSettings, opts: { force?: boolean; clean?: boolean } = {}): Promise<CompileRun> {
  const outDir = join(projectDir, BUILD_DIR);
  if (opts.clean) await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const main = settings.mainFile;
  if (!main || !existsSync(join(projectDir, main))) {
    return { ok: false, upToDate: false, pdf: null, output: `Main file "${main}" not found. Choose a main file in the compile menu.`, log: '', issues: [] };
  }
  if (main.startsWith('-')) {
    return { ok: false, upToDate: false, pdf: null, output: `The main file "${main}" starts with "-". Rename it.`, log: '', issues: [] };
  }
  const args = (force: boolean) => [
    '-norc', ENGINE_FLAG[settings.engine] ?? '-pdf',
    '-f', ...(force ? ['-g'] : []), '-interaction=nonstopmode', '-file-line-error', '-synctex=1',
    `-outdir=${outDir}`, main,
  ];
  let output = await latexmk(projectDir, outDir, args(false));
  let upToDate = /All targets .* are up-to-date/.test(output.text);
  const forced = Boolean(opts.force) && !/^Run number /m.test(output.text);
  if (forced) {
    const rerun = await latexmk(projectDir, outDir, args(true));
    output = { code: rerun.code, text: `${output.text}${rerun.text}` };
    upToDate = /All targets .* are up-to-date/.test(rerun.text);
  }
  const stem = basename(main).replace(/\.[^.]+$/, '');
  let log = '';
  try { log = await readFile(join(outDir, `${stem}.log`), 'latin1'); } catch { /* no log */ }
  const pdfPath = join(outDir, `${stem}.pdf`);
  const issues = parseLog(log);
  // BibTeX reports into its own log; a missing style or database there only
  // shows up as "??" citations otherwise.
  try { issues.unshift(...parseBibtexLog(await readFile(join(outDir, `${stem}.blg`), 'latin1'), projectDir, main)); } catch { /* no bibtex run */ }
  await writeFile(join(outDir, 'texwerk-output.txt'), output.text);
  const hasErrors = issues.some((i) => i.level === 'error');
  return {
    ok: output.code === 0 && !hasErrors,
    upToDate,
    forced,
    pdf: existsSync(pdfPath) ? pdfPath : null,
    output: output.text,
    log,
    issues,
  };
}

function latexmk(projectDir: string, outDir: string, args: string[]): Promise<{ code: number | null; text: string }> {
  return new Promise((resolve) => {
    let text = '';
    const [command, commandArgs] = sandboxed('latexmk', args, projectDir, outDir);
    // latexmk runs BibTeX inside the build directory and adds the project's
    // absolute path to BIBINPUTS/BSTINPUTS. A colon in that path ("ICML 2027:
    // …") splits it in two, and BibTeX finds neither the .bib nor the .bst.
    // The project relative to the build directory has no colon in it.
    const fromBuild = relative(outDir, projectDir) || '.';
    const bibPath = `.${delimiter}${fromBuild}${delimiter}`;
    const child = spawn(command, commandArgs, { cwd: projectDir, env: {
      ...process.env, max_print_line: '1000',
      // The project first, then our overrides, then TeX Live (the empty entry).
      TEXINPUTS: `.${delimiter}${TEX_OVERRIDES}${delimiter}`,
      BIBINPUTS: bibPath,
      BSTINPUTS: bibPath,
    } });
    const timer = setTimeout(() => { text += '\n[TeXWerk] Compile timed out and was stopped.\n'; child.kill('SIGKILL'); }, TIMEOUT_MS);
    child.stdout.on('data', (d) => { text += d; });
    child.stderr.on('data', (d) => { text += d; });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, text: `${text}\n[TeXWerk] Could not start latexmk: ${err.message}. Is TeX Live installed on the server?\n` });
    });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, text }); });
  });
}

/**
 * How big the compiled PDF is, and the biggest project files the compile
 * read (from latexmk's .fls record), which are usually what makes it big:
 * figures exported at print resolution or with images stored losslessly.
 */
export async function pdfWeight(projectDir: string, pdf: string): Promise<{ pdfBytes: number; heaviestInputs: Array<{ path: string; bytes: number }> }> {
  const pdfBytes = (await stat(pdf)).size;
  const read = new Set<string>();
  const fls = await readFile(pdf.replace(/\.pdf$/, '.fls'), 'utf8').catch(() => '');
  for (const m of fls.matchAll(/^INPUT (.+)$/gm)) {
    const rel = relative(projectDir, resolve(projectDir, m[1]));
    if (!rel.startsWith('..') && !rel.startsWith('/') && !rel.startsWith('.texwerk')) read.add(rel);
  }
  const sized = await Promise.all([...read].map(async (path) => ({ path, bytes: (await stat(join(projectDir, path)).catch(() => null))?.size ?? 0 })));
  const heaviestInputs = sized.filter((f) => f.bytes >= 1e6).sort((a, b) => b.bytes - a.bytes).slice(0, 5);
  return { pdfBytes, heaviestInputs };
}

/** Pull errors, warnings and bad boxes out of a TeX log. */
export function parseLog(log: string): CompileIssue[] {
  const issues: CompileIssue[] = [];
  const lines = log.split(/\r?\n/);
  const seen = new Set<string>();
  const push = (issue: CompileIssue) => {
    const key = `${issue.level}|${issue.file}|${issue.line}|${issue.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push(issue);
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m = /^(\.?\/?[^:\s][^:]*\.(?:tex|sty|cls|bib|ltx|bbl|tikz)):(\d+): (.*)$/.exec(line);
    if (m) {
      let message = m[3];
      // The context lines after an error ("l.12 \foo") help; keep one.
      const context = lines.slice(i + 1, i + 4).find((l) => /^l\.\d+/.test(l));
      if (context) message += ` — ${context.replace(/^l\.\d+\s*/, '').trim()}`;
      push({ level: 'error', file: m[1].replace(/^\.\//, ''), line: Number(m[2]), message });
      continue;
    }
    if (line.startsWith('! ')) {
      push({ level: 'error', file: '', line: null, message: line.slice(2) });
      continue;
    }
    m = /^(LaTeX|Package [\w-]+|Class [\w-]+) Warning: (.*)$/.exec(line);
    if (m) {
      let message = m[2];
      let j = i + 1;
      while (j < lines.length && /^\(\S*\)\s+/.test(lines[j])) { message += ` ${lines[j].replace(/^\(\S*\)\s+/, '')}`; j++; }
      const at = /on input line (\d+)/.exec(message);
      push({ level: 'warning', file: currentFile(lines, i), line: at ? Number(at[1]) : null, message: `${m[1]}: ${message}` });
      continue;
    }
    if (/^(Over|Under)full \\[hv]box/.test(line)) {
      const at = /lines? (\d+)/.exec(line);
      push({ level: 'badbox', file: currentFile(lines, i), line: at ? Number(at[1]) : null, message: line.trim() });
    }
  }
  return issues;
}

/** Errors from a BibTeX log, pointed at the line of the main file that caused them. */
export function parseBibtexLog(blg: string, projectDir: string, mainFile: string): CompileIssue[] {
  const issues: CompileIssue[] = [];
  let source = '';
  try { source = readFileSync(join(projectDir, mainFile), 'utf8'); } catch { /* unreadable */ }
  const lineOf = (pattern: RegExp) => {
    const i = source.search(pattern);
    return i < 0 ? null : source.slice(0, i).split('\n').length;
  };
  for (const m of blg.matchAll(/^I couldn't open (style|database) file (\S+)/gm)) {
    const what = m[1] === 'style' ? 'bibliography style' : 'bibliography database';
    issues.push({
      level: 'error',
      file: mainFile,
      line: lineOf(m[1] === 'style' ? /\\bibliographystyle\s*\{/ : /\\bibliography\s*\{/),
      message: `BibTeX could not find the ${what} "${m[2]}" — citations will show as ??`,
    });
  }
  for (const m of blg.matchAll(/^(.*)---line (\d+) of file (\S+)$/gm)) {
    if (!m[1].trim() || /couldn't open|I found no/.test(m[1])) continue;
    issues.push({ level: 'error', file: m[3], line: Number(m[2]), message: `BibTeX: ${m[1].trim()}` });
  }
  for (const m of blg.matchAll(/^Warning--(.*)$/gm)) {
    issues.push({ level: 'warning', file: '', line: null, message: `BibTeX: ${m[1].trim()}` });
  }
  return issues;
}

/**
 * Best effort: the innermost "(./file.tex" opened before line `index`.
 * TeX's parenthesis tracking in logs is famously unreliable; this is only
 * used for warnings, where -file-line-error does not help.
 */
function currentFile(lines: string[], index: number): string {
  for (let i = index; i >= 0 && i > index - 400; i--) {
    const all = [...lines[i].matchAll(/\((\.\/[^\s()]+\.(?:tex|ltx))/g)];
    if (all.length) return all[all.length - 1][1].replace(/^\.\//, '');
  }
  return '';
}

/** SyncTeX: PDF position -> source line, and back. */
export function synctex(projectDir: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('synctex', args, { cwd: projectDir });
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(out));
  });
}
