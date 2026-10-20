import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesInitialized,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
} from "@xyflow/react";
import { Compass, Network, Waves } from "lucide-react";
import { IconButton, Panel, Tooltip } from "../ui/index.js";
import type { CampaignGraph, FactEdge, FactNode, FactNodeType } from "../../lib/types.js";
import { ENTITY_NODE_TYPES } from "./EntityNode.js";
import { EDGE_TYPES } from "./FloatingEdge.js";
import { Legend } from "./Legend.js";
import { DetailPanel } from "./DetailPanel.js";
import { GraphEditor } from "./GraphEditor.js";
import {
  buildElements,
  circleLayout,
  computeFocusId,
  computeNeighborhood,
  dagreLayout,
  isolatedGridLayout,
  layoutBBox,
  organicLayout,
  sectionLabelNode,
  splitByDegree,
} from "./graph-layout.js";
import { graphEditorApi } from "../../hooks/useCampaignGraph.js";
import type { FactGraphEdgeData, FactGraphNodeData, LayoutMode } from "./types.js";

const LAYOUT_PREF_KEY = "scenekiln.factGraph.layout";
const SHOW_INCIDENTAL_PREF_KEY = "scenekiln.factGraph.showIncidental";

// Mirrors public-src/src/index.css --raw-entity-* and Legend.tsx's TYPE_DOT — the minimap needs
// literal hex (React Flow reads it outside the CSS cascade, so a --color-entity-* var won't resolve).
const MINIMAP_TYPE_COLOR: Record<FactNodeType, string> = {
  character: "#d9b968",
  item: "#8a6bbf",
  place: "#4f8f8a",
  monster: "#b5502e",
  event: "#5b7aa6",
  faction: "#a0446e",
  quest: "#4a9d5f",
};
function minimapNodeColor(node: Node<FactGraphNodeData>): string {
  return MINIMAP_TYPE_COLOR[node.data.type] ?? "var(--gold-500)";
}

function loadBoolPref(key: string, fallback: boolean): boolean {
  const raw = localStorage.getItem(key);
  return raw === null ? fallback : raw === "true";
}



interface FactGraphCanvasProps {
  campaignId: string;
  graph: CampaignGraph;
  onGraphChanged: () => Promise<void>;
}

/**
 * The fact graph canvas. Node component API: a node's `data` is
 * FactGraphNodeData ({label, type, degree, size, aliasCount, dimmed?,
 * emphasized?}); EntityNode.tsx renders it per FactNodeType via TYPE_META.
 * Task 6 (clustering/analysis) plugs in by: (a) adding a "cluster" field to
 * FactGraphNodeData, (b) grouping nodes into React Flow parent/group nodes
 * or a colour overlay keyed on that field, (c) reusing buildElements'
 * degree computation for its own community-detection input — nothing here
 * needs restructuring for that.
 */
