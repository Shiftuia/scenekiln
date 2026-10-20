import { useState } from "react";
import { Pin, Search, GitMerge, Scissors, Edit3, FileText, X, UserRound, MapPin, Package, Skull, Users, CalendarDays, ScrollText, PawPrint } from "lucide-react";
import { Badge, Button, EmptyState, Input, Modal, Panel, Skeleton, Textarea } from "../ui/index.js";
import { knowledgeV2Api, useKnowledgeCore, type KnowledgeCoreData } from "../../hooks/useKnowledgeV2.js";
import { captureEvent } from "../../lib/analytics.js";
import { useSessions } from "../../hooks/useSessions.js";
import type { CampaignCharacter, KnowledgeCoreEntity, KnowledgeEntitySource, KnowledgeQaCitation } from "../../lib/types.js";

interface KnowledgeCardsPanelProps {
  campaignId: string;
  data?: KnowledgeCoreData | null;
  loading?: boolean;
  error?: string | null;
  onReload?: () => Promise<void>;
  onMutated?: () => Promise<void> | void;
  citations?: KnowledgeQaCitation[];
  characters?: CampaignCharacter[];
}

const KIND_LABELS: Record<string, string> = {
  character: "Character", place: "Place", item: "Item", monster: "Monster",
  faction: "Faction", event: "Event", quest: "Quest", unknown: "Unclassified",
};
const TYPE_OPTIONS = ["character", "place", "item", "monster", "faction", "event", "quest"];
const KIND_ICONS = { character: UserRound, place: MapPin, item: Package, monster: Skull,
  faction: Users, event: CalendarDays, quest: ScrollText, unknown: FileText };
const KIND_COLORS: Record<string, string> = {
  character: "text-sky-300 border-sky-400/40", place: "text-emerald-300 border-emerald-400/40",
  item: "text-amber-300 border-amber-400/40", monster: "text-red-300 border-red-400/40",
  faction: "text-violet-300 border-violet-400/40", event: "text-cyan-300 border-cyan-400/40",
  quest: "text-orange-300 border-orange-400/40", unknown: "text-text-muted border-surface-4",
};
function entityLabel(entity: KnowledgeCoreEntity) {
  if (entity.kind === "character" && entity.role && entity.role !== "none") {
    return entity.role === "pc" ? "PC" : entity.role === "pet" ? "Pet" : "NPC";
  }
  return KIND_LABELS[entity.kind] ?? "Unclassified";
}


function KindIcon({ entity }: { entity: KnowledgeCoreEntity }) {
  const Icon = entity.role === "pet" ? PawPrint : (KIND_ICONS[entity.kind as keyof typeof KIND_ICONS] ?? FileText);
  return <Icon className="h-3 w-3" aria-hidden="true" />;
}

function entityGroup(entity: KnowledgeCoreEntity) {
  return entity.kind === "character" && ["pc", "npc", "pet"].includes(entity.role ?? "") ? entity.role! : entity.kind.toLowerCase();
}
const GROUP_LABELS: Record<string, string> = { ...KIND_LABELS, pc: "PCs", npc: "NPCs", pet: "Pets" };

