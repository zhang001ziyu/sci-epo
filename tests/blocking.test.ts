import { describe, expect, test } from 'bun:test';
import { snapshotContext } from '../src/core';
import { actionRefs, describeState, foldBlocking, openingState, statementRefs } from '../src/core/blocking';
import { buildLogicMessages } from '../src/core/logicPrompt';
import { buildStoryboardMessages } from '../src/core/storyboardPrompt';
import { createModelCaller } from '../src/server/modelAttempts';
import { planRenderBatch, type RenderPlanInput } from '../src/core/h3';
import { carryKept, lineIndex, logicFindings, mergePasses, parseLedger, parseLedgerOutput } from '../src/core/logic';
import { HARD_ACTION, shotListWarnings } from '../src/core/shotList';
import { SHORT_DRAMA_DEMO, shortDramaDemoLedger, shortDramaDemoShotList } from '../src/server/shortDramaDemo';
import type { LogicBlocking, LogicCheck, LogicLedger, Revision, ShotList } from '../src/types';

const time = '2026-11-14T08:00:00.000Z';
const brief = {title: 'Last Order', premise: 'A rider.', characters: 'MAYA, LEO', worldRules: 'City.', authorRules: 'Reveal.', language: 'en', format: 'vertical_short_drama' as const};
// The break of the first rendered episode: Leo rises from the armchair and holds a lit match to an envelope taped to
// the kitchen fridge, without ever crossing to the kitchen. Line 5 is a reaction; scene 2 cuts away and back.
const revision: Revision = {id: 'r1', episodeId: 'e1', parentId: null, title: 'Last Order', logline: '', language: 'en', kind: 'generated', instruction: '', mode: 'live', createdAt: time, context: snapshotContext(brief, []),
  scenes: [
    {id: 's1', heading: 'INT. LEO\'S APARTMENT - NIGHT', locked: false, content: 'Leo sits in the armchair.\nA blue envelope is taped to the side of the fridge.\nLeo heaves himself up and strikes a match from the red box.\nLeo holds the flame to the blue envelope.\nLeo freezes.'},
    {id: 's2', heading: 'INT. HALLWAY - NIGHT', locked: false, content: 'Maya waits outside the door.\nInside, Leo stares at the flame.'},
  ]};
const zones = [{id: 'z1', name: '客厅扶手椅', en: 'in the armchair in the living room'}, {id: 'z2', name: '厨房冰箱旁', en: 'at the kitchen fridge'}, {id: 'z3', name: '门外走廊', en: 'in the hallway outside the door'}];
const things = [
  {id: 't1', name: '蓝信封', en: 'a blue envelope', ref: 's1:2', zone: 'z2', holder: null},
  {id: 't2', name: '红火柴盒', en: 'a red box of matches', ref: 's1:3', zone: null, holder: 'LEO'},
  {id: 't3', name: '一根火柴', en: 'a single match', ref: 's1:3', zone: null, holder: 'LEO'},
];
const ev = (ref: string, who: string, kind: LogicBlocking['events'][number]['kind'], extra: Partial<LogicBlocking['events'][number]> = {}) => ({ref, who, kind, zone: null, posture: null, thing: null, with: null, to: null, state: null, ...extra});
const broken: LogicBlocking = {zones, things, events: [
  ev('s1:1', 'LEO', 'at', {zone: 'z1', posture: 'sitting'}),
  ev('s1:3', 'LEO', 'stand'),
  ev('s1:3', 'LEO', 'use', {thing: 't3', with: 't2', state: 'lit'}),
  ev('s1:4', 'LEO', 'use', {thing: 't1', with: 't3'}),
  ev('s2:1', 'MAYA', 'at', {zone: 'z3', posture: 'standing'}),
]};
// The author's fix: Leo crosses to the fridge before the flame reaches the envelope.
const fixed: LogicBlocking = {...broken, events: [...broken.events.slice(0, 3), ev('s1:4', 'LEO', 'move', {zone: 'z2'}), ...broken.events.slice(3)]};
const index = lineIndex(revision);
const ledger = (blocking: LogicBlocking): LogicLedger => ({protagonist: 'LEO', offscreen: [], ending: {ref: 's2:2', question: '他会烧掉信吗？', dependsOn: []}, setups: [], instructions: [], sightings: [], choices: [{ref: 's1:3', choice: '点火', cost: '信'}], blocking});

