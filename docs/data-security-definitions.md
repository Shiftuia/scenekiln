# Scenekiln — data security definitions document (Israel, PPL Regs 2017)

Status: draft, not legal advice. Written from what the code actually does
(grep-verified against `main`), for the level the Privacy Protection
(Data Security) Regulations 5777-2017 actually require of us — see the
research this implements: `the operator's Israeli privacy notes (not in this repository)`
and the earlier `scenekiln-privacy-posture.md`.

## Which security level applies, and why

"Database managed by an individual" (Reg. 1 definition): a database managed
by an individual or a corporation owned by an individual, with the
individual plus at most two more authorized users, under 10,000 data
subjects, not held under a professional duty of confidentiality, and not
mainly for collecting data to pass to a third party.

Scenekiln's hosted instance today: one operator (the project owner), one deploying agent
(Butters) with server access — two authorized users, not three. No
professional confidentiality duty applies. The product's purpose is running
D&D sessions, not brokering data. Player counts are nowhere close to 10,000.
**This is a database managed by an individual.** If the hosted instance ever
grows past 10,000 accounts, or a third operator gets server/DB access, this
document must be redone at "basic" security level (Reg. 21(3)) — that tier
adds a written data security procedure, biannual password rotation, and a
few other obligations this document does not cover.

Only Regulations 1, 2, 6(a), 9(a), 11(a), 12 to 14 and 20 apply to this
level (Reg. 21(4)). What follows maps each to what's already built.

## Reg. 2 — database definitions document (this document)

1. **General description of the data collection and usage activity.**
   Scenekiln records tabletop game sessions (audio), transcribes them,
   analyzes the transcript to decide when to generate a new scene image for
   a TV display, and after a session ends extracts a fact graph (characters,
   places, items, events) for the campaign. Self-host: the operator running
   `docker compose up` is both controller and sole user. Hosted (not yet
   launched): accounts with email sign-in, one balance each.
2. **Purposes.** Running and archiving a tabletop campaign for the table
   that played it: live scene generation during play, and after-session
   recap/fact-graph browsing.
3. **Types of data.** Account email (hosted only); campaign membership;
   session audio (transient); transcripts (retained per
   `TRANSCRIPT_RETENTION_DAYS`, `src/session/transcript-retention.ts`);
   scene analysis text and generated images; the fact graph
   (`src/facts/types.ts`); recording-consent confirmations
   (`recording_consents` table, `migrations/0020_privacy.sql`); billing
   ledger entries (hosted only, `migrations/0005_billing_audit.sql`).
4. **Cross-border transfer.** Audio and transcript text are sent to
   OpenRouter and/or Groq (US-based) for transcription, scene analysis, and
   image/TTS generation — see `src/transcription/`, `src/llm/`, `src/tts/`.
   Purpose: the pipeline steps listed above. No formal DPA with these
   providers has been reviewed yet (open item — see the launch-readiness
   report). Object storage (Cloudflare R2, when `STORAGE_DRIVER=s3`) is
   configured per-deployment; the operator sets the region.
5. **Processor activity.** OpenRouter/Groq act as processors for the calls
   above; the underlying model providers they route to are sub-processors,
   not directly contracted by Scenekiln.
6. **Main security risks and mitigations.**
   - Raw audio is the highest-sensitivity artifact (everyone at the table's
     voice). Mitigated by default deletion right after transcription
     (`DELETE_AUDIO_AFTER_PROCESSING=true`, `src/config.ts`).
   - Transcripts accumulate indefinitely by default in most deployments;
     mitigated by `TRANSCRIPT_RETENTION_DAYS` (default 365,
     `src/session/transcript-retention.ts`), deleting only the transcript
     text, not the scene image or extracted facts.
   - Secrets (DB password, OpenRouter/Groq keys) live in an untracked `.env`
     (`docker-compose.yml`, `.env.example`) — never committed, never logged.
   - Self-host has no login: anyone who can reach the page can use it. The
     documented mitigation is deployment placement (put it somewhere only
     your table can reach — landing page copy, `public/index.html`), not an
     app-level control.
7. **Database manager / processor / data security officer.** Manager: the operator
   (self-host: the operator running the instance). Processor: none beyond
   the third-party providers in item 4. Data security officer: not
   required at this level (Reg. 21(4) does not include Reg. 3) and none
   appointed.

Reg. 2(b)/(c): review this document annually, or sooner after a material
change to what's collected/sent/kept or after a security incident.

## Reg. 6(a) — physical protection

Server/DB run on operator-controlled infrastructure (self-host: whatever
the operator's Docker host is; hosted: the operator's deployment target).
No shared physical access; standard host-level protections apply. No
additional documentation required at this level.

## Reg. 9(a) — access control

Only authorized users (the operator, and Butters for deploys) use the
database and its systems. Hosted-mode end users authenticate via
passwordless magic-link email sign-in (`src/identity/auth-routes.ts`);
sessions are DB-backed and revocable (`web_sessions` table). Self-host has
no login by design (single-owner instance).

## Reg. 11(a) — documenting security incidents

Any discovered event raising concern about unauthorized access, data
integrity breach, or authorization deviation must be documented, based on
available logs where possible. No formal incident log exists yet — this is
a process gap, not a code gap: create one before the hosted launch (a
dated note is enough at this security level; Reg. 11(b)-(d)'s escalation
and Registrar-notification duties do not apply to a database managed by an
individual, Reg. 21(4)).

## Reg. 12–14 — portable devices, secure system management, network security

- Portable devices: no database copies are made to laptops/phones as a
  matter of process; the DB lives only on the deployment host.
- System management: dependencies are updated via normal `npm`
  maintenance; no unsupported/unpatched components are knowingly run.
- Network security: the app is served over HTTPS in front of Traefik in
  the hosted deployment; DB connections are loopback-only in
  the reference `docker-compose.yml` (`127.0.0.1:5432:5432`), not exposed
  on the LAN.

## Reg. 20 — Registrar guidance documents

Not applicable — no Registrar guidance document has been adopted for this
database.

## What this document is not

It does not cover GDPR obligations (tracked separately — see
`scenekiln-israel-privacy-minimum.md`'s GDPR section) and it is not a
substitute for legal review before the hosted launch.
