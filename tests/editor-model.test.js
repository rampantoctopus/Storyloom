const test = require('node:test')
const assert = require('node:assert/strict')
const {parseDuration, inputDuration, subtractRanges, audibleRanges, cutWords} = require('../backend/editor-model.js')

test('durations accept clock, minutes, hours, and plain seconds with strict invalid input', () => {
  for (const [text, seconds] of [['2:30',150],['2m 30s',150],['2 min',120],['1h 2m',3720],['1:02:03',3723],['150',150],['0:00',0],['2.5m',150]]) assert.equal(parseDuration(text), seconds, text)
  for (const text of ['', 'nonsense','2:75','-3','3m trailing','1::2','0:2']) assert.equal(parseDuration(text), null, text)
  assert.equal(inputDuration(150), '2:30')
  assert.equal(inputDuration(9.2), '0:09.2')
})
const source = {sourceKey:'a', start:10,end:12,text:'One two three.',words:[
  {text:'One',start:10,end:10.4},{text:'two',start:10.5,end:10.9},{text:'three.',start:11,end:12}]}

test('word strike removes exact timed words from audio and playback ranges', () => {
  const card = {audio:'One two three.',sources:[source]}
  const edit = cutWords(card,[],4,7)
  assert.equal(edit.audio,'One three.')
  assert.equal(edit.removed,'two')
  const updated = {...card,...edit}
  assert.deepEqual(audibleRanges(updated).map(({start,end})=>({start,end})),[{start:10,end:10.5},{start:10.9,end:12}])
  const second = cutWords(updated,[],4,10)
  assert.equal(second.audio,'One')
  assert.equal(second.cuts.length,2)
})
test('word strike refuses guessed timing or rewritten recorded wording', () => {
  assert.throws(()=>cutWords({audio:'One two three.',sources:[{...source,words:undefined}]},[],4,7),/word timings/)
  assert.throws(()=>cutWords({audio:'One rewritten three.',sources:[source]},[],4,13),/differs from the recording/)
  assert.throws(()=>cutWords({audio:'One two three.',sources:[source]},[],4,4),/Select/)
})
test('retranscription supplies missing legacy timing without replacing the draft',()=>{
  const card={audio:source.text,sources:[{...source,words:undefined}]}
  assert.equal(cutWords(card,[source],4,7).audio,'One three.')
})
test('range subtraction handles overlapping cuts, whole-card removal and other sources',()=>{
  assert.deepEqual(subtractRanges(0,10,[{start:2,end:5},{start:3,end:7}]),[{start:0,end:2},{start:7,end:10}])
  assert.deepEqual(subtractRanges(0,10,[{start:0,end:10}]),[])
  assert.equal(audibleRanges({sources:[source],cuts:[{sourceKey:'other',start:10,end:12}]}).length,1)
})

