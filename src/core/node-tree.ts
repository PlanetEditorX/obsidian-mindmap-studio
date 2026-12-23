/**
 * @file node-tree.ts
 * @description 思维导图节点树的遍历、查找、删除与相对移动操作。
 */

import type { MindMapNode } from "./model";

/** 可用于节点拖放的目标位置。 */
export type NodeDropPosition = "before" | "child" | "after";

/** Read-only node lookup tables rebuilt after structural tree changes. */
export interface NodeTreeIndex {
  root: MindMapNode;
  nodes: readonly MindMapNode[];
  byId: ReadonlyMap<string, MindMapNode>;
  parentById: ReadonlyMap<string, MindMapNode | null>;
  hasCollapsibleNodes: boolean;
}

/**
 * Builds one depth-first snapshot for repeated node, parent and traversal lookups.
 * The index stores live node references, so callers must rebuild it after changing
 * parent/child relationships; content-only edits do not invalidate the snapshot.
 */
export function buildNodeTreeIndex(root: MindMapNode): NodeTreeIndex {
  const nodes: MindMapNode[] = [];
  const byId = new Map<string, MindMapNode>();
  const parentById = new Map<string, MindMapNode | null>();
  let hasCollapsibleNodes = false;
  const stack: Array<{ node: MindMapNode; parent: MindMapNode | null }> = [{ node: root, parent: null }];
  while (stack.length) {
    const current = stack.pop()!;
    const { node, parent } = current;
    nodes.push(node);
    byId.set(node.id, node);
    parentById.set(node.id, parent);
    if (node !== root && node.children.length > 0) hasCollapsibleNodes = true;
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      stack.push({ node: node.children[index]!, parent: node });
    }
  }
  return { root, nodes, byId, parentById, hasCollapsibleNodes };
}

/** Returns the ancestor path from root through the direct parent using an existing index. */
export function indexedAncestors(index: NodeTreeIndex, id: string): MindMapNode[] {
  if (!index.byId.has(id)) return [];
  const reversed: MindMapNode[] = [];
  let parent = index.parentById.get(id) ?? null;
  while (parent) {
    reversed.push(parent);
    parent = index.parentById.get(parent.id) ?? null;
  }
  reversed.reverse();
  return reversed;
}

/** Returns whether the indexed node is nested anywhere below the supplied ancestor ID. */
export function indexedHasAncestor(index: NodeTreeIndex, id: string, ancestorId: string): boolean {
  if (!index.byId.has(id)) return false;
  let parent = index.parentById.get(id) ?? null;
  while (parent) {
    if (parent.id === ancestorId) return true;
    parent = index.parentById.get(parent.id) ?? null;
  }
  return false;
}

/** Returns whether any ancestor of the indexed node belongs to the supplied ID set. */
export function indexedHasAnyAncestor(index: NodeTreeIndex, id: string, ancestorIds: ReadonlySet<string>): boolean {
  if (!index.byId.has(id) || ancestorIds.size === 0) return false;
  let parent = index.parentById.get(id) ?? null;
  while (parent) {
    if (ancestorIds.has(parent.id)) return true;
    parent = index.parentById.get(parent.id) ?? null;
  }
  return false;
}

/**
 * 深度优先遍历节点树，并提供每个节点的父节点。
 *
 * 使用显式栈而非递归：极深的节点链在递归写法下会触发
 * `RangeError: Maximum call stack size exceeded`，显式栈让遍历成本与节点深度解耦。
 * 入栈顺序按子节点逆序，出栈后仍是父节点先于子节点、同级从左到右的稳定前序遍历。
 *
 * 访问器返回 `true` 时立即终止遍历，供查找与存在性判断短路，避免为一次命中走完整棵树。
 */
export function walkNodes(root: MindMapNode, visitor: (node: MindMapNode, parent: MindMapNode | null) => boolean | void): void {
  const stack: Array<{ node: MindMapNode; parent: MindMapNode | null }> = [{ node: root, parent: null }];
  while (stack.length) {
    const { node, parent } = stack.pop()!;
    if (visitor(node, parent) === true) return;
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      stack.push({ node: node.children[index]!, parent: node });
    }
  }
}

/** 判断节点树中是否存在满足条件的节点；命中后立即停止遍历。 */
export function someNode(root: MindMapNode, predicate: (node: MindMapNode) => boolean): boolean {
  let matched = false;
  walkNodes(root, (node) => {
    if (!predicate(node)) return false;
    matched = true;
    return true;
  });
  return matched;
}

/** 返回第一个满足条件的节点；命中后立即停止遍历，避免为一次命中物化整棵树。 */
export function findNodeWhere(root: MindMapNode, predicate: (node: MindMapNode) => boolean): MindMapNode | null {
  let result: MindMapNode | null = null;
  walkNodes(root, (node) => {
    if (!predicate(node)) return false;
    result = node;
    return true;
  });
  return result;
}