describe('blocking', () => {
  test('acting on a thing in another zone without moving is a finding; the confirmed move passes', () => {
    const findings = logicFindings(parseLedger(ledger(broken), revision), revision);
    expect(findings.map(f => [f.kind, f.ref])).toEqual([['out_of_reach', 's1:4']]);
    expect(findings[0]!.title).toBe('LEO 在客厅扶手椅，够不着“蓝信封”');
    expect(findings[0]!.detail).toContain('（“Leo sits in the armchair.”（s1:1））');
    expect(findings[0]!.fix).toContain('LEO 走到厨房冰箱旁');
    expect(logicFindings(parseLedger(ledger(fixed), revision), revision)).toEqual([]);
  });

  test('a reaction keeps the state; the matchbox and the match stay two things; a hold survives a cut', () => {
    const fold = foldBlocking(fixed, revision, index);
    const reaction = fold.before('s1', 5)!;
    expect(reaction.people.get('LEO')).toMatchObject({zone: 'z2', posture: 'standing'});
    expect(reaction.things.get('t3')).toEqual({zone: null, holder: 'LEO', state: 'lit'});
    expect(reaction.things.get('t2')).toEqual({zone: null, holder: 'LEO', state: null});
    expect(openingState(fixed, reaction, [{key: 'LEO', name: 'LEO'}]).text).toBe('Continuity at the start of this clip: LEO is standing at the kitchen fridge, holding a red box of matches and a single match (lit). A blue envelope is at the kitchen fridge.');
    // Scene 2 does not show Leo's position, so it is unknown; what he holds off screen is not cleared.
    const later = fold.before('s2', 2)!;
    expect(later.people.has('LEO')).toBe(false);
    expect(later.things.get('t3')!.holder).toBe('LEO');
    expect(openingState(fixed, later, [{key: 'LEO', name: 'LEO'}]).text).toBe('Continuity at the start of this clip: LEO is holding a red box of matches and a single match (lit).');
  });

  test('a position change without an action, and using a thing not in hand, are findings', () => {
    const jumped: LogicBlocking = {...fixed, events: [...fixed.events, ev('s1:5', 'LEO', 'at', {zone: 'z1', posture: 'sitting'})]};
    expect(logicFindings(ledger(jumped), revision).map(f => [f.kind, f.ref])).toEqual([['no_move', 's1:5']]);
    const lighter: LogicBlocking = {...fixed, things: [...things, {id: 't4', name: '打火机', en: 'a lighter', ref: 's1:2', zone: 'z1', holder: null}],
      events: fixed.events.map(e => e.ref === 's1:4' && e.kind === 'use' ? {...e, with: 't4'} : e)};
    const findings = logicFindings(ledger(lighter), revision);
    expect(findings.map(f => [f.kind, f.ref])).toEqual([['not_holding', 's1:4']]);
    expect(findings[0]!.detail).toContain('放在客厅扶手椅');
  });

  test('a kept reason survives a rerun that words the finding differently, and a rerun that lost it', () => {
    const f = (id: string, ref = 's1:3') => ({id, kind: 'offscreen_knowledge' as const, ref, title: id, detail: '', fix: ''});
    const oldest: LogicCheck = {id: 'c1', revisionId: 'r1', episodeId: 'e1', mode: 'live', ledger: ledger(fixed), findings: [f('offscreen:s1:3:她知道他心脏不好'), f('a', 's1:4')], kept: {'offscreen:s1:3:她知道他心脏不好': {reason: '订单里写明她是女儿', at: time}}, createdAt: '2026-11-13T00:00:00.000Z'};
    const lost: LogicCheck = {...oldest, id: 'c2', findings: [f('offscreen:s1:3:父亲有心脏病')], kept: undefined, createdAt: '2026-11-14T00:00:00.000Z'};
    expect(carryKept([lost, oldest], [f('offscreen:s1:3:心脏病和警笛'), f('b', 's1:4')])).toEqual({'offscreen:s1:3:心脏病和警笛': {reason: '订单里写明她是女儿', at: time}});
    // Two new findings on the same line cannot tell which one the reason was for.
    expect(carryKept([oldest], [f('x'), f('y')])).toEqual({});
    // Across revisions the reason follows the line's words: a line that moved keeps it, a rewritten line does not.
    const parentLines: Record<string, string> = {'s1:3': 'Text: "He texted me he is burning it."', 's1:4': 'Leo sits.'};
    const childLines: Record<string, string> = {'s1:5': 'Text: "He texted me he is burning it."', 's1:3': 'Text: "Burn it."'};
    const lines = {revisionId: 'r2', text: (rid: string, ref: string) => (rid === 'r1' ? parentLines : childLines)[ref] ?? ''};
    expect(carryKept([oldest], [f('offscreen:s1:5:他发短信', 's1:5')], lines)).toEqual({'offscreen:s1:5:他发短信': {reason: '订单里写明她是女儿', at: time}});
    expect(carryKept([oldest], [f('offscreen:s1:3:她知道他心脏不好', 's1:3')], lines)).toEqual({});
  });

  test('the parser refuses unknown zones, things and kinds; older ledgers without blocking still parse', () => {
    expect(() => parseLedger(ledger({...broken, events: [ev('s1:1', 'LEO', 'move', {zone: 'z9'})]}), revision)).toThrow('不在区域表里');
    expect(() => parseLedger(ledger({...broken, events: [ev('s1:1', 'LEO', 'use', {thing: 't9'})]}), revision)).toThrow('不在东西表里');
    expect(() => parseLedger(ledger({...broken, events: [ev('s1:1', 'LEO', 'fly' as 'at')]}), revision)).toThrow('动作类型');
    expect(() => parseLedger(ledger({...broken, events: [ev('s1:1', 'LEO', 'move')]}), revision)).toThrow('zone');
    expect(() => parseLedger(ledger({...broken, zones: [{id: 'z1', name: 'x', en: 'by <d>'}]}), revision)).toThrow('不能含有');
    expect(parseLedger(ledger({...broken, things: things.map(t => t.id === 't2' ? {...t, zone: 'z1'} : t)}), revision).blocking!.things[1]).toMatchObject({zone: null, holder: 'LEO'});
    const {blocking: _, ...old} = ledger(broken);
    expect(parseLedger(old, revision).blocking).toBeUndefined();
  });
});

