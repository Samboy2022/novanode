# 14 — Shell & Terminal (Technical Spec)

Covers: `BashLexer`, `BashParser` (AST), `Expander`, `ShellInterpreter`, builtins, coreutils commands, job control,
`LineEditor`, `TerminalBridge` (xterm.js ↔ process), completion and history.
Files: `src/shell/*`. The interpreter runs **in a Process Worker** (`sh` is a process); `TerminalBridge` runs on the main thread.

---

## 1. Shape of the system

```
xterm.js (host DOM) ──onData──▶ TerminalBridge (main thread: line discipline, raw/cooked)
        ▲                               │ stdin frames / signals / resize
        └──── write(bytes) ◀── stdout ──┤
                                        ▼
                         Process Worker: `sh` (ShellInterpreter, persistent)
                              │ spawn-child for externals (node, npm, npx, .bin programs)
                              ▼
                         child processes (own workers)
```

**Decision:** coreutils (`ls`, `cat`, `grep`, …) run **inside the shell's worker** as JS functions (fast, no worker spawn),
each given its own stdio streams. `node`, `npm`, `npx` and `.bin` programs spawn real child processes. A pipeline
like `cat a | grep b | node x.js` therefore mixes in-worker commands and child processes; pipes are stream objects
when both ends are in-worker, and kernel pipes otherwise.

## 2. Lexer
Tokens: `WORD` (with quote/escape parts preserved for expansion), `ASSIGNMENT_WORD` (`NAME=value` at command start),
`IO_NUMBER` (`2` in `2>`), operators `| || & && ; ;; ( ) { } ! < > >> <& >& <> >| &> &>> <<` (here-doc P1), `<<<` (here-string), `NEWLINE`, `EOF`.
Quoting: `'…'` literal; `"…"` allows `$`, `` ` ``, `\` escapes for `$ ` \ " newline`; `$'…'` ANSI-C quoting (P1).
Comments `#` at word start. Line continuation `\\\n`.
Incomplete input (open quote, trailing `|`, `&&`, unclosed `(`) → `IncompleteInput` so the LineEditor shows the `> ` continuation prompt.

## 3. Grammar (recursive descent, POSIX subset)
```
program      := list EOF
list         := and_or ((';' | '&' | NEWLINE) and_or)* [';' | '&']
and_or       := pipeline (('&&' | '||') linebreak pipeline)*
pipeline     := ['!'] command ('|' linebreak command)*
command      := simple_command | compound_command redirect* | function_def
compound     := '(' list ')' | '{' list '}' | if_clause | for_clause | while_clause | until_clause | case_clause (P1)
simple_cmd   := (assignment | redirect)* WORD (WORD | redirect)*
redirect     := [IO_NUMBER] ('>' | '>>' | '<' | '>&' | '<&' | '&>' | '&>>' | '>|') WORD | '<<<' WORD
function_def := NAME '(' ')' compound   (P1)
```
AST node types (`ast.ts`): `Script`, `List`, `AndOr`, `Pipeline`, `SimpleCommand`, `Subshell`, `Group`, `If`, `For`, `While`, `Case`, `FunctionDef`, `Redirect`, `Assignment`, `Word` (parts: `Literal`, `SingleQuoted`, `DoubleQuoted`, `ParamExpansion`, `CommandSubstitution`, `ArithmeticExpansion` (P1), `Glob`).
Parser errors: `bash: syntax error near unexpected token '<tok>'`, exit 2.

## 4. Expansion order (`Expander`)
1. Tilde (`~`, `~/x` → `$HOME`).
2. Parameter: `$VAR`, `${VAR}`, `${VAR:-def}`, `${VAR:=def}`, `${VAR:?msg}`, `${VAR:+alt}`, `${#VAR}`, `${VAR%pat}`, `${VAR#pat}` (P1 for `%`/`#`), special `$? $$ $! $0 $1…$9 $# $@ $*`.
3. Command substitution `$(…)` and `` `…` ``: run a sub-interpreter, capture stdout, strip trailing newlines.
4. Arithmetic `$(( ))` (P1).
5. Field splitting on `IFS` (default space/tab/newline) for unquoted results only.
6. Pathname expansion (globs) via `glob.ts` against WorkerVFS: `*`, `?`, `[…]`, `[!…]`, `**` when `shopt -s globstar`; dotfiles hidden unless pattern starts with `.`; no match → literal word (bash default).
7. Quote removal.

## 5. Execution (`ShellInterpreter`)
- **Simple command:** expand words → apply assignments (temporary env if a command follows, else shell vars) → set up redirections (open fds on WorkerVFS: `>` truncate, `>>` append, `<` read, `2>&1` dup) → lookup:
  1. functions (P1) → 2. builtins → 3. in-worker coreutils → 4. external via kernel `spawn-child` (PATH search, shebang).
