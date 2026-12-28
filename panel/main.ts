import { connectHost } from "@openchamber/sdk";
import {
  applyHostReady,
  GUEST_UI_LOOK_CSS,
  mountButton,
  mountCheckbox,
  mountEmpty,
  mountSearchField,
  mountSpinner,
  mountSwitch,
  mountTextField,
  mountProgress,
} from "@openchamber/sdk/ui";

const searchFieldSlot = document.querySelector("#searchFieldSlot") as HTMLElement;
const searchBtnSlot = document.querySelector("#searchBtnSlot") as HTMLElement;
const stopBtnSlot = document.querySelector("#stopBtnSlot") as HTMLElement;
const clearBtnSlot = document.querySelector("#clearBtnSlot") as HTMLElement;
const regexSlot = document.querySelector("#regexSlot") as HTMLElement;
const caseSlot = document.querySelector("#caseSlot") as HTMLElement;
const patternSlot = document.querySelector("#patternSlot") as HTMLElement;
const ignoreSlot = document.querySelector("#ignoreSlot") as HTMLElement;
const progressSlot = document.querySelector("#progressSlot") as HTMLElement;
const resultsSlot = document.querySelector("#resultsSlot") as HTMLElement;
const statusEl = document.querySelector("#status") as HTMLElement;
let patternValue = "";
let ignoreValue = "";

const host = connectHost();
let stopped = false;
let projectAvailable = false;
let searchedFiles = 0;
let skippedFiles = 0;
let skippedDirectories = 0;
let matchCount = 0;
let mounted = false;
let regexValue = false;
let caseValue = false;
let queryValue = "";
let useGitignore = true;
let ignoreDotfiles = false;
let gitignorePatterns: string[] = [];

let progressHandle: { update: (props: { value: number; label?: string }) => void; dispose: () => void } | null = null;
let patternField: { update: (props: { value: string }) => void } | null = null;
let ignoreField: { update: (props: { value: string }) => void } | null = null;


let searchHandle: { update: (props: { value: string }) => void; dispose: () => void } | null = null;
let regexHandle: { update: (props: { checked: boolean }) => void; dispose: () => void } | null = null;
let caseHandle: { update: (props: { checked: boolean }) => void; dispose: () => void } | null = null;
let gitignoreHandle: { update: (props: { checked: boolean }) => void; dispose: () => void } | null = null;
let dotfilesHandle: { update: (props: { checked: boolean }) => void; dispose: () => void } | null = null;
let stateHandle: { dispose: () => void } | null = null;
const rowButtonHandles = new Set<{ dispose: () => void }>();

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(pattern: string, pathMode: boolean): RegExp {
  let expression = "^";
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i];
    if (char === "*" && pattern[i + 1] === "*") {
      // ** matches any path depth
      expression += ".*";
      i += 2;
      // consume trailing slash after **
      if (pattern[i] === "/") i++;
    } else if (char === "*") {
      // single * matches within one path segment
      expression += pathMode ? "[^/]*" : ".*";
      i++;
    } else if (char === "?") {
      expression += pathMode ? "[^/]" : ".";
      i++;
    } else {
      expression += escapeRegExp(char);
      i++;
    }
  }
  return new RegExp(`${expression}$`);
}

function globMatch(pattern: string, name: string): boolean {
  return globToRegExp(pattern, false).test(name);
}

function matchesPattern(filename: string, patterns: string[]): boolean {
  return patterns.length === 0 || patterns.some((pattern) => globMatch(pattern, filename));
}

function parseGitignore(content: string): string[] {
  const patterns: string[] = [];
  for (const rawLine of content.split("\n")) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    // Remove trailing slash (directory indicator) - we treat as pattern anyway
    if (line.endsWith("/")) line = line.slice(0, -1);
    // Negation patterns - skip for simplicity
    if (line.startsWith("!")) continue;
    // Remove leading slash (root-anchored) - treat as normal pattern
    if (line.startsWith("/")) line = line.slice(1);
    if (line) patterns.push(line);
  }
  return patterns;
}

async function loadGitignore(): Promise<void> {
  if (!useGitignore) {
    gitignorePatterns = [];
    return;
  }
  try {
    const { content } = await host.readFile(".gitignore");
    gitignorePatterns = parseGitignore(content);
  } catch {
    gitignorePatterns = [];
  }
}

