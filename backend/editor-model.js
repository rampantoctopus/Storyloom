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
  function transcriptionRange(duration, mode, inPoint, outPoint) {
    const start = mode === 'whole' ? 0 : parseDuration(inPoint)
    const end = mode === 'whole' || !String(outPoint).trim() ? duration : parseDuration(outPoint)
    if (!Number.isFinite(duration) || start == null || end == null || start < 0 ||
        start >= duration || end <= start || end > duration + .001) return null
    return {start, end: Math.min(end, duration), seconds: Math.min(end, duration) - start}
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
  function auditionWindow(step, transcript, duration) {
    // Keep a little source sound around the timestamps, stopping at adjacent speech
    // or an intentional word-cut boundary.
    let start = step.cut_in ? step.start : Math.max(0, step.start - .12)
    let end = step.cut_out ? step.end : Math.min(duration, step.end + .16)
    for (const line of transcript) {
      if (line.sourceKey !== step.sourceKey || line.end < start || line.start > end) continue
      for (const word of line.words?.length ? line.words : [line]) {
        if (word.start < step.start && word.end > start) {
          start = Math.max(start, Math.min(step.start, word.end))
        }
        if (word.end > step.end && word.start < end) {
          end = Math.min(end, Math.max(step.end, word.start))
        }
      }
    }
    return {start, end}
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
  function resolveDraftAudio(card, catalog) {
    const spans = Array.isArray(card.word_spans) ? card.word_spans : []
    const ids = [...new Set([...spans.map(span => span?.line_id), ...card.line_ids])]
    const cited = ids.map(id => catalog.get(id))
    if (!ids.length && !spans.length) return {sources: [], audio: card.audio}
    if (cited.some(line => !line) || new Set(cited.map(line => line.sourceKey)).size > 1) {
      return {sources: [], audio: card.audio, unresolved: true,
        review: 'Review the source citations for this card before exporting the timeline.'}
    }
    try {
      const sources = draftSources(card, catalog)
      const audio = sources.map(line => line.text).join(' ')
      if (normalize(audio) === normalize(card.audio)) return {sources, audio}
    } catch (error) {
      if (!(error instanceof Error)) throw error
    }
    // A model can copy the quote exactly while miscounting the word indices.
    const wanted = card.audio.trim().split(/\s+/).map(wordKey).filter(Boolean)
    const words = cited.flatMap(line => hasWordTimings(line) ?
      line.words.map((word, index) => ({line, index, key: wordKey(word.text)})).filter(word => word.key) :
      [{key: null}])
    const matches = words.map((_, index) => index).filter(index =>
      wanted.length && wanted.every((key, offset) => words[index + offset]?.key === key))
    if (matches.length === 1) {
      const groups = []
      for (const {line, index} of words.slice(matches[0], matches[0] + wanted.length)) {
        const previous = groups.at(-1)
        if (previous?.line === line) previous.end = index
        else groups.push({line, start: index, end: index})
      }
      const sources = groups.map(({line, start, end}) => {
        const selected = line.words.slice(start, end + 1)
        return {...line, words: selected, text: selected.map(word => word.text).join(' '),
          start: selected[0].start, end: selected.at(-1).end, marks: undefined, low_confidence: undefined}
      })
      return {sources, audio: sources.map(line => line.text).join(' ')}
    }
    return {sources: cited, audio: cited.map(line => line.text).join(' '),
      review: 'Review this trim. Storyloom used the full cited passages because the proposed wording and word ranges disagreed.'}
  }
  function premierePassages(document) {
    const speakers = new Map()
    const speakerFor = id => {
      if (typeof id !== 'string' || !id) return {}
      if (!speakers.has(id)) {
        const number = speakers.size + 1
        speakers.set(id, {speaker: '', speaker_group: 'premiere:' + number, speaker_number: number})
      }
      return speakers.get(id)
    }
    for (const entry of document.speakers) {
      const speaker = speakerFor(entry?.id)
      const name = typeof entry?.name === 'string' ? entry.name.trim() : ''
      if (name && !/^(?:speaker[\s_-]*\d+|unknown(?: speaker)?)$/i.test(name)) speaker.speaker = name
    }

    const passages = []
    for (const segment of document.segments) {
      if (!segment || !Array.isArray(segment.words) || !Number.isFinite(segment.start) ||
          !Number.isFinite(segment.duration) || segment.start < 0 || segment.duration < 0) {
        throw new Error('The Premiere transcript contains an invalid source segment.')
      }
      const speaker = speakerFor(segment.speaker)
      let group = []
      const flush = () => {
        if (!group.length) return
        const start = group[0].start
        const end = group.reduce((last, word) => Math.max(last, word.end), start)
        if (end <= start) {
          throw new Error('A Premiere transcript passage is missing source timings.')
        }
        let offset = 0
        const low_confidence = group.flatMap(word => {
          const range = {start: offset, end: offset + word.text.length}
          offset = range.end + 1
          return Number.isFinite(word.confidence) && word.confidence < .5 ? [range] : []
        })
        passages.push({...speaker, start, end, text: group.map(word => word.text).join(' '),
          words: group.filter(word => word.end > word.start).map(({text, start, end}) => ({text, start, end})),
          low_confidence})
        group = []
      }
      for (const word of segment.words) {
        if (!word || typeof word.text !== 'string') throw new Error('The Premiere transcript contains an invalid word.')
        const text = normalize(word.text)
        if (text) {
          const {start, duration, confidence} = word
          const end = start + duration
          if (!Number.isFinite(start) || !Number.isFinite(duration) || !Number.isFinite(end) ||
              duration < 0 || start < 0 ||
              (group.length && start < group.at(-1).start)) {
            throw new Error('The Premiere transcript has invalid or out-of-order word timings.')
          }
          if (group.length && (start - group.at(-1).end > 1.5 || start - group[0].start >= 18)) flush()
          group.push({text, start, end, confidence})
        }
        if (word.eos === true) flush()
      }
      flush()
    }
    return passages
  }

  function readTranscript(text, name, source) {
    let passages, track, media
    text = text.replace(/^\uFEFF/, '')
    if (/\.txt$/i.test(name)) {
      passages = text.split(/\r?\n/).map(row => row.trim()).filter(Boolean).map(row => {
        const speaker = /^([\p{L}][\p{L} .'’\-]{0,49}):\s+(.+)$/u.exec(row)
        return {start: 0, end: 0, untimed: true, text: speaker?.[2] || row, speaker: speaker?.[1] || ''}
      })
    } else if (/\.(?:srt|vtt)$/i.test(name)) {
      const toSeconds = value => value.split(':').reduce((total, part) =>
        total * 60 + Number(part.replace(',', '.')), 0)
      passages = text.trim().split(/\r?\n\s*\r?\n/).filter(block => block &&
        !/^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/.test(block)).map(block => {
        const rows = block.split(/\r?\n/)
        if (rows.length > 1 && !rows[0].includes('-->')) rows.shift()
        const match = /^\s*((?:\d+:)?\d{2}:\d{2}[,.]\d{3})\s+-->\s+((?:\d+:)?\d{2}:\d{2}[,.]\d{3})(?:\s+.*)?$/.exec(rows.shift())
        if (!match) throw new Error('Invalid caption timestamp. Use clip-relative SRT or WebVTT.')
        const caption = rows.join(' ').trim()
        const voice = /^<v ([^>]+)>/i.exec(caption)
        return {start: toSeconds(match[1]), end: toSeconds(match[2]),
          text: caption.replace(/<[^>]+>/g, '').trim(), speaker: voice?.[1] || ''}
      })
    } else {
      const document = JSON.parse(text.replace(/^\uFEFF/, ''))
      if (Array.isArray(document?.segments) && Array.isArray(document.speakers) &&
          typeof document.language === 'string' && !document.format) {
        passages = premierePassages(document)
      } else {
        if (document?.format !== 'storyloom-transcript' || document.version !== 1 ||
            !Array.isArray(document.passages)) {
          throw new Error('Choose plain text, SRT, WebVTT, Storyloom JSON, or Premiere clip transcript JSON.')
        }
        media = document.source
        if (!media || !Number.isFinite(media.duration) || media.duration < 0 ||
            (source && !media.transcriptOnly && (Math.abs(media.duration - source.duration) > .05 ||
            media.frame_rate !== source.frame_rate || (media.timecode ?? null) !== (source.timecode ?? null) ||
            (media.size != null && source.size != null && media.size !== source.size)))) {
          throw new Error('This transcript describes a different source clip.')
        }
        passages = document.passages
        track = Number.isInteger(media.transcriptTrack) ? media.transcriptTrack : undefined
      }
    }
    if (!passages.length) throw new Error('This transcript contains no passages.')
    const validBounds = (range, start, end) => range && Number.isFinite(range.start) &&
      Number.isFinite(range.end) && range.start >= start && range.end > range.start && range.end <= end
    function readMarks(marks, length) {
      return Array.isArray(marks) ? marks.filter(mark => mark &&
        Number.isInteger(mark.start) && Number.isInteger(mark.end) &&
        mark.start >= 0 && mark.end > mark.start && mark.end <= length) : undefined
    }
    return {track, media, passages: passages.map(passage => {
      const untimed = passage?.untimed === true && passage.start === 0 && passage.end === 0
      if ((!untimed && !validBounds(passage, 0, (source?.duration ?? Infinity) + .05)) ||
          typeof passage?.text !== 'string' || !passage.text.trim()) {
        throw new Error('A transcript passage has no text or its timestamps fall outside the selected source.')
      }
      const {start, end, text, words, speaker, speaker_group, speaker_number, marks, low_confidence, ignored, context_only} = passage
      if (words != null && (!Array.isArray(words) || words.some(word =>
        !validBounds(word, start - .001, end + .001) || typeof word.text !== 'string' || !word.text.trim()))) {
        throw new Error('A transcript passage contains invalid word timings.')
      }
      return {start, end, text, words, ...(untimed ? {untimed: true} : {}), speaker: typeof speaker === 'string' ? speaker : '',
        ...(validSpeakerGroup(passage) ? {speaker_group, speaker_number} : {}),
        marks: readMarks(marks, text.length), low_confidence: readMarks(low_confidence, text.length),
        ignored: ignored === true, context_only: context_only === true}
    }).sort((a, b) => a.start - b.start)}
  }
  function requiredScriptDraft(cards, text) {
    if (!text?.trim()) return {cards, appended: false}
    const placed = cards.findIndex(card => card.requiredText || (!card.sources.length && card.audio === text))
    const required = placed >= 0 ? cards[placed] : {}
    const fixed = {...required, video: required.video || 'Proposed VO', audio: text,
      sources: [], unresolved: false, requiredText: true, tags: required.tags || []}
    const result = cards.flatMap((card, index) => index === placed ? [fixed] :
      card.requiredText || (!card.sources.length && card.audio === text) ? [] : [card])
    if (placed < 0) result.push(fixed)
    return {cards: result, appended: placed < 0}
  }
  function validSpeakerGroup(line) {
    if (typeof line.speaker_group !== 'string' || line.speaker_group.length > 64) return false
    const number = /^[\w-]+:([1-9]\d{0,8})$/.exec(line.speaker_group)?.[1]
    return number !== undefined && line.speaker_number === Number(number)
  }
  function speakerIdentity(line) {
    const name = line.speaker?.trim()
    if (name) return {key: 'name:' + name, label: name}
    if (validSpeakerGroup(line)) return {
      key: JSON.stringify([line.sourceKey, line.speaker_group]), label: 'Speaker ' + line.speaker_number
    }
    return {key: '', label: ''}
  }
  function speakerRuleKey(line) {
    const name = line.speaker?.trim()
    if (name) return 'name:' + name.normalize('NFKC').toLowerCase()
    return speakerIdentity(line).key || JSON.stringify([line.sourceKey, line.id])
  }
  function speakerReviewLines(lines, cutoff) {
    return cutoff > 0 ? lines.filter(line => line.start + .001 >= cutoff) : lines
  }
  function speakerPassageAt(lines, seconds) {
    const ordered = [...lines].sort((a, b) => a.start - b.start)
    return ordered.findLast(line => line.start <= seconds && seconds < line.end) ||
      ordered.find(line => line.start >= seconds)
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

  function sourceTimecode(media, seconds) {
    const rate = /^(\d+)\/(\d+)$/.exec(media?.frameRate || '')
    const label = /^(\d\d):(\d\d):(\d\d)([:;])(\d\d)$/.exec(media?.timecode || '')
    if (!rate || !label || !Number(rate[2]) || !Number.isFinite(seconds)) return null
    const fps = Number(rate[1]) / Number(rate[2])
    const nominal = Math.round(fps)
    const drop = label[4] === ';' && (nominal === 30 || nominal === 60) ? nominal / 15 : 0
    const minutes = Number(label[1]) * 60 + Number(label[2])
    const initial = (minutes * 60 + Number(label[3])) * nominal + Number(label[5])
    let frames = initial - drop * (minutes - Math.floor(minutes / 10)) + Math.floor(seconds * fps + 0.000001)
    if (drop) {
      const tenMinutes = 600 * nominal - 9 * drop
      const minute = 60 * nominal - drop
      const remainder = frames % tenMinutes
      frames += 9 * drop * Math.floor(frames / tenMinutes) + drop * Math.max(0, Math.floor((remainder - drop) / minute))
    }
    const parts = [Math.floor(frames / (3600 * nominal)) % 24, Math.floor(frames / (60 * nominal)) % 60,
      Math.floor(frames / nominal) % 60, frames % nominal].map(n => String(n).padStart(2, '0'))
    return `[${parts.slice(0, 3).join(':')}${drop ? ';' : ':'}${parts[3]}]`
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

  function spliceNotation(before, after, transcript, media, excludedKeys) {
    if (before.untimed || after.untimed) return
    const gap = after.start - before.end
    if (before.sourceKey === after.sourceKey && gap >= -.03) {
      if (gap <= .03) return
      if (gap <= 8) {
        const omitted = []
        let missing = false
        for (const line of transcript) {
          if (line.sourceKey !== after.sourceKey || line.end <= before.end + .01 || line.start >= after.start - .01) continue
          if (line.ignored || line.marks?.some(mark => mark.kind === 'ignore') || excludedKeys?.has(speakerRuleKey(line))) {
            missing = true
            continue
          }
          if (line.start >= before.end - .01 && line.end <= after.start + .01) {
            omitted.push(line.text.trim())
          } else if (hasWordTimings(line)) {
            omitted.push(...line.words.filter(word => word.start >= before.end - .01 &&
              word.end <= after.start + .01).map(word => word.text.trim()))
          } else {
            missing = true
          }
        }
        const text = omitted.filter(Boolean).join(' ')
        const sentences = text.split(/[.!?]+(?:\s+|$)/).filter(Boolean)
        if (!missing && text && text.split(/\s+/).length <= 22 && sentences.length <= 1) {
          return {text, strike: true}
        }
        if (!missing && !text && gap < 1) return
      }
    }
    return spliceMarker(after, media)
  }

  function spliceMarker(span, media) {
    const source = media.find(source => source.key === span.sourceKey)
    const sourceCode = sourceTimecode({frameRate: source?.frame_rate, timecode: source?.timecode}, span.start)
    const elapsed = new Date(Math.round(span.start * 1000)).toISOString().slice(11, 23)
    return {text: '// ' + (sourceCode || `[${elapsed}]`), splice: true}
  }

  function scriptAudioRuns(card, transcript, media, previous, excludedKeys) {
    const audio = card.audio
    const ranges = paperStrikeRanges(card.paperStrikes, audio.length)
    const insertions = new Map()
    const add = (at, ...runs) => insertions.set(at, [...(insertions.get(at) || []), ...runs])
    let cursor = 0
    for (const [index, source] of card.sources.entries()) {
      const phrase = source.text.trim().split(/\s+/).map(token => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')
      const match = phrase && new RegExp('(?:^|\\s)(' + phrase + ')(?=\\s|$)', 'g')
      if (match) match.lastIndex = cursor ? cursor - 1 : 0
      const anchor = match && match.exec(audio)
      if (anchor) cursor = anchor.index + anchor[0].length
      const predecessor = card.sources[index - 1] || previous
      const notation = predecessor && spliceNotation(predecessor, source, transcript, media, excludedKeys)
      if (!notation) continue
      if (index === 0 || anchor) {
        const at = index === 0 ? 0 : cursor - anchor[1].length
        add(at, notation, {text: ' '})
      } else {
        add(audio.length, {text: '\n'}, spliceMarker(source, media),
          {text: ' → “' + source.text.trim().split(/\s+/).slice(0, 8).join(' ') + '”'})
        if (notation.strike) add(audio.length, {text: ' '}, notation)
      }
    }
    for (const mark of card.struckText?.length ? card.struckText : (card.cuts || [])) {
      if (typeof mark.text !== 'string' || !mark.text) continue
      const at = Number.isInteger(mark.offset) ? Math.max(0, Math.min(mark.offset, audio.length)) : audio.length
      add(at, {text: ' '}, {text: mark.text, strike: true}, ...(at < audio.length ? [{text: ' '}] : []))
    }
    if (!insertions.size) return paperAudioRuns(audio, ranges)
    const edges = [...new Set([0, audio.length, ...ranges.flatMap(range => [range.start, range.end]), ...insertions.keys()])]
      .sort((a, b) => a - b)
    return edges.flatMap((start, index) => {
      const end = edges[index + 1]
      const runs = insertions.get(start) || []
      return end === undefined ? runs : [...runs, {text: audio.slice(start, end),
        strike: ranges.some(range => range.start <= start && range.end >= end)}]
    })
  }

  function scriptAnnotations(cards, transcript, media, excludedKeys) {
    let previous
    return cards.map(card => {
      const runs = scriptAudioRuns(card, transcript, media, previous, excludedKeys)
      if (card.sources.length) previous = card.sources.at(-1)
      return runs
    })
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
    speakerIdentity, speakerRuleKey, speakerReviewLines, speakerPassageAt, introductionNames,
    hasWordTimings, draftSources, resolveDraftAudio, parseSelects, parseDuration,
    inputDuration, subtractRanges, audibleRanges, auditionWindow, timedWords, cutWords,
    sourceTimecode, scriptAudioRuns, scriptAnnotations, transcriptionRange, requiredScriptDraft}
  root.StoryloomModel = api
  if (typeof module !== 'undefined') module.exports = api
})(globalThis)
