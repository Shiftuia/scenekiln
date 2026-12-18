/**
 * Per-slot voice check-in phrase, replacing the single
 * hardcoded line every slot used to read. A pure function of the slot's own
 * names + campaign language — no LLM, no randomness — so the phrase is
 * stable across requests and only ever changes when a name is edited. The
 * server is the only place this runs (GET .../rollcall includes the result
 * per slot); the client just renders what it's given, so server and client
 * can never disagree about what each person is supposed to say.
 *
 * Only ru/en are localized today; any other BCP-47 language tag (e.g. "he")
 * falls back to the English templates rather than erroring — campaign
 * language is a free-form STT hint (src/types.ts), not a closed enum.
 */
export interface RollcallPhraseInput {
  characterName: string;
  playerName?: string;
  isHost?: boolean;
}

interface PhraseTemplates {
  host: string;
  withPlayer: (player: string, character: string) => string;
  withoutPlayer: (character: string) => string;
}

// Intentional Russian: the "ru" templates are the spoken check-in phrases for Russian-language campaigns.
const TEMPLATES: Record<"ru" | "en", PhraseTemplates> = {
  ru: {
    host: "Я ведущий, и сегодня я рассказываю историю.",
    withPlayer: (player, character) => `Меня зовут ${player}, мой персонаж — ${character}, и мы снова за столом.`,
    withoutPlayer: (character) => `Мой персонаж — ${character}, и мы снова за столом.`,
  },
  en: {
    host: "I am the host, and today I'm telling the story.",
    withPlayer: (player, character) => `My name is ${player}, my character is ${character}, and we're back at the table.`,
    withoutPlayer: (character) => `My character is ${character}, and we're back at the table.`,
  },
};

function templatesFor(language: string): PhraseTemplates {
  return language.toLowerCase().startsWith("ru") ? TEMPLATES.ru : TEMPLATES.en;
}

export function buildRollcallPhrase(input: RollcallPhraseInput, language: string): string {
  const templates = templatesFor(language);
  if (input.isHost) return templates.host;
  return input.playerName?.trim()
    ? templates.withPlayer(input.playerName.trim(), input.characterName.trim())
    : templates.withoutPlayer(input.characterName.trim());
}

/** Counts words, ignoring standalone punctuation tokens (e.g. a bare em dash) — used by the ≥5-word guard test over every template. */
export function countWords(text: string): number {
  return text.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
}