describe('line-by-line answers and conditions', () => {
  // The model's format: one entry per action line of the script.
  const byLine = (blocking: LogicBlocking, drop: string[] = []) => {
    const {events, ...rest} = blocking;
    return {...rest, lines: actionRefs(revision).filter(r => !drop.includes(r)).map(ref => ({ref, events: events.filter(e => e.ref === ref).map(({ref: _, ...e}) => e), mentions: []}))};
  };
  const sets = [{id: 'set1', name: '老林家', en: 'A small living room with the armchair facing the door; the kitchen alcove with the refrigerator is on the right.', scenes: ['s1'], zones: ['z1', 'z2']}, {id: 'set2', name: '走廊', en: 'A narrow hallway.', scenes: ['s2'], zones: ['z3']}];
  const premise = {thingId: 't1', name: '蓝信封', ref: 's1:2', placement: '贴在冰箱侧面', placedBy: 'LEO', common: true, reasonRef: null, plausible: 'yes', why: '他今晚要烧它，放在手边'};
  const act = (ref: string, action: string, extra: Record<string, unknown> = {}) => ({who: 'LEO', ref, action, common: true, reasonRef: null, plausible: 'yes', why: '他要烧信', ...extra});
  const conduct = [act('s1:3', '划火柴'), act('s1:4', '把火苗凑向信封')];
  const live = (value: unknown, extra: Record<string, unknown> = {premises: [premise], conduct}) => parseLedgerOutput(JSON.stringify({...ledger(broken), ...extra, blocking: value && typeof value === 'object' && !('sets' in value) ? {...value, sets} : value}), revision, {coverage: true});

  test('a live answer must cover every action line; a skipped line is refused by number', () => {
    expect(actionRefs(revision)).toEqual(['s1:1', 's1:2', 's1:3', 's1:4', 's1:5', 's2:1', 's2:2']);
    expect(live(byLine(fixed)).blocking!.events).toEqual(fixed.events);
    // Every place has one layout, and every thing not in someone's hands says why it is where it is.
    expect(() => live({...byLine(fixed), sets: [sets[0]]})).toThrow('场景布局漏了场景 s2');
    expect(() => live(byLine(fixed), {conduct})).toThrow('东西的来由漏了 1 样东西：t1（蓝信封）');
    // Every hand-on-thing line is judged for physical sense.
    expect(() => live(byLine(fixed), {premises: [premise], conduct: [conduct[0]]})).toThrow('人物的做法漏了 1 个动手的行：s1:4');
    expect(() => live(byLine(fixed, ['s1:4']))).toThrow('逐行走位漏了 1 个动作行：s1:4');
    expect(() => live(fixed)).toThrow('逐行填写 lines');
    expect(() => parseLedgerOutput(JSON.stringify({...ledger(broken), blocking: undefined}), revision, {coverage: true})).toThrow('缺少走位');
    // Dialogue lines are not asked for.
    const talk: Revision = {...revision, scenes: [{...revision.scenes[0]!, content: 'Leo sits.\nLEO: Go.\nMAYA\nNo.'}, revision.scenes[1]!]};
    expect(actionRefs(talk)).toEqual(['s1:1', 's2:1', 's2:2']);
  });

  test('every object a line shows must be in the thing list, so it is asked why it is there', () => {
    const lines = byLine(fixed);
    expect(() => live({...lines, lines: lines.lines.map(({mentions: _, ...l}) => l)})).toThrow('要写 mentions');
    expect(() => live({...lines, lines: lines.lines.map(l => l.ref === 's1:2' ? {...l, mentions: ['t9']} : l)})).toThrow('出现的东西 t9 不在东西表里');
    expect(live({...lines, lines: lines.lines.map(l => l.ref === 's1:2' ? {...l, mentions: ['t1']} : l)}).blocking!.things.length).toBe(3);
  });

  test('facts: a contradiction, a claim the speaker cannot know and unrealistic text are findings', () => {
    // The fourth floor in the heading, "five flights" in a line; a label that says "tonight", a line that says
    // "two hours ago"; an app that shows the customer's ambulance.
    const talk: Revision = {...revision, scenes: [
      {id: 's1', heading: 'INT. FOURTH FLOOR HALLWAY - NIGHT', locked: false, content: 'Maya reads her phone: "Order 418. Sender GPS: Ambulance 14."\nMAYA: Five flights for nothing.'},
      {id: 's2', heading: 'INT. APARTMENT', locked: false, content: 'The label reads: "Issued: Tonight, Saint Jude ER."\nMAYA: It was issued two hours ago.\nLEO: She lives in Singapore.'},
    ]};
    expect(statementRefs(talk)).toEqual(['s1:1', 's1:2', 's2:1', 's2:2', 's2:3']);
    const fact = (ref: string, claims: Record<string, unknown>[]) => ({ref, claims: claims.map(c => ({who: 'MAYA', basis: 'seen', sourceRef: null, conflictRef: null, realistic: 'yes', why: '说明', ...c}))});
    const statements = [
      fact('s1:1', [{who: 'text', claim: '下单人定位在 14 号救护车', basis: 'own', realistic: 'no', why: '外卖 App 不会显示下单人在哪辆救护车里'}]),
      fact('s1:2', [{claim: '爬了五层楼', basis: 'own', conflictRef: 's1:1', why: '场景标题是四楼'}]),
      fact('s2:1', []),
      fact('s2:2', [{claim: '药是两小时前开的', basis: 'none', why: '标签只写了今晚'}]),
      fact('s2:3', [{who: 'LEO', claim: '女儿住在新加坡', basis: 'own', why: '父亲知道女儿住哪'}]),
    ];
    const parsed = parseLedgerOutput(JSON.stringify({protagonist: 'MAYA', offscreen: [], ending: {ref: 's2:3', question: '?', dependsOn: []}, setups: [], instructions: [], sightings: [], choices: [{ref: 's1:2', choice: 'x', cost: 'y'}], statements}), talk, {});
    expect(logicFindings(parsed, talk).map(f => [f.kind, f.ref])).toEqual([['unrealistic_text', 's1:1'], ['contradiction', 's1:2'], ['unsupported_claim', 's2:2']]);
    // A live answer must cover every spoken line and every line with written text.
    expect(() => parseLedger({...parsed, statements: statements.slice(0, 4), blocking: undefined}, talk, {coverage: true})).toThrow('缺少走位');
    expect(() => parseLedger({...parsed, statements: statements.slice(0, 4), blocking: {zones: [], things: [], sets: [{id: 'set1', name: 'x', en: 'A hallway.', scenes: ['s1', 's2'], zones: []}], lines: actionRefs(talk).map(ref => ({ref, events: [], mentions: []}))}}, talk, {coverage: true})).toThrow('台词和文字里的事实漏了 1 行：s2:3');
  });

  test('common sense: an implausible or unexplained placement or action is a finding', () => {
    const hidden = {...premise, placement: '贴在冰箱侧面最显眼处', common: false, plausible: 'no', why: '他想瞒着所有人，却贴在一进门就看见的地方'};
    const findings = logicFindings(live(byLine(fixed), {premises: [hidden], conduct: [conduct[0], act('s1:4', '当着外人烧信', {common: false, plausible: 'unclear', why: '他本可以等她走了再烧'})]}), revision);
    expect(findings.map(f => [f.kind, f.ref])).toEqual([['implausible', 's1:2'], ['unmotivated', 's1:4']]);
    expect(findings[0]!.title).toContain('不合常理');
    expect(findings[1]!.title).toBe('LEO 为什么“当着外人烧信”，正文没交代');
    // A contact the positions do not allow is a finding too.
    const pressed = logicFindings(live(byLine(fixed), {premises: [premise], conduct: [conduct[0], act('s1:4', '把火苗压在台面上', {plausible: 'no', why: '信封贴在竖着的冰箱侧面，火苗压不到台面上'})]}), revision);
    expect(pressed.map(f => [f.kind, f.title])).toEqual([['unmotivated', 'LEO “把火苗压在台面上”，不合常理或做不到']]);
    // Plausible and common, or explained by a line, passes.
    expect(logicFindings(live(byLine(fixed), {premises: [{...premise, common: false, reasonRef: 's1:3'}], conduct}), revision)).toEqual([]);
  });

  test('how a thing rests reaches the clip: taped, hidden, then taken', () => {
    const taped: LogicBlocking = {...fixed, things: fixed.things.map(t => t.id === 't1' ? {...t, placement: 'taped to the side of the refrigerator'} : t)};
    expect(openingState(taped, foldBlocking(taped, revision, index).before('s1', 5)!, [{key: 'LEO', name: 'LEO'}]).text).toContain('A blue envelope is taped to the side of the refrigerator.');
    const taken: LogicBlocking = {...taped, events: [...taped.events, ev('s1:5', 'LEO', 'take', {thing: 't1'}), ev('s2:1', 'LEO', 'put', {thing: 't1', zone: 'z3', placement: 'lying on the hallway floor'})]};
    const later = foldBlocking(taken, revision, index);
    expect(later.before('s2', 1)!.things.get('t1')).toMatchObject({holder: 'LEO', placement: null});
    expect(later.before('s2', 2)!.things.get('t1')).toMatchObject({holder: null, zone: 'z3', placement: 'lying on the hallway floor'});
  });

  test('a burn lasts into later scenes and clips until the script ends it', () => {
    const burned: LogicBlocking = {...fixed, events: [...fixed.events, ev('s1:5', 'LEO', 'condition', {state: 'a burned right palm'})]};
    const fold = foldBlocking(burned, revision, index);
    expect(fold.before('s2', 2)!.conditions.get('LEO')).toEqual(['a burned right palm']);
    expect(openingState(burned, fold.before('s2', 2)!, [{key: 'LEO', name: 'LEO'}]).text).toContain('LEO has a burned right palm.');
    expect(describeState(burned, fold.before('s2', 2)!, [{key: 'LEO', name: 'LEO'}])).toEqual(['LEO：拿着红火柴盒、一根火柴（lit），a burned right palm']);
    const healed: LogicBlocking = {...burned, events: [...burned.events, ev('s2:1', 'LEO', 'recover', {state: 'a burned right palm'})]};
    expect(foldBlocking(healed, revision, index).before('s2', 2)!.conditions.has('LEO')).toBe(false);
    expect(() => parseLedger(ledger({...broken, events: [ev('s1:1', 'LEO', 'condition')]}), revision)).toThrow('状况');
  });
});

