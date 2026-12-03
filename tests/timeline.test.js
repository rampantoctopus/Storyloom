const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const ticksPerFrame = 10160640000n; // 25 fps, exact Premiere ticks.
const time = f => ({ticks: (BigInt(f) * ticksPerFrame).toString(), seconds: f / 25});
let changed = false, fps = 25, output = [], subclips = [], executed = [];
const parent = {getItems: async () => subclips};
const source = {name: 'Interview.mov', getId: () => 'media1', getParentBin: () => parent};
const clip = {
  isSequence: async () => false, isMulticamClip: async () => false, isMergedClip: async () => false,
  isOffline: async () => false, getFootageInterpretation: async () => ({getFrameRate: () => fps}),
  createSubClipAction: (name, a, b) => () => {
    subclips.push({name, getId: () => name, frames: Number((BigInt(b.ticks) - BigInt(a.ticks)) / ticksPerFrame)});
  }
};
const item = {
  getProjectItem: async () => source, getStartTime: async () => time(changed ? 1 : 0),
  getEndTime: async () => time(100), getInPoint: async () => time(100), getOutPoint: async () => time(200),
  isDisabled: async () => false, isSpeedReversed: async () => false
};
const sequence = {
  name: 'Interview', guid: {toString: () => 'seq1'}, getTimebase: async () => ticksPerFrame.toString(),
  getVideoTrackCount: async () => 1,
  getVideoTrack: async () => ({isMuted: async () => false, getTrackItems: () => [item]}),
  getSettings: async () => ({})
};
const result = {
  name: 'RuffCut test', createSetSettingsAction: () => () => {}, getTimebase: sequence.getTimebase,
  getVideoTrack: async () => ({getTrackItems: () => output}),
  getAudioTrack: async () => ({getTrackItems: () => output})
};
const project = {
  guid: {toString: () => 'project1'}, getActiveSequence: async () => sequence,
  lockedAccess: fn => fn(), executeTransaction: (fn, label) => {
    const actions = []; fn({addAction: a => actions.push(a)}); actions.forEach(a => a()); executed.push(label); return true;
  }, createSequence: async () => result, openSequence: async () => true
};
const mock = {
  Project: {getActiveProject: async () => project}, ClipProjectItem: {cast: () => clip},
  Constants: {TrackItemType: {CLIP: 1}},
  Transcript: {hasTranscript: () => true, exportToJSON: async () => JSON.stringify({
    speakers: [{id: 'a', name: 'Alex'}], segments: [{speaker: 'a', words: [
      {text: 'Listen.', start: 4.12, duration: 0.48, eos: true},
      {text: 'Then act.', start: 5.12, duration: 0.68, eos: true}
    ]}]
  })},
  TickTime: {createWithTicks: ticks => ({ticks})},
  SequenceEditor: {getEditor: () => ({createInsertProjectItemAction: (subclip, start, v, a) => () => {
    assert.equal(v, 0); assert.equal(a, 0);
    output.push({getStartTime: async () => start,
      getEndTime: async () => ({ticks: (BigInt(start.ticks) + BigInt(subclip.frames) * ticksPerFrame).toString()}),
      getProjectItem: async () => subclip});
  }})}
};
const original = Module._load;
Module._load = function(name, ...args) { return name === 'premierepro' ? mock : original.call(this, name, ...args); };
const timeline = require('../timeline');
Module._load = original;
const toCuts = s => s.catalog.segments.map(x => ({segment_id: x.segment_id, clip_id: x.clip_id, source_in: x.source_in, source_out: x.source_out}));
test('maps source transcript to frame-aligned sequence ranges and reorders cuts', async () => {
  const snapshot = await timeline.scan();
  assert.equal(snapshot.catalog.segments.length, 2);
  assert.equal(snapshot.catalog.segments[0].in_frame, 103);
  assert.ok(Math.abs(snapshot.catalog.segments[0].timeline_in - 0.12) < 1e-10);
  assert.equal(await timeline.assemble(snapshot, toCuts(snapshot).reverse()), 'RuffCut test');
  assert.equal(output.length, 2);
  assert.equal(output[0].getStartTime instanceof Function, true);
});
test('rejects invented timecodes before touching the project', async () => {
  const snapshot = await timeline.scan(), cuts = toCuts(snapshot), n = executed.length;
  cuts[0].source_out += 1;
  await assert.rejects(timeline.assemble(snapshot, cuts), /altered source range/);
  assert.equal(executed.length, n);
});
test('rejects a sequence changed after analysis', async () => {
  const snapshot = await timeline.scan(), n = executed.length; changed = true;
  await assert.rejects(timeline.assemble(snapshot, toCuts(snapshot)), /changed/);
  assert.equal(executed.length, n); changed = false;
});
test('mixed frame rates are skipped with an explicit warning', async () => {
  fps = 30; const snapshot = await timeline.scan(); fps = 25;
  assert.equal(snapshot.catalog.segments.length, 0);
  assert.match(snapshot.warnings[0], /frame rate/);
});