- **Pipelines:** create N−1 pipes; start all stages concurrently; exit status = last stage (or `pipefail`, P1); `!` negates.
- **`&&` / `||` / `;`** standard semantics; `set -e` exits on failure outside conditions (P1, FR-10.8).
- **Background `&`:** start job, print `[1] 123`, don't wait; `jobs`, `fg %1`, `kill %1` (P1 basic job control). Foreground job receives Ctrl-C.
- **Subshell `( … )`:** runs in a forked interpreter **state copy** within the same worker (cwd/env changes don't leak); externals inside still spawn children.
- **Exit codes:** command not found 127; not executable 126; syntax 2; signal 128+n.
- **Prompt:** `PS1` default `\[\e[32m\]user\[\e[0m\]:\[\e[34m\]\w\[\e[0m\]$ ` → `user:~/project$`; `\w` shortens `$HOME` to `~`.
- **Startup:** source `/home/user/.bashrc` if present; set `PWD=/project`.

## 6. Builtins & coreutils
Builtins (FR-10.2): `cd [-|dir]` (updates `PWD`, `OLDPWD`; also tells the kernel for `process.cwd` of children), `pwd`, `echo [-n -e]`, `printf`, `export [-p]`, `unset`, `env [-i] [NAME=V] [cmd]`, `set [-e -x -o pipefail]`, `alias`/`unalias`, `which`, `type`, `true`, `false`, `exit [n]`, `source`/`.`, `history [-c]`, `clear` (writes `\x1b[2J\x1b[3J\x1b[H`), `jobs`, `fg`, `bg`, `kill`, `read [-r] [-p prompt] var` (P1), `test`/`[` (P1), `sleep`.

Coreutils (FR-10.3) — each in `src/shell/commands/<name>.ts` with signature
```ts
type Command = (ctx: { argv: string[]; env: Env; cwd: string; stdin: Readable; stdout: Writable; stderr: Writable; fs: WorkerFs; signal: AbortSignal }) => Promise<number>;
```
Supported flags (minimum): `ls -l -a -A -h -R -1 --color=auto`, `cat -n`, `cp -r -f`, `mv -f`, `rm -r -f`, `mkdir -p`, `rmdir`, `touch`, `ln -s`, `head -n`, `tail -n -f`, `wc -l -w -c`, `grep -r -i -n -v -E -l --include`, `sed -n -e 's/a/b/g' -i`, `find <dir> -name -type -maxdepth`, `sort -r -n -u`, `uniq -c`, `tree -L`, `du -sh`, `chmod +x|NNN`, `date`, `xargs -n`, `tee -a`, `basename`, `dirname`, `realpath`, `cut -d -f`, `tr`, `seq`, `yes`, `printenv`, `whoami`, `uname -a` (`Linux novanode 6.0.0 x86_64`), `open <url>` (asks host to open a tab), `code <file>` (asks host editor to open the file).
`git`: not included in v1 (print hint); P2 via `isomorphic-git`.

## 7. TerminalBridge (main thread)
```ts
class TerminalBridge {
  constructor(term: Terminal /* @xterm/xterm */, runtime: Runtime, opts?: { shell?: string; cwd?: string; env?: Env });
  start(): Promise<ProcessHandle>;   // spawns `sh` with terminal: {cols, rows}
  dispose(): void;
}
```
- `term.onData(data)` → if foreground process is in **raw mode** → forward bytes as `stdin`; else → `LineEditor`.
- `term.onResize({cols, rows})` → `resize` to all processes attached to this terminal (SIGWINCH). `FitAddon.fit()` on container resize (ResizeObserver, debounced 50 ms).
- Output: decode nothing — write `Uint8Array` straight to `term.write` (xterm handles UTF-8 and ANSI).
- Ctrl-C in cooked mode: echo `^C`, send SIGINT to foreground process group, clear line buffer.
- Ctrl-D on empty line: EOF to stdin (shell exits if top-level; host may restart it).
- Links: `@xterm/addon-web-links`; preview URLs clickable (host decides: open preview panel vs new tab).
- Multiple terminals: one `TerminalBridge` per tab, each with its own `sh` process.

## 8. LineEditor (cooked mode)
Runs in the **shell worker** (so completion can read WorkerVFS synchronously); TerminalBridge forwards raw key bytes
when the shell is at its prompt, and the shell switches itself to raw mode while editing (like readline in real bash).
| Key | Action |
|---|---|
| ← → Home End, Ctrl-A/E | move cursor |
| Backspace, Delete, Ctrl-H | delete |
| Ctrl-U / Ctrl-K / Ctrl-W | kill to start / to end / previous word |
| ↑ ↓ | history (persisted 1,000 lines in IDB per instance, via kernel) |
| Ctrl-R | reverse search (P1) |
| Tab | complete: first word → builtins + coreutils + `.bin` + `npm` scripts after `npm run `; others → paths (dirs get `/`) ; double-Tab lists candidates |
| Ctrl-L | clear screen, redraw prompt |
| Enter | if `IncompleteInput` → continuation prompt `> `; else execute |
Wide characters (CJK, emoji) measured with a `wcwidth` port for correct cursor movement.

## 9. Interaction with `npm run`
`npm run dev` (12 §11) executes the script through `sh -c` in a child process, so scripts like
`"dev": "vite --host"` or `"build": "tsc -b && vite build"` behave like on Linux. `cross-env`, `rimraf`, `concurrently`,
`npm-run-all` must work (they are pure JS) — included in the compatibility list (15 §6).

## 10. Tests
Parser golden tests (≈ 300 command lines → AST JSON); expansion table tests; pipelines with mixed in-worker and child
processes; redirection to files and `2>&1`; Ctrl-C delivery to the foreground group; raw-mode prompt library
(`@inquirer/prompts`) E2E; completion; history persistence; resize propagation.