describe('clips and shots', () => {
  const demo = (): Revision => ({id: 'r1', episodeId: 'e1', parentId: null, ...structuredClone(SHORT_DRAMA_DEMO.en), language: 'en', kind: 'generated', instruction: '', mode: 'demo', createdAt: time, context: snapshotContext(brief, [])});
  const list = (): ShotList => ({...shortDramaDemoShotList('en'), id: 'v1', episodeId: 'e1', sourceRevisionId: 'r1', parentId: null, aspectRatio: '9:16', voiceLanguages: ['en'], adaptations: {}, mode: 'demo', createdAt: time});
  const blocking: LogicBlocking = {
    zones: [{id: 'z1', name: '电梯里', en: 'in the elevator'}, {id: 'z2', name: '门外走廊', en: 'in the hallway outside the door'}],
    things: [{id: 't1', name: '蛋糕盒', en: 'a clear box with one cupcake', ref: 's1:1', zone: null, holder: 'MAYA'}, {id: 't2', name: '手机', en: 'her phone', ref: 's1:2', zone: null, holder: 'MAYA'}],
    events: [ev('s1:1', 'MAYA', 'at', {zone: 'z1', posture: 'standing'}), ev('s1:4', 'MAYA', 'move', {zone: 'z2'}), ev('s2:1', 'LEO', 'at', {zone: 'z2', posture: 'standing'}), ev('s2:3', 'MAYA', 'at', {zone: 'z2', posture: 'standing'}), ev('s2:7', 'MAYA', 'give', {thing: 't1', to: 'LEO'})]};
  const input = (extra: Partial<RenderPlanInput> = {}): RenderPlanInput => ({batchId: 'b1', createdAt: time, episodeId: 'e1', list: list(), revision: demo(), adaptations: {}, profile: {style: 'Live-action, cinematic', music: 'N/A', characters: []}, ...extra});

  test('every clip opens with the state of its first line', () => {
    const clips = planRenderBatch(input({blocking})).batch.clips;
    // The phone first appears on line 2, so the first clip's opening does not name it.
    expect(clips[0]!.prompts.en!.text).toContain('Continuity at the start of this clip: MAYA is standing in the elevator, holding a clear box with one cupcake.');
    expect(clips[3]!.prompts.en!.text).toContain('Continuity at the start of this clip: MAYA is standing in the hallway outside the door, holding a clear box with one cupcake and her phone. LEO is standing in the hallway outside the door.');
    // After the handover the box is Leo's; scene 3 does not place Maya, so only what she holds is stated.
    expect(clips[4]!.prompts.en!.text).toContain('Continuity at the start of this clip: MAYA is holding her phone.');
    expect(planRenderBatch(input()).batch.clips[0]!.prompts.en!.text).not.toContain('Continuity');
    // Someone who enters after the first shot is described for when they appear, with only what they hold.
    expect(clips[4]!.prompts.en!.text).toContain('When they appear later in this clip: LEO is holding a clear box with one cupcake.');
    // The place's fixed layout opens every clip of its scenes.
    const laid = planRenderBatch(input({blocking: {...blocking, sets: [{id: 'set1', name: '走廊', en: 'A narrow ninth-floor hallway; Leo\'s door is at the far end on the left', scenes: ['s2', 's3'], zones: ['z2']}]}})).batch.clips;
    expect(laid[2]!.prompts.en!.text).toContain('Fixed layout of this place, the same in every shot: A narrow ninth-floor hallway; Leo\'s door is at the far end on the left.');
    expect(laid[0]!.prompts.en!.text).not.toContain('Fixed layout');
    // A thing the script shows only later is not named early, even when someone already holds it.
    const later: LogicBlocking = {...blocking, things: blocking.things.map(t => t.id === 't2' ? {...t, ref: 's2:3'} : t)};
    const early = planRenderBatch(input({blocking: later})).batch.clips;
    expect(early[0]!.prompts.en!.text).toContain('MAYA is standing in the elevator, holding a clear box with one cupcake.');
    expect(early[3]!.prompts.en!.text).toContain('MAYA is standing in the hallway outside the door, holding a clear box with one cupcake and her phone.');
    expect(openingState(fixed, foldBlocking(fixed, revision, index).before('s1', 5)!, [{key: 'LEO', name: 'LEO'}, {key: 'MAYA', name: 'MAYA'}]).text).toContain('holding a red box of matches and a single match (lit)');
  });

  test('the logic request lists the lines to answer; the storyboard request carries the blocking', () => {
    const user = JSON.parse(buildLogicMessages(revision)[1]!.content);
    expect(user.blockingLines).toEqual(actionRefs(revision));
    const [system, request] = buildStoryboardMessages(demo(), undefined, blocking);
    expect(system!.content).toContain('反应镜头、特写和切回来的镜头不改变它们');
    expect(JSON.parse(request!.content).blocking[1]).toEqual({sceneId: 's2', start: ['MAYA：站着，在门外走廊，拿着蛋糕盒、手机', 'LEO：站着，在门外走廊'], actions: [{n: 1, action: 'LEO：在门外走廊，站着'}, {n: 3, action: 'MAYA：在门外走廊，站着'}, {n: 7, action: 'MAYA：把“蛋糕盒”递给 LEO'}]});
    expect(JSON.parse(buildStoryboardMessages(demo())[1]!.content).blocking).toBeUndefined();
  });

  test('a revision request carries the layout, where each thing is and the problems already fixed', async () => {
    const { buildReviseMessages, reviseFacts } = await import('../src/core/revisePrompt');
    const facts = reviseFacts({...shortDramaDemoLedger('en')}, ['LEO 在客厅扶手椅，够不着“蓝信封”']);
    expect(facts.layout[1]).toContain('九楼走廊（s2、s3）：A dim, narrow ninth-floor hallway');
    expect(facts.things).toEqual(['蛋糕盒：在 MAYA 手里', '玛雅的手机：在 MAYA 手里']);
    const [system, user] = buildReviseMessages(demo(), [], undefined, facts);
    expect(system!.content).toContain('不要为了交代一件事或补一条问题，凭空加照片、便条、遗像');
    expect(system!.content).toContain('每个动作在物理上要做得到');
    expect(JSON.parse(user!.content).facts.resolved).toEqual(['LEO 在客厅扶手椅，够不着“蓝信封”']);
  });

  test('a logic answer the program refuses is sent again once', async () => {
    let calls = 0;
    const caller = createModelCaller({mode: 'live', async complete() { calls++; return calls === 1 ? 'bad' : 'good'; }}, 'logic', () => {});
    const { AuditValidationError } = await import('../src/server/modelAttempts');
    const raw = await caller.complete({kind: 'logic', context: revision.context, revision, episodeTitle: 'x'}, {validate: value => { if (value === 'bad') throw new AuditValidationError(['逐行走位漏了 1 个动作行：s1:4。']); }});
    expect(raw).toBe('good');
    expect(caller.attempts.map(a => [a.attempt, a.status])).toEqual([[1, 'failed'], [2, 'succeeded']]);
  });

  test('the demo ledger keeps its clean check with blocking', () => {
    const r = demo();
    expect(logicFindings(parseLedger(shortDramaDemoLedger('en'), r), r)).toEqual([]);
  });

  test('a superimposed title is left out of the clip prompt', () => {
    const r = demo(); r.scenes[0]!.content = r.scenes[0]!.content.replace('Her phone shows the order note: "Please sing happy birthday. He thinks everyone forgot."', 'SUPER: "不要温和地走进那个良夜"');
    const plan = planRenderBatch(input({revision: r}));
    const c01 = plan.batch.clips[0]!.prompts.en!.text;
    expect(c01).not.toContain('SUPER');
    expect(c01).not.toContain('良夜');
    expect(c01).toContain('Rain drips from Maya');
    expect(plan.batch.clips[0]!.prompts.en!.mode).toBe('t2va');
  });

  test('a hand on a flame is flagged as a hard action to split into action and result', () => {
    const r = demo(); r.scenes[2]!.content = r.scenes[2]!.content.replace('Maya reads it. Her smile fades.', 'Leo smothers the match flame with his palm.');
    const warnings = shotListWarnings(list(), {revision: r, adaptations: {}}).filter(w => w.kind === 'hard_action');
    expect(warnings.map(w => w.shotId)).toEqual(['sh8']);
    expect(warnings[0]!.message).toContain('“动作”和“结果”两个镜头');
    // The wording of the rendered episode, and ordinary hand actions that are not flagged.
    for (const line of ['Maya lunges across the counter and claps her bare palm over the burning match.', '玛雅用手掌死死捂住燃烧的火柴。']) expect(HARD_ACTION.test(line)).toBe(true);
    for (const line of ['Leo lowers the flame straight toward the blue envelope.', 'She taps her cracked phone screen.', 'A bright flame flares up between his trembling fingers.']) expect(HARD_ACTION.test(line)).toBe(false);
  });
});