const {parseSelects, draftSources, hasWordTimings} = require('../backend/editor-model.js')
const transcript = [{...source,id:1},{...source,id:2,start:12,end:14,text:'More here.',words:[{text:'More',start:12,end:13},{text:'here.',start:13,end:14}]}]
test('selects reference exact eligible transcript passages and retain useful reasoning',()=>{
  const result=parseSelects({selects:[{title:'A useful moment',line_ids:[1,2],reason:'A revealing detail',tags:['Fact']}]},transcript)
  assert.equal(result[0].audio,'One two three. More here.')
  assert.equal(result[0].sources[0].start,10)
  assert.equal(result[0].reason,'A revealing detail')
  assert.equal(result[0].enabled,true)
  result[0].sources[0].text='changed'
  assert.equal(transcript[0].text,'One two three.')
})
test('selects reject fabricated, omitted, context-only, nonconsecutive and mixed-source bites',()=>{
  const entry=ids=>({selects:[{title:'test',reason:'test',line_ids:ids}]})
  assert.throws(()=>parseSelects(entry([999]),transcript),/eligible/)
  assert.throws(()=>parseSelects(entry([1]),[{...transcript[0],context_only:true}]),/eligible/)
  assert.throws(()=>parseSelects(entry([1]),[{...transcript[0],marks:[{kind:'ignore',start:0,end:1}]}]),/eligible/)
  assert.throws(()=>parseSelects(entry([1,3]),[transcript[0],{...transcript[1],id:3}]),/consecutive/)
  assert.throws(()=>parseSelects(entry([1,2]),[transcript[0],{...transcript[1],sourceKey:'b'}]),/one source/)
})
test('radio-cut drafting resolves exact partial phrases into timed source ranges',()=>{
  assert.equal(hasWordTimings(transcript[0]),true)
  const catalog=new Map(transcript.map(line=>[line.id,line]))
  const spans=draftSources({audio:'One three.',line_ids:[],word_spans:[
    {line_id:1,first_word:1,last_word:1},{line_id:1,first_word:3,last_word:3}]},catalog)
  assert.deepEqual(spans.map(line=>[line.text,line.start,line.end]),[['One',10,10.4],['three.',11,12]])
  assert.throws(()=>draftSources({audio:'Invented words',line_ids:[],word_spans:[{line_id:1,first_word:1,last_word:1}]},catalog),/exact/)
  assert.throws(()=>draftSources({audio:'bad',line_ids:[],word_spans:[{line_id:1,first_word:0,last_word:1}]},catalog),/timings/)
  assert.throws(()=>draftSources({audio:'bad',line_ids:[],word_spans:[{line_id:2,first_word:1,last_word:99}]},catalog),/timings/)
})

test('word cut matches a uniquely recorded phrase even if nearby script text was edited', () => {
  const card = {audio:'One two, rewritten.', sources:[source]}
  const result = cutWords(card, [], 4, 8)
  assert.equal(result.audio, 'One rewritten.')
  assert.deepEqual(result.cuts, [{sourceKey:'a', start:10.5, end:10.9, text:'two'}])
})

test('transcript interchange validates source identity and clips out-of-range imports', () => {
  const {readTranscript} = require('../backend/editor-model.js')
  const media = {duration:20, frame_rate:'25/1', timecode:null}
  const native = {format:'storyloom-transcript', version:1, source:media,
    passages:[{...source, speaker:'Alex', marks:[{start:0,end:3,kind:'great'}]}]}
  const [passage] = readTranscript(JSON.stringify(native), 'source.json', media).passages
  assert.equal(passage.speaker, 'Alex')
  assert.deepEqual(passage.words, source.words)
  assert.equal(passage.marks[0].kind, 'great')
  assert.throws(() => readTranscript(JSON.stringify(native), 'source.json', {...media,duration:21}), /different source/)
  const srt = '1\n00:00:01,000 --> 00:00:03,000\nHello there.\n'
  assert.equal(readTranscript(srt, 'source.srt', media).passages[0].start, 1)
  assert.throws(() => readTranscript(srt, 'source.srt', {...media,duration:2}), /outside/)
})

test('paper strikes keep the full script and follow ordinary typing', () => {
  const {paperAudioRuns, movePaperStrikes, paperStrikeRanges} = require('../backend/editor-model.js')
  const text = 'Keep this pause here'
  const strikes = paperStrikeRanges([{start:5,end:9},{start:9,end:15}], text.length)
  assert.deepEqual(paperAudioRuns(text, strikes), [
    {text:'Keep '}, {text:'this pause',strike:true}, {text:' here'}
  ])
  assert.deepEqual(movePaperStrikes(text, 'Please ' + text, strikes), [{start:12,end:22}])
  assert.deepEqual(movePaperStrikes(text, 'Keep other here', strikes), [])
})

