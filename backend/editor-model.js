/* Pure editing and time helpers shared by the editor and regression tests. */
(function(root) {
  const normalize = text => text.trim().replace(/\s+/g, ' ')
  function parseDuration(value) {
    const text = String(value).trim().toLowerCase()
    if (!text) return null
    if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text)
    if (/^\d+:\d{2}(?:\.\d+)?$/.test(text) || /^\d+:\d{2}:\d{2}(?:\.\d+)?$/.test(text)) {
      const parts = text.split(':').map(Number)
      if (parts.slice(1).some(part => part >= 60)) return null
      return parts.reduce((total, part) => total * 60 + part, 0)
    }
    const pattern = /(?:(\d+(?:\.\d+)?)\s*(?:h(?:ours?)?|hr)\s*)?(?:(\d+(?:\.\d+)?)\s*(?:m(?:in(?:utes?)?)?)\s*)?(?:(\d+(?:\.\d+)?)\s*(?:s(?:ec(?:onds?)?)?)\s*)?/
    const match = pattern.exec(text)
    if (!match || !match[0] || match[0].length !== text.length) return null
    return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0)
  }
  function inputDuration(seconds) {
    if (seconds == null || !Number.isFinite(Number(seconds))) return ''
    const value = Math.max(0, Math.round(Number(seconds) * 1000) / 1000)
    const rest = Math.round(value % 60 * 1000) / 1000
    return Math.floor(value / 60) + ':' + String(rest).padStart(rest < 10 ? (Number.isInteger(rest) ? 2 : String(rest).length + 1) : 2, '0')
  }
  function subtractRanges(start, end, cuts) {
    let ranges = [{start, end}]
    for (const cut of cuts) {
      ranges = ranges.flatMap(range => cut.end <= range.start || cut.start >= range.end ? [range] :
        [{start: range.start, end: Math.min(range.end, cut.start)},
         {start: Math.max(range.start, cut.end), end: range.end}].filter(part => part.end > part.start))
    }
    return ranges
  }
  function audibleRanges(card) {
    return card.sources.flatMap(source => {
      const cuts = (card.cuts || []).filter(cut => cut.sourceKey === source.sourceKey)
      return subtractRanges(source.start, source.end, cuts).map(range => ({...source, ...range,
        cut_in: cuts.some(cut => Math.abs(cut.end - range.start) < .000001),
        cut_out: cuts.some(cut => Math.abs(cut.start - range.end) < .000001)}))
    })
  }
  function timedWords(card, transcript) {
    return card.sources.flatMap(source => {
      const words = source.words || transcript.filter(line => line.sourceKey === source.sourceKey)
        .flatMap(line => line.words || []).filter(word => word.start >= source.start - .001 && word.end <= source.end + .001)
      if (!words.length || normalize(words.map(word => word.text).join(' ')) !== normalize(source.text)) {
        throw new Error('This bite has no matching word timings. Transcribe its source again to enable word cuts; your draft stays in place.')
      }
      if (words.some(word => !Number.isFinite(word.start) || !Number.isFinite(word.end) ||
          word.start < source.start - .001 || word.end > source.end + .001 || word.end <= word.start)) {
        throw new Error('This bite has invalid word timings. Transcribe its source again before making word cuts.')
      }
      return words.map(word => ({...word, sourceKey: source.sourceKey}))
    }).filter(word => !(card.cuts || []).some(cut => cut.sourceKey === word.sourceKey && cut.start < word.end && cut.end > word.start))
  }
  const wordKey = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  function matchCutWords(card, transcript, start, end) {
    const tokens = [...card.audio.matchAll(/\S+/g)]
    const first = tokens.findIndex(token => token.index + token[0].length > start)
    const last = tokens.findLastIndex(token => token.index < end)
    if (first < 0 || last < first) throw new Error('Select at least one spoken word.')
    const keys = tokens.map(token => wordKey(token[0]))
    const wanted = keys.slice(first, last + 1)
    if (wanted.some(key => !key)) throw new Error('Select the spoken words, including any attached punctuation.')
    const words = card.sources.flatMap(source => {
      const candidates = source.words?.length ? source.words : transcript
        .filter(line => line.sourceKey === source.sourceKey).flatMap(line => line.words || [])
      return candidates.filter(word => Number.isFinite(word.start) && Number.isFinite(word.end) &&
        word.end > word.start && word.start >= source.start - .001 && word.end <= source.end + .001 &&
        wordKey(word.text)).map(word => ({...word, sourceKey: source.sourceKey}))
    }).filter(word => !(card.cuts || []).some(cut => cut.sourceKey === word.sourceKey &&
      cut.start < word.end && cut.end > word.start))
    const spoken = words.map(word => wordKey(word.text))
    const matches = []
    for (let i = 0; i <= spoken.length - wanted.length; i++) {
      if (!wanted.every((key, j) => key === spoken[i + j])) continue
      let score = 0
      for (let j = 1; first - j >= 0 && keys[first - j] === spoken[i - j]; j++) score++
      for (let j = 0; last + 1 + j < keys.length &&
        keys[last + 1 + j] === spoken[i + wanted.length + j]; j++) score++
      matches.push({i, score})
    }
    matches.sort((a, b) => b.score - a.score)
    if (!matches.length || matches[0].score === matches[1]?.score) {
      const error = new Error(words.length
        ? 'The written audio differs from the recording or the selected words repeat. Select a longer phrase or check the wording in Source context.'
        : 'No word timings are available for this bite yet.')
      error.code = 'word-match'
      throw error
    }
    const chosen = words.slice(matches[0].i, matches[0].i + wanted.length)
    const from = tokens[first].index
    const to = tokens[last].index + tokens[last][0].length
    const left = card.audio.slice(0, from).trimEnd()
    const right = card.audio.slice(to).trimStart()
    return {audio: [left, right].filter(Boolean).join(' '), removed: card.audio.slice(from, to),
      offset: left.length, cuts: [...(card.cuts || []), ...chosen.map(({sourceKey, start, end, text}) =>
        ({sourceKey, start, end, text: text.trim()}))]}
  }
  function cutWords(card, transcript, start, end) {
    if (start === end) throw new Error('Select the words to strike out in the Audio column first.')
    if (!card.sources.length) return {audio: card.audio.slice(0, start) + card.audio.slice(end), cuts: card.cuts || [], offset: start, removed: card.audio.slice(start, end)}
    return matchCutWords(card, transcript, start, end)
  }

  function parseSelects(result, transcript) {
    if (!result || !Array.isArray(result.selects)) throw new Error('Expected a selects list with transcript line IDs.')
    const catalog = new Map(transcript.filter(line => !line.ignored && !line.context_only &&
      !line.marks?.some(mark => mark.kind === 'ignore')).map(line => [line.id, line]))
    return result.selects.map((item, index) => {
      if (!item || typeof item.title !== 'string' || typeof item.reason !== 'string' ||
          !Array.isArray(item.line_ids) || !item.line_ids.length ||
          !item.line_ids.every(Number.isSafeInteger)) throw new Error(`Select ${index + 1} needs a title, reason and source line IDs.`)
      const matched = item.line_ids.map(id => catalog.get(id))
      if (matched.some(line => !line) || matched.some((line, i) => line.sourceKey !== matched[0].sourceKey ||
          i > 0 && (line.id !== matched[i - 1].id + 1 || line.start < matched[i - 1].end - .001))) {
        throw new Error(`Select ${index + 1} must use consecutive eligible passages from one source.`)
      }
      return {title:item.title, reason:item.reason, video:item.title, audio:matched.map(line => line.text).join(' '),
        sources:structuredClone(matched), tags:Array.isArray(item.tags) ? item.tags.filter(tag => typeof tag === 'string') : [],
        enabled:true, suggestedOrder:index}
    })
  }
  function hasWordTimings(line) {
    return Array.isArray(line.words) && line.words.length > 0 &&
      line.words.every(word => typeof word.text === 'string' && word.text.trim().split(/\s+/).length === 1 &&
        Number.isFinite(word.start) && Number.isFinite(word.end) && word.end > word.start &&
        word.start >= line.start - .001 && word.end <= line.end + .001) &&
      normalize(line.words.map(word => word.text).join(' ')) === normalize(line.text)
  }
  function draftSources(card, catalog) {
    if (card.word_spans == null || Array.isArray(card.word_spans) && !card.word_spans.length) {
      return card.line_ids.map(id => catalog.get(id))
    }
    if (!Array.isArray(card.word_spans)) throw new Error('Word spans must be an array.')
    const sources = card.word_spans.map(span => {
      const line = catalog.get(span.line_id)
      if (!line || !hasWordTimings(line) || !Number.isSafeInteger(span.first_word) ||
          !Number.isSafeInteger(span.last_word) || span.first_word < 1 ||
          span.last_word < span.first_word || span.last_word > line.words.length) {
        throw new Error('A proposed word splice does not match available source word timings. Use whole passages or review the source.')
      }
      const words = line.words.slice(span.first_word - 1, span.last_word)
      return {...line, text: words.map(word => word.text.trim()).join(' '), start: words[0].start,
        end: words.at(-1).end, words, marks: undefined, low_confidence: undefined}
    })
    if (new Set(sources.map(line => line.sourceKey)).size > 1) throw new Error('Use a separate card for each source clip in a word splice.')
    if (normalize(card.audio) !== normalize(sources.map(line => line.text).join(' '))) {
      throw new Error('The proposed word-splice Audio must contain only the exact selected recorded words.')
    }
    return sources
  }
  function readTranscript(text, name, source) {
    let passages, track
    if (/\.srt$/i.test(name)) {
      const toSeconds = value => value.split(':').reduce((total, part) =>
        total * 60 + Number(part.replace(',', '.')), 0)
      passages = text.replace(/^\uFEFF/, '').trim().split(/\r?\n\s*\r?\n/).filter(Boolean).map(block => {
        const rows = block.split(/\r?\n/)
        if (/^\d+$/.test(rows[0].trim())) rows.shift()
        const match = /^\s*(\d+:\d{2}:\d{2}[,.]\d{3})\s+-->\s+(\d+:\d{2}:\d{2}[,.]\d{3})(?:\s+.*)?$/.exec(rows.shift())
        if (!match) throw new Error('Invalid SRT timestamp. Use a clip-relative SRT file.')
        return {start: toSeconds(match[1]), end: toSeconds(match[2]), text: rows.join(' ').trim()}
      })
    } else {
      const document = JSON.parse(text.replace(/^\uFEFF/, ''))
      if (document?.format !== 'storyloom-transcript' || document.version !== 1 ||
          !Array.isArray(document.passages)) throw new Error('Choose a Storyloom transcript JSON or SRT file.')
      const media = document.source
      if (!media || !Number.isFinite(media.duration) || Math.abs(media.duration - source.duration) > .05 ||
          media.frame_rate !== source.frame_rate || (media.timecode ?? null) !== (source.timecode ?? null) ||
          (media.size != null && source.size != null && media.size !== source.size)) {
        throw new Error('This transcript describes a different source clip.')
      }
      passages = document.passages
      track = Number.isInteger(media.transcriptTrack) ? media.transcriptTrack : undefined
    }
    if (!passages.length) throw new Error('This transcript contains no passages.')
    const validBounds = (range, start, end) => range && Number.isFinite(range.start) &&
      Number.isFinite(range.end) && range.start >= start && range.end > range.start && range.end <= end
    function readMarks(marks, length) {
      return Array.isArray(marks) ? marks.filter(mark => mark &&
        Number.isInteger(mark.start) && Number.isInteger(mark.end) &&
        mark.start >= 0 && mark.end > mark.start && mark.end <= length) : undefined
    }
    return {track, passages: passages.map(passage => {
      if (!validBounds(passage, 0, source.duration + .05) || typeof passage.text !== 'string' || !passage.text.trim()) {
        throw new Error('A transcript passage has no text or its timestamps fall outside the selected source.')
      }
      const {start, end, text, words, speaker, speaker_group, speaker_number, marks, low_confidence, ignored, context_only} = passage
      if (words != null && (!Array.isArray(words) || words.some(word =>
        !validBounds(word, start - .001, end + .001) || typeof word.text !== 'string' || !word.text.trim()))) {
        throw new Error('A transcript passage contains invalid word timings.')
      }
      return {start, end, text, words, speaker: typeof speaker === 'string' ? speaker : '',
        ...(validSpeakerGroup(passage) ? {speaker_group, speaker_number} : {}),
        marks: readMarks(marks, text.length), low_confidence: readMarks(low_confidence, text.length),
        ignored: ignored === true, context_only: context_only === true}
    }).sort((a, b) => a.start - b.start)}
  }
  function validSpeakerGroup(line) {
    return typeof line.speaker_group === 'string' && line.speaker_group.length <= 64 &&
      /^[\w-]+:[1-8]$/.test(line.speaker_group) && line.speaker_number === Number(line.speaker_group.at(-1))
  }
  function speakerIdentity(line) {
    const name = line.speaker?.trim()
    if (name) return {key: 'name:' + name, label: name}
    if (validSpeakerGroup(line)) return {
      key: JSON.stringify([line.sourceKey, line.speaker_group]), label: 'Speaker ' + line.speaker_number
    }
    return {key: '', label: ''}
  }
  function introductionNames(transcript) {
    const matches = new Map()
    for (const line of transcript) {
      if (line.speaker?.trim() || !validSpeakerGroup(line)) continue
      const match = /^my name is ([\p{Lu}][\p{L}'’\-]*(?: [\p{Lu}][\p{L}'’\-]*){0,3})(?=[.,!?;:]|$)/u
        .exec(line.text.replace(/^My name is /, 'my name is '))
      if (!match) continue
      const names = matches.get(line.speaker_group) || new Map()
      if (!names.has(match[1])) names.set(match[1], {name: match[1], evidence: [line]})
      matches.set(line.speaker_group, names)
    }
    return matches
  }
  function paperStrikeRanges(ranges, length) {
    const normalized = []
    const sorted = (Array.isArray(ranges) ? ranges : [])
      .filter(range => range && Number.isInteger(range.start) && Number.isInteger(range.end) &&
        range.start >= 0 && range.end > range.start && range.end <= length)
      .sort((a, b) => a.start - b.start || a.end - b.end)
    for (const range of sorted) {
      const last = normalized.at(-1)
      if (last && range.start <= last.end) last.end = Math.max(last.end, range.end)
      else normalized.push({...range})
    }
    return normalized
  }

  function paperAudioRuns(text, ranges, legacy = []) {
    const runs = []
    let cursor = 0
    for (const {start, end} of paperStrikeRanges(ranges, text.length)) {
      if (cursor < start) runs.push({text: text.slice(cursor, start)})
      runs.push({text: text.slice(start, end), strike: true})
      cursor = end
    }
    if (cursor < text.length) runs.push({text: text.slice(cursor)})
    for (const mark of legacy) {
      if (typeof mark.text === 'string' && mark.text) runs.push({text: ' '}, {text: mark.text, strike: true})
    }
    return runs
  }

  function movePaperStrikes(before, after, ranges) {
    if (before === after) return ranges
    let start = 0
    while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++
    let suffix = 0
    while (suffix < Math.min(before.length, after.length) - start &&
        before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++
    const end = before.length - suffix
    const delta = after.length - before.length
    return paperStrikeRanges(ranges, before.length).flatMap(range => {
      const result = []
      if (range.start < start) result.push({start: range.start, end: Math.min(range.end, start)})
      if (range.end > end) result.push({start: Math.max(range.start, end) + delta, end: range.end + delta})
      return result
    })
  }
  const api = {paperStrikeRanges, paperAudioRuns, movePaperStrikes, readTranscript, validSpeakerGroup,
    speakerIdentity, introductionNames, hasWordTimings, draftSources, parseSelects, parseDuration,
    inputDuration, subtractRanges, audibleRanges, timedWords, cutWords}
  root.StoryloomModel = api
  if (typeof module !== 'undefined') module.exports = api
})(globalThis)