function FactGraphInner({ campaignId, graph, onGraphChanged }: FactGraphCanvasProps) {
  const { fitView, setCenter } = useReactFlow();
  const nodesInitialized = useNodesInitialized();
  const hasAutoFitRef = useRef(false);
  const nodesRef = useRef<Node<FactGraphNodeData>[]>([]);
  const campaignIdRef = useRef(campaignId);
  const isFirstFitRef = useRef(true);
  const api = useMemo(() => graphEditorApi(campaignId), [campaignId]);
  const [hiddenTypes, setHiddenTypes] = useState<Set<FactNodeType>>(new Set());
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(() => (loadBoolPref(LAYOUT_PREF_KEY, true) ? "organic" : "dagre"));
  const [showIncidental, setShowIncidental] = useState<boolean>(() => loadBoolPref(SHOW_INCIDENTAL_PREF_KEY, false));
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [selectedNode, setSelectedNode] = useState<FactNode | null>(null);
  const [editingNode, setEditingNode] = useState<FactNode | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<FactEdge | null>(null);
  const [pendingConnection, setPendingConnection] = useState<{ fromId: string; toId: string } | null>(null);

  // A stale DRIFT_PREF_KEY from before Motion was removed must not affect the (now static)
  // layout — drop it once instead of leaving dead state in every returning user's localStorage.
  useEffect(() => {
    localStorage.removeItem("scenekiln.factGraph.drift");
  }, []);

  const { nodes: baseNodes, flowEdges: baseEdges } = useMemo(() => buildElements(graph, hiddenTypes, showIncidental), [graph, hiddenTypes, showIncidental]);
  const [nodes, setNodes, onNodesChange] = useNodesState<Node<FactGraphNodeData>>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge<FactGraphEdgeData>>([]);

  // Re-seed nodes/edges whenever the visible set changes (filter toggle, graph reload).
  // First layout always starts from a circle (organic/dagre both build on top of it). Isolated
  // (degree-0) nodes are laid out separately below the connected core and captioned — mixing
  // them into circleLayout/dagreLayout scattered them through the middle of the graph and made
  // the connected part look sparse (the operator's diagnosis point 1). Both layouts are now static —
  // organicLayout runs the force simulation to convergence once instead of animating it forever.
  useEffect(() => {
    const { core, isolated } = splitByDegree(baseNodes);
    const seededCore = circleLayout(core);
    const laidOutCore = layoutMode === "dagre" ? dagreLayout(seededCore, baseEdges) : organicLayout(seededCore, baseEdges);
    const extra: Node<FactGraphNodeData>[] = [];
    if (isolated.length > 0) {
      const bbox = layoutBBox(laidOutCore);
      const top = laidOutCore.length > 0 ? bbox.maxY + 72 : 0;
      extra.push(sectionLabelNode("__isolated_label__", `Not yet connected (${isolated.length}) — mentioned once, no relations yet`, 0, top));
      extra.push(...isolatedGridLayout(isolated, top + 28));
    }
    setNodes([...laidOutCore, ...extra]);
    setEdges(baseEdges);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseNodes.map((n) => n.id).join(","), baseEdges.length, layoutMode]);

  // Reset the auto-fit-once latch whenever we switch campaigns or layout mode — a campaign
  // switch is a genuine "first load" of a different graph, and a layout mode switch moves every
  // node to a completely different bounding box (dagre is a wide horizontal fan, organic is a
  // roughly circular cluster) so the previous fit no longer frames the graph.
  useEffect(() => {
    hasAutoFitRef.current = false;
    isFirstFitRef.current = campaignIdRef.current !== campaignId;
    campaignIdRef.current = campaignId;
  }, [campaignId, layoutMode]);

  // Auto-fit on every layout (re)build, equivalent to a single "Fit graph to view" click, the
  // moment React Flow reports every node measured (real widths, not the 0x0 placeholder). Capped
  // at 1.4x so a tiny graph (a handful of nodes) doesn't blow up to fill the canvas with
  // oversized circles — the operator's "cap the scale from above" note. The latch above still limits
  // this to once per campaign/layoutMode combination, not on every render.
  useEffect(() => {
    if (!nodesInitialized || nodes.length === 0 || hasAutoFitRef.current) return;
    hasAutoFitRef.current = true;
    const duration = isFirstFitRef.current ? 0 : 300;
    isFirstFitRef.current = false;
    void fitView({ duration, padding: 0.07, maxZoom: 1.4 });
  }, [nodesInitialized, nodes.length, nodes, fitView, layoutMode]);

  const focusId = computeFocusId(hoveredId, selectedNode?.id ?? null);
  const neighborhood = useMemo(() => (!focusId ? null : computeNeighborhood(focusId, edges)), [focusId, edges]);

  const displayNodes = useMemo(
    () =>
      nodes.map((n) => ({
        ...n,
        data: {
          ...n.data,
          dimmed: !!neighborhood && !neighborhood.nodeIds.has(n.id),
          emphasized: n.id === focusId,
        },
      })),
    [nodes, neighborhood, focusId],
  );

  // React Flow measures actual node width via onNodesChange; keep a live ref (not state) for the
  // center-on-select effect below so it doesn't need to be a dependency that retriggers layout.
  useEffect(() => {
    nodesRef.current = nodes;
  }, [nodes]);

  const displayEdges = useMemo(
    () =>
      edges.map((e) => {
        const inNeighborhood = !neighborhood || neighborhood.edgeIds.has(e.id);
        const emphasized = !!neighborhood && neighborhood.edgeIds.has(e.id);
        const stroke = emphasized ? "var(--gold-400)" : "var(--ink-500)";
        return {
          ...e,
          animated: emphasized,
          style: { ...e.style, stroke, strokeWidth: emphasized ? 2.5 : 1.5, opacity: (inNeighborhood ? 1 : 0.15) * (e.data?.confidence === "low" ? 0.45 : 1) },
          labelStyle: { fill: emphasized ? "var(--gold-400)" : "#d8cdb8", fontSize: 12, fontWeight: 500, opacity: inNeighborhood ? 1 : 0.15 },
          labelBgStyle: { fill: "var(--color-surface-1)", fillOpacity: inNeighborhood ? 0.92 : 0.15 },
          labelBgPadding: [4, 2] as [number, number],
          labelBgBorderRadius: 3,
          markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: stroke },
        };
      }),
    [edges, neighborhood],
  );

  const handleNodeMouseEnter = useCallback((_: unknown, node: Node) => { setHoveredId(node.id); }, []);
  const handleNodeMouseLeave = useCallback(() => { setHoveredId(null); }, []);

  useEffect(() => {
    const clearSelection = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelectedNode(null);
    };
    window.addEventListener("keydown", clearSelection);
    return () => window.removeEventListener("keydown", clearSelection);
  }, []);

  // Single source of truth for "select this node" — used by both clicking a node on the canvas
  // and clicking a connection link in DetailPanel (the operator's bug: DetailPanel's link only called
  // setSelectedNode, bypassing the legend-filter unhide and camera-center a canvas click got,
  // so panel and canvas silently disagreed about which entity was showing).
  const selectNodeById = useCallback((id: string) => {
    const factNode = graph.nodes.find((n) => n.id === id) ?? null;
    setSelectedNode(factNode);
    if (factNode) {
      setHiddenTypes((prev) => (prev.has(factNode.type) ? new Set([...prev].filter((t) => t !== factNode.type)) : prev));
    }
  }, [graph.nodes]);

  const handleNodeClick = useCallback((_: unknown, node: Node) => selectNodeById(node.id), [selectNodeById]);
  const handleEdgeClick = useCallback((_: unknown, edge: Edge) => {
    const factEdge = graph.edges.find((e) => e.id === edge.id) ?? null;
    setSelectedEdge(factEdge);
  }, [graph.edges]);
  const handleConnect = useCallback((connection: Connection) => {
    if (!connection.source || !connection.target || connection.source === connection.target) return;
    setPendingConnection({ fromId: connection.source, toId: connection.target });
  }, []);

  // Centers the view on the selected node (~350ms pan), a beat after render so a node that was
  // just unhidden by selectNodeById above has been laid out and measured first.
  useEffect(() => {
    if (!selectedNode) return;
    const timer = setTimeout(() => {
      const flowNode = nodesRef.current.find((n) => n.id === selectedNode.id);
      if (!flowNode) return;
      const width = flowNode.measured?.width ?? flowNode.data.size + 40;
      void setCenter(flowNode.position.x + width / 2, flowNode.position.y + flowNode.data.size / 2, { zoom: 1, duration: 350 });
    }, 60);
    return () => clearTimeout(timer);
  }, [selectedNode?.id, setCenter]);

  function toggleType(type: FactNodeType) {
    setHiddenTypes((prev) => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  }

  function setLayout(mode: LayoutMode) {
    setLayoutMode(mode);
    localStorage.setItem(LAYOUT_PREF_KEY, String(mode === "organic"));
  }

  function toggleShowIncidental() {
    setShowIncidental((prev) => {
      const next = !prev;
      localStorage.setItem(SHOW_INCIDENTAL_PREF_KEY, String(next));
      return next;
    });
  }

  const incidentalCount = useMemo(() => graph.nodes.filter((n) => n.incidental).length, [graph.nodes]);

  const nodeCountsByType = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const n of graph.nodes) counts[n.type] = (counts[n.type] ?? 0) + 1;
    return counts;
  }, [graph.nodes]);

  // A node/edge can vanish out from under an open panel via delete — close panels pointing at stale data instead of showing it.
  // On edit, resync open panels' data object with the fresh graph so name/description edits reflect live, not stale-until-next-click.
  useEffect(() => {
    if (!selectedNode) return;
    const fresh = graph.nodes.find((n) => n.id === selectedNode.id);
    if (!fresh) setSelectedNode(null);
    else if (fresh !== selectedNode) setSelectedNode(fresh);
  }, [graph.nodes, selectedNode]);
  useEffect(() => {
    if (!selectedEdge) return;
    const fresh = graph.edges.find((e) => e.id === selectedEdge.id);
    if (!fresh) setSelectedEdge(null);
    else if (fresh !== selectedEdge) setSelectedEdge(fresh);
  }, [graph.edges, selectedEdge]);

  return (
    // Fills the viewport below the nav/header/toolbar instead of a fixed pixel box — on a
    // 1080p/4K display the old h-[640px] left ~40% of the screen as dead space below the
    // canvas (the operator's report). min-h keeps it usable on short viewports (tablet landscape).
    // max-h is a vh fraction, not a fixed px cap — a fixed cap (e.g. 1100px) recreates the
    // same dead-space bug on a 4K/2160px-tall viewport once this chrome offset undershoots.
    <div className="relative h-[calc(100dvh-220px)] min-h-[420px] max-h-[85vh] rounded-lg border border-surface-4 bg-surface-1">
      {/* Reserve real width for the detail panel instead of letting it overlay the canvas — a
          fitView recompute on open/close would fight the "only refit once, on real user action"
          rule above, so panel open/close just narrows the flow's own viewport (React Flow's
          ResizeObserver picks it up) and leaves pan/zoom alone. */}
      <div className={`absolute inset-y-0 left-0 ${selectedNode ? "right-0 md:right-[340px]" : "right-0"}`}>
        {/* minZoom floor above React Flow's 0.1 default — fitView squeezing a big campaign's
            graph to fit used to zoom labels unreadable; past this floor, hide secondary
            nodes/zoom in instead of shrinking text further. */}
        <ReactFlow
          nodes={displayNodes}
          edges={displayEdges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          nodeTypes={ENTITY_NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          onNodeMouseEnter={handleNodeMouseEnter}
          onNodeMouseLeave={handleNodeMouseLeave}
          onNodeClick={handleNodeClick}
          onEdgeClick={handleEdgeClick}
          onConnect={handleConnect}
          onPaneClick={() => setSelectedNode(null)}
          minZoom={0.35}
          maxZoom={2.5}
          proOptions={{ hideAttribution: true }}
        >
          <Background color="var(--ink-500)" gap={28} size={1} />
          <Controls showInteractive={false} className="!bg-surface-2 [&_button]:!border-surface-4 [&_button]:!bg-surface-2 [&_button]:!fill-text-muted [&_button:hover]:!bg-surface-3" />
          {/* Always on — the operator's explicit call (previously hidden below 25 nodes made it invisible on
              every real campaign so far, since none has crossed that threshold). Colored by entity
              type to match the legend instead of a flat gold dot for every node. */}
          <MiniMap pannable zoomable className="!bottom-12 !h-[90px] !w-[120px] !bg-surface-2" nodeColor={minimapNodeColor} maskColor="rgba(13,9,6,0.7)" />
        </ReactFlow>
      </div>

      <GraphEditor
        api={api}
        nodes={graph.nodes}
        edges={graph.edges}
        selectedNode={editingNode}
        selectedEdge={selectedEdge}
        pendingConnection={pendingConnection}
        onCloseNode={() => setEditingNode(null)}
        onCloseEdge={() => setSelectedEdge(null)}
        onCloseConnection={() => setPendingConnection(null)}
        onChanged={onGraphChanged}
      />

      <div className="pointer-events-none absolute inset-3 flex flex-wrap items-start justify-between gap-3">
        <div className="pointer-events-auto">
          <Legend hiddenTypes={hiddenTypes} onToggleType={toggleType} nodeCountsByType={nodeCountsByType} />
        </div>
        <div className="pointer-events-auto flex max-w-full items-start gap-2">
          <Panel className="flex items-center gap-3 p-2 text-xs">
            <span className="text-text-faint">Layout:</span>
            <Tooltip content="Force-directed: organically spaced by connections, no ongoing animation">
              <button
                onClick={() => setLayout("organic")}
                aria-pressed={layoutMode === "organic"}
                className={`flex items-center gap-1 rounded-md px-2 py-1 ${layoutMode === "organic" ? "bg-accent/15 text-accent-strong" : "text-text-muted hover:bg-surface-3"}`}
              >
                <Waves className="h-3.5 w-3.5" /> Organic
              </button>
            </Tooltip>
            <Tooltip content="Fixed hierarchical placement — good for a stable overview">
              <button
                onClick={() => setLayout("dagre")}
                aria-pressed={layoutMode === "dagre"}
                className={`flex items-center gap-1 rounded-md px-2 py-1 ${layoutMode === "dagre" ? "bg-accent/15 text-accent-strong" : "text-text-muted hover:bg-surface-3"}`}
              >
                <Network className="h-3.5 w-3.5" /> Structured
              </button>
            </Tooltip>
          </Panel>
          {incidentalCount > 0 && (
            <Tooltip content="Nodes the extractor created with no connections yet — spells, status effects, one-off flashes of light. Hidden by default; toggle to see them.">
              <button
                onClick={toggleShowIncidental}
                aria-pressed={showIncidental}
                className={`flex items-center gap-1 rounded-md px-2 py-1.5 text-xs shadow-raised-1 ${showIncidental ? "bg-accent/15 text-accent-strong" : "bg-surface-2 text-text-muted hover:bg-surface-3"}`}
              >
                {showIncidental ? "Hide" : "Show"} incidental ({incidentalCount})
              </button>
            </Tooltip>
          )}
          <Tooltip content="Fit graph to view">
            <IconButton icon={<Compass className="h-4 w-4" />} label="Fit view" onClick={() => fitView({ duration: 300, padding: 0.07, maxZoom: 1.4 })} className="bg-surface-2 shadow-raised-1" />
          </Tooltip>
        </div>
      </div>

      {selectedNode && (
        <div className="absolute inset-x-0 bottom-0 z-20 max-h-[60vh] md:inset-x-auto md:right-3 md:top-16 md:bottom-3">
          <DetailPanel
            campaignId={campaignId}
            graph={graph}
            node={selectedNode}
            onClose={() => setSelectedNode(null)}
            onEdit={(node) => setEditingNode(node)}
            onSelectNode={selectNodeById}
          />
        </div>
      )}
    </div>
  );
}

export function FactGraphCanvas(props: FactGraphCanvasProps) {
  return (
    <ReactFlowProvider>
      <FactGraphInner {...props} />
    </ReactFlowProvider>
  );
}
