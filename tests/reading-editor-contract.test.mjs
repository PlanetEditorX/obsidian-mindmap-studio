import assert from "node:assert/strict";
import { loadEditorSources } from "./helpers/editor-sources.mjs";
import { readFile } from "node:fs/promises";
import { before, test } from "node:test";

let editorSource;
let viewSource;
let mainSource;
let articleRendererSource;
let stylesSource;

before(async () => {
  editorSource = await loadEditorSources();
  viewSource = await readFile("src/view.ts", "utf8");
  mainSource = await readFile("src/main.ts", "utf8");
  articleRendererSource = await readFile("src/editor/article-renderer.ts", "utf8");
  stylesSource = await readFile("styles.css", "utf8");
});

test("continuous reading exposes semantic anchors for directory-only parent nodes", () => {
  assert.match(editorSource, /item\.dataset\.filePath = entry\.filePath/);
  assert.match(editorSource, /item\.dataset\.nodeId = entry\.nodeId/);
  assert.match(editorSource, /mms-reading-location-anchor/);
  assert.match(editorSource, /mountAnchor\.dataset\.filePath = section\.parentFilePath/);
  assert.match(editorSource, /mountAnchor\.dataset\.nodeId = section\.parentNodeId/);
});

test("switching article families flushes the previous delayed write before replacing options", () => {
  assert.match(editorSource, /const readingFamilyChanged = previousOptions\.readingHomePath !== options\.readingHomePath/);
  assert.match(editorSource, /onReadingLocationChange\(previousOptions\.readingHomePath, this\.lastReadingLocation\)/);
  assert.match(editorSource, /this\.lastReadingLocation = options\.readingLocation/);
});