test('detected speaker IDs stay source-specific and explicit introductions require agreement', () => {
  const {speakerIdentity, introductionNames, readTranscript} = require('../backend/editor-model.js')
  const alice = {sourceKey: 'clip-a', speaker_group: 'take-a:1', speaker_number: 1,
    text: 'My name is Alice Morgan.', start: 1, end: 3}
  const clipB = {...alice, sourceKey: 'clip-b', text: 'I was talking to Alice Morgan.'}
  assert.notEqual(speakerIdentity(alice).key, speakerIdentity(clipB).key)
  assert.equal(speakerIdentity(alice).label, 'Speaker 1')
  assert.equal(introductionNames([clipB]).size, 0)
  assert.equal(introductionNames([alice]).get('take-a:1').get('Alice Morgan').evidence[0], alice)
  assert.equal(introductionNames([alice, {...alice, text: 'My name is Robert Evans.'}]).get('take-a:1').size, 2)
  assert.equal(introductionNames([{...alice, speaker:'Confirmed'}]).size, 0)
  const source = {duration: 100, frame_rate: '24/1'}
  const payload = JSON.stringify({format:'storyloom-transcript', version:1, source, passages:[alice]})
  const {passages} = readTranscript(payload, 'voice.json', source)
  assert.equal(passages[0].speaker_group, 'take-a:1')
  assert.equal(passages[0].speaker_number, 1)
})

test('draft recovery fixes a unique off-by-one quote and flags an unsupported quote', () => {
  const {resolveDraftAudio} = require('../backend/editor-model.js')
  const line = {id: 9, sourceKey: 'one', text: 'We found the answer.', start: 10, end: 14,
    words: ['We', 'found', 'the', 'answer.'].map((text, index) => ({text, start: index + 10, end: index + 11}))}
  const catalog = new Map([[9, line]])
  const draft = {audio: 'found the answer', line_ids: [], word_spans: [{line_id:9, first_word:1, last_word:3}]}
  const recovered = resolveDraftAudio(draft, catalog)
  assert.equal(recovered.audio, 'found the answer.')
  assert.equal(recovered.sources[0].start, 11)
  const flagged = resolveDraftAudio({...draft, audio: 'We made this up.'}, catalog)
  assert.equal(flagged.audio, line.text)
  assert.match(flagged.review, /full cited passages/)
  const missing = resolveDraftAudio(draft, new Map())
  assert.equal(missing.unresolved, true)
  assert.deepEqual(missing.sources, [])
})

test('speaker rules follow a confirmed name across clips and keep unnamed groups source-specific', () => {
  const {speakerRuleKey} = require('../backend/editor-model.js')
  assert.equal(speakerRuleKey({speaker:' Sam ', sourceKey:'a'}), speakerRuleKey({speaker:'SAM', sourceKey:'b'}))
  const voice = {speaker_group:'take:1', speaker_number:1}
  assert.notEqual(speakerRuleKey({...voice, sourceKey:'a'}), speakerRuleKey({...voice, sourceKey:'b'}))
  assert.notEqual(speakerRuleKey({sourceKey:'a', id:1}), speakerRuleKey({sourceKey:'a', id:2}))
})

test('audition padding stops at neighboring speech, source ends, and deliberate cuts', () => {
  const {auditionWindow} = require('../backend/editor-model.js')
  const step = {sourceKey:'a', start:1, end:2}
  const transcript = [
    {sourceKey:'a', start:.8, end:.95},
    {sourceKey:'a', start:1, end:2},
    {sourceKey:'a', start:2.08, end:2.3}
  ]
  assert.deepEqual(auditionWindow(step, transcript, 3), {start:.95, end:2.08})
  assert.deepEqual(auditionWindow({...step, cut_in:true, cut_out:true}, transcript, 3), {start:1, end:2})
  assert.deepEqual(auditionWindow({sourceKey:'b',start:0,end:2.98}, transcript, 3), {start:0,end:3})
})

