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
