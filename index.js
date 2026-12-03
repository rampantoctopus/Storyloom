const {entrypoints, storage} = require('uxp');
const timeline = require('./timeline.js');
const $ = id => document.getElementById(id);
let token = '', session = '', snapshot = null, cutlist = [], busy = false;
entrypoints.setup({panels: {ruffcut: {show() {}}}});
function status(text) { $('status').textContent = text; }
function show(page) {
  ['chat', 'cut', 'settings'].forEach(p => {
    $(p + 'Page').classList.toggle('hidden', p !== page);
    $(p + 'Tab').classList.toggle('active', p === page);
  });
  $('workspace').scrollTop = 0;
}
function message(role, text) {
  const div = document.createElement('div');
  div.className = `message ${role}`;
  div.textContent = `${role === 'user' ? 'You' : 'RuffCut'}\n${text}`;
  $('messages').appendChild(div);
  $('workspace').scrollTop = $('workspace').scrollHeight;
}
async function api(path, body) {
  if (!token) throw new Error('Import the bridge pairing file first.');
  const response = await fetch('http://localhost:8765' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json'},
    ...(body === undefined ? {} : {body: JSON.stringify(body)})
  });
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.detail === 'string' ? data.detail : `Bridge rejected the request (${response.status}).`);
  return data;
}
function action(id, fn) {
  $(id).addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    status('Working…');
    try { await fn(); }
    catch (e) { status(e.message || String(e)); }
    finally { busy = false; }
  });
}
function acceptReply(reply) {
  if (reply.cutlist.length) timeline.validateCuts(reply.cutlist, snapshot);
  cutlist = reply.cutlist;
  message('assistant', reply.message);
  $('handoff').classList.add('hidden');
  $('cuts').textContent = '';
  const segments = new Map(snapshot.catalog.segments.map(s => [s.segment_id, s]));
  cutlist.forEach((cut, i) => {
    const div = document.createElement('div'), s = segments.get(cut.segment_id);
    div.className = 'cut';
    div.textContent = `${i + 1}. ${s.speaker}\n${s.text}\nSource ${cut.source_in.toFixed(3)}–${cut.source_out.toFixed(3)} s\n${cut.reason}`;
    $('cuts').appendChild(div);
  });
  const duration = cutlist.reduce((n, c) => n + c.source_out - c.source_in, 0);
  $('summary').textContent = `${cutlist.length} segments · ${duration.toFixed(1)} seconds · target ${$('runtime').value} seconds`;
  $('assemble').disabled = !cutlist.length;
  if (cutlist.length) show('cut');
  status('Reply received.');
}
async function send(draft) {
  if (!session) throw new Error('Analyze Timeline first.');
  const text = draft ? ($('prompt').value.trim() || 'Draft the cutlist based on our discussion.') : $('prompt').value.trim();
  if (!text) throw new Error('Describe your video goals first.');
  const target = Number($('runtime').value);
  if (!Number.isInteger(target) || target < 1 || target > 7200) throw new Error('Runtime must be 1–7200 seconds.');
  status('Waiting for ChatGPT… This can take up to three minutes.');
  const reply = await api(`/sessions/${session}/chat`, {message: text, target_seconds: target, platform: $('platform').value.trim(), draft});
  message('user', text);
  $('prompt').value = '';
  if (reply.manual_prompt) {
    $('exportPrompt').value = reply.manual_prompt;
    $('reply').value = '';
    $('handoff').classList.remove('hidden');
    status('Copy the prompt into ChatGPT, then paste and import its JSON reply.');
  } else acceptReply(reply);
}
['chat', 'cut', 'settings'].forEach(p => $(p + 'Tab').addEventListener('click', () => show(p)));
action('pair', async () => {
  const file = await storage.localFileSystem.getFileForOpening({types: ['json']});
  if (!file) { status('Pairing cancelled.'); return; }
  const data = JSON.parse(await file.read());
  if (data.url !== 'http://127.0.0.1:8765' || typeof data.token !== 'string' || data.token.length < 32)
    throw new Error('Not a RuffCut pairing file.');
  token = data.token;
  await storage.secureStorage.setItem('ruffcut-token', token);
  const health = await api('/health');
  $('connection').textContent = `Connected · ${health.mode} mode`;
  $('browser').disabled = health.mode !== 'browser';
  show('chat'); status('Connected. Analyze your sequence to begin.');
});
action('connect', async () => {
  const health = await api('/health');
  $('connection').textContent = `Connected · ${health.mode} mode`;
  $('browser').disabled = health.mode !== 'browser'; show('chat'); status('Connected.');
});
action('automate', async () => {
  const result = await api('/provider', {mode: 'browser'});
  $('connection').textContent = 'Connected · automatic ChatGPT';
  $('browser').disabled = false;
  status((await api('/browser/open', {})).message);
  $('automationStatus').textContent = 'Automatic mode enabled. After signing in, return to Chat and use Send or Draft cutlist.';
});
action('browser', async () => { status((await api('/browser/open', {})).message); });
action('analyze', async () => {
  // Clear stale output before starting; a failed reanalysis must not leave an old draft enabled.
  session = ''; snapshot = null; cutlist = []; $('assemble').disabled = true;
  $('cuts').textContent = ''; $('summary').textContent = 'No cutlist yet.';
  $('messages').textContent = ''; $('handoff').classList.add('hidden');
  const next = await timeline.scan();
  if (!next.catalog.segments.length) throw new Error('No eligible transcribed video clips. ' + next.warnings.join('\n'));
  const result = await api('/sessions', next.catalog);
  snapshot = next; session = result.session_id;
  $('analysis').textContent = `${next.catalog.sequence_name}: ${next.catalog.segments.length} transcript segments`;
  message('assistant', 'Who is this video for, and what should viewers remember? Set the runtime and platform above.');
  status(next.warnings.length ? 'Skipped clips:\n' + next.warnings.join('\n') : 'Timeline analyzed. Source-media audio will be used.');
});
action('send', () => send(false));
action('draft', () => send(true));
action('importReply', async () => acceptReply(await api(`/sessions/${session}/reply`, {text: $('reply').value})));
action('assemble', async () => {
  const name = await timeline.assemble(snapshot, cutlist);
  $('assemble').disabled = true;
  status(`Created ${name}. Review picture and audio in Premiere before saving.`);
});
action('export', async () => {
  if (!cutlist.length) throw new Error('Draft a cutlist first.');
  const file = await storage.localFileSystem.getFileForSaving('ruffcut-cutlist.json', {types: ['json']});
  if (file) await file.write(JSON.stringify(cutlist, null, 2));
  status(file ? 'Cutlist exported.' : 'Export cancelled.');
});
(async () => {
  try {
    const bytes = await storage.secureStorage.getItem('ruffcut-token');
    // The bridge token is ASCII. Premiere UXP does not expose TextDecoder.
    token = String.fromCharCode(...bytes);
    $('connection').textContent = 'Pairing loaded. Connecting…';
    const health = await api('/health');
    $('connection').textContent = `Connected · ${health.mode} mode`;
    $('browser').disabled = health.mode !== 'browser';
    show('chat');
    status('Connected. Analyze your sequence to begin.');
  } catch (_) { $('connection').textContent = 'Import pairing file or test connection to continue.'; }
})();
