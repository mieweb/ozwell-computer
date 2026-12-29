import RFB from '/novnc/core/rfb.js';
import { useCallback, useEffect, useReducer, useRef, useState, type KeyboardEvent } from 'react';
import { Badge } from '@mieweb/ui/components/Badge';
import { Button } from '@mieweb/ui/components/Button';
import { Checkbox } from '@mieweb/ui/components/Checkbox';
import { Select } from '@mieweb/ui/components/Select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@mieweb/ui/components/Tabs';
import { Textarea } from '@mieweb/ui/components/Textarea';
import { api, viewerId } from './api';
import { DesktopControl, linkedSession, SessionsPanel, useDesktopControl } from './sessions';
import { clipboardSupported, useClipboardSync } from './clipboard';
import { openServerEvents, useServerEvent } from './events';
import { JobsPanel, useJobs } from './jobs';
import { useCapsLockRemap } from './keyboard';
import { session, trackInput, useSession } from './session';
import { Perf, UpdateControls } from './status';
import { ThemeToggle } from './theme';
import { usePinchZoom } from './zoom';

type Participant = { participant_id: string; name: string; kind: string; color: string; cursor?: { x: number; y: number; visible: boolean } };
type Cursor = Pick<Participant, 'participant_id' | 'name' | 'color'> & { x: number; y: number; visible: boolean };

const myName = localStorage.getItem('ozwell-computer-name') || `viewer-${Math.random().toString(36).slice(2, 6)}`;
localStorage.setItem('ozwell-computer-name', myName);

const withEntry = <V,>(m: Map<string, V>, key: string, value?: V) => {
  const next = new Map(m);
  if (value === undefined) next.delete(key); else next.set(key, value);
  return next;
};

function canvasBox(screen: HTMLElement | null, overlay: HTMLElement | null) {
  const c = screen?.querySelector('canvas');
  if (!c || !overlay) return null;
  const a = c.getBoundingClientRect(), b = overlay.getBoundingClientRect();
  return { x: a.left - b.left, y: a.top - b.top, w: a.width, h: a.height };
}

