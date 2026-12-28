#!/usr/bin/env node
// Plain-Node unit tests for the read-only system clipboard history helpers in
// FindBackend.js (parseClipboardHistory, decodeFileUri, clipboardFilePaths,
// filterClipboardEntries, FILTERS entry, and localization).
//
// Run with: node tests/clipboard_unit_test.js

const fs = require("fs")
const path = require("path")
const vm = require("vm")

function loadQmlLibrary(relPath) {
  const raw = fs.readFileSync(path.join(__dirname, "..", relPath), "utf8")
  const stripped = raw
    .split("\n")
    .filter(line => {
      const t = line.trim()
      return !(t === ".pragma library" || t.indexOf(".import ") === 0)
    })
    .join("\n")

  const sandbox = { console: console }
  vm.createContext(sandbox)
  vm.runInContext(stripped, sandbox, { filename: relPath })
  return sandbox
}

const B = loadQmlLibrary("FindBackend.js")

let pass = 0
let fail = 0

function assert(cond, msg) {
  if (cond) {
    pass++
  } else {
    fail++
    console.error("FAIL: " + msg)
  }
}

function eq(actual, expected, msg) {
  assert(actual === expected, msg + " (got " + JSON.stringify(actual) + ", expected " + JSON.stringify(expected) + ")")
}

function deepEq(actual, expected, msg) {
  assert(JSON.stringify(actual) === JSON.stringify(expected),
    msg + " (got " + JSON.stringify(actual) + ", expected " + JSON.stringify(expected) + ")")
}

const HOME = "/home/tester"

// --------------------------------------------------- FILTERS & locales ----

{
  const clipFilter = B.FILTERS.find(f => f.id === "clipboard")
  assert(!!clipFilter, "clipboard filter is registered in FILTERS")
  eq(clipFilter.clipboard, true, "clipboard filter has clipboard: true")
  eq(clipFilter.dirs, false, "clipboard filter does not scan dirs")
  eq(clipFilter.files, false, "clipboard filter does not scan files")
  eq(B.t("clipboard", "en_US"), "Clipboard", "en label for clipboard tab")
  eq(B.t("clipboard", "pt_BR"), "Clipboard", "pt label for clipboard tab")
  assert(B.t("clipboardFooter", "pt_BR").indexOf("colar") !== -1, "pt clipboard footer mentions colar")
  assert(B.t("clipboardFooter", "en_US").indexOf("paste") !== -1, "en clipboard footer mentions paste")
}

// ------------------------------------------------ parseClipboardHistory ---

{
  for (const raw of [undefined, null, "", "   ", "{bad json", "{}", "42", '"str"']) {
    deepEq(B.parseClipboardHistory(raw), [], "invalid/empty input " + JSON.stringify(raw) + " yields []")
  }
}

{
  const raw = JSON.stringify([
    { type: "text", text: "   " },                          // index 0: blank -> skipped
    { type: "text", text: "hello world" },                  // index 1 -> kept with historyIndex 1
    { type: "image", path: "https://evil.invalid/x.png" },  // index 2: non-local path -> skipped
    { type: "image", path: "../relative.png" },             // index 3: relative path -> skipped
    { type: "image", path: "/home/tester/.local/state/omarchy/clipboard-images/a.png", mime: "image/png", capturedAt: "11:05" }, // index 4
    "legacy plain string",                                  // index 5
    null,                                                   // index 6 -> skipped
    { type: "unknown", text: "nope" }                       // index 7 -> skipped
  ])

  const parsed = B.parseClipboardHistory(raw)
  eq(parsed.length, 3, "parses only valid entries")
  eq(parsed[0].historyIndex, 1, "preserves original JSON index 1 for --history-index")
  eq(parsed[0].text, "hello world", "keeps text entry")
  eq(parsed[1].historyIndex, 4, "preserves original JSON index 4 for image entry")
  eq(parsed[1].type, "image", "image entry type")
  eq(parsed[1].mime, "image/png", "image entry mime")
  eq(parsed[1].capturedAt, "11:05", "image entry capturedAt")
  eq(parsed[2].historyIndex, 5, "preserves original JSON index 5 for legacy string")
  eq(parsed[2].text, "legacy plain string", "normalizes legacy string to text entry")
}

// Huge text entries are capped for search/rendering while fullLength keeps the real length.
{
  const huge = "line\n".repeat(3000) // 15,000 chars
  const parsed = B.parseClipboardHistory(JSON.stringify([{ type: "text", text: huge }]))
  eq(parsed.length, 1, "huge entry is parsed")
  assert(parsed[0].text.length <= B.CLIPBOARD_TEXT_LIMIT, "text is capped at CLIPBOARD_TEXT_LIMIT")
  eq(parsed[0].fullLength, huge.length, "fullLength retains original length")
}

// --------------------------------------------------- decodeFileUri/paths --