test("mindmap landing falls back to the last focused node after a blank-canvas drag deselects", () => {
  const capture = editorSource.match(/private captureCurrentLocation\(mode: DisplayMode\): ReadingLocation \| null \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(capture, /this\.nodeById\(this\.selectedId \|\| this\.focusAnchorNodeId\)\?\.id/, "switching out of mindmap without a selection must land on the remembered focused node, not the top");
});

test("article capture anchors to the selected/visible node so a content rebuild does not jump sections", () => {
  // 删除/编辑触发重建时，恢复必须优先锚定当前选中（或最近聚焦）且仍在视口内的节点，
  // 并按它的原视图位置（viewportRatio）恢复，而不是捕获 35% 视口扫描线指向的其它章节。
  const capture = editorSource.match(/private captureCurrentLocation\(mode: DisplayMode\): ReadingLocation \| null \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(capture, /const preferredNodeId = this\.nodeById\(this\.selectedId \|\| this\.focusAnchorNodeId\)\?\.id/, "capture must resolve a preferred anchor from the selected/focused node");
  assert.match(capture, /preferred\.rect\.top < viewport\.bottom && preferred\.rect\.bottom > viewport\.top/, "the preferred node is only used while it is still visible in the viewport");
  assert.match(capture, /nodeViewportRatio/, "the preferred node keeps its original viewport position, not a fixed 35% scanline");
  assert.match(capture, /return createReadingLocation\([\s\S]*preferredNodeId!?,[\s\S]*nodeViewportRatio/, "the preferred node location must be returned immediately");
});

test("pending local progress is not replaced by stale option refreshes", () => {
  assert.match(editorSource, /this\.readingLocationTimer === null[\s\S]*!sameReadingLocation\(this\.lastReadingLocation, options\.readingLocation\)/);
});

test("document mutations preserve the current article or reading anchor across a redraw", () => {
  const mutateStart = editorSource.indexOf("private mutate(\n");
  const mutateEnd = editorSource.indexOf("\n  /**\n   * 撤销", mutateStart);
  const mutate = editorSource.slice(mutateStart, mutateEnd);
  // undefined = 按当前模式捕获语义位置；显式 null = 不记忆不恢复（来源变更等纯视觉操作用）。
  assert.match(mutate, /const location = restoreLocation !== undefined\s*\n\s*\? restoreLocation\s*\n\s*: \(this\.currentMode === "mindmap" \? null : this\.captureCurrentLocation\(this\.currentMode\)\)/);
  assert.match(mutate, /if \(location\) this\.rememberLocation\(location, true\)/);
  assert.match(mutate, /this\.render\(\);[\s\S]*if \(location\) this\.restoreReadingLocation\(this\.currentMode, location\)/);
});

test("article option refresh restores the rendered anchor after rebuilding the page", () => {
  const setOptions = editorSource.match(/setOptions\(options: MindMapEditorOptions, articleContextOnly = false\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(setOptions, /const renderedLocation = this\.currentMode === "mindmap"[\s\S]*this\.captureCurrentLocation\(this\.currentMode\) \?\? this\.lastReadingLocation/);
  assert.match(setOptions, /const articleDirectoryActive = this\.currentMode === "article"[\s\S]*articleLandingMode !== "article"/);
  assert.match(setOptions, /const locationToRestore = rememberedInitialLocation\s*\n\s*\? rememberedInitialLocation\s*\n\s*: this\.currentMode === "mindmap" && !modeChanged[\s\S]*chooseArticleLandingRefreshLocation\([\s\S]*articleDirectoryActive[\s\S]*preferredCurrentLocation[\s\S]*renderedLocation[\s\S]*this\.lastReadingLocation/);
  assert.match(setOptions, /locationToRestore[\s\S]*this\.restoreReadingLocation\(this\.currentMode, locationToRestore\)/);
});

test("first family refresh after opening a file prefers the remembered reading position", () => {
  // 重开文件时初次挂载渲染的是标题/骨架；若让 rendered 优先于 remembered，
  // 上次阅读进度会永远丢失。首次族上下文刷新必须给同文件记忆位置一次恢复机会。
  const setOptions = editorSource.match(/setOptions\(options: MindMapEditorOptions, articleContextOnly = false\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(setOptions, /const rememberedInitialLocation = this\.initialReadingLocationRestorePending\s*\n\s*&& this\.currentMode !== "mindmap"\s*\n\s*&& !articleDirectoryActive\s*\n\s*&& normalizeReadingLocation\(this\.lastReadingLocation\)\?\.filePath === this\.options\.currentFilePath\s*\n\s*\? this\.lastReadingLocation\s*\n\s*: null;/);
  assert.match(setOptions, /if \(rememberedInitialLocation\) this\.initialReadingLocationRestorePending = false;/);
  assert.match(editorSource, /this\.initialReadingLocationRestorePending = this\.currentMode !== "mindmap";/, "editor mount and file switch must arm the one-shot restore");
  assert.match(editorSource, /\/\/ 用户滚动接管了位置，首次族刷新的记忆恢复授权随之作废。\s*\n\s*this\.initialReadingLocationRestorePending = false;/, "user scrolling must cancel the pending restore");
  assert.doesNotMatch(editorSource, /initialReadingLocationRestorePending = this\.currentMode !== "mindmap" && /);
});

test("article directory refresh cannot reopen a remembered child map", () => {
  const setOptions = editorSource.match(/setOptions\(options: MindMapEditorOptions, articleContextOnly = false\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(setOptions, /chooseArticleLandingRefreshLocation\([\s\S]*articleDirectoryActive/);
  assert.match(setOptions, /if \(articleDirectoryActive\) \{[\s\S]*this\.pendingLocationNavigationKey = null;[\s\S]*this\.cancelReadingLocationRestore\(\)/);
  assert.match(setOptions, /articleDirectoryActive,[\s\S]*chosenFilePath/);
});

test("mind-map option refresh does not reopen ancestors after collapse-all", () => {
  const setOptions = editorSource.match(/setOptions\(options: MindMapEditorOptions, articleContextOnly = false\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(setOptions, /this\.currentMode === "mindmap" && !modeChanged\s*\? null/);
  assert.doesNotMatch(setOptions, /this\.restoreReadingLocation\(this\.currentMode, renderedLocation \?\? this\.lastReadingLocation\)/);
});

test("article family refreshes keep the reading position across the skeleton render", () => {
  // 内容变更（在图片前添加文字等）会先刷新文章族并渲染骨架，正文与滚动位置一起丢失。
  // 刷新前必须暂存当前语义位置，骨架之后的那次真实渲染用它恢复，否则视口会跳到别处。
  assert.match(
    editorSource,
    /private captureArticleRebuildLocation\(\): void \{[\s\S]*querySelector\("\.mms-article-node"\)[\s\S]*this\.captureCurrentLocation\("article"\)[\s\S]*this\.pendingArticleRebuildLocation = location/,
    "a helper snapshots the semantic location while the previous article body is still mounted"
  );
  const renderArticle = editorSource.match(/private renderArticle\(\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(renderArticle, /this\.captureArticleRebuildLocation\(\);[\s\S]*this\.renderArticleSkeleton/, "the snapshot is taken before the skeleton replaces the article body");
  assert.match(renderArticle, /const rebuildLocation = this\.pendingArticleRebuildLocation;\s*\n\s*this\.pendingArticleRebuildLocation = null;/, "the snapshot is consumed exactly once by the next real render");
  assert.match(
    renderArticle,
    /const location = structureFocusLocation[\s\S]*?\?\? latestRequestedLocation[\s\S]*?\?\? previousLocation[\s\S]*?\?\? rebuildLocation[\s\S]*?\?\? this\.lastReadingLocation;/,
    "a rebuilt page keeps the semantic anchor instead of a clamped pixel offset"
  );
});

test("article warmup re-anchors the semantic position once the window is fully loaded", () => {
  // 切片阶段节点上方只渲染部分正文，按当时偏移算出的落点会随补载漂移数千像素；
  // 补载结束后必须用同一语义锚点重新校正一次，否则视口停在离目标很远的位置。
  assert.match(
    editorSource,
    /private reapplyArticleAnchor\(\): void \{[\s\S]*this\.pendingArticleAnchorLocation = null;[\s\S]*const resolved = this\.restoreReadingLocation\("article", location\);[\s\S]*if \(resolved\) this\.holdArticleAnchor\(resolved\);/,
    "the re-anchor re-applies the recorded semantic anchor and keeps it pinned until the prepended layout settles"
  );
  const warmup = editorSource.match(/private scheduleArticleWindowWarmup\(\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(warmup, /"window-warmup-complete"[\s\S]*this\.reapplyArticleAnchor\(\);/, "the re-anchor runs right after the window finishes loading");
  assert.match(editorSource, /this\.pendingArticleAnchorLocation = location;/, "the render records the anchor it applied");
  // 同一次内容变更会连续重建多次窗口，恢复也可能从 setDisplayMode 等入口进来；
  // 重锚若沿用某一次 renderWindow 记下的旧锚点，补载结束会把稳定视口再拽走数千像素。
  const begin = editorSource.match(/private beginReadingLocationRestore\([\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(
    begin,
    /if \(mode === "article"\) this\.pendingArticleAnchorLocation = location;[\s\S]*"restore-transaction-start"/,
    "the re-anchor target tracks the last restore that was actually applied"
  );
  assert.match(editorSource, /onwheel = \(\) => \{\s*\n\s*this\.pendingArticlePixelRestoreTop = null;\s*\n\s*this\.pendingArticleAnchorLocation = null;/, "user takeover drops the pending re-anchor");
});

test("article window prepends pin a reference node instead of trusting the height delta", () => {
  // 只按 scrollHeight 差值补偿会漏算部分前文（实测补载约 13.8k 像素时少补 3.7k），
  // 视口被后续排版推走数千像素；向前补载必须按参照节点的屏幕位移补偿。
  const helper = editorSource.match(/private loadArticleChunkBefore\(load: \(\) => boolean\): boolean \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(helper, /const anchor = pixelTarget === null \? this\.articlePrependAnchor\(\) : null/, "the prepend resolves a DOM reference node");
  assert.match(helper, /this\.articleEl\.scrollTop \+= nextTop - anchorTop/, "the reference node keeps its screen position");
  assert.match(helper, /previousTop \+ Math\.max\(0, this\.articleEl\.scrollHeight - previousHeight\)/, "the height delta stays as the fallback");
  assert.match(helper, /this\.articleEl\.scrollTop = Math\.min\(pixelTarget, maxScroll\)/, "an active pixel pin still wins over the reference node");
  const anchor = editorSource.match(/private articlePrependAnchor\(\): HTMLElement \| null \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(anchor, /this\.pendingArticleAnchorLocation\?\.nodeIds\[0\]/, "the semantic anchor wins while it is still mounted");
  assert.match(anchor, /querySelector<HTMLElement>\("\.mms-article-node"\)/, "otherwise the front-most window node is the reference");
  const warmup = editorSource.match(/private scheduleArticleWindowWarmup\(\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(warmup, /this\.loadArticleChunkBefore\(\(\) => controller\.loadBefore\(\)\)/, "warmup prepends go through the pinned helper");
  const expand = editorSource.match(/private expandArticleWindow\(direction: "before" \| "after"\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(expand, /this\.loadArticleChunkBefore\(\(\) => controller\.loadBefore\(\)\)/, "scroll-triggered prepends go through the pinned helper");
});

test("article anchor stays pinned frame by frame until the prepended layout settles", () => {
  // 图片与公式在补载之后才撑开前文（实测 warmup 结束后还有约 5.6k 像素位移），
  // 只做一次补载后重锚仍会表现为一次可见的大跳；必须逐帧重钉到排版稳定。
  const hold = editorSource.match(/private holdArticleAnchor\(resolved: ResolvedReadingLocation\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(hold, /this\.articleAnchorHoldFrame = window\.requestAnimationFrame\(step\)/, "the hold re-pins on every animation frame");
  assert.match(hold, /scroller\.scrollTop \+= delta/, "each frame corrects the anchor's screen offset");
  assert.match(hold, /windowComplete && stableFrames >= stableLimit/, "the hold only releases after the window is complete and the layout stops moving");
  assert.match(hold, /frames >= frameLimit/, "the hold is bounded so it can never lock the viewport");
  assert.match(editorSource, /private stopArticleAnchorHold\(\): void \{[\s\S]*cancelAnimationFrame/, "the hold can be cancelled");
  assert.match(editorSource, /onwheel = \(\) => \{[\s\S]*this\.stopArticleAnchorHold\(\)/, "user scrolling releases the hold");
  assert.match(editorSource, /onpointerdown = \(\) => \{[\s\S]*this\.stopArticleAnchorHold\(\)/, "user clicks release the hold");
});

test("screenshot shortcut remains available while an article line is being edited", () => {
  const keydown = editorSource.match(/private handleKeydown\(event: KeyboardEvent\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(keydown, /this\.shortcutMatches\(event, this\.options\.screenshotShortcut\)[\s\S]*if \(this\.inlineEditingId !== null\) return/);
});

test("global mode broadcasts discard delayed writes from non-initiating views", () => {
  const applyGlobal = editorSource.match(/applyGlobalDisplayMode\(mode: DisplayMode\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(applyGlobal, /clearTimeout\(this\.readingCaptureTimer\)/);
  assert.match(applyGlobal, /clearTimeout\(this\.readingLocationTimer\)/);
  assert.match(applyGlobal, /this\.setDisplayMode\(mode, false, false\)/);
});

test("Ctrl/Cmd+F opens map-family search while the configurable shortcut keeps global search independent", () => {
  const keydown = editorSource.match(/private handleKeydown\(event: KeyboardEvent\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(keydown, /mod && findKey && !event\.shiftKey/);
  assert.match(keydown, /event\.preventDefault\(\);[\s\S]*event\.stopPropagation\(\);[\s\S]*this\.openSearch\(\)/);
  assert.match(editorSource, /搜索当前导图及全部子导图（Ctrl\/Cmd\+F）/);
  assert.match(mainSource, /matchesRecordedShortcut\(event, this\.settings\.globalSearchShortcut\)[\s\S]*activeView instanceof MindMapStudioView[\s\S]*isPlainFindShortcut\(event\)[\s\S]*activeView\.openMapFamilySearchFromShortcut\(\)/);
  assert.match(viewSource, /openMapFamilySearchFromShortcut\(\): void \{[\s\S]*this\.openMapFamilySearch\(\)/);
});

test("programmatic scroll restoration cannot feed back into reading capture", () => {
  assert.match(editorSource, /private readingCaptureBlocked = false/);
  assert.match(editorSource, /private blockReadingLocationCapture\(\): void/);
  assert.match(editorSource, /if \(this\.readingCaptureBlocked\) return;[\s\S]*scheduleReadingLocationCapture/);
  assert.match(editorSource, /private applyResolvedReadingLocation\([\s\S]*?this\.blockReadingLocationCapture\(\)/);
});

test("node clicks preserve their current viewport anchor instead of forcing 35 percent", () => {
  assert.match(editorSource, /private createSelectionLocation\(id: string\): ReadingLocation/);
  assert.match(editorSource, /viewportAnchorRatio\(target\.rect\.top, target\.rect\.height, viewport\.top, viewport\.height/);
  assert.doesNotMatch(editorSource, /this\.rememberLocation\(createReadingLocation\([\s\S]{0,180}this\.currentMode === "mindmap" \? 0\.5 : 0\.35[\s\S]{0,60}\)\);/);
});

test("explicit child-map navigation wins over stale cross-file progress", () => {
  assert.match(viewSource, /markExplicitNavigation\(focusNodeId\?: string\): void/);
  assert.match(viewSource, /preferCurrentFileOnNextContextRefresh/);
  assert.match(viewSource, /preferredCurrentNodeIdOnNextContextRefresh/);
  assert.match(viewSource, /this\.editor\?\.setOptions\(this\.getEditorOptions\(preferCurrentFile, preferredCurrentNodeId\), true\)/);
  assert.match(mainSource, /leaf\.view\.markExplicitNavigation\(focusNodeId\)/);
  assert.match(editorSource, /options\.preferredCurrentNodeId[\s\S]*preferredCurrentNodeId/);
  assert.match(editorSource, /options\.preferCurrentFileLocation[\s\S]*preferredCurrentLocation/);
  assert.match(editorSource, /chooseArticleLandingRefreshLocation\([\s\S]*preferredCurrentLocation[\s\S]*renderedLocation[\s\S]*this\.lastReadingLocation/);
});


test("inline editing activates and releases through the shared path", () => {
  const makeInlineEditable = editorSource.match(/private makeInlineEditable\(element: HTMLElement, node: MindMapNode, placeholder: string, blockId\?: string\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  const activateInlineEditable = editorSource.match(/private activateInlineEditable\(element: HTMLElement, focus = true, protectInitialFocus = false\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(makeInlineEditable, /element\.addEventListener\("pointerdown"[\s\S]*this\.claimInlineEditInteraction\(node\.id, blockId\)[\s\S]*this\.activateInlineEditableFromPointer\(element\)/);
  assert.match(activateInlineEditable, /element\.contentEditable = "true"[\s\S]*this\.applyInlineEditingAccessibility\(element\)/);
  assert.match(makeInlineEditable, /element\.addEventListener\("blur"[\s\S]*element\.contentEditable = "false"[\s\S]*this\.clearInlineEditingAccessibility\(element\)/);
  assert.match(editorSource, /if \(this\.inlineEditingId && !modesChanged && !toolbarChanged && !globalModeChanged\) return;/, "article-context refreshes must not replace an active inline editor");
});

test("new-node inline editing ignores the initiating Enter keyup", () => {
  const inlineEdit = editorSource.match(/private beginInlineEdit\([\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(inlineEdit, /if \(initialFocusProtected \|\| document\.activeElement !== editor\) return/);
  assert.match(inlineEdit, /window\.requestAnimationFrame\(focusAtEnd\)[\s\S]*initialFocusProtected = false/);
});

test("pager navigation lands on the section start while directory entries keep saved progress", () => {
  assert.match(articleRendererSource, /link\.addEventListener\("click", \(\) => void options\.callbacks\.onOpenMindMap\(entry\.filePath, entry\.nodeId, true\)\)/, "上一节/下一节 must request the section start");
  assert.match(articleRendererSource, /void options\.callbacks\.onOpenMindMap\(entry\.filePath, entry\.nodeId\);/, "directory entries must keep the saved reading progress");
  assert.match(editorSource, /onOpenMindMap: \(path: string, focusNodeId\?: string, startAtSectionTop = false\) => this\.navigateWithTransition\(\s*\(\) => this\.callbacks\.onOpenMindMap\(path, focusNodeId, startAtSectionTop\)/);
  assert.match(viewSource, /this\.suppressReadingRestorePath = this\.file && this\.plugin\.consumePendingReadingReset\(this\.file\.path\)/);
  assert.match(viewSource, /if \(this\.suppressReadingRestorePath && this\.suppressReadingRestorePath === this\.file\?\.path\) return null;/);
  assert.match(viewSource, /openMindMapPath\(path, this\.file\?\.path \?\? "", this\.leaf, focusNodeId, startAtSectionTop === true\)/);
  assert.match(mainSource, /consumePendingReadingReset\(filePath: string\): boolean/);
  assert.match(mainSource, /if \(resetReadingPosition\) this\.pendingReadingResetPaths\.add\(normalizePath\(file\.path\)\);\s*else this\.pendingReadingResetPaths\.delete\(normalizePath\(file\.path\)\);/);
  assert.match(mainSource, /this\.pendingReadingResetPaths\.delete\(normalizePath\(file\.path\)\);\s*this\.logDebug\("navigation", "open-view-state-complete"/);
});

test("floating return-to-top control is lifted above the mobile navigation bar", () => {
  assert.match(stylesSource, /\.mms-article-scroll-top \{[\s\S]*--mms-scroll-top-bottom: 28px;[\s\S]*bottom: var\(--mms-scroll-top-bottom\)/);
  assert.match(stylesSource, /body\.is-mobile \.mms-article-scroll-top,\s*body\.is-phone \.mms-article-scroll-top \{[\s\S]*--mms-scroll-top-bottom: calc\(96px \+ env\(safe-area-inset-bottom, 0px\)\)/);
  assert.match(stylesSource, /@media \(max-width: 720px\) \{[\s\S]*--mms-scroll-top-bottom: calc\(88px \+ env\(safe-area-inset-bottom, 0px\)\)/);
});

test("inline typing only debounces the host notification while blur and teardown settle it", () => {
  const inlineEdit = editorSource.match(/private beginInlineEdit\([\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(inlineEdit, /this\.scheduleInlineContentNotify\(\)/, "every keystroke must update the model synchronously and only schedule the host notify");
  assert.match(inlineEdit, /save\(\);\s*this\.flushInlineContentNotify\(\);/, "leaving the editor must flush the pending notification");
  assert.match(editorSource, /private scheduleInlineContentNotify\(\): void \{[\s\S]*INLINE_CONTENT_NOTIFY_MAX_WAIT_MS[\s\S]*this\.notifyDocumentChange\("content"\)/);
  assert.match(editorSource, /private flushInlineContentNotify\(\): void \{[\s\S]*window\.clearTimeout\(this\.inlineContentNotifyTimer\)[\s\S]*this\.notifyDocumentChange\("content"\)/);
  assert.match(editorSource, /private notifyDocumentChange\([\s\S]*this\.cancelInlineContentNotify\(\);/, "structural changes must supersede a pending inline notification");
  assert.match(editorSource, /destroy\(\): void \{[\s\S]*this\.cancelInlineContentNotify\(\);/, "destroy must drop a pending notification instead of writing the replaced document back");
});

test("Space starts inline editing for the selected editable mind-map node", () => {
  const keydown = editorSource.match(/private handleKeydown\(event: KeyboardEvent\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(keydown, /case " ":[\s\S]*if \(this\.selectedNode\(\)\) this\.beginInlineEdit\(this\.selectedId\)/);
});

test("rich-text links render as anchors and do not navigate while editing", async () => {
  const richTextDomSource = await readFile("src/editor/rich-text-dom.ts", "utf8");
  assert.match(richTextDomSource, /container\.createEl\("a", \{[\s\S]*href: style\.link/);
  assert.match(richTextDomSource, /container\.contentEditable === "true"[\s\S]*event\.preventDefault\(\)/);
  assert.match(richTextDomSource, /if \(tag === "a"\) style\.link = element\.getAttribute\("href"\)/);
});

test("article and outline text do not expose edit labels as hover tooltips", () => {
  const makeInlineEditable = editorSource.match(/private makeInlineEditable\([\s\S]*?\n  \}/)?.[0] ?? "";
  const activateInlineEditable = editorSource.match(/private activateInlineEditable\([\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(makeInlineEditable, /element\.dataset\.mmsEditLabel = placeholder/);
  assert.doesNotMatch(makeInlineEditable, /element\.setAttr\("aria-label", placeholder\)/);
  const applyAccessibility = editorSource.match(/private applyInlineEditingAccessibility\(element: HTMLElement\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  const clearAccessibility = editorSource.match(/private clearInlineEditingAccessibility\(element: HTMLElement\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(applyAccessibility, /element\.dataset\.mmsEditLabel \?\? "编辑文字"/);
  assert.match(applyAccessibility, /label\.hidden = true/);
  assert.match(applyAccessibility, /element\.setAttr\("role", "textbox"\)/);
  assert.match(applyAccessibility, /element\.setAttr\("aria-labelledby", label\.id\)/);
  assert.doesNotMatch(applyAccessibility, /setAttr\("aria-label"/);
  assert.match(clearAccessibility, /label\?\.classList\.contains\("mms-inline-edit-a11y-label"\)/);
  assert.match(clearAccessibility, /element\.removeAttribute\("aria-label"\)/);
  assert.match(clearAccessibility, /element\.removeAttribute\("aria-labelledby"\)/);
  assert.match(activateInlineEditable, /this\.applyInlineEditingAccessibility\(element\)/);
});

test("article code blocks enter direct editing on double click", () => {
  const codeRendering = articleRendererSource.match(/const shell = createArticleContentBlock\(container, block\.id, true\);\s*const code = shell\.createDiv\(\{ cls: "mms-article-code markdown-rendered" \}\);[\s\S]*?\n    \}/)?.[0] ?? "";
  assert.match(codeRendering, /code\.addEventListener\("dblclick"[\s\S]*makeInlineCodeEditable\(code, node, block\.code, block\.id\)/);
  assert.doesNotMatch(codeRendering, /if \(!options\.readOnly\)/, "the listener must survive switching from reading to edit mode without a redraw");
  assert.match(editorSource, /private makeInlineCodeEditable\(element: HTMLElement, node: MindMapNode, code: MindMapCodeBlock, blockId: string\): void/);
  assert.match(editorSource, /const showLineNumbers = Boolean\(element\.querySelector\("\.mms-code-line-numbers"\)\)/);
  assert.match(editorSource, /attr: \{ spellcheck: "false", wrap: "off", "aria-label": "编辑代码" \}/);
  assert.match(editorSource, /editor\.rows = Math\.max\(4, lineCount\)/);
  assert.match(editorSource, /gutter\.setText\(showLineNumbers \? buildCodeLineNumberText\(lineCount\) : ""\)/);
  assert.match(editorSource, /const syncGutterScroll = \(\): void => \{ gutter\.scrollTop = editor\.scrollTop; \}/);
  assert.match(editorSource, /editor\.addEventListener\("scroll", syncGutterScroll\)/);
  assert.match(editorSource, /editor\.addEventListener\("blur", \(\) => finish\(true\)\)/);
  assert.match(editorSource, /event\.key === "Escape"[\s\S]*finish\(false\)/);
});

test("article image paste commits the active paragraph and inserts after its content block", () => {
  const paste = editorSource.match(/private async handlePaste\(event: ClipboardEvent\): Promise<void> \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(paste, /const targetBlock = target\.closest<HTMLElement>\("\[data-block-id\]"\)/);
  assert.match(paste, /if \(target\.closest\("\[contenteditable='true'\]"\)\) target\.blur\(\)/);
  assert.match(paste, /const afterIndex = afterBlockId \? blocks\.findIndex\(\(block\) => block\.id === afterBlockId\) : -1;/);
  assert.match(paste, /blocks\.splice\(afterIndex >= 0 \? afterIndex \+ 1 : blocks\.length, 0, imageBlock\)/);
});

test("deleting an article node restores the closest surviving sibling instead of the page top", () => {
  const directDelete = editorSource.match(/private deleteNodeById\(nodeId: string\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(directDelete, /const restoreLocation = this\.currentMode === "mindmap" \? null : this\.createSelectionLocation\(fallback\)/);
  assert.match(directDelete, /\}, restoreLocation\);/);
  const mutateStart = editorSource.indexOf("private mutate(\n");
  const mutateEnd = editorSource.indexOf("\n  /**\n   * 撤销", mutateStart);
  const mutate = editorSource.slice(mutateStart, mutateEnd);
  // undefined = 按当前模式捕获语义位置；显式 null = 不记忆不恢复（来源变更等纯视觉操作用）。
  assert.match(mutate, /const location = restoreLocation !== undefined\s*\n\s*\? restoreLocation\s*\n\s*: \(this\.currentMode === "mindmap" \? null : this\.captureCurrentLocation\(this\.currentMode\)\)/);
});

test("structural mind-map changes use a reduced-motion-aware FLIP layout transition", () => {
  assert.match(editorSource, /private requestMindMapLayoutAnimation\(\): void/);
  assert.match(editorSource, /private captureMindMapNodeRects\(\): Map<string, DOMRect>/);
  assert.match(editorSource, /private playMindMapLayoutAnimation\(previousNodeRects: ReadonlyMap<string, DOMRect>\): void/);
  assert.match(editorSource, /window\.matchMedia\("\(prefers-reduced-motion: reduce\)"\)\.matches/);
  assert.match(editorSource, /this\.requestMindMapLayoutAnimation\(\);[\s\S]{0,220}selected\.collapsed = !selected\.collapsed/);
  assert.match(editorSource, /this\.requestMindMapLayoutAnimation\(\);[\s\S]{0,160}this\.render\(\);/);
  assert.match(editorSource, /this\.applyMeasuredMindMapLayout\(\);[\s\S]{0,120}this\.playMindMapLayoutAnimation\(previousNodeRects\)/);
});

test("collapse-all ignores rapid duplicate toggles and smoothly preserves the current viewport", () => {
  const toggleAll = editorSource.match(/private toggleAllNodesCollapsed\(\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  const setAll = editorSource.match(/private setAllNodesCollapsed\(collapsed: boolean\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(toggleAll, /if \(this\.allNodesCollapseToggleTimer !== null\) return/);
  assert.match(toggleAll, /window\.setTimeout\([\s\S]*260\)/);
  assert.match(setAll, /if \(!branches\.some\(\(node\) => node\.collapsed !== collapsed\)\) return/);
  assert.match(setAll, /this\.requestMindMapLayoutAnimation\(\)/);
  assert.doesNotMatch(setAll, /positionCollapsedMindMapRoot\(\)/);
  assert.match(editorSource, /private playMindMapLayoutAnimation\(previousNodeRects: ReadonlyMap<string, DOMRect>\)/);
});

test("article previous and next navigation does not register hover tooltip attributes", () => {
  const pager = articleRendererSource.match(/function renderArticlePager\([\s\S]*?\n\}/)?.[0] ?? "";
  assert.doesNotMatch(pager, /aria-label/);
  assert.doesNotMatch(pager, /title:/);
  assert.doesNotMatch(pager, /"aria-label": label/);
  assert.doesNotMatch(pager, /"aria-label": "返回上一级"/);
  assert.doesNotMatch(pager, /"aria-label": "返回总目录"/);
});


test("article parent navigation preserves the parent mount node", async () => {
  const [modesSource, mainSource, rendererSource] = await Promise.all([
    readFile("src/article/modes.ts", "utf8"),
    readFile("src/main.ts", "utf8"),
    readFile("src/editor/article-renderer.ts", "utf8")
  ]);
  assert.match(modesSource, /parentNodeId\?: string/);
  assert.match(mainSource, /let parentNodeId = document\.navigation\?\.parentNodeId/);
  assert.match(rendererSource, /onOpenArticleDirectory\(navigation\.parentPath!, navigation\.parentNodeId\)/);
});


test("parent returns use directory intent instead of article focus", async () => {
  const [typesSource, editorSource, viewSource, mainSource, rendererSource] = await Promise.all([
    readFile("src/editor/editor-types.ts", "utf8"),
    loadEditorSources(),
    readFile("src/view.ts", "utf8"),
    readFile("src/main.ts", "utf8"),
    readFile("src/editor/article-renderer.ts", "utf8")
  ]);
  assert.match(typesSource, /onOpenArticleDirectory: \(path: string, focusNodeId\?: string\)/);
  const parentReturn = editorSource.slice(
    editorSource.indexOf("const openParent = (): void =>"),
    editorSource.indexOf("if (showCanvasBreadcrumb)", editorSource.indexOf("const openParent = (): void =>"))
  );
  assert.match(parentReturn, /resolveParentReturnIntent\(this\.currentMode\)/);
  assert.match(parentReturn, /destinationIntent === "article-directory"/);
  assert.match(parentReturn, /onOpenArticleDirectory\(navigation\.parentPath, navigation\.parentNodeId\)/);
  assert.match(parentReturn, /onOpenMindMap\(navigation\.parentPath, navigation\.parentNodeId\)/);
  assert.match(parentReturn, /destinationIntent/);
  assert.match(editorSource, /event\.key === "Escape"[\s\S]*const navigation = this\.options\.articleNavigation[\s\S]*onOpenArticleDirectory\(navigation\.parentPath!/);
  assert.match(rendererSource, /mms-article-pager-parent[\s\S]*onOpenArticleDirectory\(navigation\.parentPath!, navigation\.parentNodeId\)/);
  assert.match(viewSource, /openArticleDirectoryPath\(path, sourcePath, this\.leaf, focusNodeId\)/);
  assert.match(mainSource, /openArticleDirectoryPath[\s\S]*pendingMindMapDirectory\.set\(resolved\.path, directoryRequest\)[\s\S]*openAsMindMap\(resolved, preferredLeaf\)/);
  const directoryOpen = mainSource.slice(
    mainSource.indexOf("async openArticleDirectoryPath"),
    mainSource.indexOf("/** Validates explicit chapter targets", mainSource.indexOf("async openArticleDirectoryPath"))
  );
  assert.doesNotMatch(directoryOpen, /openAsMindMap\(resolved, preferredLeaf, resolvedDirectoryNodeId\)/);
});

test("directory return target is revealed without creating an article focus location", async () => {
  const [editorSource, rendererSource] = await Promise.all([
    loadEditorSources(),
    readFile("src/editor/article-renderer.ts", "utf8")
  ]);
  const showDirectory = editorSource.slice(
    editorSource.indexOf("showArticleDirectory(focusNodeId?: string): void"),
    editorSource.indexOf("private buildUi", editorSource.indexOf("showArticleDirectory(focusNodeId?: string): void"))
  );
  assert.match(showDirectory, /pendingArticleDirectoryFocusNodeId/);
  assert.doesNotMatch(showDirectory, /focusNode\(/);
  assert.match(editorSource, /directory-focus-applied/);
  assert.match(rendererSource, /link\.dataset\.nodeId = entry\.nodeId/);
});


test("directory intent is consumed before the parent file first paint", async () => {
  const [viewSource, mainSource] = await Promise.all([
    readFile("src/view.ts", "utf8"),
    readFile("src/main.ts", "utf8")
  ]);
  assert.match(mainSource, /consumePendingMindMapDirectory\(filePath: string\)/);
  assert.match(viewSource, /consumePendingMindMapDirectory\(this\.file\.path\)/);
  assert.match(viewSource, /if \(queuedDirectory \|\| \(!queuedFocusNodeId && !this\.document\.navigation\?\.parentPath\)\) \{[\s\S]*articleLandingMode: "toc"/);
  assert.match(viewSource, /apply-pending-directory[\s\S]*showArticleDirectory\(queuedDirectory\.focusNodeId\)/);
  const parsedIndex = viewSource.indexOf("set-view-data-parsed");
  const editorIndex = viewSource.indexOf("new MindMapEditor", parsedIndex);
  const directoryModeIndex = viewSource.indexOf('articleLandingMode: "toc"', parsedIndex - 500);
  assert.ok(directoryModeIndex >= 0 && directoryModeIndex < editorIndex, "directory mode must be set before editor construction");
});

test("top-level article directories default to the directory on every file entry", async () => {
  const [viewSource, editorSource] = await Promise.all([
    readFile("src/view.ts", "utf8"),
    loadEditorSources()
  ]);
  const getViewData = viewSource.slice(
    viewSource.indexOf("getViewData(): string"),
    viewSource.indexOf("async applyImageUploadPatches", viewSource.indexOf("getViewData(): string"))
  );
  const setViewData = viewSource.slice(
    viewSource.indexOf("setViewData(data: string, clear: boolean): void"),
    viewSource.indexOf("async onOpen", viewSource.indexOf("setViewData(data: string, clear: boolean): void"))
  );
  const applyDisplayMode = editorSource.slice(
    editorSource.indexOf("private applyDisplayMode"),
    editorSource.indexOf("applyGlobalDisplayMode", editorSource.indexOf("private applyDisplayMode"))
  );
  const setLanding = editorSource.slice(
    editorSource.indexOf("private setArticleLandingMode"),
    editorSource.indexOf("private editAppearance", editorSource.indexOf("private setArticleLandingMode"))
  );

  assert.match(setViewData, /!queuedFocusNodeId && !this\.document\.navigation\?\.parentPath/);
  assert.match(getViewData, /!document\.navigation\?\.parentPath[\s\S]*articleLandingMode: "toc"/);
  assert.match(applyDisplayMode, /const resumeArticleContent = mode === "article"[\s\S]*previousMode !== "article"[\s\S]*articleLandingMode === "article"[\s\S]*requestedTarget\?\.filePath === this\.options\.currentFilePath/);
  assert.match(applyDisplayMode, /if \(resumeArticleContent && requestedTarget\)[\s\S]*pendingArticleFocusLocation = createReadingLocation/);
  assert.match(applyDisplayMode, /else if \(mode === "article"[\s\S]*previousMode !== "article"[\s\S]*this\.options\.showArticleToc[\s\S]*!this\.pendingArticleFocusLocation[\s\S]*articleLandingMode: "toc"/);
  assert.match(applyDisplayMode, /requestedTarget\.nodeId !== this\.document\.root\.id[\s\S]*!this\.options\.showArticleToc/);
  assert.doesNotMatch(applyDisplayMode, /&& this\.options\.showArticleToc[\s\S]{0,160}articleLandingMode: "article"/);
  assert.doesNotMatch(setLanding, /history\.capture|callbacks\.onChange|markSaving/);
  assert.match(setLanding, /this\.document\.view = \{[\s\S]*articleLandingMode: mode/);
});



test("returning from article through a temporary mode restores the current semantic node", () => {
  const applyDisplayMode = editorSource.slice(
    editorSource.indexOf("private applyDisplayMode"),
    editorSource.indexOf("applyGlobalDisplayMode", editorSource.indexOf("private applyDisplayMode"))
  );
  const scheduleExpansion = editorSource.match(/private scheduleArticleWindowExpansion\(\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";

  assert.match(applyDisplayMode, /resumeArticleContent[\s\S]*pendingArticleFocusLocation = createReadingLocation/);
  assert.match(applyDisplayMode, /this\.render\(\);[\s\S]*this\.restoreReadingLocation\(mode, location\)/);
  assert.match(scheduleExpansion, /this\.activeReadingRestore/);
});

test("read-only mode keeps the unified theme and reading-style panel editable", async () => {
  const [editorSource, settingsSource, mainSource, modalSource] = await Promise.all([
    loadEditorSources(),
    readFile("src/settings.ts", "utf8"),
    readFile("src/main.ts", "utf8"),
    readFile("src/editor/editor-modals.ts", "utf8")
  ]);
  const editAppearance = editorSource.slice(
    editorSource.indexOf("private editAppearance"),
    editorSource.indexOf("private editTable", editorSource.indexOf("private editAppearance"))
  );
  const mutatePresentation = editorSource.slice(
    editorSource.indexOf("private mutatePresentation"),
    editorSource.indexOf("private mutateWithoutArticleContext", editorSource.indexOf("private mutatePresentation"))
  );

  assert.match(editorSource, /addToolbarButton\("appearance", "palette", "主题与外观", \(\) => this\.editAppearance\(\)\);/);
  assert.doesNotMatch(editAppearance, /ensureEditable\(\)/);
  assert.match(editAppearance, /this\.mutatePresentation\(/);
  assert.match(editAppearance, /this\.document\.articleStyle = readingStyle/);
  assert.match(editAppearance, /this\.document\.articleStyle = undefined/);
  assert.doesNotMatch(mutatePresentation, /ensureEditable\(\)/);
  assert.match(editorSource, /"阅读样式"[\s\S]*文章模式与通读模式共用同一套纸张、字体、目录和末端正文样式/);
  assert.doesNotMatch(editorSource, /data-toolbar-id=['"]article-style|addToolbarButton\("article-style"|private editArticleStyle/);
  assert.doesNotMatch(settingsSource, /\["article-style", "文章样式"\]/);
  assert.match(settingsSource, /"article-style": "appearance"/);
  assert.match(mainSource, /normalizeToolbarItemId\(value\)/);
  assert.doesNotMatch(modalSource, /class ArticleStyleModal|this\.titleEl\.setText\("文章样式"\)/);
});

test("article LaTeX stays rendered until editing and rerenders immediately after blur", async () => {
  const richTextDomSource = await readFile("src/editor/rich-text-dom.ts", "utf8");
  const makeInlineEditable = editorSource.match(/private makeInlineEditable\(element: HTMLElement, node: MindMapNode, placeholder: string, blockId\?: string\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.doesNotMatch(makeInlineEditable, /if \(!this\.readOnly\) renderRichTextRuns\(element,[\s\S]*false\)/);
  assert.match(makeInlineEditable, /element\.addEventListener\("focus"[\s\S]*renderRichTextRuns\(element, original\.richText, original\.text, false\)/);
  assert.match(makeInlineEditable, /element\.addEventListener\("blur"[\s\S]*renderRichTextRuns\(element, original\.richText, original\.text\)/);
  assert.match(makeInlineEditable, /const value = currentValue\(\);[\s\S]*renderRichTextRuns\(element, value\.richText, value\.text\)/);
  assert.match(richTextDomSource, /container\.contentEditable !== "true"/);
  assert.match(editorSource, /value\.display \? `\$\$\$\{value\.source\}\$\$` : `\$\$\{value\.source\}\$`/);
});

test("missing child navigation is recovered from the parent's indexed submap mount", async () => {
  const [searchSource, mainSource, viewSource, editorSource, bundleSource] = await Promise.all([
    readFile("src/search/global-search.ts", "utf8"),
    readFile("src/main.ts", "utf8"),
    readFile("src/view.ts", "utf8"),
    loadEditorSources(),
    readFile("main.js", "utf8")
  ]);

  const indexedRecovery = searchSource.slice(
    searchSource.indexOf("findParentNavigationForChild(childPath: string)"),
    searchSource.indexOf("async refreshFamily", searchSource.indexOf("findParentNavigationForChild(childPath: string)"))
  );
  assert.match(indexedRecovery, /entry\.submapPath/);
  assert.match(indexedRecovery, /resolveSubmapFile\(entry\.submapPath, parentPath\)\?\.path === normalizedChildPath/);
  assert.match(indexedRecovery, /parentNodeId: mountEntry\.nodeId/);
  assert.match(indexedRecovery, /parentNodeText: mountEntry\.nodeText/);

  const serviceRecovery = mainSource.slice(
    mainSource.indexOf("async recoverSubmapNavigation"),
    mainSource.indexOf("rememberMindMapDocument", mainSource.indexOf("async recoverSubmapNavigation"))
  );
  assert.match(serviceRecovery, /if \(document\.navigation\?\.parentPath\) return \{ \.\.\.document\.navigation \}/);
  assert.match(serviceRecovery, /await this\.searchIndexReady/);
  assert.match(serviceRecovery, /const navigation = this\.searchIndex\.findParentNavigationForChild\(file\.path\)/);
  assert.ok(
    serviceRecovery.indexOf("await this.searchIndexReady") < serviceRecovery.indexOf("findParentNavigationForChild(file.path)"),
    "parent recovery should wait for changed-file index validation before reading the reverse mount relation"
  );

  const viewRecovery = viewSource.slice(
    viewSource.indexOf("private async recoverMissingSubmapNavigation"),
    viewSource.indexOf("clear(): void", viewSource.indexOf("private async recoverMissingSubmapNavigation"))
  );
  assert.match(viewSource, /!this\.document\.navigation\?\.parentPath[\s\S]*recoverMissingSubmapNavigation\(this\.file, this\.document\)/);
  assert.match(viewRecovery, /this\.document\.navigation = \{ \.\.\.navigation \}/);
  assert.match(viewRecovery, /invalidateMindMapCaches\(file\.path\)/);
  assert.match(viewRecovery, /applyRecoveredNavigation\(navigation\)/);
  assert.match(viewRecovery, /scheduleArticleContextRefresh\(0\)/);

  const editorRecovery = editorSource.slice(
    editorSource.indexOf("applyRecoveredNavigation(navigation:"),
    editorSource.indexOf("setOptions(options:", editorSource.indexOf("applyRecoveredNavigation(navigation:"))
  );
  assert.match(editorRecovery, /this\.document\.navigation = \{ \.\.\.navigation \}/);
  assert.match(editorRecovery, /this\.renderNavigation\(\)/);
  assert.doesNotMatch(editorRecovery, /callbacks\.onChange|history\.|this\.render\(\)/);

  assert.match(bundleSource, /findParentNavigationForChild\(childPath\)/);
  assert.match(bundleSource, /async recoverMissingSubmapNavigation\(file, document2\)/);
  assert.match(bundleSource, /async recoverSubmapNavigation\(file, document2\)/);
  assert.match(bundleSource, /applyRecoveredNavigation\(navigation\)/);
  const bundleRecovery = bundleSource.slice(
    bundleSource.indexOf("async recoverSubmapNavigation(file, document2)"),
    bundleSource.indexOf("rememberMindMapDocument(file, document2)", bundleSource.indexOf("async recoverSubmapNavigation(file, document2)"))
  );
  assert.ok(bundleRecovery.indexOf("await this.searchIndexReady") < bundleRecovery.indexOf("findParentNavigationForChild(file.path)"));
});

test("read-only keyboard handling is isolated from the main keydown dispatcher", () => {
  const readOnlyHandler = editorSource.match(/private handleReadOnlyKeydown\(event: KeyboardEvent, mod: boolean, key: string\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  const keydown = editorSource.match(/private handleKeydown\(event: KeyboardEvent\): void \{[\s\S]*?\n  \}/)?.[0] ?? "";
  assert.match(keydown, /if \(this\.readOnly\) \{\s*this\.handleReadOnlyKeydown\(event, mod, key\);\s*return;\s*\}/);
  assert.match(readOnlyHandler, /if \(mod && key === "c"\)/);
  assert.match(readOnlyHandler, /switch \(key\)/);
  assert.match(readOnlyHandler, /case "arrowleft":[\s\S]*this\.navigateSelection\("parent"\)/);
  assert.match(readOnlyHandler, /case "arrowright":[\s\S]*this\.navigateSelection\("child"\)/);
  assert.match(readOnlyHandler, /case "arrowup":[\s\S]*this\.navigateSelection\("previous"\)/);
  assert.match(readOnlyHandler, /case "arrowdown":[\s\S]*this\.navigateSelection\("next"\)/);
  assert.doesNotMatch(keydown, /const direction = key === "arrowleft"/);
});

test("article scroller disables native scroll anchoring so lazy-load compensation stays exact", () => {
  assert.match(stylesSource, /\.mms-article-view \{\s*overflow-anchor: none;/);
});

test("directory page ships extra toc themes with grouped card layouts", () => {
  assert.doesNotMatch(articleRendererSource, /tocStyle === "index"/, "the spine-index rail layout must stay removed");
  assert.match(articleRendererSource, /tocStyle === "magazine" \|\| tocStyle === "glass"/, "magazine and glass themes must group chapters into cards");
  assert.match(articleRendererSource, /mms-article-toc-groups/);
  assert.match(articleRendererSource, /dataset\.chapterIndex/);
  for (const value of ["magazine", "glass", "aurora", "ink", "sunset"]) {
    assert.match(stylesSource, new RegExp(`toc-${value}`), `css must style toc-${value}`);
  }
  assert.doesNotMatch(stylesSource, /toc-(lines|report|tree|editorial|index|timeline)/, "removed legacy toc styles must not keep css");
  assert.match(stylesSource, /\.mms-article-page\.toc-glass \.mms-article-toc-page > h2 \{[\s\S]*?var\(--mms-article-accent/, "glass theme must follow the theme accent color");
});