export function KnowledgeCardsPanel({
  campaignId,
  data: propsData,
  loading: propsLoading,
  error: propsError,
  onReload: propsOnReload,
  onMutated,
  citations = [],
  characters = [],
}: KnowledgeCardsPanelProps) {
  const { sessions } = useSessions(campaignId);
  const coreHook = useKnowledgeCore(propsData !== undefined ? null : campaignId);
  const data = propsData !== undefined ? propsData : coreHook.data;
  const loading = propsLoading !== undefined ? propsLoading : coreHook.loading;
  const error = propsError !== undefined ? propsError : coreHook.error;
  const onReload = async () => {
    if (propsOnReload) await propsOnReload();
    else await coreHook.reload();
    if (onMutated) await onMutated();
  };
  const [kindFilter, setKindFilter] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<string[]>([]);

  // Modals state
  const [editEntity, setEditEntity] = useState<KnowledgeCoreEntity | null>(null);
  const [editName, setEditName] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [editAliases, setEditAliases] = useState("");
  const [editStatus, setEditStatus] = useState("");
  const [editKind, setEditKind] = useState("");
  const [editSaving, setEditSaving] = useState(false);

  const [mergeEntity, setMergeEntity] = useState<KnowledgeCoreEntity | null>(null);
  const [mergeTargetId, setMergeTargetId] = useState("");
  const [mergeSaving, setMergeSaving] = useState(false);

  const [splitEntity, setSplitEntity] = useState<KnowledgeCoreEntity | null>(null);
  const [splitNewName, setSplitNewName] = useState("");
  const [splitSelectedItems, setSplitSelectedItems] = useState<string[]>([]);
  const [splitSaving, setSplitSaving] = useState(false);

  // Source citation preview modal
  const [viewSource, setViewSource] = useState<KnowledgeEntitySource | null>(null);

  const api = knowledgeV2Api(campaignId);

  const entities = data?.entities ?? [];

  const kinds = Array.from(new Set(entities.map(entityGroup))).sort();
  const selectedEntity = entities.find((e) => e.id === selectedId) ?? null;
  const citedRecords = new Set(citations.filter((c) => c.kind === "record").map((c) => c.id));
  const relatedToAnswer = (e: KnowledgeCoreEntity) =>
    (e.sources ?? []).some((s) => citedRecords.has(s.id));
  const newestSession = Math.max(0, ...entities.map((e) => e.last_session_id ?? 0));
  const lastSeen = (e: KnowledgeCoreEntity) => {
    const session = sessions.find((s) => Number(s.id) === Number(e.last_session_id));
    return session ? new Date(session.recordingStartedAt || session.createdAt).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" }) : (e.last_session_id ? `Session ${e.last_session_id}` : "Unknown");
  };
  const portrait = (e: KnowledgeCoreEntity) => e.role === "pc"
    ? characters.find((c) => [e.canonical_name, ...e.aliases].some((name) => name.toLocaleLowerCase() === c.name.toLocaleLowerCase()))?.referenceCropUrl
    : undefined;

  const filteredEntities = entities.filter((e) => {
    if (kindFilter && entityGroup(e) !== kindFilter) return false;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const inName = e.canonical_name.toLowerCase().includes(q);
      const inAliases = e.aliases.some((a) => a.toLowerCase().includes(q));
      if (!inName && !inAliases) return false;
    }
    return true;
  });
  const prioritized = [...filteredEntities].sort((a, b) =>
    Number(relatedToAnswer(b)) - Number(relatedToAnswer(a)) ||
    b.mention_count - a.mention_count || a.canonical_name.localeCompare(b.canonical_name));
  const featured = (e: KnowledgeCoreEntity) => relatedToAnswer(e) || e.pinned || (newestSession > 0 && e.last_session_id === newestSession);
  const sections: Array<[string, KnowledgeCoreEntity[]]> = [
    ["Pinned & recent", prioritized.filter(featured)] as [string, KnowledgeCoreEntity[]],
    ...kinds.map((kind): [string, KnowledgeCoreEntity[]] => [
      GROUP_LABELS[kind] ?? kind,
      prioritized.filter((e) => !featured(e) && entityGroup(e) === kind),
    ]),
  ].filter(([, cards]) => cards.length > 0);

  // Action handlers
  async function togglePin(e: KnowledgeCoreEntity) {
    try {
      await api.updateEntity(e.id, { pinned: !e.pinned });
      await onReload();
      captureEvent("knowledge_card_edited", { action: "pin" });
    } catch (err) {
      console.error("Failed to toggle pin:", err);
    }
  }

  function openEdit(e: KnowledgeCoreEntity) {
    setEditEntity(e);
    setEditName(e.canonical_name);
    setEditSummary(e.summary);
    setEditAliases(e.aliases.join(", "));
    setEditStatus(e.current_status);
    setEditKind(e.kind);
  }

  async function handleSaveEdit() {
    if (!editEntity) return;
    setEditSaving(true);
    try {
      const aliases = editAliases
        .split(",")
        .map((a) => a.trim())
        .filter(Boolean);
      await api.updateEntity(editEntity.id, {
        canonical_name: editName.trim(),
        summary: editSummary.trim(),
        aliases,
        current_status: editStatus.trim(),
        kind: editKind !== editEntity.kind ? editKind : undefined,
      });
      setEditEntity(null);
      await onReload();
      captureEvent("knowledge_card_edited", { action: "edit" });
    } catch (err) {
      console.error("Failed to update entity:", err);
    } finally {
      setEditSaving(false);
    }
  }

  function openMerge(e: KnowledgeCoreEntity) {
    setMergeEntity(e);
    const availableTargets = entities.filter((target) => target.id !== e.id);
    setMergeTargetId(availableTargets[0]?.id ?? "");
  }

  async function handleSaveMerge() {
    if (!mergeEntity || !mergeTargetId) return;
    setMergeSaving(true);
    try {
      await api.mergeEntity(mergeEntity.id, mergeTargetId);
      setMergeEntity(null);
      await onReload();
      captureEvent("knowledge_card_edited", { action: "merge" });
    } catch (err) {
      console.error("Failed to merge entity:", err);
    } finally {
      setMergeSaving(false);
    }
  }

  function openSplit(e: KnowledgeCoreEntity) {
    setSplitEntity(e);
    setSplitNewName(`${e.canonical_name} (split)`);
    setSplitSelectedItems([]);
  }

  function toggleSplitItem(idOrAlias: string) {
    setSplitSelectedItems((prev) =>
      prev.includes(idOrAlias) ? prev.filter((x) => x !== idOrAlias) : [...prev, idOrAlias],
    );
  }

  async function handleSaveSplit() {
    if (!splitEntity || splitSelectedItems.length === 0 || !splitNewName.trim()) return;
    setSplitSaving(true);
    try {
      await api.splitEntity(splitEntity.id, {
        newName: splitNewName.trim(),
        aliasesOrSourceIds: splitSelectedItems,
      });
      setSplitEntity(null);
      await onReload();
      captureEvent("knowledge_card_edited", { action: "split" });
    } catch (err) {
      console.error("Failed to split entity:", err);
    } finally {
      setSplitSaving(false);
    }
  }

  if (loading && !data) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-10 w-full" />
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }

  if (error) {
    return (
      <EmptyState
        title="Could not load campaign core"
        description={error}
        action={
          <Button variant="ghost" onClick={() => void onReload()}>
            Retry
          </Button>
        }
      />
    );
  }

  return (
    <div className="space-y-4">
      {/* Search & Filter Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-1 flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
            <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-text-muted" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by name or alias..."
              className="pl-8 text-xs"
              data-testid="cards-search-input"
            />
          </div>

          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filter cards by kind">
            {["", ...kinds].map((kind) => (
              <button key={kind} type="button" onClick={() => setKindFilter(kind)}
                aria-pressed={kindFilter === kind} data-testid={kind ? `cards-filter-${kind}` : "cards-kind-filter"}
                className={`rounded-full border px-3 py-1.5 text-xs transition-colors ${kindFilter === kind ? "border-accent bg-accent/15 text-accent-strong" : "border-surface-4 bg-surface-2 text-text-muted hover:text-text-primary"}`}>
                {kind ? (GROUP_LABELS[kind] ?? kind) : "All"} ({kind ? entities.filter((e) => entityGroup(e) === kind).length : entities.length})
              </button>
            ))}
          </div>
        </div>

        <div className="text-xs text-text-faint">
          Showing {filteredEntities.length} of {entities.length} cards
        </div>
      </div>

      {filteredEntities.length === 0 ? (
        <EmptyState
          title="No cards found"
          description={
            entities.length === 0
              ? "No entity cards in the campaign core yet. Build session notes to populate the roster."
              : "No cards match the current search or filter criteria."
          }
        />
      ) : (
        <div className="ph-no-capture space-y-6">
          {sections.map(([title, cards]) => (
            <section key={title} aria-label={title}>
              <button type="button" aria-expanded={!collapsed.includes(title)}
                onClick={() => setCollapsed((old) => old.includes(title) ? old.filter((x) => x !== title) : [...old, title])}
                className="mb-3 flex w-full items-center gap-2 border-b border-surface-4 pb-2 text-left font-display text-sm font-semibold text-text-primary hover:text-accent-strong">
                <span aria-hidden="true">{collapsed.includes(title) ? "▸" : "▾"}</span>{title}
                <span className="font-mono text-xs text-text-faint">{cards.length}</span>
              </button>
              {!collapsed.includes(title) && (
                <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,240px),1fr))]">
                  {cards.map((entity) => (
                    <Panel key={entity.id} className={`min-w-0 p-3 transition-colors hover:border-accent/60 ${relatedToAnswer(entity) ? "border-accent/60 bg-accent/5" : ""}`}
                      data-testid={`core-card-${entity.id}`}>
                      <div className="flex items-start gap-2">
                        <button type="button" onClick={() => setSelectedId(entity.id)}
                          className="min-w-0 flex-1 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                          aria-label={`Open card: ${entity.canonical_name}`}>
                          {portrait(entity) && <img src={portrait(entity)} alt="" className="mb-2 h-12 w-12 rounded-full object-cover" />}
                          <span className="block truncate font-display text-sm font-semibold text-text-primary">{entity.canonical_name}</span>
                          <span className={`mt-1 inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] ${KIND_COLORS[entity.kind] ?? KIND_COLORS.unknown}`}>
                            <KindIcon entity={entity} />
                            {entityLabel(entity)}
                          </span>
                          {entity.current_status && <span className="ml-1 inline-block max-w-full truncate rounded bg-surface-3 px-1.5 py-0.5 text-[11px] text-text-secondary">{entity.current_status}</span>}
                          {entity.summary && <span className="mt-2 block overflow-hidden text-xs leading-relaxed text-text-secondary [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:3]">{entity.summary}</span>}
                        </button>
                        <button type="button" onClick={() => void togglePin(entity)} aria-label={entity.pinned ? `Unpin ${entity.canonical_name}` : `Pin ${entity.canonical_name}`}
                          title={entity.pinned ? "Unpin card" : "Pin card to top"} data-testid={`pin-button-${entity.id}`}
                          className={`rounded p-1 ${entity.pinned ? "text-accent-strong" : "text-text-muted hover:text-text-primary"}`}><Pin className="h-4 w-4" /></button>
                      </div>
                      <div className="mt-2 flex items-center justify-between text-[11px] text-text-faint">
                        <span>Last seen: {lastSeen(entity)}</span>
                        {relatedToAnswer(entity) && <span>In answer</span>}
                      </div>
                    </Panel>
                  ))}
                </div>
              )}
            </section>
          ))}
        </div>
      )}

      {selectedEntity && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60" onMouseDown={(e) => { if (e.target === e.currentTarget) setSelectedId(null); }}>
          <aside role="dialog" aria-modal="true" aria-label={`Card: ${selectedEntity.canonical_name}`}
            onKeyDown={(e) => { if (e.key === "Escape") setSelectedId(null); }}
            className="ph-no-capture h-full w-full max-w-lg overflow-y-auto border-l border-surface-4 bg-surface-1 p-5 shadow-raised-1">
            <button type="button" autoFocus onClick={() => setSelectedId(null)} aria-label="Close card" className="mb-4 ml-auto block rounded p-1 text-text-muted hover:text-text-primary"><X className="h-5 w-5" /></button>
          {[selectedEntity].map((entity) => {
            const isGmEditedName = entity.locked_fields?.includes("canonical_name");
            const isGmEditedSummary = entity.locked_fields?.includes("summary");
            const isGmEditedAliases = entity.locked_fields?.includes("aliases");
            const isGmEditedStatus = entity.locked_fields?.includes("current_status");
            const sources = entity.sources ?? [];

            return (
              <Panel
                key={entity.id}
                className="flex flex-col justify-between space-y-3 p-4 transition-shadow hover:shadow-raised-1"
              >
                {/* Header */}
                <div className="space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="font-display font-semibold text-text-primary text-base">
                          {entity.canonical_name}
                        </h3>
                        <Badge tone="accent">
                          {KIND_LABELS[entity.kind.toLowerCase()] ?? entity.kind}
                        </Badge>
                        {isGmEditedName && (
                          <Badge tone="neutral" data-testid="gm-edited-badge">
                            edited by GM
                          </Badge>
                        )}
                      </div>

                      {entity.aliases.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1 text-xs text-text-muted">
                          <span className="font-semibold text-text-faint">Aliases:</span>
                          <span>{entity.aliases.join(", ")}</span>
                          {isGmEditedAliases && (
                            <span className="text-[10px] text-accent-strong italic">
                              (edited by GM)
                            </span>
                          )}
                        </div>
                      )}
                    </div>


                  </div>

                  {/* Status & Summary */}
                  {entity.current_status && (
                    <div className="flex items-center gap-2 text-xs">
                      <span className="font-semibold text-text-faint">Status:</span>
                      <span className="rounded bg-surface-3 px-2 py-0.5 text-text-secondary">
                        {entity.current_status}
                      </span>
                      {isGmEditedStatus && (
                        <span className="text-[10px] text-accent-strong italic">
                          (edited by GM)
                        </span>
                      )}
                    </div>
                  )}

                  {entity.summary ? (
                    <div className="text-xs text-text-primary leading-relaxed">
                      <p>{entity.summary}</p>
                      {isGmEditedSummary && (
                        <span className="mt-0.5 inline-block text-[10px] text-accent-strong italic">
                          Summary edited by GM
                        </span>
                      )}
                    </div>
                  ) : (
                    <p className="text-xs italic text-text-faint">No summary provided</p>
                  )}
                </div>

                {/* Footer: Metadata & Citations */}
                <div className="space-y-2 border-t border-surface-4 pt-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-text-muted">
                    <div>
                      <span>
                        Appears in {entity.sessions_count} session{entity.sessions_count === 1 ? "" : "s"}
                      </span>
                      {entity.last_session_id && (
                        <span className="text-text-faint"> (last: S{entity.last_session_id})</span>
                      )}
                    </div>

                    {sources.length > 0 && (
                      <div className="flex items-center gap-1.5">
                        <span className="text-text-faint">{sources.length} source{sources.length === 1 ? "" : "s"}:</span>
                        <div className="flex flex-wrap gap-1">
                          {sources.slice(0, 3).map((src, i) => (
                            <button
                              key={src.id || i}
                              type="button"
                              onClick={() => setViewSource(src)}
                              className="inline-flex items-center gap-0.5 rounded bg-surface-3 px-1.5 py-0.5 font-mono text-[10px] text-text-secondary hover:bg-surface-4"
                            >
                              <FileText className="h-2.5 w-2.5" />
                              S{src.sessionId}
                            </button>
                          ))}
                          {sources.length > 3 && (
                            <span className="text-[10px] text-text-faint">+{sources.length - 3}</span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* GM Actions Toolbar */}
                  <div className="flex flex-wrap items-center justify-end gap-1.5 pt-1">
                    <Button
                      variant="ghost"
                      onClick={() => openEdit(entity)}
                      data-testid={`edit-card-${entity.id}`}
                      className="px-2 py-1 text-xs"
                    >
                      <Edit3 className="h-3 w-3" />
                      Edit
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => openMerge(entity)}
                      data-testid={`merge-card-${entity.id}`}
                      className="px-2 py-1 text-xs"
                    >
                      <GitMerge className="h-3 w-3" />
                      Merge into…
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => openSplit(entity)}
                      data-testid={`split-card-${entity.id}`}
                      className="px-2 py-1 text-xs"
                    >
                      <Scissors className="h-3 w-3" />
                      Split
                    </Button>
                  </div>
                </div>
              </Panel>
            );
          })}
          </aside>
        </div>
      )}

      {/* Edit Entity Modal */}
      {editEntity && (
        <Modal
          open={Boolean(editEntity)}
          onClose={() => setEditEntity(null)}
          title={`Edit Card: ${editEntity.canonical_name}`}
        >
          <div className="space-y-3">
            <div>
              <label htmlFor="edit-card-name" className="text-xs font-semibold text-text-muted">
                Canonical Name
              </label>
              <Input
                id="edit-card-name"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                className="mt-1 w-full"
                data-testid="edit-card-name-input"
              />
            </div>

            <div>
              <label htmlFor="edit-card-kind" className="text-xs font-semibold text-text-muted">Type</label>
              <select id="edit-card-kind" value={editKind} onChange={(e) => setEditKind(e.target.value)}
                data-testid="edit-card-kind-select"
                className="mt-1 w-full rounded-md border border-surface-4 bg-surface-2 p-2 text-xs text-text-primary">
                {Array.from(new Set([...TYPE_OPTIONS, editKind])).map((kind) => (
                  <option key={kind} value={kind} disabled={!TYPE_OPTIONS.includes(kind)}>{KIND_LABELS[kind] ?? kind}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="edit-card-aliases" className="text-xs font-semibold text-text-muted">
                Aliases (comma separated)
              </label>
              <Input
                id="edit-card-aliases"
                value={editAliases}
                onChange={(e) => setEditAliases(e.target.value)}
                className="mt-1 w-full"
                data-testid="edit-card-aliases-input"
              />
            </div>

            <div>
              <label htmlFor="edit-card-status" className="text-xs font-semibold text-text-muted">
                Status
              </label>
              <Input
                id="edit-card-status"
                value={editStatus}
                onChange={(e) => setEditStatus(e.target.value)}
                className="mt-1 w-full"
                data-testid="edit-card-status-input"
              />
            </div>

            <div>
              <label htmlFor="edit-card-summary" className="text-xs font-semibold text-text-muted">
                Summary
              </label>
              <Textarea
                id="edit-card-summary"
                value={editSummary}
                onChange={(e) => setEditSummary(e.target.value)}
                rows={4}
                className="mt-1 w-full text-xs"
                data-testid="edit-card-summary-input"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setEditEntity(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={() => void handleSaveEdit()}
                disabled={editSaving || !editName.trim()}
                data-testid="save-edit-button"
              >
                {editSaving ? "Saving..." : "Save changes"}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Merge Entity Modal */}
      {mergeEntity && (
        <Modal
          open={Boolean(mergeEntity)}
          onClose={() => setMergeEntity(null)}
          title={`Merge "${mergeEntity.canonical_name}" into another card`}
        >
          <div className="space-y-4">
            <p className="text-xs text-text-muted leading-relaxed">
              Merging will combine all aliases, mention counts, and source citations from{" "}
              <strong className="text-text-primary">{mergeEntity.canonical_name}</strong> into the target card.
              The original card will be archived as merged.
            </p>

            <div>
              <label htmlFor="merge-target-select" className="text-xs font-semibold text-text-muted">
                Target card:
              </label>
              <select
                id="merge-target-select"
                value={mergeTargetId}
                onChange={(e) => setMergeTargetId(e.target.value)}
                className="mt-1 w-full rounded-md border border-surface-4 bg-surface-2 p-2 text-xs text-text-primary focus:border-accent focus:outline-none"
                data-testid="merge-target-select"
              >
                {entities
                  .filter((t) => t.id !== mergeEntity.id)
                  .map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.canonical_name} ({t.kind})
                    </option>
                  ))}
              </select>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setMergeEntity(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={() => void handleSaveMerge()}
                disabled={mergeSaving || !mergeTargetId}
                data-testid="confirm-merge-button"
              >
                {mergeSaving ? "Merging..." : "Confirm Merge"}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Split Entity Modal */}
      {splitEntity && (
        <Modal
          open={Boolean(splitEntity)}
          onClose={() => setSplitEntity(null)}
          title={`Split "${splitEntity.canonical_name}"`}
        >
          <div className="space-y-4">
            <p className="text-xs text-text-muted leading-relaxed">
              Create a new entity by extracting aliases and/or source citations from this card.
            </p>

            <div>
              <label htmlFor="split-new-name" className="text-xs font-semibold text-text-muted">
                New Card Name
              </label>
              <Input
                id="split-new-name"
                value={splitNewName}
                onChange={(e) => setSplitNewName(e.target.value)}
                className="mt-1 w-full"
                data-testid="split-new-name-input"
              />
            </div>

            <div className="space-y-2">
              <span className="text-xs font-semibold text-text-muted">
                Select items to move to new card:
              </span>

              {/* Aliases to split */}
              {splitEntity.aliases.length > 0 && (
                <div className="space-y-1">
                  <span className="text-[11px] font-semibold text-text-faint uppercase">Aliases</span>
                  <div className="space-y-1 max-h-28 overflow-y-auto rounded border border-surface-4 p-2">
                    {splitEntity.aliases.map((alias) => (
                      <label
                        key={alias}
                        className="flex cursor-pointer items-center gap-2 text-xs text-text-primary hover:text-accent-strong"
                      >
                        <input
                          type="checkbox"
                          checked={splitSelectedItems.includes(alias)}
                          onChange={() => toggleSplitItem(alias)}
                          className="rounded border-surface-4 text-accent focus:ring-accent"
                          data-testid={`split-checkbox-${alias}`}
                        />
                        <span>{alias}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}

              {/* Sources to split */}
              {(splitEntity.sources ?? []).length > 0 && (
                <div className="space-y-1">
                  <span className="text-[11px] font-semibold text-text-faint uppercase">Sources</span>
                  <div className="space-y-1 max-h-28 overflow-y-auto rounded border border-surface-4 p-2">
                    {(splitEntity.sources ?? []).map((src) => (
                      <label
                        key={src.id}
                        className="flex cursor-pointer items-center gap-2 text-xs text-text-primary hover:text-accent-strong"
                      >
                        <input
                          type="checkbox"
                          checked={splitSelectedItems.includes(src.id)}
                          onChange={() => toggleSplitItem(src.id)}
                          className="rounded border-surface-4 text-accent focus:ring-accent"
                          data-testid={`split-checkbox-${src.id}`}
                        />
                        <span className="font-mono text-[11px]">S{src.sessionId}: {(src.text || "").slice(0, 40)}…</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setSplitEntity(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={() => void handleSaveSplit()}
                disabled={splitSaving || !splitNewName.trim() || splitSelectedItems.length === 0}
                data-testid="confirm-split-button"
              >
                {splitSaving ? "Splitting..." : "Confirm Split"}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {/* Source View Modal */}
      {viewSource && (
        <Modal
          open={Boolean(viewSource)}
          onClose={() => setViewSource(null)}
          title={`Source Record (Session ${viewSource.sessionId})`}
        >
          <div className="space-y-3">
            <div className="rounded bg-surface-1 p-3 text-xs text-text-primary leading-relaxed font-mono whitespace-pre-wrap">
              {viewSource.text}
            </div>

            {viewSource.quotes && Array.isArray(viewSource.quotes) && viewSource.quotes.length > 0 && (
              <div className="space-y-1 pt-2">
                <span className="text-xs font-semibold text-text-muted">Verbatim Quotes</span>
                <div className="space-y-1">
                  {viewSource.quotes.map((q, i) => (
                    <blockquote
                      key={i}
                      className="border-l-2 border-accent/40 pl-2 text-xs italic text-text-secondary"
                    >
                      "{q.text}" (chunk {q.chunk})
                    </blockquote>
                  ))}
                </div>
              </div>
            )}

            <div className="flex justify-end pt-2">
              <Button variant="ghost" onClick={() => setViewSource(null)}>
                Close
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
