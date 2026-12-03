/* Public Premiere UXP APIs only. Time values are source-relative seconds;
   edits use integer frame counts and decimal-string Premiere ticks. */
const ppro = require('premierepro');
const TICKS = 254016000000;
function transact(project, label, makeActions) {
  let ok = false;
  project.lockedAccess(() => {
    const actions = makeActions();
    ok = project.executeTransaction(c => actions.forEach(a => c.addAction(a)), label);
  });
  if (!ok) throw new Error(`${label} failed.`);
}
async function scan() {
  const project = await ppro.Project.getActiveProject();
  if (!project) throw new Error('Open a Premiere project first.');
  const sequence = await project.getActiveSequence();
  if (!sequence) throw new Error('Open a sequence first.');
  const timebase = await sequence.getTimebase();
  const frameSeconds = Number(timebase) / TICKS;
  if (!(frameSeconds > 0)) throw new Error('Invalid sequence timebase.');
  const entries = [], warnings = [], signatures = [], refs = new Map(), cache = new Map();
  // V tracks are the candidate interview pictures; source audio travels with them.
  for (let t = 0; t < await sequence.getVideoTrackCount(); t++) {
    const track = await sequence.getVideoTrack(t);
    const muted = await track.isMuted();
    signatures.push(['track', t, muted]);
    const items = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    for (let i = 0; i < items.length; i++) {
      const item = items[i], source = await item.getProjectItem();
      if (!source) continue;
      const clip = ppro.ClipProjectItem.cast(source);
      if (!clip) continue;
      const sourceId = await source.getId();
      const start = await item.getStartTime(), end = await item.getEndTime();
      const inTime = await item.getInPoint(), outTime = await item.getOutPoint();
      const disabled = await item.isDisabled(), reversed = await item.isSpeedReversed();
      const clipId = `${sourceId}:V${t + 1}:${i}`;
      signatures.push([clipId, start.ticks, end.ticks, inTime.ticks, outTime.ticks, disabled, reversed]);
      if (muted || disabled) continue;
      const entryStart = entries.length;
      try {
        if (await clip.isSequence() || await clip.isMulticamClip() || await clip.isMergedClip())
          throw new Error('nested, multicam and merged clips require flattening');
        if (await clip.isOffline()) throw new Error('media is offline');
        if (reversed || Math.abs((outTime.seconds - inTime.seconds) - (end.seconds - start.seconds)) > frameSeconds / 4)
          throw new Error('retimed clips are unsupported');
        const interpretation = await clip.getFootageInterpretation();
        const fps = await interpretation.getFrameRate();
        if (Math.abs(fps * frameSeconds - 1) > 0.0001)
          throw new Error('source frame rate must match sequence frame rate');
        if (!await ppro.Transcript.hasTranscript(clip)) throw new Error('transcribe the source clip in Premiere first');
        let transcript = cache.get(sourceId);
        if (!transcript) {
          transcript = JSON.parse(await ppro.Transcript.exportToJSON(clip));
          if (!Array.isArray(transcript.segments)) throw new Error('unrecognized Adobe transcript schema');
          cache.set(sourceId, transcript);
        }
        refs.set(clipId, {source, clip, parent: await source.getParentBin()});
        const speakers = new Map((transcript.speakers || []).map(s => [s.id, s.name]));
        let n = 0;
        for (const segment of transcript.segments) {
          let group = [];
          const flush = () => {
            if (!group.length) return;
            const first = group[0], last = group[group.length - 1];
            const lo = Math.max(inTime.seconds, first.start);
            const hi = Math.min(outTime.seconds, last.start + last.duration);
            // Expand to cover spoken words, constrained to the visible source range.
            const inFrame = Math.max(Math.ceil(inTime.seconds / frameSeconds - 1e-6), Math.floor(lo / frameSeconds + 1e-6));
            const outFrame = Math.min(Math.floor(outTime.seconds / frameSeconds + 1e-6), Math.ceil(hi / frameSeconds - 1e-6));
            if (outFrame > inFrame) entries.push({
              segment_id: `${clipId}:s${n++}`, clip_id: clipId, source_id: sourceId,
              text: group.map(w => w.text).join(' '), speaker: speakers.get(segment.speaker) || 'Unknown',
              source_in: inFrame * frameSeconds, source_out: outFrame * frameSeconds,
              in_frame: inFrame, out_frame: outFrame,
              timeline_in: start.seconds + inFrame * frameSeconds - inTime.seconds,
              timeline_out: start.seconds + outFrame * frameSeconds - inTime.seconds
            });
            group = [];
          };
          for (const word of segment.words || []) {
            if (typeof word.text !== 'string' || !Number.isFinite(word.start) || !Number.isFinite(word.duration) || word.duration < 0)
              throw new Error('invalid transcript word timing');
            if (word.start >= inTime.seconds && word.start + word.duration <= outTime.seconds + 1e-6) {
              group.push(word);
              if (word.eos || group.length >= 45) flush();
            }
          }
          flush();
        }
      } catch (e) {
        entries.length = entryStart;
        refs.delete(clipId);
        warnings.push(`${source.name} (V${t + 1}): ${e.message}`);
      }
    }
  }
  entries.sort((a, b) => a.timeline_in - b.timeline_in);
  return { project, sequence, refs, timebase, frameSeconds,
    fingerprint: JSON.stringify(signatures), warnings,
    catalog: {sequence_id: sequence.guid.toString(), project_id: project.guid.toString(),
      sequence_name: sequence.name, frame_seconds: frameSeconds, segments: entries} };
}
function validateCuts(cuts, snapshot) {
  if (!Array.isArray(cuts) || !cuts.length || cuts.length > 300) throw new Error('Expected 1–300 cuts.');
  const byId = new Map(snapshot.catalog.segments.map(s => [s.segment_id, s]));
  return cuts.map(c => {
    const s = byId.get(c.segment_id);
    if (!s || c.clip_id !== s.clip_id || typeof c.source_in !== 'number' || typeof c.source_out !== 'number' ||
        Math.abs(c.source_in - s.source_in) > 1e-7 || Math.abs(c.source_out - s.source_out) > 1e-7)
      throw new Error('Cutlist contains an unknown clip or altered source range. Reanalyze.');
    return s;
  });
}
async function assemble(snapshot, cuts) {
  const selected = validateCuts(cuts, snapshot);
  const fresh = await scan();
  if (fresh.catalog.project_id !== snapshot.catalog.project_id || fresh.catalog.sequence_id !== snapshot.catalog.sequence_id ||
      fresh.timebase !== snapshot.timebase || fresh.fingerprint !== snapshot.fingerprint ||
      JSON.stringify(fresh.catalog.segments) !== JSON.stringify(snapshot.catalog.segments))
    throw new Error('Source sequence changed. Analyze Timeline again.');
  const project = fresh.project;
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const specs = selected.map((s, i) => ({s, ref: fresh.refs.get(s.clip_id), name: `RuffCut ${stamp} ${i + 1}`}));
  const tick = frame => ppro.TickTime.createWithTicks((BigInt(frame) * BigInt(fresh.timebase)).toString());
  // Subclips preserve original source-monitor marks. Adobe creates each in its source bin.
  transact(project, 'RuffCut: create source segments', () => specs.map(({s, ref, name}) =>
    ref.clip.createSubClipAction(name, tick(s.in_frame), tick(s.out_frame), true, {takeAudio: true, takeVideo: true})));
  const subclips = [];
  for (const spec of specs) {
    const matches = (await spec.ref.parent.getItems()).filter(x => x.name === spec.name);
    if (matches.length !== 1) throw new Error('Could not resolve generated subclip. Undo RuffCut: create source segments.');
    subclips.push(matches[0]);
  }
  const settings = await fresh.sequence.getSettings();
  const result = await project.createSequence(`RuffCut ${stamp}`);
  if (!result) throw new Error('Could not create output sequence. Generated subclips remain available.');
  try {
    transact(project, 'RuffCut: sequence settings', () => [result.createSetSettingsAction(settings)]);
    if (await result.getTimebase() !== fresh.timebase) throw new Error('Output timebase did not match source.');
    const editor = ppro.SequenceEditor.getEditor(result);
    let cursor = 0;
    transact(project, 'RuffCut: assemble script', () => subclips.map((subclip, i) => {
      const action = editor.createInsertProjectItemAction(subclip, tick(cursor), 0, 0, true);
      cursor += selected[i].out_frame - selected[i].in_frame;
      return action;
    }));
    // Read back actual V1 edits; never report success merely because a transaction returned.
    const track = await result.getVideoTrack(0);
    const actual = await track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    if (actual.length !== selected.length) throw new Error('Output clip count mismatch.');
    let frame = 0;
    for (let i = 0; i < actual.length; i++) {
      const a = await actual[i].getStartTime(), b = await actual[i].getEndTime();
      const source = await actual[i].getProjectItem();
      const endFrame = frame + selected[i].out_frame - selected[i].in_frame;
      if (a.ticks !== tick(frame).ticks || b.ticks !== tick(endFrame).ticks || await source.getId() !== await subclips[i].getId())
        throw new Error('Output timing or source verification failed.');
      frame = endFrame;
    }
    const audioTrack = await result.getAudioTrack(0);
    const audio = await audioTrack.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    if (audio.length !== selected.length) throw new Error('A1 clip count mismatch; check source audio channel mapping.');
    for (let i = 0; i < audio.length; i++) {
      const a = await audio[i].getStartTime(), b = await audio[i].getEndTime();
      const va = await actual[i].getStartTime(), vb = await actual[i].getEndTime();
      const source = await audio[i].getProjectItem();
      if (a.ticks !== va.ticks || b.ticks !== vb.ticks || await source.getId() !== await subclips[i].getId())
        throw new Error('A1 audio does not match V1 source and timing.');
    }
    await project.openSequence(result);
    return result.name;
  } catch (e) {
    await project.openSequence(result);
    throw new Error(`${e.message} Output sequence "${result.name}" is retained for inspection; source sequence is unchanged.`);
  }
}
module.exports = {scan, assemble, validateCuts};