function isIgnoredPath(relativePath: string, ignorePatterns: string[]): boolean {
  if (ignorePatterns.length === 0 && !useGitignore && !ignoreDotfiles) return false;

  const segments = relativePath.split("/");

  // Ignore all dotfiles and dotfolders
  if (ignoreDotfiles) {
    for (const segment of segments) {
      if (segment.startsWith(".") && segment !== "." && segment !== "..") return true;
    }
  }

  // Check gitignore patterns
  if (useGitignore) {
    for (const pattern of gitignorePatterns) {
      if (pattern.includes("/")) {
        if (globToRegExp(pattern, true).test(relativePath)) return true;
      } else {
        const basename = segments[segments.length - 1];
        if (globMatch(pattern, basename)) return true;
        // Also check if any segment matches (for directory patterns)
        for (const seg of segments) {
          if (globMatch(pattern, seg)) return true;
        }
      }
    }
  }

  // Check user ignore patterns against full relative path
  for (const pattern of ignorePatterns) {
    const trimmed = pattern.trim();
    if (!trimmed) continue;
    // If pattern has a slash, match against full path; otherwise match basename
    if (trimmed.includes("/")) {
      if (globToRegExp(trimmed, true).test(relativePath)) return true;
    } else {
      const basename = segments[segments.length - 1];
      if (globMatch(trimmed, basename)) return true;
    }
  }
  return false;
}

function renderStatus(text: string): void {
  statusEl.textContent = text;
}

function showProgress(value: number, label: string): void {
  statusEl.style.display = "none";
  progressHandle?.dispose();
  progressHandle = mountProgress(progressSlot, { value, label });
  progressSlot.style.display = "";
}

function hideProgress(): void {
  progressHandle?.dispose();
  progressHandle = null;
  progressSlot.style.display = "none";
  statusEl.style.display = "";
}

function renderEmpty(message: string): void {
  for (const h of rowButtonHandles) h.dispose();
  rowButtonHandles.clear();
  resultsSlot.className = "results empty";
  resultsSlot.replaceChildren();
  stateHandle?.dispose();
  stateHandle = mountEmpty(resultsSlot, { title: message });
}

function ensureResultsTable(): HTMLTableSectionElement {
  let body = resultsSlot.querySelector("tbody");
  if (body) return body;

  resultsSlot.className = "results";
  const table = document.createElement("table");
  const head = document.createElement("thead");
  const headerRow = document.createElement("tr");
  for (const [title, width] of [["Actions", "70px"], ["File", "220px"], ["Line", "40px"], ["Match", ""]]) {
    const header = document.createElement("th");
    header.textContent = title;
    if (width) header.style.width = width;
    headerRow.append(header);
  }
  head.append(headerRow);
  body = document.createElement("tbody");
  table.append(head, body);
  resultsSlot.replaceChildren(table);
  return body;
}

function mountIconButton(root: HTMLElement, svgHtml: string, title: string, onClick: () => void): { dispose: () => void } {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.title = title;
  btn.className = "icon-btn";
  btn.innerHTML = svgHtml;
  btn.addEventListener("click", onClick);
  root.appendChild(btn);
  return {
    dispose: () => {
      btn.removeEventListener("click", onClick);
      btn.remove();
    },
  };
}

const SYNTAX_KEYWORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "default", "do", "else",
  "enum", "export", "extends", "false", "final", "finally", "for", "from", "function", "if", "implements",
  "import", "in", "interface", "let", "new", "null", "package", "private", "protected", "public", "return",
  "static", "struct", "super", "switch", "this", "throw", "true", "try", "type", "typeof", "undefined",
  "using", "var", "void", "while", "with", "yield", "def", "del", "elif", "except", "global", "lambda",
  "nonlocal", "not", "or", "pass", "raise", "and", "print", "require", "include", "namespace", "echo",
]);

const SYNTAX_TYPES = new Set([
  "array", "bool", "boolean", "byte", "char", "double", "float", "int", "integer", "long", "number",
  "object", "short", "string", "void", "bigint", "symbol", "any", "unknown", "never", "map", "set",
]);