test('script splices show short omitted speech inline and longer jumps before the next phrase', () => {
  const {scriptAnnotations} = require('../backend/editor-model.js')
  const passage = (text, start, end, sourceKey = 'clip') => ({text, start, end, sourceKey})
  const first = passage('We started.', 0, 1)
  const omitted = passage('This sentence was skipped.', 1.1, 2.1)
  const second = passage('We finished.', 2.25, 3)
  const third = passage('The next day.', 50, 51)
  const cards = [
    {audio:'We started. We finished.', sources:[first, second], paperStrikes:[{start:15,end:24}]},
    {audio:third.text, sources:[third]}
  ]
  const media = [{key:'clip', frame_rate:'25/1', timecode:'01:02:00:00'}]
  const [short, long] = scriptAnnotations(cards, [first, omitted, second, third], media)
  assert.equal(short.map(run => run.text).join(''), 'We started. This sentence was skipped. We finished.')
  assert.deepEqual(short.filter(run => run.strike).map(run => run.text), ['This sentence was skipped.', 'finished.'])
  assert.deepEqual(long[0], {text:'// [01:02:50:00]', splice:true})
  assert.equal(long.map(run => run.text).join(''), '// [01:02:50:00] The next day.')
  const crew = {...omitted, speaker: 'Camera crew'}
  const [withCrewExcluded] = scriptAnnotations(cards, [first, crew, second, third], media,
    new Set(['name:camera crew']))
  assert.ok(withCrewExcluded.some(run => run.splice && run.text === '// [01:02:02:06]'))
  assert.ok(withCrewExcluded.every(run => run.text !== crew.text))
})

test('cut notation handles an internal word omission, natural pauses, and sources without embedded timecode', () => {
  const {scriptAudioRuns} = require('../backend/editor-model.js')
  const sourceKey = 'clip'
  const words = ['We', 'really', 'agree.'].map((text,index) => ({text, start:1+index, end:1.5+index}))
  const line = {sourceKey, text:'We really agree.', start:1, end:3.5, words}
  const spans = [words[0], words[2]].map(word => ({...word, sourceKey}))
  const runs = scriptAudioRuns({audio:'We agree.',sources:spans}, [line], [])
  assert.deepEqual(runs.filter(run=>run.strike).map(run=>run.text), ['really'])
  const pause = {sourceKey, text:'Next.', start:4, end:4.4}
  assert.equal(scriptAudioRuns({audio:'Next.',sources:[pause]}, [line,pause], [], line).length, 1)
  const other = {...pause, sourceKey:'other'}
  assert.deepEqual(scriptAudioRuns({audio:'Next.',sources:[other]}, [line,other], [], line)[0],
    {text:'// [00:00:04.000]',splice:true})
})

test('transcription range accepts playhead-style In and Out and a blank Out runs through the clip', () => {
  const {transcriptionRange} = require('../backend/editor-model.js')
  assert.deepEqual(transcriptionRange(422.5, 'marked', '1:20.25', ''), {
    start: 80.25, end: 422.5, seconds: 342.25
  })
  assert.deepEqual(transcriptionRange(422.5, 'marked', '1:20.25', '2:00'), {
    start: 80.25, end: 120, seconds: 39.75
  })
  assert.equal(transcriptionRange(60, 'marked', '0:55', '0:40'), null)
  assert.equal(transcriptionRange(60, 'marked', '0', 'not a time'), null)
  assert.deepEqual(transcriptionRange(5.5, 'whole', 'invalid', 'invalid'), {start: 0, end: 5.5, seconds: 5.5})
})

test('speaker cutoff leaves original passages accessible and playhead selects a later passage', () => {
  const {speakerReviewLines, speakerPassageAt} = require('../backend/editor-model.js')
  const chatter = {id:1, start:0, end:4}
  const later = {id:2, start:80, end:85}
  const transcript = [chatter, later]
  assert.deepEqual(speakerReviewLines(transcript, 60), [later])
  assert.equal(speakerPassageAt(transcript, 82), later)
  assert.equal(speakerPassageAt(transcript, 79), later)
  assert.equal(speakerPassageAt(transcript, 2), chatter)
  assert.equal(speakerPassageAt(transcript, 86), undefined)
})

