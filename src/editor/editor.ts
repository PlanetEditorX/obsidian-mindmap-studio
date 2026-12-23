/**
 * @file editor.ts
 * @description 编辑器领域的核心交互控制器。
 *
 * 负责四种视图、节点操作、富文本、图片、表格、代码、子导图、拖拽、尺寸、搜索、历史记录、只读锁和图床容灾。
 */

import { App, Menu, Notice, setIcon } from "obsidian";
import {
  buildNodeTreeIndex,
  cloneDocument,
  cloneJson,
  cloneNodeWithFreshIds,
  childrenToTable,
  createNode,
  createMindMapQuestion,
  documentToMarkdown,
  extractFirstWikiLink,
  findAncestors,
  flattenNodes,
  someNode,
  indexedAncestors,
  indexedHasAncestor,
  indexedHasAnyAncestor,
  createManualImageRemoteSource,
  clearImageSourceDefault,
  imageSourceCandidates,
  removeImageSourceCandidate,
  setImageSourceDefault,
  mergeAppearance,
  nodeSearchText,
  newId,
  nodeContentBlocks,
  nodePlainText,
  nodePrimaryText,
  normalizeMarkdownRichText,
  moveNodeContentBlock,
  replaceNodeContentBlocks,
  syncNodeContentFields,
  syncMindMapQuestionFields,
  parseMarkdownTable,
  richTextCharacterStyles,
  applyRichTextStyleRange,
  applyImageUploadPatches,
  type DisplayMode,
  type MindMapAppearance,
  type MindMapDocument,
  type MindMapContentBlock,
  type MindMapFileContentBlock,
  type MindMapImageContentBlock,
  type MindMapImageUploadPatch,
  type MindMapNavigation,
  type MindMapTable,
  type MindMapCodeBlock,
  type MindMapNode,
  type MindMapTextContentBlock,
  type MindMapTextStyle,
  type NodeDropPosition,
  type NodeTreeIndex,
  moveNodeRelative
} from "../core/model";
import { relinkDocumentImages } from "../core/image-relink";
import { buildBranchColorMap, computeLayout, documentToSvg, edgePath, edgeWidthForDepth, roundedElbowEdgePath, type LayoutResult } from "../render/layout";
import { buildHierarchyFocusOrder, prioritizeSpatialRenderItems } from "../render/incremental-render";
import { buildCodeLineNumberText, countCodeLines } from "../render/code-block";
import { CodeEditModal, TableEditModal } from "./content-modals";
import { parseQuestionEnrichment, parseRecognizedQuestion, QuestionEditModal } from "./question-modal";
import { createQuestionPracticeState, renderQuestionPracticeMode } from "./question-practice-mode";
import { normalizeToolbarItemOrder, type ToolbarItemId } from "../settings";
import { articleTocDepth, buildArticleNodeInfo, DISPLAY_MODE_ICONS, DISPLAY_MODE_LABELS, readingAnchorPart, resolveArticleContextProgressPercent, resolveArticleTocMaxDepth, type ArticleContextProgress, type ArticleTocEntry } from "../article/modes";
import { resolveArticleStyle } from "../article/article-style";
import { resolveArticleEntryReadOnly, resolveParentReturnIntent } from "../article/display-mode";
import { ARTICLE_RENDER_CACHE_HIT_WINDOW_BYTES } from "../article/render-window";
import {
  chooseArticleLandingRefreshLocation,
  chooseArticleTransitionLocation,
  createReadingLocation,
  normalizeReadingLocation,
  resolveReadingLocation,
  sameReadingLocation,
  viewportAnchorRatio,
  type ReadingLocation,
  type ResolvedReadingLocation
} from "../article/reading-location";
import type { ArticleContextChangeImpact, MindMapEditorCallbacks, MindMapEditorOptions } from "./editor-types";
import { readRichTextEditor, renderInlineMarkdown, renderRichTextRuns } from "./rich-text-dom";
import {
  chooseImageHosts,
  FormulaEditModal,
  ImagePreviewModal,
  ImportExportModal,
  OutlineModal,
  type ImagePreviewSourceActions,
  type ImagePreviewSourceChange
} from "./editor-modals";
import { NodeEditModal } from "./node-edit-modal";
import { AppearanceModal } from "./appearance-modal";
import { ViewportController, type TouchGestureState } from "./viewport-controller";
import { renderMindMapNode as renderMindMapNodeInto, type MindMapNodeRendererContext } from "./mind-map-node-renderer";
import { parseClipboardContentBlocks, parseClipboardHtml, parseClipboardImageUrl, parseClipboardNodes } from "./clipboard-import";
import { selectImageFile, selectAnyFile, uploadCurrentNodeImage } from "./node-image-actions";
import { canMoveNodes, resolveDropPosition } from "./drag-drop";
import { DocumentHistory } from "./history-manager";
import { renderOutlineMode } from "./outline-renderer";
import { loadImageWithFallback } from "./image-failure-view";
import {
  renderArticleMode,
  renderArticleNodeContent,
  type ArticleRenderController
} from "./article-renderer";
import { appendChild, deletionSelectionFallback, deleteNodes, insertSiblingAfter, isNodeEmpty, removeEmptyNodes, setAllBranchesCollapsed, topLevelSelectedNodeIds } from "./node-actions";
import { attachSelectionFormatToolbar, type SelectionFormatToolbarHandle } from "./selection-format-toolbar";
import { selectionClassDelta } from "./selection-class-delta";
import {
  applyAiMarkdownEdit,
  applyLocalTextReplace,
  previewAiMarkdownEdit,
  previewLocalTextReplace,
  type AiEditPreview,
  type LocalReplacePreview
} from "../ai/edit";
import {
  applyImageTextReplacements,
  collectRecognizableImages,
  previewImageTextReplacement,
  type ImageRecognitionItemResult,
  type ImageTextReplacementPreview
} from "../vision/recognition";
import { ImageRecognitionPreviewModal } from "../vision/modal";
export type { MindMapEditorCallbacks, MindMapEditorOptions } from "./editor-types";

/**
 * NodeEditValues 的结构化数据约定。字段会在模块边界传递，用于保持类型安全和版本兼容。
 */
interface ScreenshotInsertionTarget {
  nodeId: string;
  afterBlockId?: string;
}

/** Visual grouping used to keep related toolbar actions together after filtering. */
/** 已缓存修订序列化的抽样校验间隔（毫秒），避免大型导图频繁承担全量序列化成本。 */
const SNAPSHOT_CACHE_ASSERTION_INTERVAL_MS = 10_000;
/**
 * 行内输入的宿主通知防抖间隔（毫秒）。
 *
 * 每次按键都会同步写回模型，但宿主通知需要整份文档的深拷贝与序列化；逐键通知会让打字成本
 * 与文档体积成正比。这里只合并宿主通知：模型、撤销快照和界面刷新保持同步。
 */
const INLINE_CONTENT_NOTIFY_DELAY_MS = 180;
/** 连续输入时的最长通知等待（毫秒），保证长时间不间断打字也会定期把状态交给宿主保存。 */
const INLINE_CONTENT_NOTIFY_MAX_WAIT_MS = 1_000;

const TOOLBAR_GROUPS: Readonly<Record<ToolbarItemId, string>> = {
  lock: "access",
  undo: "history",
  redo: "history",
  "add-child": "structure",
  "add-sibling": "structure",
  edit: "structure",
  duplicate: "structure",
  delete: "structure",
  collapse: "canvas",
  "collapse-all": "canvas",
  fit: "canvas",
  layout: "canvas",
  table: "content",
  code: "content",
  image: "content",
  screenshot: "capture",
  "screenshot-recognize": "capture",
  question: "content",
  submap: "content",
  search: "discover",
  "global-search": "discover",
  ai: "discover",
  appearance: "view",
  "article-landing": "view",
  markdown: "view",
  "import-export": "transfer"
};





/** Shared tree-derived facts used by one toolbar availability refresh. */
interface ToolbarAvailabilityContext {
  selected: MindMapNode | null;
  selectedNonRootCount: number;
  hasCollapsibleNodes: boolean;
  canEdit: boolean;
}



/** 文章编辑工具栏发起的点击选点移动；块移动与整节点移动必须保持独立状态。 */
type ArticleClickMove =
  | { kind: "block"; sourceNodeId: string; blockId: string }
  | { kind: "node"; sourceNodeId: string };





/**
 * MindMapEditor 的主要实现类。负责封装相关状态、生命周期和对外操作，避免调用方直接操作内部数据结构。
 */
export class MindMapEditor {
  private readonly app: App;
  private readonly host: HTMLElement;
  private readonly callbacks: MindMapEditorCallbacks;
  private options: MindMapEditorOptions;
  private rootEl!: HTMLDivElement;
  private toolbarEl!: HTMLDivElement;
  private navigationBarEl!: HTMLDivElement;
  private canvasBreadcrumbEl!: HTMLDivElement;
  private viewportEl!: HTMLDivElement;
  private outlineEl!: HTMLDivElement;
  private articleEl!: HTMLDivElement;
  private questionPracticeEl!: HTMLDivElement;
  private pageTransitionEl!: HTMLDivElement;
  private pageTransitionIconEl!: HTMLDivElement;
  private pageTransitionTitleEl!: HTMLDivElement;
  private pageTransitionDescriptionEl!: HTMLDivElement;
  private sceneEl!: HTMLDivElement;
  private nodesLayerEl!: HTMLDivElement;
  /** Direct lookup for mounted mind-map nodes so hot paths never rescan the whole node layer. */
  private readonly mindMapNodeElements = new Map<string, HTMLElement>();
  private edgesSvg!: SVGSVGElement;
  private statusEl!: HTMLSpanElement;
  private zoomStatusEl!: HTMLInputElement;
  private zoomControlEl!: HTMLDivElement;
  private lockButton!: HTMLButtonElement;
  private articleLandingButton!: HTMLButtonElement;
  private aiButton!: HTMLButtonElement;
  private readonly modeButtons = new Map<DisplayMode, HTMLButtonElement>();
  private readonly editControls: HTMLElement[] = [];
  private document: MindMapDocument;
  /** Rebuilt once per full render so repeated node/parent lookups avoid whole-tree DFS scans. */
  private nodeTreeIndex: NodeTreeIndex | null = null;
  /** 结构性修改后置真；下一次索引读取重建，`render()` 重建后复位。 */
  private nodeTreeIndexStale = false;
  /** 下一次允许执行修订序列化抽样校验的时间戳。 */
  private snapshotAssertionDueAt = 0;
  private layout: LayoutResult;
  private selectedId: string;
  /** 记忆的最近聚焦节点 id；空白画布拖拽取消选中后仍保留，用作非导图模式切换的初始落点。 */
  private focusAnchorNodeId = "";
  private readonly selectedIds = new Set<string>();
  /** Selection state last synchronized to DOM classes; invalidated when non-canvas views rebuild their DOM. */
  private readonly appliedSelectionIds = new Set<string>();
  private selectionClassSyncValid = false;
  /** 仅由右键上下文设置；普通选择不会改变 AI 默认范围。 */
  private aiScopeNodeId: string | null = null;
  private readonly viewportController = new ViewportController();
  private nodeRendererContext: MindMapNodeRendererContext | null = null;

  private get zoom(): number { return this.viewportController.zoom; }
  private set zoom(value: number) { this.viewportController.zoom = value; }
  private get panX(): number { return this.viewportController.panX; }
  private set panX(value: number) { this.viewportController.panX = value; }
  private get panY(): number { return this.viewportController.panY; }
  private set panY(value: number) { this.viewportController.panY = value; }
  private get touchGesture(): TouchGestureState | null { return this.viewportController.touchGesture; }
  private set touchGesture(value: TouchGestureState | null) { this.viewportController.touchGesture = value; }
  private get touchPointers(): Map<number, { x: number; y: number }> { return this.viewportController.touchPointers; }
  private get viewportAnimationFrame(): number | null { return this.viewportController.viewportAnimationFrame; }
  private set viewportAnimationFrame(value: number | null) { this.viewportController.viewportAnimationFrame = value; }
  private get mindMapViewportInitialized(): boolean { return this.viewportController.mindMapViewportInitialized; }
  private set mindMapViewportInitialized(value: boolean) { this.viewportController.mindMapViewportInitialized = value; }
  private readonly history: DocumentHistory;
  /** Serialized current revision reused as the next pre-mutation undo snapshot until unnotified state changes invalidate it. */
  private documentSnapshotJson: string | null = null;
  private draggingId: string | null = null;
  private draggingContentBlock: { nodeId: string; blockId: string } | null = null;
  private dragDropPosition: NodeDropPosition | null = null;
  private dropPreviewEl: HTMLElement | null = null;
  private panning = false;
  private panStart = { x: 0, y: 0, panX: 0, panY: 0 };
  private cleanupCallbacks: Array<() => void> = [];
  private resizeObserver: ResizeObserver | null = null;
  /** Last observed outer dimensions for each rendered mind-map node. */
  private readonly observedMindMapNodeSizes = new Map<string, { width: number; height: number }>();
  private measuredLayoutFrame: number | null = null;
  private incrementalRenderFrame: number | null = null;
  private incrementalRenderToken = 0;
  private mindMapRenderPending = false;
  private pendingMindMapLayoutAnimation = false;
  private allNodesCollapseToggleTimer: number | null = null;
  /** Active viewport interpolation used by fit-to-view and semantic centering. */
  private branchClipboard: MindMapNode[] | null = null;
  private searchQuery = "";
  private lastRichTextColor = "#ef4444";
  private currentMode: DisplayMode;
  private readOnly: boolean;
  private readonly imageLoadTimers = new Set<number>();
  private inlineEditingId: string | null = null;
  /** 待发送的行内内容变更通知；模型已是最新，只延迟宿主通知与深拷贝。 */
  private inlineContentNotifyTimer: number | null = null;
  private inlineContentNotifyFirstScheduledAt = 0;
  private activeArticleBlock: { nodeId: string; blockId: string } | null = null;
  private pendingArticleClickMove: ArticleClickMove | null = null;
  private readingLocationTimer: number | null = null;
  private readingCaptureTimer: number | null = null;
  private readingCaptureReleaseTimer: number | null = null;
  private readingCaptureBlocked = false;
  private lastReadingLocation: ReadingLocation | null = null;
  private pendingLocationNavigationKey: string | null = null;
  /**
   * 文件刚打开、文章族上下文尚未加载时的首次位置恢复授权。
   * 初次挂载读到的持久化位置键可能不完整（族首键要等族上下文加载后才出现），
   * 首次族上下文刷新需要用记忆位置优先于“当前渲染位置”（骨架/标题），
   * 否则重开文件会永远停在文档标题而不是上次阅读位置。
   * 用户一旦滚动接管或完成一次恢复尝试即失效。
   */
  private initialReadingLocationRestorePending = false;
  /** Latest-wins semantic scroll transaction; stale retries must never move a newer target. */
  private readingRestoreToken = 0;
  private readingRestoreTimer: number | null = null;
  private readingRestoreDeadlineTimer: number | null = null;
  private readingRestoreFrame: number | null = null;
  private readingRestoreObserver: ResizeObserver | null = null;
  private activeReadingRestore: {
    token: number;
    mode: DisplayMode;
    location: ReadingLocation;
    resolved: ResolvedReadingLocation;
  } | null = null;
  private readOnlyPersistTimer: number | null = null;
  private articleMiniMapEl: HTMLElement | null = null;
  private articleMiniMapTooltipEl: HTMLElement | null = null;
  private articleMiniMapHideTimer: number | null = null;
  private articleMiniMapCleanup: (() => void) | null = null;
  private readonly collapsedArticleSectionIds = new Set<string>();
  private articleScrollButtonCleanup: (() => void) | null = null;
  private articleRenderController: ArticleRenderController | null = null;
  private pendingArticleFocusLocation: ReadingLocation | null = null;
  /**
   * 新建节点（Tab/Enter 与文章快捷键）待聚焦标记。文章渲染会用旧语义位置恢复视口并重设
   * `selectedId`，把刚创建节点的选择与焦点一起抢走；该标记让本次渲染把恢复目标换成新节点，
   * 由 `renderWindow` 消费一次后清除。
   */
  private pendingStructureFocusNodeId: string | null = null;
  /**
   * 文章族内容刷新会先渲染骨架并清空正文，滚动位置与节点 DOM 一并丢失。刷新前把当前
   * 语义位置暂存在这里，供骨架之后的那次真实渲染恢复，避免内容变更后视口跳到别处。
   */
  private pendingArticleRebuildLocation: ReadingLocation | null = null;
  /** Parent/home return target used only to reveal the matching directory row, never to open article content. */
  private pendingArticleDirectoryFocusNodeId: string | null = null;
  /** Two-frame paint gate used only when an article needs an entry transition. */
  private articleInitialRenderFrame: number | null = null;
  private articleInitialRenderToken = 0;
  /**
   * 文章窗口重建后的像素恢复目标。warmup 尚未完成时持续钉住该值，避免分帧向前补载
   * 把视口继续向下推；只有全部窗口补载结束并连续两帧稳定后才释放。
   */
  private pendingArticlePixelRestoreTop: number | null = null;
  /**
   * 本次渲染已应用的语义锚点。窗口分帧向前补载结束后用它再校正一次：切片阶段节点上方
   * 只渲染了部分正文，按该偏移算出的落点会随补载漂移，必须在 DOM 定型后重新锚定。
   */
  private pendingArticleAnchorLocation: ReadingLocation | null = null;
  /** 语义锚点的逐帧保持：补载与前文异步排版（图片、公式）都会推动锚点，稳定前一直钉住。 */
  private articleAnchorHoldFrame: number | null = null;
  /** 像素恢复期间的 capture 阶段 scroll guard：压制 warmup 与其它程序性滚动造成的偏移。 */
  private articlePixelRestoreGuard: (() => void) | null = null;
  /** warmup 完成后的两帧稳定检查；用户接管滚动或新渲染会立即取消。 */
  private articlePixelRestoreSettleFrame: number | null = null;
  private articleWindowExpansionFrame: number | null = null;
  /** Background hydration frame that grows article DOM without requiring a user scroll. */
  private articleWindowWarmupFrame: number | null = null;
  private articleWindowWarmupToken = 0;
  private articleContextLoadingProgress: ArticleContextProgress | null = null;
  private articleContextLoadingEl: HTMLElement | null = null;
  private articleContextLoadingHideTimer: number | null = null;
  private readonly questionPracticeState = createQuestionPracticeState();
  private pageTransitionToken = 0;
  private pageTransitionHideTimer: number | null = null;
  private pageEnterTimer: number | null = null;

  /**
   * 创建 MindMapEditor 实例，保存依赖和初始状态；实际 DOM 构建通常在 onOpen() 或后续渲染流程中完成。
   *
   * @param app Obsidian 应用实例，用于访问仓库、工作区和 UI 服务。
   * @param host 当前图床配置或图床选择项。
   * @param document 要处理的思维导图文档。
   * @param callbacks 编辑器向视图层发送事件的一组回调。
   * @param options 控制当前操作行为的可选配置。
   */
  constructor(app: App, host: HTMLElement, document: MindMapDocument, callbacks: MindMapEditorCallbacks, options: MindMapEditorOptions) {
    this.app = app;
    this.host = host;
    this.callbacks = callbacks;
    this.options = options;
    this.history = new DocumentHistory(() => this.options.historyLimit);
    this.document = cloneDocument(document);
    this.documentSnapshotJson = null;
    this.currentMode = this.resolveMode(options.defaultViewMode);
    const documentReadOnly = this.document.view?.readOnly === true;
    this.readOnly = this.currentMode === "article"
      ? resolveArticleEntryReadOnly(this.options.articleEntryLockMode, documentReadOnly, this.options.articleLastReadOnly)
      : this.currentMode === "reading" || this.currentMode === "question-bank"
        ? true
        : documentReadOnly;
    this.lastReadingLocation = options.readingLocation;
    this.initialReadingLocationRestorePending = this.currentMode !== "mindmap";
    const restoredLocation = this.resolveStoredLocation();
    this.selectedId = restoredLocation?.filePath === options.currentFilePath
      ? restoredLocation.nodeId
      : this.document.root.id;
    // renderMindMap() computes the current layout when the canvas is actually needed.
    // Avoid a redundant synchronous whole-tree layout before article/outline/reading can paint.
    this.layout = { nodes: [], byId: new Map(), minX: 0, maxX: 0, minY: 0, maxY: 0 };
    this.buildUi();
    this.rootEl.addClass("mmc-shift-resize");
    this.render();
    this.playPageEnterTransition();
    this.restoreReadingLocation(this.currentMode, this.lastReadingLocation);
    this.initializeMindMapViewport(50);
  }

  /** Updates the non-blocking lower-right parsing indicator used by article and continuous-reading mode. */
  setArticleContextLoadingProgress(progress: ArticleContextProgress | null): void {
    this.articleContextLoadingProgress = progress
      ? { ...progress, percent: Math.max(0, Math.min(100, Math.round(progress.percent))) }
      : null;
    if (this.articleContextLoadingHideTimer !== null) {
      window.clearTimeout(this.articleContextLoadingHideTimer);
      this.articleContextLoadingHideTimer = null;
    }
    this.renderArticleContextLoadingProgress();
    if (this.articleContextLoadingProgress?.percent === 100) {
      this.articleContextLoadingHideTimer = window.setTimeout(() => {
        this.articleContextLoadingHideTimer = null;
        this.articleContextLoadingProgress = null;
        this.renderArticleContextLoadingProgress();
      }, 640);
    }
  }

  /**
   * 根据当前显示模式与文章族解析状态，挂载、更新或移除右下角加载进度浮层。
   * 该浮层仅提供只读反馈，不参与正文首帧门、滚动恢复或文档持久化。
   */
  private renderArticleContextLoadingProgress(): void {
    if (!this.rootEl) return;
    const visibleMode = this.options.showArticleContextProgress === true
      && (this.currentMode === "article" || this.currentMode === "reading");
    const progress = this.articleContextLoadingProgress;
    if (!visibleMode || !progress) {
      this.articleContextLoadingEl?.remove();
      this.articleContextLoadingEl = null;
      return;
    }
    const shell = this.articleContextLoadingEl ?? this.rootEl.createDiv({
      cls: "mms-article-context-progress",
      attr: { role: "status", "aria-live": "polite" }
    });
    this.articleContextLoadingEl = shell;
    const fill = shell.querySelector<HTMLElement>(".mms-article-context-progress-fill")
      ?? shell.createDiv({ cls: "mms-article-context-progress-fill" });
    const label = shell.querySelector<HTMLElement>(".mms-article-context-progress-label")
      ?? shell.createDiv({ cls: "mms-article-context-progress-label" });
    const detail = shell.querySelector<HTMLElement>(".mms-article-context-progress-detail")
      ?? shell.createDiv({ cls: "mms-article-context-progress-detail" });
    const value = `${progress.percent}%`;
    const boundedPercent = resolveArticleContextProgressPercent(progress.processed, progress.total, 0, 100);
    fill.style.setProperty("--mms-article-context-progress", `${Math.max(progress.percent, boundedPercent)}%`);
    label.setText(`加载进度 ${value}`);
    detail.setText(progress.message);
    shell.toggleClass("is-complete", progress.percent === 100);
    shell.dataset.phase = progress.phase;
    shell.dataset.progress = value;
  }
  /**
   * 执行“destroy”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   */
  destroy(): void {
    this.clearImageLoadTimers();
    // 宿主会在调用 destroy 前重新赋值视图文档，这里丢弃未发送的行内通知，
    // 避免把即将被替换的旧文档回写出去。
    this.cancelInlineContentNotify();
    this.rememberCurrentLocation(this.currentMode, true);
    if (this.readingLocationTimer !== null) window.clearTimeout(this.readingLocationTimer);
    if (this.readingCaptureTimer !== null) window.clearTimeout(this.readingCaptureTimer);
    if (this.readingCaptureReleaseTimer !== null) window.clearTimeout(this.readingCaptureReleaseTimer);
    if (this.readOnlyPersistTimer !== null) window.clearTimeout(this.readOnlyPersistTimer);
    if (this.articleContextLoadingHideTimer !== null) window.clearTimeout(this.articleContextLoadingHideTimer);
    this.articleContextLoadingHideTimer = null;
    this.articleContextLoadingEl?.remove();
    this.articleContextLoadingEl = null;
    this.articleContextLoadingProgress = null;
    this.cancelReadingLocationRestore();
    this.clearArticleMiniMap();
    this.articleScrollButtonCleanup?.();
    this.cancelArticleInitialRender();
    this.cancelArticleWindowExpansion();
    this.articleRenderController = null;
    this.pendingArticleFocusLocation = null;
    this.pendingArticleDirectoryFocusNodeId = null;
    this.cleanupCallbacks.forEach((callback) => callback());
    this.cleanupCallbacks = [];
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.measuredLayoutFrame !== null) window.cancelAnimationFrame(this.measuredLayoutFrame);
    this.measuredLayoutFrame = null;
    this.cancelIncrementalRender();
    if (this.allNodesCollapseToggleTimer !== null) window.clearTimeout(this.allNodesCollapseToggleTimer);
    this.allNodesCollapseToggleTimer = null;
    if (this.viewportAnimationFrame !== null) window.cancelAnimationFrame(this.viewportAnimationFrame);
    this.viewportAnimationFrame = null;
    if (this.pageTransitionHideTimer !== null) window.clearTimeout(this.pageTransitionHideTimer);
    if (this.pageEnterTimer !== null) window.clearTimeout(this.pageEnterTimer);
    this.pageTransitionHideTimer = null;
    this.pageEnterTimer = null;
    this.mindMapNodeElements.clear();
    this.host.empty();
  }

  /**
   * 更新并应用document，并保持模型、界面和持久化状态的一致性。
   *
   * @param document 要处理的思维导图文档。
   * @param resetHistory 该参数用于 set document 流程中的输入或控制。
   */
  setDocument(document: MindMapDocument, resetHistory = true, options?: MindMapEditorOptions): void {
    const previousFilePath = this.options.currentFilePath;
    const nextFilePath = options?.currentFilePath ?? previousFilePath;
    const fileChanged = previousFilePath !== nextFilePath;
    if (fileChanged) {
      this.cancelReadingLocationRestore();
      this.cancelArticleInitialRender();
      this.cancelArticleWindowExpansion();
      this.pendingArticleFocusLocation = null;
      this.pendingArticleDirectoryFocusNodeId = null;
      this.pendingLocationNavigationKey = null;
      if (this.readingLocationTimer !== null) window.clearTimeout(this.readingLocationTimer);
      if (this.readingCaptureTimer !== null) window.clearTimeout(this.readingCaptureTimer);
      this.readingLocationTimer = null;
      this.readingCaptureTimer = null;
    }
    if (options) this.options = options;
    if (fileChanged) this.lastReadingLocation = this.options.readingLocation;
    this.callbacks.onDebugLog("view", "editor-set-document", { previousFilePath, nextFilePath, fileChanged, resetHistory, readingLocationNodeId: this.lastReadingLocation?.nodeIds[0] });
    this.cancelInlineContentNotify();
    this.document = cloneDocument(document);
    this.documentSnapshotJson = null;
    this.currentMode = this.resolveMode(this.options.defaultViewMode);
    const documentReadOnly = this.document.view?.readOnly === true;
    this.readOnly = this.currentMode === "article"
      ? resolveArticleEntryReadOnly(this.options.articleEntryLockMode, documentReadOnly, this.options.articleLastReadOnly)
      : this.currentMode === "reading" || this.currentMode === "question-bank"
        ? true
        : documentReadOnly;
    const restored = this.resolveStoredLocation();
    this.selectedId = restored?.filePath === this.options.currentFilePath ? restored.nodeId : this.document.root.id;
    this.focusAnchorNodeId = this.selectedId;
    if (fileChanged) this.initialReadingLocationRestorePending = this.currentMode !== "mindmap";
    if (resetHistory) {
      this.history.reset();
    }
    this.render();
    if (fileChanged) this.playPageEnterTransition();
    this.restoreReadingLocation(this.currentMode, this.lastReadingLocation);
    this.initializeMindMapViewport(20);
  }

  /**
   * 把视图层从父节点 `submap.path` 反查出的父级导航应用到当前运行态。
   * 这里只刷新导航控件，不进入撤销历史、不触发保存，也不重绘画布节点。
   *
   * @param navigation 已验证的父级导航元数据。
   */
  applyRecoveredNavigation(navigation: MindMapNavigation): void {
    if (this.document.navigation?.parentPath || !navigation.parentPath) return;
    this.document.navigation = { ...navigation };
    this.invalidateDocumentSnapshotJson();
    this.renderNavigation();
  }

  /**
   * 更新编辑器运行参数。文章族上下文或持久化阅读位置在异步加载完成后变化时，
   * 会重新解析节点并恢复到同一语义位置，而不是恢复旧的像素滚动值。
   *
   * @param options 待应用的编辑器运行参数。
   * @param articleContextOnly 是否仅由异步文章族上下文刷新触发。
   */
  setOptions(options: MindMapEditorOptions, articleContextOnly = false): void {
    const previousOptions = this.options;
    // setOptions() 会重建文章 DOM。先从旧 DOM 捕获位置，避免异步文章上下文
    // 刷新（例如保存表格后）把滚动容器因 empty() 而回退到页面顶部。
    const activeRestoreLocation = this.activeReadingRestore?.mode === this.currentMode
      ? this.activeReadingRestore.location
      : null;
    const renderedLocation = this.currentMode === "mindmap"
      ? null
      : activeRestoreLocation ?? this.captureCurrentLocation(this.currentMode) ?? this.lastReadingLocation;
    const preferredCurrentNodeId = options.preferredCurrentNodeId
      && this.nodeById(options.preferredCurrentNodeId)
      ? options.preferredCurrentNodeId
      : this.nodeById(this.selectedId)?.id ?? this.document.root.id;
    const preferredCurrentLocation = options.preferCurrentFileLocation
      ? createReadingLocation(
        this.readingLocationSections(options),
        options.currentFilePath,
        preferredCurrentNodeId,
        0,
        this.currentMode === "mindmap" ? 0.5 : 0.35
      )
      : null;
    const modesChanged = JSON.stringify(previousOptions.visibleModes) !== JSON.stringify(options.visibleModes);
    const toolbarChanged = JSON.stringify(previousOptions.visibleToolbarItems) !== JSON.stringify(options.visibleToolbarItems)
      || JSON.stringify(previousOptions.toolbarItemOrder) !== JSON.stringify(options.toolbarItemOrder)
      || previousOptions.questionNodesEnabled !== options.questionNodesEnabled;
    const globalModeChanged = previousOptions.defaultViewMode !== options.defaultViewMode;
    const articleContextPresentationChanged = previousOptions.articleContextReady !== options.articleContextReady
      || previousOptions.articleBaseDepth !== options.articleBaseDepth
      || previousOptions.showArticleToc !== options.showArticleToc
      || JSON.stringify(previousOptions.articleTocEntries) !== JSON.stringify(options.articleTocEntries)
      || JSON.stringify(previousOptions.articleNavigation) !== JSON.stringify(options.articleNavigation);
    const readingFamilyChanged = previousOptions.readingHomePath !== options.readingHomePath;
    if (readingFamilyChanged) {
      // A delayed write captures the home path from this.options at execution time. Flush it
      // against the previous family before replacing options, otherwise one tab can store the
      // previous book's position under the newly opened book.
      if (this.readingCaptureTimer !== null) {
        window.clearTimeout(this.readingCaptureTimer);
        this.readingCaptureTimer = null;
      }
      if (this.readingLocationTimer !== null) {
        window.clearTimeout(this.readingLocationTimer);
        this.readingLocationTimer = null;
        if (previousOptions.readingHomePath && this.lastReadingLocation) {
          void this.callbacks.onReadingLocationChange(previousOptions.readingHomePath, this.lastReadingLocation);
        }
      }
      this.pendingLocationNavigationKey = null;
      this.lastReadingLocation = preferredCurrentLocation ?? options.readingLocation;
    } else if (preferredCurrentLocation) {
      this.lastReadingLocation = preferredCurrentLocation;
    } else if (this.readingLocationTimer === null
      && !sameReadingLocation(this.lastReadingLocation, options.readingLocation)) {
      // Do not replace a locally captured, not-yet-written scroll position with stale options.
      this.lastReadingLocation = options.readingLocation;
    }
    this.options = options;
    if (preferredCurrentLocation) this.rememberLocation(preferredCurrentLocation, true);
    const resolved = this.resolveMode(globalModeChanged ? options.defaultViewMode : this.currentMode);
    const previousMode = this.currentMode;
    const modeChanged = resolved !== previousMode;
    if (modeChanged) {
      this.rememberCurrentLocation(previousMode, true);
      if (previousMode === "mindmap") this.persistMindMapViewportState();
      // A writable article explicitly opened from continuous reading must stay
      // writable when another view broadcasts the same global article mode.
      const preserveReadingEdit = previousMode === "reading" && resolved === "article" && !this.readOnly;
      this.currentMode = resolved;
      this.readOnly = resolved === "article"
        ? resolveArticleEntryReadOnly(
          this.options.articleEntryLockMode,
          preserveReadingEdit ? false : this.readOnly,
          this.options.articleLastReadOnly
        )
        : resolved === "reading" || resolved === "question-bank"
          ? true
        : previousMode === "article" || previousMode === "reading" || previousMode === "question-bank"
          ? this.document.view?.readOnly === true
          : this.readOnly;
    }
    if (modesChanged || toolbarChanged) {
      this.cleanupCallbacks.forEach((callback) => callback());
      this.cleanupCallbacks = [];
      this.resizeObserver?.disconnect();
      this.resizeObserver = null;
      this.modeButtons.clear();
      this.editControls.splice(0);
      this.buildUi();
    }
    // A delayed context refresh usually changes only the cross-file reading snapshot.
    // The current document DOM already reflects local edits, so do not rebuild it unless
    // article numbering/directory/navigation metadata changed or continuous reading is visible.
    if (articleContextOnly && !modeChanged && !modesChanged && !toolbarChanged
      && this.currentMode !== "reading"
      && (this.currentMode !== "article" || !articleContextPresentationChanged)) return;
    // Article-context refreshes can update reading locations while a node is being typed.
    // Keep the live contenteditable DOM intact unless the visible mode or toolbar actually changes.
    if (this.inlineEditingId && !modesChanged && !toolbarChanged && !globalModeChanged) return;
    this.render();
    // 文章和大纲会在重建 DOM 后恢复可见锚点；切换模式时也需要把语义位置带入目标模式。
    // 导图内的普通 options 刷新不是导航行为，不能按旧阅读位置展开祖先，否则用户刚执行的
    // “收起所有节点”会被延迟的文章上下文刷新部分撤销。
    // A cross-file chapter click or parent return asks the refreshed article context to
    // prefer the node that was explicitly opened in the current physical file. That target
    // must outrank the location captured from the pre-context skeleton and the persisted
    // family reading position; otherwise setOptions() can reopen the previous child map or
    // replace the requested chapter with the document root before the two-frame mount.
    const articleDirectoryActive = this.currentMode === "article"
      && options.showArticleToc
      && options.articleTocEntries.length > 0
      && this.document.view?.articleLandingMode !== "article";
    // 文件刚打开时的首次族上下文刷新：持久化记忆位置（同文件）优先于“当前渲染位置”。
    // 初次挂载渲染的是标题/骨架，若让 rendered 优先，重开文件将永远丢失上次阅读进度。
    // 目录落地页与导图模式不参与；恢复机会一次性消耗，失败也不重试。
    const rememberedInitialLocation = this.initialReadingLocationRestorePending
      && this.currentMode !== "mindmap"
      && !articleDirectoryActive
      && normalizeReadingLocation(this.lastReadingLocation)?.filePath === this.options.currentFilePath
      ? this.lastReadingLocation
      : null;
    if (rememberedInitialLocation) this.initialReadingLocationRestorePending = false;
    const locationToRestore = rememberedInitialLocation
      ? rememberedInitialLocation
      : this.currentMode === "mindmap" && !modeChanged
        ? null
        : chooseArticleLandingRefreshLocation(
          articleDirectoryActive,
          preferredCurrentLocation,
          renderedLocation,
          this.lastReadingLocation
        );
    if (articleDirectoryActive) {
      // A generated directory is a terminal landing page, not a transient article
      // skeleton. Restoring a persisted child-map location here immediately invokes
      // onDisplayModeChange(), reopens the child map and makes "return to directory"
      // appear to fail even though the directory was mounted successfully.
      this.pendingLocationNavigationKey = null;
      this.cancelReadingLocationRestore();
    }
    this.callbacks.onDebugLog("navigation", "set-options-restore-choice", {
      articleContextOnly,
      articleDirectoryActive,
      preferCurrentFileLocation: options.preferCurrentFileLocation,
      requestedPreferredNodeId: options.preferredCurrentNodeId,
      preferredNodeId: preferredCurrentLocation?.nodeIds[0],
      renderedNodeId: renderedLocation?.nodeIds[0],
      rememberedNodeId: this.lastReadingLocation?.nodeIds[0],
      chosenNodeId: locationToRestore?.nodeIds[0],
      chosenFilePath: locationToRestore?.filePath
    });
    const restored = locationToRestore
      ? this.restoreReadingLocation(this.currentMode, locationToRestore)
      : null;
    if (restored?.filePath === this.options.currentFilePath) this.pendingLocationNavigationKey = null;
    if (restored && this.currentMode !== "reading" && restored.filePath !== this.options.currentFilePath) {
      const navigationKey = `${this.currentMode}\u0000${restored.filePath}\u0000${restored.nodeId}`;
      if (this.pendingLocationNavigationKey !== navigationKey) {
        this.pendingLocationNavigationKey = navigationKey;
        const navigationLocation = createReadingLocation(
          this.readingLocationSections(),
          restored.filePath,
          restored.nodeId,
          restored.nodeRatio,
          restored.viewportRatio
        );
        void this.callbacks.onDisplayModeChange(this.currentMode, navigationLocation);
      }
    }
    if (modeChanged && this.currentMode === "mindmap" && !this.lastReadingLocation) {
      if (!this.mindMapViewportInitialized && this.options.autoFitOnOpen) window.setTimeout(() => this.fitToView(), 20);
      else window.setTimeout(() => this.applyTransform(), 20);
    }
  }

  /** Waits until the transition overlay has had a chance to paint before starting expensive work. */
  private waitForTransitionPaint(): Promise<void> {
    return new Promise((resolve) => {
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()));
    });
  }

  /** Displays a blocking, semantic page transition and returns the latest-wins token. */
  private async beginPageTransition(title: string, description: string, icon = "loader-circle"): Promise<number> {
    const token = ++this.pageTransitionToken;
    if (this.pageTransitionHideTimer !== null) window.clearTimeout(this.pageTransitionHideTimer);
    this.pageTransitionHideTimer = null;
    this.pageTransitionTitleEl.setText(title);
    this.pageTransitionDescriptionEl.setText(description);
    this.pageTransitionIconEl.empty();
    setIcon(this.pageTransitionIconEl, icon);
    this.pageTransitionEl.removeClass("is-leaving");
    this.pageTransitionEl.addClass("is-visible");
    this.pageTransitionEl.setAttr("aria-hidden", "false");
    this.rootEl.addClass("is-page-transitioning");
    this.rootEl.setAttr("aria-busy", "true");
    await this.waitForTransitionPaint();
    return token;
  }

  /** Updates an already visible transition without resetting its animation. */
  private updatePageTransition(token: number, title: string, description: string, icon?: string): void {
    if (token !== this.pageTransitionToken || !this.pageTransitionEl.isConnected) return;
    this.pageTransitionTitleEl.setText(title);
    this.pageTransitionDescriptionEl.setText(description);
    if (icon) {
      this.pageTransitionIconEl.empty();
      setIcon(this.pageTransitionIconEl, icon);
    }
  }

  /** Fades out the current transition and reveals the newly mounted page. */
  private finishPageTransition(token: number): void {
    if (token !== this.pageTransitionToken || !this.pageTransitionEl.isConnected) return;
    this.playPageEnterTransition();
    this.pageTransitionEl.addClass("is-leaving");
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    this.pageTransitionHideTimer = window.setTimeout(() => {
      if (token !== this.pageTransitionToken || !this.pageTransitionEl.isConnected) return;
      this.pageTransitionEl.removeClasses(["is-visible", "is-leaving"]);
      this.pageTransitionEl.setAttr("aria-hidden", "true");
      this.rootEl.removeClass("is-page-transitioning");
      this.rootEl.removeAttribute("aria-busy");
      this.pageTransitionHideTimer = null;
    }, reducedMotion ? 0 : 170);
  }

  /** Adds a short entrance animation only to the newly active content surface. */
  private playPageEnterTransition(): void {
    const surface = this.currentMode === "mindmap"
      ? this.viewportEl
      : this.currentMode === "outline"
        ? this.outlineEl
        : this.currentMode === "question-bank"
          ? this.questionPracticeEl
          : this.articleEl;
    surface.removeClass("is-page-entering");
    void surface.offsetWidth;
    surface.addClass("is-page-entering");
    if (this.pageEnterTimer !== null) window.clearTimeout(this.pageEnterTimer);
    this.pageEnterTimer = window.setTimeout(() => {
      surface.removeClass("is-page-entering");
      this.pageEnterTimer = null;
    }, 240);
  }

  /** Runs a cross-file navigation behind a painted transition overlay. */
  private async navigateWithTransition(
    action: () => void | Promise<void>,
    title = "正在切换导图…",
    description = "正在保存当前位置并加载目标页面"
  ): Promise<void> {
    const token = await this.beginPageTransition(title, description, "files");
    try {
      await action();
      this.finishPageTransition(token);
    } catch (error) {
      this.finishPageTransition(token);
      console.error("MindMap Studio page navigation failed", error);
      new Notice("页面切换失败，请稍后重试");
    }
  }

  /**
   * 切换显示模式，并将当前语义位置同步到目标模式。通读中的目标属于子导图时，
   * 回调会在全局模式切换后打开对应物理文件并定位节点。
   */
  setDisplayMode(mode: DisplayMode, notifyGlobal = true, persistCapturedLocation = true): void {
    if (!this.options.visibleModes.includes(mode) || mode === this.currentMode) return;
    void this.transitionDisplayMode(mode, notifyGlobal, persistCapturedLocation);
  }

  /** Paints a transition before rendering a potentially large target mode. */
  private async transitionDisplayMode(mode: DisplayMode, notifyGlobal: boolean, persistCapturedLocation: boolean): Promise<void> {
    const token = await this.beginPageTransition(
      `正在切换到${DISPLAY_MODE_LABELS[mode]}…`,
      mode === "reading" ? "正在准备连续阅读内容" : "正在准备目标页面内容",
      DISPLAY_MODE_ICONS[mode]
    );
    if (token !== this.pageTransitionToken) return;
    try {
      this.applyDisplayMode(mode, notifyGlobal, persistCapturedLocation);
    } catch (error) {
      console.error("MindMap Studio display mode transition failed", error);
      new Notice("页面切换失败，请稍后重试");
    } finally {
      this.finishPageTransition(token);
    }
  }

  /** Applies a display mode immediately after its transition has painted. */
  private applyDisplayMode(mode: DisplayMode, notifyGlobal = true, persistCapturedLocation = true): void {
    if (!this.options.visibleModes.includes(mode)) return;
    const previousMode = this.currentMode;
    if (previousMode === "mindmap") this.persistMindMapViewportState();
    const location = this.captureCurrentLocation(previousMode) ?? this.lastReadingLocation;
    if (location && persistCapturedLocation) this.rememberLocation(location, true);
    const requestedTarget = resolveReadingLocation(location, this.readingLocationSections(), this.options.currentFilePath);
    const resumeArticleContent = mode === "article"
      && previousMode !== "article"
      && this.document.view?.articleLandingMode === "article"
      && requestedTarget?.filePath === this.options.currentFilePath;
    if (resumeArticleContent && requestedTarget) {
      // Returning from article to a temporary editing mode keeps the current semantic node as
      // an explicit target. Without this handoff, the still-mounted article DOM can contribute
      // its old pixel scroll position before restore runs, which repeatedly triggers load-before.
      this.pendingArticleFocusLocation = createReadingLocation(
        this.readingLocationSections(),
        requestedTarget.filePath,
        requestedTarget.nodeId,
        requestedTarget.nodeRatio,
        requestedTarget.viewportRatio
      );
    } else if (mode === "article"
      && previousMode !== "article"
      && this.options.showArticleToc
      && !this.pendingArticleFocusLocation) {
      this.document.view = { ...(this.document.view ?? {}), articleLandingMode: "toc" };
      this.invalidateDocumentSnapshotJson();
    }
    if (mode === "article"
      && requestedTarget?.filePath === this.options.currentFilePath
      && requestedTarget.nodeId !== this.document.root.id
      && !this.options.showArticleToc
      && this.document.view?.articleLandingMode !== "article") {
      this.document.view = { ...(this.document.view ?? {}), articleLandingMode: "article" };
      this.invalidateDocumentSnapshotJson();
    }
    this.currentMode = mode;
    if (mode === "article" && mode !== previousMode) {
      this.readOnly = resolveArticleEntryReadOnly(
        this.options.articleEntryLockMode,
        this.readOnly,
        this.options.articleLastReadOnly
      );
    } else if ((mode === "reading" || mode === "question-bank") && mode !== previousMode) {
      this.readOnly = true;
    } else if ((previousMode === "article" || previousMode === "reading" || previousMode === "question-bank") && mode !== "article" && mode !== "reading" && mode !== "question-bank") {
      this.readOnly = this.document.view?.readOnly === true;
    }
    this.render();
    const resolved = this.restoreReadingLocation(mode, location);
    const navigationLocation = resolved
      ? createReadingLocation(this.readingLocationSections(), resolved.filePath, resolved.nodeId, resolved.nodeRatio, resolved.viewportRatio)
      : location ?? undefined;
    if (notifyGlobal) void this.callbacks.onDisplayModeChange(mode, navigationLocation ?? undefined);
    if (mode === "mindmap" && !resolved) {
      if (!this.mindMapViewportInitialized && this.options.autoFitOnOpen) window.setTimeout(() => this.fitToView(), 20);
      else window.setTimeout(() => this.applyTransform(), 20);
    }
  }

  /** 应用其他已打开视图发出的全局模式切换，同时保留本视图自己的阅读位置。 */
  applyGlobalDisplayMode(mode: DisplayMode): void {
    if (this.currentMode === mode) return;
    // 其他视图只切换自身界面，不覆盖发起视图刚保存的统一阅读位置。
    // 丢弃其尚未写盘的滚动回调，避免在广播完成后反向覆盖发起视图。
    if (this.readingCaptureTimer !== null) {
      window.clearTimeout(this.readingCaptureTimer);
      this.readingCaptureTimer = null;
    }
    if (this.readingLocationTimer !== null) {
      window.clearTimeout(this.readingLocationTimer);
      this.readingLocationTimer = null;
    }
    this.setDisplayMode(mode, false, false);
  }

  /** 返回包含当前未保存文档的最新文章族快照。 */
  private readingLocationSections(options: MindMapEditorOptions = this.options) {
    const currentPath = options.currentFilePath;
    const source = options.readingSections.length
      ? options.readingSections
      : [{ filePath: currentPath, document: this.document, baseDepth: 0 }];
    return source.map((section) => section.filePath === currentPath
      ? { ...section, document: this.document }
      : section);
  }

  /** 解析上次保存的位置，并在节点失效时逐级回退。 */
  private resolveStoredLocation(): ResolvedReadingLocation | null {
    return resolveReadingLocation(
      this.lastReadingLocation ?? this.options.readingLocation,
      this.readingLocationSections(),
      this.options.currentFilePath
    );
  }

  /** 从当前模式的选择或滚动视口中提取统一语义位置。 */
  private captureCurrentLocation(mode: DisplayMode): ReadingLocation | null {
    const sections = this.readingLocationSections();
    if (!sections.length) return null;
    if (mode === "mindmap") {
      // 空白画布拖拽/点击取消选中（selectedId 为空）时，回退到最近聚焦节点
      // （focusAnchorNodeId），使切换文章仍落在上次聚焦内容而非跳回顶部。
      return createReadingLocation(
        sections,
        this.options.currentFilePath,
        this.nodeById(this.selectedId || this.focusAnchorNodeId)?.id ?? this.document.root.id,
        0,
        0.5
      );
    }
    const scroller = mode === "outline" ? this.outlineEl : this.articleEl;
    if (!scroller?.isConnected) return null;
    const viewport = scroller.getBoundingClientRect();
    const viewportRatio = 0.35;
    const anchorY = viewport.top + viewport.height * viewportRatio;
    const selector = mode === "outline"
      ? ".mms-outline-row[data-node-id]"
      : mode === "article"
        ? ".mms-article-document-title[data-node-id], .mms-article-node[data-node-id]"
        : "[data-node-id][data-file-path]";
    const candidates = Array.from(scroller.querySelectorAll<HTMLElement>(selector))
      .map((element) => ({ element, rect: element.getBoundingClientRect() }))
      .filter(({ rect }) => rect.height > 0);
    if (!candidates.length) return null;
    // 内容变更（删除/编辑等）触发重建时，恢复位置应锚定用户正在交互的选中/聚焦节点；
    // 否则 35% 视口扫描线捕获的锚点会指向其它章节，重建后视口被拉走（例如删除图片后跳别处）。
    // 仅当该节点当前仍在视口内时才采用其原视图位置，用户已滚动离开则回退到视口扫描线。
    const preferredNodeId = this.nodeById(this.selectedId || this.focusAnchorNodeId)?.id;
    const preferred = preferredNodeId
      ? candidates.find(({ element }) => element.dataset.nodeId === preferredNodeId)
      : undefined;
    if (preferred && preferred.rect.top < viewport.bottom && preferred.rect.bottom > viewport.top) {
      const nodeRatio = 0.5;
      const nodeViewportRatio = Math.max(0, Math.min(1,
        (preferred.rect.top + preferred.rect.height * nodeRatio - viewport.top) / viewport.height));
      return createReadingLocation(
        sections,
        preferred.element.dataset.filePath ?? this.options.currentFilePath,
        preferredNodeId!,
        nodeRatio,
        nodeViewportRatio
      );
    }
    const containing = candidates
      .filter(({ rect }) => anchorY >= rect.top && anchorY < rect.bottom)
      .sort((left, right) => Math.abs(left.rect.top - anchorY) - Math.abs(right.rect.top - anchorY))[0];
    const nearest = containing ?? candidates.sort((left, right) => {
      const leftDistance = anchorY < left.rect.top ? left.rect.top - anchorY : anchorY - left.rect.bottom;
      const rightDistance = anchorY < right.rect.top ? right.rect.top - anchorY : anchorY - right.rect.bottom;
      return leftDistance - rightDistance;
    })[0];
    const nodeId = nearest?.element.dataset.nodeId;
    const filePath = nearest?.element.dataset.filePath ?? this.options.currentFilePath;
    if (!nearest || !nodeId || !filePath) return null;
    return createReadingLocation(
      sections,
      filePath,
      nodeId,
      Math.max(0, Math.min(1, (anchorY - nearest.rect.top) / nearest.rect.height)),
      viewportRatio
    );
  }

  /**
   * 文章族内容刷新会先渲染骨架并清空正文，滚动位置随之丢失。刷新前把当前语义位置
   * 暂存下来，供骨架之后的那次真实渲染恢复：只要骨架前的正文还在，就记录 35% 视口
   * 扫描线所在的节点与比例，避免内容变更（例如在图片前添加文字）后视口跳到别处。
   */
  private captureArticleRebuildLocation(): void {
    if (this.currentMode !== "article") return;
    if (!this.articleEl?.querySelector(".mms-article-node")) return;
    const location = this.captureCurrentLocation("article");
    if (location) this.pendingArticleRebuildLocation = location;
  }

  /** 将统一位置写回插件设置；滚动过程会去重并延迟写盘。 */
  private rememberLocation(location: ReadingLocation, immediate = false): void {
    const changed = !sameReadingLocation(this.lastReadingLocation, location);
    if (!changed && !immediate) return;
    if (changed) {
      this.lastReadingLocation = location;
      // 用户滚动接管了位置，首次族刷新的记忆恢复授权随之作废。
      this.initialReadingLocationRestorePending = false;
    }
    if (this.readingLocationTimer !== null) window.clearTimeout(this.readingLocationTimer);
    const persist = (): void => {
      this.readingLocationTimer = null;
      if (this.options.readingHomePath && this.lastReadingLocation) {
        void this.callbacks.onReadingLocationChange(this.options.readingHomePath, this.lastReadingLocation);
      }
    };
    if (immediate) persist();
    else this.readingLocationTimer = window.setTimeout(persist, 350);
  }

  /** 捕获当前模式位置并按需立即保存。 */
  private rememberCurrentLocation(mode: DisplayMode, immediate = false): ReadingLocation | null {
    const location = this.captureCurrentLocation(mode);
    if (location) this.rememberLocation(location, immediate);
    return location;
  }

  /** 对滚动事件进行轻量防抖，避免每个像素变化都扫描章节 DOM。 */
  private scheduleReadingLocationCapture(mode: DisplayMode): void {
    if (this.readingCaptureBlocked || this.activeReadingRestore) return;
    if (this.readingCaptureTimer !== null) window.clearTimeout(this.readingCaptureTimer);
    this.readingCaptureTimer = window.setTimeout(() => {
      this.readingCaptureTimer = null;
      if (this.readingCaptureBlocked) return;
      this.rememberCurrentLocation(mode);
    }, 160);
  }

  /**
   * 在程序主动恢复滚动位置期间暂停滚动采集。
   *
   * 修改 `scrollTop` 同样会触发 scroll 事件；若把它当成用户滚动重新保存，
   * 会形成“恢复 → 采集 → 保存 → 再恢复”的位置反馈环。
   */
  private blockReadingLocationCapture(): void {
    if (this.readingCaptureTimer !== null) {
      window.clearTimeout(this.readingCaptureTimer);
      this.readingCaptureTimer = null;
    }
    if (this.readingCaptureReleaseTimer !== null) window.clearTimeout(this.readingCaptureReleaseTimer);
    this.readingCaptureBlocked = true;
    this.readingCaptureReleaseTimer = window.setTimeout(() => {
      this.readingCaptureReleaseTimer = null;
      this.readingCaptureBlocked = false;
    }, 240);
  }

  /** Clears all delayed work owned by the current semantic scroll transaction. */
  private cancelReadingLocationRestore(): void {
    this.readingRestoreToken += 1;
    if (this.readingRestoreTimer !== null) window.clearTimeout(this.readingRestoreTimer);
    if (this.readingRestoreDeadlineTimer !== null) window.clearTimeout(this.readingRestoreDeadlineTimer);
    if (this.readingRestoreFrame !== null) window.cancelAnimationFrame(this.readingRestoreFrame);
    this.readingRestoreObserver?.disconnect();
    this.readingRestoreTimer = null;
    this.readingRestoreDeadlineTimer = null;
    this.readingRestoreFrame = null;
    this.readingRestoreObserver = null;
    this.activeReadingRestore = null;
  }

  /** Finishes one still-current semantic scroll transaction without invalidating newer work. */
  private finishReadingLocationRestore(token: number): void {
    if (this.activeReadingRestore?.token !== token) return;
    if (this.readingRestoreTimer !== null) window.clearTimeout(this.readingRestoreTimer);
    if (this.readingRestoreDeadlineTimer !== null) window.clearTimeout(this.readingRestoreDeadlineTimer);
    if (this.readingRestoreFrame !== null) window.cancelAnimationFrame(this.readingRestoreFrame);
    this.readingRestoreObserver?.disconnect();
    this.readingRestoreTimer = null;
    this.readingRestoreDeadlineTimer = null;
    this.readingRestoreFrame = null;
    this.readingRestoreObserver = null;
    this.activeReadingRestore = null;
  }

  /** Keeps the selected semantic anchor stable until late article layout changes become quiet. */
  private beginReadingLocationRestore(
    mode: DisplayMode,
    location: ReadingLocation,
    resolved: ResolvedReadingLocation
  ): void {
    this.cancelReadingLocationRestore();
    const token = this.readingRestoreToken;
    this.activeReadingRestore = { token, mode, location, resolved };
    // 重锚必须跟随“最后一次真正应用”的语义位置：同一次内容变更会连续触发多次窗口重建，
    // 恢复也可能从 setDisplayMode 等入口进来，若沿用某一次 renderWindow 记下的旧锚点，
    // 补载结束时会用过期节点把已经稳定的视口再拽走数千像素。
    if (mode === "article") this.pendingArticleAnchorLocation = location;
    this.callbacks.onDebugLog("navigation", "restore-transaction-start", { token, mode, filePath: resolved.filePath, nodeId: resolved.nodeId, nodeRatio: resolved.nodeRatio, viewportRatio: resolved.viewportRatio });

    const apply = (): boolean => {
      if (this.activeReadingRestore?.token !== token || this.currentMode !== mode) return false;
      return this.applyResolvedReadingLocation(mode, resolved);
    };
    const scheduleFrame = (): void => {
      if (this.activeReadingRestore?.token !== token || this.readingRestoreFrame !== null) return;
      this.readingRestoreFrame = window.requestAnimationFrame(() => {
        this.readingRestoreFrame = null;
        apply();
      });
    };
    const observeLateLayout = (): void => {
      if (this.activeReadingRestore?.token !== token || this.readingRestoreObserver || typeof ResizeObserver === "undefined") return;
      const scroller = mode === "outline" ? this.outlineEl : this.articleEl;
      const observed = mode === "article"
        ? scroller.querySelector<HTMLElement>(":scope > .mms-article-page") ?? scroller
        : scroller.firstElementChild instanceof HTMLElement
          ? scroller.firstElementChild
          : scroller;
      this.readingRestoreObserver = new ResizeObserver(() => scheduleFrame());
      this.readingRestoreObserver.observe(observed);
    };

    observeLateLayout();
    apply();
    this.readingRestoreTimer = window.setTimeout(() => {
      this.readingRestoreTimer = null;
      apply();
    }, 20);
    this.readingRestoreFrame = window.requestAnimationFrame(() => {
      this.readingRestoreFrame = window.requestAnimationFrame(() => {
        this.readingRestoreFrame = null;
        apply();
      });
    });
    this.readingRestoreDeadlineTimer = window.setTimeout(() => this.finishReadingLocationRestore(token), 5000);
  }

  /**
   * 在目标模式中恢复节点和节点内部比例。目标位于其他物理文件时只返回解析结果，
   * 由视图层在模式同步完成后打开该文件。每次调用都会使旧重试失效，确保最后一次导航独占滚动位置。
   */
  private restoreReadingLocation(mode: DisplayMode, location: ReadingLocation | null | undefined): ResolvedReadingLocation | null {
    const sections = this.readingLocationSections();
    const resolved = resolveReadingLocation(location, sections, this.options.currentFilePath);
    if (!resolved) return null;
    if (mode !== "reading" && resolved.filePath !== this.options.currentFilePath) {
      this.cancelReadingLocationRestore();
      return resolved;
    }
    const targetSection = sections.find((section) => section.filePath === resolved.filePath);
    const collapsedAncestors = targetSection
      ? findAncestors(targetSection.document.root, resolved.nodeId).filter((node) => node.collapsed)
      : [];
    if (collapsedAncestors.length) {
      // 恢复位置属于导航行为，不写入撤销栈；只在当前编辑器快照中展开到目标节点。
      collapsedAncestors.forEach((node) => { node.collapsed = false; });
      if (targetSection?.document === this.document) this.invalidateDocumentSnapshotJson();
      this.render();
    }
    if (resolved.filePath === this.options.currentFilePath && this.nodeById(resolved.nodeId)) {
      this.selectedId = resolved.nodeId;
      this.selectedIds.clear();
      this.selectedIds.add(resolved.nodeId);
    }
    const normalizedLocation = createReadingLocation(
      sections,
      resolved.filePath,
      resolved.nodeId,
      resolved.nodeRatio,
      resolved.viewportRatio
    );
    if (mode === "article" && this.articleInitialRenderFrame !== null) {
      this.cancelReadingLocationRestore();
      this.pendingArticleFocusLocation = normalizedLocation;
      return resolved;
    }
    this.beginReadingLocationRestore(mode, normalizedLocation, resolved);
    return resolved;
  }

  /** 把已解析的语义位置应用到当前 DOM；目标不存在时返回 false。 */
  private applyResolvedReadingLocation(mode: DisplayMode, resolved: ResolvedReadingLocation): boolean {
    if (mode === "mindmap") {
      this.applySelectionClasses();
      this.centerNode(resolved.nodeId);
      return true;
    }
    const scroller = mode === "outline" ? this.outlineEl : this.articleEl;
    if (mode === "article" && !this.articleRenderController?.containsNode(resolved.nodeId)) {
      const mounted = this.articleRenderController?.ensureNode(resolved.nodeId) === true;
      if (mounted) this.refreshArticleWindowChrome();
    }
    const selector = mode === "outline"
      ? `.mms-outline-row[data-node-id="${CSS.escape(resolved.nodeId)}"]`
      : mode === "article"
        ? resolved.nodeId === this.document.root.id
          ? `.mms-article-document-title[data-node-id="${CSS.escape(resolved.nodeId)}"]`
          : `.mms-article-node[data-node-id="${CSS.escape(resolved.nodeId)}"]`
        : `[data-node-id="${CSS.escape(resolved.nodeId)}"][data-file-path="${CSS.escape(resolved.filePath)}"]`;
    const target = scroller.querySelector<HTMLElement>(selector);
    if (!target) {
      this.callbacks.onDebugLog("navigation", "restore-target-missing", { mode, filePath: resolved.filePath, nodeId: resolved.nodeId, selector, selectedId: this.selectedId, hasController: Boolean(this.articleRenderController) });
      return false;
    }
    this.blockReadingLocationCapture();
    this.applySelectionClasses();
    const viewport = scroller.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    const targetY = rect.top + rect.height * resolved.nodeRatio;
    const desiredY = viewport.top + viewport.height * resolved.viewportRatio;
    const nextScrollTop = scroller.scrollTop + targetY - desiredY;
    const previousScrollTop = scroller.scrollTop;
    if (Math.abs(scroller.scrollTop - nextScrollTop) > 0.5) scroller.scrollTop = nextScrollTop;
    // 语义恢复已成功定位：取消可能在 warmup 完成后用旧文档绝对像素覆盖位置的强钉。
    this.pendingArticlePixelRestoreTop = null;
    this.stopArticlePixelRestoreGuard();
    this.callbacks.onDebugLog("navigation", "restore-target-applied", {
      mode, filePath: resolved.filePath, nodeId: resolved.nodeId, selector, previousScrollTop, nextScrollTop,
      actualScrollTop: scroller.scrollTop, nodeRatio: resolved.nodeRatio, viewportRatio: resolved.viewportRatio,
      targetTop: rect.top, targetHeight: rect.height, viewportTop: viewport.top, viewportHeight: viewport.height
    });
    this.updateArticleMiniMapActiveMarker();
    return true;
  }


  /**
   * 切换read only，并保持模型、界面和持久化状态的一致性。
   */
  toggleReadOnly(): void {
    const scroller = this.currentMode === "outline"
      ? this.outlineEl
      : this.currentMode === "article" || this.currentMode === "reading"
        ? this.articleEl
        : null;
    const scrollPosition = scroller ? { top: scroller.scrollTop, left: scroller.scrollLeft } : null;
    if (!this.readOnly && document.activeElement instanceof HTMLElement
      && document.activeElement.dataset.mmsInlineEditable === "true") {
      // Commit a focused inline edit before locking it, just as a normal blur
      // would. This avoids discarding text while keeping the toggle render-free.
      document.activeElement.blur();
    }
    this.readOnly = !this.readOnly;
    if (this.readOnly) {
      this.draggingContentBlock = null;
      this.clearContentBlockDropIndicators();
    }
    if (this.currentMode === "reading" && !this.readOnly) {
      // 通读可能跨越多个物理文件。先记录当前章节，再进入该章节所属文件的文章编辑模式。
      const location = this.captureCurrentLocation("reading") ?? this.lastReadingLocation;
      if (location) this.rememberLocation(location, true);
      this.currentMode = "article";
      this.rememberArticleReadOnlyState();
      this.render();
      const resolved = this.restoreReadingLocation("article", location);
      const navigationLocation = resolved
        ? createReadingLocation(this.readingLocationSections(), resolved.filePath, resolved.nodeId, resolved.nodeRatio, resolved.viewportRatio)
        : location ?? undefined;
      void this.callbacks.onDisplayModeChange("article", navigationLocation);
      new Notice("通读模式已切换为文章编辑模式");
      return;
    }
    if (this.currentMode === "article") this.rememberArticleReadOnlyState();
    else if (this.currentMode !== "reading") this.persistReadOnlyState();
    this.updateModeUi();
    this.applyReadOnlyStateToRenderedContent();
    if (scroller && scrollPosition) {
      const restore = (): void => {
        scroller.scrollTop = scrollPosition.top;
        scroller.scrollLeft = scrollPosition.left;
      };
      restore();
      window.requestAnimationFrame(restore);
    }
    new Notice(this.readOnly ? "已进入阅读模式" : "已进入编辑模式");
  }

  /** 使用最近一次右键范围询问 AI；未右键节点时默认询问当前页面。 */
  askAi(): void {
    if (this.aiScopeNodeId && !this.nodeById(this.aiScopeNodeId)) this.aiScopeNodeId = null;
    void this.callbacks.onAskAi(this.aiScopeNodeId ?? undefined);
  }

  /** Marks the serialized current-revision cache stale after state changes that do not immediately publish onChange. */
  private invalidateDocumentSnapshotJson(): void {
    this.documentSnapshotJson = null;
  }

  /**
   * 低频抽样校验已缓存的修订序列化与当前文档完全一致。
   *
   * 任何绕过统一失效入口的持久字段写入都会在这里被发现并自愈：缓存立即失效，
   * 下一次读取回到完整序列化，防止过期 JSON 进入撤销栈或宿主保存链路。
   * 间隔采样避免大型导图频繁承担全量序列化成本。
   */
  private assertDocumentSnapshotCacheFresh(): void {
    const now = Date.now();
    if (now < this.snapshotAssertionDueAt) return;
    this.snapshotAssertionDueAt = now + SNAPSHOT_CACHE_ASSERTION_INTERVAL_MS;
    const fresh = JSON.stringify(this.document);
    if (fresh === this.documentSnapshotJson) return;
    this.documentSnapshotJson = null;
    this.callbacks.onDebugLog("view", "document-snapshot-cache-mismatch", { recovered: true });
    console.error("MindMap Studio 检测到过期的文档快照缓存并已自动失效；如果该日志反复出现请连同调试记录一起反馈。");
  }

  /** Returns the serialized current document, reusing the latest published revision when it is still exact. */
  private currentDocumentSnapshotJson(): string {
    if (this.documentSnapshotJson !== null) this.assertDocumentSnapshotCacheFresh();
    if (this.documentSnapshotJson === null) this.documentSnapshotJson = this.history.createSnapshot(this.document);
    return this.documentSnapshotJson;
  }

  /** Pushes the current pre-mutation revision into undo history without re-stringifying a known serialized snapshot. */
  private captureHistorySnapshot(): void {
    this.history.captureSnapshot(this.currentDocumentSnapshotJson());
    this.invalidateDocumentSnapshotJson();
    this.markNodeTreeIndexStale();
  }

  /**
   * Restores one detached document object from the serialized current revision.
   *
   * `forceSerialize` 用于 mutation 之后：宿主需要一份隔离副本，但不必先 `JSON.stringify()` 再
   * `JSON.parse()` 回来。副本改由 `cloneJson()`（structuredClone 优先）生成，字符串快照留给下一次
   * `captureHistorySnapshot()`，因此每次结构变更少一次全量反序列化。
   *
   * @param forceSerialize True after a mutation, when the previous revision cache must not be reused.
   * @returns A document object isolated from the editor's mutable model.
   */
  private createDetachedDocumentSnapshot(forceSerialize = false): MindMapDocument {
    this.persistMindMapViewportState();
    if (forceSerialize) {
      // 缓存字符串描述的是修改前文档，必须失效；下一个读取点会重新序列化。
      this.documentSnapshotJson = null;
      return cloneJson(this.document);
    }
    const snapshot = this.currentDocumentSnapshotJson();
    this.documentSnapshotJson = snapshot;
    return this.history.restoreSnapshot(snapshot);
  }

  /**
   * 读取并返回document，并保持模型、界面和持久化状态的一致性。
   * @returns 当前操作生成、查找或规范化后的结果。
   */
  getDocument(): MindMapDocument {
    return this.createDetachedDocumentSnapshot();
  }

  /** Returns only the current persisted view metadata so host saves can reuse their existing detached document snapshot. */
  getPersistedViewState(): MindMapDocument["view"] {
    this.persistMindMapViewportState();
    return this.document.view ? { ...this.document.view } : undefined;
  }

  /**
   * 只安排一次行内内容变更的宿主通知。
   *
   * 模型、撤销快照与节点 DOM 已在按键时同步更新，这里合并的是宿主通知本身
   *（整份文档深拷贝 + 序列化 + 保存调度）。连续输入时按最短间隔合并，
   * 超过最长等待强制发送，避免长时间打字一直没有保存点。
   */
  private scheduleInlineContentNotify(): void {
    const now = Date.now();
    if (this.inlineContentNotifyTimer === null) this.inlineContentNotifyFirstScheduledAt = now;
    else window.clearTimeout(this.inlineContentNotifyTimer);
    if (now - this.inlineContentNotifyFirstScheduledAt >= INLINE_CONTENT_NOTIFY_MAX_WAIT_MS) {
      this.inlineContentNotifyTimer = null;
      this.notifyDocumentChange("content");
      return;
    }
    this.inlineContentNotifyTimer = window.setTimeout(() => {
      this.inlineContentNotifyTimer = null;
      this.notifyDocumentChange("content");
    }, INLINE_CONTENT_NOTIFY_DELAY_MS);
  }

  /** 立即发送尚在等待的行内内容变更通知；编辑结束时保证宿主拿到最终文字。 */
  private flushInlineContentNotify(): void {
    if (this.inlineContentNotifyTimer === null) return;
    window.clearTimeout(this.inlineContentNotifyTimer);
    this.inlineContentNotifyTimer = null;
    this.notifyDocumentChange("content");
  }

  /** 丢弃尚在等待的行内通知；编辑器销毁或文档被整体替换时避免把旧文档回写给宿主。 */
  private cancelInlineContentNotify(): void {
    if (this.inlineContentNotifyTimer === null) return;
    window.clearTimeout(this.inlineContentNotifyTimer);
    this.inlineContentNotifyTimer = null;
  }

  /** Sends one document snapshot to the host together with the minimum article-context work it requires. */
  private notifyDocumentChange(articleContextImpact: ArticleContextChangeImpact = "structure"): void {
    // 结构变更、撤销重做等通知会携带当前最新模型，直接取代尚在等待的行内通知，
    // 保证宿主只收到一次、且内容完整的最新快照。
    this.cancelInlineContentNotify();
    // 每次文档变化后同步当前引用的附件路径，取消仍在文档中的延迟删除任务
    //（覆盖撤销、重做、粘贴恢复、内容块重排等一切引用恢复场景）。
    // 只有确实存在待回收附件时才需要这次全树扫描：没有待删任务时取消操作本身是空操作，
    // 而大型文档下每次 mutation 都遍历整棵树会成为主线程热点。
    if (this.callbacks.hasPendingFileAssetDeletions?.() !== false) {
      this.callbacks.onCancelFileAssetDeletion(this.collectFileAssetPaths());
    }
    this.callbacks.onChange(this.createDetachedDocumentSnapshot(true), { articleContextImpact });
  }

  /** 收集当前文档全部文件块引用的附件路径，用于取消延迟删除任务。 */
  private collectFileAssetPaths(): string[] {
    const paths: string[] = [];
    for (const node of flattenNodes(this.document.root)) {
      for (const block of nodeContentBlocks(node)) {
        if (block.type === "file") paths.push(block.source);
        else if (block.type === "image" && block.localSource) paths.push(block.localSource);
      }
    }
    return paths;
  }

  /** 收集指定节点及其后代中全部文件块与图片本地副本引用的附件路径，用于节点删除后的延迟回收。 */
  private collectDeletedFileAssetPaths(nodeIds: readonly string[]): string[] {
    const paths = new Set<string>();
    for (const nodeId of nodeIds) {
      const node = this.nodeById(nodeId);
      if (!node) continue;
      for (const descendant of flattenNodes(node)) {
        for (const block of nodeContentBlocks(descendant)) {
          if (block.type === "file") paths.add(block.source);
          else if (block.type === "image" && block.localSource) paths.add(block.localSource);
        }
      }
    }
    return [...paths];
  }

  /**
   * 把后台图床上传结果合并到编辑器当前最新文档，不替换用户在上传期间继续编辑的节点树。
   *
   * @param patches 已完成网络上传的图片字段补丁。
   * @returns 实际更新的图片块数量。
   */
  applyImageUploadPatches(patches: readonly MindMapImageUploadPatch[]): number {
    const updated = applyImageUploadPatches(this.document, patches);
    if (!updated) return 0;
    this.notifyDocumentChange("none");
    this.markSaving();
    this.render();
    return updated;
  }

  /** 当前编辑器是否被只读锁定；仓库级维护操作据此决定是否跳过该文档。 */
  get isReadOnly(): boolean {
    return this.readOnly;
  }

  /**
   * 清理当前文档中所有完全空白的节点，把被清理节点的子节点上提到其原位置。
   *
   * 这是仓库级维护操作进入单个编辑器的入口：走统一的 `mutate()` 撤销与保存链路，因此
   * 用户可以撤销恢复；根节点与带子导图引用的节点不会被清理。已有内容时不创建历史快照，
   * 避免为无可清理内容的文档制造多余撤销项与保存。
   *
   * @returns 实际删除的空白节点数量；只读或没有可清理节点时为 0。
   */
  cleanEmptyNodes(): number {
    if (this.readOnly) return 0;
    const root = this.document.root;
    if (!someNode(root, (node) => node !== root && isNodeEmpty(node))) return 0;
    let removed = 0;
    this.mutate(() => {
      removed = removeEmptyNodes(root);
      if (!this.nodeById(this.selectedId)) this.selectedId = root.id;
    }, null);
    return removed;
  }

  /**
   * 把当前文档中已失效的本地图片引用重新指向同名其它格式的仓库文件。
   *
   * 与后台图床上传结果合并一致，这是对既有引用的自动纠正而非用户编辑：只更新文档模型并
   * 通知宿主保存，不重建当前视图。显示层已经通过同名兜底渲染出正确图片，因此无需重绘；
   * 不重绘也避免扰动文章补载、阅读位置恢复以及其它图片的加载状态。
   *
   * @param findReplacement 为失效的本地路径解析替换路径；原文件仍存在或没有同名候选时返回 null。
   * @returns 实际改写的图片块数量。
   */
  relinkMissingImageFiles(findReplacement: (path: string) => string | null): number {
    const relinked = relinkDocumentImages(this.document, findReplacement);
    if (!relinked) return 0;
    this.notifyDocumentChange("none");
    this.markSaving();
    return relinked;
  }

  /** 根据当前页面或节点范围生成 AI Markdown 修改预览，不直接修改文档。 */
  previewAiEdit(responseText: string, scopeNodeId?: string): AiEditPreview {
    return previewAiMarkdownEdit(this.document, scopeNodeId ?? null, responseText);
  }

  /** 应用用户确认的 AI 修改预览，并写入撤销历史。 */
  applyAiEdit(preview: AiEditPreview): boolean {
    if (!this.ensureExternalEditAllowed()) return false;
    try {
      const applied = applyAiMarkdownEdit(this.document, preview);
      this.replaceDocumentFromExternalEdit(applied.document, applied.focusNodeId);
      new Notice(`AI 修改已应用：${applied.changedNodeCount} 个节点`);
      return true;
    } catch (error) {
      new Notice(error instanceof Error ? error.message : "AI 修改应用失败");
      return false;
    }
  }

  /** 预览当前页面或节点子树中的本地文字替换，不调用任何 AI 接口。 */
  previewLocalReplace(query: string, replacement: string, caseSensitive = false, scopeNodeId?: string): LocalReplacePreview {
    return previewLocalTextReplace(this.document, scopeNodeId ?? null, query, replacement, caseSensitive);
  }

  /** 应用用户确认的本地文字替换，并写入撤销历史。 */
  applyLocalReplace(preview: LocalReplacePreview): boolean {
    if (!this.ensureExternalEditAllowed()) return false;
    try {
      const applied = applyLocalTextReplace(this.document, preview);
      this.replaceDocumentFromExternalEdit(applied.document, applied.focusNodeId);
      new Notice(`本地替换已完成：影响 ${applied.changedNodeCount} 个节点`);
      return true;
    } catch (error) {
      new Notice(error instanceof Error ? error.message : "本地替换失败");
      return false;
    }
  }

  /** 启动截图编辑器；普通截图与截图并识别使用完全独立的调用链。 */
  async captureScreenshot(recognizeAfter = false, targetOverride?: ScreenshotInsertionTarget): Promise<void> {
    const insertionTarget = targetOverride ?? this.screenshotInsertionTarget();
    new Notice(recognizeAfter ? "正在准备截图并识别…" : "正在准备截图编辑器…", 2500);
    try {
      const capture = await this.callbacks.onCaptureScreenshot(recognizeAfter);
      if (capture.action === "download") {
        new Notice("截图已下载");
        return;
      }
      if (capture.action === "recognize-copy") {
        await this.recognizeCapturedScreenshotToClipboard(capture.blob);
        return;
      }
      if (!insertionTarget) {
        if (recognizeAfter) await this.recognizeCapturedScreenshotToClipboard(capture.blob);
        else new Notice("截图已复制到剪贴板；截图前没有聚焦导图节点或文章段落");
        return;
      }
      if (!this.ensureExternalEditAllowed()) {
        if (recognizeAfter) await this.recognizeCapturedScreenshotToClipboard(capture.blob);
        else new Notice("截图已复制到剪贴板；当前导图只读，未插入图片");
        return;
      }
      // 截图与右键选图、粘贴图片共用统一插入链路：走 mutate 保留撤销与阅读位置，
      // 不再整份替换文档，也不再强制聚焦目标节点拉走当前阅读位置。
      const imageBlock = await this.insertImageBlockToNode(
        insertionTarget.nodeId,
        capture.blob,
        capture.suggestedName,
        "截图",
        "截图",
        insertionTarget.afterBlockId
      );
      if (!imageBlock) return;
      if (recognizeAfter) await this.recognizeImageBlock(insertionTarget.nodeId, imageBlock.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/取消截图操作/.test(message)) new Notice("已取消截图");
      else {
        console.error("MindMap Studio screenshot failed", error);
        new Notice(`截图失败：${message}`);
      }
    }
  }

  /** 识别截图编辑器中的当前选区，并把纯文字结果复制到系统剪贴板。 */
  private async recognizeCapturedScreenshotToClipboard(blob: Blob): Promise<void> {
    const result = await this.callbacks.onRecognizeImage({
      nodeId: "screenshot",
      blockId: "screenshot",
      nodeLabel: "截图",
      source: "",
      alt: "截图",
      index: 1,
      total: 1
    }, blob);
    if (!result.text.trim()) throw new Error("截图中没有识别到可复制的文字");
    await navigator.clipboard.writeText(result.text);
    new Notice("识别文字已复制到剪贴板");
  }

  /** 返回截图操作开始前实际聚焦的节点或文章段落；命令面板等外部焦点返回 null。 */
  private screenshotInsertionTarget(): ScreenshotInsertionTarget | null {
    const fromElement = (element: HTMLElement | null | undefined): ScreenshotInsertionTarget | null => {
      const nodeElement = element?.closest<HTMLElement>("[data-node-id]");
      if (!nodeElement || !this.rootEl.contains(nodeElement)) return null;
      const nodeId = nodeElement.dataset.nodeId;
      if (!nodeId || !this.nodeById(nodeId)) return null;
      const blockElement = element?.closest<HTMLElement>("[data-block-id]");
      return {
        nodeId,
        afterBlockId: blockElement && nodeElement.contains(blockElement) ? blockElement.dataset.blockId : undefined
      };
    };
    const selectionNode = window.getSelection()?.anchorNode;
    const selectionElement = selectionNode instanceof HTMLElement ? selectionNode : selectionNode?.parentElement;
    const selectedTarget = fromElement(selectionElement);
    if (selectedTarget) return selectedTarget;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const activeTarget = fromElement(active);
    if (activeTarget) return activeTarget;
    if (active && this.rootEl.contains(active) && this.nodeById(this.selectedId)) {
      return { nodeId: this.selectedId };
    }
    return null;
  }

  /** 识别指定图片；直接确认时后台替换，否则打开原图/文字对比预览。 */
  private async recognizeImageBlock(nodeId: string, blockId: string): Promise<void> {
    try {
      const image = collectRecognizableImages(this.document, nodeId).find((item) => item.blockId === blockId);
      if (!image) throw new Error("准备识别的图片已经不存在");
      const source = await this.callbacks.onReadImageSource(image.source);
      if (!source) throw new Error("无法读取该图片；请检查本地路径或远程地址");
      new Notice(this.options.imageRecognitionMode === "local-ocr" ? "正在执行本地 OCR…" : "正在进行 AI 识图…");
      const remoteUrl = /^https:\/\//i.test(image.source) ? image.source : undefined;
      const result = await this.callbacks.onRecognizeImage(image, source.blob, remoteUrl);
      const preview = previewImageTextReplacement(this.document, nodeId, blockId, result.text);
      if (this.options.imageRecognitionAutoConfirmDelaySeconds === 0) {
        await this.applyImageRecognitionPreview(preview);
        return;
      }
      const resolved = this.callbacks.resolveImage(image.source) ?? image.source;
      new ImageRecognitionPreviewModal(this.app, {
        preview,
        resolvedImageSource: resolved,
        modeLabel: result.mode === "local-ocr" ? "本地 OCR" : result.model ? `AI · ${result.model}` : "AI 识图",
        autoConfirmDelaySeconds: this.options.imageRecognitionAutoConfirmDelaySeconds,
        onConfirm: (value) => this.applyImageRecognitionPreview(value)
      }).open();
    } catch (error) {
      console.error("MindMap Studio image recognition failed", error);
      new Notice(error instanceof Error ? error.message : "图片识别失败");
    }
  }

  /** 为 AI 助手的每张识图结果创建独立且可校验的原位替换预览。 */
  previewImageTextReplacements(items: ImageRecognitionItemResult[]): ImageTextReplacementPreview[] {
    return items.map((item) => previewImageTextReplacement(this.document, item.nodeId, item.blockId, item.text));
  }

  /** 应用用户确认的图片转文字预览，并统一接入撤销、保存和聚焦。 */
  async applyImageTextReplacements(previews: ImageTextReplacementPreview[]): Promise<boolean> {
    if (!previews.length || !this.ensureExternalEditAllowed()) return false;
    try {
      const next = applyImageTextReplacements(this.document, previews);
      this.replaceDocumentFromExternalEdit(next, previews[previews.length - 1]!.nodeId);
      const deleted = await Promise.all(previews.flatMap((preview) => preview.localSource
        ? [this.callbacks.onDeleteRecognizedImageLocalAsset(preview.localSource, preview.blockId)]
        : []));
      const deletedCount = deleted.filter(Boolean).length;
      const replacementMessage = previews.length === 1 ? "图片已替换为识别文字" : `已在原位置替换 ${previews.length} 张图片`;
      new Notice(deletedCount ? `${replacementMessage}，本地图片已删除` : replacementMessage);
      return true;
    } catch (error) {
      new Notice(error instanceof Error ? error.message : "图片替换失败");
      return false;
    }
  }

  /** 应用单张图片识别预览。 */
  private applyImageRecognitionPreview(preview: ImageTextReplacementPreview): Promise<boolean> {
    return this.applyImageTextReplacements([preview]);
  }

  /** 格式化粘贴和截图后的自动上传提示。 */
  private autoUploadScheduleMessage(): string {
    const minutes = Math.round(this.options.autoUploadDelaySeconds / 60);
    return minutes === 0 ? "将立即自动上传" : `${minutes} 分钟后自动上传`;
  }

  /**
   * Recovers the save notification and redraw after a pasted image has already
   * been committed to the in-memory document. A transient synchronous failure
   * must not be reported as an image-paste failure or roll back the image.
   */
  private recoverPastedImagePostCommit(): void {
    const recoverUi = (): void => {
      try {
        this.markSaving();
        this.render();
      } catch (error) {
        console.error("MindMap Studio paste image post-commit redraw failed", error);
      }
    };
    recoverUi();
    window.setTimeout(() => {
      try {
        this.notifyDocumentChange("none");
      } catch (error) {
        console.error("MindMap Studio paste image save synchronization retry failed", error);
      }
      recoverUi();
    }, 0);
  }

  /**
   * 执行“mark saved”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   */
  markSaved(): void {
    this.statusEl.setText("已保存");
    this.rootEl.removeClass("is-dirty");
  }

  /**
   * 执行“mark saving”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   */
  markSaving(): void {
    this.statusEl.setText("保存中…");
    this.rootEl.addClass("is-dirty");
    this.updateToolbarAvailability();
  }

  /**
   * 定位相关数据，并保持模型、界面和持久化状态的一致性。
   */
  focus(): void {
    this.rootEl.focus();
  }

  /**
   * 定位node by id，并保持模型、界面和持久化状态的一致性。
   *
   * @param id 目标对象或节点的稳定标识。
   */
  focusNodeById(id: string, persistLocation = true): void {
    this.focusNode(id, persistLocation);
  }

  /**
   * Switches the current top-level document to its generated article directory.
   */
  showArticleDirectory(focusNodeId?: string): void {
    this.currentMode = "article";
    this.cancelReadingLocationRestore();
    this.pendingArticleFocusLocation = null;
    this.pendingArticleDirectoryFocusNodeId = focusNodeId && this.nodeById(focusNodeId)
      ? focusNodeId
      : null;
    if (this.pendingArticleDirectoryFocusNodeId) {
      this.selectedId = this.pendingArticleDirectoryFocusNodeId;
      this.selectedIds.clear();
      this.selectedIds.add(this.pendingArticleDirectoryFocusNodeId);
    }
    this.callbacks.onDebugLog("article", "show-directory", {
      requestedFocusNodeId: focusNodeId,
      directoryFocusNodeId: this.pendingArticleDirectoryFocusNodeId,
      currentLandingMode: this.document.view?.articleLandingMode
    });
    this.setArticleLandingMode("toc");
  }

  /**
   * 构建ui，并保持模型、界面和持久化状态的一致性。
   */
  private buildUi(): void {
    this.host.empty();
    this.rootEl = this.host.createDiv({ cls: "mmc-editor" });
    this.rootEl.tabIndex = 0;
    this.toolbarEl = this.rootEl.createDiv({ cls: "mmc-toolbar" });
    this.navigationBarEl = this.rootEl.createDiv({ cls: "mmc-parent-navigation" });
    this.viewportEl = this.rootEl.createDiv({ cls: "mmc-viewport" });
    this.canvasBreadcrumbEl = this.viewportEl.createDiv({ cls: "mmc-canvas-breadcrumb is-hidden" });
    this.sceneEl = this.viewportEl.createDiv({ cls: "mmc-scene" });
    this.viewportController.attach({ viewportEl: this.viewportEl, sceneEl: this.sceneEl, rootEl: this.rootEl });
    this.edgesSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    this.edgesSvg.classList.add("mmc-edges");
    this.sceneEl.appendChild(this.edgesSvg);
    this.nodesLayerEl = this.sceneEl.createDiv({ cls: "mmc-nodes-layer" });
    this.outlineEl = this.rootEl.createDiv({ cls: "mms-outline-view" });
    this.articleEl = this.rootEl.createDiv({ cls: "mms-article-view" });
    this.questionPracticeEl = this.rootEl.createDiv({ cls: "mms-question-practice-view" });
    this.pageTransitionEl = this.rootEl.createDiv({
      cls: "mms-page-transition",
      attr: { role: "status", "aria-live": "polite", "aria-hidden": "true" }
    });
    const transitionCard = this.pageTransitionEl.createDiv({ cls: "mms-page-transition-card" });
    this.pageTransitionIconEl = transitionCard.createDiv({ cls: "mms-page-transition-icon", attr: { "aria-hidden": "true" } });
    setIcon(this.pageTransitionIconEl, "loader-circle");
    const transitionCopy = transitionCard.createDiv({ cls: "mms-page-transition-copy" });
    this.pageTransitionTitleEl = transitionCopy.createDiv({ cls: "mms-page-transition-title", text: "正在切换页面…" });
    this.pageTransitionDescriptionEl = transitionCopy.createDiv({ cls: "mms-page-transition-description", text: "正在准备目标内容" });
    const pageContextMenu = (event: MouseEvent): void => {
      const target = event.target as HTMLElement;
      if (target.closest("[data-node-id]")) return;
      event.preventDefault();
      this.openAiScopeContextMenu(event, null);
    };
    this.outlineEl.addEventListener("contextmenu", pageContextMenu);
    this.articleEl.addEventListener("contextmenu", pageContextMenu);
    const articleClickMoveTarget = (event: MouseEvent): void => {
      const pending = this.pendingArticleClickMove;
      if (!pending) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest(".mms-inline-node-actions, .mms-article-click-move-hint")) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      const nodeElement = target?.closest<HTMLElement>(
        ".mms-article-node[data-node-id], .mms-article-document-title[data-node-id]"
      );
      const targetNodeId = nodeElement?.dataset.nodeId;
      if (!targetNodeId) {
        this.cancelArticleClickMove();
        return;
      }
      const targetBlock = target?.closest<HTMLElement>("[data-block-id]");
      const targetBlockId = targetBlock?.dataset.blockId;
      if (pending.kind === "block" && targetBlock && targetBlockId) {
        const position = event.clientY < targetBlock.getBoundingClientRect().top + targetBlock.getBoundingClientRect().height / 2
          ? "before"
          : "after";
        this.completeArticleClickMove(targetNodeId, targetBlockId, position);
        return;
      }
      this.completeArticleClickMove(targetNodeId);
    };
    const articleBlockMovePointer = (event: MouseEvent): void => {
      const pending = this.pendingArticleClickMove;
      if (pending?.kind !== "block") return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const targetBlock = target?.closest<HTMLElement>("[data-block-id]");
      const targetNodeId = targetBlock?.closest<HTMLElement>(
        ".mms-article-node[data-node-id], .mms-article-document-title[data-node-id]"
      )?.dataset.nodeId;
      this.clearArticleBlockMoveIndicators();
      if (!targetBlock || !targetNodeId || !this.articleBlockMoveTargetAllowed(pending, targetNodeId, targetBlock.dataset.blockId)) return;
      const rect = targetBlock.getBoundingClientRect();
      targetBlock.addClass(event.clientY < rect.top + rect.height / 2
        ? "is-article-block-drop-before"
        : "is-article-block-drop-after");
    };
    this.articleEl.addEventListener("click", articleClickMoveTarget, true);
    this.articleEl.addEventListener("mousemove", articleBlockMovePointer, true);
    this.cleanupCallbacks.push(() => {
      this.outlineEl.removeEventListener("contextmenu", pageContextMenu);
      this.articleEl.removeEventListener("contextmenu", pageContextMenu);
      this.articleEl.removeEventListener("click", articleClickMoveTarget, true);
      this.articleEl.removeEventListener("mousemove", articleBlockMovePointer, true);
    });

    const modeGroup = this.toolbarEl.createDiv({ cls: "mms-mode-switcher" });
    for (const mode of this.options.visibleModes) {
      const button = modeGroup.createEl("button", {
        cls: "mms-mode-button",
        attr: { type: "button", "aria-label": `${DISPLAY_MODE_LABELS[mode]}模式` }
      });
      setIcon(button, DISPLAY_MODE_ICONS[mode]);
      button.createSpan({ text: DISPLAY_MODE_LABELS[mode] });
      button.addEventListener("click", () => this.setDisplayMode(mode));
      this.modeButtons.set(mode, button);
    }
    this.lockButton = this.addToolbarButton("lock", "lock-open", "切换阅读 / 编辑模式", () => this.toggleReadOnly());
    this.addToolbarButton("undo", "undo-2", "撤销（Ctrl/Cmd+Z）", () => this.undo(), true);
    this.addToolbarButton("redo", "redo-2", "重做（Ctrl/Cmd+Y）", () => this.redo(), true);
    this.addToolbarButton("add-child", "plus-circle", "添加子节点（Tab）", () => this.addChild(), true);
    this.addToolbarButton("add-sibling", "list-plus", "添加同级节点（Enter）", () => this.addSibling(), true);
    this.addToolbarButton("edit", "pencil", "编辑节点（F2）", () => this.editSelected(), true);
    this.addToolbarButton("duplicate", "copy-plus", "克隆分支（Ctrl/Cmd+D）", () => this.duplicateSelected(), true);
    this.addToolbarButton("delete", "trash-2", "删除节点（Delete）", () => this.deleteSelected(), true);
    this.addToolbarButton("collapse", "fold-vertical", "展开/收起节点", () => this.toggleCollapse());
    this.addToolbarButton("collapse-all", "chevrons-up-down", "展开/折叠全部子项", () => this.toggleAllNodesCollapsed());
    this.addToolbarButton("fit", "maximize", "适应画布", () => this.fitToView());
    this.addToolbarButton("layout", "git-fork", "切换单侧/双侧布局", () => this.toggleLayout(), true);
    this.addToolbarButton("table", "table-2", "插入或编辑表格", () => this.editTable(), true);
    this.addToolbarButton("code", "code-2", "插入代码", () => this.editCode(), true);
    this.addToolbarButton("image", "image-plus", "粘贴图片到当前节点（Ctrl/Cmd+V）", () => new Notice("先复制图片，再选中节点并按 Ctrl/Cmd+V"), true);
    this.addToolbarButton("screenshot", "scan-line", `截图（${this.options.screenshotShortcut || "Ctrl+Shift+S"}）`, () => void this.captureScreenshot(false));
    this.addToolbarButton("screenshot-recognize", "scan-text", `截图并识别（${this.options.screenshotRecognizeShortcut || "Ctrl+Shift+R"}）`, () => void this.captureScreenshot(true));
    if (this.options.questionNodesEnabled) this.addToolbarButton("question", "file-plus-2", "新建题目子节点", () => this.addQuestionChild(), true);
    this.addToolbarButton("submap", "network", "创建或进入子导图", () => void this.createOrOpenSubmap());
    this.addToolbarButton("search", "search", "搜索当前导图及全部子导图（Ctrl/Cmd+F）", () => this.openSearch());
    this.addToolbarButton("global-search", "file-search", "全局搜索所有导图", () => this.callbacks.onGlobalSearch());
    this.aiButton = this.addToolbarButton("ai", "sparkles", "询问 AI（当前页面，Ctrl/Cmd+Shift+A）", () => this.askAi());
    this.updateAiScopeButton();
    this.addToolbarButton("appearance", "palette", "主题与外观", () => this.editAppearance());
    this.articleLandingButton = this.addToolbarButton("article-landing", "list-tree", "切换目录 / 原始文章", () => this.toggleArticleLanding());
    this.addToolbarButton("markdown", "file-text", "查看 Markdown 大纲", () => this.showOutline());
    this.addToolbarButton("import-export", "arrow-left-right", "导入与导出", () => this.showImportExport());

    this.applyToolbarOrder();
    this.updateToolbarAvailability(false);
    const spacer = this.toolbarEl.createSpan({ cls: "mmc-toolbar-spacer" });
    spacer.setAttr("aria-hidden", "true");
    this.zoomControlEl = this.toolbarEl.createDiv({ cls: "mmc-zoom-control" });
    this.zoomControlEl.toggleClass("is-hidden", this.currentMode !== "mindmap");
    const zoomOut = this.zoomControlEl.createEl("button", { cls: "clickable-icon mmc-zoom-step", attr: { type: "button", "aria-label": "缩小" } });
    setIcon(zoomOut, "minus");
    zoomOut.addEventListener("click", () => { this.setZoom(this.zoom / 1.15); this.focus(); });
    this.zoomStatusEl = this.zoomControlEl.createEl("input", {
      cls: "mmc-zoom-status mmc-zoom-input",
      attr: { type: "text", inputmode: "decimal", "aria-label": "输入缩放百分比" }
    });

    this.viewportController.zoomStatusEl = this.zoomStatusEl;    this.zoomStatusEl.value = "100%";
    this.zoomStatusEl.addEventListener("change", () => this.applyZoomInput());
    this.zoomStatusEl.addEventListener("focus", () => this.zoomStatusEl.select());
    this.zoomStatusEl.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") this.zoomStatusEl.blur();
      if (event.key === "Escape") {
        this.applyTransform();
        this.zoomStatusEl.blur();
      }
    });
    const zoomIn = this.zoomControlEl.createEl("button", { cls: "clickable-icon mmc-zoom-step", attr: { type: "button", "aria-label": "放大" } });
    setIcon(zoomIn, "plus");
    zoomIn.addEventListener("click", () => { this.setZoom(this.zoom * 1.15); this.focus(); });
    this.statusEl = this.toolbarEl.createSpan({ cls: "mmc-save-status", text: "已保存" });

    const removeNativeToolbarTooltip = (event: PointerEvent): void => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      const control = target?.closest<HTMLElement>("button[title], input[title], [role='button'][title]");
      if (!control || !this.toolbarEl.contains(control)) return;
      const label = control.getAttribute("title")?.trim();
      if (label && !control.getAttribute("aria-label")) control.setAttribute("aria-label", label);
      control.removeAttribute("title");
    };
    this.toolbarEl.addEventListener("pointerover", removeNativeToolbarTooltip, true);
    this.cleanupCallbacks.push(() => this.toolbarEl.removeEventListener("pointerover", removeNativeToolbarTooltip, true));

    const keydown = (event: KeyboardEvent): void => this.handleKeydown(event);
    this.rootEl.addEventListener("keydown", keydown, true);
    // Keep the resize affordance in sync with the live modifier state. Keyup
    // can be lost when the app window blurs, so pointer events and blur also
    // clear stale Shift state.
    const syncResizeModifier = (trackEvent: KeyboardEvent | PointerEvent): void => {
      this.rootEl.toggleClass("is-shift-held", trackEvent.shiftKey);
    };
    const clearResizeModifier = (): void => this.rootEl.removeClass("is-shift-held");
    document.addEventListener("keydown", syncResizeModifier);
    document.addEventListener("keyup", syncResizeModifier);
    this.rootEl.addEventListener("pointermove", syncResizeModifier, true);
    this.rootEl.addEventListener("pointerover", syncResizeModifier, true);
    window.addEventListener("blur", clearResizeModifier);
    document.addEventListener("visibilitychange", clearResizeModifier);
    this.cleanupCallbacks.push(() => {
      document.removeEventListener("keydown", syncResizeModifier);
      document.removeEventListener("keyup", syncResizeModifier);
      this.rootEl.removeEventListener("pointermove", syncResizeModifier, true);
      this.rootEl.removeEventListener("pointerover", syncResizeModifier, true);
      window.removeEventListener("blur", clearResizeModifier);
      document.removeEventListener("visibilitychange", clearResizeModifier);
    });

        this.cleanupCallbacks.push(() => this.rootEl.removeEventListener("keydown", keydown, true));

    const paste = (event: ClipboardEvent): void => { void this.handlePaste(event); };
    this.rootEl.addEventListener("paste", paste);
    this.cleanupCallbacks.push(() => this.rootEl.removeEventListener("paste", paste));

    const wheel = (event: WheelEvent): void => {
      const wheelTarget = event.target as HTMLElement;
      if (wheelTarget.closest(".mmc-node-table-wrap, .mmc-code-block")) return;
      event.preventDefault();
      // Shift+???????????????
      if (event.shiftKey) {
        const rect = this.viewportEl.getBoundingClientRect();
        const pointerX = event.clientX - rect.left - rect.width / 2;
        const pointerY = event.clientY - rect.top - rect.height / 2;
        const oldZoom = this.zoom;
        const nextZoom = this.clampZoom(this.zoom * (event.deltaY < 0 ? 1.1 : 0.9));
        const worldX = (pointerX - this.panX) / oldZoom;
        const worldY = (pointerY - this.panY) / oldZoom;
        this.zoom = nextZoom;
        this.panX = pointerX - worldX * nextZoom;
        this.panY = pointerY - worldY * nextZoom;
        this.mindMapViewportInitialized = true;
        this.applyTransform();
        return;
      }
      if (this.options.twoFingerGestureAction === "pan") {
        this.panX -= event.deltaX;
        this.panY -= event.deltaY;
        this.mindMapViewportInitialized = true;
        this.applyTransform();
        return;
      }
      const rect = this.viewportEl.getBoundingClientRect();
      const pointerX = event.clientX - rect.left - rect.width / 2;
      const pointerY = event.clientY - rect.top - rect.height / 2;
      const oldZoom = this.zoom;
      const nextZoom = this.clampZoom(this.zoom * (event.deltaY < 0 ? 1.1 : 0.9));
      const worldX = (pointerX - this.panX) / oldZoom;
      const worldY = (pointerY - this.panY) / oldZoom;
      this.zoom = nextZoom;
      this.panX = pointerX - worldX * nextZoom;
      this.panY = pointerY - worldY * nextZoom;
      this.mindMapViewportInitialized = true;
      this.applyTransform();
    };
    this.viewportEl.addEventListener("wheel", wheel, { passive: false });
    this.cleanupCallbacks.push(() => this.viewportEl.removeEventListener("wheel", wheel));

    const pointerDown = (event: PointerEvent): void => {
      const target = event.target as HTMLElement;
      if (target.closest(".mmc-node, .mmc-canvas-breadcrumb")) return;
      if (event.button !== 0 && event.button !== 1) return;
      if (event.pointerType === "touch") {
        event.preventDefault();
        this.touchPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        this.viewportEl.setPointerCapture(event.pointerId);
        if (this.touchPointers.size >= 2) {
          this.panning = false;
          this.viewportEl.removeClass("is-panning");
          this.beginTwoFingerGesture();
        } else {
          this.panning = true;
          this.panStart = { x: event.clientX, y: event.clientY, panX: this.panX, panY: this.panY };
          this.viewportEl.addClass("is-panning");
          this.selectNode(null);
        }
        return;
      }
      if (event.button === 0 && (event.ctrlKey || event.metaKey)) {
        const viewportRect = this.viewportEl.getBoundingClientRect();
        const startX = event.clientX - viewportRect.left;
        const startY = event.clientY - viewportRect.top;
        const baseSelection = new Set(this.selectedIds);
        if (this.selectedId) baseSelection.add(this.selectedId);
        baseSelection.delete(this.document.root.id);
        const marquee = this.viewportEl.createDiv({ cls: "mmc-selection-marquee" });
        marquee.style.left = `${startX}px`;
        marquee.style.top = `${startY}px`;
        this.viewportEl.setPointerCapture(event.pointerId);
        const moveSelection = (moveEvent: PointerEvent): void => {
          const currentX = moveEvent.clientX - viewportRect.left;
          const currentY = moveEvent.clientY - viewportRect.top;
          marquee.style.left = `${Math.min(startX, currentX)}px`;
          marquee.style.top = `${Math.min(startY, currentY)}px`;
          marquee.style.width = `${Math.abs(currentX - startX)}px`;
          marquee.style.height = `${Math.abs(currentY - startY)}px`;
          const left = Math.min(event.clientX, moveEvent.clientX);
          const right = Math.max(event.clientX, moveEvent.clientX);
          const top = Math.min(event.clientY, moveEvent.clientY);
          const bottom = Math.max(event.clientY, moveEvent.clientY);
          this.selectedIds.clear();
          for (const id of baseSelection) this.selectedIds.add(id);
          const nodeEls = this.mindMapNodeElements.values();
          for (const nodeEl of nodeEls) {
            const rect = nodeEl.getBoundingClientRect();
            if (rect.right >= left && rect.left <= right && rect.bottom >= top && rect.top <= bottom) {
              const id = nodeEl.dataset.nodeId;
              if (id && id !== this.document.root.id) this.selectedIds.add(id);
            }
          }
          let lastId = "";
          for (const id of this.selectedIds) lastId = id;
          this.selectedId = lastId;
          this.applySelectionClasses();
        };
        const finishSelection = (upEvent: PointerEvent): void => {
          this.viewportEl.removeEventListener("pointermove", moveSelection);
          this.viewportEl.removeEventListener("pointerup", finishSelection);
          this.viewportEl.removeEventListener("pointercancel", finishSelection);
          if (this.viewportEl.hasPointerCapture(upEvent.pointerId)) this.viewportEl.releasePointerCapture(upEvent.pointerId);
          marquee.remove();
        };
        this.viewportEl.addEventListener("pointermove", moveSelection);
        this.viewportEl.addEventListener("pointerup", finishSelection);
        this.viewportEl.addEventListener("pointercancel", finishSelection);
        return;
      }
      this.panning = true;
      this.panStart = { x: event.clientX, y: event.clientY, panX: this.panX, panY: this.panY };
      this.viewportEl.setPointerCapture(event.pointerId);
      this.viewportEl.addClass("is-panning");
      this.selectNode(null);
    };
    const pointerMove = (event: PointerEvent): void => {
      if (event.pointerType === "touch" && this.touchPointers.has(event.pointerId)) {
        this.touchPointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (this.touchPointers.size >= 2) {
          this.updateTwoFingerGesture();
          return;
        }
      }
      if (!this.panning) return;
      this.panX = this.panStart.panX + event.clientX - this.panStart.x;
      this.panY = this.panStart.panY + event.clientY - this.panStart.y;
      this.mindMapViewportInitialized = true;
      this.applyTransform();
    };
    const pointerUp = (event: PointerEvent): void => {
      if (event.pointerType === "touch" && this.touchPointers.delete(event.pointerId)) {
        if (this.viewportEl.hasPointerCapture(event.pointerId)) this.viewportEl.releasePointerCapture(event.pointerId);
        this.touchGesture = null;
        const remainingPointer = this.touchPointers.values().next().value as { x: number; y: number } | undefined;
        if (remainingPointer) {
          this.panning = true;
          this.panStart = { x: remainingPointer.x, y: remainingPointer.y, panX: this.panX, panY: this.panY };
          this.viewportEl.addClass("is-panning");
        } else {
          this.panning = false;
          this.viewportEl.removeClass("is-panning");
        }
        return;
      }
      if (!this.panning) return;
      this.panning = false;
      if (this.viewportEl.hasPointerCapture(event.pointerId)) this.viewportEl.releasePointerCapture(event.pointerId);
      this.viewportEl.removeClass("is-panning");
    };
    this.viewportEl.addEventListener("pointerdown", pointerDown);
    this.viewportEl.addEventListener("pointermove", pointerMove);
    this.viewportEl.addEventListener("pointerup", pointerUp);
    this.viewportEl.addEventListener("pointercancel", pointerUp);
    const canvasContextMenu = (event: MouseEvent): void => {
      const target = event.target as HTMLElement;
      if (target.closest(".mmc-node, .mmc-canvas-breadcrumb")) return;
      event.preventDefault();
      this.aiScopeNodeId = null;
      this.updateAiScopeButton();
      this.openAllNodesContextMenu(event);
    };
    this.viewportEl.addEventListener("contextmenu", canvasContextMenu);
    this.cleanupCallbacks.push(() => {
      this.viewportEl.removeEventListener("pointerdown", pointerDown);
      this.viewportEl.removeEventListener("pointermove", pointerMove);
      this.viewportEl.removeEventListener("pointerup", pointerUp);
      this.viewportEl.removeEventListener("pointercancel", pointerUp);
      this.viewportEl.removeEventListener("contextmenu", canvasContextMenu);
    });

    this.resizeObserver = new ResizeObserver((entries) => {
      if (entries.some((entry) => entry.target === this.viewportEl)) this.applyTransform();
      if (entries.some((entry) => entry.target === this.rootEl)) this.updateArticleMiniMapVisibility();
      let nodeSizeChanged = false;
      for (const entry of entries) {
        const target = entry.target;
        if (!(target instanceof HTMLElement) || !target.hasClass("mmc-node")) continue;
        const nodeId = target.dataset.nodeId;
        if (!nodeId) continue;
        const next = { width: target.offsetWidth, height: target.offsetHeight };
        const previous = this.observedMindMapNodeSizes.get(nodeId);
        this.observedMindMapNodeSizes.set(nodeId, next);
        if (!previous
          || Math.abs(previous.width - next.width) > 0.5
          || Math.abs(previous.height - next.height) > 0.5) nodeSizeChanged = true;
      }
      if (nodeSizeChanged) {
        this.scheduleMeasuredMindMapLayout();
      }
    });
    this.resizeObserver.observe(this.viewportEl);
    this.resizeObserver.observe(this.rootEl);
  }

  /**
   * 解析并确定mode，并保持模型、界面和持久化状态的一致性。
   *
   * @param preferred 该参数用于 resolve mode 流程中的输入或控制。
   * @returns 当前操作生成、查找或规范化后的结果。
   */
  private resolveMode(preferred: DisplayMode): DisplayMode {
    if (this.options.visibleModes.includes(preferred)) return preferred;
    return this.options.visibleModes[0] ?? "mindmap";
  }

  /**
   * 执行“persist read only state”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   */
  private persistReadOnlyState(): void {
    this.document.view = { ...(this.document.view ?? {}), readOnly: this.readOnly };
    delete this.document.view.mode;
    this.invalidateDocumentSnapshotJson();
    if (this.readOnlyPersistTimer !== null) window.clearTimeout(this.readOnlyPersistTimer);
    // State changes must not wait for a full document clone and serialization
    // before the lock icon and existing content become interactive.
    this.readOnlyPersistTimer = window.setTimeout(() => {
      this.readOnlyPersistTimer = null;
      this.notifyDocumentChange("none");
      this.markSaving();
    }, 0);
  }

  /** Persists article mode's own lock state without writing it into the current mind-map document. */
  private rememberArticleReadOnlyState(): void {
    if (this.currentMode !== "article" || this.options.articleLastReadOnly === this.readOnly) return;
    this.options = { ...this.options, articleLastReadOnly: this.readOnly };
    void this.callbacks.onArticleReadOnlyChange(this.readOnly);
  }

  /** Updates edit affordances in the existing DOM without rebuilding the map or article. */
  private applyReadOnlyStateToRenderedContent(): void {
    if (this.readOnly) this.articleEl.querySelectorAll(".is-selected, .is-multi-selected")
      .forEach((element) => element.removeClasses(["is-selected", "is-multi-selected"]));
    this.rootEl.querySelectorAll<HTMLElement>("[data-mms-inline-editable='true']").forEach((element) => {
      // Edit mode uses click-to-activate lines. Keeping inactive lines as
      // ordinary text preserves the reading layout and avoids interception by
      // thousands of contenteditable elements.
      element.contentEditable = "false";
      element.removeClass("is-inline-editing");
      this.clearInlineEditingAccessibility(element);
    });
    if (this.currentMode !== "mindmap") return;
    for (const nodeEl of this.mindMapNodeElements.values()) {
      nodeEl.draggable = !this.readOnly && !nodeEl.hasClass("is-root");
    }
  }

  /**
   * 执行“update mode ui”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   */
  private updateModeUi(): void {
    const readingContextLoading = this.currentMode === "reading" && !this.options.articleContextReady;
    for (const [mode, button] of this.modeButtons) {
      const loading = mode === "reading" && readingContextLoading;
      const label = loading ? "通读模式，正在解析" : `${DISPLAY_MODE_LABELS[mode]}模式`;
      button.toggleClass("is-active", mode === this.currentMode);
      button.toggleClass("is-loading", loading);
      button.setAttr("aria-label", label);
      button.removeAttribute("title");
      if (loading) button.setAttribute("aria-busy", "true");
      else button.removeAttribute("aria-busy");
    }
    const isArticle = this.currentMode === "article";
    const hasLandingChoice = isArticle && this.options.showArticleToc;
    if (hasLandingChoice) {
      const showingArticle = this.document.view?.articleLandingMode === "article";
      this.articleLandingButton.setAttr("aria-label", showingArticle ? "显示目录" : "显示原始文章");
      this.articleLandingButton.removeAttribute("title");
      this.articleLandingButton.empty();
      setIcon(this.articleLandingButton, showingArticle ? "list-tree" : "file-text");
      this.articleLandingButton.toggleClass("is-active", showingArticle);
    }
    this.lockButton.empty();
    setIcon(this.lockButton, this.readOnly ? "lock" : "lock-open");
    this.lockButton.setAttr("aria-label", this.readOnly ? "当前为阅读模式，点击切换到编辑模式" : "当前可编辑，点击切换到阅读模式");
    this.lockButton.removeAttribute("title");
    this.lockButton.toggleClass("is-active", this.readOnly);
    this.rootEl.toggleClass("is-read-only", this.readOnly);
    this.rootEl.toggleClass("is-reading", this.readOnly);
    this.zoomControlEl?.toggleClass("is-hidden", this.currentMode !== "mindmap");
    for (const control of this.editControls) {
      if (control.dataset.toolbarId) continue;
      if (control instanceof HTMLButtonElement || control instanceof HTMLInputElement || control instanceof HTMLSelectElement) control.disabled = this.readOnly;
      control.toggleClass("is-read-only-disabled", this.readOnly);
    }
    this.updateToolbarAvailability();
  }

  /**
   * 执行“ensure editable”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   * @returns 操作条件是否成立或处理是否成功。
   */
  private ensureEditable(): boolean {
    if (!this.readOnly) return true;
    new Notice("当前为阅读模式，请先点击锁按钮切换到编辑模式");
    return false;
  }

  /**
   * 执行“clear image load timers”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   */
  private clearImageLoadTimers(): void {
    for (const timer of this.imageLoadTimers) window.clearTimeout(timer);
    this.imageLoadTimers.clear();
  }

  /**
   * Computes tree-dependent toolbar state in one traversal so each toolbar item
   * does not independently rescan a large document.
   *
   * @returns Shared availability facts for the current toolbar refresh.
   */
  private toolbarAvailabilityContext(): ToolbarAvailabilityContext {
    const index = this.currentNodeTreeIndex();
    let selectedNonRootCount = 0;
    for (const id of this.selectedIds) {
      if (id !== this.document.root.id && index.byId.has(id)) selectedNonRootCount += 1;
    }
    const editableSurface = this.currentMode === "mindmap" || this.currentMode === "outline" || this.currentMode === "article";
    return {
      selected: this.selectedId ? index.byId.get(this.selectedId) ?? null : null,
      selectedNonRootCount,
      hasCollapsibleNodes: index.hasCollapsibleNodes,
      canEdit: editableSurface && !this.readOnly
    };
  }

  /**
   * Returns whether one configured toolbar action can perform a meaningful operation now.
   *
   * @param id Toolbar action being evaluated.
   * @param context Tree-dependent facts shared by every action in this refresh.
   * @returns Whether the action should be visible and enabled.
   */
  private toolbarItemAvailable(
    id: ToolbarItemId,
    context: ToolbarAvailabilityContext
  ): boolean {
    const { selected, selectedNonRootCount, hasCollapsibleNodes, canEdit } = context;
    switch (id) {
      case "lock": return this.currentMode !== "question-bank";
      case "undo": return canEdit && this.history.canUndo();
      case "redo": return canEdit && this.history.canRedo();
      case "add-child": return canEdit;
      case "add-sibling": return canEdit && this.selectedIds.size <= 1 && Boolean(selected && selected.id !== this.document.root.id);
      case "edit": return canEdit && Boolean(selected);
      case "duplicate": return canEdit && this.selectedIds.size <= 1 && Boolean(selected && selected.id !== this.document.root.id);
      case "delete": return canEdit && selectedNonRootCount > 0;
      case "collapse": return this.currentMode === "mindmap" && Boolean(selected?.children.length);
      case "collapse-all": return this.currentMode === "mindmap" && hasCollapsibleNodes;
      case "fit": return this.currentMode === "mindmap";
      case "layout": return this.currentMode === "mindmap" && canEdit;
      case "table":
      case "code":
      case "image": return canEdit;
      case "screenshot":
      case "screenshot-recognize": return true;
      case "question": return canEdit && this.options.questionNodesEnabled;
      case "submap": {
        if (this.currentMode !== "mindmap") return false;
        const target = selected ?? this.document.root;
        return Boolean(target.submap) || canEdit;
      }
      case "search":
      case "global-search":
      case "ai":
      case "appearance":
      case "markdown":
      case "import-export": return true;
      case "article-landing": return this.currentMode === "article" && this.options.showArticleToc;
    }
  }

  /**
   * Hides actions that cannot currently run and marks visual group starts after
   * filtering, so the toolbar contracts smoothly instead of leaving disabled icons.
   */
  private updateToolbarAvailability(animate = true): void {
    if (!this.toolbarEl) return;
    if (!animate) this.toolbarEl.removeClass("is-toolbar-ready");
    const buttons = Array.from(this.toolbarEl.querySelectorAll<HTMLButtonElement>("[data-toolbar-id]"));
    const availabilityContext = this.toolbarAvailabilityContext();
    for (const button of buttons) {
      const id = button.dataset.toolbarId as ToolbarItemId | undefined;
      if (!id) continue;
      const visible = this.options.visibleToolbarItems.includes(id) && this.toolbarItemAvailable(id, availabilityContext);
      button.toggleClass("is-hidden", !visible);
      button.disabled = !visible;
      button.removeAttribute("title");
      if (visible) {
        button.removeAttribute("aria-hidden");
        button.removeAttribute("tabindex");
      } else {
        button.setAttribute("aria-hidden", "true");
        button.tabIndex = -1;
      }
      button.toggleClass("is-toolbar-group-start", false);
    }
    const visibleButtons = buttons.filter((button) => !button.hasClass("is-hidden"));
    let previousGroup: string | null = null;
    for (const button of visibleButtons) {
      const id = button.dataset.toolbarId as ToolbarItemId;
      const group = TOOLBAR_GROUPS[id];
      if (group !== previousGroup) button.addClass("is-toolbar-group-start");
      previousGroup = group;
    }
    if (!animate) window.requestAnimationFrame(() => this.toolbarEl.addClass("is-toolbar-ready"));
  }

  /** 更新 AI 工具栏提示，使用户知道下一次提问会使用页面还是右键节点。 */
  private updateAiScopeButton(): void {
    if (!this.aiButton) return;
    const node = this.aiScopeNodeId ? this.nodeById(this.aiScopeNodeId) : null;
    const label = node
      ? `询问 AI（节点分支：${nodePlainText(node) || "未命名节点"}）`
      : "询问 AI（当前页面，Ctrl/Cmd+Shift+A）";
    this.aiButton.setAttr("aria-label", label);
    this.aiButton.removeAttribute("title");
    this.aiButton.toggleClass("has-node-scope", Boolean(node));
  }

  /**
   * 添加toolbar button，并保持模型、界面和持久化状态的一致性。
   *
   * @param id 工具栏项目设置标识。
   * @param icon 该参数用于 add toolbar button 流程中的输入或控制。
   * @param label 该参数用于 add toolbar button 流程中的输入或控制。
   * @param action 该参数用于 add toolbar button 流程中的输入或控制。
   * @param editOnly 该参数用于 add toolbar button 流程中的输入或控制。
   * @returns 当前操作生成、查找或规范化后的结果。
   */
  private addToolbarButton(id: ToolbarItemId, icon: string, label: string, action: () => void, editOnly = false): HTMLButtonElement {
    const button = this.toolbarEl.createEl("button", { cls: "clickable-icon mmc-toolbar-button", attr: { "aria-label": label, type: "button" } });
    button.dataset.toolbarId = id;
    setIcon(button, icon);
    button.addClass("is-hidden");
    if (editOnly) {
      button.addClass("mms-edit-only-control");
      this.editControls.push(button);
    }
    button.addEventListener("click", () => {
      if (editOnly && this.readOnly) return;
      action();
      this.focus();
    });
    return button;
  }

  /**
   * Applies the user-defined order to toolbar buttons.
   */
  private applyToolbarOrder(): void {
    const buttons = new Map<string, HTMLButtonElement>();
    for (const button of Array.from(this.toolbarEl.querySelectorAll<HTMLButtonElement>("[data-toolbar-id]"))) {
      const id = button.dataset.toolbarId;
      if (id) buttons.set(id, button);
    }
    for (const separator of Array.from(this.toolbarEl.querySelectorAll(".mmc-toolbar-separator"))) separator.remove();
    for (const id of normalizeToolbarItemOrder(this.options.toolbarItemOrder)) {
      const button = buttons.get(id);
      if (button) this.toolbarEl.appendChild(button);
    }
  }

  /**
   * 读取并返回appearance，并保持模型、界面和持久化状态的一致性。
   * @returns 当前操作生成、查找或规范化后的结果。
   */
  private getAppearance(): MindMapAppearance {
    return mergeAppearance(this.options.defaultAppearance, this.document.appearance);
  }

  /**
   * 执行“font family css”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   *
   * @param appearance 导图外观配置。
   * @returns 计算、解析或序列化后的字符串结果。
   */
  private fontFamilyCss(appearance: MindMapAppearance): string {
    if (appearance.fontFamily === "serif") return 'Georgia, "Times New Roman", serif';
    if (appearance.fontFamily === "mono") return '"SFMono-Regular", Consolas, "Liberation Mono", monospace';
    if (appearance.fontFamily === "custom" && appearance.customFont?.trim()) return `"${appearance.customFont.trim().replaceAll('"', '')}", sans-serif`;
    if (appearance.fontFamily === "sans") return 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    return "var(--font-interface)";
  }

  /**
   * 应用appearance，并保持模型、界面和持久化状态的一致性。
   *
   * @param appearance 导图外观配置。
   */
  private applyAppearance(appearance: MindMapAppearance): void {
    const setOrRemove = (name: string, value: string | undefined): void => {
      if (value) this.rootEl.style.setProperty(name, value);
      else this.rootEl.style.removeProperty(name);
    };
    setOrRemove("--mmc-canvas", appearance.backgroundColor);
    setOrRemove("--mmc-pattern-color", appearance.patternColor);
    setOrRemove("--mmc-edge", appearance.edgeColor);
    setOrRemove("--mmc-root-bg", appearance.rootColor);
    setOrRemove("--mmc-root-text", appearance.rootTextColor);
    setOrRemove("--mmc-node-bg", appearance.nodeColor);
    setOrRemove("--mmc-node-text", appearance.textColor);
    setOrRemove("--mmc-node-border", appearance.nodeBorderColor);
    this.rootEl.style.setProperty("--mmc-font-family", this.fontFamilyCss(appearance));
    this.rootEl.style.setProperty("--mmc-edge-width", `${appearance.edgeWidth ?? 2.2}px`);
    this.rootEl.style.setProperty("--mmc-node-border-width", `${appearance.nodeBorderWidth ?? 1}px`);
    this.rootEl.dataset.nodeVisualStyle = appearance.nodeVisualStyle ?? "card";
    this.viewportEl.toggleClass("pattern-grid", appearance.backgroundPattern === "grid");
    this.viewportEl.toggleClass("pattern-dots", appearance.backgroundPattern === "dots");
    this.viewportEl.toggleClass("pattern-none", !appearance.backgroundPattern || appearance.backgroundPattern === "none");
  }

  /**
   * 在画布左上角或文档顶部渲染父子导图导航。导图模式使用固定悬浮面包屑，文章和大纲模式使用文档流导航，均保持当前全局显示模式。
   * @remarks 这是关键流程函数；修改时应同步检查调用方、数据兼容、撤销保存链路以及对应自动测试。
   */
  private renderNavigation(): void {
    this.navigationBarEl.empty();
    this.canvasBreadcrumbEl.empty();
    const navigation = this.document.navigation;
    const hasParent = Boolean(navigation?.parentPath);
    const showNavigationBar = hasParent && this.currentMode !== "mindmap";
    const showCanvasBreadcrumb = hasParent && this.currentMode === "mindmap";
    this.navigationBarEl.toggleClass("is-hidden", !showNavigationBar);
    this.canvasBreadcrumbEl.toggleClass("is-hidden", !showCanvasBreadcrumb);
    if (!navigation?.parentPath) return;

    const parentTitle = navigation.parentTitle
      ?? navigation.parentPath.split("/").at(-1)?.replace(/\.mindmap$/i, "")
      ?? "父导图";
    const currentTitle = nodePlainText(this.document.root) || this.document.title || "当前导图";
    const returnTitle = navigation.parentNodeText
      ? `返回父导图：${parentTitle}（来源节点：${navigation.parentNodeText}）`
      : `返回父导图：${parentTitle}`;
    const openParent = (): void => {
      const destinationIntent = resolveParentReturnIntent(this.currentMode);
      this.callbacks.onDebugLog("navigation", "return-parent-click", {
        currentFilePath: this.options.currentFilePath,
        parentPath: navigation.parentPath,
        parentNodeId: navigation.parentNodeId,
        parentNodeText: navigation.parentNodeText,
        currentMode: this.currentMode,
        destinationIntent
      });
      if (destinationIntent === "article-directory") {
        void this.navigateWithTransition(
          () => this.callbacks.onOpenArticleDirectory(navigation.parentPath, navigation.parentNodeId),
          "正在返回目录…",
          "正在保存当前位置并加载主导图目录"
        );
        return;
      }
      void this.navigateWithTransition(
        () => this.callbacks.onOpenMindMap(navigation.parentPath, navigation.parentNodeId),
        "正在返回父导图…",
        "正在保存当前位置并恢复父导图页面"
      );
    };

    if (showCanvasBreadcrumb) {
      const shell = this.canvasBreadcrumbEl.createDiv({ cls: "mmc-canvas-breadcrumb-shell" });
      const backButton = shell.createEl("button", {
        cls: "mmc-canvas-breadcrumb-back",
        attr: { type: "button", title: returnTitle, "aria-label": returnTitle }
      });
      setIcon(backButton, "arrow-left");
      backButton.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        openParent();
      });

      const trail = shell.createDiv({ cls: "mmc-canvas-breadcrumb-trail" });
      const parent = trail.createEl("button", {
        cls: "mmc-canvas-breadcrumb-parent",
        text: parentTitle,
        attr: { type: "button", title: returnTitle }
      });
      parent.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        openParent();
      });
      trail.createSpan({ cls: "mmc-canvas-breadcrumb-separator", text: "›" });
      trail.createSpan({ cls: "mmc-canvas-breadcrumb-current", text: currentTitle });
      shell.setAttr("title", navigation.parentPath);
    }

    if (!showNavigationBar) return;
    const button = this.navigationBarEl.createEl("button", {
      cls: "mmc-parent-navigation-button",
      attr: { type: "button", title: returnTitle }
    });
    setIcon(button, "arrow-left");
    const labels = button.createDiv({ cls: "mmc-parent-navigation-labels" });
    labels.createDiv({ cls: "mmc-parent-navigation-title", text: `返回父导图：${parentTitle}` });
    if (navigation.parentNodeText) labels.createDiv({ cls: "mmc-parent-navigation-node", text: `来源节点：${navigation.parentNodeText}` });
    button.addEventListener("click", openParent);
    this.navigationBarEl.createDiv({ cls: "mmc-parent-navigation-path", text: navigation.parentPath });
  }

  /**
   * 更新指定文字块；未提供块标识时兼容更新节点的首个文字块。
   *
   * @param node 当前处理的节点。
   * @param value 编辑器读取出的纯文本和富文本数据。
   * @param blockId 需要更新的文字块标识。
   */
  private updateNodeTextBlock(
    node: MindMapNode,
    value: { text: string; richText?: MindMapTextContentBlock["richText"] },
    blockId?: string
  ): void {
    const next = value.text.replace(/\s+/g, " ").trim();
    const normalized = normalizeMarkdownRichText(value.richText, next);
    const blocks = nodeContentBlocks(node);
    const exactTextBlock = blockId
      ? blocks.find((block): block is MindMapTextContentBlock => block.type === "text" && block.id === blockId)
      : blocks.find((block): block is MindMapTextContentBlock => block.type === "text");
    // Legacy/imported nodes can still reach the renderer without a persisted
    // content array. nodeContentBlocks() then synthesizes a compatibility
    // block whose generated ID is different on the later blur event. Treat
    // that single legacy text block as the edited block instead of appending
    // the new value as a second paragraph.
    const textBlock = exactTextBlock ?? (
      blockId && !node.content?.length
        ? blocks.find((block): block is MindMapTextContentBlock => block.type === "text")
        : undefined
    );
    if (textBlock) {
      textBlock.text = normalized.text;
      textBlock.richText = normalized.richText;
    } else if (normalized.text) {
      const created: MindMapTextContentBlock = { id: blockId ?? newId(), type: "text", text: normalized.text, richText: normalized.richText };
      if (blockId) blocks.push(created);
      else blocks.unshift(created);
    }
    replaceNodeContentBlocks(node, blocks.filter((block) => block.type !== "text" || block.text.trim()));
    if (node.id === this.document.root.id && next) this.document.title = next;
  }

  /**
   * 创建并配置inline editable，并保持模型、界面和持久化状态的一致性。
   *
   * @param element 该参数用于 make inline editable 流程中的输入或控制。
   * @param node 当前处理的节点。
   * @param placeholder 该参数用于 make inline editable 流程中的输入或控制。
   */
  private makeInlineEditable(element: HTMLElement, node: MindMapNode, placeholder: string, blockId?: string): void {
    element.contentEditable = "false";
    element.dataset.mmsInlineEditable = "true";
    element.dataset.mmsEditLabel = placeholder;
    if (!element.textContent?.trim()) element.dataset.placeholder = placeholder;
    const currentValue = (): { text: string; richText?: MindMapTextContentBlock["richText"] } => {
      const liveNode = this.nodeById(node.id) ?? node;
      const liveBlock = blockId
        ? nodeContentBlocks(liveNode).find((block): block is MindMapTextContentBlock => block.type === "text" && block.id === blockId)
        : nodeContentBlocks(liveNode).find((block): block is MindMapTextContentBlock => block.type === "text");
      return { text: liveBlock?.text ?? nodePrimaryText(liveNode), richText: liveBlock?.richText };
    };
    let original = currentValue();
    let toolbar: SelectionFormatToolbarHandle | null = null;
    element.addEventListener("pointerdown", () => {
      if (this.readOnly || element.contentEditable === "true" || element.dataset.mmsExplicitEditOnly === "true") return;
      this.claimInlineEditInteraction(node.id, blockId);
      this.selectNode(node.id);
      this.activateInlineEditableFromPointer(element);
    });
    element.addEventListener("focus", () => {
      if (this.readOnly) return;
      this.claimInlineEditInteraction(node.id, blockId);
      this.applyInlineEditingAccessibility(element);
      original = currentValue();
      renderRichTextRuns(element, original.richText, original.text, false);
      element.addClass("is-inline-editing");
      this.callbacks.onDebugLog("editor", "inline-edit-focus", {
        nodeId: node.id,
        blockId,
        mode: this.currentMode,
        connected: element.isConnected,
        protectedInitialFocus: element.dataset.mmsProtectInitialFocus === "true"
      });
      toolbar ??= attachSelectionFormatToolbar({
        editor: element,
        shortcuts: this.options.richTextShortcuts,
        shortcutMatches: (event, shortcut) => this.shortcutMatches(event, shortcut)
      });
    });
    element.addEventListener("keydown", (event) => {
      if (this.readOnly) return;
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        element.blur();
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        element.dataset.mmsCancelInlineEdit = "true";
        element.blur();
      }
    });
    element.addEventListener("paste", (event) => {
      const text = event.clipboardData?.getData("text/plain") ?? "";
      const remoteImage = parseClipboardImageUrl(text, event.clipboardData?.getData("text/html") ?? "");
      if (remoteImage) {
        event.preventDefault();
        event.stopPropagation();
        const frozenNodeId = node.id;
        const frozenAfterBlockId = blockId;
        void (async (): Promise<void> => {
          const isImage = remoteImage.confident || await this.probeRemoteImageUrl(remoteImage.url);
          if (!isImage) {
            if (element.isConnected) document.execCommand("insertText", false, text);
            return;
          }
          element.blur();
          if (this.insertRemoteImageUrl(frozenNodeId, remoteImage.url, frozenAfterBlockId)) {
            new Notice("已识别图片链接并插入到当前节点");
          }
        })();
        return;
      }
      const copiedNodes = parseClipboardNodes(text);
      if (!copiedNodes || !/^\s*\{/.test(text)) return;
      event.preventDefault();
      document.execCommand("insertText", false, copiedNodes.map((copied) => nodePlainText(copied)).join("\n"));
    });
    element.addEventListener("blur", (event) => {
      if (this.readOnly) return;
      if (toolbar?.contains(event.relatedTarget)) return;
      const relatedTarget = event.relatedTarget instanceof HTMLElement
        ? {
          tag: event.relatedTarget.tagName.toLowerCase(),
          classes: Array.from(event.relatedTarget.classList).slice(0, 8),
          editable: event.relatedTarget.isContentEditable
        }
        : null;
      this.callbacks.onDebugLog("editor", "inline-edit-blur", {
        nodeId: node.id,
        blockId,
        mode: this.currentMode,
        connected: element.isConnected,
        protectedInitialFocus: element.dataset.mmsProtectInitialFocus === "true",
        relatedTarget
      });
      if (element.dataset.mmsProtectInitialFocus === "true") {
        window.requestAnimationFrame(() => {
          if (!element.isConnected || element.dataset.mmsProtectInitialFocus !== "true") return;
          element.focus({ preventScroll: true });
          this.callbacks.onDebugLog("editor", "inline-edit-refocus", { nodeId: node.id, blockId, mode: this.currentMode });
        });
        return;
      }
      element.removeClass("is-inline-editing");
      const cancelled = element.dataset.mmsCancelInlineEdit === "true";
      delete element.dataset.mmsCancelInlineEdit;
      const next = cancelled ? original : readRichTextEditor(element);
      element.contentEditable = "false";
      this.clearInlineEditingAccessibility(element);
      toolbar?.cleanup();
      toolbar = null;
      if (this.inlineEditingId === node.id) this.inlineEditingId = null;
      if (this.activeArticleBlock?.nodeId === node.id && this.activeArticleBlock.blockId === blockId) {
        this.activeArticleBlock = null;
      }
      // A node action can remove this node while its inline editor still owns
      // focus. Ignore the detached editor's late blur instead of writing the
      // deleted node back into the document or triggering a second redraw.
      if (!this.nodeById(node.id)) return;
      if (cancelled || (!next.text && node.id === this.document.root.id)
        || JSON.stringify(next) === JSON.stringify(original)) {
        renderRichTextRuns(element, original.richText, original.text);
        return;
      }
      this.mutateInlineText(node.id, () => {
        this.updateNodeTextBlock(node, next, blockId);
      });
      const committed = this.nodeById(node.id);
      if (!committed || !element.isConnected) return;
      const value = currentValue();
      renderRichTextRuns(element, value.richText, value.text);
    });
  }

  /**
   * Gives an explicit user edit precedence over a still-running semantic article navigation.
   *
   * Search jumps may keep a ResizeObserver-backed restore transaction alive for late image/font
   * layout. Once the user starts editing, that transaction and any queued edge expansion must no
   * longer move or replace the article window. The live contenteditable also becomes the guard
   * used by setOptions() to avoid rebuilding the article during delayed context refreshes.
   */
  private claimInlineEditInteraction(nodeId: string, blockId?: string): void {
    const activeRestoreTarget = this.activeReadingRestore?.resolved.nodeId ?? null;
    const pendingArticleTarget = this.pendingArticleFocusLocation?.nodeIds[0] ?? null;
    const hadWindowExpansion = this.articleWindowExpansionFrame !== null;
    this.cancelReadingLocationRestore();
    this.cancelArticleWindowExpansion();
    if (this.currentMode === "article") {
      this.pendingArticleFocusLocation = null;
      this.pendingLocationNavigationKey = null;
    }
    this.inlineEditingId = nodeId;
    this.activeArticleBlock = this.currentMode === "article" && blockId ? { nodeId, blockId } : null;
    this.callbacks.onDebugLog("editor", "inline-edit-claim", {
      nodeId,
      blockId,
      mode: this.currentMode,
      activeRestoreTarget,
      pendingArticleTarget,
      hadWindowExpansion
    });
  }

  /**
   * Activates a line from the user's pointer without stealing the browser's click-position caret.
   *
   * The pointer's native default action chooses the caret location. A short focus handoff guard
   * only covers host/modal cleanup occurring in the same interaction; intentional later blur keeps
   * the normal commit path.
   */
  private activateInlineEditableFromPointer(element: HTMLElement): void {
    this.activateInlineEditable(element, false);
    const protectInitialFocus = this.currentMode === "article";
    if (protectInitialFocus) element.dataset.mmsProtectInitialFocus = "true";
    this.callbacks.onDebugLog("editor", "inline-edit-pointer-activate", {
      mode: this.currentMode,
      connected: element.isConnected,
      protectInitialFocus,
      activeRestoreTarget: this.activeReadingRestore?.resolved.nodeId ?? null
    });
    if (!protectInitialFocus) return;
    window.setTimeout(() => {
      if (element.dataset.mmsProtectInitialFocus === "true") delete element.dataset.mmsProtectInitialFocus;
    }, 120);
  }

  /** Labels the active textbox without aria-label, which Obsidian displays as a hover tooltip. */
  private applyInlineEditingAccessibility(element: HTMLElement): void {
    const labelText = element.dataset.mmsEditLabel ?? "编辑文字";
    const labelId = element.dataset.mmsA11yLabelId;
    let label = labelId ? element.ownerDocument.getElementById(labelId) : null;
    if (!label) {
      label = element.ownerDocument.createElement("span");
      label.id = `mms-inline-edit-label-${newId()}`;
      label.className = "mms-inline-edit-a11y-label";
      label.hidden = true;
      element.insertAdjacentElement("afterend", label);
      element.dataset.mmsA11yLabelId = label.id;
    }
    label.textContent = labelText;
    element.setAttr("role", "textbox");
    element.removeAttribute("aria-label");
    element.setAttr("aria-labelledby", label.id);
  }

  /** Removes edit-only semantics and their temporary accessible-name reference. */
  private clearInlineEditingAccessibility(element: HTMLElement): void {
    const labelId = element.dataset.mmsA11yLabelId;
    if (labelId) {
      const label = element.ownerDocument.getElementById(labelId);
      if (label?.classList.contains("mms-inline-edit-a11y-label")) label.remove();
      delete element.dataset.mmsA11yLabelId;
    }
    element.removeAttribute("role");
    element.removeAttribute("aria-label");
    element.removeAttribute("aria-labelledby");
  }

  /**
   * Activates one article or outline line without changing the surrounding
   * layout, optionally reclaiming focus after a context menu closes.
   */
  private activateInlineEditable(element: HTMLElement, focus = true, protectInitialFocus = false): void {
    if (this.readOnly) return;
    element.contentEditable = "true";
    this.applyInlineEditingAccessibility(element);
    if (!focus) return;
    const focusAtEnd = (): void => {
      if (!element.isConnected) return;
      element.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
    };
    if (protectInitialFocus) element.dataset.mmsProtectInitialFocus = "true";
    focusAtEnd();
    if (!protectInitialFocus) return;
    window.requestAnimationFrame(focusAtEnd);
    window.setTimeout(() => {
      delete element.dataset.mmsProtectInitialFocus;
      focusAtEnd();
    }, 50);
  }

  /** Activates direct code editing for a code block rendered in article mode. */
  private makeInlineCodeEditable(element: HTMLElement, node: MindMapNode, code: MindMapCodeBlock, blockId: string): void {
    if (this.readOnly || element.hasClass("is-inline-editing")) return;
    const showLineNumbers = Boolean(element.querySelector(".mms-code-line-numbers"));
    this.selectNode(node.id);
    this.activeArticleBlock = { nodeId: node.id, blockId };
    element.empty();
    element.addClass("is-inline-editing");
    const shell = element.createDiv({ cls: `mms-article-code-editor-shell${showLineNumbers ? " has-line-numbers" : ""}` });
    const gutter = shell.createSpan({ cls: "mms-article-code-editor-gutter", attr: { "aria-hidden": "true" } });
    const editor = shell.createEl("textarea", {
      cls: "mms-article-code-editor",
      attr: { spellcheck: "false", wrap: "off", "aria-label": "编辑代码" }
    });
    editor.value = code.code;
    const syncGutterScroll = (): void => { gutter.scrollTop = editor.scrollTop; };
    const updateEditorLayout = (): void => {
      const lineCount = countCodeLines(editor.value);
      // Keep the textarea scroll range and the line-number content based on
      // the same complete line count. CSS limits only the visible height.
      editor.rows = Math.max(4, lineCount);
      gutter.setText(showLineNumbers ? buildCodeLineNumberText(lineCount) : "");
      syncGutterScroll();
    };
    updateEditorLayout();
    let finished = false;
    const finish = (save: boolean): void => {
      if (finished) return;
      finished = true;
      if (this.activeArticleBlock?.nodeId === node.id && this.activeArticleBlock.blockId === blockId) {
        this.activeArticleBlock = null;
      }
      if (save && editor.value !== code.code) {
        this.mutateWithoutArticleContext(() => this.upsertStructuredBlock(node, "code", { ...code, code: editor.value }, blockId));
      } else {
        this.render();
      }
    };
    editor.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        finish(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        finish(false);
      }
    });
    editor.addEventListener("blur", () => finish(true));
    editor.addEventListener("input", updateEditorLayout);
    editor.addEventListener("scroll", syncGutterScroll);
    window.requestAnimationFrame(() => {
      editor.focus();
      editor.setSelectionRange(editor.value.length, editor.value.length);
    });
  }

  /**
   * 添加inline node actions，并保持模型、界面和持久化状态的一致性。
   *
   * @param container 接收渲染内容的 DOM 容器。
   * @param node 当前处理的节点。
   */
  private addInlineNodeActions(container: HTMLElement, node: MindMapNode): void {
    const actions = container.createDiv({ cls: "mms-inline-node-actions" });
    const action = (icon: string, label: string, handler: (event: MouseEvent) => void): void => {
      const button = actions.createEl("button", { cls: "clickable-icon", attr: { type: "button", title: label, "aria-label": label } });
      setIcon(button, icon);
      // Keep the active article editor focused until the action itself runs.
      // Without this guard, an empty line blurs and redraws before the click,
      // leaving the old action button detached and swallowing the command.
      button.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.selectNode(node.id);
        handler(event);
      });
    };
    if (this.currentMode === "article") {
      if (node.id !== this.document.root.id) action("list-plus", "添加同级节点", () => this.addSibling());
      action("plus", "添加子节点", () => this.addChild());
      if (node.id !== this.document.root.id) {
        action("grip-vertical", "作为块移动", () => this.startArticleBlockClickMove(node.id));
        action("git-branch", "作为节点移动", () => this.startArticleNodeClickMove(node.id));
        action("indent-increase", "降为上一个节点的子节点", () => this.demoteArticleNode(node.id));
        action("indent-decrease", "升为上一个节点的兄弟节点", () => this.promoteArticleNode(node.id));
      }
      if (node.id !== this.document.root.id) action("trash-2", "删除节点", () => this.deleteNodeById(node.id));
      action("ellipsis", "更多", (event) => this.openContextMenu(event));
      return;
    }
    action("pencil", "完整编辑", () => this.editSelected());
    action("plus", "添加子节点", () => this.addChild());
    if (node.id !== this.document.root.id) action("trash-2", "删除节点", () => this.deleteSelected());
  }

  /** 从当前文章文字或代码编辑器进入“选择目标节点后追加当前块”的模式。 */
  private startArticleBlockClickMove(nodeId: string, preferredBlockId?: string): void {
    if (!this.ensureEditable() || this.currentMode !== "article" || nodeId === this.document.root.id) return;
    const active = this.activeArticleBlock;
    const node = this.nodeById(nodeId);
    const blockId = preferredBlockId ?? (active?.nodeId === nodeId ? active.blockId : undefined);
    if (!node || !blockId || !nodeContentBlocks(node).some((block) => block.id === blockId)) {
      new Notice("请先编辑要移动的具体内容块");
      return;
    }
    if (this.pendingArticleClickMove?.kind === "block"
      && this.pendingArticleClickMove.sourceNodeId === nodeId
      && this.pendingArticleClickMove.blockId === blockId) {
      this.cancelArticleClickMove();
      return;
    }
    this.pendingArticleClickMove = { kind: "block", sourceNodeId: nodeId, blockId };
    this.selectNode(nodeId);
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && this.articleEl.contains(focused)) focused.blur();
    this.applyArticleClickMoveUi();
    new Notice("请选择目标节点，当前块将追加到该节点末尾；按 Esc 取消");
  }

  /** 从文章编辑工具栏进入“选择目标节点后插入其后”的单节点移动模式。 */
  private startArticleNodeClickMove(nodeId: string): void {
    if (!this.ensureEditable() || this.currentMode !== "article" || nodeId === this.document.root.id) return;
    if (!this.nodeById(nodeId)) return;
    if (this.pendingArticleClickMove?.kind === "node" && this.pendingArticleClickMove.sourceNodeId === nodeId) {
      this.cancelArticleClickMove();
      return;
    }
    this.pendingArticleClickMove = { kind: "node", sourceNodeId: nodeId };
    this.selectNode(nodeId);
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && this.articleEl.contains(focused)) focused.blur();
    this.applyArticleClickMoveUi();
    new Notice("请选择目标节点，当前节点将插入到其后；按 Esc 取消");
  }

  /** 将当前文章节点降为同级上一个节点的子节点，保留全部内容、子树和元数据。 */
  private demoteArticleNode(nodeId: string): void {
    if (!this.ensureEditable() || this.currentMode !== "article" || nodeId === this.document.root.id) return;
    const parent = this.parentNodeById(nodeId);
    const index = parent?.children.findIndex((child) => child.id === nodeId) ?? -1;
    const previous = index > 0 ? parent?.children[index - 1] : undefined;
    if (!parent || !previous) {
      new Notice("当前节点前没有可作为父节点的同级节点");
      return;
    }
    this.selectNode(nodeId);
    this.moveNode(nodeId, previous.id, "child");
  }

  /** 将当前文章节点升为其父节点的同级节点，并紧跟在父节点之后。 */
  private promoteArticleNode(nodeId: string): void {
    if (!this.ensureEditable() || this.currentMode !== "article" || nodeId === this.document.root.id) return;
    const parent = this.parentNodeById(nodeId);
    const grandparent = parent ? this.parentNodeById(parent.id) : null;
    if (!parent || !grandparent) {
      new Notice("当前节点已经是最高可提升层级");
      return;
    }
    this.selectNode(nodeId);
    this.moveNode(nodeId, parent.id, "after");
  }

  /** 完成工具栏发起的点击移动；非法目标保持待选状态，便于重新选择。 */
  private completeArticleClickMove(
    targetNodeId: string,
    targetBlockId?: string,
    position?: "before" | "after"
  ): void {
    const pending = this.pendingArticleClickMove;
    if (!pending) return;
    if (!this.articleClickMoveTargetAllowed(pending, targetNodeId)
      || (pending.kind === "block" && targetBlockId !== undefined && !this.articleBlockMoveTargetAllowed(pending, targetNodeId, targetBlockId))) {
      new Notice(pending.kind === "block"
        ? "请选择当前块所属节点之外的目标节点"
        : "不能移动到根节点、自身或自己的后代");
      return;
    }
    this.pendingArticleClickMove = null;
    this.clearArticleClickMoveUi();
    if (pending.kind === "block") {
      this.moveContentBlock(
        pending.sourceNodeId,
        pending.blockId,
        targetNodeId,
        targetBlockId,
        targetBlockId && position ? position : "append"
      );
      return;
    }
    // 工具栏操作只移动当前节点，不继承画布或文章中可能存在的批量选择。
    this.selectNode(pending.sourceNodeId);
    this.moveNode(pending.sourceNodeId, targetNodeId, "after");
  }

  /** 判断一个文章节点能否作为当前点击移动的目标。 */
  private articleClickMoveTargetAllowed(pending: ArticleClickMove, targetNodeId: string): boolean {
    const source = this.nodeById(pending.sourceNodeId);
    const target = this.nodeById(targetNodeId);
    if (!source || !target || (pending.kind === "node" && pending.sourceNodeId === targetNodeId)) return false;
    if (pending.kind === "block") {
      return nodeContentBlocks(source).some((block) => block.id === pending.blockId);
    }
    if (targetNodeId === this.document.root.id) return false;
    return !this.nodeHasAncestor(targetNodeId, pending.sourceNodeId);
  }

  /** 判断一个内容块能否作为文章块移动的精确前后插入目标。 */
  private articleBlockMoveTargetAllowed(pending: Extract<ArticleClickMove, { kind: "block" }>, targetNodeId: string, targetBlockId: string | undefined): boolean {
    if (!targetBlockId || (pending.sourceNodeId === targetNodeId && pending.blockId === targetBlockId)) return false;
    const target = this.nodeById(targetNodeId);
    return Boolean(target && nodeContentBlocks(target).some((block) => block.id === targetBlockId));
  }

  /** 绘制点击移动提示与目标可用状态；文档重绘后可安全重复调用。 */
  private applyArticleClickMoveUi(): void {
    this.clearArticleClickMoveUi();
    const pending = this.pendingArticleClickMove;
    if (!pending || this.currentMode !== "article" || this.readOnly) return;
    this.rootEl.addClass("is-article-click-moving");
    this.rootEl.dataset.articleClickMoveKind = pending.kind;
    const hint = this.articleEl.createDiv({
      cls: "mms-article-click-move-hint",
      text: pending.kind === "block"
        ? "选择目标块的上半部或下半部精确插入；点击节点空白处追加到末尾"
        : "选择目标节点：当前节点将插入到其后"
    });
    const cancel = hint.createEl("button", {
      cls: "clickable-icon",
      attr: { type: "button", title: "取消移动", "aria-label": "取消移动" }
    });
    setIcon(cancel, "x");
    cancel.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.cancelArticleClickMove();
    });
    this.articleEl.querySelectorAll<HTMLElement>(
      ".mms-article-node[data-node-id], .mms-article-document-title[data-node-id]"
    ).forEach((element) => {
      const nodeId = element.dataset.nodeId;
      if (!nodeId) return;
      if (nodeId === pending.sourceNodeId) element.addClass("is-article-click-move-source");
      element.addClass(this.articleClickMoveTargetAllowed(pending, nodeId)
        ? "is-article-click-move-target"
        : "is-article-click-move-invalid");
    });
  }

  /** 取消文章点击移动并清除提示，不修改文档。 */
  private cancelArticleClickMove(): void {
    if (!this.pendingArticleClickMove) return;
    this.pendingArticleClickMove = null;
    this.clearArticleClickMoveUi();
  }

  /** 清理点击移动的临时 DOM；可选择是否同时移除根状态。 */
  private clearArticleClickMoveUi(clearRoot = true): void {
    this.articleEl?.querySelectorAll(
      ".is-article-click-move-source, .is-article-click-move-target, .is-article-click-move-invalid"
    ).forEach((element) => element.removeClasses([
      "is-article-click-move-source",
      "is-article-click-move-target",
      "is-article-click-move-invalid"
    ]));
    this.articleEl?.querySelector(".mms-article-click-move-hint")?.remove();
    this.clearArticleBlockMoveIndicators();
    if (clearRoot) {
      this.rootEl?.removeClass("is-article-click-moving");
      if (this.rootEl?.dataset) delete this.rootEl.dataset.articleClickMoveKind;
    }
  }

  /** 清除文章块移动时随鼠标显示的前后插入线。 */
  private clearArticleBlockMoveIndicators(): void {
    this.articleEl?.querySelectorAll(".is-article-block-drop-before, .is-article-block-drop-after")
      .forEach((element) => element.removeClasses(["is-article-block-drop-before", "is-article-block-drop-after"]));
  }

  /**
   * 按照节点层级渲染可编辑大纲。节点标题、备注和子导图链接仍映射到同一份数据，任何修改都会通过统一变更链同步到导图和文章模式。
   * @remarks 这是关键流程函数；修改时应同步检查调用方、数据兼容、撤销保存链路以及对应自动测试。
   */
  private renderOutline(): void {
    renderOutlineMode(this.outlineEl, {
      app: this.app,
      document: this.document,
      selectedId: this.selectedId,
      readOnly: this.readOnly,
      selectNode: (id) => this.selectNode(id),
      makeInlineEditable: (element, node, placeholder) => this.makeInlineEditable(element, node, placeholder),
      addInlineNodeActions: (container, node) => this.addInlineNodeActions(container, node),
      mutate: (action) => this.mutate(action),
      editSelected: () => this.editSelected(),
      openAiContextMenu: (event, nodeId, blockId) => { this.selectNode(nodeId); this.openContextMenu(event, blockId); },
      openImageContextMenu: (event, nodeId, blockId) => this.openImageContextMenu(event, nodeId, blockId),
      openImagePreview: (nodeId, blockId) => this.openImagePreviewWithSources(nodeId, blockId),
      openMindMap: (path) => this.navigateWithTransition(() => this.callbacks.onOpenMindMap(path)),
      openFileAsset: (path) => this.callbacks.onOpenFileAsset(path),
      resolveImage: this.callbacks.resolveImage,
      imageHostPriorityIds: this.options.imageHostPriorityIds,
      renderCode: this.callbacks.onRenderCode
    });
    this.outlineEl.onscroll = () => this.scheduleReadingLocationCapture("outline");
  }

  /**
   * 渲染文章目录页、章节编号、正文和跨子导图链接。顶层父导图可展示递归目录；子导图根据文章上下文继续父级编号。
   * @remarks 这是关键流程函数；修改时应同步检查调用方、数据兼容、撤销保存链路以及对应自动测试。
   */
  private renderArticle(): void {
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
    this.captureArticleRebuildLocation();
    this.stopArticleAnchorHold();
    if (!this.options.articleContextReady) {
      this.callbacks.onDebugLog("article", "render-waiting-context", { selectedId: this.selectedId, pendingTarget: this.pendingArticleFocusLocation?.nodeIds[0], landingMode: this.document.view?.articleLandingMode });
      this.cancelReadingLocationRestore();
      this.cancelArticleWindowExpansion();
      this.articleRenderController = null;
      const target = this.pendingArticleFocusLocation || this.document.view?.articleLandingMode === "article"
        ? "article"
        : "toc";
      this.renderArticleSkeleton(target);
      return;
    }

    const explicitTarget = this.pendingArticleFocusLocation;
    const directoryOnly = !explicitTarget
      && this.options.showArticleToc
      && this.options.articleTocEntries.length > 0
      && this.document.view?.articleLandingMode !== "article";
    const requestedLocation = directoryOnly ? null : explicitTarget;
    this.pendingArticleFocusLocation = null;
    this.callbacks.onDebugLog("article", "render-decision", {
      selectedId: this.selectedId,
      explicitTarget: explicitTarget?.nodeIds[0],
      directoryOnly,
      showArticleToc: this.options.showArticleToc,
      tocEntries: this.options.articleTocEntries.length,
      landingMode: this.document.view?.articleLandingMode,
      articleContextReady: this.options.articleContextReady
    });
    const existingPage = this.articleEl.querySelector<HTMLElement>(":scope > .mms-article-page");
    const existingDirectory = existingPage?.querySelector(".mms-article-toc-page") !== null;
    const activeRestoreLocation = this.activeReadingRestore?.mode === "article"
      ? this.activeReadingRestore.location
      : null;
    const previousLocation = !directoryOnly && !requestedLocation && existingPage
      ? activeRestoreLocation ?? this.captureCurrentLocation("article")
      : null;
    const previousScroll = { top: this.articleEl.scrollTop, left: this.articleEl.scrollLeft };
    this.cancelReadingLocationRestore();
    const needsEntryTransition = !reducedMotion && (
      requestedLocation !== null
      || !existingPage
      || existingPage.dataset.nodeId !== this.document.root.id
      || existingDirectory !== directoryOnly
    );
    this.cancelArticleWindowExpansion();

    const renderWindow = (): void => {
      if (this.currentMode !== "article" || !this.options.articleContextReady) return;
      // The explicit target captured by this render owns the current entry transition.
      // A restore scheduled later by setOptions() may only supply a target when this render
      // had none; it must never replace the chapter that caused the skeleton to be shown.
      const latestRequestedLocation = directoryOnly
        ? null
        : chooseArticleTransitionLocation(requestedLocation, this.pendingArticleFocusLocation);
      this.pendingArticleFocusLocation = null;
      // 新建节点要求本次渲染直接定位到它：既避免按旧选中节点恢复位置覆盖新选择，
      // 也让新节点成为补载期间的语义锚点，补载结束后仍保持在视口内。
      const structureFocusNodeId = this.pendingStructureFocusNodeId;
      this.pendingStructureFocusNodeId = null;
      const structureFocusLocation = structureFocusNodeId && this.nodeById(structureFocusNodeId)
        ? createReadingLocation(
          this.readingLocationSections(),
          this.options.currentFilePath,
          structureFocusNodeId,
          0,
          0.5
        )
        : null;
      const rebuildLocation = this.pendingArticleRebuildLocation;
      this.pendingArticleRebuildLocation = null;
      this.articleEl.empty();
      this.articleEl.removeAttribute("aria-busy");
      this.articleRenderController = renderArticleMode(this.articleEl, this.articleRendererOptions());
      this.callbacks.onDebugLog("article", "window-mounted", {
        directoryOnly, selectedId: this.selectedId, latestTarget: latestRequestedLocation?.nodeIds[0],
        hasController: Boolean(this.articleRenderController), scrollTopBeforeRestore: this.articleEl.scrollTop
      });
      this.articleEl.querySelector<HTMLElement>(":scope > .mms-article-page")?.addClass("is-window-entering");
      this.refreshArticleWindowChrome();
      this.addArticleScrollToTopButton();
      this.articleEl.onscroll = () => {
        this.scheduleReadingLocationCapture("article");
        this.scheduleArticleWindowExpansion();
      };
      this.articleEl.onwheel = () => {
        this.pendingArticlePixelRestoreTop = null;
        this.pendingArticleAnchorLocation = null;
        this.stopArticleAnchorHold();
        this.stopArticlePixelRestoreGuard();
        this.cancelReadingLocationRestore();
      };
      this.articleEl.onpointerdown = () => {
        this.pendingArticlePixelRestoreTop = null;
        this.pendingArticleAnchorLocation = null;
        this.stopArticleAnchorHold();
        this.stopArticlePixelRestoreGuard();
        this.cancelReadingLocationRestore();
      };
      this.articleEl.ontouchstart = () => {
        this.stopArticleAnchorHold();
        this.cancelReadingLocationRestore();
      };

      if (directoryOnly) {
        this.blockReadingLocationCapture();
        this.articleEl.scrollTop = 0;
        this.articleEl.scrollLeft = 0;
        const directoryFocusNodeId = this.pendingArticleDirectoryFocusNodeId;
        this.pendingArticleDirectoryFocusNodeId = null;
        if (directoryFocusNodeId) {
          const selector = `.mms-article-toc-page a[data-node-id="${CSS.escape(directoryFocusNodeId)}"]`;
          const target = this.articleEl.querySelector<HTMLElement>(selector);
          if (target) {
            target.closest("li")?.addClass("is-return-target");
            target.scrollIntoView({ block: "center", inline: "nearest" });
            this.callbacks.onDebugLog("article", "directory-focus-applied", { directoryFocusNodeId, selector, scrollTop: this.articleEl.scrollTop });
          } else {
            this.callbacks.onDebugLog("article", "directory-focus-missing", { directoryFocusNodeId, selector });
          }
        }
        return;
      }
      // 语义锚点优先于像素锚点：像素偏移在窗口分帧向前补载后会指向另一段内容，
      // 而节点 + 节点内比例在任何窗口切片下都表示同一处正文。
      const location = structureFocusLocation
        ?? latestRequestedLocation
        ?? previousLocation
        ?? rebuildLocation
        ?? this.lastReadingLocation;
      this.pendingArticleAnchorLocation = location;
      if (location) {
        const resolved = this.restoreReadingLocation("article", location);
        if (resolved) this.holdArticleAnchor(resolved);
      } else {
        this.pendingArticlePixelRestoreTop = previousScroll.top;
        this.articleEl.scrollTop = previousScroll.top;
        this.articleEl.scrollLeft = previousScroll.left;
        this.startArticlePixelRestoreGuard(previousScroll.top);
      }
      this.scheduleArticleWindowWarmup();
    };

    if (!needsEntryTransition) {
      renderWindow();
      return;
    }

    this.renderArticleSkeleton(directoryOnly ? "toc" : "article");
    const token = ++this.articleInitialRenderToken;
    this.articleInitialRenderFrame = window.requestAnimationFrame(() => {
      this.articleInitialRenderFrame = window.requestAnimationFrame(() => {
        this.articleInitialRenderFrame = null;
        if (token !== this.articleInitialRenderToken || this.currentMode !== "article") return;
        renderWindow();
      });
    });
  }

  /** Paints a bounded article skeleton before the first real target window is mounted. */
  private renderArticleSkeleton(target: "toc" | "article" = "article"): void {
    this.articleEl.empty();
    this.articleRenderController = null;
    this.articleEl.setAttribute("aria-busy", "true");
    const preparingDirectory = target === "toc";
    const skeleton = this.articleEl.createDiv({
      cls: `mms-article-entry-skeleton${preparingDirectory ? " is-directory" : ""}`,
      attr: {
        role: "status",
        "aria-live": "polite",
        "aria-label": preparingDirectory ? "正在准备文章目录" : "正在准备目标章节"
      }
    });
    skeleton.createSpan({
      cls: "mms-article-skeleton-label",
      text: preparingDirectory ? "正在准备文章目录" : "正在准备目标章节"
    });
    skeleton.createDiv({ cls: "mms-article-skeleton-line is-title" });
    if (preparingDirectory) {
      const directory = skeleton.createDiv({ cls: "mms-article-skeleton-directory" });
      for (let index = 0; index < 7; index += 1) {
        directory.createDiv({
          cls: `mms-article-skeleton-line is-toc-row depth-${index % 3}`
        });
      }
      return;
    }
    for (let index = 0; index < 3; index += 1) {
      const block = skeleton.createDiv({ cls: "mms-article-skeleton-block" });
      block.createDiv({ cls: "mms-article-skeleton-line is-heading" });
      block.createDiv({ cls: "mms-article-skeleton-line is-body is-wide" });
      block.createDiv({ cls: "mms-article-skeleton-line is-body" });
      if (index < 2) block.createDiv({ cls: "mms-article-skeleton-line is-body is-short" });
    }
  }

  /** Cancels a stale entry skeleton before another mode or document render starts. */
  private cancelArticleInitialRender(): void {
    this.articleInitialRenderToken += 1;
    if (this.articleInitialRenderFrame !== null) window.cancelAnimationFrame(this.articleInitialRenderFrame);
    this.articleInitialRenderFrame = null;
    this.articleEl?.removeAttribute("aria-busy");
  }

  /** Rebinds article-only controls after a bounded window grows or moves. */
  private refreshArticleWindowChrome(): void {
    this.installArticleSectionCollapse();
    this.renderArticleMiniMap();
    this.selectionClassSyncValid = false;
    this.applySelectionClasses();
    this.applyArticleClickMoveUi();
  }

  /** Cancels a deferred edge expansion before the article DOM is rebuilt. */
  private cancelArticleWindowWarmup(): void {
    this.articleWindowWarmupToken += 1;
    if (this.articleWindowWarmupFrame !== null) window.cancelAnimationFrame(this.articleWindowWarmupFrame);
    this.articleWindowWarmupFrame = null;
  }

  /** Cancels user-triggered and background article expansion before the current DOM is replaced. */
  private cancelArticleWindowExpansion(): void {
    this.cancelArticleWindowWarmup();
    if (this.articleWindowExpansionFrame !== null) window.cancelAnimationFrame(this.articleWindowExpansionFrame);
    this.articleWindowExpansionFrame = null;
    this.articleEl?.querySelectorAll<HTMLElement>(".mms-article-window-loader.is-loading").forEach((loader) => {
      loader.removeClass("is-loading");
      loader.removeAttribute("aria-busy");
    });
  }

  /** Expands one approximately 5 KB article chunk after painting a non-blocking edge indicator. */
  private expandArticleWindow(direction: "before" | "after"): void {
    const controller = this.articleRenderController;
    if (!controller || this.articleWindowExpansionFrame !== null) return;
    this.cancelArticleWindowWarmup();
    const loader = this.articleEl.querySelector<HTMLElement>(`.mms-article-window-loader.is-${direction}`);
    loader?.addClass("is-loading");
    loader?.setAttribute("aria-busy", "true");
    this.articleWindowExpansionFrame = window.requestAnimationFrame(() => {
      this.articleWindowExpansionFrame = window.requestAnimationFrame(() => {
        this.articleWindowExpansionFrame = null;
        const changed = direction === "before"
          ? this.loadArticleChunkBefore(() => controller.loadBefore())
          : controller.loadAfter();
        loader?.removeClass("is-loading");
        loader?.removeAttribute("aria-busy");
        if (!changed) {
          this.scheduleArticleWindowWarmup();
          return;
        }
        this.refreshArticleWindowChrome();
        this.scheduleArticleWindowWarmup();
      });
    });
  }

  /**
   * 向前补载一段前文并让视口停在原处。
   *
   * 参照节点优先取当前语义锚点，锚点已被用户操作清空时退回窗口内最靠前的节点：前文只会
   * 插在它上方，钉住它的屏幕位置就钉住了用户正在看的整段正文。只按 `scrollHeight` 差值
   * 补偿会漏算部分前文（实测补载约 13.8k 像素时少补 3.7k），视口会被后续排版推走数千像素，
   * 补载结束后再一次性校正就表现为“乱跳”。
   */
  private loadArticleChunkBefore(load: () => boolean): boolean {
    const pixelTarget = this.pendingArticlePixelRestoreTop;
    const anchor = pixelTarget === null ? this.articlePrependAnchor() : null;
    const anchorTop = anchor ? anchor.getBoundingClientRect().top : null;
    const previousHeight = this.articleEl.scrollHeight;
    const previousTop = this.articleEl.scrollTop;
    if (!load()) return false;
    this.blockReadingLocationCapture();
    if (pixelTarget !== null) {
      // warmup 尚未结束时即使某一帧已经能到达目标，也不能释放像素钉住；后续继续
      // prepend 前文仍会增加 scrollHeight。只有完整 warmup 结束后再进入稳定释放阶段。
      const maxScroll = Math.max(0, this.articleEl.scrollHeight - this.articleEl.clientHeight);
      this.articleEl.scrollTop = Math.min(pixelTarget, maxScroll);
      return true;
    }
    const nextTop = anchor && anchor.isConnected ? anchor.getBoundingClientRect().top : null;
    if (anchorTop !== null && nextTop !== null) this.articleEl.scrollTop += nextTop - anchorTop;
    else this.articleEl.scrollTop = previousTop + Math.max(0, this.articleEl.scrollHeight - previousHeight);
    return true;
  }

  /** 向前补载时用于稳定视口的参照节点；没有可用节点时返回 null，调用方退回差值补偿。 */
  private articlePrependAnchor(): HTMLElement | null {
    const nodeId = this.pendingArticleAnchorLocation?.nodeIds[0];
    if (nodeId) {
      const target = this.articleEl.querySelector<HTMLElement>(`.mms-article-node[data-node-id="${CSS.escape(nodeId)}"]`);
      if (target) return target;
    }
    return this.articleEl.querySelector<HTMLElement>(".mms-article-node");
  }

  /**
   * Hydrates the rest of the current article in small animation-frame batches. The first target
   * window still paints quickly, but the reader no longer has to touch the scroll wheel to make
   * the document height and minimap grow. Loading after the target is prioritized; once the tail
   * is complete, earlier chunks are prepended while preserving the semantic viewport.
   */
  private scheduleArticleWindowWarmup(): void {
    const controller = this.articleRenderController;
    if (!controller || this.currentMode !== "article" || this.articleWindowExpansionFrame !== null) return;
    this.cancelArticleWindowWarmup();
    const token = ++this.articleWindowWarmupToken;
    this.callbacks.onDebugLog("article", "window-warmup-start", {
      hasBefore: controller.hasBefore(),
      hasAfter: controller.hasAfter(),
      cacheHit: this.options.articleContextCacheHit
    });
    const step = (): void => {
      this.articleWindowWarmupFrame = null;
      if (token !== this.articleWindowWarmupToken || this.currentMode !== "article" || controller !== this.articleRenderController) return;
      if (this.articleWindowExpansionFrame !== null) return;
      if (this.activeReadingRestore) {
        this.articleWindowWarmupFrame = window.requestAnimationFrame(step);
        return;
      }
      let changed = false;
      let chunks = 0;
      while (chunks < 4 && controller.hasAfter()) {
        if (!controller.loadAfter()) break;
        changed = true;
        chunks += 1;
      }
      while (chunks < 4 && !controller.hasAfter() && controller.hasBefore()) {
        if (!this.loadArticleChunkBefore(() => controller.loadBefore())) break;
        changed = true;
        chunks += 1;
      }
      if (changed) this.refreshArticleWindowChrome();
      if (controller.hasAfter() || controller.hasBefore()) {
        this.articleWindowWarmupFrame = window.requestAnimationFrame(step);
        return;
      }
      this.callbacks.onDebugLog("article", "window-warmup-complete", {
        scrollHeight: this.articleEl.scrollHeight,
        selectedId: this.selectedId
      });
      this.reapplyArticleAnchor();
      this.finishArticlePixelRestoreGuard();
    };
    this.articleWindowWarmupFrame = window.requestAnimationFrame(step);
  }

  /**
   * 窗口分帧向前补载结束后用同一语义锚点再校正一次视口。
   *
   * 切片阶段节点上方只渲染了部分正文，按当时偏移算出的落点会随补载漂移（例如在图片前
   * 添加文字后视口偏离数千像素）。DOM 定型后重新锚定可把节点放回记录的视口比例；用户在
   * 补载期间滚动或点击会清空锚点，避免与用户操作抢滚动位置。
   */
  private reapplyArticleAnchor(): void {
    const location = this.pendingArticleAnchorLocation;
    this.pendingArticleAnchorLocation = null;
    if (!location || this.currentMode !== "article") return;
    const resolved = this.restoreReadingLocation("article", location);
    // 补载结束只是 DOM 结构定型，前文里的图片与公式往往还要再排版一次；这里继续逐帧钉住，
    // 否则那次异步撑高会以一次可见的大跳形式出现（实测 warmup 后 338ms 又下移 5.6k 像素）。
    if (resolved) this.holdArticleAnchor(resolved);
  }

  /**
   * 把语义锚点节点逐帧钉在恢复时的屏幕位置，直到前文排版稳定。
   *
   * 补载帧内只能按当时的 DOM 高度补偿，图片和公式往往在之后才撑开正文（实测 warmup 结束后
   * 仍有约 5.6k 像素的位移）；逐帧重钉能在下一帧就修正，而不是积成一次可见的大跳。用户滚动、
   * 点击或切换到别的模式会立即释放。
   */
  private holdArticleAnchor(resolved: ResolvedReadingLocation): void {
    this.stopArticleAnchorHold();
    const scroller = this.articleEl;
    const selector = resolved.nodeId === this.document.root.id
      ? `.mms-article-document-title[data-node-id="${CSS.escape(resolved.nodeId)}"]`
      : `.mms-article-node[data-node-id="${CSS.escape(resolved.nodeId)}"]`;
    // 窗口补载完整结束且连续约 0.5 秒不再移动后才释放，避免前文异步排版把视口再次推走；
    // 上限只作兜底，按帧数而不是时间计算，保证稳定释放不受帧率影响。
    const stableLimit = 30;
    const frameLimit = 360;
    let stableFrames = 0;
    let frames = 0;
    const step = (): void => {
      this.articleAnchorHoldFrame = null;
      if (this.currentMode !== "article" || this.articleEl !== scroller) return;
      const target = scroller.querySelector<HTMLElement>(selector);
      if (!target) return;
      const viewport = scroller.getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      const delta = rect.top + rect.height * resolved.nodeRatio
        - (viewport.top + viewport.height * resolved.viewportRatio);
      if (Math.abs(delta) > 0.5) {
        scroller.scrollTop += delta;
        stableFrames = 0;
      } else {
        stableFrames += 1;
      }
      frames += 1;
      const controller = this.articleRenderController;
      const windowComplete = !controller || (!controller.hasBefore() && !controller.hasAfter());
      if ((windowComplete && stableFrames >= stableLimit) || frames >= frameLimit) return;
      this.articleAnchorHoldFrame = window.requestAnimationFrame(step);
    };
    this.articleAnchorHoldFrame = window.requestAnimationFrame(step);
  }

  /** 停止语义锚点保持。 */
  private stopArticleAnchorHold(): void {
    if (this.articleAnchorHoldFrame !== null) window.cancelAnimationFrame(this.articleAnchorHoldFrame);
    this.articleAnchorHoldFrame = null;
  }

  /**
   * 像素恢复强钉：capture 阶段把 warmup 和其它程序性滚动造成的偏离压回目标。
   * guard 本身不负责判断“已经完成”，避免某个中间帧短暂到位就过早释放。
   */
  private startArticlePixelRestoreGuard(target: number): void {
    this.stopArticlePixelRestoreGuard();
    const scroller = this.articleEl;
    const guard = (): void => {
      if (this.pendingArticlePixelRestoreTop === null) {
        this.stopArticlePixelRestoreGuard();
        return;
      }
      const wanted = Math.min(target, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
      if (Math.abs(scroller.scrollTop - wanted) > 1) scroller.scrollTop = wanted;
    };
    scroller.addEventListener("scroll", guard, true);
    this.articlePixelRestoreGuard = () => scroller.removeEventListener("scroll", guard, true);
  }

  /**
   * 在文章 warmup 全部完成后连续两帧确认像素位置稳定，再释放强钉。若文档最终比旧视口
   * 更短，则以最终 maxScroll 为合法落点；用户滚轮或指针接管会通过 stop 立即取消。
   */
  private finishArticlePixelRestoreGuard(): void {
    if (this.pendingArticlePixelRestoreTop === null) return;
    if (this.articlePixelRestoreSettleFrame !== null) window.cancelAnimationFrame(this.articlePixelRestoreSettleFrame);
    const target = this.pendingArticlePixelRestoreTop;
    const scroller = this.articleEl;
    let stableFrames = 0;
    const settle = (): void => {
      this.articlePixelRestoreSettleFrame = null;
      if (this.pendingArticlePixelRestoreTop !== target || this.currentMode !== "article") return;
      const wanted = Math.min(target, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
      if (Math.abs(scroller.scrollTop - wanted) > 1) {
        scroller.scrollTop = wanted;
        stableFrames = 0;
      } else {
        stableFrames += 1;
      }
      if (stableFrames >= 2) {
        this.pendingArticlePixelRestoreTop = null;
        this.stopArticlePixelRestoreGuard();
        return;
      }
      this.articlePixelRestoreSettleFrame = window.requestAnimationFrame(settle);
    };
    this.articlePixelRestoreSettleFrame = window.requestAnimationFrame(settle);
  }

  /** 停止像素恢复 capture guard、稳定帧检查并移除监听。 */
  private stopArticlePixelRestoreGuard(): void {
    if (this.articlePixelRestoreSettleFrame !== null) window.cancelAnimationFrame(this.articlePixelRestoreSettleFrame);
    this.articlePixelRestoreSettleFrame = null;
    this.articlePixelRestoreGuard?.();
    this.articlePixelRestoreGuard = null;
  }

  /** Loads another window only when the reader reaches a rendered edge. */
  private scheduleArticleWindowExpansion(): void {
    const controller = this.articleRenderController;
    if (!controller || this.currentMode !== "article" || this.articleWindowExpansionFrame !== null || this.articleWindowWarmupFrame !== null || this.activeReadingRestore) return;
    const threshold = Math.max(480, this.articleEl.clientHeight * 0.7);
    const direction = this.articleEl.scrollTop <= threshold && controller.hasBefore()
      ? "before"
      : this.articleEl.scrollTop + this.articleEl.clientHeight >= this.articleEl.scrollHeight - threshold && controller.hasAfter()
        ? "after"
        : null;
    if (direction) this.expandArticleWindow(direction);
  }

  /** Renders a compact structural navigator for article and continuous reading views. */
  private renderArticleMiniMap(): void {
    this.clearArticleMiniMap();
    if ((this.document.view?.articleMiniMap ?? this.options.showArticleMiniMap) !== true) return;
    const targets = this.articleMiniMapTargets();
    if (targets.length < 2) return;
    const miniMap = this.rootEl.createDiv({ cls: "mms-article-minimap" });
    this.articleMiniMapTooltipEl = this.rootEl.createDiv({ cls: "mms-article-minimap-tooltip" });
    const track = miniMap.createDiv({ cls: "mms-article-minimap-track" });
    const count = Math.min(72, targets.length);
    const highestDepth = Math.min(...targets.map((target) => this.articleMiniMapDepth(target)));
    for (let index = 0; index < count; index += 1) {
      const targetIndex = Math.round(index * (targets.length - 1) / Math.max(1, count - 1));
      const target = targets[targetIndex]!;
      const label = this.articleMiniMapTargetLabel(target);
      const marker = track.createEl("button", {
        cls: "mms-article-minimap-marker",
        attr: { type: "button", "aria-label": label, "data-tooltip": label }
      });
      const depth = this.articleMiniMapDepth(target);
      marker.dataset.minimapTargetIndex = String(targetIndex);
      marker.style.width = "44px";
      marker.style.height = `${depth === highestDepth ? 8 : 4}px`;
      marker.addEventListener("click", () => this.scrollToArticleMiniMapTarget(target));
      marker.addEventListener("pointerenter", () => this.showArticleMiniMapTooltip(marker, label));
      marker.addEventListener("focus", () => this.showArticleMiniMapTooltip(marker, label));
      marker.addEventListener("pointerleave", () => this.hideArticleMiniMapTooltip());
      marker.addEventListener("blur", () => this.hideArticleMiniMapTooltip());
    }
    this.articleMiniMapEl = miniMap;
    this.bindArticleMiniMapInteractions(track);
    this.updateArticleMiniMapVisibility();
    this.updateArticleMiniMapActiveMarker();
  }

  /** Returns the structural article depth represented by a minimap target. */
  private articleMiniMapDepth(target: HTMLElement): number {
    return Math.max(1, Math.min(8, Number(target.className.match(/depth-(\d+)/)?.[1] ?? 1)));
  }

  /** Returns the complete chapter label for the minimap marker tooltip. */
  private articleMiniMapTargetLabel(target: HTMLElement): string {
    return target.querySelector<HTMLElement>("h1, h2, h3, h4, h5, h6")?.textContent?.trim()
      || target.textContent?.trim()
      || "跳转到章节";
  }

  /** Shows a complete chapter label above its marker without clipping it to the navigator width. */
  private showArticleMiniMapTooltip(marker: HTMLElement, label: string): void {
    const tooltip = this.articleMiniMapTooltipEl;
    if (!tooltip) return;
    const rootRect = this.rootEl.getBoundingClientRect();
    const markerRect = marker.getBoundingClientRect();
    tooltip.setText(label);
    tooltip.style.right = `${Math.max(12, rootRect.right - markerRect.right)}px`;
    tooltip.style.bottom = `${Math.max(8, rootRect.bottom - markerRect.top + 9)}px`;
    tooltip.addClass("is-visible");
  }

  /** Hides the standalone chapter label when its marker is no longer focused. */
  private hideArticleMiniMapTooltip(): void {
    this.articleMiniMapTooltipEl?.removeClass("is-visible");
  }

  /** Scrolls the article container to the exact top position of a minimap target. */
  private scrollToArticleMiniMapTarget(target: HTMLElement): void {
    const articleRect = this.articleEl.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const top = this.articleEl.scrollTop + targetRect.top - articleRect.top;
    this.articleEl.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }

  /** Returns the current page's highest and next-highest structural categories for the minimap. */
  private articleMiniMapTargets(): HTMLElement[] {
    const maxDepth = this.effectiveArticleTocMaxDepth();
    const visibleTargets = Array.from(this.articleEl.querySelectorAll<HTMLElement>(".mms-article-node[data-node-id], .mms-reading-book-section"))
      .filter((target) => this.articleMiniMapDepth(target) <= maxDepth);
    const includedDepths = Array.from(new Set(visibleTargets.map((target) => this.articleMiniMapDepth(target))))
      .sort((left, right) => left - right)
      .slice(0, 2);
    return visibleTargets.filter((target) => includedDepths.includes(this.articleMiniMapDepth(target)));
  }

  /** Updates the dark marker to match the article section currently being read. */
  private updateArticleMiniMapActiveMarker(): void {
    const miniMap = this.articleMiniMapEl;
    if (!miniMap) return;
    const targets = this.articleMiniMapTargets();
    if (!targets.length) return;
    const readingTop = this.articleEl.getBoundingClientRect().top + 2;
    let activeIndex = 0;
    targets.forEach((target, index) => {
      if (target.getBoundingClientRect().top <= readingTop) activeIndex = index;
    });
    miniMap.querySelectorAll<HTMLElement>(".mms-article-minimap-marker").forEach((marker) => {
      marker.toggleClass("is-active", Number(marker.dataset.minimapTargetIndex) === activeIndex);
    });
  }

  /** Expands the nearest marker and progressively shortens its vertical neighbours. */
  private updateArticleMiniMapMarkerHover(focusedIndex: number | null): void {
    this.articleMiniMapEl?.querySelectorAll<HTMLElement>(".mms-article-minimap-marker").forEach((marker, index) => {
      const emphasis = focusedIndex === null ? 0 : Math.max(0, 1 - Math.abs(index - focusedIndex) / 3);
      marker.style.width = `${Math.round(44 + emphasis * 18)}px`;
    });
  }

  /** Keeps the navigator discoverable while preventing it from permanently occupying the page edge. */
  private bindArticleMiniMapInteractions(track: HTMLElement): void {
    const miniMap = this.articleMiniMapEl;
    if (!miniMap) return;
    const reveal = (): void => {
      miniMap.removeClass("is-idle-hidden");
      if (this.articleMiniMapHideTimer !== null) window.clearTimeout(this.articleMiniMapHideTimer);
      this.articleMiniMapHideTimer = window.setTimeout(() => {
        this.articleMiniMapHideTimer = null;
        if (!miniMap.matches(":hover")) {
          miniMap.addClass("is-idle-hidden");
          this.hideArticleMiniMapTooltip();
        }
      }, 10_000);
    };
    const revealFromCorner = (event: PointerEvent): void => {
      const rootRect = this.rootEl.getBoundingClientRect();
      const center = rootRect.top + rootRect.height / 2;
      if (event.clientX >= rootRect.right - 132 && Math.abs(event.clientY - center) <= rootRect.height * .34) reveal();
    };
    const updateActive = (): void => this.updateArticleMiniMapActiveMarker();
    const updateHover = (event: PointerEvent): void => {
      const markers = Array.from(track.querySelectorAll<HTMLElement>(".mms-article-minimap-marker"));
      let nearestIndex = 0;
      let nearestDistance = Number.POSITIVE_INFINITY;
      markers.forEach((marker, index) => {
        const rect = marker.getBoundingClientRect();
        const distance = Math.abs(event.clientY - (rect.top + rect.height / 2));
        if (distance < nearestDistance) {
          nearestDistance = distance;
          nearestIndex = index;
        }
      });
      this.updateArticleMiniMapMarkerHover(markers.length ? nearestIndex : null);
    };
    const resetHover = (): void => this.updateArticleMiniMapMarkerHover(null);
    this.rootEl.addEventListener("pointermove", revealFromCorner);
    miniMap.addEventListener("pointerenter", reveal);
    miniMap.addEventListener("pointerdown", reveal);
    track.addEventListener("pointermove", updateHover);
    track.addEventListener("pointerleave", resetHover);
    this.articleEl.addEventListener("scroll", updateActive);
    this.articleMiniMapCleanup = () => {
      this.rootEl.removeEventListener("pointermove", revealFromCorner);
      miniMap.removeEventListener("pointerenter", reveal);
      miniMap.removeEventListener("pointerdown", reveal);
      track.removeEventListener("pointermove", updateHover);
      track.removeEventListener("pointerleave", resetHover);
      this.articleEl.removeEventListener("scroll", updateActive);
      this.articleMiniMapCleanup = null;
    };
    reveal();
  }

  /** Removes minimap listeners and pending timers before the next article render. */
  private clearArticleMiniMap(): void {
    if (this.articleMiniMapHideTimer !== null) window.clearTimeout(this.articleMiniMapHideTimer);
    this.articleMiniMapHideTimer = null;
    this.articleMiniMapCleanup?.();
    this.articleMiniMapEl?.remove();
    this.articleMiniMapTooltipEl?.remove();
    this.articleMiniMapEl = null;
    this.articleMiniMapTooltipEl = null;
  }

  /** Hides the minimap when the article page leaves insufficient right-side gutter. */
  private updateArticleMiniMapVisibility(): void {
    const miniMap = this.articleMiniMapEl;
    const page = this.articleEl.querySelector<HTMLElement>(".mms-article-page");
    if (!miniMap || !page) return;
    const pageRect = page.getBoundingClientRect();
    const rootRect = this.rootEl.getBoundingClientRect();
    const requiredGutter = Math.max(108, miniMap.getBoundingClientRect().width + 28);
    miniMap.toggleClass("is-hidden", rootRect.right - pageRect.right < requiredGutter);
  }

  /** 构造文章渲染器所需的最小状态边界。 */
  private articleRendererOptions() {
    return {
      app: this.app,
      document: this.document,
      currentFilePath: this.options.currentFilePath,
      selectedId: this.selectedId || this.focusAnchorNodeId,
      readOnly: this.readOnly,
      isReadOnly: () => this.readOnly,
      articleBaseDepth: this.options.articleBaseDepth,
      showArticleToc: this.options.showArticleToc,
      articleTocEntries: this.options.articleTocEntries,
      articleTocMaxDepth: this.effectiveArticleTocMaxDepth(),
      articleTocStyle: this.options.articleTocStyle,
      articleLeafBulletsEnabled: this.options.articleLeafBulletsEnabled,
      articleLeafBulletColor: this.options.articleLeafBulletColor,
      articleLeafBulletStyle: this.options.articleLeafBulletStyle,
      articleLeafTextAlignment: this.options.articleLeafTextAlignment,
      articleLeafNumberingEnabled: this.options.articleLeafNumberingEnabled,
      articleLeafNumberingStyle: this.options.articleLeafNumberingStyle,
      articleLeafNumberingThreshold: this.options.articleLeafNumberingThreshold,
      imageHostPriorityIds: this.options.imageHostPriorityIds,
      articleNavigation: this.options.articleNavigation,
      initialWindowByteBudget: this.options.articleContextCacheHit ? ARTICLE_RENDER_CACHE_HIT_WINDOW_BYTES : undefined,
      callbacks: {
        ...this.callbacks,
        onOpenMindMap: (path: string, focusNodeId?: string, startAtSectionTop = false) => this.navigateWithTransition(
          () => this.callbacks.onOpenMindMap(path, focusNodeId, startAtSectionTop)
        ),
        onOpenArticleDirectory: (path: string, focusNodeId?: string) => this.navigateWithTransition(
          () => this.callbacks.onOpenArticleDirectory(path, focusNodeId),
          "正在返回目录…",
          "正在保存当前位置并加载主导图目录"
        )
      },
      selectNode: (id: string) => this.selectNode(id),
      focusNode: (id: string) => this.focusNode(id),
      openAiContextMenu: (event: MouseEvent, nodeId: string, blockId?: string) => { this.selectNode(nodeId); this.openContextMenu(event, blockId); },
      openImageContextMenu: (event: MouseEvent, nodeId: string, blockId: string) => this.openImageContextMenu(event, nodeId, blockId),
      openImagePreview: (nodeId: string, blockId: string) => this.openImagePreviewWithSources(nodeId, blockId),
      editTableBlock: (node: MindMapNode, table: MindMapTable, blockId: string) => this.openTableBlockEditor(node, table, blockId),
      updateTableColumnWidths: (node: MindMapNode, blockId: string, widths: number[]) => this.updateTableColumnWidths(node, blockId, widths),
      makeInlineEditable: (element: HTMLElement, node: MindMapNode, placeholder: string, blockId?: string) => this.makeInlineEditable(element, node, placeholder, blockId),
      makeInlineCodeEditable: (element: HTMLElement, node: MindMapNode, code: MindMapCodeBlock, blockId: string) => this.makeInlineCodeEditable(element, node, code, blockId),
      addInlineNodeActions: (container: HTMLElement, node: MindMapNode) => this.addInlineNodeActions(container, node),
      onArticleWindowExpand: (direction: "before" | "after") => this.expandArticleWindow(direction)
    };
  }

  /**
   * 返回当前脑图实际使用的目录最大层级。文档级覆盖优先，未设置时跟随插件全局选项。
   *
   * @returns 文章模式和通读模式共同使用的 1–8 层目录限制。
   */
  private effectiveArticleTocMaxDepth(): number {
    return resolveArticleTocMaxDepth(this.document.view?.articleTocMaxDepth, this.options.articleTocMaxDepth);
  }

  /** 将文章内容块渲染委托给文章模式模块。 */
  private renderArticleContent(container: HTMLElement, node: MindMapNode, treatTextAsBody: boolean): void {
    renderArticleNodeContent(container, node, treatTextAsBody, this.articleRendererOptions());
  }

  /** Adds Markdown-style collapse controls to headings and hides their descendant article sections. */
  private installArticleSectionCollapse(): void {
    if (!this.options.articleSectionCollapseEnabled) return;
    this.articleEl.querySelectorAll(".mms-article-collapse-toggle").forEach((toggle) => toggle.remove());
    const sections = Array.from(this.articleEl.querySelectorAll<HTMLElement>(".mms-article-node"));
    const depthOf = (section: HTMLElement): number => Number(section.className.match(/depth-(\d+)/)?.[1] ?? 1);
    const keyOf = (section: HTMLElement, index: number): string => section.id || `${section.dataset.nodeId ?? "section"}-${index}`;
    const collapsible = sections.map((section, index) => ({ section, index, key: keyOf(section, index) }))
      .filter(({ section, index }) => {
        const depth = depthOf(section);
        return Boolean(section.querySelector(":scope > .mms-article-section-heading, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6"))
          && sections.slice(index + 1).some((candidate) => depthOf(candidate) > depth);
      });
    const apply = (): void => {
      sections.forEach((section) => section.removeClasses(["is-section-collapsed", "is-collapsed-by-heading"]));
      for (const { section, index, key } of collapsible) {
        if (!this.collapsedArticleSectionIds.has(key)) continue;
        section.addClass("is-section-collapsed");
        const depth = depthOf(section);
        for (const descendant of sections.slice(index + 1)) {
          if (depthOf(descendant) <= depth) break;
          descendant.addClass("is-collapsed-by-heading");
        }
      }
      collapsible.forEach(({ section, key }) => {
        const toggle = section.querySelector<HTMLElement>(":scope > .mms-article-section-heading > .mms-article-collapse-toggle, :scope > h2 > .mms-article-collapse-toggle, :scope > h3 > .mms-article-collapse-toggle, :scope > h4 > .mms-article-collapse-toggle, :scope > h5 > .mms-article-collapse-toggle, :scope > h6 > .mms-article-collapse-toggle");
        if (toggle) setIcon(toggle, this.collapsedArticleSectionIds.has(key) ? "chevron-right" : "chevron-down");
      });
    };
    collapsible.forEach(({ section, key }) => {
      const heading = section.querySelector<HTMLElement>(":scope > .mms-article-section-heading, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6");
      if (!heading) return;
      const toggle = heading.createEl("button", { cls: "clickable-icon mms-article-collapse-toggle", attr: { type: "button", "aria-label": "展开或折叠本节" } });
      toggle.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (this.collapsedArticleSectionIds.has(key)) this.collapsedArticleSectionIds.delete(key);
        else this.collapsedArticleSectionIds.add(key);
        apply();
      });
    });
    apply();
    this.installReadingChapterCollapse();
  }

  /** Adds the same collapse control to top-level chapters in continuous reading mode. */
  private installReadingChapterCollapse(): void {
    const chapters = Array.from(this.articleEl.querySelectorAll<HTMLElement>(".mms-reading-book-section"));
    chapters.forEach((chapter, index) => {
      const heading = chapter.querySelector<HTMLElement>(":scope > .mms-reading-map-title");
      if (!heading || chapter.children.length < 2) return;
      const key = `reading-chapter:${chapter.id || index}`;
      const toggle = heading.createEl("button", {
        cls: "clickable-icon mms-article-collapse-toggle",
        attr: { type: "button", "aria-label": "展开或折叠本章" }
      });
      const apply = (): void => {
        const collapsed = this.collapsedArticleSectionIds.has(key);
        chapter.toggleClass("is-section-collapsed", collapsed);
        setIcon(toggle, collapsed ? "chevron-right" : "chevron-down");
      };
      toggle.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (this.collapsedArticleSectionIds.has(key)) this.collapsedArticleSectionIds.delete(key);
        else this.collapsedArticleSectionIds.add(key);
        apply();
      });
      apply();
    });
  }

  /**
   * 渲染相关数据，并保持模型、界面和持久化状态的一致性。
   */
  private render(): void {
    this.rebuildNodeTreeIndex();
    this.cancelIncrementalRender();
    this.cancelArticleInitialRender();
    this.cancelArticleWindowExpansion();
    if (this.currentMode !== "article") this.articleRenderController = null;
    this.clearArticleMiniMap();
    for (const id of Array.from(this.selectedIds)) {
      if (!this.nodeById(id)) this.selectedIds.delete(id);
    }
    if (this.selectedId && !this.selectedIds.has(this.selectedId)) {
      this.selectedIds.clear();
      this.selectedIds.add(this.selectedId);
    }
    this.clearImageLoadTimers();
    this.renderNavigation();
    const appearance = this.getAppearance();
    this.applyAppearance(appearance);
    this.updateModeUi();
    this.viewportEl.toggleClass("is-hidden", this.currentMode !== "mindmap");
    this.outlineEl.toggleClass("is-hidden", this.currentMode !== "outline");
    this.articleEl.toggleClass("is-hidden", this.currentMode !== "article" && this.currentMode !== "reading");
    this.questionPracticeEl.toggleClass("is-hidden", this.currentMode !== "question-bank");
    this.rootEl.dataset.displayMode = this.currentMode;
    if (this.currentMode !== "mindmap") this.selectionClassSyncValid = false;
    if (this.currentMode === "outline") this.renderOutline();
    else if (this.currentMode === "article") this.renderArticle();
    else if (this.currentMode === "reading") this.renderReading();
    else if (this.currentMode === "question-bank") this.renderQuestionPractice();
    else this.renderMindMap();
    this.applyArticleClickMoveUi();
    this.renderArticleContextLoadingProgress();
  }

  /** Renders the configured-folder practice surface and persists each automatic grading result. */
  private renderQuestionPractice(): void {
    renderQuestionPracticeMode(this.questionPracticeEl, {
      document: this.document,
      state: this.questionPracticeState,
      resolveImage: this.callbacks.resolveImage,
      renderRichText: (container, block, fallback) => renderRichTextRuns(container, block?.richText, fallback),
      order: this.options.questionPracticeOrder,
      memoryCurveEnabled: this.options.questionMemoryCurveEnabled,
      wrongBookMasteryCount: this.options.wrongBookMasteryCount,
      onRecord: (nodeId, correct) => this.recordQuestionPractice(nodeId, correct),
      onNotice: (message) => new Notice(message)
    });
  }

  /** Persists learning progress from the read-only practice surface without enabling document editing. */
  private recordQuestionPractice(nodeId: string, correct: boolean): void {
    const node = this.nodeById(nodeId);
    if (!node?.question) return;
    this.captureHistorySnapshot();
    const question = node.question;
    question.attemptCount += 1;
    if (correct) {
      question.correctCount += 1;
      if (question.status === "unanswered") question.status = "completed";
      else if (question.status === "wrong" && (!this.options.questionMemoryCurveEnabled
        || question.correctCount >= this.options.wrongBookMasteryCount)) question.status = "completed";
    } else {
      question.status = "wrong";
      if (this.options.questionMemoryCurveEnabled) question.correctCount = 0;
    }
    question.lastPracticedAt = new Date().toISOString();
    this.notifyDocumentChange("none");
    this.markSaving();
  }

  /** 取消尚未完成的分帧导图挂载，并使旧回调自动失效。 */
  private cancelIncrementalRender(): void {
    this.incrementalRenderToken += 1;
    this.mindMapRenderPending = false;
    if (this.incrementalRenderFrame !== null) window.cancelAnimationFrame(this.incrementalRenderFrame);
    this.incrementalRenderFrame = null;
  }

  /** 开始一次新的分帧导图挂载并返回本轮令牌。 */
  private beginIncrementalRender(): number {
    this.cancelIncrementalRender();
    this.incrementalRenderToken += 1;
    return this.incrementalRenderToken;
  }


  /** 把当前缩放和平移转换为布局世界坐标，供当前和相邻视口优先排序。 */
  private currentMindMapWorldViewport(): { left: number; top: number; right: number; bottom: number } | undefined {
    const rect = this.viewportEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || this.zoom <= 0) return undefined;
    const halfWidth = rect.width / (2 * this.zoom);
    const halfHeight = rect.height / (2 * this.zoom);
    const centerX = -this.panX / this.zoom;
    const centerY = -this.panY / this.zoom;
    return {
      left: centerX - halfWidth,
      top: centerY - halfHeight,
      right: centerX + halfWidth,
      bottom: centerY + halfHeight
    };
  }

  /**
   * 渲染可交互导图画布：计算布局、绘制连接线和节点、恢复选择状态、绑定拖拽与尺寸手柄、安装子导图整节点入口，并启动图片镜像加载探测。
 * @remarks 这是关键流程函数；修改时应同步检查调用方、数据兼容、撤销保存链路以及对应自动测试。
   */
  private renderMindMap(): void {
    const previousNodeRects = this.captureMindMapNodeRects();
    const appearance = this.getAppearance();
    this.layout = computeLayout(this.document.root, this.document.layout, appearance.fontSize ?? 14, appearance.nodeVisualStyle ?? "card", appearance);
    const branchColorMap = appearance.colorfulBranches ? buildBranchColorMap(this.document.root, appearance.branchColors) : new Map<string, string>();
    this.clearDropPreview();
    this.observedMindMapNodeSizes.clear();
    this.mindMapNodeElements.clear();
    this.nodesLayerEl.empty();
    while (this.edgesSvg.firstChild) this.edgesSvg.removeChild(this.edgesSvg.firstChild);

    this.renderMindMapEdges(appearance, branchColorMap);

    const viewport = this.currentMindMapWorldViewport();
    const focusOrder = buildHierarchyFocusOrder(this.document.root, this.selectedId);
    const positions = prioritizeSpatialRenderItems(
      this.layout.nodes.map((position, order) => ({
        position,
        id: position.node.id,
        x: position.x,
        y: position.y,
        width: position.width,
        height: position.height,
        order
      })),
      focusOrder,
      viewport
    ).map((item) => item.position);
    const token = this.beginIncrementalRender();
    this.mindMapRenderPending = true;
    const renderBatch = (startIndex: number): void => {
      if (token !== this.incrementalRenderToken || this.currentMode !== "mindmap") return;
      const startedAt = performance.now();
      let index = startIndex;
      const minimumBatch = startIndex === 0 ? 10 : 4;
      while (index < positions.length && (index - startIndex < minimumBatch || performance.now() - startedAt < 7)) {
        const position = positions[index]!;
        if (!this.mindMapNodeElements.has(position.node.id)) this.renderMindMapNode(position, appearance, branchColorMap);
        index += 1;
      }
      if (index < positions.length) {
        this.incrementalRenderFrame = window.requestAnimationFrame(() => renderBatch(index));
        return;
      }
      this.incrementalRenderFrame = null;
      this.mindMapRenderPending = false;
      if (previousNodeRects.size) {
        this.applyMeasuredMindMapLayout();
        this.playMindMapLayoutAnimation(previousNodeRects);
      } else {
        this.scheduleMeasuredMindMapLayout();
      }
    };
    renderBatch(0);
    this.syncAppliedSelectionSnapshot();
    this.applyTransform();
  }

  /** 将一个已完成布局的导图节点挂载到画布，并绑定其内容、选择、拖放和尺寸交互。 */
  private getNodeRendererContext(): MindMapNodeRendererContext {

    if (this.nodeRendererContext) return this.nodeRendererContext;

    const editor = this;

    this.nodeRendererContext = {

      get aiScopeNodeId() { return editor.aiScopeNodeId; },

      set aiScopeNodeId(value) { editor.aiScopeNodeId = value; },

      beginInlineEdit: (nodeId, blockId, protectInitialFocus) => editor.beginInlineEdit(nodeId, blockId, protectInitialFocus),

      bindContentBlockAppendDropTarget: (dropTarget, nodeId) => editor.bindContentBlockAppendDropTarget(dropTarget, nodeId),

      bindContentBlockDragHandle: (blockElement, nodeId, blockId) => editor.bindContentBlockDragHandle(blockElement, nodeId, blockId),

      callbacks: editor.callbacks,

      canMoveNode: (draggedId, targetId) => editor.canMoveNode(draggedId, targetId),

      clearDropIndicators: () => editor.clearDropIndicators(),

      clearDropPreview: () => editor.clearDropPreview(),

      get dragDropPosition() { return editor.dragDropPosition; },

      set dragDropPosition(value) { editor.dragDropPosition = value; },

      get draggingId() { return editor.draggingId; },

      set draggingId(value) { editor.draggingId = value; },

      dropPositionForEvent: (event, targetEl, targetId) => editor.dropPositionForEvent(event, targetEl, targetId),

      editQuestion: (node) => editor.editQuestion(node),

      editSelected: (initialBlockId) => editor.editSelected(initialBlockId),

      getNodeLink: (node) => editor.getNodeLink(node),

      imageLoadTimers: editor.imageLoadTimers,

      isNearNodeEdge: (event, nodeEl) => editor.isNearNodeEdge(event, nodeEl),

      markSaving: () => editor.markSaving(),

      mindMapNodeElements: editor.mindMapNodeElements,

      moveNode: (draggedId, targetId, position) => editor.moveNode(draggedId, targetId, position),

      mutateWithoutArticleContext: (action, restoreLocation) => editor.mutateWithoutArticleContext(action, restoreLocation),

      navigateWithTransition: (action, title, description) => editor.navigateWithTransition(action, title, description),

      get nodesLayerEl() { return editor.nodesLayerEl; },

      notifyDocumentChange: (articleContextImpact) => editor.notifyDocumentChange(articleContextImpact),

      openContextMenu: (event, contextBlockId) => editor.openContextMenu(event, contextBlockId),

      openImageContextMenu: (event, nodeId, blockId) => editor.openImageContextMenu(event, nodeId, blockId),

      openImagePreviewWithSources: (nodeId, blockId) => editor.openImagePreviewWithSources(nodeId, blockId),

      get options() { return editor.options; },

      get readOnly() { return editor.readOnly; },

      renderNodeCode: (content, node, codeData, blockId) => editor.renderNodeCode(content, node, codeData, blockId),

      renderNodeTable: (content, node, tableData, blockId) => editor.renderNodeTable(content, node, tableData, blockId),

      renderQuestionSummary: (content, node) => editor.renderQuestionSummary(content, node),

      get resizeObserver() { return editor.resizeObserver; },

      get searchQuery() { return editor.searchQuery; },

      selectNode: (id) => editor.selectNode(id),

      get selectedId() { return editor.selectedId; },

      selectedIds: editor.selectedIds,

      showDropPreview: (targetId, position) => editor.showDropPreview(targetId, position),

      toggleCollapse: () => editor.toggleCollapse(),

      toggleNodeSelection: (id) => editor.toggleNodeSelection(id),

      updateAiScopeButton: () => editor.updateAiScopeButton(),

      get zoom() { return editor.zoom; }

    };

    return this.nodeRendererContext;

  }



  /** 渲染单个导图节点；DOM 构建与交互绑定在 mind-map-node-renderer 模块中实现。 */

  private renderMindMapNode(

    position: LayoutResult["nodes"][number],

    appearance: MindMapAppearance,

    branchColorMap: ReadonlyMap<string, string>

  ): void {

    renderMindMapNodeInto(this.getNodeRendererContext(), position, appearance, branchColorMap);

  }
  /** 使用当前布局坐标重新绘制全部连接线。 */
  private renderMindMapEdges(appearance: MindMapAppearance, branchColorMap: Map<string, string>): void {
    while (this.edgesSvg.firstChild) this.edgesSvg.removeChild(this.edgesSvg.firstChild);
    const maxDepth = Math.max(1, ...this.layout.nodes.map((position) => position.depth));
    for (const position of this.layout.nodes) {
      if (!position.parentId) continue;
      const parent = this.layout.byId.get(position.parentId);
      if (!parent) continue;
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", appearance.nodeVisualStyle === "branch"
        ? roundedElbowEdgePath(parent, position)
        : edgePath(parent, position, appearance.edgeStyle ?? (String(appearance.nodeVisualStyle) === "branch" ? "elbow" : "curved")));
      path.setAttribute("class", `mmc-edge depth-${Math.min(position.depth, 6)}`);
      const branchColor = branchColorMap.get(position.node.id);
      if (position.node.style?.color) path.style.stroke = position.node.style.color;
      else if (branchColor) path.style.stroke = branchColor;
      const edgeWidth = edgeWidthForDepth(appearance, position.depth, maxDepth);
      path.setAttribute("stroke-width", String(edgeWidth));
      path.style.setProperty("--mmc-current-edge-width", `${edgeWidth}px`);
      path.style.setProperty("stroke-width", `${edgeWidth}px`, "important");
      this.edgesSvg.appendChild(path);
    }
  }

  /** 标记下一次导图重绘为结构变化过渡，避免节点直接跳到新的布局位置。 */
  private requestMindMapLayoutAnimation(): void {
    if (this.currentMode === "mindmap") this.pendingMindMapLayoutAnimation = true;
  }

  /** Captures a surviving node's world position before a deletion changes the layout. */
  private captureMindMapViewportAnchor(nodeId: string): { nodeId: string; x: number; y: number } | null {
    if (this.currentMode !== "mindmap") return null;
    const position = this.layout.byId.get(nodeId);
    return position ? { nodeId, x: position.x, y: position.y } : null;
  }

  /** Keeps the deletion fallback node under the same screen position after relayout. */
  private restoreMindMapViewportAnchor(anchor: { nodeId: string; x: number; y: number } | null): void {
    if (!anchor || this.currentMode !== "mindmap") return;
    const position = this.layout.byId.get(anchor.nodeId);
    if (!position) return;
    this.panX += (anchor.x - position.x) * this.zoom;
    this.panY += (anchor.y - position.y) * this.zoom;
    this.mindMapViewportInitialized = true;
    this.applyTransform();
  }

  /**
   * Pans the canvas minimally so a freshly created node is fully visible.
   *
   * Large maps can push new children far outside the viewport (layout shifts
   * move the whole subtree), which made created nodes appear to vanish. This
   * only translates when the node is off-screen; no forced recentering.
   */
  private bringNodeIntoView(nodeId: string): void {
    if (this.currentMode !== "mindmap") return;
    const position = this.layout.byId.get(nodeId);
    if (!position) return;
    const rect = this.viewportEl.getBoundingClientRect();
    const left = rect.left + rect.width / 2 + this.panX + (position.x - position.width / 2) * this.zoom;
    const top = rect.top + rect.height / 2 + this.panY + (position.y - position.height / 2) * this.zoom;
    const right = left + position.width * this.zoom;
    const bottom = top + position.height * this.zoom;
    const margin = 24;
    let dx = 0;
    let dy = 0;
    if (right - left >= rect.width - margin * 2) {
      dx = (left + right) / 2 - (rect.left + rect.width / 2);
    } else if (left < rect.left + margin) {
      dx = rect.left + margin - left;
    } else if (right > rect.right - margin) {
      dx = rect.right - margin - right;
    }
    if (bottom - top >= rect.height - margin * 2) {
      dy = (top + bottom) / 2 - (rect.top + rect.height / 2);
    } else if (top < rect.top + margin) {
      dy = rect.top + margin - top;
    } else if (bottom > rect.bottom - margin) {
      dy = rect.bottom - margin - bottom;
    }
    if (!dx && !dy) return;
    this.panX += dx;
    this.panY += dy;
    this.mindMapViewportInitialized = true;
    this.applyTransform();
  }

  /**
   * 在销毁旧节点前记录其屏幕矩形，供下一次重绘使用 FLIP 过渡。
   *
   * @returns 按节点标识索引的旧渲染矩形；没有待执行动画时为空。
   */
  private captureMindMapNodeRects(): Map<string, DOMRect> {
    if (!this.pendingMindMapLayoutAnimation) return new Map();
    this.pendingMindMapLayoutAnimation = false;
    const rects = new Map<string, DOMRect>();
    for (const [id, element] of this.mindMapNodeElements) {
      rects.set(id, element.getBoundingClientRect());
    }
    return rects;
  }

  /**
   * 让重建后仍存在的节点从旧位置平滑移动到新位置，并短暂淡入重新绘制的连线。
   *
   * @param previousNodeRects 重绘前采集的节点屏幕矩形。
   */
  private playMindMapLayoutAnimation(previousNodeRects: ReadonlyMap<string, DOMRect>): void {
    if (!previousNodeRects.size || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    for (const [id, element] of this.mindMapNodeElements) {
      const previous = previousNodeRects.get(id);
      if (!previous) continue;
      const next = element.getBoundingClientRect();
      const deltaX = previous.left - next.left;
      const deltaY = previous.top - next.top;
      if (Math.abs(deltaX) < 1 && Math.abs(deltaY) < 1) continue;
      const transform = getComputedStyle(element).transform;
      const baseTransform = transform === "none" ? "" : transform;
      element.animate([
        { transform: `translate(${deltaX}px, ${deltaY}px) ${baseTransform}`, opacity: "0.84" },
        { transform: baseTransform, opacity: "1" }
      ], {
        duration: 220,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)"
      });
    }
    this.edgesSvg.animate([{ opacity: "0.3" }, { opacity: "1" }], {
      duration: 180,
      easing: "ease-out"
    });
  }

  /** 合并同一帧内的节点尺寸变化，避免表格和图片加载触发重复布局。 */
  private scheduleMeasuredMindMapLayout(): void {
    if (this.measuredLayoutFrame !== null || this.currentMode !== "mindmap" || this.mindMapRenderPending) return;
    this.measuredLayoutFrame = window.requestAnimationFrame(() => {
      this.measuredLayoutFrame = null;
      this.applyMeasuredMindMapLayout();
    });
  }

  /**
   * 使用浏览器实际渲染尺寸重新执行碰撞避让。
   *
   * 表格、代码和图片节点的真实高度可能大于模型估算值，因此必须在 DOM
   * 完成排版后更新包围盒、节点坐标、连接线和画布边界。
   */
  private applyMeasuredMindMapLayout(): void {
    if (this.currentMode !== "mindmap" || !this.nodesLayerEl.isConnected) return;
    const viewportAnchor = this.captureMindMapViewportAnchor(this.selectedId);
    const previousNodeRects = this.captureMindMapNodeRects();
    const appearance = this.getAppearance();
    const measured = new Map<string, { width: number; height: number }>();
    for (const [id, element] of this.mindMapNodeElements) {
      const size = {
        width: Math.max(1, element.offsetWidth),
        height: Math.max(1, element.offsetHeight)
      };
      measured.set(id, size);
      this.observedMindMapNodeSizes.set(id, size);
    }
    if (!measured.size) return;

    this.layout = computeLayout(this.document.root, this.document.layout, appearance.fontSize ?? 14, appearance.nodeVisualStyle ?? "card", appearance, measured);

    for (const position of this.layout.nodes) {
      const element = this.mindMapNodeElements.get(position.node.id);
      if (!element) continue;
      element.style.left = `${position.x}px`;
      element.style.top = `${position.y}px`;
    }
    const branchColorMap = appearance.colorfulBranches ? buildBranchColorMap(this.document.root, appearance.branchColors) : new Map<string, string>();
    this.renderMindMapEdges(appearance, branchColorMap);
    this.restoreMindMapViewportAnchor(viewportAnchor);
    this.playMindMapLayoutAnimation(previousNodeRects);
  }

  /**
   * 应用transform，并保持模型、界面和持久化状态的一致性。
   */
  private applyTransform(): void {
    this.viewportController.applyTransform();
  }

  /**
   * Selects every non-root node so bulk operations never affect the protected main node.
   */
  private selectAllNodesExceptRoot(): void {
    const ids = this.nodeTreeNodes()
      .filter((node) => node.id !== this.document.root.id)
      .map((node) => node.id);
    this.selectedIds.clear();
    for (const id of ids) this.selectedIds.add(id);
    this.selectedId = ids.at(-1) ?? "";
    this.applySelectionClasses();
  }

  /**
   * Selects one node and clears any prior multi-selection.
   *
   * @param id Stable identifier of the node to select, or null to clear the selection.
   */
  private selectNode(id: string | null): void {
    this.selectedIds.clear();
    this.selectedId = id ?? "";
    if (id) {
      this.selectedIds.add(id);
      // 空白画布拖拽/取消选中后仍记住最近聚焦节点，供非导图模式初始落点使用。
      this.focusAnchorNodeId = id;
    }
    this.applySelectionClasses();
    if (id) {
      this.rememberLocation(this.createSelectionLocation(id));
    }
  }

  /**
   * Adds or removes one node from the current multi-selection.
   *
   * @param id Node identifier.
   */
  private toggleNodeSelection(id: string): void {
    if (id === this.document.root.id) return;
    if (this.selectedIds.has(id)) this.selectedIds.delete(id);
    else this.selectedIds.add(id);
    let lastId = "";
    for (const selectedId of this.selectedIds) lastId = selectedId;
    this.selectedId = lastId;
    this.applySelectionClasses();
    if (this.selectedId) {
      this.rememberLocation(this.createSelectionLocation(this.selectedId));
    }
  }

  /**
   * 为一次节点点击构建位置。文章、大纲和通读模式保留节点当前的屏幕比例，
   * 防止后续设置刷新把刚点击的节点强制拉到固定 35% 高度。
   */
  private createSelectionLocation(id: string): ReadingLocation {
    const sections = this.readingLocationSections();
    if (this.currentMode === "mindmap") {
      return createReadingLocation(sections, this.options.currentFilePath, id, 0, 0.5);
    }
    const scroller = this.currentMode === "outline" ? this.outlineEl : this.articleEl;
    const viewport = scroller.getBoundingClientRect();
    const matches = Array.from(scroller.querySelectorAll<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`))
      .map((element) => ({ element, rect: element.getBoundingClientRect() }))
      .filter(({ rect }) => rect.height > 0)
      .sort((left, right) => {
        const leftVisible = left.rect.bottom >= viewport.top && left.rect.top <= viewport.bottom ? 0 : 1;
        const rightVisible = right.rect.bottom >= viewport.top && right.rect.top <= viewport.bottom ? 0 : 1;
        return leftVisible - rightVisible || left.rect.height - right.rect.height;
      });
    const target = matches[0];
    if (!target) return createReadingLocation(sections, this.options.currentFilePath, id, 0, 0.35);
    const filePath = target.element.dataset.filePath ?? this.options.currentFilePath;
    return createReadingLocation(
      sections,
      filePath,
      id,
      0.5,
      viewportAnchorRatio(target.rect.top, target.rect.height, viewport.top, viewport.height, 0.5, 0.35)
    );
  }

  /** Records the current logical selection as the state already represented by rendered DOM. */
  private syncAppliedSelectionSnapshot(): void {
    this.appliedSelectionIds.clear();
    for (const id of this.selectedIds) this.appliedSelectionIds.add(id);
    this.selectionClassSyncValid = true;
  }

  /** Returns the currently visible non-canvas container that can render node selection classes. */
  private activeSelectionScope(): HTMLElement | null {
    if (this.currentMode === "outline") return this.outlineEl;
    if (this.currentMode === "article" || this.currentMode === "reading") return this.articleEl;
    return null;
  }

  /** Applies selection CSS classes to the active rendered representation of one node ID. */
  private applySelectionClassesForId(id: string, multi: boolean): void {
    const selected = this.selectedIds.has(id);
    const apply = (element: HTMLElement): void => {
      element.toggleClass("is-selected", selected);
      element.toggleClass("is-multi-selected", selected && multi);
    };
    if (this.currentMode === "mindmap") {
      const mindMapElement = this.mindMapNodeElements.get(id);
      if (mindMapElement) apply(mindMapElement);
      return;
    }
    const scope = this.activeSelectionScope();
    if (!scope) return;
    scope.querySelectorAll<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`).forEach(apply);
  }

  /**
   * Synchronizes selection classes in the active editor view.
   *
   * Normal clicks and marquee updates touch only IDs whose selected or multi-selected state changed.
   * A rebuilt outline/article DOM invalidates the snapshot and intentionally performs one full sync.
   * Hidden views are rebuilt before becoming active, so they do not receive redundant selection writes.
   */
  private applySelectionClasses(): void {
    const multi = this.selectedIds.size > 1;
    if (!this.selectionClassSyncValid) {
      if (this.currentMode === "mindmap") {
        for (const [id, element] of this.mindMapNodeElements) {
          const selected = this.selectedIds.has(id);
          element.toggleClass("is-selected", selected);
          element.toggleClass("is-multi-selected", selected && multi);
        }
      } else {
        const scope = this.activeSelectionScope();
        const elements = scope?.querySelectorAll<HTMLElement>("[data-node-id]") ?? [];
        for (let index = 0; index < elements.length; index += 1) {
          const element = elements[index]!;
          const id = element.dataset.nodeId;
          if (!id) continue;
          const selected = this.selectedIds.has(id);
          element.toggleClass("is-selected", selected);
          element.toggleClass("is-multi-selected", selected && multi);
        }
      }
    } else {
      for (const id of selectionClassDelta(this.appliedSelectionIds, this.selectedIds)) {
        this.applySelectionClassesForId(id, multi);
      }
    }
    this.syncAppliedSelectionSnapshot();
    this.updateToolbarAvailability();
  }

  /** Rebuilds the live node/parent lookup snapshot after a structural tree change or full render. */
  private rebuildNodeTreeIndex(): NodeTreeIndex {
    this.nodeTreeIndex = buildNodeTreeIndex(this.document.root);
    this.nodeTreeIndexStale = false;
    return this.nodeTreeIndex;
  }

  /** Marks the live node/parent index stale after a structural mutation; the next read rebuilds it. */
  private markNodeTreeIndexStale(): void {
    this.nodeTreeIndexStale = true;
  }

  /** Returns the current tree snapshot, rebuilding after structural changes even when the root identity is unchanged. */
  private currentNodeTreeIndex(): NodeTreeIndex {
    if (!this.nodeTreeIndex || this.nodeTreeIndexStale || this.nodeTreeIndex.root !== this.document.root) return this.rebuildNodeTreeIndex();
    return this.nodeTreeIndex;
  }

  /** Finds a live node by stable ID without rescanning the document tree. */
  private nodeById(nodeId: string): MindMapNode | null {
    return this.currentNodeTreeIndex().byId.get(nodeId) ?? null;
  }

  /** Finds the direct parent of a live node by stable ID without rescanning the document tree. */
  private parentNodeById(nodeId: string): MindMapNode | null {
    return this.currentNodeTreeIndex().parentById.get(nodeId) ?? null;
  }

  /** Returns the current depth-first node snapshot for repeated filtering and ordered operations. */
  private nodeTreeNodes(): readonly MindMapNode[] {
    return this.currentNodeTreeIndex().nodes;
  }

  /** Returns root-to-parent ancestors using the current parent lookup snapshot. */
  private nodeAncestors(nodeId: string): MindMapNode[] {
    return indexedAncestors(this.currentNodeTreeIndex(), nodeId);
  }

  /** Returns whether one live node is nested below the supplied ancestor. */
  private nodeHasAncestor(nodeId: string, ancestorId: string): boolean {
    return indexedHasAncestor(this.currentNodeTreeIndex(), nodeId, ancestorId);
  }

  /**
   * Resolves the primary selection through the shared node-tree index.
   * @returns The live selected node, or null when the selection is stale.
   */
  private selectedNode(): MindMapNode | null {
    return this.selectedId ? this.nodeById(this.selectedId) : null;
  }

  /**
   * 创建configured node，并保持模型、界面和持久化状态的一致性。
   *
   * @param text 要显示、搜索、解析或写入的文本。
   * @returns 当前操作生成、查找或规范化后的结果。
   */
  private createConfiguredNode(text = "新节点"): MindMapNode {
    const node = createNode(text);
    if (this.options.defaultNodeShape !== "rounded") node.style = { shape: this.options.defaultNodeShape };
    return node;
  }

  /**
   * 判断键盘事件是否匹配用户配置的组合键。
   *
   * @param event 当前键盘事件。
   * @param shortcut 形如 Ctrl+B 或 Ctrl+Shift+C 的快捷键文本。
   * @returns 当前事件是否与快捷键一致。
   */
  private shortcutMatches(event: KeyboardEvent, shortcut: string): boolean {
    const parts = shortcut.toLowerCase().split("+").map((part) => part.trim()).filter(Boolean);
    if (!parts.length) return false;
    const wantsMod = parts.includes("ctrl") || parts.includes("cmd") || parts.includes("mod");
    const eventKey = event.key === " " ? "space" : event.key.startsWith("Arrow") ? event.key.slice(5).toLowerCase() : event.key.toLowerCase();
    return eventKey === parts.at(-1)
      && (event.ctrlKey || event.metaKey) === wantsMod
      && event.shiftKey === parts.includes("shift")
      && event.altKey === parts.includes("alt");
  }

  /**
   * Returns whether a double-click landed in the edge band reserved for the
   * full node editor instead of the central quick-edit area.
   *
   * @param event Double-click position to inspect.
   * @param nodeEl Rendered node element that defines the hit area.
   */
  private isNearNodeEdge(event: MouseEvent, nodeEl: HTMLElement): boolean {
    const rect = nodeEl.getBoundingClientRect();
    const distance = Math.min(
      event.clientX - rect.left,
      rect.right - event.clientX,
      event.clientY - rect.top,
      rect.bottom - event.clientY
    );
    return distance <= 18;
  }

  /** 在节点本体中启动轻量富文本输入。 */
  private beginInlineEdit(nodeId: string, blockId?: string, protectInitialFocus = false): void {
    if (this.readOnly) return;
    const node = this.nodeById(nodeId);
    if (!node) return;
    this.selectNode(nodeId);
    this.inlineEditingId = nodeId;
    if (this.currentMode === "mindmap" && this.options.nodeEditorPosition === "right") {
      this.openSelectedNodeEditor();
    }
    if (this.currentMode !== "mindmap") {
      const scope = this.currentMode === "outline" ? this.outlineEl : this.articleEl;
      const nodeScope = scope.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nodeId)}"]`);
      const inlineElement = blockId
        ? nodeScope?.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(blockId)}"][data-mms-inline-editable="true"]`)
        : nodeScope?.querySelector<HTMLElement>(`[data-mms-inline-editable="true"]`);
      if (inlineElement) this.activateInlineEditable(inlineElement, true, protectInitialFocus);
      return;
    }
    const nodeEl = this.mindMapNodeElements.get(nodeId);
    const content = nodeEl?.querySelector<HTMLElement>(".mmc-node-content");
    if (!nodeEl || !content) return;
    const blocks = nodeContentBlocks(node);
    // Legacy and pasted nodes can have only `text`, so every read synthesizes a
    // temporary block ID. Keep the DOM block ID from the double-click and turn
    // that exact rendered block into the persisted first text block on save.
    const textBlock = blockId
      ? blocks.find((block): block is MindMapTextContentBlock => block.type === "text" && block.id === blockId)
      : blocks.find((block): block is MindMapTextContentBlock => block.type === "text");
    // Space-triggered edits pass no blockId. Legacy and pasted nodes only have
    // `text`, so every model read synthesizes a fresh block ID that never matches
    // the rendered DOM. Prefer the ID already rendered in the DOM and turn that
    // exact element into the editor; otherwise a duplicate text block appears.
    const activeBlockId = blockId
      ?? content.querySelector<HTMLElement>(".mmc-node-text[data-block-id]")?.dataset.blockId
      ?? textBlock?.id
      ?? newId();
    let editor = content.querySelector<HTMLElement>(`.mmc-node-text[data-block-id="${CSS.escape(activeBlockId)}"]`);
    if (!editor) editor = content.createDiv({ cls: "mmc-node-main mmc-node-text-block" }).createDiv({ cls: "mmc-node-text" });
    editor.dataset.blockId = activeBlockId;
    editor.contentEditable = "true";
    editor.spellcheck = true;
    editor.addClass("is-inline-editing");
    editor.setAttr("role", "textbox");
    editor.setAttr("aria-label", "输入节点文字");
    renderRichTextRuns(editor, textBlock?.richText, textBlock?.text ?? nodePlainText(node), false);

    let historyCaptured = false;
    const save = (): void => {
      const values = readRichTextEditor(editor!);
      const normalized = normalizeMarkdownRichText(values.richText, values.text);
      if (!historyCaptured) {
        this.captureHistorySnapshot();
        historyCaptured = true;
      }
      const blocks = nodeContentBlocks(node);
      let block = blocks.find((item): item is MindMapTextContentBlock => item.type === "text" && item.id === activeBlockId);
      if (!block) {
        if (!normalized.text.trim() && blocks.length) return;
        block = { id: activeBlockId, type: "text", text: "" };
        const legacyTextIndex = Array.isArray(node.content) && node.content.length
          ? -1
          : blocks.findIndex((item) => item.type === "text");
        if (legacyTextIndex >= 0) blocks.splice(legacyTextIndex, 1, block);
        else blocks.unshift(block);
      }
      const blockIndex = blocks.indexOf(block);
      if (!normalized.text.trim() && blocks.length > 1) blocks.splice(blockIndex, 1);
      else {
        block.text = normalized.text;
        block.richText = normalized.richText;
      }
      node.content = blocks;
      syncNodeContentFields(node);
      if (node.id === this.document.root.id && values.text) this.document.title = values.text;
      this.scheduleInlineContentNotify();
      this.markSaving();
      this.viewportEl.dispatchEvent(new CustomEvent("mms-inline-node-change", { detail: { nodeId } }));
    };
    let savedSelection: { start: number; end: number } | null = null;
    const rememberSelection = (): { start: number; end: number } | null => {
      const selection = window.getSelection();
      if (!selection?.rangeCount) return null;
      const range = selection.getRangeAt(0);
      if (!editor!.contains(range.commonAncestorContainer)) return null;
      const before = range.cloneRange();
      before.selectNodeContents(editor!);
      before.setEnd(range.startContainer, range.startOffset);
      savedSelection = { start: before.toString().length, end: before.toString().length + range.toString().length };
      return savedSelection;
    };
    const restoreSelection = (selected: { start: number; end: number }): void => {
      const walker = document.createTreeWalker(editor!, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      let offset = 0;
      let startNode: Node | null = null;
      let endNode: Node | null = null;
      let startOffset = 0;
      let endOffset = 0;
      while (node) {
        const length = node.textContent?.length ?? 0;
        if (!startNode && selected.start <= offset + length) {
          startNode = node;
          startOffset = Math.max(0, selected.start - offset);
        }
        if (!endNode && selected.end <= offset + length) {
          endNode = node;
          endOffset = Math.max(0, selected.end - offset);
          break;
        }
        offset += length;
        node = walker.nextNode();
      }
      if (!startNode || !endNode) return;
      const range = document.createRange();
      range.setStart(startNode, startOffset);
      range.setEnd(endNode, endOffset);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    };
    const applyStyle = (patch: Partial<MindMapTextStyle> | null): void => {
      const selected = rememberSelection() ?? savedSelection;
      if (!selected || selected.start === selected.end) {
        new Notice("请先选择需要设置格式的文字");
        return;
      }
      save();
      const blocks = nodeContentBlocks(node);
      const block = blocks.find((item): item is MindMapTextContentBlock => item.type === "text" && item.id === activeBlockId);
      if (!block) return;
      const key = patch ? Object.keys(patch)[0] as keyof MindMapTextStyle : null;
      if (patch && key && key !== "color") {
        const styles = richTextCharacterStyles(block.richText, block.text);
        const enabled = styles.slice(selected.start, selected.end).every((style) => style[key] === true);
        patch = { [key]: !enabled };
      }
      block.richText = applyRichTextStyleRange(block.text, block.richText, selected.start, selected.end, patch);
      renderRichTextRuns(editor!, block.richText, block.text, false);
      save();
      editor!.focus();
      restoreSelection(selected);
    };
    const formatBar = nodeEl.createDiv({ cls: "mmc-inline-format-bar is-hidden" });
    const formatButton = (label: string, title: string, style: "bold" | "italic" | "underline"): void => {
      const button = formatBar.createEl("button", { text: label, attr: { type: "button", title, "aria-label": title } });
      button.addClass(`is-${style}`);
      button.addEventListener("pointerdown", (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        applyStyle({ [style]: true });
      });
    };
    formatButton("B", `加粗（${this.options.richTextShortcuts.bold}）`, "bold");
    formatButton("I", `斜体（${this.options.richTextShortcuts.italic}）`, "italic");
    formatButton("U", `下划线（${this.options.richTextShortcuts.underline}）`, "underline");
    const colorBtn = formatBar.createEl("button", { cls: "mmc-color-btn", attr: { type: "button", title: "文字颜色" } });
    colorBtn.createSpan({ text: "A" });
    colorBtn.style.color = this.lastRichTextColor;

    const popover = formatBar.createDiv({ cls: "mms-color-popover is-hidden" });
    const COMMON_COLORS = ["#ef4444","#f97316","#eab308","#22c55e","#06b6d4","#3b82f6","#8b5cf6","#ec4899","#6b7280","#1f2937"];
    for (const swatch of COMMON_COLORS) {
      const dot = popover.createEl("button", { attr: { type: "button", "data-color": swatch } });
      dot.style.backgroundColor = swatch;
      dot.addEventListener("click", () => {
        this.lastRichTextColor = swatch;
        colorBtn.style.color = swatch;
        lastDot.style.backgroundColor = swatch;
        nativeInput.value = swatch;
        applyStyle({ color: swatch });
        popover.addClass("is-hidden");
        editor!.focus();
      });
    }
    const customRow = popover.createDiv({ cls: "mms-color-popover-row" });
    const lastDot = customRow.createEl("button", { cls: "mms-color-last", attr: { type: "button", title: "上次颜色" } });
    lastDot.style.backgroundColor = this.lastRichTextColor;
    lastDot.addEventListener("click", () => {
      applyStyle({ color: this.lastRichTextColor });
      popover.addClass("is-hidden");
      editor!.focus();
    });
    const nativeInput = customRow.createEl("input", { attr: { type: "color", "aria-label": "自定义" } });
    nativeInput.value = this.lastRichTextColor;
    nativeInput.addEventListener("input", () => {
      this.lastRichTextColor = nativeInput.value;
      colorBtn.style.color = nativeInput.value;
      lastDot.style.backgroundColor = nativeInput.value;
      applyStyle({ color: nativeInput.value });
      popover.addClass("is-hidden");
      editor!.focus();
    });
    colorBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      rememberSelection();
      popover.toggleClass("is-hidden", !popover.hasClass("is-hidden"));
    });
    const clearFormat = formatBar.createEl("button", { text: "Tx", attr: { type: "button", title: "清除格式", "aria-label": "清除格式" } });
    clearFormat.addClass("is-clear-format");
    clearFormat.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    clearFormat.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      applyStyle(null);
    });
    document.addEventListener("pointerdown", (closeEvent) => {
      if (!formatBar.contains(closeEvent.target as Node) && !popover.contains(closeEvent.target as Node)) {
        popover.addClass("is-hidden");
      }
    });
    const updateFormatBar = (): void => {
      const selected = rememberSelection();
      formatBar.toggleClass("is-hidden", !selected || selected.start === selected.end);
    };
    editor.addEventListener("mouseup", updateFormatBar);
    editor.addEventListener("keyup", updateFormatBar);
    const selectionChange = (): void => {
      if (document.activeElement === editor) updateFormatBar();
    };
    document.addEventListener("selectionchange", selectionChange);
    editor.addEventListener("input", save);
    let lastHandledShortcut = "";
    const handleFormatShortcut = (event: KeyboardEvent): boolean => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        save();
        editor!.blur();
        return true;
      }
      const command = this.shortcutMatches(event, this.options.richTextShortcuts.bold) ? "bold"
        : this.shortcutMatches(event, this.options.richTextShortcuts.italic) ? "italic"
          : this.shortcutMatches(event, this.options.richTextShortcuts.underline) ? "underline" : null;
      if (command) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        lastHandledShortcut = `${command}:${event.timeStamp}`;
        applyStyle({ [command]: true });
        return true;
      } else if (this.shortcutMatches(event, this.options.richTextShortcuts.color)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        lastHandledShortcut = `color:${event.timeStamp}`;
        rememberSelection();
        applyStyle({ color: this.lastRichTextColor });
        return true;
      } else if (event.key === "Escape") {
        event.preventDefault();
        editor!.blur();
      }
      return false;
    };
    editor.addEventListener("keydown", handleFormatShortcut, true);
    const windowShortcut = (event: KeyboardEvent): void => {
      if (document.activeElement === editor) handleFormatShortcut(event);
    };
    window.addEventListener("keydown", windowShortcut, true);
    const windowShortcutFallback = (event: KeyboardEvent): void => {
      // A newly created sibling can receive focus before the initiating Enter
      // key's keyup fires. Do not let that stale keyup immediately blur it.
      if (initialFocusProtected || document.activeElement !== editor) return;
      const handledAt = Number(lastHandledShortcut.split(":").at(-1) ?? 0);
      if (handledAt && event.timeStamp - handledAt < 1000) return;
      handleFormatShortcut(event);
    };
    window.addEventListener("keyup", windowShortcutFallback, true);
    editor.addEventListener("beforeinput", (event) => {
      const command = event.inputType === "formatBold" ? "bold"
        : event.inputType === "formatItalic" ? "italic"
          : event.inputType === "formatUnderline" ? "underline" : null;
      if (!command || lastHandledShortcut.startsWith(`${command}:`)) return;
      event.preventDefault();
      applyStyle({ [command]: true });
    });
    let editingFinished = false;
    let initialFocusProtected = protectInitialFocus;
    editor.addEventListener("blur", (event) => {
      const related = event.relatedTarget;
      if (editingFinished || (related instanceof Node && (formatBar.contains(related)
        || document.querySelector(".mms-node-editor-right")?.contains(related)))) return;
      if (initialFocusProtected) {
        // A stale keyup from the creating Enter/Tab press blurs without a related
        // target; pull focus back. Real user clicks carry a relatedTarget and end
        // editing normally instead of fighting the pointer.
        if (!related) {
          window.requestAnimationFrame(focusAtEnd);
          return;
        }
      }
      editingFinished = true;
      this.inlineEditingId = null;
      window.removeEventListener("keydown", windowShortcut, true);
      window.removeEventListener("keyup", windowShortcutFallback, true);
      document.removeEventListener("selectionchange", selectionChange);
      save();
      this.flushInlineContentNotify();
      formatBar.remove();
      if (!this.nodeById(node.id)) return;
      editor!.contentEditable = "false";
      editor!.removeClass("is-inline-editing");
      editor!.removeAttribute("role");
      editor!.removeAttribute("aria-label");
      this.refreshAfterInlineTextCommit(node.id);
      // Enter/Escape blur the editor without a relatedTarget, leaving DOM focus
      // on <body>. handleKeydown is bound to rootEl (capture), so keys that
      // follow are lost (Enter no-op, Tab does native tab navigation instead of
      // adding a node). Pull focus back onto the focusable editor root so global
      // mind-map shortcuts resume. Never steal focus from a real click target.
      if (this.currentMode === "mindmap" && !related) {
        this.rootEl.focus({ preventScroll: true });
        this.callbacks.onDebugLog("editor", "inline-edit-commit-refocus", { nodeId: node.id, blockId: activeBlockId });
      }
    });
    const focusAtEnd = (): void => {
      if (!document.body.contains(editor!)) return;
      editor!.focus();
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor!);
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
    };
    focusAtEnd();
    if (this.options.nodeEditorPosition === "right" || protectInitialFocus) {
      window.requestAnimationFrame(focusAtEnd);
      // The stale keyup of the creating Enter/Tab press can arrive well after
      // 50ms (slow key release), so creation flows guard for a longer window.
      window.setTimeout(() => {
        initialFocusProtected = false;
        focusAtEnd();
      }, protectInitialFocus ? 220 : 50);
    }
  }

  /**
   * 添加child，并保持模型、界面和持久化状态的一致性。
   */
  private addChild(): void {
    if (!this.ensureEditable()) return;
    const selected = this.selectedNode() ?? this.document.root;
    const node = this.createConfiguredNode("");
    // 创建即导航到新节点：显式传 null 阻止 mutate 用变更前的旧位置恢复视口与选择，
    // 否则新建节点会立刻失焦、无法进入行内编辑。
    this.markStructureFocusTarget(node.id);
    this.mutate(() => {
      appendChild(selected, node);
      this.selectedId = node.id;
    }, null);
    this.focusCreatedStructureNode(node.id);
  }

  /**
   * 记录本次结构创建后要聚焦的节点。文章渲染还会用旧语义位置恢复视口并重设选中节点，
   * 需要该标记把恢复目标换成新节点；导图与大纲模式只依赖上面的 `null` 跳过恢复。
   */
  private markStructureFocusTarget(nodeId: string): void {
    this.pendingStructureFocusNodeId = this.currentMode === "article" ? nodeId : null;
  }

  /**
   * 添加sibling，并保持模型、界面和持久化状态的一致性。
   */
  private addSibling(): void {
    if (!this.ensureEditable()) return;
    const selected = this.selectedNode();
    if (!selected || selected.id === this.document.root.id) {
      this.addChild();
      return;
    }
    const parent = this.parentNodeById(selected.id);
    if (!parent) return;
    const node = this.createConfiguredNode("");
    this.markStructureFocusTarget(node.id);
    this.mutate(() => {
      insertSiblingAfter(this.document.root, selected.id, node, this.currentNodeTreeIndex());
      this.selectedId = node.id;
    }, null);
    this.focusCreatedStructureNode(node.id);
  }

  /** Inserts a text block after the context block, or appends it when no block was targeted. */
  private insertTextBlock(afterBlockId?: string): void {
    if (!this.ensureEditable()) return;
    const selected = this.selectedNode();
    if (!selected) return;
    let blockId = "";
    this.mutateWithoutArticleContext(() => { blockId = this.insertTextBlockAfter(selected, afterBlockId); });
    window.requestAnimationFrame(() => {
      this.bringNodeIntoView(selected.id);
      this.beginInlineEdit(selected.id, blockId, true);
    });
  }

  /**
   * 编辑selected，并保持模型、界面和持久化状态的一致性。
   */
  private editSelected(initialBlockId?: string): void {
    if (this.currentMode === "article") {
      this.editSelectedArticleContent();
      return;
    }
    this.openSelectedNodeEditor(initialBlockId);
  }

  /** Starts context-menu editing while isolating article-only focus handoff behavior. */
  private editSelectedFromContextMenu(): void {
    if (this.currentMode === "article") {
      this.editSelectedArticleContent(true);
      return;
    }
    this.editSelected();
  }

  /** Opens the complete node editor used by the mind-map and outline modes. */
  private openSelectedNodeEditor(initialBlockId?: string): void {
    if (!this.ensureEditable()) return;
    const selected = this.selectedNode();
    if (!selected) return;
    let historyCaptured = false;
    const modal = new NodeEditModal(this.app, selected, this.options.defaultNodeShape, {
      resolveImage: this.callbacks.resolveImage,
      onSavePastedImage: this.callbacks.onSavePastedImage,
      getImageHosts: this.callbacks.getImageHosts,
      getDefaultUploadHostIds: this.callbacks.getDefaultUploadHostIds,
      onUploadImage: this.callbacks.onUploadImage,
      onReadImageSource: this.callbacks.onReadImageSource,
      onScheduleAutoUpload: this.callbacks.onScheduleAutoUpload,
      onSaveAttachmentFile: this.callbacks.onSaveAttachmentFile,
      onScheduleFileAssetDeletion: this.callbacks.onScheduleFileAssetDeletion,
      onOpenFileAsset: this.callbacks.onOpenFileAsset
    }, (values, mode) => {
      const previousArticleTitle = nodePlainText(selected);
      const previousNumberingMode = selected.articleNumberingMode;
      const previousNumberingLevel = selected.articleNumberingLevel;
      // A continuously open editor may autosave many times. Capture one undo
      // snapshot for the whole editing session instead of one snapshot per keypress.
      if (!historyCaptured) {
        this.captureHistorySnapshot();
        historyCaptured = true;
      }
      replaceNodeContentBlocks(selected, values.content);
      selected.note = values.note || undefined;
      selected.link = values.link || undefined;
      selected.icon = values.icon || undefined;
      selected.tags = values.tags.length ? values.tags : undefined;
      selected.articleNumberingMode = values.articleNumberingMode;
      selected.articleNumberingLevel = values.articleNumberingMode === "manual" ? values.articleNumberingLevel : undefined;
      const style = {
        color: values.color,
        textColor: values.textColor,
        borderColor: values.borderColor,
        borderWidth: values.borderWidth,
        shape: values.shape,
        bold: values.bold,
        italic: values.italic,
        underline: values.underline,
        fontSize: values.fontSize,
        textAlign: values.textAlign,
        width: values.width,
        minHeight: values.minHeight
      };
      selected.style = Object.values(style).some((value) => value !== undefined) ? style : undefined;
      if (selected.id === this.document.root.id) {
        const title = nodePlainText(selected);
        if (title) this.document.title = title;
      }
      const articleContextImpact: ArticleContextChangeImpact =
        previousNumberingMode !== selected.articleNumberingMode
        || previousNumberingLevel !== selected.articleNumberingLevel
          ? "structure"
          : previousArticleTitle !== nodePlainText(selected)
            ? "content"
            : "none";
      this.notifyDocumentChange(articleContextImpact);
      this.markSaving();
      if (this.inlineEditingId === selected.id) {
        const inline = this.mindMapNodeElements.get(selected.id)?.querySelector<HTMLElement>(
          ".mmc-node-text.is-inline-editing"
        ) ?? null;
        const textBlock = nodeContentBlocks(selected).find((block): block is MindMapTextContentBlock => block.type === "text");
        if (inline && document.activeElement !== inline) renderRichTextRuns(inline, textBlock?.richText, textBlock?.text ?? "", false);
      } else if (this.currentMode === "mindmap") {
        this.refreshMindMapNode(selected.id);
      } else if (mode === "commit") {
        this.render();
      }
    }, this.options.richTextShortcuts, this.options.nodeEditorPosition, this.viewportEl, initialBlockId);
    modal.open();
    if (this.options.nodeEditorPosition === "right" && this.inlineEditingId === selected.id) {
      modal.releaseKeyboardScope();
    }
  }

  /** Returns the first inline-editable article element for one rendered node. */
  private articleInlineEditable(nodeId: string): HTMLElement | null {
    return this.articleEl.querySelector<HTMLElement>(
      `[data-node-id="${CSS.escape(nodeId)}"] [data-mms-inline-editable="true"]`
    );
  }

  /** Returns the article-specific edit action shown in context and inline menus. */
  private articleEditActionLabel(node: MindMapNode | null): string {
    if (this.currentMode !== "article" || !node) return "编辑节点";
    return this.articleInlineEditable(node.id) ? "编辑当前内容" : "添加正文";
  }

  /**
   * Focuses the current article line, or creates a temporary body line for content-only nodes.
   *
   * @param protectInitialFocus Whether to reclaim focus while an Obsidian context menu finishes closing.
   */
  private editSelectedArticleContent(protectInitialFocus = false): void {
    if (!this.ensureEditable()) return;
    const selected = this.selectedNode();
    if (!selected) return;
    const inlineElement = this.articleInlineEditable(selected.id);
    if (inlineElement) {
      this.activateInlineEditable(inlineElement, true, protectInitialFocus);
      return;
    }
    const section = this.articleEl.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(selected.id)}"]`);
    if (!section) return;
    const paragraph = section.createEl("p", {
      cls: `mms-article-leaf-text${this.options.articleLeafBulletsEnabled ? " is-bulleted" : ""}${this.options.articleLeafTextAlignment === "auto" ? " is-auto-aligned" : ""}`
    });
    paragraph.dataset.mmsTransientArticleBody = "true";
    if (this.options.articleLeafBulletsEnabled) {
      paragraph.dataset.bulletStyle = this.options.articleLeafBulletStyle;
      if (this.options.articleLeafBulletColor) {
        paragraph.style.setProperty("--mms-article-bullet-color", this.options.articleLeafBulletColor);
      }
    }
    const actions = section.querySelector<HTMLElement>(":scope > .mms-inline-node-actions");
    if (actions) section.insertBefore(paragraph, actions);
    this.makeInlineEditable(paragraph, selected, "正文段落");
    paragraph.addEventListener("blur", () => {
      window.requestAnimationFrame(() => {
        if (paragraph.isConnected && !paragraph.textContent?.trim()) paragraph.remove();
      });
    }, { once: true });
    this.activateInlineEditable(paragraph, true, protectInitialFocus);
  }

  /** Creates a structured question as a child of the selected node. */
  private addQuestionChild(): void {
    if (!this.ensureEditable()) return;
    const parent = this.selectedNode() ?? this.document.root;
    const node = this.createConfiguredNode("");
    node.question = createMindMapQuestion();
    syncMindMapQuestionFields(node);
    this.mutate(() => {
      parent.collapsed = false;
      parent.children.push(node);
      this.selectedId = node.id;
    });
    this.editQuestion(node);
  }

  /** Applies an AI JSON response to the scoped node or adds it as a question child for page-wide AI. */
  applyAiQuestion(responseText: string, nodeId?: string): boolean {
    if (!this.ensureEditable()) return false;
    const scopedNode = nodeId ? this.nodeById(nodeId) : null;
    if (nodeId && !scopedNode) throw new Error("要整理的节点已经不存在，请重新打开 AI 助手");
    const parent = scopedNode ?? this.selectedNode() ?? this.document.root;
    const fallback = scopedNode?.question ?? {
      ...createMindMapQuestion(),
      stem: scopedNode ? nodeContentBlocks(scopedNode) : []
    };
    const question = parseRecognizedQuestion(responseText, fallback);
    if (!question) throw new Error("AI 未返回可解析的题目 JSON");
    this.mutate(() => {
      if (scopedNode) {
        scopedNode.question = question;
        syncMindMapQuestionFields(scopedNode);
        this.selectedId = scopedNode.id;
        return;
      }
      const node = this.createConfiguredNode("");
      node.question = question;
      syncMindMapQuestionFields(node);
      parent.collapsed = false;
      parent.children.push(node);
      this.selectedId = node.id;
    });
    return true;
  }

  /** Converts AI JSON into a question node, then fills missing answers and analysis through the configured question assistant. */
  async applyAndEnrichAiQuestion(responseText: string, nodeId?: string): Promise<boolean> {
    if (!this.applyAiQuestion(responseText, nodeId)) return false;
    const node = nodeId ? this.nodeById(nodeId) : this.selectedNode();
    if (!node?.question) return true;
    const questionText = [node.question.stem, ...node.question.options.map((option) => option.content)]
      .flat().filter((block): block is MindMapTextContentBlock => block.type === "text")
      .map((block) => block.text.trim()).filter(Boolean).join("\n");
    if (!questionText) return true;
    const enriched = parseQuestionEnrichment(await this.callbacks.onEnrichQuestion(questionText), node.question);
    if (!enriched) throw new Error("AI 未返回可解析的题目补全结果");
    this.mutate(() => {
      node.question = enriched.question;
      syncMindMapQuestionFields(node);
    });
    return true;
  }

  /** Opens the structured question editor and mirrors its stem into normal node content. */
  private editQuestion(node = this.selectedNode()): void {
    if (!this.ensureEditable() || !node) return;
    const initialQuestion = node.question ?? { ...createMindMapQuestion(), stem: nodeContentBlocks(node) };
    new QuestionEditModal(this.app, initialQuestion, node.id, {
      onEnrichQuestion: this.callbacks.onEnrichQuestion,
      onReadImageSource: this.callbacks.onReadImageSource,
      onRecognizeImage: this.callbacks.onRecognizeImage
    }, (question) => {
      this.mutate(() => {
        node.question = question;
        syncMindMapQuestionFields(node);
        if (node.id === this.document.root.id && node.text) this.document.title = node.text;
      });
    }).open();
  }

  /** Deletes the node bound to an inline action without relying on mutable selection state. */
  private deleteNodeById(nodeId: string): void {
    if (!this.ensureEditable()) return;
    const node = this.nodeById(nodeId);
    if (!node || node.id === this.document.root.id) {
      new Notice("根节点不能删除");
      return;
    }
    const removedFileAssets = this.collectDeletedFileAssetPaths([nodeId]);
    const fallback = deletionSelectionFallback(this.document.root, [nodeId], this.currentNodeTreeIndex());
    const restoreLocation = this.currentMode === "mindmap" ? null : this.createSelectionLocation(fallback);
    const mindMapAnchor = this.captureMindMapViewportAnchor(fallback);
    if (this.inlineEditingId === nodeId) this.inlineEditingId = null;
    this.mutate(() => {
      deleteNodes(this.document.root, [nodeId]);
      this.selectedId = fallback;
      this.selectedIds.clear();
      this.selectedIds.add(fallback);
    }, restoreLocation);
    this.restoreMindMapViewportAnchor(mindMapAnchor);
    if (removedFileAssets.length) this.callbacks.onScheduleFileAssetDeletion(removedFileAssets);
  }

  /**
   * 删除selected，并保持模型、界面和持久化状态的一致性。
   */
  private deleteSelected(): void {
    if (!this.ensureEditable()) return;
    const batch = topLevelSelectedNodeIds(this.document.root, this.selectedIds, this.currentNodeTreeIndex());
    if (this.selectedIds.size > 1 && batch.length) {
      const removedFileAssets = this.collectDeletedFileAssetPaths(batch);
      const fallback = deletionSelectionFallback(this.document.root, batch, this.currentNodeTreeIndex());
      const restoreLocation = this.currentMode === "mindmap" ? null : this.createSelectionLocation(fallback);
      const mindMapAnchor = this.captureMindMapViewportAnchor(fallback);
      this.mutate(() => {
        deleteNodes(this.document.root, batch);
        this.selectedIds.clear();
        this.selectedId = fallback;
        this.selectedIds.add(fallback);
      }, restoreLocation);
      this.restoreMindMapViewportAnchor(mindMapAnchor);
      if (removedFileAssets.length) this.callbacks.onScheduleFileAssetDeletion(removedFileAssets);
      new Notice(`已删除 ${batch.length} 个所选节点`);
      return;
    }
    const selected = this.selectedNode();
    if (!selected || selected.id === this.document.root.id) {
      new Notice("根节点不能删除");
      return;
    }
    const removedFileAssets = this.collectDeletedFileAssetPaths([selected.id]);
    const fallback = deletionSelectionFallback(this.document.root, [selected.id], this.currentNodeTreeIndex());
    const restoreLocation = this.currentMode === "mindmap" ? null : this.createSelectionLocation(fallback);
    const mindMapAnchor = this.captureMindMapViewportAnchor(fallback);
    this.mutate(() => {
      deleteNodes(this.document.root, [selected.id]);
      this.selectedId = fallback;
      this.selectedIds.clear();
      this.selectedIds.add(this.selectedId);
    }, restoreLocation);
    this.restoreMindMapViewportAnchor(mindMapAnchor);
    if (removedFileAssets.length) this.callbacks.onScheduleFileAssetDeletion(removedFileAssets);
  }

  /**
   * 切换collapse，并保持模型、界面和持久化状态的一致性。
   */
  private toggleCollapse(): void {
    const selected = this.selectedNode();
    if (!selected || !selected.children.length) return;
    this.requestMindMapLayoutAnimation();
    if (this.readOnly) {
      selected.collapsed = !selected.collapsed;
      this.render();
      return;
    }
    this.mutateWithoutArticleContext(() => { selected.collapsed = !selected.collapsed; });
  }

  /**
   * Expands or collapses every branch while keeping the root visible.
   *
   * @param collapsed Whether branches should be collapsed.
   */
  private setAllNodesCollapsed(collapsed: boolean): void {
    const branches = this.nodeTreeNodes().filter((node) => node !== this.document.root && node.children.length > 0);
    if (!branches.some((node) => node.collapsed !== collapsed)) return;
    const apply = (): void => {
      setAllBranchesCollapsed(this.document.root, collapsed);
    };
    // Keep surviving nodes in place while their siblings disappear. The shared
    // FLIP transition avoids the visible jump caused by instantly re-centering
    // the compact tree after a bulk collapse or expansion.
    this.requestMindMapLayoutAnimation();
    if (this.readOnly) {
      apply();
      this.render();
    } else {
      this.mutateWithoutArticleContext(apply);
    }
    // Bulk collapse changes the complete visible bounds. Wait for the rebuilt and
    // measured compact tree, then smoothly bring it back into the viewport.
    if (collapsed && this.currentMode === "mindmap") {
      window.setTimeout(() => this.fitToView(true), 40);
    }
  }

  /** Toggles every non-root branch between fully expanded and fully collapsed. */
  private toggleAllNodesCollapsed(): void {
    if (this.allNodesCollapseToggleTimer !== null) return;
    const branches = this.nodeTreeNodes().filter((node) => node !== this.document.root && node.children.length > 0);
    if (!branches.length) return;
    this.setAllNodesCollapsed(branches.some((node) => !node.collapsed));
    this.allNodesCollapseToggleTimer = window.setTimeout(() => {
      this.allNodesCollapseToggleTimer = null;
    }, 260);
  }


  /**
   * 切换layout，并保持模型、界面和持久化状态的一致性。
   */
  private toggleLayout(): void {
    if (!this.ensureEditable()) return;
    this.mutateWithoutArticleContext(() => { this.document.layout = this.document.layout === "right" ? "balanced" : "right"; });
    window.setTimeout(() => this.fitToView(), 20);
  }

  /**
   * Switches the top-level article between its generated directory and original article content.
   */
  private toggleArticleLanding(): void {
    if (this.currentMode !== "article" || !this.options.showArticleToc) return;
    const current = this.document.view?.articleLandingMode ?? "toc";
    this.setArticleLandingMode(current === "toc" ? "article" : "toc");
  }

  /** Persists one article landing choice without restoring the outgoing page's chapter anchor. */
  private setArticleLandingMode(mode: "toc" | "article"): void {
    this.callbacks.onDebugLog("article", "set-landing-mode", { requestedMode: mode, currentMode: this.currentMode, currentLandingMode: this.document.view?.articleLandingMode, selectedId: this.selectedId });
    if (this.currentMode !== "article" || !this.options.showArticleToc) return;
    const current = this.document.view?.articleLandingMode ?? "toc";
    if (current === mode) {
      this.render();
      return;
    }
    this.cancelReadingLocationRestore();
    this.pendingArticleFocusLocation = null;
    if (mode === "article") this.pendingArticleDirectoryFocusNodeId = null;
    this.document.view = { ...(this.document.view ?? {}), articleLandingMode: mode };
    this.invalidateDocumentSnapshotJson();
    this.render();
  }


  /**
   * 编辑appearance，并保持模型、界面和持久化状态的一致性。
   */
  private editAppearance(): void {
    new AppearanceModal(
      this.app,
      this.getAppearance(),
      {
        articleNumberingMode: this.document.root.articleNumberingMode,
        articleNumberingLevel: this.document.root.articleNumberingLevel
      },
      this.document.view?.articleTocMaxDepth,
      this.options.articleTocMaxDepth,
      this.document.view?.articleMiniMap,
      this.options.showArticleMiniMap,
      this.document.appearance ?? {},
      this.document.articleStyle,
      {
        tocStyle: this.options.articleTocStyle,
        enabled: this.options.articleLeafBulletsEnabled,
        style: this.options.articleLeafBulletStyle,
        color: this.options.articleLeafBulletColor,
        alignment: this.options.articleLeafTextAlignment,
        numberingEnabled: this.options.articleLeafNumberingEnabled,
        numberingStyle: this.options.articleLeafNumberingStyle,
        numberingThreshold: this.options.articleLeafNumberingThreshold
      },
      (appearance, numbering, articleTocMaxDepth, articleMiniMap, readingStyle) => this.mutatePresentation(() => {
        this.document.appearance = appearance;
        this.document.articleStyle = readingStyle;
        this.document.root.articleNumberingMode = numbering.articleNumberingMode;
        this.document.root.articleNumberingLevel = numbering.articleNumberingMode === "manual" ? numbering.articleNumberingLevel : undefined;
        const view = { ...(this.document.view ?? {}) };
        if (articleTocMaxDepth === undefined) delete view.articleTocMaxDepth;
        else view.articleTocMaxDepth = articleTocMaxDepth;
        if (articleMiniMap === undefined) delete view.articleMiniMap;
        else view.articleMiniMap = articleMiniMap;
        this.document.view = Object.keys(view).length ? view : undefined;
      }),
      () => this.mutatePresentation(() => {
        this.document.appearance = undefined;
        this.document.articleStyle = undefined;
        this.document.root.articleNumberingMode = undefined;
        this.document.root.articleNumberingLevel = undefined;
        if (this.document.view) {
          delete this.document.view.articleTocMaxDepth;
          delete this.document.view.articleMiniMap;
          if (!Object.keys(this.document.view).length) this.document.view = undefined;
        }
      })
    ).open();
  }

  /**
   * 编辑table，并保持模型、界面和持久化状态的一致性。
   */
  private editTable(): void {
    if (!this.ensureEditable()) return;
    const selected = this.selectedNode() ?? this.document.root;
    new TableEditModal(this.app, selected.table, (table) => {
      this.mutateWithoutArticleContext(() => this.upsertStructuredBlock(selected, "table", table));
    }).open();
  }

  /**
   * 转换children to table，并保持模型、界面和持久化状态的一致性。
   */
  private convertChildrenToTable(): void {
    if (!this.ensureEditable()) return;
    const selected = this.selectedNode() ?? this.document.root;
    const table = childrenToTable(selected);
    if (!table) { new Notice("当前节点没有可转换的子节点"); return; }
    this.mutateWithoutArticleContext(() => {
      this.upsertStructuredBlock(selected, "table", table);
      selected.collapsed = true;
    });
    new Notice("已生成子节点表格；原子节点已保留并收起");
  }

  /**
   * 编辑code，并保持模型、界面和持久化状态的一致性。
   */
  private editCode(): void {
    if (!this.ensureEditable()) return;
    const selected = this.selectedNode() ?? this.document.root;
    new CodeEditModal(this.app, undefined, (code) => {
      this.mutateWithoutArticleContext(() => this.appendCodeBlock(selected, code));
    }).open();
  }

  /**
   * 插入或更新第一个表格内容块，并保留该块当前的排序位置。
   *
   * @param node 目标节点。
   * @param type 内容块类型。
   * @param value 表格数据。
   */
  private upsertStructuredBlock(node: MindMapNode, type: "table", value: MindMapTable, blockId?: string): void;
  /**
   * 插入或更新第一个代码内容块，并保留该块当前的排序位置。
   *
   * @param node 目标节点。
   * @param type 内容块类型。
   * @param value 代码数据。
   */
  private upsertStructuredBlock(node: MindMapNode, type: "code", value: MindMapCodeBlock, blockId?: string): void;
  /**
   * 插入或更新首个结构化内容块，并同步兼容旧版节点字段。
   *
   * @param node 目标节点。
   * @param type 内容块类型。
   * @param value 表格或代码数据。
   */
  private upsertStructuredBlock(node: MindMapNode, type: "table" | "code", value: MindMapTable | MindMapCodeBlock, blockId?: string): void {
    const blocks = nodeContentBlocks(node);
    const index = blocks.findIndex((block) => block.type === type && (!blockId || block.id === blockId));
    const block = type === "table"
      ? { id: index >= 0 ? blocks[index]!.id : newId(), type, table: value as MindMapTable } as const
      : { id: index >= 0 ? blocks[index]!.id : newId(), type, code: value as MindMapCodeBlock } as const;
    if (index >= 0) blocks[index] = block;
    else blocks.push(block);
    node.content = blocks;
    syncNodeContentFields(node);
  }

  /** Appends a new code block without replacing code blocks already present on the node. */
  private appendCodeBlock(node: MindMapNode, code: MindMapCodeBlock): void {
    replaceNodeContentBlocks(node, [...nodeContentBlocks(node), { id: newId(), type: "code", code }]);
  }

  /** Inserts an empty text block immediately after a targeted block and returns its ID. */
  private insertTextBlockAfter(node: MindMapNode, afterBlockId?: string): string {
    const blockId = newId();
    const blocks = nodeContentBlocks(node);
    const afterIndex = afterBlockId ? blocks.findIndex((block) => block.id === afterBlockId) : -1;
    const insertIndex = afterIndex >= 0 ? afterIndex + 1 : blocks.length;
    blocks.splice(insertIndex, 0, { id: blockId, type: "text", text: "" });
    replaceNodeContentBlocks(node, blocks);
    return blockId;
  }

  /** Removes one structured block identified by its content-block ID. */
  private removeStructuredBlock(node: MindMapNode, blockId: string): void {
    replaceNodeContentBlocks(node, nodeContentBlocks(node).filter((block) => block.id !== blockId));
  }

  /** Adds the explicit grip used to move one rendered content block without dragging its whole node. */
  private bindContentBlockDragHandle(blockElement: HTMLElement, nodeId: string, blockId: string): void {
    blockElement.addClass("mmc-draggable-content-block");
    blockElement.dataset.blockId = blockId;
    const handle = blockElement.createEl("button", {
      cls: "mmc-content-block-drag-handle",
      attr: {
        type: "button",
        title: "拖动内容块",
        "aria-label": "拖动内容块",
        draggable: "true"
      }
    });
    setIcon(handle, "grip-vertical");
    handle.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
    });
    handle.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    handle.addEventListener("dragstart", (event) => {
      if (this.readOnly) {
        event.preventDefault();
        return;
      }
      event.stopPropagation();
      this.draggingContentBlock = { nodeId, blockId };
      event.dataTransfer?.setData("application/x-mms-content-block", `${nodeId}\u0000${blockId}`);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
      blockElement.addClass("is-block-dragging");
      this.rootEl.addClass("is-content-block-dragging");
    });
    handle.addEventListener("dragend", (event) => {
      event.stopPropagation();
      this.draggingContentBlock = null;
      this.clearContentBlockDropIndicators();
    });
    blockElement.addEventListener("dragover", (event) => {
      const dragging = this.draggingContentBlock;
      if (!dragging || (dragging.nodeId === nodeId && dragging.blockId === blockId)) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = blockElement.getBoundingClientRect();
      const position = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
      this.clearContentBlockDropIndicators(false);
      blockElement.addClass(`is-block-drop-${position}`);
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    });
    blockElement.addEventListener("drop", (event) => {
      const dragging = this.draggingContentBlock;
      if (!dragging || (dragging.nodeId === nodeId && dragging.blockId === blockId)) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = blockElement.getBoundingClientRect();
      const position = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
      this.moveContentBlock(dragging.nodeId, dragging.blockId, nodeId, blockId, position);
    });
  }

  /** Lets a dragged content block be appended after all blocks in a target node; external files trigger an attachment upload. */
  private bindContentBlockAppendDropTarget(dropTarget: HTMLElement, nodeId: string): void {
    dropTarget.addClass("mmc-content-block-append-target");
    dropTarget.addEventListener("dragover", (event) => {
      if (this.readOnly) return;
      // 外部文件拖入必须先于内容块拖拽判空处理，否则节点自身的 drop 会吞掉文件拖放。
      if (event.dataTransfer?.types.includes("Files") && !this.draggingContentBlock) {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("[data-block-id]")) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        dropTarget.addClass("is-block-drop-append");
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
        return;
      }
      if (!this.draggingContentBlock) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("[data-block-id]")) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      this.clearContentBlockDropIndicators(false);
      dropTarget.addClass("is-block-drop-append");
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    });
    dropTarget.addEventListener("drop", (event) => {
      if (this.readOnly) return;
      const target = event.target instanceof Element ? event.target : null;
      if (event.dataTransfer?.types.includes("Files") && !this.draggingContentBlock) {
        if (target?.closest("[data-block-id]")) return;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        dropTarget.removeClass("is-block-drop-append");
        // 直接消费拖拽携带的文件，不再打开系统文件选择窗口。
        const files = Array.from(event.dataTransfer.files ?? []);
        if (files.length) void this.uploadFilesToNode(nodeId, files);
        return;
      }
      const dragging = this.draggingContentBlock;
      if (!dragging) return;
      if (target?.closest("[data-block-id]")) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      this.moveContentBlock(dragging.nodeId, dragging.blockId, nodeId, undefined, "append");
    });
  }

  /** Applies a node-internal reorder or cross-node content-block move through the normal history path. */
  private moveContentBlock(
    sourceNodeId: string,
    blockId: string,
    targetNodeId: string,
    targetBlockId: string | undefined,
    position: "before" | "after" | "append"
  ): void {
    if (!this.ensureEditable()) return;
    let moved = false;
    this.mutateArticleContent(() => {
      moved = moveNodeContentBlock(this.document.root, sourceNodeId, blockId, targetNodeId, targetBlockId, position);
      if (moved) {
        this.selectedId = targetNodeId;
        this.selectedIds.clear();
        this.selectedIds.add(targetNodeId);
      }
    });
    this.draggingContentBlock = null;
    this.clearContentBlockDropIndicators();
    if (moved) new Notice(sourceNodeId === targetNodeId ? "已调整内容块顺序" : "已移动内容块到目标节点");
  }

  /** Clears temporary block drag styling while optionally preserving the active drag state. */
  private clearContentBlockDropIndicators(clearDragging = true): void {
    this.rootEl.querySelectorAll(".is-block-drop-before, .is-block-drop-after, .is-block-drop-append")
      .forEach((element) => element.removeClasses(["is-block-drop-before", "is-block-drop-after", "is-block-drop-append"]));
    if (clearDragging) {
      this.rootEl.querySelectorAll(".is-block-dragging").forEach((element) => element.removeClass("is-block-dragging"));
      this.rootEl.removeClass("is-content-block-dragging");
    }
  }

  /** Deletes exactly one content block selected by its owning node and stable block ID. */
  private removeContentBlock(nodeId: string, blockId: string): void {
    const node = this.nodeById(nodeId);
    if (!node || !this.ensureEditable()) return;
    const blocks = nodeContentBlocks(node);
    const removed = blocks.find((block) => block.id === blockId);
    if (!removed) return;
    this.mutateArticleContent(() => {
      replaceNodeContentBlocks(node, blocks.filter((block) => block.id !== blockId));
    });
    // 文件块与图片本地副本的引用被显式删除后进入 60 秒延迟回收；撤销或恢复引用会自动取消。
    if (removed.type === "file") this.callbacks.onScheduleFileAssetDeletion([removed.source]);
    else if (removed.type === "image" && removed.localSource) this.callbacks.onScheduleFileAssetDeletion([removed.localSource]);
  }

  /**
   * 上传任意文件到指定节点：经系统文件选择器选文件、落盘到附件目录后插入文件内容块。
   *
   * @param nodeId 目标节点 ID。
   * @param afterBlockId 插入锚点内容块 ID；缺省时追加到节点内容末尾。
   */
  private async uploadFileToNode(nodeId: string, afterBlockId?: string): Promise<void> {
    if (!this.ensureEditable()) return;
    if (!this.nodeById(nodeId)) return;
    try {
      const file = await selectAnyFile();
      if (!file) return;
      await this.uploadFilesToNode(nodeId, [file], afterBlockId);
    } catch (error) {
      console.error("MindMap Studio file upload failed", error);
      new Notice(`上传文件失败：${error instanceof Error ? error.message : String(error)}`, 7000);
    }
  }

  /**
   * 将图片 Blob 落盘并作为内容块插入目标节点，右键选图、粘贴图片与截图插入共用。
   * 走统一 mutate 链路（撤销、保存、阅读位置记忆），并按节点当前状态排程图床自动上传。
   *
   * @param nodeId 目标节点 ID。
   * @param blob 图片数据。
   * @param filename 落盘文件名（含扩展名）。
   * @param alt 图片替代文字；缺省时不写入 alt 字段。
   * @param label 通知用语中的资源名称（如“图片”“截图”）。
   * @param afterBlockId 插入锚点内容块 ID；缺省时追加到节点内容末尾。
   * @returns 实际插入的图片内容块；目标节点不存在、落盘失败或文档只读时返回 null。
   */
  private async insertImageBlockToNode(
    nodeId: string,
    blob: Blob,
    filename: string,
    alt: string | undefined,
    label: string,
    afterBlockId?: string
  ): Promise<MindMapImageContentBlock | null> {
    if (!this.ensureEditable()) return null;
    if (!this.nodeById(nodeId)) return null;
    let path: string;
    try {
      path = await this.callbacks.onSavePastedImage(blob, filename);
    } catch (error) {
      console.error("MindMap Studio image storage failed", error);
      new Notice(`插入${label}失败：${error instanceof Error ? error.message : String(error)}`, 7000);
      return null;
    }
    const imageBlock: MindMapImageContentBlock = {
      id: newId(),
      type: "image",
      source: path,
      localSource: path,
      ...(alt ? { alt } : {})
    };
    if (!this.nodeById(nodeId)) {
      new Notice(`${label}已保存，但目标节点已不存在：${path}`, 7000);
      return null;
    }
    this.mutateWithoutArticleContext(() => {
      const node = this.nodeById(nodeId);
      if (!node) return;
      const blocks = nodeContentBlocks(node);
      const afterIndex = afterBlockId ? blocks.findIndex((block) => block.id === afterBlockId) : -1;
      blocks.splice(afterIndex >= 0 ? afterIndex + 1 : blocks.length, 0, imageBlock);
      node.content = blocks;
      syncNodeContentFields(node);
    });
    try {
      const scheduled = this.callbacks.onScheduleAutoUpload(nodeId, imageBlock.id, path, filename);
      new Notice(scheduled ? `${label}已插入，${this.autoUploadScheduleMessage()}` : `${label}已插入：${path}`);
    } catch (error) {
      console.error("MindMap Studio image auto-upload scheduling failed", error);
      new Notice(`${label}已插入：${path}；自动上传排程失败，可稍后手动上传`, 7000);
    }
    return imageBlock;
  }

  /**
   * 经系统文件选择器为节点插入本地图片内容块，与粘贴图片共用保存、插入和自动上传链路。
   *
   * @param nodeId 目标节点 ID。
   * @param afterBlockId 插入锚点内容块 ID；缺省时追加到节点内容末尾。
   */
  private async insertImageToNode(nodeId: string, afterBlockId?: string): Promise<void> {
    const file = await selectImageFile();
    if (!file) return;
    const extension = file.type.split("/")[1]?.replace("jpeg", "jpg").replace("svg+xml", "svg")
      || file.name.split(".").pop()?.toLowerCase()
      || "png";
    await this.insertImageBlockToNode(nodeId, file, `mindmap-image.${extension}`, "", "图片", afterBlockId);
  }

  /** Saves dropped or picked files as file content blocks on the target node; drag flows call this with dataTransfer.files directly. */
  private async uploadFilesToNode(nodeId: string, files: File[], afterBlockId?: string): Promise<void> {
    if (!this.ensureEditable() || !files.length) return;
    try {
      // 保存与写块之间可能耗时；逐个重新校验节点，避免产生无引用的孤儿文件。
      let node = this.nodeById(nodeId);
      if (!node) return;
      const created: MindMapFileContentBlock[] = [];
      for (const file of files) {
        node = this.nodeById(nodeId);
        if (!node) break;
        const path = await this.callbacks.onSaveAttachmentFile(file);
        created.push({
          id: newId(),
          type: "file",
          source: path,
          name: file.name || path.split("/").pop() || "附件",
          size: file.size > 0 ? file.size : undefined
        });
      }
      node = this.nodeById(nodeId);
      if (!node || !created.length) return;
      this.mutateArticleContent(() => {
        const target = this.nodeById(nodeId);
        if (!target) return;
        const blocks = nodeContentBlocks(target);
        const afterIndex = afterBlockId ? blocks.findIndex((item) => item.id === afterBlockId) : -1;
        const insertIndex = afterIndex >= 0 ? afterIndex + 1 : blocks.length;
        blocks.splice(insertIndex, 0, ...created);
        replaceNodeContentBlocks(target, blocks);
      });
      this.selectNode(nodeId);
      new Notice(created.length > 1 ? `已上传 ${created.length} 个文件` : `已上传文件：${created[0].name}`);
    } catch (error) {
      console.error("MindMap Studio file upload failed", error);
      new Notice(`上传文件失败：${error instanceof Error ? error.message : String(error)}`, 7000);
    }
  }

  /**
   * 如果节点已有子导图则打开；否则创建独立 .mindmap 文件并在父节点与子文件导航元数据中建立双向关系。
   * @remarks 这是关键流程函数；修改时应同步检查调用方、数据兼容、撤销保存链路以及对应自动测试。
   */
  private async createOrOpenSubmap(): Promise<void> {
    const selected = this.selectedNode() ?? this.document.root;
    if (selected.submap) {
      await this.navigateWithTransition(() => this.callbacks.onOpenMindMap(selected.submap!.path));
      return;
    }
    if (!this.ensureEditable()) return;
    const token = await this.beginPageTransition("正在创建子导图…", "正在准备文件并建立父子导图关联", "network");
    try {
      const submap = await this.callbacks.onCreateSubmap(selected);
      this.updatePageTransition(token, "正在打开子导图…", "子导图已创建，正在加载页面", "files");
      this.mutate(() => { selected.submap = submap; });
      await this.waitForTransitionPaint();
      await this.callbacks.onOpenMindMap(submap.path);
      this.finishPageTransition(token);
    } catch (error) {
      this.finishPageTransition(token);
      console.error("MindMap Studio create submap failed", error);
      new Notice("创建子导图失败");
    }
  }

  /** Renders a semantic loading state while the parent/child map family is being resolved. */
  private renderReadingLoading(): void {
    this.cancelReadingLocationRestore();
    this.articleScrollButtonCleanup?.();
    this.articleEl.onscroll = null;
    this.articleEl.empty();
    this.articleEl.setAttribute("aria-busy", "true");
    const loading = this.articleEl.createDiv({
      cls: "mms-reading-loading",
      attr: {
        role: "status",
        "aria-live": "polite",
        "aria-label": "正在解析通读内容"
      }
    });
    const message = loading.createDiv({ cls: "mms-reading-loading-message" });
    const icon = message.createDiv({
      cls: "mms-reading-loading-icon",
      attr: { "aria-hidden": "true" }
    });
    setIcon(icon, "book-open");
    const copy = message.createDiv({ cls: "mms-reading-loading-copy" });
    copy.createDiv({ cls: "mms-reading-loading-title", text: "正在解析通读内容…" });
    copy.createDiv({
      cls: "mms-reading-loading-description",
      text: "正在读取父级与子导图，完成后将自动显示全文"
    });
    const skeleton = loading.createDiv({
      cls: "mms-reading-loading-skeleton",
      attr: { "aria-hidden": "true" }
    });
    skeleton.createDiv({ cls: "mms-article-skeleton-line is-title" });
    const directory = skeleton.createDiv({ cls: "mms-article-skeleton-directory" });
    for (let index = 0; index < 5; index += 1) {
      directory.createDiv({
        cls: `mms-article-skeleton-line is-toc-row depth-${index % 3}`
      });
    }
    for (let index = 0; index < 2; index += 1) {
      const block = skeleton.createDiv({ cls: "mms-article-skeleton-block" });
      block.createDiv({ cls: "mms-article-skeleton-line is-heading" });
      block.createDiv({ cls: "mms-article-skeleton-line is-body is-wide" });
      block.createDiv({ cls: "mms-article-skeleton-line is-body" });
    }
  }

  /**
   * Renders every map in the current parent/child family as one continuous,
   * read-only book with an integrated directory and persisted progress.
   */
  private renderReading(): void {
    if (!this.options.articleContextReady) {
      this.callbacks.onDebugLog("reading", "render-waiting-context", {
        selectedId: this.selectedId,
        currentFilePath: this.options.currentFilePath
      });
      this.renderReadingLoading();
      return;
    }
    this.articleEl.empty();
    this.articleEl.removeAttribute("aria-busy");
    const sections = this.readingLocationSections();
    const style = resolveArticleStyle({
      preset: this.document.articleStyle?.preset ?? "classic",
      ...this.document.articleStyle,
      tocStyle: this.document.articleStyle?.tocStyle ?? this.options.articleTocStyle
    });
    const progress = this.articleEl.createDiv({ cls: `mms-reading-progress position-${this.options.readingProgressPosition}` });
    progress.createDiv({ cls: "mms-reading-progress-bar" });
    const initialProgress = "0%";
    progress.style.setProperty("--mms-reading-progress", initialProgress);
    progress.dataset.progress = initialProgress;
    progress.createSpan({ text: `阅读进度 ${initialProgress}` });
    const page = this.articleEl.createDiv({ cls: `mms-article-page mms-reading-page is-entering article-${style.preset} toc-${style.tocStyle ?? "card"}` });
    page.dataset.filePath = sections[0]!.filePath;
    page.dataset.nodeId = sections[0]!.document.root.id;
    const bookTitle = page.createEl("h1", { cls: "mms-article-document-title" });
    const bookTitleBlock = nodeContentBlocks(sections[0]!.document.root).find((block): block is MindMapTextContentBlock => block.type === "text");
    renderRichTextRuns(bookTitle, bookTitleBlock?.richText, bookTitleBlock?.text ?? sections[0]!.document.title);

    // 存在子导图时，顶级导图只承担书名与目录组织，不再作为正文重复显示。
    const contentSections = sections.length > 1 ? sections.slice(1) : sections;
    const contentPaths = new Set(contentSections.map((section) => section.filePath));
    const articleTocMaxDepth = this.effectiveArticleTocMaxDepth();
    const contentTocEntries = this.options.articleTocEntries.filter((entry) => contentPaths.has(entry.filePath));
    const tocEntries = contentTocEntries.filter((entry) => articleTocDepth(entry) <= articleTocMaxDepth);
    const tocEntryByNode = new Map<string, ArticleTocEntry>();
    for (const entry of contentTocEntries) {
      if (entry.nodeId) tocEntryByNode.set(`${entry.filePath}\u0000${entry.nodeId}`, entry);
    }
    const toc = page.createEl("nav", { cls: "mms-article-toc mms-reading-toc" });
    toc.createEl("h2", { text: "全书目录" });
    const tocList = toc.createEl("ol");
    for (const entry of tocEntries) {
      const fileKey = readingAnchorPart(entry.filePath);
      const anchor = entry.nodeId
        ? `reading-${fileKey}-${readingAnchorPart(entry.nodeId)}`
        : `reading-file-${fileKey}`;
      const tocDepth = articleTocDepth(entry);
      const item = tocList.createEl("li");
      item.addClass(`depth-${Math.min(tocDepth, 8)}`);
      item.style.setProperty("--mms-article-depth", String(tocDepth));
      if (entry.nodeId) {
        item.dataset.filePath = entry.filePath;
        item.dataset.nodeId = entry.nodeId;
        // 顶层导图作为目录页时不重复渲染正文；目录项本身就是该节点的
        // 可恢复语义锚点，并同时修复原有目录链接指向不存在元素的问题。
        if (!contentPaths.has(entry.filePath)) item.id = anchor;
      }
      const link = item.createEl("a", { text: entry.displayTitle || entry.title, href: `#${anchor}` });
      link.addEventListener("click", (event) => {
        event.preventDefault();
        page.querySelector<HTMLElement>(`#${CSS.escape(anchor)}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }

    for (const section of contentSections) {
      const fileKey = readingAnchorPart(section.filePath);
      const anchor = `reading-file-${fileKey}`;
      const chapter = page.createEl("article", { cls: "mms-reading-book-section" });
      chapter.id = anchor;
      chapter.dataset.filePath = section.filePath;
      chapter.dataset.nodeId = section.document.root.id;
      if (section.parentFilePath && section.parentNodeId) {
        // 父导图中的子导图挂载节点与本章开头表示同一个阅读位置。
        // 零高度别名不参与滚动捕获，但允许从导图挂载节点切换到通读时
        // 精确定位本章，并在子导图缺失回退时回到父级目录锚点。
        const mountAnchor = chapter.createSpan({ cls: "mms-reading-location-anchor", attr: { "aria-hidden": "true" } });
        mountAnchor.dataset.filePath = section.parentFilePath;
        mountAnchor.dataset.nodeId = section.parentNodeId;
        mountAnchor.id = `reading-${readingAnchorPart(section.parentFilePath)}-${readingAnchorPart(section.parentNodeId)}`;
      }
      const sectionEntry = contentTocEntries.find((entry) => entry.filePath === section.filePath && !entry.nodeId);
      const chapterTitle = chapter.createEl("h2", {
        cls: `mms-reading-map-title${sectionEntry?.label && /[、.）]$/.test(sectionEntry.label) ? " is-compact-number" : ""}`
      });
      if (sectionEntry?.label) chapterTitle.createSpan({ cls: "mms-article-number", text: sectionEntry.label });
      const chapterTitleText = chapterTitle.createSpan({ cls: "mms-reading-map-title-text" });
      const chapterTitleBlock = nodeContentBlocks(section.document.root).find((block): block is MindMapTextContentBlock => block.type === "text");
      renderRichTextRuns(chapterTitleText, chapterTitleBlock?.richText, chapterTitleBlock?.text ?? section.document.title);
      this.renderArticleContent(chapter, section.document.root, false);
      for (const info of buildArticleNodeInfo(section.document.root, section.baseDepth, {
        enabled: this.options.articleLeafNumberingEnabled,
        threshold: this.options.articleLeafNumberingThreshold,
        style: this.options.articleLeafNumberingStyle,
        numberingDisabled: section.numberingDisabled
      })) {
        const tocEntry = tocEntryByNode.get(`${section.filePath}\u0000${info.node.id}`);
        const depth = tocEntry?.depth ?? info.depth;
        const label = tocEntry?.label ?? info.label;
        const title = tocEntry?.title ?? info.title;
        const isHeading = tocEntry ? true : info.isHeading;
        const nodeSection = chapter.createEl("section", { cls: `mms-article-node depth-${Math.min(depth, 8)}` });
        nodeSection.dataset.nodeId = info.node.id;
        nodeSection.dataset.filePath = section.filePath;
        nodeSection.id = `reading-${fileKey}-${readingAnchorPart(info.node.id)}`;
        if (isHeading) {
          const level = Math.min(6, depth + 1);
          const heading = nodeSection.createEl(`h${level}` as keyof HTMLElementTagNameMap, {
            cls: `mms-article-heading mms-article-section-heading${/[、.）]$/.test(label) ? " is-compact-number" : ""}`
          });
          if (label) heading.createSpan({ cls: "mms-article-number", text: label });
          const headingText = heading.createSpan({ cls: "mms-article-heading-text" });
          const headingBlock = nodeContentBlocks(info.node).find((block): block is MindMapTextContentBlock => block.type === "text");
          renderRichTextRuns(headingText, headingBlock?.richText, headingBlock?.text ?? title);
          this.renderArticleContent(nodeSection, info.node, false);
        } else {
          const contentContainer = info.node.question ? nodeSection.createDiv({ cls: "mms-question-card" }) : nodeSection;
          const firstTextBlock = nodeContentBlocks(info.node).find((block): block is MindMapTextContentBlock => block.type === "text");
          if (firstTextBlock) {
            const paragraph = contentContainer.createEl("p", { cls: `mms-article-leaf-text${this.options.articleLeafBulletsEnabled && !info.numberedLeaf ? " is-bulleted" : ""}${this.options.articleLeafTextAlignment === "auto" ? " is-auto-aligned" : ""}${firstTextBlock.paragraphIndent === "none" ? " is-flush" : ""}${info.numberedLeaf ? " mms-article-leaf-numbered" : ""}` });
            paragraph.dataset.blockId = firstTextBlock.id;
            if (info.numberedLeaf) {
              paragraph.dataset.articleNumber = info.leafNumberingStyle === "circled"
                ? String(info.leafNumberingIndex ?? 1)
                : info.label;
              if (info.leafNumberingStyle) paragraph.dataset.articleNumberStyle = info.leafNumberingStyle;
            }
            if (this.options.articleLeafBulletsEnabled && !info.numberedLeaf) {
              paragraph.dataset.bulletStyle = this.options.articleLeafBulletStyle;
              if (this.options.articleLeafBulletColor) paragraph.style.setProperty("--mms-article-bullet-color", this.options.articleLeafBulletColor);
            }
            renderRichTextRuns(paragraph, firstTextBlock.richText, firstTextBlock.text);
          }
          this.renderArticleContent(contentContainer, info.node, false);
        }
      }
    }

    this.installArticleSectionCollapse();
    this.renderArticleMiniMap();

    this.articleEl.onscroll = () => {
      this.scheduleReadingLocationCapture("reading");
      const maximum = Math.max(1, this.articleEl.scrollHeight - this.articleEl.clientHeight);
      const next = Math.max(0, Math.min(1, this.articleEl.scrollTop / maximum));
      const nextProgress = `${Math.round(next * 100)}%`;
      progress.style.setProperty("--mms-reading-progress", nextProgress);
      progress.dataset.progress = nextProgress;
      progress.lastElementChild?.replaceChildren(`阅读进度 ${nextProgress}`);
    };
    this.addArticleScrollToTopButton();
  }

  /**
   * Adds the shared floating control used to return article and continuous-reading views to their top.
   */
  private addArticleScrollToTopButton(): void {
    this.articleScrollButtonCleanup?.();
    const button = this.articleEl.createEl("button", {
      cls: "mms-article-scroll-top",
      attr: { type: "button", title: "回到顶部", "aria-label": "回到顶部" }
    });
    setIcon(button, "arrow-up");
    button.addEventListener("click", () => this.articleEl.scrollTo({ top: 0, behavior: "smooth" }));
    const updateVisibility = (): void => {
      const { scrollTop, clientHeight, scrollHeight } = this.articleEl;
      const progress = scrollTop / Math.max(1, scrollHeight - clientHeight);
      const visible = progress * 100 >= this.options.returnToTopVisibility;
      button.toggleClass("is-visible", visible);
    };
    this.articleEl.addEventListener("scroll", updateVisibility);
    this.articleScrollButtonCleanup = () => {
      this.articleEl.removeEventListener("scroll", updateVisibility);
      this.articleScrollButtonCleanup = null;
    };
    updateVisibility();
  }

  /**
   * Deletes the selected node's submap file when present and clears stale
   * links when the file was already removed outside the plugin.
   */
  private async deleteSelectedSubmap(): Promise<void> {
    if (!this.ensureEditable()) return;
    const selected = this.selectedNode();
    if (!selected?.submap) return;
    const confirmed = window.confirm(`删除子导图“${selected.submap.title ?? selected.submap.path}”及其链接？\n如果文件已不存在，将只移除失效链接。`);
    if (!confirmed) return;
    const submap = { ...selected.submap };
    try {
      const deleted = await this.callbacks.onDeleteSubmap(submap);
      this.mutate(() => { selected.submap = undefined; });
      new Notice(deleted ? "已删除子导图并移除链接" : "子导图文件不存在，已移除失效链接");
    } catch (error) {
      console.error("MindMap Studio delete submap failed", error);
      new Notice("删除子导图失败");
    }
  }

  /**
   * 渲染node table，并保持模型、界面和持久化状态的一致性。
   *
   * @param content 该参数用于 render node table 流程中的输入或控制。
   * @param node 当前处理的节点。
   */
  /** Renders the non-stem fields of a structured question directly inside its map node. */
  private renderQuestionSummary(content: HTMLElement, node: MindMapNode): void {
    const question = node.question;
    if (!question) return;
    const hasContent = (blocks: readonly MindMapContentBlock[]): boolean => blocks.some((block) => block.type === "text" ? Boolean(block.text.trim()) : block.type === "image");
    const renderValue = (container: HTMLElement, blocks: readonly MindMapContentBlock[]): void => {
      blocks.forEach((block, index) => {
        if (block.type === "text" && block.text.trim()) {
          const part = container.createSpan({ cls: "mmc-question-text-part" });
          renderRichTextRuns(part, block.richText, block.text);
          if (index < blocks.length - 1) container.createEl("br");
        } else if (block.type === "image") {
          container.createSpan({ cls: "mmc-question-image-placeholder", text: "[图片]" });
          if (index < blocks.length - 1) container.createEl("br");
        }
      });
    };
    const summary = content.createDiv({ cls: "mmc-question-summary" });
    const meta = summary.createDiv({ cls: "mmc-question-meta" });
    meta.createDiv({ cls: "mmc-question-kind", text: question.mode === "essay" ? "大题" : question.mode === "judgment" ? "判断题" : "选择题" });
    const statusLabels = { unanswered: "未做", completed: "已做", favorite: "收藏", wrong: "错题", mastered: "掌握" } as const;
    meta.createDiv({ cls: `mmc-question-status is-${question.status}`, text: statusLabels[question.status] });
    const appendField = (fieldContainer: HTMLElement, label: string, blocks: readonly MindMapContentBlock[], cls = ""): void => {
      if (!hasContent(blocks)) return;
      const line = fieldContainer.createDiv({ cls: `mmc-question-field ${cls}`.trim() });
      line.createSpan({ cls: "mmc-question-label", text: `${label}：` });
      const value = line.createSpan({ cls: "mmc-question-value" });
      renderValue(value, blocks);
    };
    if (question.mode !== "essay") {
      for (const option of question.options) appendField(summary, option.label, option.content, "is-option");
    }
    const hasAnswer = hasContent(question.answer);
    const hasExplanation = hasContent(question.explanation);
    if (hasAnswer || hasExplanation) {
      const toggle = summary.createEl("button", { cls: "mmc-question-toggle", text: "显示答案与解析", attr: { type: "button", "aria-expanded": "false" } });
      const reveal = summary.createDiv({ cls: "mmc-question-reveal" });
      appendField(reveal, "答案", question.answer, "is-answer");
      appendField(reveal, "解答", question.explanation, "is-explanation");
      toggle.addEventListener("click", (event) => {
        event.stopPropagation();
        const revealed = !reveal.hasClass("is-revealed");
        reveal.toggleClass("is-revealed", revealed);
        toggle.setText(revealed ? "隐藏答案与解析" : "显示答案与解析");
        toggle.setAttr("aria-expanded", String(revealed));
      });
    }
    if (question.source) {
      const source = summary.createEl("a", { cls: "mmc-question-source", text: `原题：${question.source.title}`, href: question.source.url });
      source.setAttr("target", "_blank");
      source.setAttr("rel", "noopener noreferrer");
      source.addEventListener("click", (event) => event.stopPropagation());
    }
  }

  /** Renders the optional table payload beneath normal node and question content. */
  private renderNodeTable(content: HTMLElement, node: MindMapNode, tableData: MindMapTable, blockId?: string): HTMLElement {
    const wrap = content.createDiv({ cls: "mmc-node-table-wrap" });
    const table = wrap.createEl("table", { cls: "mmc-node-table" });
    if (tableData.columnWidths?.length) {
      table.addClass("has-custom-column-widths");
      const colgroup = table.createEl("colgroup");
      tableData.headers.forEach((_, index) => {
        const column = colgroup.createEl("col");
        column.style.width = `${tableData.columnWidths?.[index] ?? 160}px`;
      });
      table.style.width = `${tableData.columnWidths.reduce((sum, width) => sum + width, 0)}px`;
    }
    const head = table.createEl("thead").createEl("tr");
    tableData.headers.forEach((header, index) => {
      const cell = head.createEl("th");
      renderInlineMarkdown(cell, header || `列 ${index + 1}`);
      cell.style.textAlign = tableData.alignments?.[index] ?? "left";
    });
    const body = table.createEl("tbody");
    tableData.rows.forEach((row) => {
      const tr = body.createEl("tr");
      tableData.headers.forEach((_, index) => {
        const cell = tr.createEl("td");
        renderInlineMarkdown(cell, row[index] ?? "");
        cell.style.textAlign = tableData.alignments?.[index] ?? "left";
      });
    });
    wrap.addEventListener("pointerdown", (event) => event.stopPropagation());
    wrap.addEventListener("dragstart", (event) => event.preventDefault());
    wrap.addEventListener("click", (event) => event.stopPropagation());
      wrap.addEventListener("dblclick", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.openTableBlockEditor(node, tableData, blockId);
      });
      wrap.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.openTableBlockContextMenu(event, node, tableData, blockId);
      });
    return wrap;
  }

  /**
   * 渲染node code，并保持模型、界面和持久化状态的一致性。
   *
   * @param content 该参数用于 render node code 流程中的输入或控制。
   * @param node 当前处理的节点。
   */
  private renderNodeCode(content: HTMLElement, node: MindMapNode, codeData: MindMapCodeBlock, blockId?: string): HTMLElement {
    const block = content.createDiv({ cls: "mmc-code-block" });
    const header = block.createDiv({ cls: "mmc-code-header" });
    header.createSpan({ text: codeData.language || "code" });
    const copy = header.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "复制代码" } });
    setIcon(copy, "copy");
    copy.addEventListener("click", (event) => {
      event.stopPropagation();
      void navigator.clipboard.writeText(codeData.code).then(() => new Notice("代码已复制"));
    });
    const rendered = block.createDiv({ cls: "mmc-code-rendered markdown-rendered" });
    void Promise.resolve(this.callbacks.onRenderCode(codeData, rendered)).then(() => {
      // A details toggle changes the node's natural height without changing the
      // document model. Request a measured relayout immediately; ResizeObserver
      // remains the fallback for theme, font and asynchronous highlighter changes.
      rendered.querySelector<HTMLDetailsElement>("details.mms-code-collapsed")?.addEventListener("toggle", () => {
        this.requestMindMapLayoutAnimation();
        this.scheduleMeasuredMindMapLayout();
      });
      this.scheduleMeasuredMindMapLayout();
    });
    block.addEventListener("pointerdown", (event) => event.stopPropagation());
    block.addEventListener("dragstart", (event) => event.preventDefault());
      block.addEventListener("click", (event) => {
        if ((event.target as HTMLElement).closest("button, details")) return;
        event.stopPropagation();
      });
      block.addEventListener("dblclick", (event) => {
        event.stopPropagation();
        this.openCodeBlockEditor(node, codeData, blockId);
      });
      block.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        event.stopPropagation();
        this.openCodeBlockContextMenu(event, node, codeData, blockId);
      });
    return block;
  }

  /** Opens edit and block-specific removal actions for a rendered table. */
  private openTableBlockContextMenu(event: MouseEvent, node: MindMapNode, table: MindMapTable, blockId?: string): void {
    const menu = new Menu();
    menu.addItem((item) => item.setTitle("编辑表格").setIcon("table-2").onClick(() => this.openTableBlockEditor(node, table, blockId)));
    if (blockId) menu.addItem((item) => item.setTitle("删除当前块").setIcon("trash-2").onClick(() => {
      if (!this.ensureEditable()) return;
      this.mutateWithoutArticleContext(() => this.removeStructuredBlock(node, blockId));
    }));
    menu.showAtMouseEvent(event);
  }

  /** Opens edit and block-specific removal actions for a rendered code block. */
  private openCodeBlockContextMenu(event: MouseEvent, node: MindMapNode, code: MindMapCodeBlock, blockId?: string): void {
    const menu = new Menu();
    menu.addItem((item) => item.setTitle("编辑代码").setIcon("code-2").onClick(() => this.openCodeBlockEditor(node, code, blockId)));
    if (blockId) menu.addItem((item) => item.setTitle("删除当前块").setIcon("trash-2").onClick(() => {
      if (!this.ensureEditable()) return;
      this.mutateWithoutArticleContext(() => this.removeStructuredBlock(node, blockId));
    }));
    menu.showAtMouseEvent(event);
  }

  /** Opens the selected table block directly instead of routing through the node editor. */
  private openTableBlockEditor(node: MindMapNode, table: MindMapTable, blockId?: string): void {
    if (!this.ensureEditable()) return;
    this.selectNode(node.id);
    new TableEditModal(this.app, table, (next) => {
      const viewportAnchor = this.captureMindMapViewportAnchor(node.id);
      this.mutateWithoutArticleContext(() => this.upsertStructuredBlock(node, "table", next, blockId));
      this.restoreMindMapViewportAnchor(viewportAnchor);
    }).open();
  }

  /** Persists article table column widths after a pointer resize gesture. */
  private updateTableColumnWidths(node: MindMapNode, blockId: string, widths: number[]): void {
    if (!this.ensureEditable()) return;
    const block = nodeContentBlocks(node).find((item) => item.type === "table" && item.id === blockId);
    if (!block || block.type !== "table") return;
    const columnWidths = block.table.headers.map((_, index) => Math.max(64, Math.min(1200, Math.round(widths[index] ?? 160))));
    const location = this.currentMode === "mindmap" ? null : this.captureCurrentLocation(this.currentMode);
    if (location) this.rememberLocation(location, true);
    this.captureHistorySnapshot();
    this.upsertStructuredBlock(node, "table", { ...block.table, columnWidths }, blockId);
    this.notifyDocumentChange("none");
    this.markSaving();
  }

  /** Opens the selected code block directly instead of routing through the node editor. */
  private openCodeBlockEditor(node: MindMapNode, code: MindMapCodeBlock, blockId?: string): void {
    if (!this.ensureEditable()) return;
    this.selectNode(node.id);
    new CodeEditModal(this.app, code, (next) => {
      this.mutateWithoutArticleContext(() => this.upsertStructuredBlock(node, "code", next, blockId));
    }).open();
  }

  /** 探测没有明显图片后缀的远程 URL 是否能作为图片加载。 */
  private async probeRemoteImageUrl(url: string): Promise<boolean> {
    return await new Promise<boolean>((resolve) => {
      const image = new Image();
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        image.onload = null;
        image.onerror = null;
        resolve(ok);
      };
      const timer = window.setTimeout(() => finish(false), 4000);
      image.onload = () => finish(image.naturalWidth > 0 && image.naturalHeight > 0);
      image.onerror = () => finish(false);
      image.src = url;
    });
  }

  /** 将远程图片 URL 直接作为图片内容块插入，不落盘、不触发图床自动上传。 */
  private insertRemoteImageUrl(nodeId: string, url: string, afterBlockId?: string): boolean {
    const node = this.nodeById(nodeId);
    if (!node || this.readOnly) return false;
    const imageBlock: MindMapImageContentBlock = { id: newId(), type: "image", source: url };
    this.mutateWithoutArticleContext(() => {
      const blocks = nodeContentBlocks(node);
      const index = afterBlockId ? blocks.findIndex((block) => block.id === afterBlockId) : -1;
      blocks.splice(index >= 0 ? index + 1 : blocks.length, 0, imageBlock);
      node.content = blocks;
      syncNodeContentFields(node);
    });
    return true;
  }

  /**
   * 处理编辑器内粘贴：优先识别图片并保存为本地资源，其次识别表格、代码块或节点分支。普通文本也会作为当前节点的子节点插入。
   *
   * @param event 触发当前交互的浏览器或 Obsidian 事件。
   * @remarks 这是关键流程函数；修改时应同步检查调用方、数据兼容、撤销保存链路以及对应自动测试。
   */
  private async handlePaste(event: ClipboardEvent): Promise<void> {
    if (this.readOnly) return;
    const target = event.target as HTMLElement;
    const data = event.clipboardData;
    if (!data) return;
    const imageItem = Array.from(data.items).find((item) => item.kind === "file" && item.type.startsWith("image/"));
    if (imageItem) {
      const blob = imageItem.getAsFile();
      if (!blob) return;
      event.preventDefault();
      const targetBlock = target.closest<HTMLElement>("[data-block-id]");
      const targetNode = target.closest<HTMLElement>("[data-node-id]");
      const articleTargetAllowed = this.currentMode === "article" || this.currentMode === "reading";
      // In mind-map and outline modes the paste event can still target the
      // previously focused node. Always bind the image to the node selected at
      // paste time; article modes may use the actual editable block target.
      const nodeId = articleTargetAllowed
        ? targetNode?.dataset.nodeId ?? this.activeArticleBlock?.nodeId ?? this.selectedId
        : this.selectedId;
      const afterBlockId = articleTargetAllowed
        ? targetBlock?.dataset.blockId
          ?? (this.activeArticleBlock?.nodeId === nodeId ? this.activeArticleBlock.blockId : undefined)
        : undefined;
      // Native paste can insert a transient <img> into an active article
      // paragraph. Commit that paragraph first, then store the image as the
      // next content block instead of letting the later redraw discard it.
      if (target.closest("[contenteditable='true']")) target.blur();
      const extension = blob.type.split("/")[1]?.replace("jpeg", "jpg").replace("svg+xml", "svg") || "png";
      const filename = `mindmap-image.${extension}`;
      let path: string;
      try {
        path = await this.callbacks.onSavePastedImage(blob, filename);
      } catch (error) {
        console.error("MindMap Studio paste image storage failed", error);
        new Notice(`粘贴图片失败：${error instanceof Error ? error.message : String(error)}`, 7000);
        return;
      }

      const imageBlock: MindMapImageContentBlock = { id: newId(), type: "image", source: path, localSource: path };
      const selected = nodeId ? this.nodeById(nodeId) : null;
      if (!selected) {
        new Notice(`图片已保存，但粘贴开始时选择的节点已不存在：${path}`, 7000);
        return;
      }
      let inserted = false;
      try {
        this.mutateWithoutArticleContext(() => {
          const blocks = nodeContentBlocks(selected);
          const afterIndex = afterBlockId ? blocks.findIndex((block) => block.id === afterBlockId) : -1;
          blocks.splice(afterIndex >= 0 ? afterIndex + 1 : blocks.length, 0, imageBlock);
          selected.content = blocks;
          syncNodeContentFields(selected);
          inserted = true;
        });
      } catch (error) {
        if (!inserted) {
          console.error("MindMap Studio paste image insertion failed", error);
          new Notice(`图片文件已保存，但插入节点失败：${path}`, 7000);
          return;
        }
        // The content block is already part of the document. A later
        // synchronous save notification or redraw failure is recoverable and
        // must not interrupt auto-upload scheduling or show a false warning.
        console.warn("MindMap Studio paste image post-commit synchronization deferred", error);
        this.recoverPastedImagePostCommit();
      }

      try {
        const scheduled = this.callbacks.onScheduleAutoUpload(selected.id, imageBlock.id, path, filename);
        new Notice(scheduled ? `图片已保存，${this.autoUploadScheduleMessage()}` : `图片已保存：${path}`);
      } catch (error) {
        console.error("MindMap Studio paste image auto-upload scheduling failed", error);
        new Notice(`图片已保存：${path}；自动上传排程失败，可稍后手动上传`, 7000);
      }
      return;
    }

    if (target.closest("input, textarea, select, [contenteditable='true']")) return;

    const text = data.getData("text/plain");
    const remoteImage = parseClipboardImageUrl(text, data.getData("text/html"));
    if (remoteImage) {
      const targetBlock = target.closest<HTMLElement>("[data-block-id]");
      const targetNode = target.closest<HTMLElement>("[data-node-id]");
      const articleTargetAllowed = this.currentMode === "article" || this.currentMode === "reading";
      const frozenNodeId = articleTargetAllowed
        ? targetNode?.dataset.nodeId ?? this.activeArticleBlock?.nodeId ?? this.selectedId
        : this.selectedId;
      const frozenAfterBlockId = articleTargetAllowed
        ? targetBlock?.dataset.blockId
          ?? (this.activeArticleBlock?.nodeId === frozenNodeId ? this.activeArticleBlock.blockId : undefined)
        : undefined;
      event.preventDefault();
      const isImage = remoteImage.confident || await this.probeRemoteImageUrl(remoteImage.url);
      if (isImage && frozenNodeId && this.insertRemoteImageUrl(frozenNodeId, remoteImage.url, frozenAfterBlockId)) {
        new Notice("已识别图片链接并插入到当前节点");
        return;
      }
      // 探测失败时继续走普通文本粘贴逻辑，避免吞掉正常网页链接。
    }

    const htmlBranch = parseClipboardHtml(data.getData("text/html"));
    if (!text.trim() && !htmlBranch) return;
    const selected = this.selectedNode() ?? this.document.root;
    const table = parseMarkdownTable(text);
    if (table) {
      event.preventDefault();
      this.mutateWithoutArticleContext(() => this.upsertStructuredBlock(selected, "table", table));
      new Notice("已识别并插入 Markdown 表格");
      return;
    }
    const clipboardBlocks = parseClipboardContentBlocks(text);
    if (clipboardBlocks) {
      event.preventDefault();
      this.mutateArticleContent(() => {
        const existing = nodeContentBlocks(selected);
        const onlyCodeBlock = clipboardBlocks.length === 1 && clipboardBlocks[0]?.type === "code"
          ? clipboardBlocks[0]
          : null;
        if (onlyCodeBlock) this.upsertStructuredBlock(selected, "code", onlyCodeBlock.code);
        else replaceNodeContentBlocks(selected, [...existing, ...clipboardBlocks]);
      });
      const codeCount = clipboardBlocks.filter((block) => block.type === "code").length;
      new Notice(`已识别并插入 ${codeCount} 个代码块，保留其余文字内容`);
      return;
    }
    const sourceNodes = htmlBranch ? [htmlBranch] : parseClipboardNodes(text);
    if (sourceNodes?.length) {
      event.preventDefault();
      // Plain-text paste creates legacy text-only nodes whose synthesized block
      // IDs differ on every model read, breaking drag handles and inline edits.
      // Materialize the content array once so rendered block IDs stay stable.
      const clones = sourceNodes.map((node) => {
        const clone = cloneNodeWithFreshIds(node);
        replaceNodeContentBlocks(clone, nodeContentBlocks(clone));
        return clone;
      });
      clones.forEach((clone) => setAllBranchesCollapsed(clone, true, true));
      this.mutate(() => {
        selected.collapsed = false;
        selected.children.push(...clones);
        this.selectedIds.clear();
        for (const clone of clones) this.selectedIds.add(clone.id);
        this.selectedId = clones[clones.length - 1]?.id ?? selected.id;
      });
    }
  }


  /**
   * 判断parent navigation backlink，并保持模型、界面和持久化状态的一致性。
   *
   * @param node 当前处理的节点。
   * @returns 操作条件是否成立或处理是否成功。
   */
  private isParentNavigationBacklink(node: MindMapNode): boolean {
    const navigation = this.document.navigation;
    if (!navigation?.parentPath) return false;
    if (node.id !== this.document.root.id) return false;
    const explicit = node.link?.trim();
    if (!explicit) return false;
    const candidate = explicit.startsWith("[[") ? extractFirstWikiLink(explicit) : explicit.split("|")[0]?.split("#")[0]?.trim();
    if (!candidate) return false;
    return candidate === navigation.parentPath;
  }

  /**
   * 读取并返回node link，并保持模型、界面和持久化状态的一致性。
   *
   * @param node 当前处理的节点。
   * @returns 计算、解析或序列化后的字符串结果。
   */
  private getNodeLink(node: MindMapNode): string | null {
    const explicit = node.link?.trim();
    if (explicit && !this.isParentNavigationBacklink(node)) return explicit;
    return extractFirstWikiLink(nodePlainText(node)) || extractFirstWikiLink(node.note ?? "");
  }

  /**
   * 执行“show outline”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   */
  private showOutline(): void {
    const markdown = documentToMarkdown(this.document);
    new OutlineModal(this.app, markdown, () => void this.callbacks.onExportMarkdown(markdown)).open();
  }

  /** Opens the unified import/export surface; read-only mode keeps export actions available. */
  private showImportExport(): void {
    new ImportExportModal(
      this.app,
      this.getDocument(),
      (document, mode) => this.importDocument(document, mode),
      (json) => void this.callbacks.onExportJson(json),
      (format) => void this.callbacks.onExportDocument(format),
      () => void this.callbacks.onExportSvg(documentToSvg(this.document.root, this.document.layout, this.document.title, this.getAppearance())),
      !this.readOnly && this.currentMode !== "question-bank",
      () => this.callbacks.getLastImportFolder(),
      (folder) => this.callbacks.onRememberImportFolder(folder),
      (document, sourceDirectory) => this.callbacks.onImportMarkdownImages(document, sourceDirectory),
      (blob, suggestedName) => this.callbacks.onSavePastedImage(blob, suggestedName)
    ).open();
  }

  /** Imports a document as a child branch or replaces the current document. */
  private importDocument(document: MindMapDocument, mode: "child" | "replace"): void {
    if (mode === "replace") {
      this.replaceDocument(document);
      this.scheduleImportedImageUploads(this.document.root);
      return;
    }
    if (!this.ensureEditable()) return;
    const parent = this.selectedNode() ?? this.document.root;
    const importedRoot = cloneNodeWithFreshIds(document.root);
    setAllBranchesCollapsed(importedRoot, true);
    importedRoot.collapsed = false;
    this.mutate(() => {
      parent.collapsed = false;
      appendChild(parent, importedRoot);
      this.selectedId = importedRoot.id;
      this.selectedIds.clear();
      this.selectedIds.add(importedRoot.id);
    });
    this.scheduleImportedImageUploads(importedRoot);
  }

  /** 为已经复制进当前导图资源目录的导入图片安排自动上传。 */
  private scheduleImportedImageUploads(root: MindMapNode): number {
    if (!this.callbacks.getDefaultUploadHostIds().length) return 0;
    let scheduled = 0;
    for (const node of flattenNodes(root)) {
      for (const block of nodeContentBlocks(node)) {
        if (block.type !== "image" || !block.localSource?.trim()) continue;
        const localPath = block.localSource.trim();
        const suggestedName = localPath.split(/[\\/]/).at(-1)?.split(/[?#]/)[0] || "imported-image.png";
        if (this.callbacks.onScheduleAutoUpload(node.id, block.id, localPath, suggestedName)) scheduled += 1;
      }
    }
    return scheduled;
  }

  /**
   * 打开search，并保持模型、界面和持久化状态的一致性。
   */
  private openSearch(): void {
    this.callbacks.onSearchMapFamily();
  }

  /**
   * 定位指定节点。必要时先展开全部祖先、切换到可显示该节点的视图并重渲染，然后选中节点并将其平滑移动到可视区域中央。
   *
   * @param id 目标对象或节点的稳定标识。
   * @remarks 这是关键流程函数；修改时应同步检查调用方、数据兼容、撤销保存链路以及对应自动测试。
   */
  private focusNode(id: string, persistLocation = true): void {
    const exists = Boolean(this.nodeById(id));
    this.callbacks.onDebugLog("navigation", "focus-node-start", {
      id, exists, persistLocation, currentMode: this.currentMode, currentFilePath: this.options.currentFilePath,
      articleContextReady: this.options.articleContextReady, showArticleToc: this.options.showArticleToc,
      landingMode: this.document.view?.articleLandingMode, activeRestoreTarget: this.activeReadingRestore?.resolved.nodeId
    });
    if (!exists) return;
    this.cancelReadingLocationRestore();
    this.pendingArticleDirectoryFocusNodeId = null;
    const ancestors = this.nodeAncestors(id);
    const collapsed = ancestors.filter((node) => node.collapsed);
    if (collapsed.length) {
      if (this.readOnly) {
        collapsed.forEach((node) => { node.collapsed = false; });
        this.invalidateDocumentSnapshotJson();
      } else {
        this.mutateWithoutArticleContext(() => collapsed.forEach((node) => { node.collapsed = false; }));
      }
    }
    this.selectedId = id;
    this.focusAnchorNodeId = id;
    this.selectedIds.clear();
    this.selectedIds.add(id);
    if (this.currentMode === "article"
      && id !== this.document.root.id
      && this.document.view?.articleLandingMode !== "article") {
      this.document.view = { ...(this.document.view ?? {}), articleLandingMode: "article" };
      this.invalidateDocumentSnapshotJson();
    }
    const location = createReadingLocation(
      this.readingLocationSections(),
      this.options.currentFilePath,
      id,
      0,
      this.currentMode === "mindmap" ? 0.5 : 0.35
    );
    if (persistLocation) this.rememberLocation(location, true);
    if (this.currentMode === "article") this.pendingArticleFocusLocation = location;
    this.callbacks.onDebugLog("navigation", "focus-node-render", { id, currentMode: this.currentMode, landingMode: this.document.view?.articleLandingMode, pendingArticleTarget: this.pendingArticleFocusLocation?.nodeIds[0] });
    this.render();
    if (this.currentMode !== "article") this.restoreReadingLocation(this.currentMode, location);
  }

  /**
   * 定位node，并保持模型、界面和持久化状态的一致性。
   *
   * @param id 目标对象或节点的稳定标识。
   */
  private centerNode(id: string): void {
    if (this.currentMode !== "mindmap") return;
    const position = this.layout.byId.get(id);
    if (!position) return;
    this.panX = -position.x * this.zoom;
    this.panY = -position.y * this.zoom;
    this.mindMapViewportInitialized = true;
    this.applyTransform();
  }

  /**
   * 设置右键 AI 范围并显示只包含 AI 操作的上下文菜单。
   * 根节点代表当前物理页面，必须使用整页范围而不是把它当作普通子树。
   */
  private openAiScopeContextMenu(event: MouseEvent, nodeId: string | null): void {
    this.aiScopeNodeId = nodeId && nodeId !== this.document.root.id && this.nodeById(nodeId) ? nodeId : null;
    this.updateAiScopeButton();
    if (this.aiScopeNodeId) this.selectNode(this.aiScopeNodeId);
    const menu = new Menu();
    menu.addItem((item) => item
      .setTitle(this.aiScopeNodeId ? "询问 AI（此节点及全部子节点）" : "询问 AI（当前页面）")
      .setIcon("sparkles")
      .onClick(() => void this.callbacks.onAskAi(this.aiScopeNodeId ?? undefined)));
    menu.showAtMouseEvent(event);
  }

  /** Converts one image block into a question node, then runs recognition, source lookup, and analysis. */
  private async convertImageToQuestion(nodeId: string, blockId: string): Promise<void> {
    if (!this.ensureEditable()) return;
    const node = this.nodeById(nodeId);
    const image = node ? nodeContentBlocks(node).find((block): block is MindMapImageContentBlock => block.type === "image" && block.id === blockId) : null;
    if (!node || !image) { new Notice("图片节点已不存在"); return; }
    let question = createMindMapQuestion();
    question.stem = [{ ...image }];
    this.mutate(() => {
      node.question = question;
      syncMindMapQuestionFields(node);
      this.selectedId = node.id;
    });
    try {
      const source = await this.callbacks.onReadImageSource(image.source);
      if (!source) throw new Error("无法读取题图");
      const instruction = "识别这道原题，只返回 JSON：{\"mode\":\"choice 或 essay\",\"stem\":\"题干\",\"options\":[{\"label\":\"A\",\"content\":\"选项\"}],\"answer\":\"答案\",\"explanation\":\"解答\",\"tags\":[\"标签\"]}。无法识别的字段留空。";
      const recognized = await this.callbacks.onRecognizeImage({
        nodeId,
        blockId,
        nodeLabel: nodePlainText(node) || "题图",
        source: image.source,
        alt: image.alt ?? "题图",
        index: 1,
        total: 1
      }, source.blob, undefined, instruction);
      question = parseRecognizedQuestion(recognized.text, question) ?? {
        ...question,
        stem: [{ id: newId(), type: "text", text: recognized.text }, ...question.stem]
      };
      this.mutate(() => {
        node.question = question;
        syncMindMapQuestionFields(node);
      });
      const questionText = question.stem
        .filter((block): block is MindMapTextContentBlock => block.type === "text")
        .map((block) => block.text.trim()).filter(Boolean).join("\n");
      if (!questionText) throw new Error("识别后没有可检索的题目文字");
      const enriched = parseQuestionEnrichment(await this.callbacks.onEnrichQuestion(questionText), question);
      if (!enriched) throw new Error("AI 未返回可解析的题目结果");
      question = enriched.question;
      this.mutate(() => {
        node.question = question;
        syncMindMapQuestionFields(node);
      });
      new Notice(enriched.found ? "已找到原题并补齐答案与解析" : "未找到可验证原题，已由 AI 分析补齐答案与解答");
    } catch (error) {
      new Notice(`题目智能处理失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 显示图片专用右键菜单，提供识图、布局、图床和编辑等快速操作。 */
  private openImageContextMenu(event: MouseEvent, nodeId: string, blockId: string): void {
    const node = this.nodeById(nodeId);
    const block = node ? nodeContentBlocks(node).find((item): item is MindMapImageContentBlock => item.type === "image" && item.id === blockId) : undefined;
    if (!node || !block) return;
    const modeLabel = this.options.imageRecognitionMode === "local-ocr" ? "本地 OCR" : "AI 识图";
    const menu = new Menu();
    if (!this.readOnly) {
      menu.addItem((item) => item
        .setTitle("在上方插入文字")
        .setIcon("text-cursor-input")
        .onClick(() => this.insertArticleTextBlockBefore(nodeId, blockId)));
      menu.addSeparator();
    }
    menu.addItem((item) => item
      .setTitle("放大预览")
      .setIcon("maximize-2")
      .onClick(() => this.previewImageBlock(nodeId, blockId)));
    menu.addItem((item) => item
      .setTitle(`${modeLabel}并转为文字`)
      .setIcon("scan-text")
      .onClick(() => void this.recognizeImageBlock(nodeId, blockId)));
    if (this.options.questionNodesEnabled) {
      menu.addItem((item) => item
        .setTitle("转为题目节点并智能处理")
        .setIcon("circle-help")
        .onClick(() => void this.convertImageToQuestion(nodeId, blockId)));
    }
    menu.addSeparator();
    menu.addItem((item) => item.setTitle("左对齐").setIcon("align-left").onClick(() => this.setImageBlockAlignment(nodeId, blockId, "left")));
    menu.addItem((item) => item.setTitle("居中").setIcon("align-center").onClick(() => this.setImageBlockAlignment(nodeId, blockId, "center")));
    menu.addItem((item) => item.setTitle("右对齐").setIcon("align-right").onClick(() => this.setImageBlockAlignment(nodeId, blockId, "right")));
    menu.addSeparator();
    menu.addItem((item) => item
      .setTitle("与相邻图片同行")
      .setIcon("gallery-horizontal")
      .setChecked(block.layout === "inline")
      .onClick(() => this.setImageBlockLayout(nodeId, blockId, "inline")));
    menu.addItem((item) => item
      .setTitle("独占一行")
      .setIcon("rows-3")
      .setChecked(block.layout !== "inline")
      .onClick(() => this.setImageBlockLayout(nodeId, blockId, "block")));
    menu.addSeparator();
    menu.addItem((item) => item.setTitle("小尺寸（180px）").setIcon("image-down").onClick(() => this.setImageBlockWidth(nodeId, blockId, 180)));
    menu.addItem((item) => item.setTitle("中尺寸（360px）").setIcon("image").onClick(() => this.setImageBlockWidth(nodeId, blockId, 360)));
    menu.addItem((item) => item.setTitle("大尺寸（640px）").setIcon("image-up").onClick(() => this.setImageBlockWidth(nodeId, blockId, 640)));
    menu.addItem((item) => item.setTitle("适应节点").setIcon("maximize").onClick(() => this.setImageBlockWidth(nodeId, blockId)));
    menu.addItem((item) => item.setTitle("自定义尺寸或替换图片…").setIcon("settings-2").onClick(() => this.editImageBlock(blockId)));
    const hasEnabledImageHost = this.callbacks.getImageHosts().length > 0;
    if (!this.readOnly && hasEnabledImageHost && (block.localSource || !/^https?:\/\//i.test(block.source))) {
      menu.addSeparator();
      menu.addItem((item) => item
        .setTitle("上传到图床")
        .setIcon("cloud-upload")
        .onClick(() => void this.uploadImageBlock(nodeId, blockId)));
    }
    menu.addSeparator();
    menu.addItem((item) => item.setTitle("复制图片地址").setIcon("copy").onClick(() => void this.copyImageSource(block.source)));
    if (block.localSource) {
      menu.addItem((item) => item
        .setTitle("在文件资源管理器中显示")
        .setIcon("folder-open")
        .onClick(() => this.callbacks.onRevealFileInSystemExplorer(block.localSource!)));
    }
    if (!this.readOnly) {
      menu.addItem((item) => item.setTitle("删除当前块").setIcon("trash-2").onClick(() => void this.removeImageBlock(nodeId, blockId)));
    }
    menu.showAtMouseEvent(event);
  }

  /** 打开图片预览，并按图片级来源优先级与图床优先级提供候选地址。 */
  private previewImageBlock(nodeId: string, blockId: string): void {
    this.openImagePreviewWithSources(nodeId, blockId);
  }

  /**
   * 打开带来源管理动作的图片预览：右键来源可设默认、更新上传和删除，同一行可手动添加 URL 来源。
   *
   * @param nodeId 图片所属节点标识。
   * @param blockId 图片内容块标识。
   */
  private openImagePreviewWithSources(nodeId: string, blockId: string): void {
    const block = this.locateImageBlock(nodeId, blockId)?.block;
    if (!block) return;
    const candidates = imageSourceCandidates(block, true, this.options.imageHostPriorityIds);
    const preferred = this.callbacks.resolveImage(candidates[0]?.source ?? block.source) ?? block.source;
    const actions: ImagePreviewSourceActions = {
      getSources: () => {
        const located = this.locateImageBlock(nodeId, blockId);
        return located ? imageSourceCandidates(located.block, true, this.options.imageHostPriorityIds) : [];
      },
      getDefaultSource: () => this.locateImageBlock(nodeId, blockId)?.block.sourcePriority?.[0] ?? null,
      applyChange: (change: ImagePreviewSourceChange) => this.applyImagePreviewSourceChange(nodeId, blockId, change),
      revealLocal: (path) => this.callbacks.onRevealFileInSystemExplorer(path)
    };
    new ImagePreviewModal(this.app, preferred, block.alt ?? "图片预览", candidates, this.callbacks.resolveImage, actions).open();
  }

  /** 按节点与内容块 ID 定位图片块；不存在时返回 null。 */
  private locateImageBlock(nodeId: string, blockId: string): { node: MindMapNode; blocks: MindMapContentBlock[]; block: MindMapImageContentBlock } | null {
    const node = this.nodeById(nodeId);
    if (!node) return null;
    const blocks = nodeContentBlocks(node);
    const block = blocks.find((item): item is MindMapImageContentBlock => item.type === "image" && item.id === blockId);
    return block ? { node, blocks, block } : null;
  }

  /**
   * 提交图片预览中的来源元数据修改，但不重建整个当前视图。来源变化不改变节点拓扑，
   * 因此保留统一历史/保存链路后只刷新对应图片块即可，避免文章 DOM、其它图片和滚动进度失效。
   *
   * @param nodeId 图片所属节点。
   * @param blockId 图片内容块。
   * @param action 对当前图片块执行的同步模型修改。
   * @param previousSnapshot 异步上传开始前冻结的历史快照；未提供时现场捕获。
   */
  private commitImagePreviewSourceChange(
    nodeId: string,
    blockId: string,
    action: () => void,
    previousSnapshot?: string
  ): void {
    if (previousSnapshot !== undefined) this.history.captureSnapshot(previousSnapshot);
    else this.captureHistorySnapshot();
    action();
    this.notifyDocumentChange("none");
    this.markSaving();
    this.refreshImagePreviewSourceDom(nodeId, blockId);
  }

  /**
   * 只刷新当前来源变更影响到的图片 DOM。导图模式已有成熟的单节点刷新；文章/通读与
   * 大纲直接替换对应图片元素，保留文章窗口控制器、其它节点和其它图片的加载状态。
   * 删除最后来源时仅移除该块，并清理已经为空的同行图片容器。
   */
  private refreshImagePreviewSourceDom(nodeId: string, blockId: string): void {
    if (this.currentMode === "mindmap") {
      this.refreshMindMapNode(nodeId);
      return;
    }
    const located = this.locateImageBlock(nodeId, blockId);
    const escaped = CSS.escape(blockId);
    const removeEmptyRow = (element: HTMLElement): void => {
      const row = element.parentElement;
      element.remove();
      if (row?.matches(".mms-article-image-row, .mms-outline-image-row") && row.childElementCount === 0) row.remove();
    };

    if (this.currentMode === "article" || this.currentMode === "reading") {
      const shells = Array.from(this.articleEl.querySelectorAll<HTMLElement>(`.mms-article-content-block[data-block-id="${escaped}"]`));
      if (!located) {
        shells.forEach(removeEmptyRow);
        return;
      }
      for (const shell of shells) {
        const previousImage = shell.querySelector<HTMLImageElement>(":scope > img.mms-article-image");
        // 克隆已有 img 可保留当前 src/尺寸直到新的候选真正接管，同时清掉旧监听器，
        // 避免每次来源管理都让目标图片本身先闪空或累积 click handler。
        const image = previousImage
          ? previousImage.cloneNode(false) as HTMLImageElement
          : document.createElement("img");
        if (previousImage) previousImage.replaceWith(image);
        else shell.prepend(image);
        image.className = `mms-article-image image-align-${located.block.align ?? "center"}`;
        image.alt = located.block.alt ?? "图片";
        image.dataset.blockId = blockId;
        image.style.width = located.block.width ? `${located.block.width}px` : "";
        image.style.height = located.block.height ? `${located.block.height}px` : "";
        let activeResolved: string | null = null;
        loadImageWithFallback(
          image,
          shell,
          located.block,
          this.options.imageHostPriorityIds,
          (source) => this.callbacks.resolveImage(source),
          (_source, resolved) => { activeResolved = resolved; }
        );
        image.addEventListener("click", () => {
          if (activeResolved) this.openImagePreviewWithSources(nodeId, blockId);
        });
      }
      return;
    }

    if (this.currentMode === "outline") {
      const figures = Array.from(this.outlineEl.querySelectorAll<HTMLElement>(`.mms-outline-image[data-block-id="${escaped}"]`));
      if (!located) {
        figures.forEach(removeEmptyRow);
        return;
      }
      for (const figure of figures) {
        const previousImage = figure.querySelector<HTMLImageElement>(":scope > img");
        const image = previousImage
          ? previousImage.cloneNode(false) as HTMLImageElement
          : document.createElement("img");
        if (previousImage) previousImage.replaceWith(image);
        else figure.prepend(image);
        image.alt = located.block.alt ?? "图片";
        image.loading = "lazy";
        image.style.width = located.block.width ? `${located.block.width}px` : "";
        image.style.height = located.block.height ? `${located.block.height}px` : "";
        let activeResolved: string | null = null;
        loadImageWithFallback(
          image,
          figure,
          located.block,
          this.options.imageHostPriorityIds,
          this.callbacks.resolveImage,
          (_source, resolved) => { activeResolved = resolved; }
        );
        image.addEventListener("click", () => {
          if (activeResolved) this.openImagePreviewWithSources(nodeId, blockId);
        });
        const caption = figure.querySelector<HTMLElement>(":scope > figcaption");
        if (located.block.alt) {
          if (caption) caption.textContent = located.block.alt;
          else figure.createEl("figcaption", { text: located.block.alt });
        } else {
          caption?.remove();
        }
      }
      return;
    }

    this.render();
  }

  /**
   * 通过统一历史与保存链路执行图片预览弹窗发起的一次来源变更。
   *
   * @returns 图片块是否仍然存在；false 时预览弹窗会自动关闭。
   */
  private async applyImagePreviewSourceChange(nodeId: string, blockId: string, change: ImagePreviewSourceChange): Promise<boolean> {
    if (!this.ensureEditable()) return true;
    if (change.type === "reupload") {
      const located = this.locateImageBlock(nodeId, blockId);
      if (!located) {
        new Notice("图片已不存在");
        return false;
      }
      if (!this.callbacks.getImageHosts().length) {
        new Notice("请先在设置中启用至少一个图床");
        return true;
      }
      const hostIds = await chooseImageHosts(this.app, this.callbacks.getImageHosts(), this.callbacks.getDefaultUploadHostIds());
      if (!hostIds) return true;
      const file = await selectImageFile();
      if (!file) return true;
      const previousSnapshot = this.currentDocumentSnapshotJson();
      this.invalidateDocumentSnapshotJson();
      const batch = await this.callbacks.onUploadImage(file, file.name, hostIds);
      if (!batch.successes.length) {
        new Notice(`上传失败：${batch.failures.map((item) => `${item.hostName}：${item.error}`).join("；") || "未知错误"}`, 7000);
        return true;
      }
      const merged = this.locateImageBlock(nodeId, blockId);
      if (!merged) {
        new Notice("图片已在此期间被移除");
        return false;
      }
      const uploadedAt = new Date().toISOString();
      this.commitImagePreviewSourceChange(nodeId, blockId, () => {
        const existing = new Map((merged.block.remoteSources ?? []).map((item) => [item.hostId, item]));
        batch.successes.forEach((item) => existing.set(item.hostId, {
          hostId: item.hostId,
          hostName: item.hostName,
          url: item.url,
          deleteKey: item.deleteKey,
          uploadedAt
        }));
        merged.block.remoteSources = Array.from(existing.values());
        merged.block.source = batch.successes[0]!.url;
        merged.block.localSource = undefined;
        merged.block.contentHash = batch.contentHash;
        if (!merged.block.alt) merged.block.alt = file.name.replace(/\.[^.]+$/, "");
        replaceNodeContentBlocks(merged.node, merged.blocks);
      }, previousSnapshot);
      new Notice(`已更新并上传到：${batch.successes.map((item) => item.hostName).join("、")}`);
      return true;
    }
    if (change.type === "add") {
      const located = this.locateImageBlock(nodeId, blockId);
      if (!located) {
        new Notice("图片已不存在");
        return false;
      }
      const entry = createManualImageRemoteSource(change.url);
      if (!entry) {
        new Notice("请输入有效的 http(s) 图片地址");
        return true;
      }
      if (imageSourceCandidates(located.block, true, []).some((candidate) => candidate.source === entry.url)) {
        new Notice("该地址已经在来源列表中");
        return true;
      }
      this.commitImagePreviewSourceChange(nodeId, blockId, () => {
        located.block.remoteSources = [...(located.block.remoteSources ?? []), entry];
        replaceNodeContentBlocks(located.node, located.blocks);
      });
      return true;
    }
    if (change.type === "replaceLocal") {
      const located = this.locateImageBlock(nodeId, blockId);
      if (!located) {
        new Notice("图片已不存在");
        return false;
      }
      const previousLocal = located.block.localSource;
      const previousSource = located.block.source;
      const sourceWasLocal = !/^https?:\/\//i.test(previousSource);
      const file = await selectImageFile();
      if (!file) return true;
      const path = await this.callbacks.onSavePastedImage(file, file.name);
      if (!path) {
        new Notice("保存本地图片失败", 7000);
        return true;
      }
      this.commitImagePreviewSourceChange(nodeId, blockId, () => {
        located.block.localSource = path;
        // 当前显示来源若本来指向本地文件，替换后必须跟随新本地路径，
        // 否则旧文件回收后“当前图片”候选将加载失败；图片级默认来源同理。
        if (sourceWasLocal) located.block.source = path;
        if (located.block.sourcePriority?.length) {
          located.block.sourcePriority = located.block.sourcePriority.map((item) =>
            (sourceWasLocal && item === previousSource) || item === previousLocal ? path : item);
        }
        replaceNodeContentBlocks(located.node, located.blocks);
      });
      const recycled = new Set<string>();
      if (previousLocal && previousLocal !== path) recycled.add(previousLocal);
      if (sourceWasLocal && previousSource !== path) recycled.add(previousSource);
      if (recycled.size) this.callbacks.onScheduleFileAssetDeletion([...recycled]);
      new Notice("本地图片已更新");
      return true;
    }
    if (change.type === "unsetDefault") {
      const located = this.locateImageBlock(nodeId, blockId);
      if (!located) {
        new Notice("图片已不存在");
        return false;
      }
      this.commitImagePreviewSourceChange(nodeId, blockId, () => {
        clearImageSourceDefault(located.block, change.source);
        replaceNodeContentBlocks(located.node, located.blocks);
      });
      return true;
    }
    if (change.type === "setDefault") {
      const located = this.locateImageBlock(nodeId, blockId);
      if (!located) {
        new Notice("图片已不存在");
        return false;
      }
      if (!imageSourceCandidates(located.block, true, []).some((candidate) => candidate.source === change.source)) {
        new Notice("该来源不在当前图片的来源列表中");
        return true;
      }
      this.commitImagePreviewSourceChange(nodeId, blockId, () => {
        setImageSourceDefault(located.block, change.source);
        replaceNodeContentBlocks(located.node, located.blocks);
      });
      return true;
    }
    const located = this.locateImageBlock(nodeId, blockId);
    if (!located) {
      new Notice("图片已不存在");
      return false;
    }
    const remaining = removeImageSourceCandidate(located.block, change.source);
    if (!remaining) {
      await this.removeImageBlock(nodeId, blockId, true);
      return false;
    }
    this.commitImagePreviewSourceChange(nodeId, blockId, () => {
      located.block.source = remaining.source;
      located.block.localSource = remaining.localSource;
      located.block.remoteSources = remaining.remoteSources;
      located.block.sourcePriority = remaining.sourcePriority;
      replaceNodeContentBlocks(located.node, located.blocks);
    });
    return true;
  }

  /** 将图片块设置为指定的水平对齐方式。 */
  private setImageBlockAlignment(nodeId: string, blockId: string, align: "left" | "center" | "right"): void {
    this.updateImageBlock(nodeId, blockId, (block) => {
      block.align = align === "center" ? undefined : align;
    });
  }

  /** 设定图片显示宽度；缺省宽度表示恢复为适应当前节点。 */
  private setImageBlockWidth(nodeId: string, blockId: string, width?: number): void {
    this.updateImageBlock(nodeId, blockId, (block) => {
      block.width = width;
      block.height = undefined;
    });
  }

  /** Switches one image between inline gallery flow and a dedicated row. */
  private setImageBlockLayout(nodeId: string, blockId: string, layout: "inline" | "block"): void {
    this.updateImageBlock(nodeId, blockId, (block) => {
      block.layout = layout === "inline" ? "inline" : undefined;
    });
  }

  /**
   * 更新一张图片的规范化内容块，并将整组内容写回节点以确保修改能够持久化。
   *
   * @param nodeId 图片所属节点标识。
   * @param blockId 图片内容块标识。
   * @param update 图片块更新逻辑。
   */
  private updateImageBlock(nodeId: string, blockId: string, update: (block: MindMapImageContentBlock) => void): void {
    const node = this.nodeById(nodeId);
    if (!node || !this.ensureEditable()) return;
    const blocks = nodeContentBlocks(node);
    const block = blocks.find((item): item is MindMapImageContentBlock => item.type === "image" && item.id === blockId);
    if (!block) return;
    this.mutateWithoutArticleContext(() => {
      update(block);
      replaceNodeContentBlocks(node, blocks);
    });
  }

  /**
   * 在文章模式的图片块上方插入一个空文字块并立即进入行内编辑。
   *
   * 用于“纯图片节点”或正文中的图片块：用户想在图片上方补充一段文字时，
   * 插入的空文字块会被渲染为可编辑段落（空首 text 块不再是叶子占位缺失），
   * 插入后立刻聚焦，无需切换到导图再编辑。
   *
   * 使用 `mutateWithoutArticleContext` 而非默认的 `structure` 影响级别：文本块
   * 只改变当前页正文，不改变跨文件目录/分页拓扑，避免触发文章族异步重建
   * 造成“文本框闪现后数秒恢复原状、图片消失后复现”的抖动回退。
   */
  private insertArticleTextBlockBefore(nodeId: string, blockId: string): void {
    const node = this.nodeById(nodeId);
    if (!node || !this.ensureEditable()) return;
    const newBlockId = newId();
    this.mutateWithoutArticleContext(() => {
      const blocks = nodeContentBlocks(node);
      const index = blocks.findIndex((block) => block.id === blockId && block.type === "image");
      if (index < 0) return;
      blocks.splice(index, 0, { id: newBlockId, type: "text", text: "" });
      replaceNodeContentBlocks(node, blocks);
    });
    window.requestAnimationFrame(() => {
      if (this.currentMode === "article") this.beginInlineEdit(nodeId, newBlockId, true);
    });
  }

  /** Toggles one article text block between the default first-line indent and flush-left. */
  private toggleTextBlockParagraphIndent(nodeId: string, blockId: string): void {
    const node = this.nodeById(nodeId);
    if (!node || !this.ensureEditable()) return;
    const blocks = nodeContentBlocks(node);
    const block = blocks.find((item): item is MindMapTextContentBlock => item.type === "text" && item.id === blockId);
    if (!block) return;
    this.mutateWithoutArticleContext(() => {
      block.paragraphIndent = block.paragraphIndent === "none" ? undefined : "none";
      replaceNodeContentBlocks(node, blocks);
    });
  }

  /** 打开当前图片块的编辑面板，用于精确尺寸和替换来源。 */
  private editImageBlock(blockId: string): void {
    this.openSelectedNodeEditor(blockId);
  }

  /** 将当前图片上传到用户选择的图床，并保留本地来源与已有镜像。 */
  private async uploadImageBlock(nodeId: string, blockId: string): Promise<void> {
    const node = this.nodeById(nodeId);
    if (!node || !this.ensureEditable()) return;
    const blocks = nodeContentBlocks(node);
    const block = blocks.find((item): item is MindMapImageContentBlock => item.type === "image" && item.id === blockId);
    if (!block) return;
    const previousSnapshot = this.currentDocumentSnapshotJson();
    this.invalidateDocumentSnapshotJson();
    if (!await uploadCurrentNodeImage(this.app, block, this.callbacks)) return;
    this.history.captureSnapshot(previousSnapshot);
    replaceNodeContentBlocks(node, blocks);
    this.notifyDocumentChange("none");
    this.markSaving();
    this.render();
  }

  /** Uploads every readable image on the current physical page to one selected host set. */
  private async uploadAllPageImages(): Promise<void> {
    if (!this.ensureEditable()) return;
    const hostIds = await chooseImageHosts(
      this.app,
      this.callbacks.getImageHosts(),
      this.callbacks.getDefaultUploadHostIds()
    );
    if (!hostIds) return;

    const previousSnapshot = this.currentDocumentSnapshotJson();
    this.invalidateDocumentSnapshotJson();
    let uploadedImages = 0;
    let skippedImages = 0;
    let failedImages = 0;
    let changed = false;

    for (const node of this.nodeTreeNodes()) {
      const blocks = nodeContentBlocks(node);
      let nodeChanged = false;
      for (const block of blocks) {
        if (block.type !== "image") continue;
        const existing = new Map((block.remoteSources ?? []).map((source) => [source.hostId, source]));
        const missingHostIds = hostIds.filter((hostId) => !existing.has(hostId));
        if (!missingHostIds.length) {
          skippedImages += 1;
          continue;
        }
        const readableSource = block.localSource || block.source;
        try {
          const image = await this.callbacks.onReadImageSource(readableSource);
          if (!image) {
            failedImages += 1;
            continue;
          }
          const batch = await this.callbacks.onUploadImage(image.blob, image.suggestedName, missingHostIds);
          const uploadedAt = new Date().toISOString();
          for (const success of batch.successes) existing.set(success.hostId, {
            hostId: success.hostId,
            hostName: success.hostName,
            url: success.url,
            deleteKey: success.deleteKey,
            uploadedAt
          });
          if (!batch.successes.length) {
            failedImages += 1;
            continue;
          }
          block.remoteSources = Array.from(existing.values());
          block.contentHash = batch.contentHash;
          if (!/^https?:\/\//i.test(readableSource)) block.localSource = readableSource;
          const selectedPrimary = hostIds.map((hostId) => existing.get(hostId)).find(Boolean);
          if (!batch.failures.length && selectedPrimary) block.source = selectedPrimary.url;
          uploadedImages += 1;
          if (batch.failures.length) failedImages += 1;
          nodeChanged = true;
          changed = true;
        } catch (error) {
          console.error("MindMap Studio page image upload failed", error);
          failedImages += 1;
        }
      }
      if (nodeChanged) replaceNodeContentBlocks(node, blocks);
    }

    if (changed) {
      this.history.captureSnapshot(previousSnapshot);
      this.notifyDocumentChange("none");
      this.markSaving();
      this.render();
    }
    const parts = [`成功 ${uploadedImages} 张`];
    if (skippedImages) parts.push(`已存在 ${skippedImages} 张`);
    if (failedImages) parts.push(`失败或部分失败 ${failedImages} 张`);
    new Notice(`当前页面图片上传完成：${parts.join("，")}`, failedImages ? 8000 : 5000);
  }

  /** 复制当前图片的主地址，供外部编辑器或浏览器直接使用。 */
  private async copyImageSource(source: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(source);
      new Notice("图片地址已复制");
    } catch {
      new Notice("无法访问系统剪贴板");
    }
  }

  /**
   * 从节点的有序内容块中移除指定图片。图片预览来源删除可选择局部刷新，避免重建整篇文章。
   *
   * @param nodeId 图片所属节点。
   * @param blockId 图片内容块。
   * @param preserveRenderedView 为 true 时只移除当前图片 DOM；普通块删除仍沿用完整渲染。
   */
  private async removeImageBlock(nodeId: string, blockId: string, preserveRenderedView = false): Promise<void> {
    const node = this.nodeById(nodeId);
    if (!node || !this.ensureEditable()) return;
    const blocks = nodeContentBlocks(node);
    const removed = blocks.find((block): block is MindMapImageContentBlock => block.type === "image" && block.id === blockId);
    if (!removed) return;
    const removedSnapshot = cloneJson(removed);
    if (preserveRenderedView) {
      this.commitImagePreviewSourceChange(nodeId, blockId, () => {
        replaceNodeContentBlocks(node, blocks.filter((block) => block.id !== blockId));
      });
    } else {
      this.mutateWithoutArticleContext(() => {
        replaceNodeContentBlocks(node, blocks.filter((block) => block.id !== blockId));
      });
    }
    await this.callbacks.onCleanupRemovedImageRemoteAssets(removedSnapshot, this.getDocument());
    // 与 removeContentBlock 一致：图片本地副本的引用被显式删除后进入 60 秒延迟回收，
    // 远端图床删除失败（如 NET::ERR_CONNECTION_REFUSED）不阻塞本地文件的回收。
    if (removed.localSource) this.callbacks.onScheduleFileAssetDeletion([removed.localSource]);
  }

  /**
   * 打开context menu，并保持模型、界面和持久化状态的一致性。
   *
   * @param event 触发当前交互的浏览器或 Obsidian 事件。
   */
  private openContextMenu(event: MouseEvent, contextBlockId?: string): void {
    const selected = this.selectedNode();
    const contextBlock = selected && contextBlockId
      ? nodeContentBlocks(selected).find((block) => block.id === contextBlockId)
      : undefined;
    const contextIsArticleParagraph = this.currentMode === "article"
      && Boolean((event.target as HTMLElement | null)?.closest?.(".mms-article-leaf-text, .mms-article-paragraph"));
    const menu = new Menu();
    menu.addItem((item) => item
      .setTitle("询问 AI（此节点及全部子节点）")
      .setIcon("sparkles")
      .onClick(() => void this.callbacks.onAskAi(selected?.id)));
    menu.addSeparator();
    if (this.readOnly) {
      if (selected?.submap) menu.addItem((item) => item.setTitle("进入子导图").setIcon("network").onClick(() => void this.createOrOpenSubmap()));
      menu.addItem((item) => item.setTitle("复制分支").setIcon("copy").onClick(() => void this.copySelectedBranch()));
      menu.showAtMouseEvent(event);
      return;
    }
    menu.addItem((item) => item.setTitle("添加子节点").setIcon("plus-circle").onClick(() => this.addChild()));
    if (selected?.id !== this.document.root.id) {
      menu.addItem((item) => item.setTitle("添加同级节点").setIcon("list-plus").onClick(() => this.addSibling()));
    }
    if (this.currentMode === "article" && selected && selected.id !== this.document.root.id) {
      menu.addSeparator();
      menu.addItem((item) => item
        .setTitle("作为块移动")
        .setIcon("grip-vertical")
        .onClick(() => this.startArticleBlockClickMove(selected.id, contextBlock?.id)));
      menu.addItem((item) => item
        .setTitle("作为节点移动")
        .setIcon("git-branch")
        .onClick(() => this.startArticleNodeClickMove(selected.id)));
      menu.addItem((item) => item
        .setTitle("降为上一个节点的子节点")
        .setIcon("indent-increase")
        .onClick(() => this.demoteArticleNode(selected.id)));
      menu.addItem((item) => item
        .setTitle("升为上一个节点的兄弟节点")
        .setIcon("indent-decrease")
        .onClick(() => this.promoteArticleNode(selected.id)));
    }
    menu.addItem((item) => item
      .setTitle(this.articleEditActionLabel(selected))
      .setIcon("pencil")
      .onClick(() => this.editSelectedFromContextMenu()));
    if (this.currentMode === "article") {
      menu.addItem((item) => item
        .setTitle("节点设置")
        .setIcon("settings-2")
        .onClick(() => this.openSelectedNodeEditor()));
    }
    if (selected && contextBlock?.type === "text" && contextIsArticleParagraph) {
      menu.addItem((item) => item
        .setTitle(contextBlock.paragraphIndent === "none" ? "段落缩进：恢复首行两格" : "段落缩进：设为顶格")
        .setIcon(contextBlock.paragraphIndent === "none" ? "indent-increase" : "indent-decrease")
        .onClick(() => this.toggleTextBlockParagraphIndent(selected.id, contextBlock.id)));
    }
    if (this.options.questionNodesEnabled) {
      menu.addItem((item) => item
        .setTitle(selected?.question ? "编辑题目节点" : "转换为题目节点")
        .setIcon("circle-help")
        .onClick(() => this.editQuestion()));
      menu.addItem((item) => item.setTitle("新建题目子节点").setIcon("circle-plus").onClick(() => this.addQuestionChild()));
    }
    if (selected?.style?.width !== undefined || selected?.style?.minHeight !== undefined) {
      menu.addItem((item) => item.setTitle("恢复节点自动大小").setIcon("maximize-2").onClick(() => {
        if (!selected) return;
        this.mutateWithoutArticleContext(() => {
          const next = { ...(selected.style ?? {}), width: undefined, minHeight: undefined };
          selected.style = Object.values(next).some((value) => value !== undefined) ? next : undefined;
        });
      }));
    }
    menu.addItem((item) => item.setTitle("克隆分支").setIcon("copy-plus").onClick(() => this.duplicateSelected()));
    menu.addSeparator();
    if (selected && contextBlock) {
      menu.addItem((item) => item
        .setTitle("删除当前块")
        .setIcon("trash-2")
        .onClick(() => this.removeContentBlock(selected.id, contextBlock.id)));
    }
    menu.addItem((item) => item
      .setTitle(contextBlockId ? "在此块后插入文字" : "插入文字")
      .setIcon("text-cursor-input")
      .onClick(() => this.insertTextBlock(contextBlockId)));
    if (selected) {
      menu.addItem((item) => item
        .setTitle(contextBlockId ? "在此块后插入图片" : "插入图片")
        .setIcon("image-plus")
        .onClick(() => void this.insertImageToNode(selected.id, contextBlockId)));
      const screenshotTarget: ScreenshotInsertionTarget = { nodeId: selected.id, afterBlockId: contextBlockId };
      menu.addItem((item) => item
        .setTitle("插入截图")
        .setIcon("scan-line")
        .onClick(() => void this.captureScreenshot(false, screenshotTarget)));
      menu.addItem((item) => item
        .setTitle("插入截图并识别")
        .setIcon("scan-text")
        .onClick(() => void this.captureScreenshot(true, screenshotTarget)));
      menu.addItem((item) => item
        .setTitle("上传文件")
        .setIcon("file-up")
        .onClick(() => void this.uploadFileToNode(selected.id, contextBlockId)));
    }
    menu.addItem((item) => item.setTitle(selected?.table ? "编辑表格" : "插入表格").setIcon("table-2").onClick(() => this.editTable()));
    menu.addItem((item) => item.setTitle("插入 LaTeX 公式").setIcon("sigma").onClick(() => this.insertFormula()));
    menu.addItem((item) => item.setTitle("将子节点生成表格").setIcon("table-properties").onClick(() => this.convertChildrenToTable()));
      menu.addItem((item) => item.setTitle("插入代码").setIcon("code-2").onClick(() => this.editCode()));
    menu.addItem((item) => item.setTitle(selected?.submap ? "进入子导图" : "创建子导图").setIcon("network").onClick(() => void this.createOrOpenSubmap()));
    if (!selected?.submap && selected !== this.document.root) menu.addItem((item) => item.setTitle("提取为子导图").setIcon("layers").onClick(() => void this.extractToSubmap()));
    if (selected?.submap) menu.addItem((item) => item.setTitle("删除子导图 / 移除链接").setIcon("unlink").onClick(() => void this.deleteSelectedSubmap()));
    if (this.document.navigation?.parentPath && selected === this.document.root) menu.addItem((item) => item.setTitle("合并回主导图").setIcon("merge").onClick(() => void this.mergeFromSubmap()));
    menu.addSeparator();
    menu.addItem((item) => item.setTitle("复制分支").setIcon("copy").onClick(() => void this.copySelectedBranch()));
    menu.addItem((item) => item.setTitle("粘贴为子节点").setIcon("clipboard-paste").onClick(() => void this.pasteAsChild()));
    menu.addSeparator();
    const numberingDisabled = selected?.articleNumberingMode === "none";
    menu.addItem((item) => item
      .setTitle(numberingDisabled ? "文章编号：恢复自动" : "文章编号：关闭")
      .setIcon("list-ordered")
      .onClick(() => {
        if (!selected) return;
        this.mutate(() => {
          selected.articleNumberingMode = numberingDisabled ? undefined : "none";
          selected.articleNumberingLevel = undefined;
        });
      }));
    menu.addItem((item) => item.setTitle("展开/收起").setIcon("fold-vertical").onClick(() => this.toggleCollapse()));
    if (selected?.id !== this.document.root.id) {
      menu.addSeparator();
      menu.addItem((item) => item.setTitle("删除节点").setIcon("trash-2").onClick(() => this.deleteSelected()));
    }
    menu.showAtMouseEvent(event);
  }

  /**
   * 将选中节点及其后代提取为子导图文件，然后从当前文档移除该节点。
   */
  private async extractToSubmap(): Promise<void> {
    const selected = this.selectedNode();
    if (!selected || selected === this.document.root) return;
    if (!this.ensureEditable()) return;
    const token = await this.beginPageTransition("正在提取为子导图…", "正在复制选中分支并创建独立文件", "layers");
    try {
      const submap = await this.callbacks.onExtractToSubmap(selected);
      this.updatePageTransition(token, "正在更新主导图…", "正在替换原分支并保存子导图入口", "git-branch");
      this.mutate(() => {
        selected.children = [];
        selected.submap = submap;
      });
      await this.waitForTransitionPaint();
      this.updatePageTransition(token, "正在打开子导图…", "文件已创建，正在加载提取后的内容", "files");
      await this.callbacks.onOpenMindMap(submap.path);
      this.finishPageTransition(token);
    } catch (error) {
      this.finishPageTransition(token);
      console.error('MindMap Studio extract to submap failed', error);
      new Notice('提取子导图失败');
    }
  }

  /**
   * 将当前子导图合并回父导图并删除该子导图文件。
   */
  private async mergeFromSubmap(): Promise<void> {
    if (!this.ensureEditable()) return;
    const token = await this.beginPageTransition("正在合并回主导图…", "正在读取父导图并合并当前子导图内容", "merge");
    try {
      await this.callbacks.onMergeFromSubmap();
      this.updatePageTransition(token, "正在打开主导图…", "合并已完成，正在恢复父级页面", "files");
      this.finishPageTransition(token);
    } catch (error) {
      this.finishPageTransition(token);
      console.error('MindMap Studio merge from submap failed', error);
      new Notice('合并子导图失败');
    }
  }

  /**
   * Opens the canvas and toolbar context menu for global branch visibility.
   *
   * @param event Mouse event used to position the menu.
   */
  private openAllNodesContextMenu(event: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((item) => item
      .setTitle("询问 AI（当前页面）")
      .setIcon("sparkles")
      .onClick(() => void this.callbacks.onAskAi()));
    if (!this.readOnly) {
      menu.addItem((item) => item
        .setTitle("上传当前页面所有图片")
        .setIcon("cloud-upload")
        .onClick(() => void this.uploadAllPageImages()));
    }
    menu.addSeparator();
    menu.addItem((item) => item
      .setTitle("展开所有节点")
      .setIcon("unfold-vertical")
      .onClick(() => this.setAllNodesCollapsed(false)));
    menu.addItem((item) => item
      .setTitle("收起所有节点")
      .setIcon("fold-vertical")
      .onClick(() => this.setAllNodesCollapsed(true)));
    menu.showAtMouseEvent(event);
  }

  /**
   * 打开图形化公式编辑器并把生成的公式追加到当前节点。
   */
  private insertFormula(): void {
    if (!this.ensureEditable()) return;
    const selected = this.selectedNode() ?? this.document.root;
    new FormulaEditModal(this.app, (value) => {
      this.mutateArticleContent(() => {
        const blocks = nodeContentBlocks(selected);
        const formula = value.display ? `$$${value.source}$$` : `$${value.source}$`;
        const emptyText = blocks.find((block): block is MindMapTextContentBlock => block.type === "text" && !block.text.trim());
        if (emptyText) {
          emptyText.text = formula;
          emptyText.richText = undefined;
        } else if (!value.display) {
          const textBlock = blocks.find((block): block is MindMapTextContentBlock => block.type === "text");
          if (textBlock) {
            const addition = `${textBlock.text && !/\s$/.test(textBlock.text) ? " " : ""}${formula}`;
            textBlock.text += addition;
            if (textBlock.richText?.length) textBlock.richText = [...textBlock.richText, { text: addition }];
          } else {
            blocks.unshift({ id: newId(), type: "text", text: formula });
          }
        } else {
          blocks.push({ id: newId(), type: "text", text: formula });
        }
        selected.content = blocks;
        syncNodeContentFields(selected);
      });
    }).open();
  }

  /**
   * 将当前分支或多选集合中的顶层分支复制到系统和插件内部剪贴板。
   * @returns 操作条件是否成立或处理是否成功。
   * @remarks 多选时必须排除已由所选祖先覆盖的后代，避免粘贴或剪切后重复分支。
   */
  private async copySelectedBranch(): Promise<boolean> {
    const selected = this.selectedNode();
    if (!selected) return false;
    const selectedIds = topLevelSelectedNodeIds(this.document.root, this.selectedIds, this.currentNodeTreeIndex());
    const sourceNodes = this.selectedIds.size > 1 && selectedIds.length
      ? this.nodeTreeNodes().filter((node) => selectedIds.includes(node.id))
      : [selected];
    this.branchClipboard = sourceNodes.map((node) => cloneDocument({
      version: 10,
      title: nodePlainText(node) || "图片节点",
      layout: "right",
      theme: "auto",
      root: node
    }).root);
    const payload = JSON.stringify({ type: "mindmap-studio-nodes", nodes: sourceNodes }, null, 2);
    try {
      await navigator.clipboard.writeText(payload);
      new Notice(sourceNodes.length > 1 ? `已复制 ${sourceNodes.length} 个节点分支` : "已复制节点分支");
    } catch {
      new Notice(sourceNodes.length > 1 ? `${sourceNodes.length} 个节点分支已复制到插件内部剪贴板` : "节点分支已复制到插件内部剪贴板");
    }
    return true;
  }

  /**
   * 将剪贴板中的一个或多个分支按顺序粘贴为当前节点的子节点。
   * @remarks 所有粘贴分支都会生成新 ID，并成为新的多选集合，避免与来源节点冲突。
   */
  private async pasteAsChild(): Promise<void> {
    const selected = this.selectedNode() ?? this.document.root;
    let sourceNodes: MindMapNode[] | null = null;
    try {
      const text = await navigator.clipboard.readText();
      if (text.trim()) sourceNodes = parseClipboardNodes(text);
    } catch {
      // Browser clipboard permission can be unavailable; use internal clipboard.
    }
    sourceNodes ??= this.branchClipboard;
    if (!sourceNodes?.length) {
      new Notice("剪贴板中没有可粘贴的 MindMap 节点");
      return;
    }
    // Same materialization as handlePaste: keep pasted clones off the legacy
    // synthesized-block-ID path so drag handles and inline edits stay stable.
    const clones = sourceNodes.map((node) => {
      const clone = cloneNodeWithFreshIds(node);
      replaceNodeContentBlocks(clone, nodeContentBlocks(clone));
      return clone;
    });
    clones.forEach((clone) => setAllBranchesCollapsed(clone, true, true));
    this.mutate(() => {
      selected.collapsed = false;
      selected.children.push(...clones);
      this.selectedIds.clear();
      for (const clone of clones) this.selectedIds.add(clone.id);
      this.selectedId = clones[clones.length - 1]?.id ?? selected.id;
    });
  }

  /**
   * 复制生成selected，并保持模型、界面和持久化状态的一致性。
   */
  private duplicateSelected(): void {
    if (!this.ensureEditable()) return;
    const selected = this.selectedNode();
    if (!selected || selected.id === this.document.root.id) {
      new Notice("请选择非根节点后克隆分支");
      return;
    }
    const parent = this.parentNodeById(selected.id);
    if (!parent) return;
    const clone = cloneNodeWithFreshIds(selected);
    this.mutate(() => {
      const index = parent.children.findIndex((child) => child.id === selected.id);
      parent.children.splice(index + 1, 0, clone);
      this.selectedId = clone.id;
    });
  }

  /**
   * 判断reparent，并保持模型、界面和持久化状态的一致性。
   *
   * @param draggedId 该参数用于 can reparent 流程中的输入或控制。
   * @param targetId 该参数用于 can reparent 流程中的输入或控制。
   * @returns 操作条件是否成立或处理是否成功。
   */
  private canMoveNode(draggedId: string | null, targetId: string): boolean {
    return canMoveNodes(this.document.root, this.selectedIds, draggedId, targetId, this.currentNodeTreeIndex());
  }

  /**
   * 根据指针在目标节点的位置判断拖放意图。右侧和中间均成为子级；根节点仅接受子节点放置。
   *
   * @param event 当前拖放事件。
   * @param targetEl 目标节点 DOM。
   * @param targetId 目标节点标识。
   * @returns 右侧 28% 或中间区域为 child，上方 28% 为 before，下方 28% 为 after。
   */
  private dropPositionForEvent(event: DragEvent, targetEl: HTMLElement, targetId: string): NodeDropPosition {
    const rect = targetEl.getBoundingClientRect();
    return resolveDropPosition(event, rect, targetId === this.document.root.id);
  }

  /** 清理全部拖放目标样式，防止跨节点移动时残留指示线。 */
  private clearDropIndicators(): void {
    this.nodesLayerEl.querySelectorAll(".is-drop-target, .is-drop-before, .is-drop-child, .is-drop-child-right, .is-drop-after")
      .forEach((element) => element.removeClasses(["is-drop-target", "is-drop-before", "is-drop-child", "is-drop-child-right", "is-drop-after"]));
  }

  /**
   * Renders a magnetic placeholder at the exact location represented by the
   * current before, child, or after drop zone.
   *
   * @param targetId Drop target node identifier.
   * @param position Relative drop position.
   */
  private showDropPreview(targetId: string, position: NodeDropPosition): void {
    const target = this.layout.byId.get(targetId);
    const dragged = this.draggingId ? this.layout.byId.get(this.draggingId) : null;
    if (!target || !dragged) return;
    if (this.dropPreviewEl?.dataset.targetId === targetId && this.dropPreviewEl.dataset.position === position) return;
    this.clearDropPreview();
    const selectedCount = this.selectedIds.has(dragged.node.id) ? this.selectedIds.size : 1;
    const preview = this.nodesLayerEl.createDiv({ cls: `mmc-drop-preview is-${position}` });
    preview.dataset.targetId = targetId;
    preview.dataset.position = position;
    const width = Math.min(260, Math.max(100, dragged.width));
    const height = Math.min(72, Math.max(38, dragged.height));
    let x = target.x;
    let y = target.y;
    if (position === "before") y -= target.height / 2 + height / 2 + 12;
    if (position === "after") y += target.height / 2 + height / 2 + 12;
    if (position === "child") {
      const side = target.side === -1 ? -1 : 1;
      const gap = this.getAppearance().nodeVisualStyle === "branch" ? 54 : 112;
      x += side * (target.width / 2 + gap + width / 2);
    }
    preview.style.left = `${x}px`;
    preview.style.top = `${y}px`;
    preview.style.width = `${width}px`;
    preview.style.height = `${height}px`;
    preview.createSpan({
      cls: "mmc-drop-preview-label",
      text: selectedCount > 1 ? `移动 ${selectedCount} 个节点` : nodePrimaryText(dragged.node) || "节点"
    });
    preview.createSpan({
      cls: "mmc-drop-preview-hint",
      text: position === "child" ? "作为子节点" : position === "before" ? "插入到上方" : "插入到下方"
    });
    this.dropPreviewEl = preview;
  }

  /** Removes the temporary magnetic drop placeholder. */
  private clearDropPreview(): void {
    this.dropPreviewEl?.remove();
    this.dropPreviewEl = null;
  }

  /**
   * 在统一编辑事务中移动节点，支持同级前后排序和改变父子关系。
   *
   * @param draggedId 被移动节点标识。
   * @param targetId 目标节点标识。
   * @param position 相对目标节点的放置位置。
   */
  private moveNode(draggedId: string, targetId: string, position: NodeDropPosition): void {
    if (!this.ensureEditable() || !this.canMoveNode(draggedId, targetId)) return;
    const requestedIds = this.selectedIds.has(draggedId) && this.selectedIds.size > 1
      ? new Set(this.selectedIds)
      : new Set([draggedId]);
    const index = this.currentNodeTreeIndex();
    const draggedIds = index.nodes
      .filter((node) => requestedIds.has(node.id) && !indexedHasAnyAncestor(index, node.id, requestedIds))
      .map((node) => node.id);
    if (!draggedIds.length) return;
    const historySnapshot = this.currentDocumentSnapshotJson();
    this.invalidateDocumentSnapshotJson();
    this.markNodeTreeIndexStale();
    const moveOrder = position === "after" ? [...draggedIds].reverse() : draggedIds;
    let changed = false;
    for (let moveIndex = 0; moveIndex < moveOrder.length; moveIndex += 1) {
      const id = moveOrder[moveIndex]!;
      changed = moveNodeRelative(
        this.document.root,
        id,
        targetId,
        position,
        moveIndex === 0 ? index : undefined
      ) || changed;
    }
    if (!changed) return;
    this.history.captureSnapshot(historySnapshot);
    this.selectedId = draggedId;
    this.selectedIds.clear();
    for (const id of requestedIds) this.selectedIds.add(id);
    this.notifyDocumentChange();
    this.markSaving();
    this.requestMindMapLayoutAnimation();
    this.render();
  }

  /**
   * 替换document，并保持模型、界面和持久化状态的一致性。
   *
   * @param document 要处理的思维导图文档。
   */
  private replaceDocument(document: MindMapDocument): void {
    if (!this.ensureEditable()) return;
    this.captureHistorySnapshot();
    this.document = cloneDocument(document);
    this.selectedId = this.document.root.id;
    this.notifyDocumentChange();
    this.markSaving();
    this.render();
    window.setTimeout(() => this.fitToView(), 20);
  }

  /** 允许文章和通读模式应用已确认的外部编辑，但尊重用户显式保存的文档只读锁。 */
  private ensureExternalEditAllowed(): boolean {
    if (this.document.view?.readOnly !== true) return true;
    new Notice("当前导图已锁定为只读，请先解除锁定再应用变更");
    return false;
  }

  /** 用外部确认的完整文档替换当前状态，并统一接入撤销、保存、渲染和聚焦。 */
  private replaceDocumentFromExternalEdit(document: MindMapDocument, focusNodeId: string): void {
    this.captureHistorySnapshot();
    this.document = cloneDocument(document);
    this.selectedId = this.nodeById(focusNodeId)?.id ?? this.document.root.id;
    this.selectedIds.clear();
    this.selectedIds.add(this.selectedId);
    this.notifyDocumentChange();
    this.markSaving();
    this.render();
    window.setTimeout(() => this.focusNodeById(this.selectedId), 20);
  }

  /**
   * 提交行内文字时保留现有 DOM，仅在节点被删除时回退到完整重绘。
   *
   * @param nodeId 正在编辑的节点标识。
   * @param action 写回文字内容块的同步修改。
   */
  private mutateInlineText(nodeId: string, action: () => void): void {
    if (!this.ensureEditable()) return;
    this.captureHistorySnapshot();
    action();
    this.notifyDocumentChange("content");
    this.markSaving();
    if (!this.nodeById(nodeId)) {
      this.render();
      return;
    }
    this.refreshAfterInlineTextCommit(nodeId);
  }

  /**
   * 在不销毁当前编辑节点的情况下刷新文字提交后的轻量状态和布局。
   *
   * @param nodeId 已提交文字的节点标识。
   */
  private refreshAfterInlineTextCommit(nodeId: string): void {
    if (this.currentMode === "mindmap") {
      const node = this.nodeById(nodeId);
      const nodeEl = this.mindMapNodeElements.get(nodeId);
      if (node && nodeEl) nodeEl.toggleClass("is-search-match", Boolean(this.searchQuery && nodeSearchText(node).includes(this.searchQuery)));
      this.scheduleMeasuredMindMapLayout();
      return;
    }
    this.applySelectionClasses();
    if (nodeId === this.document.root.id) this.renderNavigation();
    if (this.currentMode === "article") this.updateArticleMiniMapActiveMarker();
  }

  /**
   * 只替换导图中的一个节点 DOM，并把真实尺寸变化交给统一测量布局处理。
   *
   * @param nodeId 需要刷新的节点标识。
   */
  private refreshMindMapNode(nodeId: string): void {
    if (this.currentMode !== "mindmap") return;
    const position = this.layout.byId.get(nodeId);
    if (!position) {
      this.render();
      return;
    }
    const existing = this.mindMapNodeElements.get(nodeId);
    if (existing) {
      this.resizeObserver?.unobserve(existing);
      existing.remove();
      this.mindMapNodeElements.delete(nodeId);
    }
    const appearance = this.getAppearance();
    const branchColorMap = appearance.colorfulBranches
      ? buildBranchColorMap(this.document.root, appearance.branchColors)
      : new Map<string, string>();
    this.renderMindMapNode(position, appearance, branchColorMap);
    this.scheduleMeasuredMindMapLayout();
  }

  /**
   * 保存当前页面的主题、阅读样式和其他展示配置。
   * 只读状态只锁定正文与结构编辑，不阻止这些展示设置写回当前文件。
   *
   * @param action 需要应用到当前文档的展示设置修改。
   */
  private mutatePresentation(action: () => void): void {
    const location = this.currentMode === "mindmap" ? null : this.captureCurrentLocation(this.currentMode);
    if (location) this.rememberLocation(location, true);
    const previousNumberingMode = this.document.root.articleNumberingMode;
    const previousNumberingLevel = this.document.root.articleNumberingLevel;
    this.captureHistorySnapshot();
    action();
    const articleContextImpact: ArticleContextChangeImpact =
      previousNumberingMode !== this.document.root.articleNumberingMode
      || previousNumberingLevel !== this.document.root.articleNumberingLevel
        ? "structure"
        : "none";
    this.notifyDocumentChange(articleContextImpact);
    this.markSaving();
    this.render();
    if (location) this.restoreReadingLocation(this.currentMode, location);
  }

  /** Runs one mutation that cannot affect article titles, numbering, or family topology. */
  private mutateWithoutArticleContext(action: () => void, restoreLocation?: ReadingLocation | null): void {
    this.mutate(action, restoreLocation, "none");
  }

  /** Runs one mutation that can change article text but not article topology or numbering settings. */
  private mutateArticleContent(action: () => void, restoreLocation?: ReadingLocation | null): void {
    this.mutate(action, restoreLocation, "content");
  }

  /**
   * 所有用户可撤销写操作的统一入口。调用前克隆当前文档写入撤销栈，执行修改并重渲染，再按影响级别通知视图保存和刷新文章上下文。
   *
   * @param action 需要在当前文档上执行的同步修改。
   * @param restoreLocation 非导图模式下修改完成后需要恢复的语义阅读位置。
   * @param articleContextImpact 当前修改对跨文件文章上下文的影响级别；未指定时按结构变化处理。
   * @remarks 这是关键流程函数；修改时应同步检查撤销保存链路、文章上下文分级、数据兼容以及对应自动测试。
   */
  private mutate(
    action: () => void,
    restoreLocation?: ReadingLocation | null,
    articleContextImpact: ArticleContextChangeImpact = "structure"
  ): void {
    if (!this.ensureEditable()) return;
    // 显式传入 null 表示“不动阅读位置”：不记忆也不恢复，重渲染后视口由浏览器保持。
    // 未传（undefined）时才按当前模式捕获语义位置。
    const location = restoreLocation !== undefined
      ? restoreLocation
      : (this.currentMode === "mindmap" ? null : this.captureCurrentLocation(this.currentMode));
    if (location) this.rememberLocation(location, true);
    this.captureHistorySnapshot();
    action();
    this.markNodeTreeIndexStale();
    this.notifyDocumentChange(articleContextImpact);
    this.markSaving();
    this.render();
    if (location) this.restoreReadingLocation(this.currentMode, location);
  }

  /**
   * 撤销相关数据，并保持模型、界面和持久化状态的一致性。
   */
  private undo(): void {
    if (!this.ensureEditable()) return;
    const previousSnapshot = this.history.undoSnapshot(this.currentDocumentSnapshotJson());
    if (!previousSnapshot) return;
    this.document = this.history.restoreSnapshot(previousSnapshot);
    this.documentSnapshotJson = previousSnapshot;
    this.selectedId = this.document.root.id;
    this.notifyDocumentChange();
    this.markSaving();
    this.render();
  }

  /**
   * 重做相关数据，并保持模型、界面和持久化状态的一致性。
   */
  private redo(): void {
    if (!this.ensureEditable()) return;
    const nextSnapshot = this.history.redoSnapshot(this.currentDocumentSnapshotJson());
    if (!nextSnapshot) return;
    this.document = this.history.restoreSnapshot(nextSnapshot);
    this.documentSnapshotJson = nextSnapshot;
    this.selectedId = this.document.root.id;
    this.notifyDocumentChange();
    this.markSaving();
    this.render();
  }

  /**
   * 执行“fit to view”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   */
  private fitToView(animated = true): void {
    this.viewportController.fitToView(this.layout, animated);
  }

  /**
   * 从文档视图状态恢复导图缩放与平移。没有已保存状态时，只在导图当前可见且启用自动适应时执行一次自适应；
   * 若首次打开就是文章或通读模式，则把自适应延迟到第一次进入导图模式，避免在隐藏画布上计算出错误缩放。
   *
   * @param delay 应用已保存变换或自动适应前的延迟毫秒数。
   */
  private initializeMindMapViewport(delay: number): void {
    const semanticTarget = this.resolveStoredLocation();
    if (this.currentMode === "mindmap" && semanticTarget?.filePath === this.options.currentFilePath) {
      this.mindMapViewportInitialized = true;
      window.setTimeout(() => this.centerNode(semanticTarget.nodeId), delay);
      return;
    }
    const saved = this.document.view;
    const hasSavedViewport = typeof saved?.zoom === "number"
      || typeof saved?.panX === "number"
      || typeof saved?.panY === "number";
    this.zoom = typeof saved?.zoom === "number" ? this.clampZoom(saved.zoom) : 1;
    this.panX = typeof saved?.panX === "number" ? saved.panX : 0;
    this.panY = typeof saved?.panY === "number" ? saved.panY : 0;
    this.mindMapViewportInitialized = hasSavedViewport || !this.options.autoFitOnOpen;
    if (hasSavedViewport || !this.options.autoFitOnOpen) {
      window.setTimeout(() => this.applyTransform(), delay);
    } else if (this.currentMode === "mindmap") {
      window.setTimeout(() => this.fitToView(), delay);
    }
  }

  /**
   * 把当前导图缩放和平移写回文档视图状态。该方法在离开导图模式和序列化文档前调用，
   * 因此文章、大纲和通读模式重渲染不会把用户视口恢复为默认自适应大小。
   */
  private persistMindMapViewportState(): void {
    if (!this.mindMapViewportInitialized) return;
    const current = this.document.view;
    if (current?.zoom === this.zoom && current.panX === this.panX && current.panY === this.panY) return;
    this.document.view = {
      ...(current ?? {}),
      zoom: this.zoom,
      panX: this.panX,
      panY: this.panY
    };
    this.invalidateDocumentSnapshotJson();
  }

  /**
   * 更新并应用zoom，并保持模型、界面和持久化状态的一致性。
   *
   * @param value 待校验、转换或比较的输入值。
   */
  private setZoom(value: number): void {
    this.viewportController.setZoom(value);
  }

  /**
   * 解析工具栏中的缩放百分比输入，并将有效值应用到画布。
   */
  private applyZoomInput(): void {
    this.viewportController.applyZoomInput();
  }

  /**
   * 记录当前双指手势的初始中心点、间距和画布位置。
   */
  private beginTwoFingerGesture(): void {
    this.viewportController.beginTwoFingerGesture();
  }

  /**
   * 按设置将双指手势解释为缩放或画布平移。
   */
  private updateTwoFingerGesture(): void {
    this.viewportController.updateTwoFingerGesture(this.options.twoFingerGestureAction);
  }

  /**
   * 执行“clamp zoom”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   *
   * @param value 待校验、转换或比较的输入值。
   * @returns 计算得到的数值结果。
   */
  private clampZoom(value: number): number {
    return this.viewportController.clampZoom(value);
  }

  /**
   * 执行“navigate selection”相关的内部逻辑。该函数封装单一职责，供所属模块或类的上层流程复用。
   *
   * @param direction 该参数用于 navigate selection 流程中的输入或控制。
   */
  private navigateSelection(direction: "parent" | "child" | "previous" | "next"): void {
    const selected = this.selectedNode() ?? this.document.root;
    let target: MindMapNode | null = null;
    if (direction === "parent") target = this.parentNodeById(selected.id);
    if (direction === "child") target = selected.children[0] ?? null;
    if (direction === "previous" || direction === "next") {
      const parent = this.parentNodeById(selected.id);
      if (parent) {
        const index = parent.children.findIndex((child) => child.id === selected.id);
        const offset = direction === "previous" ? -1 : 1;
        target = parent.children[index + offset] ?? null;
      }
    }
    if (target) {
      this.selectNode(target.id);
      this.centerNode(target.id);
    }
  }

  /**
   * 处理只读模式允许的键盘导航、缩放和复制操作。
   * 文本选择存在时保留浏览器原生复制；其余只读快捷键只改变视图状态，不修改文档。
   *
   * @param event 触发当前交互的键盘事件。
   * @param mod 当前事件是否按下 Ctrl/Cmd。
   * @param key 已规范化为小写的按键名称。
   */
  private handleReadOnlyKeydown(event: KeyboardEvent, mod: boolean, key: string): void {
    if (mod && key === "c") {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.toString()) return;
      event.preventDefault();
      void this.copySelectedBranch();
      return;
    }

    switch (key) {
      case "arrowleft":
        event.preventDefault();
        this.navigateSelection("parent");
        return;
      case "arrowright":
        event.preventDefault();
        this.navigateSelection("child");
        return;
      case "arrowup":
        event.preventDefault();
        this.navigateSelection("previous");
        return;
      case "arrowdown":
        event.preventDefault();
        this.navigateSelection("next");
        return;
      case "+":
      case "=":
        event.preventDefault();
        this.setZoom(this.zoom * 1.15);
        return;
      case "-":
        event.preventDefault();
        this.setZoom(this.zoom / 1.15);
        return;
      case "0":
        if (!mod) return;
        event.preventDefault();
        this.fitToView();
        return;
      case " ":
        event.preventDefault();
        this.toggleCollapse();
        return;
      default:
        return;
    }
  }

  /** Whether this view's focus and mode permit article-structure insertion. */
  canRunArticleStructureShortcut(active: Element | null = document.activeElement): boolean {
    if (this.currentMode !== "article" || this.readOnly || !(active instanceof HTMLElement)) return false;
    if (!this.rootEl.contains(active) || active.closest("input, textarea, select, .modal-container")) return false;
    if (active.closest('[contenteditable="true"]:not([data-mms-inline-editable="true"])')) return false;
    if (this.inlineEditingId && !active.closest('[data-mms-inline-editable="true"]')) return false;
    return true;
  }

  /** Save any current inline edit and create the requested article structure node. */
  createArticleNodeFromShortcut(kind: "sibling" | "child", eventTarget?: EventTarget | null): boolean {
    if (this.currentMode !== "article" || this.readOnly || !this.ensureEditable()) return false;
    const active = eventTarget instanceof HTMLElement ? eventTarget : document.activeElement;
    if (!this.canRunArticleStructureShortcut(active)) return false;
    const target = active instanceof HTMLElement ? active : null;
    const liveInline = target?.closest<HTMLElement>('[data-mms-inline-editable="true"]');
    const sourceId = this.inlineEditingId ?? liveInline?.closest<HTMLElement>("[data-node-id]")?.dataset.nodeId ?? this.selectedId;
    const inlineEditor = liveInline?.contentEditable === "true"
      ? liveInline
      : this.rootEl.querySelector<HTMLElement>('[data-mms-inline-editable="true"][contenteditable="true"]');
    this.callbacks.onDebugLog("editor", "article-structure-shortcut", {
      kind, sourceId, hasInlineEditor: Boolean(inlineEditor), mode: this.currentMode
    });
    if (inlineEditor) {
      delete inlineEditor.dataset.mmsProtectInitialFocus;
      inlineEditor.blur();
    }
    if (sourceId && this.nodeById(sourceId)) this.selectNode(sourceId);
    if (kind === "sibling") this.addSibling();
    else this.addChild();
    return true;
  }

  /** Process Ctrl/Cmd+Enter and Ctrl/Cmd+Tab, including tracked physical modifiers. */
  handleArticleStructureShortcut(event: KeyboardEvent, modifierHeld = false): boolean {
    if (this.currentMode !== "article" || this.readOnly || event.isComposing || event.shiftKey || event.altKey) return false;
    const kind = event.key === "Enter" || event.code === "NumpadEnter" ? "sibling" : event.key === "Tab" ? "child" : null;
    if (!kind || !(event.ctrlKey || event.metaKey || modifierHeld) || !this.canRunArticleStructureShortcut(event.target as Element)) return false;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    if (event.repeat) return true;
    return this.createArticleNodeFromShortcut(kind, event.target);
  }

  /** Wait for the article's paged DOM to contain the new node before editing. */
  private focusCreatedStructureNode(nodeId: string): void {
    let attempts = 0;
    const run = (): void => {
      if (!this.nodeById(nodeId) || this.selectedId !== nodeId) return;
      if (this.currentMode === "article") {
        const controller = this.articleRenderController;
        if (controller && !controller.containsNode(nodeId)) controller.ensureNode(nodeId);
        const nodeEl = this.articleEl.querySelector(`[data-node-id="${CSS.escape(nodeId)}"]`);
        if (!nodeEl && attempts++ < 15) {
          window.setTimeout(run, 90);
          return;
        }
        if (!nodeEl) {
          // 文章窗口始终没渲染出新节点（例如文章上下文尚未就绪），放弃聚焦并清掉标记，
          // 避免它被之后某次无关的文章渲染消费，把视口拉到这个旧节点。
          this.pendingStructureFocusNodeId = null;
          this.callbacks.onDebugLog("editor", "article-structure-focus-missing", { nodeId, attempts });
          return;
        }
      }
      this.bringNodeIntoView(nodeId);
      this.beginInlineEdit(nodeId, undefined, true);
    };
    window.requestAnimationFrame(run);
  }

  /**
   * 处理keydown，并保持模型、界面和持久化状态的一致性。
   *
   * @param event 触发当前交互的浏览器或 Obsidian 事件。
   */
  private handleKeydown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    const findKey = key === "f" || event.code === "KeyF";

    // Ctrl/Cmd+F 打开当前父子导图族；Ctrl/Cmd+Alt+F 继续兼容旧版本，配置的全局搜索快捷键由插件窗口捕获层优先处理。
    // 搜索快捷键必须先于可编辑元素过滤处理，否则在正文、标题或节点编辑时会被忽略。
    if (mod && findKey && !event.shiftKey) {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      this.openSearch();
      return;
    }

    if (this.pendingArticleClickMove && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.cancelArticleClickMove();
      return;
    }

    if (this.shortcutMatches(event, this.options.screenshotRecognizeShortcut)) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void this.captureScreenshot(true);
      return;
    }

    if (this.shortcutMatches(event, this.options.screenshotShortcut)) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void this.captureScreenshot(false);
      return;
    }

    // Route to the shared article shortcut entry. A window-capture handler in
    // the plugin also calls this method before Obsidian can change tabs.
    if (this.handleArticleStructureShortcut(event)) return;

    // Inline title/body editors own unmodified Enter, Escape and formatting keys. Keep
    // other structural shortcuts disabled for the whole editing lifecycle even if a
    // blur changes contenteditable before the original event finishes bubbling.
    // The screenshot shortcut is intentionally handled above so editing text
    // does not make the configured capture command unavailable.
    if (this.inlineEditingId !== null) return;
    if (target.closest("input, textarea, select, [contenteditable='true']")) return;

    if (this.currentMode === "article" && this.activeReadingRestore
      && ["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "].includes(event.key)) {
      this.cancelReadingLocationRestore();
    }

    if (mod && key === "a") {
      event.preventDefault();
      event.stopPropagation();
      this.selectAllNodesExceptRoot();
      return;
    }

    if (mod && key === "s") {
      event.preventDefault();
      this.notifyDocumentChange("none");
      this.markSaving();
      return;
    }
    if (this.currentMode === "article" && event.key === "Escape" && this.options.articleNavigation?.parentPath) {
      event.preventDefault();
      const navigation = this.options.articleNavigation;
      void this.navigateWithTransition(
        () => this.callbacks.onOpenArticleDirectory(navigation.parentPath!, navigation.parentNodeId),
        "正在返回目录…",
        "正在保存当前位置并加载主导图目录"
      );
      return;
    }
    if (this.readOnly) {
      this.handleReadOnlyKeydown(event, mod, key);
      return;
    }
    if (mod && key === "d") {
      event.preventDefault();
      this.duplicateSelected();
      return;
    }
    if (mod && key === "c") {
      event.preventDefault();
      void this.copySelectedBranch();
      return;
    }
    if (mod && key === "x") {
      event.preventDefault();
      void this.copySelectedBranch().then((copied) => { if (copied) this.deleteSelected(); });
      return;
    }
    if (mod && key === "z" && !event.shiftKey) {
      event.preventDefault();
      this.undo();
      return;
    }
    if ((mod && key === "y") || (mod && event.shiftKey && key === "z")) {
      event.preventDefault();
      this.redo();
      return;
    }

    switch (event.key) {
      case "Tab":
        event.preventDefault();
        this.addChild();
        break;
      case "Enter":
        event.preventDefault();
        this.addSibling();
        break;
      case "Delete":
      case "Backspace":
        event.preventDefault();
        this.deleteSelected();
        break;
      case "F2":
        event.preventDefault();
        this.editSelected();
        break;
      case " ":
        event.preventDefault();
        if (this.selectedNode()) this.beginInlineEdit(this.selectedId);
        break;
      case "ArrowLeft":
        event.preventDefault();
        this.navigateSelection("parent");
        break;
      case "ArrowRight":
        event.preventDefault();
        this.navigateSelection("child");
        break;
      case "ArrowUp":
        event.preventDefault();
        this.navigateSelection("previous");
        break;
      case "ArrowDown":
        event.preventDefault();
        this.navigateSelection("next");
        break;
      case "+":
      case "=":
        event.preventDefault();
        this.setZoom(this.zoom * 1.15);
        break;
      case "-":
        event.preventDefault();
        this.setZoom(this.zoom / 1.15);
        break;
      case "0":
        if (mod) {
          event.preventDefault();
          this.fitToView();
        }
        break;
      default:
        break;
    }
  }
}