function appendSyntaxText(root: HTMLElement, text: string): void {
  const pattern = /(\/\/.*$|\/\*.*?\*\/|#[^\n]*$|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|\b(?:0x[\da-f]+|\d+(?:\.\d+)?)\b|\b[A-Za-z_$][\w$]*\b|[{}()[\].,;:+\-*/%=!<>&|?]+)/gi;
  let cursor = 0;

  for (const match of text.matchAll(pattern)) {
    const index = match.index;
    if (index > cursor) root.append(document.createTextNode(text.slice(cursor, index)));

    const token = match[0];
    let className = "syntax-variable";

    if (token.startsWith("//") || token.startsWith("/*") || token.startsWith("#")) className = "syntax-comment";
    else if (token.startsWith("'") || token.startsWith('"') || token.startsWith("`")) className = "syntax-string";
    else if (/^(?:0x[\da-f]+|\d+(?:\.\d+)?)$/i.test(token)) className = "syntax-number";
    else if (/^[{}()[\].,;:+\-*/%=!<>&|?]+$/.test(token)) className = "syntax-operator";
    else if (SYNTAX_KEYWORDS.has(token.toLowerCase())) className = "syntax-keyword";
    else if (SYNTAX_TYPES.has(token.toLowerCase())) className = "syntax-type";
    else if (text.slice(index + token.length).trimStart().startsWith("(")) className = "syntax-function";

    const span = document.createElement("span");
    span.className = className;
    span.textContent = token;
    root.append(span);
    cursor = index + token.length;
  }

  if (cursor < text.length) root.append(document.createTextNode(text.slice(cursor)));
}

function sanitizeText(text: string): Node[] {
  const nodes: Node[] = [];
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    // Non-printable: control characters except tab, plus DEL (0x7F)
    if ((code < 0x20 && code !== 0x09) || code === 0x7F) {
      const span = document.createElement("span");
      span.className = "non-printable";
      span.textContent = "\uFFFD";
      span.title = `Non-printable character (U+${code.toString(16).toUpperCase().padStart(4, "0")})`;
      nodes.push(span);
      i++;
    } else {
      let j = i + 1;
      while (j < text.length) {
        const c2 = text.charCodeAt(j);
        if ((c2 < 0x20 && c2 !== 0x09) || c2 === 0x7F) break;
        j++;
      }
      nodes.push(document.createTextNode(text.slice(i, j)));
      i = j;
    }
  }
  return nodes;
}

function addResultRow(filePath: string, lineNumber: number, lineText: string, start: number, length: number, query: string): void {
  const trimmedLine = lineText.trimStart();
  const leadingWhitespace = lineText.length - trimmedLine.length;
  const adjustedStart = Math.max(0, start - leadingWhitespace);
  const adjustedLength = Math.min(length, trimmedLine.length - adjustedStart);

  // Keep very long matches from making a result row unwieldy.
  const maxMatchPreview = 160;
  const displayedMatchLength = Math.min(adjustedLength, maxMatchPreview);
  const matchTruncated = adjustedLength > maxMatchPreview;

  // Limit context window around the displayed match: max 128 chars before, 256 after.
  const beforeMax = 128;
  const afterMax = 256;
  const windowStart = Math.max(0, adjustedStart - beforeMax);
  const afterMatchStart = adjustedStart + adjustedLength;
  const windowEnd = Math.min(trimmedLine.length, afterMatchStart + afterMax);
  const beforeText = trimmedLine.slice(windowStart, adjustedStart);
  const afterText = trimmedLine.slice(afterMatchStart, windowEnd);

  const row = document.createElement("tr");
  const pathCell = document.createElement("td");
  pathCell.className = "file-path";
  pathCell.title = filePath;
  const fileName = filePath.split("/").pop() || filePath;
  const nameLine = document.createElement("div");
  nameLine.textContent = fileName;
  const pathLine = document.createElement("div");
  pathLine.textContent = filePath;
  pathLine.style.fontFamily = "var(--oc-mono, monospace)";
  pathLine.style.fontSize = "11px";
  pathLine.style.opacity = "0.7";
  pathCell.appendChild(nameLine);
  pathCell.appendChild(pathLine);

  const lineCell = document.createElement("td");
  lineCell.className = "line-num";
  lineCell.textContent = String(lineNumber);

  const matchCell = document.createElement("td");
  const matchLine = document.createElement("div");
  matchLine.className = "match-line";
  if (windowStart > 0) matchLine.append(document.createTextNode("…"));
  appendSyntaxText(matchLine, beforeText);
  const highlight = document.createElement("span");
  highlight.className = "highlight";
  for (const node of sanitizeText(trimmedLine.slice(adjustedStart, adjustedStart + displayedMatchLength))) highlight.append(node);
  matchLine.append(highlight);
  if (matchTruncated) {
    const truncatedMarker = document.createElement("span");
    truncatedMarker.className = "match-truncated";
    truncatedMarker.textContent = "… [match truncated]";
    truncatedMarker.title = `Full match is ${adjustedLength} characters long`;
    matchLine.append(truncatedMarker);
  }
  appendSyntaxText(matchLine, afterText);
  if (windowEnd < trimmedLine.length) matchLine.append(document.createTextNode("…"));
  matchCell.append(matchLine);

  const actionsCell = document.createElement("td");
  actionsCell.className = "actions-cell";
  actionsCell.style.width = "70px";

  const addBtn = mountIconButton(actionsCell,
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    "Add to context",
    async () => {
      try {
        const contextText = `[${query}] found in ${filePath}:${lineNumber}`;
        await host.compose({ text: contextText, mode: "append" });
        await host.toast({ kind: "success", message: "Added to context" });
      } catch (err) {
        await host.toast({ kind: "error", message: `Failed to add to context: ${(err as Error).message}` });
      }
    },
  );
  rowButtonHandles.add(addBtn);

  // Button 2: Copy file path to clipboard (no open-file API exists in SDK)
  const copyBtn = mountIconButton(actionsCell,
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/><path d="M16 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2Z"/></svg>',
    "Copy path",
    async () => {
      try {
        await host.writeClipboard(filePath);
        await host.toast({ kind: "success", message: `Copied ${filePath}` });
      } catch (err) {
        await host.toast({ kind: "error", message: `Failed to copy: ${(err as Error).message}` });
      }
    },
  );
  rowButtonHandles.add(copyBtn);

  row.append(actionsCell, pathCell, lineCell, matchCell);
  ensureResultsTable().append(row);

  matchCount++;
}

