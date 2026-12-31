'use strict';

// Chromium may reuse numeric tab ids after a browser restart. Keep the prefix and
// attribution across service-worker restarts, but only for this browser session.
const session = chrome.storage.session;
const epoch = session.get('epoch').then(async ({ epoch }) => {
  if (epoch) return epoch;
  const fresh = crypto.randomUUID();
  await session.set({ epoch: fresh });
  return fresh;
});
const label = id => 'agent:' + id;
chrome.tabs.onRemoved.addListener(id => { void session.remove(label(id)); });

function describeTab(tab, prefix, labels, caller) {
  const owner = labels[label(tab.id)];
  const agent_id = owner?.agent_id ?? null;
  return {
    tab_id: prefix + tab.id, agent: owner?.agent ?? owner ?? null, agent_id, mine: !!agent_id && agent_id === caller,
    title: (tab.title || '').slice(0, 512), url: (tab.pendingUrl || tab.url || '').slice(0, 4096),
    active: tab.active, status: tab.status,
  };
}

async function openTab(url, agent, agent_id, prefix) {
  const tab = await chrome.tabs.create({ url, active: false });
  const key = label(tab.id);
  // Name-only clients and existing tabs use a plain string label.
  const owner = agent_id ? { agent, agent_id } : agent;
  await session.set({ [key]: owner });
  await joinGroup(tab, agent_id ? 'id:' + agent_id : 'name:' + agent, agent);
  return describeTab(await chrome.tabs.get(tab.id), prefix, { [key]: owner }, agent_id);
}

// Groups are visual labels only. A human can rename or remove them without interrupting a
// running agent. Each group records the agent that created it: a group is reused only for
// that agent, never because a title matches or because someone dragged a tab into it.
const groupKey = id => 'group:' + id;
chrome.tabGroups.onRemoved.addListener(g => { void session.remove(groupKey(g.id)); });
const grouping = new Map();
function joinGroup(tab, who, title) {
  // One lookup at a time per agent and window, so concurrent opens share one group.
  const key = who + '@' + tab.windowId;
  const next = (grouping.get(key) ?? Promise.resolve()).then(async () => {
    const groups = await chrome.tabGroups.query({ windowId: tab.windowId });
    const owners = await session.get(groups.map(g => groupKey(g.id)));
    const group = groups.find(g => owners[groupKey(g.id)] === who);
    if (group) return chrome.tabs.group({ groupId: group.id, tabIds: tab.id });
    const id = await chrome.tabs.group({ tabIds: tab.id });
    await session.set({ [groupKey(id)]: who });
    await chrome.tabGroups.update(id, { title });
  }).catch(() => { /* Grouping can be unavailable in a popup or while a tab is being dragged. */ });
  grouping.set(key, next);
  return next;
}

// Serialized by chrome.scripting into the target tab's isolated world. No focus,
// global input, clipboard or arbitrary script from the caller is involved.
function interact(action, selector, value, checked) {
  if (!/^https?:$/.test(location.protocol)) return { error: 'An HTTP(S) page is required.' };
  // The tab may have navigated between the readiness check and this injection.
  if (location.href !== checked || document.readyState !== 'complete') return { error: 'Tab navigated during the action. List tabs again.' };
  let el;
  try { el = selector ? document.querySelector(selector) : document.body; }
  catch { return { error: 'Invalid CSS selector.' }; }
  if (!el) return { error: 'Element not found.' };
  if (action === 'read') {
    const text = el.innerText ?? el.textContent ?? '';
    return { text: text.slice(0, 16000), truncated: text.length > 16000 };
  }
  if (el.matches(':disabled')) return { error: 'Element is disabled.' };
  if (action === 'click' && el instanceof HTMLElement) el.click();
  else if (action === 'fill' && !el.readOnly && (el instanceof HTMLTextAreaElement ||
      (el instanceof HTMLInputElement && /^(text|email|password|search|tel|url|number)$/.test(el.type)))) {
    // Check how the field sanitizes the value on a detached copy, so a refusal leaves it unchanged.
    const probe = el.cloneNode();
    probe.value = value;
    if (probe.value !== value) return { error: 'Field does not accept this value.' };
    el.value = value;
    for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
  } else return { error: 'Action unsupported for this element.' };
  return { ok: true };
}

const busyTabs = new Set();
async function browserTab({ action, tab_id, agent, agent_id, url, selector, value }) {
  const prefix = (await epoch) + ':';
  if (action === 'list') {
    const tabs = await chrome.tabs.query({});
    const labels = await session.get(tabs.map(t => label(t.id)));
    return { tabs: tabs.map(t => describeTab(t, prefix, labels, agent_id)) };
  }
  if (action === 'open') return openTab(url, agent, agent_id, prefix);
  const id = Number(tab_id.slice(prefix.length));
  if (prefix + id !== tab_id || !Number.isSafeInteger(id) || id < 0) throw new Error('Stale tab_id. List tabs again.');

  // One command per tab at a time, even across MCP connections. A queued one could run
  // after the server stopped waiting (15 s) and reported it failed, so refuse it instead.
  if (busyTabs.has(id)) throw new Error('Tab is busy with another command. Retry shortly.');
  busyTabs.add(id);
  try {
    const tab = await chrome.tabs.get(id);
    if (action === 'close') {
      // Closing the selected tab switches what the window shows, or closes the window.
      if (tab.active) throw new Error('This tab is selected in its window, so closing it would change what is on screen. Use desktop control.');
      await chrome.tabs.remove(id);
      return { tab_id, closed: true };
    }
    if (action === 'navigate') {
      await chrome.tabs.update(id, { url });
      return { tab_id, navigating: true };
    }
    if (tab.pendingUrl || tab.status !== 'complete') throw new Error('Tab is loading. Check list before retrying.');
    const [reply] = await chrome.scripting.executeScript({
      target: { tabId: id }, func: interact, args: [action, selector ?? null, value ?? null, tab.url],
    });
    if (!reply?.result || reply.result.error) throw new Error(reply?.result?.error || 'Tab changed during the action.');
    return { tab_id, ...reply.result };
  } finally { busyTabs.delete(id); }
}
