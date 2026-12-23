/**
 * @file outline-renderer.ts
 * @description 大纲模式的递归 DOM 渲染器。
 */

import { App } from "obsidian";
import {
  nodeContentBlocks,
  nodePlainText,
  type MindMapDocument,
  type MindMapNode,
  type MindMapTextContentBlock
} from "../core/model";
import { articleNumberLabel } from "../article/modes";
import type { MindMapEditorCallbacks } from "./editor-types";
import { renderInlineMarkdown, renderRichTextRuns } from "./rich-text-dom";
import { loadImageWithFallback } from "./image-failure-view";
import { renderFileCard } from "./file-block-view";

/** 大纲渲染所需的编辑器回调边界。 */
export interface OutlineRendererOptions {
  app: App;
  document: MindMapDocument;
  selectedId: string;
  readOnly: boolean;
  selectNode: (id: string) => void;
  makeInlineEditable: (element: HTMLElement, node: MindMapNode, placeholder: string) => void;
  addInlineNodeActions: (container: HTMLElement, node: MindMapNode) => void;
  mutate: (action: () => void) => void;
  editSelected: () => void;
  openAiContextMenu: (event: MouseEvent, nodeId: string, blockId?: string) => void;
  openImageContextMenu: (event: MouseEvent, nodeId: string, blockId: string) => void;
  openImagePreview: (nodeId: string, blockId: string) => void;
  openMindMap: (path: string) => void | Promise<void>;
  openFileAsset: (path: string) => Promise<void>;
  resolveImage: MindMapEditorCallbacks["resolveImage"];
  imageHostPriorityIds: string[];
  renderCode: MindMapEditorCallbacks["onRenderCode"];
}

/**
 * 将同一份节点树渲染为可编辑大纲。
 */
export function renderOutlineMode(container: HTMLElement, options: OutlineRendererOptions): void {
  container.empty();
  const page = container.createDiv({ cls: "mms-outline-page" });
  const root = options.document.root;
  page.dataset.nodeId = root.id;
  const titleRow = page.createDiv({ cls: `mms-outline-row is-root${options.selectedId === root.id ? " is-selected" : ""}` });
  titleRow.dataset.nodeId = root.id;
  const title = titleRow.createDiv({ cls: "mms-outline-title is-root-title" });
  const rootTextBlock = nodeContentBlocks(root).find((block): block is MindMapTextContentBlock => block.type === "text");
  renderRichTextRuns(title, rootTextBlock?.richText, rootTextBlock?.text ?? options.document.title);
  options.makeInlineEditable(title, root, "导图标题");
  options.addInlineNodeActions(titleRow, root);
  titleRow.addEventListener("click", () => options.selectNode(root.id));
  titleRow.addEventListener("contextmenu", (event) => { event.preventDefault(); event.stopPropagation(); options.selectNode(root.id); options.openAiContextMenu(event, root.id); });
  renderOutlineContent(page, root, 0, options);

  const list = page.createDiv({ cls: "mms-outline-list" });
  /** 渲染单个大纲行（不含子节点）；由下方显式栈驱动，深链文档不会递归溢出。 */
  const renderOutlineRow = (node: MindMapNode, depth: number): void => {
    const item = list.createDiv({ cls: `mms-outline-item depth-${Math.min(depth, 8)}` });
    item.dataset.nodeId = node.id;
    item.style.setProperty("--mms-outline-depth", String(depth));
    const firstTextBlock = nodeContentBlocks(node).find((block): block is MindMapTextContentBlock => block.type === "text");
    const contentOnly = !firstTextBlock?.text.trim() && !node.submap
      && Boolean(node.table || node.code || node.note || nodeContentBlocks(node).some((block) => block.type === "image" || block.type === "file"));
    item.toggleClass("is-content-only", contentOnly);
    const row = item.createDiv({ cls: `mms-outline-row${options.selectedId === node.id ? " is-selected" : ""}` });
    row.dataset.nodeId = node.id;
    row.createSpan({ cls: "mms-outline-bullet", text: node.children.length || node.submap ? "◆" : "•" });
    const label = nodePlainText(node)
      || (node.submap?.title ?? (nodeContentBlocks(node).some((block) => block.type === "file") ? "文件节点" : "图片节点"));
    if (node.submap) {
      const link = row.createEl("a", {
        cls: "mms-outline-title mms-submap-text-link",
        href: node.submap.path,
        attr: { title: `打开子导图：${node.submap.title ?? node.submap.path}` }
      });
      renderRichTextRuns(link, firstTextBlock?.richText, firstTextBlock?.text ?? label);
      link.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        options.selectNode(node.id);
        void options.openMindMap(node.submap!.path);
      });
    } else {
      const text = row.createDiv({ cls: "mms-outline-title" });
      renderRichTextRuns(text, firstTextBlock?.richText, firstTextBlock?.text ?? label);
      options.makeInlineEditable(text, node, "节点文字");
    }
    if (node.articleNumberingMode === "manual") {
      row.createSpan({ cls: "mms-outline-badge", text: `文章层级 ${node.articleNumberingLevel ?? 1} · ${articleNumberLabel(node.articleNumberingLevel ?? 1, 1)}` });
    } else if (node.articleNumberingMode === "none") {
      row.createSpan({ cls: "mms-outline-badge", text: "文章不编号" });
    }
    options.addInlineNodeActions(row, node);
    row.addEventListener("click", () => options.selectNode(node.id));
    row.addEventListener("contextmenu", (event) => { event.preventDefault(); event.stopPropagation(); options.selectNode(node.id); options.openAiContextMenu(event, node.id); });
    row.addEventListener("dblclick", () => {
      options.selectNode(node.id);
      if (node.submap) void options.openMindMap(node.submap.path);
      else if (!options.readOnly) options.editSelected();
    });
    renderOutlineContent(item, node, depth, options);
  };
  // 前序遍历：逆序入栈保证出栈顺序为父先于子、同级从左到右，DOM 顺序与递归版一致。
  const stack: Array<{ node: MindMapNode; depth: number }> = [];
  for (let index = root.children.length - 1; index >= 0; index -= 1) {
    stack.push({ node: root.children[index]!, depth: 1 });
  }
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    renderOutlineRow(node, depth);
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      stack.push({ node: node.children[index]!, depth: depth + 1 });
    }
  }
}