function progressText(): string {
  const skipped = skippedFiles + skippedDirectories;
  return `Scanning ${searchedFiles} files… ${matchCount} matches${skipped ? `; ${skipped} skipped` : ""}`;
}

async function searchFile(filePath: string, expression: RegExp): Promise<void> {
  try {
    const { content } = await host.readFile(filePath);
    searchedFiles++;

    const lines = content.split("\n");
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      if (stopped) return;
      const line = lines[lineIndex];
      expression.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = expression.exec(line)) !== null) {
        addResultRow(filePath, lineIndex + 1, line, match.index, match[0].length, queryValue);
        if (match[0].length === 0) expression.lastIndex++;
      }
    }
  } catch {
    skippedFiles++;
  }
}

async function walkDirectory(
  directory: string,
  patterns: string[],
  ignorePatterns: string[],
  expression: RegExp,
): Promise<void> {
  if (stopped) return;

  let entries: { name: string; kind: string }[];
  try {
    ({ entries } = await host.listDir(directory));
  } catch {
    skippedDirectories++;
    return;
  }

  for (const entry of entries) {
    if (stopped) return;
    const relativePath = directory === "." ? entry.name : `${directory}/${entry.name}`;

    if (isIgnoredPath(relativePath, ignorePatterns)) continue;

    if (entry.kind === "directory") {
      await walkDirectory(relativePath, patterns, ignorePatterns, expression);
    } else if (entry.kind === "file" && matchesPattern(entry.name, patterns)) {
      await searchFile(relativePath, expression);
      if (searchedFiles % 10 === 0) showProgress(Math.min(searchedFiles % 100, 100), progressText());
    }
  }
}

function setSearchControls(searching: boolean): void {
  searchBtn?.update({ loading: searching, disabled: searching });
  stopBtn?.update({ disabled: !searching });
  clearBtn?.update({ disabled: searching });
}

let searchBtn: { update: (props: { loading?: boolean; disabled?: boolean }) => void; dispose: () => void } | null = null;
let stopBtn: { update: (props: { disabled?: boolean }) => void; dispose: () => void } | null = null;
let clearBtn: { update: (props: { disabled?: boolean }) => void; dispose: () => void } | null = null;

async function runSearch(): Promise<void> {
  if (!projectAvailable) {
    renderStatus("No project directory open.");
    return;
  }

  const query = queryValue;
  if (!query.trim()) {
    renderStatus("Enter a search term.");
    return;
  }

  const patterns = patternValue.split(",").map((pattern) => pattern.trim()).filter(Boolean);
  const ignorePatterns = ignoreValue.split(",").map((pattern) => pattern.trim()).filter(Boolean);
  const flags = caseValue ? "g" : "gi";
  let expression: RegExp;
  try {
    expression = new RegExp(regexValue ? query : escapeRegExp(query), flags);
  } catch {
    renderStatus("Invalid regular expression.");
    return;
  }

  stopped = false;
  searchedFiles = 0;
  skippedFiles = 0;
  skippedDirectories = 0;
  matchCount = 0;
  resultsSlot.className = "results empty";
  resultsSlot.replaceChildren();
  stateHandle?.dispose();
  stateHandle = mountSpinner(resultsSlot, { label: "Searching files" });
  showProgress(0, "Searching files");
  setSearchControls(true);

  await loadGitignore();
  await walkDirectory(".", patterns, ignorePatterns, expression);

  stateHandle?.dispose();
  stateHandle = null;
  hideProgress();

  if (stopped) {
    renderStatus(`Stopped. ${matchCount} matches in ${searchedFiles} files; ${skippedFiles + skippedDirectories} skipped.`);
  } else if (matchCount === 0) {
    renderEmpty("No matches found.");
    renderStatus(`No matches. ${searchedFiles} files scanned; ${skippedFiles + skippedDirectories} skipped.`);
  } else {
    renderStatus(`${matchCount} matches in ${searchedFiles} files scanned; ${skippedFiles + skippedDirectories} skipped.`);
  }

  setSearchControls(false);
}