{
  eq(B.decodeFileUri("file:///home/tester/my%20doc.pdf"), "/home/tester/my doc.pdf", "decodes percent-encoded file URI")
  eq(B.decodeFileUri("file://localhost/tmp/a.txt"), "/tmp/a.txt", "decodes file://localhost URI")
  eq(B.decodeFileUri("https://example.com/a.txt"), "", "rejects non-file URI")
  eq(B.decodeFileUri("file://relative/path"), "", "rejects non-absolute file URI")

  deepEq(B.clipboardFilePaths("file:///home/tester/a.txt\nfile:///home/tester/b.png\n"),
    ["/home/tester/a.txt", "/home/tester/b.png"],
    "parses multi-file uri-list")
  deepEq(B.clipboardFilePaths("# comment\nfile:///home/tester/a.txt\n"),
    ["/home/tester/a.txt"],
    "ignores # comment lines in uri-list")
  deepEq(B.clipboardFilePaths("const url = 'file:///tmp/x'\nfile:///tmp/x"),
    [],
    "does not misclassify plain text containing a file:// line as a file entry")
}

// ------------------------------------------------ filterClipboardEntries --

{
  const entries = B.parseClipboardHistory(JSON.stringify([
    { type: "text", text: "https://omarchy.org/docs" },
    { type: "text", text: "Atenção: revisão final\nSegunda linha aqui\nTerceira" },
    { type: "image", path: "/home/tester/.local/state/omarchy/clipboard-images/shot.png", mime: "image/png", capturedAt: "10:42" },
    { type: "text", text: "file:///home/tester/Pictures/photo.png" },
    { type: "text", text: "file:///home/tester/a.txt\nfile:///home/tester/b.md" },
    { type: "text", text: "<img src=\"https://tracker.invalid/x\"> plain markup test" }
  ]))

  const allEn = B.filterClipboardEntries(entries, "", 60, HOME, "en_US")
  eq(allEn.length, 6, "empty query returns all entries in recency order")

  // 0: URL
  eq(allEn[0].entryType, "text", "URL entryType is text")
  eq(allEn[0].name, "https://omarchy.org/docs", "URL title")
  eq(allEn[0].dir, "Link", "URL subtitle")
  eq(allEn[0].icon, "󰖟", "URL icon")
  eq(allEn[0].historyIndex, 0, "URL historyIndex")

  // 1: Multiline text
  eq(allEn[1].entryType, "text", "multiline entryType")
  eq(allEn[1].name, "Atenção: revisão final", "multiline title is first non-empty line")
  assert(allEn[1].dir.indexOf("3 lines") === 0 && allEn[1].dir.indexOf("Segunda linha aqui") !== -1,
    "multiline subtitle includes line count and second line (got " + JSON.stringify(allEn[1].dir) + ")")

  // 2: Image screenshot
  eq(allEn[2].entryType, "image", "image entryType")
  eq(allEn[2].name, "Screenshot", "PNG image labeled Screenshot in en")
  eq(allEn[2].dir, "image/png", "image subtitle is mime")
  eq(allEn[2].previewImage, "/home/tester/.local/state/omarchy/clipboard-images/shot.png", "image previewImage set")
  eq(allEn[2].mtime, "10:42", "image mtime holds capturedAt")

  // 3: Single image file URI
  eq(allEn[3].entryType, "file", "single file URI entryType")
  eq(allEn[3].name, "photo.png", "single file URI title is basename")
  eq(allEn[3].dir, "~/Pictures", "single file URI subtitle is shortened parentDir")
  eq(allEn[3].previewImage, "/home/tester/Pictures/photo.png", "image file URI gets thumbnail previewImage")

  // 4: Multi-file URI
  eq(allEn[4].entryType, "file", "multi-file URI entryType")
  eq(allEn[4].name, "2 files", "multi-file title")
  eq(allEn[4].dir, "a.txt, b.md", "multi-file subtitle lists basenames")
  eq(allEn[4].previewImage, "", "multi-file has no thumbnail")

  // 5: Markup-shaped untrusted text stays intact as plain string (rendered via Text.PlainText in QML)
  assert(allEn[5].name.indexOf("<img") === 0, "markup text is kept verbatim for PlainText sink")

  // PT localization
  const allPt = B.filterClipboardEntries(entries, "", 60, HOME, "pt_BR")
  eq(allPt[2].name, "Captura de tela", "PNG image labeled Captura de tela in pt")
  eq(allPt[4].name, "2 arquivos", "multi-file labeled in pt")
  assert(allPt[1].dir.indexOf("3 linhas") === 0, "multiline subtitle localized in pt")

  // Accent-insensitive multi-term search
  const accentMatch = B.filterClipboardEntries(entries, "atencao revisao", 60, HOME, "pt_BR")
  eq(accentMatch.length, 1, "accent-insensitive multi-term search matches")
  eq(accentMatch[0].historyIndex, 1, "matched entry keeps its historyIndex")

  // Searching for images by keyword
  const imgMatch = B.filterClipboardEntries(entries, "screenshot", 60, HOME, "en_US")
  eq(imgMatch.length, 1, "searching 'screenshot' finds image entry")
  eq(imgMatch[0].historyIndex, 2, "image search keeps historyIndex 2")

  // Display limit respected
  const limited = B.filterClipboardEntries(entries, "", 2, HOME, "en_US")
  eq(limited.length, 2, "limit caps returned rows")
}

console.log("")
console.log(pass + " passed, " + fail + " failed")
if (fail > 0) process.exit(1)
