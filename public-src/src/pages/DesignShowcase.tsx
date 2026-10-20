import { useState } from "react";
import { Play, Pause, Square, Scissors, Mic, Sparkles, Skull, Swords, MapPin, Package, CalendarClock } from "lucide-react";
import {
  Panel,
  Button,
  IconButton,
  Tabs,
  Badge,
  Banner,
  Input,
  Select,
  Textarea,
  Toggle,
  Slider,
  Modal,
  Tooltip,
  Section,
  ToastStack,
  EmptyState,
  Skeleton,
  type ToastData,
} from "../components/ui/index.js";

/**
 * Renders every token and primitive in every relevant state, plus two
 * composed examples (recording transport, graph node card) so the operator can
 * judge the system in context. This page is the task 2 deliverable — see
 * the completion comment for the token/import contract tasks 3-6 consume.
 */
export default function DesignShowcase() {
  const [activeTab, setActiveTab] = useState("session");
  const [modalOpen, setModalOpen] = useState(false);
  const [toggleOn, setToggleOn] = useState(true);
  const [toasts, setToasts] = useState<ToastData[]>([]);

  function pushToast(tone: ToastData["tone"]) {
    setToasts((prev) => [...prev, { id: crypto.randomUUID(), tone, message: `${tone} toast fired` }]);
  }

  return (
    <div className="mx-auto max-w-5xl space-y-12 p-8">
      <header className="space-y-2">
        <h1 className="font-display text-4xl text-accent-strong">Dark Arcane — Design Showcase</h1>
        <p className="max-w-2xl text-text-muted">
          Every token and primitive, in every state, for review. Nothing here consumes raw hex — components read
          exclusively from <code className="text-accent">src/styles/tokens.css</code> via Tailwind utilities.
        </p>
      </header>

      {/* ---------- Colour tokens ---------- */}
      <Section title="Colour — surfaces" defaultOpen>
        <div className="grid grid-cols-3 gap-3 sm:grid-cols-6">
          <Swatch className="bg-surface-0" label="surface-0" />
          <Swatch className="bg-surface-1" label="surface-1" />
          <Swatch className="bg-surface-2" label="surface-2" />
          <Swatch className="bg-surface-3" label="surface-3" />
          <Swatch className="bg-surface-4" label="surface-4" />
          <Swatch className="bg-surface-5" label="surface-5" />
        </div>
      </Section>

      <Section title="Colour — accent, ember, state" defaultOpen>
        <div className="grid grid-cols-3 gap-3 sm:grid-cols-6">
          <Swatch className="bg-accent" label="accent" />
          <Swatch className="bg-accent-strong" label="accent-strong" />
          <Swatch className="bg-accent-muted" label="accent-muted" />
          <Swatch className="bg-ember" label="ember" />
          <Swatch className="bg-ember-strong" label="ember-strong" />
          <Swatch className="bg-ember-muted" label="ember-muted" />
          <Swatch className="bg-state-recording" label="state-recording" />
          <Swatch className="bg-state-paused" label="state-paused" />
          <Swatch className="bg-state-error" label="state-error" />
          <Swatch className="bg-state-success" label="state-success" />
        </div>
      </Section>

      <Section title="Colour — entity types (graph nodes)" defaultOpen>
        <div className="grid grid-cols-3 gap-3 sm:grid-cols-5">
          <Swatch className="bg-entity-character" label="character" />
          <Swatch className="bg-entity-item" label="item" />
          <Swatch className="bg-entity-place" label="place" />
          <Swatch className="bg-entity-monster" label="monster" />
          <Swatch className="bg-entity-event" label="event" />
        </div>
      </Section>

      {/* ---------- Type scale ---------- */}
      <Section title="Type scale" defaultOpen>
        <div className="space-y-3">
          <p className="font-display text-4xl">Display / Cinzel — The Sunken Vault</p>
          <p className="font-serif text-2xl italic text-text-muted">Serif / EB Garamond — a whispered warning</p>
          <p className="font-sans text-base">Sans / Inter — chunk transcripts and UI copy render here</p>
          <p className="font-sans text-sm text-text-muted">Small / muted — timestamps, metadata</p>
        </div>
      </Section>

      {/* ---------- Elevation ---------- */}
      <Section title="Elevation & glow" defaultOpen>
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <div className="flex h-20 items-center justify-center rounded-lg bg-surface-2 text-xs shadow-raised-1">raised-1</div>
          <div className="flex h-20 items-center justify-center rounded-lg bg-surface-2 text-xs shadow-raised-2">raised-2</div>
          <div className="flex h-20 items-center justify-center rounded-lg bg-surface-2 text-xs shadow-glow-gold">glow-gold</div>
          <div className="flex h-20 items-center justify-center rounded-lg bg-surface-2 text-xs shadow-glow-error">glow-error</div>
        </div>
      </Section>

      {/* ---------- Buttons ---------- */}
      <Section title="Button" defaultOpen>
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary">Primary</Button>
          <Button variant="record">
            <Mic className="h-4 w-4" /> Record
          </Button>
          <Button variant="secondary">Secondary</Button>
          <Button variant="ghost">Ghost</Button>
          <Button variant="destructive">Destructive</Button>
          <Button variant="primary" disabled>
            Disabled
          </Button>
        </div>
      </Section>

      <Section title="IconButton" defaultOpen>
        <div className="flex items-center gap-3">
          <IconButton icon={<Play className="h-4 w-4" />} label="Play" />
          <IconButton icon={<Pause className="h-4 w-4" />} label="Pause" />
          <IconButton icon={<Sparkles className="h-4 w-4" />} label="Sparkle action" />
          <IconButton icon={<Square className="h-4 w-4" />} label="Stop" disabled />
        </div>
      </Section>

      <Section title="Tabs" defaultOpen>
        <Tabs
          items={[
            { id: "session", label: "Session" },
            { id: "facts", label: "Facts" },
            { id: "characters", label: "Characters" },
          ]}
          activeId={activeTab}
          onChange={setActiveTab}
        />
      </Section>

      <Section title="Badge" defaultOpen>
        <div className="flex flex-wrap gap-2">
          <Badge tone="accent">Accent</Badge>
          <Badge tone="ember">Ember</Badge>
          <Badge tone="success">Success</Badge>
          <Badge tone="error">Error</Badge>
          <Badge tone="neutral">Neutral</Badge>
          <Badge tone="character">Character</Badge>
          <Badge tone="item">Item</Badge>
          <Badge tone="place">Place</Badge>
          <Badge tone="monster">Monster</Badge>
          <Badge tone="event">Event</Badge>
        </div>
      </Section>

      <Section title="Banner" defaultOpen>
        <div className="space-y-2">
          <Banner tone="info">Informational message.</Banner>
          <Banner tone="warning">Toggle disabled while a session is recording.</Banner>
          <Banner tone="error">Chunk transcription failed — retry available.</Banner>
          <Banner tone="loud">TEST MODE ACTIVE — all model calls use cheap test-mode models.</Banner>
        </div>
      </Section>

      <Section title="Form controls" defaultOpen>
        <div className="grid max-w-md gap-4">
          <Input placeholder="Campaign name" />
          <Input placeholder="Invalid input" aria-invalid="true" />
          <Input placeholder="Disabled" disabled />
          <Select defaultValue="graarg">
            <option value="graarg">Graarg the Unwise</option>
            <option value="mireth">Mireth Duskwalker</option>
          </Select>
          <Textarea placeholder="Session notes…" rows={3} />
          <div className="flex items-center gap-4">
            <Toggle label="Test mode" checked={toggleOn} onChange={(e) => setToggleOn(e.target.checked)} />
            <Toggle label="Disabled" disabled />
          </div>
          <Slider defaultValue={60} min={0} max={100} />
        </div>
      </Section>

      <Section title="Modal / Dialog" defaultOpen>
        <Button variant="secondary" onClick={() => setModalOpen(true)}>
          Open modal
        </Button>
        <Modal open={modalOpen} onClose={() => setModalOpen(false)} title="Delete session?">
          <p className="text-sm text-text-muted">This cannot be undone. The session's audio and transcripts will be removed.</p>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => setModalOpen(false)}>
              Delete
            </Button>
          </div>
        </Modal>
      </Section>

      <Section title="Tooltip" defaultOpen>
        <Tooltip content="Cuts the current chunk early">
          <Button variant="secondary">
            <Scissors className="h-4 w-4" /> Cut
          </Button>
        </Tooltip>
      </Section>

      <Section title="Toast" defaultOpen>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={() => pushToast("info")}>
            Fire info
          </Button>
          <Button variant="secondary" onClick={() => pushToast("success")}>
            Fire success
          </Button>
          <Button variant="secondary" onClick={() => pushToast("error")}>
            Fire error
          </Button>
        </div>
        <ToastStack toasts={toasts} onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))} />
      </Section>

      <Section title="Empty state & loading" defaultOpen>
        <div className="grid gap-4 sm:grid-cols-2">
          <EmptyState
            icon={<CalendarClock className="h-8 w-8" />}
            title="No sessions yet"
            description="Start a recording to see chunks appear here."
            action={<Button variant="primary">Start session</Button>}
          />
          <div className="space-y-2">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        </div>
      </Section>

      {/* ---------- Composed example 1: recording transport ---------- */}
      <Section title="Composed example — recording transport (discipline zone)" defaultOpen>
        <Panel className="flex items-center gap-4 p-4">
          <Button variant="record" className="h-12 min-w-32 text-base">
            <Mic className="h-5 w-5" /> Recording
          </Button>
          <IconButton icon={<Pause className="h-5 w-5" />} label="Pause" className="h-11 w-11" />
          <IconButton icon={<Square className="h-5 w-5" />} label="Stop" className="h-11 w-11" />
          <IconButton icon={<Scissors className="h-5 w-5" />} label="Cut chunk" className="h-11 w-11" />
          <div className="ml-4 flex-1">
            <div className="h-2 w-full overflow-hidden rounded-full bg-surface-4">
              <div className="h-full w-2/3 rounded-full bg-state-recording" />
            </div>
            <p className="mt-1 text-xs text-text-muted">Mic level — live</p>
          </div>
          <Badge tone="error">● REC 00:42</Badge>
        </Panel>
        <p className="mt-2 text-xs text-text-faint">
          No decorative motion, ≥44px hit targets, colour used only for recording/paused/error state.
        </p>
      </Section>

      {/* ---------- Composed example 2: graph node card ---------- */}
      <Section title="Composed example — graph node card" defaultOpen>
        <Panel className="max-w-sm p-4 shadow-raised-2">
          <div className="flex items-start gap-3">
            <div className="flex h-14 w-14 items-center justify-center rounded-full border-2 border-entity-character bg-surface-3 text-entity-character">
              <Swords className="h-6 w-6" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <h3 className="truncate font-display text-lg text-text-primary">Graarg the Unwise</h3>
                <Badge tone="character">Character</Badge>
              </div>
              <p className="mt-1 text-sm text-text-muted">Half-orc barbarian, party's front line.</p>
              <ul className="mt-3 space-y-1 text-sm">
                <li className="flex items-center gap-1.5 text-text-muted">
                  <MapPin className="h-3.5 w-3.5 text-entity-place" /> located at <span className="text-text-primary">Sunken Vault</span>
                </li>
                <li className="flex items-center gap-1.5 text-text-muted">
                  <Package className="h-3.5 w-3.5 text-entity-item" /> carries <span className="text-text-primary">Axe of Sundering</span>
                </li>
                <li className="flex items-center gap-1.5 text-text-muted">
                  <Skull className="h-3.5 w-3.5 text-entity-monster" /> fought <span className="text-text-primary">the Bone Warden</span>
                </li>
              </ul>
            </div>
          </div>
        </Panel>
      </Section>
    </div>
  );
}

function Swatch({ className, label }: { className: string; label: string }) {
  return (
    <div className="space-y-1">
      <div className={`h-14 rounded-md border border-surface-5 ${className}`} />
      <p className="text-xs text-text-faint">{label}</p>
    </div>
  );
}