host.onReady((context) => {
  applyHostReady(context, document.documentElement);

  if (mounted) {
    projectAvailable = context.directory !== null;
    renderStatus(projectAvailable ? "Ready to search this project." : "No project open. Open a folder to search.");
    return;
  }
  mounted = true;
  const themeStyle = document.createElement("style");
  themeStyle.textContent = GUEST_UI_LOOK_CSS;
  document.head.appendChild(themeStyle);

  projectAvailable = context.directory !== null;



  // Search field
  searchHandle = mountSearchField(searchFieldSlot, {
    value: queryValue,
    placeholder: "Search for string or regex",
    onChange: (next) => {
      queryValue = next;
      searchHandle?.update({ value: next });
    },
  });

  // Include / Exclude text fields
  patternField = mountTextField(patternSlot, {
    value: patternValue,
    placeholder: "e.g. *.ts, *.md (leave blank for all)",
    onChange: (next) => {
      patternValue = next;
      patternField?.update({ value: next });
    },
  });
  ignoreField = mountTextField(ignoreSlot, {
    value: ignoreValue,
    placeholder: "e.g. node_modules, .git, *.log, dist/**",
    onChange: (next) => {
      ignoreValue = next;
      ignoreField?.update({ value: next });
    },
  });

  // Buttons
  searchBtn = mountButton(searchBtnSlot, {
    label: "Search",
    variant: "default",
    size: "sm",
    onClick: () => void runSearch(),
  });
  stopBtn = mountButton(stopBtnSlot, {
    label: "Stop",
    variant: "destructive",
    size: "sm",
    disabled: true,
    onClick: () => {
      stopped = true;
      stopBtn?.update({ disabled: true });
      renderStatus("Stopping…");
    },
  });
  clearBtn = mountButton(clearBtnSlot, {
    label: "Clear",
    variant: "ghost",
    size: "sm",
    onClick: () => {
      renderEmpty("No results yet. Enter a search term and click Search.");
      matchCount = 0;
      searchedFiles = 0;
      renderStatus("Cleared.");
    },
  });

  // Toggles
  regexHandle = mountSwitch(regexSlot, {
    label: "Regex",
    checked: regexValue,
    onChange: (next) => {
      regexValue = next;
      regexHandle?.update({ checked: next });
    },
  });

  caseHandle = mountSwitch(caseSlot, {
    label: "Case sensitive",
    checked: caseValue,
    onChange: (next) => {
      caseValue = next;
      caseHandle?.update({ checked: next });
    },
  });

  // Gitignore and dotfiles toggles
  const gitignoreSlot = document.querySelector("#gitignoreSlot") as HTMLElement;
  const dotfilesSlot = document.querySelector("#dotfilesSlot") as HTMLElement;

  gitignoreHandle = mountSwitch(gitignoreSlot, {
    label: "Use .gitignore",
    checked: useGitignore,
    onChange: (next) => {
      useGitignore = next;
      gitignoreHandle?.update({ checked: next });
    },
  });

  dotfilesHandle = mountSwitch(dotfilesSlot, {
    label: "Ignore dotfiles",
    checked: ignoreDotfiles,
    onChange: (next) => {
      ignoreDotfiles = next;
      dotfilesHandle?.update({ checked: next });
    },
  });

  renderStatus(projectAvailable ? "Ready to search this project." : "No project open. Open a folder to search.");
});

host.onDirectory((directory) => {
  if (searchBtnSlot.querySelector("button")?.disabled) stopped = true;
  projectAvailable = directory !== null;
  renderStatus(projectAvailable ? "Ready to search this project." : "No project open.");
});

const onEnter = (event: KeyboardEvent) => {
  if (event.key === "Enter") void runSearch();
};
patternSlot.addEventListener("keydown", onEnter);
ignoreSlot.addEventListener("keydown", onEnter);
searchFieldSlot.addEventListener("keydown", onEnter);