test('outside transcripts work as timed captions or untimed text without a media source', () => {
  const {readTranscript} = require('../backend/editor-model.js')
  const captions = readTranscript('1\n00:00:02,250 --> 00:00:04,000\nExternal caption.','outside.srt')
  assert.equal(captions.passages[0].start, 2.25)
  assert.equal(captions.passages[0].end, 4)
  const vtt = readTranscript('WEBVTT\n\n00:06.000 --> 00:07.000\n<v Guest>Named passage</v>','outside.vtt')
  assert.equal(vtt.passages[0].speaker, 'Guest')
  const plain = readTranscript('Speaker Name: Interview answer.\n\nAnother passage.', 'outside.txt')
  assert.deepEqual(plain.passages.map(({text,speaker,untimed,start,end}) => ({text,speaker,untimed,start,end})), [
    {text:'Interview answer.',speaker:'Speaker Name',untimed:true,start:0,end:0},
    {text:'Another passage.',speaker:'',untimed:true,start:0,end:0},
  ])
  assert.throws(() => readTranscript('1\n00:00:02,250 --> 00:00:04,000\nClip mismatch.','outside.srt',{duration:3}), /outside/)
})

test('required scripted text is inserted once and preserves exact wording and line breaks', () => {
  const {requiredScriptDraft} = require('../backend/editor-model.js')
  const exact = '  Keep this wording.\n\nKeep this paragraph, too.  '
  const cited = {video:'Bite',audio:'Quoted source.',sources:[{}]}
  const marker = {requiredText:true,video:'Over titles',audio:'Changed wording!',sources:[],seconds:4}
  const placed = requiredScriptDraft([cited,marker,marker], exact)
  assert.equal(placed.appended,false)
  assert.deepEqual(placed.cards.map(card => card.audio),[cited.audio,exact])
  assert.equal(placed.cards[1].video,'Over titles')
  assert.equal(placed.cards[1].seconds,4)
  assert.equal(requiredScriptDraft([cited],exact).cards[1].audio,exact)
})

test('Premiere clip JSON retains timed words and stable speaker groups across sentence breaks', () => {
  const {readTranscript, hasWordTimings, validSpeakerGroup} = require('../backend/editor-model.js')
  const word = (text, start, duration, eos = false, confidence = 1) => ({text,start,duration,eos,confidence})
  const speakers = Array.from({length: 10}, (_, i) => ({id:'s'+i,name:'Speaker '+(i+1)}))
  speakers[0].name = 'Producer'
  const input = {language:'en-US',speakers,segments:[
    {start:1,duration:3,speaker:'s9',words:[word('First.',1.1,.2,true),word('',1.4,.2),
      word('Next',2,.3,false,.4),word('sentence.',2.4,.6,true)]},
    {start:4,duration:2,speaker:'s0',words:[word('Question?',4,.7,true)]}
  ]}
  const {passages} = readTranscript(JSON.stringify(input),'clip.mp4.json',{duration:6})
  assert.deepEqual(passages.map(line=>line.text),['First.','Next sentence.','Question?'])
  assert.deepEqual(passages.map(line=>line.speaker),['','','Producer'])
  assert.deepEqual(passages.map(line=>line.speaker_group),['premiere:10','premiere:10','premiere:1'])
  assert.ok(passages.every(validSpeakerGroup))
  assert.ok(passages.every(hasWordTimings))
  assert.deepEqual(passages[1].low_confidence,[{start:0,end:4}])
  assert.deepEqual(passages[1].words,[{text:'Next',start:2,end:2.3},{text:'sentence.',start:2.4,end:3}])
  assert.throws(() => readTranscript(JSON.stringify(input),'clip.mp4.json',{duration:3}), /outside/)
  input.segments[0].words[0].duration = null
  assert.throws(() => readTranscript(JSON.stringify(input),'clip.mp4.json'), /invalid or out-of-order/)
})