/** 判断节点树中是否全部节点都满足条件；遇到不满足的节点立即停止遍历。 */
export function everyNode(root: MindMapNode, predicate: (node: MindMapNode) => boolean): boolean {
  let allMatched = true;
  walkNodes(root, (node) => {
    if (predicate(node)) return false;
    allMatched = false;
    return true;
  });
  return allMatched;
}

/** 按深度优先顺序展平节点树。 */
export function flattenNodes(root: MindMapNode): MindMapNode[] {
  const nodes: MindMapNode[] = [];
  walkNodes(root, (node) => {
    nodes.push(node);
  });
  return nodes;
}

/** 按稳定标识查找节点；命中后立即停止遍历。 */
export function findNode(root: MindMapNode, id: string): MindMapNode | null {
  let result: MindMapNode | null = null;
  walkNodes(root, (node) => {
    if (node.id !== id) return false;
    result = node;
    return true;
  });
  return result;
}

/** 查找指定节点的直接父节点；命中后立即停止遍历。 */
export function findParent(root: MindMapNode, id: string): MindMapNode | null {
  let result: MindMapNode | null = null;
  walkNodes(root, (node, parent) => {
    if (node.id !== id) return false;
    result = parent;
    return true;
  });
  return result;
}

/** 返回从根节点到目标节点父级的祖先路径（不含目标节点自身，目标为根时返回空数组）。 */
export function findAncestors(root: MindMapNode, id: string): MindMapNode[] {
  // 显式栈 DFS：`path` 始终保存栈顶节点的祖先链，因此命中目标时可直接返回该链。
  const path: MindMapNode[] = [];
  const stack: Array<{ node: MindMapNode; childIndex: number }> = [{ node: root, childIndex: 0 }];
  while (stack.length) {
    const frame = stack[stack.length - 1]!;
    if (frame.node.id === id) return path.slice();
    if (frame.childIndex >= frame.node.children.length) {
      stack.pop();
      if (stack.length) path.pop();
      continue;
    }
    const child = frame.node.children[frame.childIndex]!;
    frame.childIndex += 1;
    path.push(frame.node);
    stack.push({ node: child, childIndex: 0 });
  }
  return [];
}

/** 判断节点树是否包含指定标识。 */
export function containsNode(root: MindMapNode, id: string): boolean {
  return findNode(root, id) !== null;
}

/** 从节点树中删除指定节点；根节点本身不会被删除。遍历使用显式栈以避免深链递归溢出。 */
export function removeNode(root: MindMapNode, id: string): boolean {
  const stack: MindMapNode[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    const matchIndex = node.children.findIndex((child) => child.id === id);
    if (matchIndex >= 0) {
      node.children.splice(matchIndex, 1);
      return true;
    }
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      stack.push(node.children[index]!);
    }
  }
  return false;
}

/**
 * 将节点移动到目标节点之前、之后或内部。
 *
 * @returns 实际发生结构变更时返回 true。
 */
export function moveNodeRelative(
  root: MindMapNode,
  draggedId: string,
  targetId: string,
  position: NodeDropPosition,
  existingIndex?: NodeTreeIndex
): boolean {
  if (draggedId === root.id || draggedId === targetId) return false;
  const index = existingIndex ?? buildNodeTreeIndex(root);
  const dragged = index.byId.get(draggedId) ?? null;
  const target = index.byId.get(targetId) ?? null;
  if (!dragged || !target || indexedHasAncestor(index, targetId, draggedId)) return false;

  const oldParent = index.parentById.get(draggedId) ?? null;
  if (!oldParent) return false;
  const oldIndex = oldParent.children.findIndex((child) => child.id === draggedId);
  if (oldIndex < 0) return false;

  if (position === "child") {
    if (oldParent.id === target.id && oldIndex === target.children.length - 1) return false;
    oldParent.children.splice(oldIndex, 1);
    target.children.push(dragged);
    target.collapsed = false;
    return true;
  }

  if (target.id === root.id) return false;
  const targetParent = index.parentById.get(targetId) ?? null;
  if (!targetParent) return false;
  const targetIndexBeforeRemoval = targetParent.children.findIndex((child) => child.id === targetId);
  if (targetIndexBeforeRemoval < 0) return false;

  let insertIndex = targetIndexBeforeRemoval + (position === "after" ? 1 : 0);
  if (oldParent.id === targetParent.id) {
    const currentDesiredIndex = position === "after" ? targetIndexBeforeRemoval + 1 : targetIndexBeforeRemoval;
    if (oldIndex === currentDesiredIndex || (position === "after" && oldIndex === targetIndexBeforeRemoval + 1)) return false;
    if (oldIndex < insertIndex) insertIndex -= 1;
  }

  oldParent.children.splice(oldIndex, 1);
  targetParent.children.splice(insertIndex, 0, dragged);
  return true;
}