describe('two independent passes', () => {
  test('every break any pass found is listed once, with how many passes found it', () => {
    const a = ledger(broken), b: LogicLedger = {...ledger(fixed), instructions: [{text: '不许报警', ref: 's1:2', reasonRef: null}]};
    const {ledger: kept, findings} = mergePasses([a, b], revision);
    expect(kept).toBe(a);
    expect(findings.map(f => [f.kind, f.ref, f.seen])).toEqual([['unexplained_instruction', 's1:2', 1], ['out_of_reach', 's1:4', 1]]);
    expect(mergePasses([a, a], revision).findings.map(f => f.seen)).toEqual([2]);
    expect(mergePasses([a], revision).findings[0]!.seen).toBeUndefined();
  });

  test('a live check runs two passes and stores both counts; one valid pass is enough', async () => {
    const { createApp } = await import('../src/server/app');
    const { demoProvider } = await import('../src/server/demo');
    const { Store } = await import('../src/server/store');
    const store = new Store();
    try {
      let calls = 0, mode: 'two' | 'one' = 'two';
      const answer = (r: Revision, extra: Partial<LogicLedger>) => {
        const base = shortDramaDemoLedger('en'), {events, ...rest} = base.blocking!;
        return JSON.stringify({...base, ...extra, statements: statementRefs(r).map(ref => ({ref, claims: []})),
          blocking: {...rest, lines: actionRefs(r).map(ref => ({ref, events: events.filter(e => e.ref === ref).map(({ref: _, ...e}) => e), mentions: []}))}});
      };
      let rev: Revision | undefined;
      const live = {mode: 'live' as const, async complete() { calls++; if (mode === 'one' && calls > 1) return 'not json'; return answer(rev!, calls % 2 ? {} : {choices: []}); }};
      const app = createApp(store, {demo: demoProvider, live}, process.cwd());
      const call = async (path: string, body?: unknown) => { const r = await app(new Request('http://127.0.0.1:4317' + path, {method: body === undefined ? 'GET' : 'POST', ...(body !== undefined ? {headers: {'content-type': 'application/json'}, body: JSON.stringify(body)} : {})})); return {status: r.status, body: await r.json() as any}; };
      const p = (await call('/api/projects', {...brief, characters: 'MAYA, LEO', format: 'vertical_short_drama'})).body, e = p.episodes[0]!;
      rev = (await call(`/api/episodes/${e.id}/generate`, {mode: 'demo'})).body as Revision;
      const two = await call(`/api/revisions/${rev.id}/logic-check`, {mode: 'live'});
      expect(two.status).toBe(200);
      expect(calls).toBe(2);
      expect(two.body.passes).toBe(2);
      expect(two.body.findings.map((f: {kind: string; seen: number}) => [f.kind, f.seen])).toEqual([['no_choice', 1]]);
      // One pass that fails twice leaves the other pass's answer.
      mode = 'one'; calls = 0;
      const one = await call(`/api/revisions/${rev.id}/logic-check`, {mode: 'live'});
      expect(one.status).toBe(200);
      expect(one.body.passes).toBeUndefined();
      expect(calls).toBe(3);
    } finally { store.close(); }
  });
});
