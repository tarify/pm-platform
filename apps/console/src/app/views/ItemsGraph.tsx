import { useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import type { ConsoleActions } from "../../contracts.js";
import type { ApiBrief, ApiItem, ApiMilestone } from "@pm-platform/sdk";
import { milestoneIdForItem } from "../../views/shared.js";
import { attrText } from "../../ui/attr.js";
import { rememberDialogTrigger } from "../../ui/drawer.js";
import { shortId } from "../../ui/format.js";
import { priorityLabel, statusLabel } from "../../ui/labels.js";
import { Icon } from "../../ui/react/Icon.js";
import { NavLink, itemHash } from "./links.js";
import { useMotionEnabled } from "./motion.js";
import { rise } from "./motion-ui.js";
import {
  BlockedBadge,
  Empty,
  IdTag,
  Muted,
  PriorityBadge,
  StatusBadge,
} from "./widgets.js";

/**
 * Work-item dependency graph (I034 slice 1), rebuilt as a pannable canvas.
 *
 * Scope is one milestone, so the graph answers a single question: inside this
 * milestone, what has to land before what. Nodes are layered by dependency
 * depth top-to-bottom — a node sits one row below its deepest in-scope
 * dependency, so the graph grows down the page instead of running off the
 * right edge. Every dependency that points outside the scope is still drawn as
 * a dimmed external node in a top gutter, so the delivery lineage never
 * dead-ends.
 *
 * The canvas is a real board: dragging the blank area pans it, dragging a node
 * moves that node (its edges follow), and double-clicking a node opens the same
 * reading panel the list uses. None of this writes to the server or the route;
 * node positions and the viewport offset are component-local view state and a
 * reset button puts everything back.
 *
 * Rendering is hand-written SVG for the edges plus absolutely positioned HTML
 * for the nodes, which keeps every node a real button or link: keyboard
 * reachable, focusable, named, and reusing the same `itemHash` navigation the
 * list rows use.
 */

const NODE_W = 200;
/** Tall enough for a two-line title plus the status row, never clipped. */
const NODE_H = 112;
/** Space between nodes of the same layer. */
const COL_GAP = 36;
/** Space between layers; the vertical edges travel through it. */
const ROW_GAP = 64;
const PAD = 28;
/** Room above the first row for the layer captions. */
const TOP_PAD = 52;
/** A row band starts above its nodes so the caption never overlaps them. */
const BAND_LIFT = 28;
const BAND_EXTRA = 36;

/**
 * Hard render cap. A scope larger than this is stated in the UI rather than
 * silently truncated; the list mode still shows every row.
 */
export const GRAPH_NODE_LIMIT = 80;

/** Scope value for items that carry no milestone at all. */
export const GRAPH_SCOPE_NONE = "none";

export interface GraphNode {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly priority: string;
  readonly blocked: boolean;
  readonly external: boolean;
  /** `-1` is the external gutter; in-scope layers start at `0`. */
  readonly column: number;
  readonly x: number;
  readonly y: number;
}

export interface GraphEdge {
  readonly key: string;
  /** Dependency id — the arrow starts here. */
  readonly from: string;
  /** Dependent id — the arrow ends here. */
  readonly to: string;
  readonly blocked: boolean;
  readonly active: boolean;
  readonly d: string;
}

export interface GraphLayout {
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly width: number;
  readonly height: number;
  /** Items inside the scope before the cap was applied. */
  readonly total: number;
  readonly omitted: number;
  readonly columnCount: number;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

/** Bottom port of the dependency, top port of the dependent, gentle S-curve. */
function connectionPath(from: Point, to: Point): string {
  const x1 = from.x + NODE_W / 2;
  const y1 = from.y + NODE_H;
  const x2 = to.x + NODE_W / 2;
  const y2 = to.y;
  const bend = Math.max(24, Math.abs(y2 - y1) / 2);
  return `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`;
}

/** Topological depth with a cycle guard: a back edge contributes no depth. */
function computeDepths(
  scoped: readonly ApiItem[],
  byId: ReadonlyMap<string, ApiItem>,
): ReadonlyMap<string, number> {
  const depth = new Map<string, number>();
  const marks = new Map<string, "visiting" | "done">();
  const inScope = new Set(scoped.map((item) => item.id));

  const depthOf = (id: string): number => {
    const mark = marks.get(id);
    if (mark === "done") {
      return depth.get(id) ?? 0;
    }
    if (mark === "visiting") {
      // A dependency cycle: stop descending so the walk terminates. The
      // resulting layer order stays deterministic because the traversal order
      // is.
      return 0;
    }
    marks.set(id, "visiting");
    const item = byId.get(id);
    let deepest = -1;
    if (item !== undefined) {
      for (const dependency of item.dependencies) {
        if (!inScope.has(dependency)) {
          continue;
        }
        deepest = Math.max(deepest, depthOf(dependency));
      }
    }
    marks.set(id, "done");
    const value = deepest + 1;
    depth.set(id, value);
    return value;
  };

  for (const item of scoped) {
    depthOf(item.id);
  }
  return depth;
}

/** Pure layout: scope → layered nodes, edges and canvas size. */
export function layoutGraph(
  items: readonly ApiItem[],
  scope: string,
  briefs: readonly ApiBrief[] = [],
): GraphLayout {
  const milestoneOf = (item: ApiItem): string | null =>
    briefs.length === 0
      ? item.milestoneId
      : milestoneIdForItem(item, briefs);
  const inScopeAll = items
    .filter((item) =>
      scope === GRAPH_SCOPE_NONE
        ? milestoneOf(item) === null
        : milestoneOf(item) === scope,
    )
    .sort((left, right) => left.id.localeCompare(right.id));
  const scoped = inScopeAll.slice(0, GRAPH_NODE_LIMIT);
  const omitted = inScopeAll.length - scoped.length;
  const inScope = new Set(scoped.map((item) => item.id));
  const byId = new Map(items.map((item) => [item.id, item]));

  const externalIds: string[] = [];
  const external = new Set<string>();
  for (const item of scoped) {
    for (const dependency of item.dependencies) {
      if (inScope.has(dependency) || external.has(dependency)) {
        continue;
      }
      external.add(dependency);
      externalIds.push(dependency);
    }
  }
  externalIds.sort((left, right) => left.localeCompare(right));

  const depth = computeDepths(scoped, byId);
  const layers = new Map<number, ApiItem[]>();
  for (const item of scoped) {
    const level = depth.get(item.id) ?? 0;
    const bucket = layers.get(level);
    if (bucket === undefined) {
      layers.set(level, [item]);
    } else {
      bucket.push(item);
    }
  }
  const orderedLevels = [...layers.keys()].sort((left, right) => left - right);

  // One row per dependency depth, plus the external gutter row on top. Each
  // row is centred inside the canvas, so a small layer does not hug one edge.
  const rows: { readonly column: number; readonly ids: readonly string[] }[] = [];
  if (externalIds.length > 0) {
    rows.push({ column: -1, ids: externalIds });
  }
  for (const level of orderedLevels) {
    rows.push({
      column: level,
      ids: (layers.get(level) ?? []).map((item) => item.id),
    });
  }

  const rowWidth = (count: number): number =>
    count * NODE_W + Math.max(0, count - 1) * COL_GAP;
  const width =
    PAD * 2 + Math.max(NODE_W, ...rows.map((row) => rowWidth(row.ids.length)));

  const positions = new Map<string, { x: number; y: number; column: number }>();
  rows.forEach((row, rowIndex) => {
    const total = rowWidth(row.ids.length);
    const start = (width - total) / 2;
    const y = TOP_PAD + rowIndex * (NODE_H + ROW_GAP);
    row.ids.forEach((id, index) => {
      positions.set(id, {
        x: start + index * (NODE_W + COL_GAP),
        y,
        column: row.column,
      });
    });
  });

  const nodes: GraphNode[] = [];
  for (const id of externalIds) {
    const position = positions.get(id);
    if (position === undefined) {
      continue;
    }
    const item = byId.get(id);
    nodes.push({
      id,
      title: item?.title ?? "尚未载入的工作项",
      status: item?.status ?? "unknown",
      priority: item?.priority ?? "unknown",
      blocked: item?.blocked ?? false,
      external: true,
      column: -1,
      x: position.x,
      y: position.y,
    });
  }
  for (const item of scoped) {
    const position = positions.get(item.id);
    if (position === undefined) {
      continue;
    }
    nodes.push({
      id: item.id,
      title: item.title,
      status: item.status,
      priority: item.priority,
      blocked: item.blocked,
      external: false,
      column: position.column,
      x: position.x,
      y: position.y,
    });
  }

  const edges: GraphEdge[] = [];
  for (const item of scoped) {
    const to = positions.get(item.id);
    if (to === undefined) {
      continue;
    }
    for (const dependency of item.dependencies) {
      const from = positions.get(dependency);
      if (from === undefined) {
        continue;
      }
      edges.push({
        key: `${dependency}->${item.id}`,
        from: dependency,
        to: item.id,
        blocked: item.blocked,
        active: item.status === "in_progress",
        d: connectionPath(from, to),
      });
    }
  }

  const height = Math.max(
    260,
    TOP_PAD +
      rows.length * NODE_H +
      Math.max(0, rows.length - 1) * ROW_GAP +
      PAD,
  );

  return {
    nodes,
    edges,
    width,
    height,
    total: inScopeAll.length,
    omitted,
    columnCount: orderedLevels.length,
  };
}

interface Relations {
  readonly upstream: ReadonlySet<string>;
  readonly downstream: ReadonlySet<string>;
}

/** Full transitive upstream and downstream of one node, cycles included. */
function relationsOf(
  edges: readonly GraphEdge[],
  selected: string,
): Relations {
  const upstream = new Set<string>();
  const downstream = new Set<string>();
  if (selected === "") {
    return { upstream, downstream };
  }
  const walk = (
    start: string,
    out: Set<string>,
    next: (edge: GraphEdge) => string,
    matches: (edge: GraphEdge, current: string) => boolean,
  ): void => {
    const queue: string[] = [start];
    while (queue.length > 0) {
      const current = queue.shift() ?? "";
      for (const edge of edges) {
        if (!matches(edge, current)) {
          continue;
        }
        const other = next(edge);
        if (other === start || out.has(other)) {
          continue;
        }
        out.add(other);
        queue.push(other);
      }
    }
  };
  walk(
    selected,
    upstream,
    (edge) => edge.from,
    (edge, current) => edge.to === current,
  );
  walk(
    selected,
    downstream,
    (edge) => edge.to,
    (edge, current) => edge.from === current,
  );
  return { upstream, downstream };
}

function joinClasses(entries: readonly (string | null)[]): string {
  return entries.filter((entry): entry is string => entry !== null).join(" ");
}

/** Pointer capture is an optimisation; a synthetic pointer cannot be captured. */
function capturePointer(element: Element, pointerId: number): void {
  try {
    element.setPointerCapture(pointerId);
  } catch {
    // Drag still works through bubbling when capture is unavailable.
  }
}

interface DragState {
  readonly kind: "pan" | "node";
  readonly id: string;
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly originX: number;
  readonly originY: number;
}

interface NodeOffset {
  readonly dx: number;
  readonly dy: number;
}

export function ItemsGraph({
  projectId,
  items,
  milestones,
  briefs = [],
  scope,
  onScopeChange,
  actions,
  activeId = null,
  onOpenDetail = () => {},
}: {
  projectId: string;
  items: readonly ApiItem[];
  milestones: readonly ApiMilestone[];
  briefs?: readonly ApiBrief[];
  scope: string;
  onScopeChange: (next: string) => void;
  actions: ConsoleActions;
  /** The work item whose reading panel is currently open, if any. */
  activeId?: string | null;
  /** Opens the same reading panel the list rows use. */
  onOpenDetail?: (id: string) => void;
}) {
  const [picked, setPicked] = useState("");
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [offsets, setOffsets] = useState<Readonly<Record<string, NodeOffset>>>({});
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<DragState | null>(null);
  /** Set once a node really moved, so the following click is not a toggle. */
  const draggedRef = useRef<{ readonly id: string } | null>(null);
  /**
   * The ambient edge loops are the only continuous motion in the console, so
   * they are gated here: no class, no keyframe, no running animation while the
   * system reduces motion or the tab is hidden. Highlighting still fades
   * through the stylesheet transitions, which the reduced-motion block turns
   * off as well.
   */
  const animate = useMotionEnabled();
  const layout = useMemo(
    () => layoutGraph(items, scope, briefs),
    [items, scope, briefs],
  );

  // A different scope is a different board: stale drags must not leak into it.
  useEffect(() => {
    setPan({ x: 0, y: 0 });
    setOffsets({});
    setPicked("");
  }, [scope]);

  const liveNodes = useMemo(
    () =>
      layout.nodes.map((node) => {
        const offset = offsets[node.id];
        return offset === undefined
          ? node
          : { ...node, x: node.x + offset.dx, y: node.y + offset.dy };
      }),
    [layout.nodes, offsets],
  );
  const liveById = useMemo(
    () => new Map(liveNodes.map((node) => [node.id, node])),
    [liveNodes],
  );
  const edgePaths = useMemo(
    () =>
      layout.edges.map((edge) => {
        const from = liveById.get(edge.from);
        const to = liveById.get(edge.to);
        return {
          edge,
          d: from === undefined || to === undefined ? edge.d : connectionPath(from, to),
        };
      }),
    [layout.edges, liveById],
  );
  /** In/out edge counts per node, so a card states how connected it is. */
  const degree = useMemo(() => {
    const map = new Map<string, { up: number; down: number }>();
    for (const node of layout.nodes) {
      map.set(node.id, { up: 0, down: 0 });
    }
    for (const edge of layout.edges) {
      const from = map.get(edge.from);
      const to = map.get(edge.to);
      if (from !== undefined) {
        from.down += 1;
      }
      if (to !== undefined) {
        to.up += 1;
      }
    }
    return map;
  }, [layout.nodes, layout.edges]);

  // A scope change can drop the picked node out of the layout; fall back to
  // "nothing selected" rather than highlighting an edge that is no longer drawn.
  const selected =
    picked !== "" && layout.nodes.some((node) => node.id === picked)
      ? picked
      : "";
  const { upstream, downstream } = useMemo(
    () => relationsOf(layout.edges, selected),
    [layout.edges, selected],
  );

  const inUp = (id: string): boolean => upstream.has(id) || id === selected;
  const inDown = (id: string): boolean => downstream.has(id) || id === selected;

  const edgeClasses = (edge: GraphEdge): string => {
    const hot =
      selected !== "" &&
      ((inUp(edge.to) && inUp(edge.from)) ||
        (inDown(edge.from) && inDown(edge.to)));
    return joinClasses([
      "cx-edge",
      edge.blocked ? "cx-edge--blocked" : null,
      !edge.blocked && edge.active ? "cx-edge--active" : null,
      hot ? "is-hot" : null,
      selected !== "" && !hot ? "is-dim" : null,
    ]);
  };

  const markerOf = (edge: GraphEdge): string => {
    const hot =
      selected !== "" &&
      ((inUp(edge.to) && inUp(edge.from)) ||
        (inDown(edge.from) && inDown(edge.to)));
    if (edge.blocked) {
      return "url(#cx-graph-arrow-danger)";
    }
    return edge.active || hot
      ? "url(#cx-graph-arrow-hot)"
      : "url(#cx-graph-arrow)";
  };

  const relationOf = (id: string): string =>
    id === selected
      ? "self"
      : upstream.has(id)
        ? "upstream"
        : downstream.has(id)
          ? "downstream"
          : "";

  const toggle = (id: string): void => {
    setPicked(selected === id ? "" : id);
  };

  const resetView = (): void => {
    setPan({ x: 0, y: 0 });
    setOffsets({});
  };

  const dirty =
    pan.x !== 0 || pan.y !== 0 || Object.keys(offsets).length > 0;

  const beginPan = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) {
      return;
    }
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest("button, a, select, input, textarea, label") !== null
    ) {
      return;
    }
    dragRef.current = {
      kind: "pan",
      id: "",
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: pan.x,
      originY: pan.y,
    };
    capturePointer(event.currentTarget, event.pointerId);
    setDragging(true);
  };

  const beginNodeDrag = (
    event: ReactPointerEvent<HTMLButtonElement>,
    id: string,
  ): void => {
    if (event.button !== 0) {
      return;
    }
    event.stopPropagation();
    const origin = offsets[id] ?? { dx: 0, dy: 0 };
    dragRef.current = {
      kind: "node",
      id,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: origin.dx,
      originY: origin.dy,
    };
    draggedRef.current = null;
    capturePointer(event.currentTarget, event.pointerId);
    setDragging(true);
  };

  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) {
      return;
    }
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (drag.kind === "pan") {
      setPan({ x: drag.originX + dx, y: drag.originY + dy });
      return;
    }
    if (Math.abs(dx) < 4 && Math.abs(dy) < 4) {
      return;
    }
    draggedRef.current = { id: drag.id };
    setOffsets((current) => ({
      ...current,
      [drag.id]: { dx: drag.originX + dx, dy: drag.originY + dy },
    }));
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) {
      return;
    }
    dragRef.current = null;
    setDragging(false);
    const target = event.currentTarget;
    if (
      typeof target.hasPointerCapture === "function" &&
      target.hasPointerCapture(event.pointerId)
    ) {
      target.releasePointerCapture(event.pointerId);
    }
  };

  /** Row captions with the number of cards on that layer. */
  const bands = useMemo(() => {
    const byColumn = new Map<number, { y: number; count: number }>();
    for (const node of layout.nodes) {
      const known = byColumn.get(node.column);
      if (known === undefined) {
        byColumn.set(node.column, { y: node.y, count: 1 });
      } else {
        known.y = Math.min(known.y, node.y);
        known.count += 1;
      }
    }
    return [...byColumn.entries()]
      .sort((left, right) => left[0] - right[0])
      .map(([column, entry]) => ({
        column,
        y: entry.y,
        label: `${
          column < 0 ? "范围外" : column === 0 ? "起点" : `第 ${column + 1} 层`
        } · ${entry.count} 项`,
      }));
  }, [layout.nodes]);

  return (
    <div
      className={joinClasses([
        "cx-graph",
        animate ? "is-animated" : null,
        dragging ? "is-dragging" : null,
      ])}
      data-testid="graph"
      data-animated={animate ? "true" : "false"}
    >
      <div className="cx-graph__head">
        <span className="cx-graph__caption">
          <Icon name="branch" size={13} />
          范围
        </span>
        <select
          className="cx-select"
          value={scope}
          data-testid="graph-scope"
          aria-label="依赖图范围"
          onChange={(event) => {
            onScopeChange(event.target.value);
          }}
        >
          {milestones.map((milestone) => (
            <option key={milestone.id} value={milestone.id}>
              {milestone.name}
            </option>
          ))}
          <option value={GRAPH_SCOPE_NONE}>未排期</option>
        </select>
        <span className="cx-graph__count cx-mono">
          {`共 ${layout.total} 项 · ${layout.columnCount} 层`}
        </span>
        <button
          type="button"
          className="cx-graph__reset"
          data-testid="graph-reset"
          disabled={!dirty}
          onClick={resetView}
        >
          <Icon name="refresh" size={13} />
          复位视图
        </button>
      </div>

      {layout.omitted > 0 ? (
        <p className="cx-graph__note" data-testid="graph-omitted">
          {`当前范围共 ${layout.total} 个工作项，依赖图只画出前 ${GRAPH_NODE_LIMIT} 个，其余 ${layout.omitted} 个未显示；切回列表可查看全部。`}
        </p>
      ) : null}

      {layout.nodes.length === 0 ? (
        <Empty
          title="该范围内没有工作项"
          body="换一个里程碑，或切回列表用筛选定位。"
          testId="graph-empty"
        />
      ) : (
        <div
          className="cx-graph__viewport"
          style={{ height: `${layout.height}px` }}
          role="group"
          aria-label="工作项依赖图画板，按依赖深度自上而下分层；拖拽空白处平移，拖拽节点调整位置，双击节点打开详情"
          onPointerDown={beginPan}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <div
            className="cx-graph__pan"
            style={{ transform: `translate(${pan.x}px, ${pan.y}px)` }}
          >
            <div
              className="cx-graph__canvas"
              style={{ width: `${layout.width}px`, height: `${layout.height}px` }}
            >
              <p className="cx-sr-only">
                {`共 ${layout.nodes.length} 个节点，分 ${layout.columnCount} 层。上方虚线节点是范围外的依赖，可点击打开。双击节点在右侧查看详情。`}
              </p>
              <div className="cx-graph__bands" aria-hidden="true">
                {bands.map((band) => (
                  <div
                    key={band.column}
                    className={`cx-graph__band${band.column < 0 ? " cx-graph__band--external" : ""}`}
                    style={{
                      top: `${band.y - BAND_LIFT}px`,
                      height: `${NODE_H + BAND_EXTRA}px`,
                    }}
                  >
                    <span>{band.label}</span>
                  </div>
                ))}
              </div>
              <svg
                className="cx-graph__edges"
                width={layout.width}
                height={layout.height}
                viewBox={`0 0 ${layout.width} ${layout.height}`}
                aria-hidden="true"
                focusable="false"
              >
                <defs>
                  <marker
                    id="cx-graph-arrow"
                    viewBox="0 0 7 7"
                    refX="6"
                    refY="3.5"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto-start-reverse"
                  >
                    <path
                      d="M0 0 7 3.5 0 7Z"
                      style={{ fill: "var(--cx-text-3)" }}
                    />
                  </marker>
                  <marker
                    id="cx-graph-arrow-hot"
                    viewBox="0 0 7 7"
                    refX="6"
                    refY="3.5"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto-start-reverse"
                  >
                    <path
                      d="M0 0 7 3.5 0 7Z"
                      style={{ fill: "var(--cx-accent)" }}
                    />
                  </marker>
                  <marker
                    id="cx-graph-arrow-danger"
                    viewBox="0 0 7 7"
                    refX="6"
                    refY="3.5"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto-start-reverse"
                  >
                    <path
                      d="M0 0 7 3.5 0 7Z"
                      style={{ fill: "var(--cx-danger)" }}
                    />
                  </marker>
                </defs>
                {edgePaths.map(({ edge, d }) => (
                  <path
                    key={edge.key}
                    className={edgeClasses(edge)}
                    d={d}
                    markerEnd={markerOf(edge)}
                    data-testid={`graph-edge-${edge.from}-${edge.to}`}
                  />
                ))}
              </svg>
              {liveNodes.map((node, index) => {
                const relation = relationOf(node.id);
                const hot = relation !== "";
                const links = degree.get(node.id) ?? { up: 0, down: 0 };
                const linkText = `${links.up > 0 ? `↑${links.up}` : ""}${
                  links.up > 0 && links.down > 0 ? " " : ""
                }${links.down > 0 ? `↓${links.down}` : ""}`;
                const enter = rise(animate, Math.min(index, 14));
                const classes = joinClasses([
                  "cx-node",
                  `cx-node--${node.status}`,
                  node.external ? "cx-node--external" : null,
                  hot ? "is-hot" : null,
                  node.status === "done" ? "is-done" : null,
                  node.blocked ? "is-blocked" : null,
                  activeId === node.id ? "is-open" : null,
                  selected !== "" && !hot ? "is-dim" : null,
                  enter.className ?? null,
                ]);
                const slotStyle = {
                  left: `${node.x}px`,
                  top: `${node.y}px`,
                  width: `${NODE_W}px`,
                  height: `${NODE_H}px`,
                };
                if (node.external) {
                  return (
                    <div
                      key={node.id}
                      className="cx-graph__slot"
                      style={slotStyle}
                    >
                      <NavLink
                        href={itemHash(projectId, node.id)}
                        actions={actions}
                        className={classes}
                        testId={`graph-external-${node.id}`}
                        ariaLabel={attrText(
                          `范围外的依赖 ${shortId(node.id)}：${node.title}`,
                        )}
                        style={enter.style}
                        onNavigate={() => {
                          rememberDialogTrigger(`graph-external-${node.id}`);
                        }}
                      >
                        <span className="cx-node__head">
                          <IdTag id={node.id} />
                          <span className="cx-node__tag">外部</span>
                        </span>
                        <span className="cx-node__title">{node.title}</span>
                        <span className="cx-node__meta">
                          <Muted>{statusLabel(node.status)}</Muted>
                          {linkText === "" ? null : (
                            <span
                              className="cx-node__links cx-mono"
                              title={`下游 ${links.down} 项`}
                              aria-hidden="true"
                            >
                              {linkText}
                            </span>
                          )}
                        </span>
                      </NavLink>
                    </div>
                  );
                }
                return (
                  <div key={node.id} className="cx-graph__slot" style={slotStyle}>
                    <button
                      type="button"
                      className={classes}
                      style={enter.style}
                      data-testid={`graph-node-${node.id}`}
                      data-col={node.column}
                      data-rel={relation}
                      aria-pressed={selected === node.id}
                      aria-label={attrText(
                        `${node.title}（${shortId(node.id)}）· ${statusLabel(node.status)} · 优先级${priorityLabel(node.priority)}${node.blocked ? " · 已阻塞" : ""}${linkText === "" ? "" : ` · 上游 ${links.up} · 下游 ${links.down}`}${activeId === node.id ? " · 详情已打开" : ""}`,
                      )}
                      title="双击打开详情；拖拽调整位置"
                      onPointerDown={(event) => {
                        beginNodeDrag(event, node.id);
                      }}
                      onClick={(event) => {
                        const dragged = draggedRef.current;
                        if (dragged !== null && dragged.id === node.id) {
                          draggedRef.current = null;
                          return;
                        }
                        if (event.detail > 1) {
                          return;
                        }
                        toggle(node.id);
                      }}
                      onDoubleClick={() => {
                        setPicked(node.id);
                        onOpenDetail(node.id);
                      }}
                    >
                      <span className="cx-node__head">
                        <IdTag id={node.id} />
                        {node.blocked ? <BlockedBadge /> : null}
                        <span className="cx-node__spacer" aria-hidden="true" />
                        <span
                          className={`cx-rowdot cx-rowdot--${node.status}`}
                          aria-hidden="true"
                        />
                      </span>
                      <span className="cx-node__title">{node.title}</span>
                      <span className="cx-node__meta">
                        <StatusBadge status={node.status} />
                        <PriorityBadge priority={node.priority} />
                        {linkText === "" ? null : (
                          <span
                            className="cx-node__links cx-mono"
                            title={`上游 ${links.up} 项 · 下游 ${links.down} 项`}
                            aria-hidden="true"
                          >
                            {linkText}
                          </span>
                        )}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      <div className="cx-graph__foot">
        <span className="cx-graph__legend" aria-hidden="true">
          <span>
            <i className="cx-rowdot cx-rowdot--todo" />
            待办
          </span>
          <span>
            <i className="cx-rowdot cx-rowdot--in_progress" />
            进行中
          </span>
          <span>
            <i className="cx-rowdot cx-rowdot--done" />
            已完成
          </span>
          <span>
            <i className="cx-legend-blocked" />
            阻塞
          </span>
        </span>
        <span className="cx-graph__hint">
          单击高亮上下游，双击打开详情；拖拽空白平移，拖拽节点定位。
        </span>
        <span
          className="cx-graph__status"
          data-testid="graph-footer"
          data-selected={selected}
          role="status"
          aria-live="polite"
        >
          {selected === ""
            ? "未选中节点"
            : `已选中 ${shortId(selected)} · 上游 ${upstream.size} · 下游 ${downstream.size}`}
        </span>
        {selected === "" ? null : (
          <button
            type="button"
            className="cx-graph__open"
            data-testid="graph-open-detail"
            onClick={() => {
              onOpenDetail(selected);
            }}
          >
            打开详情
          </button>
        )}
      </div>
    </div>
  );
}
