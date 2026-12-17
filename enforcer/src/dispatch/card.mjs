// What a worker's stream says about its claim card: the text of a tool result and the run the card opened. Its own
// module so that both the stream summary (./summarize.mjs) and the live usage meter (./live-usage.mjs, which the
// claude harness adapter loads) can read a card without an import cycle through the harness adapters.
import { isObj } from './util.mjs';

export function toolText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (isObj(c) ? c.text || '' : '')).join('');
  return '';
}

const RUN_ID = /^[0-9a-f-]{36}$/;
/**
 * The run a claim card opened: its `run.run_id`. Not the first run_id in the text: a card also quotes earlier runs
 * (observations, upstream notes), and a server that sorts keys puts those first. A card that is not JSON (cut short)
 * still names its own run inside its `run` object; a bare run_id is the last resort.
 */
export function claimedRun(text) {
  try {
    const j = JSON.parse(text);
    const d = isObj(j?.data) ? j.data : j;
    const id = d?.run?.run_id ?? d?.run_id;
    if (typeof id === 'string' && RUN_ID.test(id)) return id;
  } catch {
    /* not JSON: read the text */
  }
  const m = /"run"\s*:\s*\{[^{}]*?"run_id"\s*:\s*"([0-9a-f-]{36})"/.exec(text) || /"run_id"\s*:\s*"([0-9a-f-]{36})"/.exec(text);
  return m ? m[1] : null;
}