/** 渲染节点主标题以外的文字、图片、表格、代码、附件文件和备注内容。 */
function renderOutlineContent(container: HTMLElement, node: MindMapNode, depth: number, options: OutlineRendererOptions): void {
  const blocks = nodeContentBlocks(node);
  const additionalText = blocks.filter((block): block is MindMapTextContentBlock => block.type === "text").slice(1);
  const images = blocks.filter((block) => block.type === "image");
  const files = blocks.filter((block) => block.type === "file");
  if (!additionalText.length && !images.length && !files.length && !node.table && !node.code && !node.note) return;

  const content = container.createDiv({ cls: "mms-outline-content" });
  content.style.setProperty("--mms-outline-content-depth", String(depth));
  content.addEventListener("click", (event) => {
    event.stopPropagation();
    options.selectNode(node.id);
  });
  content.addEventListener("dblclick", (event) => {
    event.stopPropagation();
    options.selectNode(node.id);
    if (!options.readOnly) options.editSelected();
  });
  for (const block of additionalText) {
    const paragraph = content.createDiv({ cls: "mms-outline-text-block" });
    paragraph.dataset.blockId = block.id;
    renderRichTextRuns(paragraph, block.richText, block.text);
  }
  let inlineImageRow: HTMLElement | null = null;
  for (const block of images) {
    const inline = block.layout === "inline";
    if (inline && !inlineImageRow) inlineImageRow = content.createDiv({ cls: "mms-outline-image-row" });
    if (!inline) inlineImageRow = null;
    const figure = (inline ? inlineImageRow! : content).createEl("figure", { cls: `mms-outline-image image-align-${block.align ?? "center"} image-layout-${block.layout ?? "block"}` });
    figure.dataset.blockId = block.id;
    let activeResolved: string | null = null;
    const image = figure.createEl("img", { attr: { alt: block.alt ?? "图片", loading: "lazy" } });
    if (block.width) image.style.width = `${block.width}px`;
    if (block.height) image.style.height = `${block.height}px`;
    loadImageWithFallback(
      image,
      figure,
      block,
      options.imageHostPriorityIds,
      options.resolveImage,
      (_source, resolved) => { activeResolved = resolved; }
    );
    image.addEventListener("click", () => {
      if (!activeResolved) return;
      options.openImagePreview(node.id, block.id);
    });
    figure.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      options.selectNode(node.id);
      options.openImageContextMenu(event, node.id, block.id);
    });
    if (block.alt) figure.createEl("figcaption", { text: block.alt });
  }
  for (const block of files) {
    const wrap = content.createDiv({ cls: "mms-outline-file" });
    renderFileCard(wrap, block, {
      cls: "is-outline",
      onOpen: () => void options.openFileAsset(block.source),
      onContextMenu: (event) => {
        options.selectNode(node.id);
        options.openAiContextMenu(event, node.id, block.id);
      }
    });
  }
  if (node.table) {
    const tableWrap = content.createDiv({ cls: "mms-outline-table-wrap" });
    const table = tableWrap.createEl("table", { cls: "mms-outline-table" });
    if (node.table.columnWidths?.length) {
      table.addClass("has-custom-column-widths");
      const colgroup = table.createEl("colgroup");
      node.table.headers.forEach((_, index) => {
        const column = colgroup.createEl("col");
        column.style.width = `${node.table?.columnWidths?.[index] ?? 160}px`;
      });
      table.style.width = `${node.table.columnWidths.reduce((sum, width) => sum + width, 0)}px`;
    }
    const heading = table.createEl("thead").createEl("tr");
    node.table.headers.forEach((header, index) => {
      const cell = heading.createEl("th");
      renderInlineMarkdown(cell, header);
      cell.style.textAlign = node.table?.alignments?.[index] ?? "left";
    });
    const body = table.createEl("tbody");
    node.table.rows.forEach((row) => {
      const rowElement = body.createEl("tr");
      node.table!.headers.forEach((_, index) => {
        const cell = rowElement.createEl("td");
        renderInlineMarkdown(cell, row[index] ?? "");
        cell.style.textAlign = node.table?.alignments?.[index] ?? "left";
      });
    });
  }
  if (node.code) {
    const code = content.createDiv({ cls: "mms-outline-code markdown-rendered" });
    void options.renderCode(node.code, code);
  }
  if (node.note) content.createDiv({ cls: "mms-outline-note", text: node.note });
}
