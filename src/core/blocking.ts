/** Blocking: where people and things are, line by line. The model lists zones, things and the actions of the script;
 * the program applies each action's preconditions and effects, so "acts on a thing in another zone without moving"
 * and "uses a thing he does not hold" become findings, and every clip can start from the state of its first line.
 * Browser-safe. */
import type { BlockingKind, LogicBlocking, LogicFinding, Posture, Revision } from '../types';
import type { LineRef } from './logic';
import { dialoguePositions, labelOnly, normalizeSpeakerName, scriptLines } from './scriptLines';

export class BlockingError extends Error {}
const reject = (message: string): never => { throw new BlockingError(message); };
const record = (value: unknown, label: string): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : reject(`${label}格式无效。`);
const list = (value: unknown, label: string, max: number): unknown[] => value === undefined || value === null ? [] : Array.isArray(value) && value.length <= max ? value : reject(`${label}需为不超过 ${max} 项的列表。`);
// Text that reaches a clip prompt must not contain prompt syntax.
const UNSAFE = /[<>]|\[\s*shot\b/iu;
const CJK = /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/u;
const text = (value: unknown, label: string, max: number): string => {
  const t = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : '';
  if (!t || t.length > max) return reject(`${label}需为 1–${max} 个字符的文字。`);
  if (UNSAFE.test(t)) return reject(`${label}不能含有 <、> 或 [Shot。`);
  return t;
};
const optText = (value: unknown, label: string, max: number): string | null => value === undefined || value === null || value === '' ? null : text(value, label, max);
const KINDS: BlockingKind[] = ['at', 'move', 'stand', 'sit', 'take', 'put', 'give', 'use', 'condition', 'recover'];
const POSTURES: Posture[] = ['standing', 'sitting', 'lying', 'kneeling'];

interface Index { at(ref: string): LineRef | undefined; text(ref: string): string }

/** One validator for the model's blocking. `ref` checks a line reference of the revision. */
export function parseBlocking(value: unknown, ref: (v: unknown, label: string) => string, coverage?: string[], scenes?: string[]): LogicBlocking {
  const row = record(value, '走位');
  const zones = list(row.zones, '区域', 40).map((item, i) => {
    const z = record(item, `第 ${i + 1} 个区域`);
    if (typeof z.id !== 'string' || !/^z\d{1,3}$/u.test(z.id)) reject(`第 ${i + 1} 个区域的编号应为 z1、z2 这样的编号。`);
    return {id: z.id as string, name: text(z.name, `区域 ${String(z.id)} 的名字`, 60), en: text(z.en, `区域 ${String(z.id)} 的英文`, 120)};
  });
  const zoneIds = new Set(zones.map(z => z.id));
  if (zoneIds.size !== zones.length) reject('区域编号重复。');
  const zone = (v: unknown, label: string): string | null => v === undefined || v === null || v === '' ? null : typeof v === 'string' && zoneIds.has(v) ? v : reject(`${label}的区域 ${String(v)} 不在区域表里。`);
  const things = list(row.things, '东西', 60).map((item, i) => {
    const t = record(item, `第 ${i + 1} 样东西`);
    if (typeof t.id !== 'string' || !/^t\d{1,3}$/u.test(t.id)) reject(`第 ${i + 1} 样东西的编号应为 t1、t2 这样的编号。`);
    const id = t.id as string, holder = optText(t.holder, `东西 ${id} 的持有人`, 60);
    // A thing in someone's hands is with them, wherever the model also placed it.
    const place = holder ? (zone(t.zone, `东西 ${id}`), null) : zone(t.zone, `东西 ${id}`);
    const placement = holder ? null : optText(t.placement, `东西 ${id} 的摆放方式`, 120);
    return {id, name: text(t.name, `东西 ${id} 的名字`, 60), en: text(t.en, `东西 ${id} 的英文`, 120), ref: ref(t.ref, `东西 ${id} 第一次出现`), zone: place, holder, ...(placement ? {placement} : {})};
  });
  const thingIds = new Set(things.map(t => t.id));
  if (thingIds.size !== things.length) reject('东西编号重复。');
  const thing = (v: unknown, label: string): string | null => v === undefined || v === null || v === '' ? null : typeof v === 'string' && thingIds.has(v) ? v : reject(`${label}的东西 ${String(v)} 不在东西表里。`);
  const event = (item: unknown, label: string, lineRef?: string) => {
    const e = record(item, label), kind = e.kind as BlockingKind;
    label = `${label}（${String(e.kind)}）`;
    if (!KINDS.includes(kind)) reject(`动作类型只能是 ${KINDS.join('、')}。`);
    const posture = e.posture === undefined || e.posture === null || e.posture === '' ? null : POSTURES.includes(e.posture as Posture) ? e.posture as Posture : reject(`posture 只能是 ${POSTURES.join('、')}。`);
    const placement = optText(e.placement, `${label}的摆放方式`, 120);
    const out = {ref: lineRef ?? ref(e.ref, label), who: text(e.who, `${label}的人物`, 60), kind, zone: zone(e.zone, label), posture, thing: thing(e.thing, label), with: thing(e.with, label), to: optText(e.to, `${label}的接收人`, 60), state: optText(e.state, `${label}的状态`, 80), ...(placement ? {placement} : {})};
    if (kind === 'move' && !out.zone) reject(`${label}要写走到哪个区域（zone）。`);
    if (['take', 'put', 'give', 'use'].includes(kind) && !out.thing) reject(`${label}要写对哪样东西（thing）。`);
    if (kind === 'give' && !out.to) reject(`${label}要写递给谁（to）。`);
    if ((kind === 'condition' || kind === 'recover') && !out.state) reject(`${label}要写人物的状况（state），例如 "a burned right palm"。`);
    return out;
  };
  // The model answers line by line (`lines`), so the program can tell a skipped line from a line without a change.
  let events: LogicBlocking['events'];
  if (row.lines !== undefined && row.lines !== null) {
    const seen = new Set<string>();
    events = list(row.lines, '逐行走位', 600).flatMap((item, i) => {
      const l = record(item, `逐行走位第 ${i + 1} 项`), at = ref(l.ref, `逐行走位第 ${i + 1} 项`);
      seen.add(at);
      // Every object a line shows is in the thing list, so each one is asked why it is where it is.
      if (coverage && !Array.isArray(l.mentions)) reject(`${at} 要写 mentions：这一行画面里出现的每一样东西的编号，没有就写 []。`);
      for (const m of list(l.mentions, `${at} 出现的东西`, 20)) if (typeof m !== 'string' || !thingIds.has(m)) reject(`${at} 出现的东西 ${String(m)} 不在东西表里；这一行写到的每样东西都要先列进 things。`);
      return list(l.events, `${at} 的动作`, 12).map((e, j) => event(e, `${at} 的第 ${j + 1} 个动作`, at));
    });
    const missing = (coverage ?? []).filter(r => !seen.has(r));
    if (missing.length) reject(`逐行走位漏了 ${missing.length} 个动作行：${missing.slice(0, 12).join('、')}${missing.length > 12 ? '……' : ''}。user.blockingLines 里的每一行都要有一项，没有变化就写 "events": []。`);
  } else {
    if (coverage?.length) reject('走位需要按 user.blockingLines 逐行填写 lines。');
    events = list(row.events, '动作', 300).map((item, i) => event(item, `第 ${i + 1} 个动作`));
  }
  // One fixed layout per place, so every clip of a scene builds the same room.
  const sceneIds = scenes ?? [];
  const sets = list(row.sets, '场景布局', 30).map((item, i) => {
    const s = record(item, `第 ${i + 1} 个场景布局`);
    if (typeof s.id !== 'string' || !/^set\d{1,3}$/u.test(s.id)) reject(`第 ${i + 1} 个场景布局的编号应为 set1、set2 这样的编号。`);
    const id = s.id as string;
    const inScenes = list(s.scenes, `布局 ${id} 的场景`, 60).map(x => typeof x === 'string' && (!scenes || sceneIds.includes(x)) ? x : reject(`布局 ${id} 的场景 ${String(x)} 不在剧本里。`));
    const inZones = list(s.zones, `布局 ${id} 的区域`, 40).map(x => typeof x === 'string' && zoneIds.has(x) ? x : reject(`布局 ${id} 的区域 ${String(x)} 不在区域表里。`));
    return {id, name: text(s.name, `布局 ${id} 的名字`, 60), en: text(s.en, `布局 ${id} 的英文布局`, 700), scenes: inScenes, zones: inZones};
  });
  if (coverage && scenes) {
    const placed = new Set(sets.flatMap(s => s.scenes)), missing = scenes.filter(id => !placed.has(id));
    if (missing.length) reject(`场景布局漏了场景 ${missing.join('、')}：每一场都要归到一个 sets 里。`);
    if (sets.flatMap(s => s.scenes).length !== placed.size) reject('同一场不能同时属于两个场景布局。');
  }
  return {...(sets.length ? {sets} : {}), zones, things, events};
}

/** The fixed layout of a scene's place, if the blocking has one. */
export const sceneSet = (blocking: LogicBlocking, sceneId: string) => blocking.sets?.find(s => s.scenes.includes(sceneId));

/** Written text shown in an action line: a quoted span after a colon or a space, as on a screen, label, note or sign. */
const WRITTEN = /["“「『][^"”」』]{6,}["”」』]|(?:^|[\s:：(（])['‘][^'’]{10,}['’]/u;
/** The lines whose facts the model must answer for: every spoken line, and every action line that shows written text. */
export function statementRefs(revision: Pick<Revision, 'scenes'>): string[] {
  return revision.scenes.flatMap(scene => {
    const lines = scriptLines(scene.content), dialogue = dialoguePositions(scene.content);
    return lines.flatMap((line, i) => dialogue.has(i + 1) || (!(labelOnly(line) && dialogue.has(i + 2)) && WRITTEN.test(line)) ? [`${scene.id}:${i + 1}`] : []);
  });
}

/** The lines the model must answer for: every non-blank line that is not dialogue or a speaker label. */
export function actionRefs(revision: Pick<Revision, 'scenes'>): string[] {
  return revision.scenes.flatMap(scene => {
    const lines = scriptLines(scene.content), dialogue = dialoguePositions(scene.content);
    return lines.flatMap((line, i) => dialogue.has(i + 1) || (labelOnly(line) && dialogue.has(i + 2)) ? [] : [`${scene.id}:${i + 1}`]);
  });
}

export interface PersonState { zone: string | null; posture: Posture | null; since: string | null }
export interface ThingState { zone: string | null; holder: string | null; state: string | null; placement?: string | null }
/** People by normalized name, things by ID. */
export interface SceneState { people: Map<string, PersonState>; things: Map<string, ThingState>; conditions: Map<string, string[]> }
const clone = (s: SceneState): SceneState => ({people: new Map([...s.people].map(([k, v]) => [k, {...v}])), things: new Map([...s.things].map(([k, v]) => [k, {...v}])), conditions: new Map([...s.conditions].map(([k, v]) => [k, [...v]]))});
const key = normalizeSpeakerName;
const quote = (t: string, max = 80) => { const s = t.trim(); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
const POSTURE_ZH: Record<Posture, string> = {standing: '站着', sitting: '坐着', lying: '躺着', kneeling: '跪着'};

/** Applies every action in script order. `before(sceneId, line)` is the state just before that line;
 * people are placed anew in every scene (by their `at`), what they hold carries over. */
export function foldBlocking(blocking: LogicBlocking, revision: Pick<Revision, 'scenes'>, index: Index): {findings: LogicFinding[]; before(sceneId: string, line: number): SceneState | undefined} {
  const zones = new Map(blocking.zones.map(z => [z.id, z])), things = new Map(blocking.things.map(t => [t.id, t]));
  const findings: LogicFinding[] = [], snapshots = new Map<string, SceneState>();
  const zoneName = (id: string | null) => id ? zones.get(id)?.name ?? id : '不明的地方';
  const thingName = (id: string) => things.get(id)?.name ?? id;
  const line = (ref: string) => `“${quote(index.text(ref))}”（${ref}）`;
  const names = new Map<string, string>();
  const order = (ref: string) => { const r = index.at(ref)!; return r.scene * 10_000 + r.line; };
  const events = blocking.events.map((e, i) => ({e, i})).sort((a, b) => order(a.e.ref) - order(b.e.ref) || a.i - b.i).map(x => x.e);
  for (const e of events) { if (!names.has(key(e.who))) names.set(key(e.who), e.who); if (e.to && !names.has(key(e.to))) names.set(key(e.to), e.to); }
  const state: SceneState = {people: new Map(), things: new Map(blocking.things.map(t => [t.id, {zone: t.zone, holder: t.holder ? key(t.holder) : null, state: null, ...(t.placement ? {placement: t.placement} : {})}])), conditions: new Map()};
  const add = (kind: LogicFinding['kind'], ref: string, subject: string, title: string, detail: string, fix: string) => {
    const id = `${kind}:${ref}:${quote(subject, 40)}`;
    if (!findings.some(f => f.id === id)) findings.push({id, kind, ref, title, detail, fix});
  };
  const person = (who: string) => { const k = key(who); let p = state.people.get(k); if (!p) { p = {zone: null, posture: null, since: null}; state.people.set(k, p); } return p; };
  const since = (p: PersonState) => p.since ? `（${line(p.since)}）` : '';

  revision.scenes.forEach((scene, sceneIndex) => {
    const mine = events.filter(e => index.at(e.ref)!.scene === sceneIndex);
    state.people = new Map();
    // `at` says where the scene first shows a person: they are there from the start of the scene.
    const first = new Map<string, (typeof events)[number]>();
    for (const e of mine) if (!first.has(key(e.who))) first.set(key(e.who), e);
    for (const [k, e] of first) if (e.kind === 'at') state.people.set(k, {zone: e.zone, posture: e.posture, since: e.ref});
    const count = scriptLines(scene.content).length;
    for (let n = 1; n <= count; n++) {
      const ref = `${scene.id}:${n}`;
      snapshots.set(ref, clone(state));
      for (const e of mine.filter(x => x.ref === ref)) {
        const p = person(e.who), who = e.who, k = key(who);
        const target = e.thing ? state.things.get(e.thing)! : undefined, tName = e.thing ? thingName(e.thing) : '';
        // Reach: in the person's hands, or in the zone the person is in. Unknown positions are never findings.
        const reach = (): {ok: true} | {ok: false; where: string} => {
          if (!target) return {ok: true};
          if (target.holder) {
            if (target.holder === k) return {ok: true};
            const other = state.people.get(target.holder);
            return !other?.zone || !p.zone || other.zone === p.zone ? {ok: true} : {ok: false, where: `${names.get(target.holder) ?? target.holder} 手里（在${zoneName(other.zone)}）`};
          }
          return !target.zone || !p.zone || target.zone === p.zone ? {ok: true} : {ok: false, where: zoneName(target.zone)};
        };
        const outOfReach = (verb: string) => {
          const r = reach();
          if (r.ok) return;
          add('out_of_reach', ref, `${who}:${tName}`, `${who} 在${zoneName(p.zone)}，够不着“${quote(tName, 30)}”`,
            `${line(ref)}：${who} 要${verb}“${tName}”，可这时 ${who} 在${zoneName(p.zone)}${since(p)}，“${tName}”在${r.where}。正文没有写 ${who} 走过去。看得见不等于够得着，观众会问 ${who} 是怎么碰到的；分镜和视频也只能凭空补一段走位。`,
            `在这一行之前加一个走过去的动作（比如“${who} 走到${target?.zone ? zoneName(target.zone) : '那里'}”），或者把“${tName}”放到 ${who} 身边。`);
        };
        const holds = (id: string) => state.things.get(id)!.holder === k;
        const known = (id: string) => { const t = state.things.get(id)!; return !!(t.holder || t.zone); };
        const notHolding = (id: string, verb: string) => {
          if (holds(id) || !known(id)) return;
          const t = state.things.get(id)!, name = thingName(id);
          add('not_holding', ref, `${who}:${name}`, `${who} ${verb}“${quote(name, 30)}”，可手里没有它`,
            `${line(ref)}：${who} ${verb}“${name}”，可在这之前它${t.holder ? `在 ${names.get(t.holder) ?? t.holder} 手里` : `放在${zoneName(t.zone)}`}，正文没有写 ${who} 拿起它。`,
            `在这之前加一句 ${who} 拿起或接过“${name}”，或者改成用 ${who} 手里已有的东西。`);
        };
        switch (e.kind) {
          case 'at':
            if (p.since && p.since !== ref && ((e.zone && p.zone && e.zone !== p.zone) || (e.posture && p.posture && e.posture !== p.posture))) {
              const change = e.zone && p.zone && e.zone !== p.zone ? `从${zoneName(p.zone)}到了${zoneName(e.zone)}` : `从${POSTURE_ZH[p.posture!]}变成了${POSTURE_ZH[e.posture!]}`;
              add('no_move', ref, who, `${who} ${change}，中间没有动作`, `${line(ref)}：${who} 之前${since(p)}${p.posture ? POSTURE_ZH[p.posture] : ''}在${zoneName(p.zone)}，这里${change}，正文没有写起身或走过去。镜头之间人物不会自己换位置。`, `在这之前加一个起身或走过去的动作，或者让 ${who} 留在原处。`);
            }
            if (e.zone) p.zone = e.zone;
            if (e.posture) p.posture = e.posture;
            p.since = ref;
            break;
          case 'move':
            // Walking means standing; an earlier seat needs no separate "stands up".
            p.zone = e.zone; p.since = ref; p.posture = 'standing';
            break;
          case 'stand': p.posture = 'standing'; break;
          case 'sit':
            if (e.zone && p.zone && e.zone !== p.zone) add('out_of_reach', ref, `${who}:${e.zone}`, `${who} 在${zoneName(p.zone)}，却坐到了${zoneName(e.zone)}`, `${line(ref)}：${who} 这时在${zoneName(p.zone)}${since(p)}，正文没有写 ${who} 走到${zoneName(e.zone)}。`, `在这之前加一个走过去的动作，或者让 ${who} 就地坐下。`);
            p.posture = 'sitting';
            if (e.zone) { p.zone = e.zone; p.since = ref; }
            break;
          case 'take':
            outOfReach('拿起');
            target!.holder = k; target!.zone = null; target!.placement = null;
            break;
          case 'put': {
            notHolding(e.thing!, '放下');
            if (e.zone && p.zone && e.zone !== p.zone) add('out_of_reach', ref, `${who}:${tName}:${e.zone}`, `${who} 在${zoneName(p.zone)}，却把“${quote(tName, 30)}”放到了${zoneName(e.zone)}`, `${line(ref)}：${who} 这时在${zoneName(p.zone)}${since(p)}，正文没有写 ${who} 走到${zoneName(e.zone)}。`, `在这之前加一个走过去的动作，或者让 ${who} 放在身边。`);
            target!.holder = null; target!.zone = e.zone ?? p.zone ?? target!.zone; target!.placement = e.placement ?? null;
            break;
          }
          case 'give': {
            notHolding(e.thing!, '递出');
            const q = state.people.get(key(e.to!));
            if (q?.zone && p.zone && q.zone !== p.zone) add('out_of_reach', ref, `${who}:${e.to}:${tName}`, `${who} 把“${quote(tName, 30)}”递给 ${e.to}，可两人不在一处`, `${line(ref)}：${who} 在${zoneName(p.zone)}${since(p)}，${e.to} 在${zoneName(q.zone)}${since(q)}，正文没有写谁走过去。`, `在这之前让其中一人走过去。`);
            target!.holder = key(e.to!); target!.zone = null; target!.placement = null;
            break;
          }
          case 'use':
            outOfReach('碰到');
            if (e.with) notHolding(e.with, '要用');
            if (e.state) target!.state = e.state;
            if (e.placement && !target!.holder) target!.placement = e.placement;
            break;
          // Conditions last across scenes until the script ends them.
          case 'condition': { const list = state.conditions.get(k) ?? []; if (!list.includes(e.state!)) list.push(e.state!); state.conditions.set(k, list); break; }
          case 'recover': { const list = (state.conditions.get(k) ?? []).filter(c => c !== e.state); if (list.length) state.conditions.set(k, list); else state.conditions.delete(k); break; }
        }
      }
    }
  });
  return {findings, before: (sceneId, n) => { const s = snapshots.get(`${sceneId}:${n}`); return s ? clone(s) : undefined; }};
}

const sentence = (t: string) => /[.!?]$/u.test(t) ? t : `${t}.`;
const english = (t: string | null | undefined): t is string => !!t && !CJK.test(t) && !UNSAFE.test(t);
const thingPhrase = (t: {en: string}, s: ThingState) => `${t.en.replace(/[.]$/u, '')}${english(s.state) ? ` (${s.state})` : ''}`;

/** The English opening state of a clip for the people in it: zone, posture, what each holds, and the things within
 * their reach. Pieces without English text are left out and reported. */
export function openingState(blocking: LogicBlocking, state: SceneState, people: {key: string; name: string}[], revealed: (thingRef: string) => boolean = () => true, prefix = 'Continuity at the start of this clip:'): {text: string; missing: string[]} {
  const zones = new Map(blocking.zones.map(z => [z.id, z])), parts: string[] = [], missing: string[] = [];
  // A thing the script has not shown yet stays out of the picture, wherever it already is.
  const things = new Map(blocking.things.filter(t => revealed(t.ref)).map(t => [t.id, t]));
  state = {...state, things: new Map([...state.things].filter(([id]) => things.has(id)))};
  const zoneEn = (id: string | null) => { const z = id ? zones.get(id) : undefined; if (z && !english(z.en)) missing.push(z.name); return z && english(z.en) ? z.en.replace(/[.]$/u, '') : ''; };
  const occupied = new Set<string>();
  for (const {key: k, name} of people) {
    const p = state.people.get(normalizeSpeakerName(k));
    const held = [...state.things].filter(([, s]) => s.holder === normalizeSpeakerName(k)).map(([id, s]) => {
      const t = things.get(id)!; if (!english(t.en)) { missing.push(t.name); return ''; } return thingPhrase(t, s);
    }).filter(Boolean);
    const where = p ? zoneEn(p.zone) : '';
    if (p?.zone) occupied.add(p.zone);
    const conditions = (state.conditions.get(normalizeSpeakerName(k)) ?? []).filter(c => english(c) || (missing.push(c), false));
    if (p?.posture || where || held.length) {
      const verb = p?.posture ? `is ${p.posture}` : 'is';
      parts.push(sentence(`${name} ${verb}${where ? ` ${where}` : ''}${held.length ? `${p?.posture || where ? ',' : ''} holding ${andList(held)}` : ''}`));
    }
    if (conditions.length) parts.push(sentence(`${name} has ${andList(conditions)}`));
  }
  const near = [...state.things].filter(([, s]) => !s.holder && s.zone && occupied.has(s.zone)).slice(0, 4);
  // How a thing rests ("taped to the side of the refrigerator", "hidden under the doormat") wins over its zone.
  for (const [id, s] of near) {
    const t = things.get(id)!, where = english(s.placement) ? s.placement.replace(/[.]$/u, '') : zoneEn(s.zone);
    if (!english(t.en)) { missing.push(t.name); continue; }
    if (where) parts.push(sentence(`${capitalize(thingPhrase(t, s))} is ${where}`));
  }
  return {text: parts.length ? `${prefix} ${parts.join(' ')}` : '', missing: [...new Set(missing)]};
}
const capitalize = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
/** "a, b and c". */
const andList = (items: string[]) => items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/** One action in plain Chinese, for the author. */
export function describeEvent(blocking: LogicBlocking, e: LogicBlocking['events'][number]): string {
  const zone = (id: string | null) => id ? blocking.zones.find(z => z.id === id)?.name ?? id : '';
  const thing = (id: string | null) => id ? blocking.things.find(t => t.id === id)?.name ?? id : '';
  return ({
    at: `在${zone(e.zone) || '？'}${e.posture ? `，${POSTURE_ZH[e.posture]}` : ''}`, move: `走到${zone(e.zone)}`, stand: '站起来', sit: `坐下${e.zone ? `（${zone(e.zone)}）` : ''}`,
    take: `拿起“${thing(e.thing)}”`, put: `放下“${thing(e.thing)}”${e.zone ? `到${zone(e.zone)}` : ''}`, give: `把“${thing(e.thing)}”递给 ${e.to ?? ''}`,
    use: `对“${thing(e.thing)}”动手${e.with ? `（用“${thing(e.with)}”）` : ''}${e.state ? ` → ${e.state}` : ''}`,
    condition: `身上有了：${e.state ?? ''}`, recover: `不再：${e.state ?? ''}`,
  } as Record<BlockingKind, string>)[e.kind];
}

/** Each person's state in plain Chinese: where, posture, what they hold, lasting conditions. Unknown parts are left out. */
export function describeState(blocking: LogicBlocking, state: SceneState, people: {key: string; name: string}[]): string[] {
  const zone = (id: string | null) => id ? blocking.zones.find(z => z.id === id)?.name ?? id : '';
  const thing = (id: string, s: ThingState) => `${blocking.things.find(t => t.id === id)?.name ?? id}${s.state ? `（${s.state}）` : ''}`;
  return people.flatMap(({key: k, name}) => {
    const p = state.people.get(normalizeSpeakerName(k)), held = [...state.things].filter(([, s]) => s.holder === normalizeSpeakerName(k)).map(([id, s]) => thing(id, s));
    const parts = [p?.posture ? POSTURE_ZH[p.posture] : '', p?.zone ? `在${zone(p.zone)}` : '', held.length ? `拿着${held.join('、')}` : '', ...(state.conditions.get(normalizeSpeakerName(k)) ?? [])].filter(Boolean);
    return parts.length ? [`${name}：${parts.join('，')}`] : [];
  });
}

/** Everyone the blocking names, in order of first mention: the actors of events and the holders of things. */
export function blockingPeople(blocking: LogicBlocking): {key: string; name: string}[] {
  const out = new Map<string, string>();
  for (const name of [...blocking.events.flatMap(e => [e.who, ...(e.to ? [e.to] : [])]), ...blocking.things.flatMap(t => t.holder ? [t.holder] : [])]) if (!out.has(key(name))) out.set(key(name), name);
  return [...out].map(([k, name]) => ({key: k, name}));
}
