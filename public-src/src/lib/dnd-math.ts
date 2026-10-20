/** D&D 5e math helpers — ported verbatim from public/characters/app.js. */

export function abilityMod(score: number): number {
  return Math.floor((score - 10) / 2);
}

export function fmtMod(n: number): string {
  return n >= 0 ? `+${n}` : `${n}`;
}

export function proficiencyBonusForLevel(level: number): number {
  return 2 + Math.floor((level - 1) / 4);
}

export function getProfBonus(character: CharacterSheet): number {
  return character.proficiencyBonus ?? proficiencyBonusForLevel(character.level ?? 1);
}

export function attackBonus(weapon: Weapon, character: CharacterSheet): number {
  const mod = abilityMod(character.abilities[weapon.abilityUsed] ?? 10);
  return mod + (weapon.proficient ? getProfBonus(character) : 0) + (weapon.bonus || 0);
}

export function damageString(weapon: Weapon, character: CharacterSheet): string {
  const mod = abilityMod(character.abilities[weapon.abilityUsed] ?? 10) + (weapon.damageBonus || 0) + (weapon.bonus || 0);
  const modPart = mod !== 0 ? fmtMod(mod) : "";
  return `${weapon.damageDice}${modPart} ${weapon.damageType || ""}`.trim();
}

export function breakdownString(weapon: Weapon, character: CharacterSheet): string {
  const abilMod = abilityMod(character.abilities[weapon.abilityUsed] ?? 10);
  const abilLabel = ABILITY_LABELS[weapon.abilityUsed] || weapon.abilityUsed;
  const prof = weapon.proficient ? getProfBonus(character) : 0;
  const magic = weapon.bonus || 0;
  const dmgBonus = weapon.damageBonus || 0;

  const hitParts = [`${abilLabel} ${fmtMod(abilMod)}`];
  if (prof) hitParts.push(`Prof ${fmtMod(prof)}`);
  if (magic) hitParts.push(`Magic ${fmtMod(magic)}`);

  const dmgParts = [`${abilLabel} ${fmtMod(abilMod)}`];
  if (magic) dmgParts.push(`Magic ${fmtMod(magic)}`);
  if (dmgBonus) dmgParts.push(`Bonus ${fmtMod(dmgBonus)}`);

  return `Hit: ${hitParts.join(" + ")} | Dmg: ${weapon.damageDice} + (${dmgParts.join(" + ")})`;
}

export function saveBonus(entry: SavingThrow, character: CharacterSheet): number {
  const mod = abilityMod(character.abilities[entry.ability] ?? 10);
  return mod + (entry.proficient ? getProfBonus(character) : 0);
}

export function skillBonus(entry: Skill, character: CharacterSheet): number {
  const mod = abilityMod(character.abilities[entry.ability] ?? 10);
  const prof = getProfBonus(character);
  if (entry.expertise) return mod + prof * 2;
  if (entry.proficient) return mod + prof;
  return mod;
}

export const ABILITY_LABELS: Record<string, string> = { str: "STR", dex: "DEX", con: "CON", int: "INT", wis: "WIS", cha: "CHA" };

export interface Weapon {
  name: string;
  properties?: string;
  abilityUsed: string;
  proficient?: boolean;
  bonus?: number;
  damageBonus?: number;
  damageDice: string;
  damageType?: string;
}

export interface SavingThrow {
  ability: string;
  proficient?: boolean;
}

export interface Skill {
  name: string;
  ability: string;
  proficient?: boolean;
  expertise?: boolean;
}

export interface SpellSlotLevel {
  max: number;
  used: number;
}

export interface Feature {
  name: string;
  description?: string;
  group?: boolean;
  uses?: { max: number; used: number; per?: string };
}

export interface InventoryItem {
  name: string;
  qty?: number;
  used?: boolean;
}

export interface CharacterSheet {
  name: string;
  race?: string;
  class?: string;
  level?: number;
  proficiencyBonus?: number;
  ac?: number;
  imageUrl?: string;
  abilities: Record<string, number>;
  hp: { current: number; max: number; temp?: number };
  savingThrows?: SavingThrow[];
  skills?: Skill[];
  weapons?: Weapon[];
  spellSlots?: Record<string, SpellSlotLevel>;
  features?: Feature[];
  inventory?: InventoryItem[];
}