export function Viewer({ serverViewOnly, exec, multiAgent }: { serverViewOnly: boolean; exec: boolean; multiAgent: boolean }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const releaseTo = useRef<HTMLElement | null>(null);
  // The shortcut hint shows while the panel is focused, and for a few seconds after focus enters the desktop.
  const [hint, setHint] = useState(false);
  const hintTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const screenRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFB | null>(null);
  const meRef = useRef<Participant | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const state = useSession();
  // The VNC connection is up: the computer is awake (it may have been restored for it).
  const [vncUp, setVncUp] = useState(false);
  const [status, setStatus] = useState({ text: 'connecting…', cls: '' });
  const control = useDesktopControl(multiAgent && state === 'active');
  const [passive, setPassive] = useState(serverViewOnly);
  const viewOnly = multiAgent ? serverViewOnly || !control.status?.controlling || control.busy : passive;
  const hasTabs = exec || multiAgent;
  const [scale, setScale] = useState('fit');
  const prefs = useRef({ viewOnly, fit: scale === 'fit' });
  const [clipOpen, setClipOpen] = useState(false);
  const [clipText, setClipText] = useState('');
  const [tab, setTab] = useState(multiAgent && linkedSession() ? 'sessions' : 'desktop');
  useEffect(() => {
    if (!multiAgent) return;
    const change = () => setTab(linkedSession() ? 'sessions' : 'desktop');
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, [multiAgent]);
  const { jobs, refresh: refreshJobs } = useJobs(exec);
  const running = jobs.filter((j) => j.state === 'running').length;
  const [toast, setToast] = useState({ text: '', shown: false });
  const [roster, setRoster] = useState(new Map<string, Participant>());
  const [cursors, setCursors] = useState(new Map<string, Cursor>());
  const [fullscreen, setFullscreen] = useState(false);
  const [more, setMore] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const [, relayout] = useReducer((n: number) => n + 1, 0);

  const showToast = (text: string) => {
    setToast({ text, shown: true });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast((t) => ({ ...t, shown: false })), 1500);
  };

  useEffect(trackInput, []);
  // Connected only while the session is active (session.ts): it ends when nobody has used the
  // page for a minute or the connection drops, and the next input in the page starts it again.
  useEffect(() => {
    if (state !== 'active') {
      setStatus(state === 'idle' ? { text: 'disconnected (idle)', cls: 'text-muted-foreground' } : { text: 'connection lost', cls: 'text-destructive' });
      return;
    }
    let ended = false;
    let connected = false;
    let rfb: RFB | null = null;
    // A participant whose VNC session never started isn't removed with a socket: remove it here,
    // or presence (and `admin update`) would show this viewer for another 10 minutes.
    const leave = (p: Participant | null) => {
      if (p && !connected) void api('/api/v1/presence/leave', { method: 'POST', body: JSON.stringify({ participant_id: p.participant_id }) }).catch(() => undefined);
    };
    void (async () => {
      setStatus({ text: 'connecting…', cls: '' });
      // A fresh participant per connection; the server drops it when the socket closes.
      const me = await api<Participant>('/api/v1/presence/join', { method: 'POST', body: JSON.stringify({ name: myName, kind: 'human' }) })
        .catch(() => null);
      if (ended) { leave(me); return; }
      meRef.current = me;
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const qs = new URLSearchParams(me ? { participant: me.participant_id } : {});
      if (multiAgent) qs.set('viewer_id', viewerId);
      rfb = new RFB(screenRef.current!, `${proto}//${location.host}/websockify?${qs}`, { shared: true });
      rfb.scaleViewport = prefs.current.fit;
      rfb.resizeSession = false;
      rfb.viewOnly = prefs.current.viewOnly;
      rfb.focusOnClick = true;
      rfb.addEventListener('connect', () => {
        connected = true;
        setVncUp(true);
        session.connected();
        setStatus({ text: 'connected', cls: 'text-success' });
        // Each (re)connect makes a new canvas; screen readers read the release shortcut from it.
        screenRef.current?.querySelector('canvas')?.setAttribute('aria-describedby', 'desktop-keys');
        rfb!.focus();
      });
      // Not reconnected here: the session waits for input (an idle disconnect also lands here).
      rfb.addEventListener('disconnect', () => { setVncUp(false); leave(me); if (!ended) session.lost(); });
      rfb.addEventListener('clipboard', (e) => { if (!clipboardSupported) setClipText(e.detail.text); });
      rfbRef.current = rfb;
    })();
    return () => {
      ended = true;
      setVncUp(false);
      rfb?.disconnect();
      if (rfbRef.current === rfb) rfbRef.current = null;
    };
  }, [state, multiAgent]);
  useCapsLockRemap(screenRef, () => rfbRef.current);
  useClipboardSync(screenRef, () => rfbRef.current, showToast);
  // Remote cursors follow the canvas once noVNC has rescaled it (next frame).
  const relayoutSoon = useCallback(() => void requestAnimationFrame(() => relayout()), []);
  usePinchZoom(wrapRef, screenRef, scale === 'fit', relayoutSoon);

  useEffect(() => {
    prefs.current = { viewOnly, fit: scale === 'fit' };
    const rfb = rfbRef.current;
    if (!rfb) return;
    rfb.viewOnly = viewOnly;
    rfb.scaleViewport = scale === 'fit';
  }, [viewOnly, scale]);

  // ---- presence: roster chips and other participants' cursors
  const drawCursor = (p: Cursor) => {
    if (p.participant_id === meRef.current?.participant_id) return;
    setCursors((m) => withEntry(m, p.participant_id, p.visible ? p : undefined));
  };
  // A snapshot: anyone who left while the stream was closed is gone from it.
  useServerEvent<{ roster: Participant[] }>('hello', ({ roster: list }) => {
    setRoster(new Map(list.map((p) => [p.participant_id, p])));
    setCursors(new Map(list.filter((p) => p.cursor?.visible && p.participant_id !== meRef.current?.participant_id)
      .map((p) => [p.participant_id, { ...p, ...p.cursor! }])));
  });
  useServerEvent<Participant>('presence.joined', (p) => setRoster((m) => withEntry(m, p.participant_id, p)));
  useServerEvent<{ participant_id: string }>('presence.left', ({ participant_id }) => {
    setRoster((m) => withEntry(m, participant_id));
    setCursors((m) => withEntry(m, participant_id));
  });
  useServerEvent<Cursor & { kind?: string }>('presence.cursor', (p) => {
    // An agent visibly working keeps whoever is watching connected.
    if (p.kind === 'agent' && p.visible) session.watched();
    drawCursor(p);
  });
  useEffect(() => {
    new ResizeObserver(relayout).observe(overlayRef.current!);
    window.addEventListener('pagehide', () => {
      if (!meRef.current) return;
      navigator.sendBeacon('/api/v1/presence/leave', new Blob([JSON.stringify({ participant_id: meRef.current.participant_id })], { type: 'application/json' }));
    });
  }, []);
  useEffect(() => {
    // Keyboard Lock API: not in lib.dom yet.
    const { keyboard } = navigator as Navigator & { keyboard?: { lock(): Promise<void>; unlock(): void } };
    document.addEventListener('fullscreenchange', () => {
      const full = document.fullscreenElement === wrapRef.current;
      setFullscreen(full);
      // Send Esc, Alt+Tab etc. to the desktop while fullscreen (Chromium only; hold Esc to exit).
      // If the lock is refused (e.g. permission denied), fullscreen still works without it.
      if (full) keyboard?.lock().catch(() => undefined); else keyboard?.unlock();
      // Shift+Esc in fullscreen asked for focus to go back to the desktop panel, not the canvas.
      const panel = releaseTo.current;
      releaseTo.current = null;
      if (!full && panel) panel.focus(); else rfbRef.current?.focus();
    });
  }, []);
  useEffect(() => {
    if (!more) return;
    // The scale Select's options are portaled out of the toolbar.
    const close = (e: PointerEvent) => {
      const t = e.target as Element;
      if (!toolbarRef.current?.contains(t) && !t.closest('[role=listbox]')) setMore(false);
    };
    document.addEventListener('pointerdown', close, true);
    return () => document.removeEventListener('pointerdown', close, true);
  }, [more]);
  // Last: every useServerEvent above and in the children is subscribed by now. Open once VNC
  // is up: while the computer is asleep or restoring, event streams get 503 and don't wake it.
  useEffect(() => (state === 'active' && vncUp ? openServerEvents() : undefined), [state, vncUp]);

  const refreshClip = () =>
    api<{ text?: string }>('/api/v1/clipboard').then((c) => { if (c.text !== undefined) setClipText(c.text); }, () => undefined);
  const toggleClip = () => {
    if (!clipOpen) void refreshClip();
    setClipOpen(!clipOpen);
  };
  const sendClip = () =>
    api('/api/v1/clipboard', { method: 'PUT', body: JSON.stringify({ text: clipText }) }).catch((e: Error) => alert(e.message));
  const altTab = () => {
    const rfb = rfbRef.current;
    if (!rfb) return;
    rfb.sendKey(0xffe9, 'AltLeft', true); rfb.sendKey(0xff09, 'Tab'); rfb.sendKey(0xffe9, 'AltLeft', false);
  };
  const box = canvasBox(screenRef.current, overlayRef.current);
  const toastEl = (
    <div id="toast" className="pointer-events-none absolute bottom-6 left-1/2 -translate-x-1/2 rounded-md bg-neutral-900/90 px-3.5 py-1.5 text-neutral-50"
      hidden={!toast.shown}>{toast.text}</div>
  );

  // A normal focus stop: Enter or Space hands the keyboard to the remote desktop, Shift+Esc takes it back.
  const desktopFocus = {
    tabIndex: 0,
    'aria-describedby': 'desktop-keys',
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      rfbRef.current?.focus();
    },
  };

  const desktop = (
    <div id="screen-wrap" className="relative flex-1 overflow-hidden [&:fullscreen]:size-full [&:fullscreen]:bg-background" ref={wrapRef}
      onKeyDownCapture={(e) => {
        if (e.key !== 'Escape' || !e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
        e.preventDefault();
        e.stopPropagation();
        const panel = e.currentTarget.parentElement!;
        if (!document.fullscreenElement) return panel.focus();
        // In fullscreen the panel is outside the visible subtree; the fullscreenchange handler focuses it once we're out.
        releaseTo.current = panel;
        void document.exitFullscreen().catch(() => { releaseTo.current = null; });
      }}
      onFocus={(e) => {
        if (e.target === e.currentTarget) return;
        setHint(true);
        clearTimeout(hintTimer.current);
        hintTimer.current = setTimeout(() => setHint(false), 4000);
      }}>
      <div id="desktop-keys" className={`pointer-events-none absolute top-1 left-1/2 z-10 -translate-x-1/2 rounded-sm bg-neutral-900/80 px-1.5 py-0.5 text-[11px] text-neutral-50 ${hint ? 'block' : 'hidden group-focus:block'}`}>
        Enter: type into the desktop · Shift+Esc: leave it
      </div>
      <div id="screen" className="absolute inset-0" ref={screenRef} />
      {state !== 'active' && (
        <div id="disconnected" role="status" className="absolute inset-0 z-10 flex items-center justify-center bg-background/80 p-4 text-center">
          <p>{state === 'idle' ? 'Disconnected while idle.' : 'Connection lost.'}<br />Move the mouse or press a key to reconnect.</p>
        </div>
      )}
      <div id="overlay" className="pointer-events-none absolute inset-0" ref={overlayRef}>
        {[...cursors.values()].map((p) => (
          <div key={p.participant_id} data-participant={p.participant_id} className="absolute size-0 transition-[left,top]! duration-[60ms]! ease-linear!"
            style={box ? { left: box.x + p.x * box.w, top: box.y + p.y * box.h } : undefined}>
            <svg className="absolute -top-px -left-px drop-shadow-[0_0_1px_black]" width="16" height="20" viewBox="0 0 16 20">
              <path d="M1 1 L1 17 L5 13 L8 19 L11 18 L8 12 L14 12 Z" fill={p.color} stroke="#000" strokeWidth="1" />
            </svg>
            <span className="absolute top-4 left-3.5 rounded-sm px-1 text-[11px] whitespace-nowrap text-neutral-950" style={{ background: p.color }}>{p.name}</span>
          </div>
        ))}
      </div>
      {tab === 'desktop' && toastEl}
    </div>
  );

  return (
    <Tabs value={tab} onValueChange={value => {
      if (multiAgent && value === 'desktop' && linkedSession()) history.replaceState(null, '', location.pathname + location.search);
      setTab(value);
    }} variant="pills" className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Below lg the secondary controls move into the More panel; at lg it is display: contents, so they sit inline as before. */}
      <div id="toolbar" ref={toolbarRef}
        className="relative flex flex-none items-center gap-1 border-b border-border bg-card px-1.5 py-1 max-lg:[&_button]:min-h-10 sm:gap-1.5 sm:px-2 lg:flex-wrap"
        onKeyDown={(e) => {
          // An open scale Select takes Escape for itself.
          if (e.key !== 'Escape' || !more || document.querySelector('[role=listbox]')) return;
          setMore(false);
          moreRef.current?.focus();
        }}>
        {hasTabs && (
          <TabsList aria-label="View" className="shrink-0 p-0.5">
            <TabsTrigger value="desktop" className="px-2 py-0.5">Desktop</TabsTrigger>
            {multiAgent && <TabsTrigger value="sessions" className="px-2 py-0.5">Sessions</TabsTrigger>}
            {exec && <TabsTrigger value="jobs" className="px-2 py-0.5" title="Background commands started through the API or MCP">
              {running ? `Jobs (${running})` : 'Jobs'}
            </TabsTrigger>}
          </TabsList>
        )}
        <span id="status" className={`min-w-0 truncate ${status.cls}`}>{status.text}</span>
        <span className="flex-1 lg:hidden" />
        <Button id="btn-full" size="sm" variant={fullscreen ? 'primary' : 'outline'} aria-pressed={fullscreen} disabled={tab !== 'desktop'}
          className="shrink-0 lg:order-1" title="Show only the remote desktop, fullscreen (hold Esc to exit)"
          onClick={() => void (document.fullscreenElement ? document.exitFullscreen() : wrapRef.current!.requestFullscreen()).catch(() => undefined)}>
          <svg aria-hidden="true" className="size-4 sm:hidden" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
            <path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" />
          </svg>
          <span className="max-sm:sr-only">Fullscreen</span>
        </Button>
        <Button id="btn-more" ref={moreRef} size="sm" variant="outline" className="shrink-0 lg:hidden"
          aria-expanded={more} aria-controls="toolbar-more" onClick={() => setMore(!more)}>
          <svg aria-hidden="true" className="size-4 sm:hidden" viewBox="0 0 16 16" fill="currentColor">
            <circle cx="3" cy="8" r="1.5" /><circle cx="8" cy="8" r="1.5" /><circle cx="13" cy="8" r="1.5" />
          </svg>
          <span className="max-sm:sr-only">More</span>
        </Button>
        <div id="toolbar-more"
          className={`${more ? 'flex' : 'hidden'} absolute top-full right-1 z-20 mt-1 w-max max-w-[calc(100vw-1rem)] max-h-[calc(100dvh-4rem)] overflow-y-auto overscroll-contain flex-col items-stretch gap-1.5 rounded-md border border-border bg-card p-2 shadow-lg max-lg:[&_button]:w-full lg:contents`}>
          <Perf />
          {!multiAgent && <UpdateControls toast={showToast} />}
          <span className="hidden flex-1 lg:block" />
          <Button disabled={multiAgent && viewOnly} id="btn-cad" size="sm" variant="outline" title="Send Ctrl+Alt+Del" onClick={() => rfbRef.current?.sendCtrlAltDel()}>Ctrl+Alt+Del</Button>
          <Button disabled={multiAgent && viewOnly} id="btn-super" size="sm" variant="outline" title="Send Super" onClick={() => rfbRef.current?.sendKey(0xffeb, 'MetaLeft')}>Super</Button>
          <Button disabled={multiAgent && viewOnly} id="btn-alttab" size="sm" variant="outline" title="Send Alt+Tab" onClick={altTab}>Alt+Tab</Button>
          {/* With the Clipboard API, copy/paste shortcuts just work; the panel is a fallback for insecure origins. */}
          {!clipboardSupported && (
            <Button disabled={multiAgent && viewOnly} id="btn-clip" size="sm" variant="outline" onClick={toggleClip}
              title="Clipboard sharing needs HTTPS (or localhost); edit the desktop clipboard here instead">Clipboard</Button>
          )}
          {!multiAgent && <Checkbox id="chk-viewonly" size="sm" label="view only" title="Ignore my input"
            checked={viewOnly} disabled={serverViewOnly} onChange={(e) => setPassive(e.target.checked)} />}
          <div className="lg:w-24">
            <Select id="sel-scale" size="sm" aria-label="Scaling" value={scale} onValueChange={setScale}
              options={[{ value: 'fit', label: 'fit' }, { value: 'remote', label: '1:1' }]} />
          </div>
          <span className="flex lg:order-2"><ThemeToggle viewOnly={multiAgent ? viewOnly : serverViewOnly} toast={showToast} /></span>
          <span id="roster" className="flex flex-wrap gap-1 lg:order-2">
            {[...roster.values()].map((p) => (
              <Badge key={p.participant_id} data-participant={p.participant_id} className="text-neutral-950" size="sm" title={p.kind} style={{ background: p.color }}>
                {p.kind === 'agent' && p.name !== 'agent' ? `agent: ${p.name}` : p.name}
              </Badge>
            ))}
          </span>
        </div>
      </div>
      {multiAgent && <DesktopControl state={control} viewOnly={serverViewOnly} />}
      {clipOpen && !(multiAgent && viewOnly) && (
        <div id="clip-panel" className="flex flex-none items-start gap-1.5 bg-muted px-2 py-1.5">
          <div className="min-w-0 flex-1">
            <Textarea id="clip-text" rows={4} label="Remote clipboard" hideLabel placeholder="Remote clipboard (edit and press Send)"
              value={clipText} onChange={(e) => setClipText(e.target.value)} />
          </div>
          <Button id="clip-send" size="sm" onClick={sendClip}>Send</Button>
          <Button id="clip-refresh" size="sm" variant="outline" onClick={refreshClip}>Refresh</Button>
        </div>
      )}
      {!hasTabs && <div className="group flex min-h-0 flex-1 flex-col" {...desktopFocus}>{desktop}</div>}
      {/* Kept mounted while hidden so the VNC session stays connected; noVNC rescales when it is shown again. */}
      {hasTabs && (
        <TabsContent value="desktop" forceMount {...desktopFocus}
          className={`group mt-0 min-h-0 flex-1 flex-col rounded-none ${tab === 'desktop' ? 'flex' : 'hidden'}`}>
          {desktop}
        </TabsContent>
      )}
      {multiAgent && tab === 'sessions' && (
        <TabsContent value="sessions" tabIndex={0} className="mt-0 flex min-h-0 min-w-0 flex-1 flex-col rounded-none">
          {state === 'active' ? <SessionsPanel sessions={control.status?.sessions ?? []} />
            : <p role="status" className="m-auto text-muted-foreground">Move the mouse or press a key to reconnect.</p>}
        </TabsContent>
      )}
      {exec && (
        <TabsContent value="jobs" tabIndex={0} className="relative mt-0 flex min-h-0 flex-1 flex-col rounded-none">
          <JobsPanel jobs={jobs} refresh={refreshJobs} canCancel={!viewOnly} toast={showToast} />
          {toastEl}
        </TabsContent>
      )}
    </Tabs>
  );
}
