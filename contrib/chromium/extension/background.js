'use strict';
// make install stamps a hash of the extension's files here and into the manifest's
// version_name. browser.info reports it, so the server can tell when Chromium is still
// running a cached older copy (see /etc/chromium.d/ozwell-computer).
const BUILD = '@BUILD@';
importScripts('tabs.js');
// Answers the ozwell-computer server's requests (src/browser/bridge.ts), which arrive
// through the native messaging host Chromium starts for us (src/browser/native-host.ts).
// Requests are {id, method, params}; replies are {id, result} or {id, error}.
//
// This is a service worker. Chromium runs it when the browser starts (onStartup) and keeps
// it running while its native messaging port is open; the alarm wakes it to reconnect
// if the host went away and the worker was stopped while waiting to retry.

/** A random id kept in this profile's storage: tells the server which profile answers. */
async function profileId() {
  const { profileId: id } = await chrome.storage.local.get('profileId');
  if (id) return id;
  const fresh = crypto.randomUUID();
  await chrome.storage.local.set({ profileId: fresh });
  return fresh;
}

/** The browser's name and full version, e.g. Chromium 156.0.8078.114. */
async function browserInfo() {
  let name = 'Chromium';
  let version = (/Chrom(?:e|ium)\/([\d.]+)/.exec(navigator.userAgent) || [])[1] || '';
  if (navigator.userAgentData) {
    const { fullVersionList = [] } = await navigator.userAgentData.getHighEntropyValues(['fullVersionList']);
    const brand = fullVersionList.find((b) => b.brand === 'Chromium') || fullVersionList.find((b) => /Chrome/.test(b.brand));
    if (brand) ({ brand: name, version } = brand);
  }
  return { name, version, profile: await profileId(), build: BUILD };
}

const METHODS = {
  'browser.info': browserInfo,
  'browser.tab': browserTab,
  'cookies.getAll': (p) => chrome.cookies.getAll(p),
  'cookies.set': (p) => chrome.cookies.set(p),
  'cookies.remove': (p) => chrome.cookies.remove(p),
};

const MIN_RETRY_MS = 1000;
const MAX_RETRY_MS = 30000;
let retryMs = MIN_RETRY_MS;
let port = null;
let retry = null;

function connect() {
  clearTimeout(retry);
  retry = null;
  if (port) return;
  const p = chrome.runtime.connectNative('ozwell_computer');
  port = p;
  p.onMessage.addListener(async ({ id, method, params }) => {
    retryMs = MIN_RETRY_MS;
    try {
      const fn = METHODS[method];
      if (!fn) throw new Error(`unknown method ${method}`);
      p.postMessage({ id, result: (await fn(params || {})) ?? null });
    } catch (e) {
      p.postMessage({ id, error: String((e && e.message) || e) });
    }
  });
  // The host exits only if it fails; it keeps retrying the server itself.
  p.onDisconnect.addListener(() => {
    void chrome.runtime.lastError; // read it, or Chromium logs it as unchecked
    if (port === p) port = null;
    retry = setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
  });
}

chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.alarms.onAlarm.addListener(connect);
chrome.alarms.create('reconnect', { periodInMinutes: 1 });
connect();
