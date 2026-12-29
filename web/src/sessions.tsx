import { useEffect, useRef, useState } from 'react';
import { Button } from '@mieweb/ui/components/Button';
import { Select } from '@mieweb/ui/components/Select';
import { api } from './api';

type Session = { session_id: string; owner: string; type: 'browser' | 'shell' };
type Status = { driver: string | null; human: boolean; controlling: boolean; waiting: number; sessions: Session[] };
type Preview = {
  jobs?: Array<{ job_id: string; state: string; exit_code: number | null }>;
  pages?: Array<{ page_id: string; title: string; url: string }>;
  detail?: { data?: string; stdout?: string; stderr?: string; truncated?: boolean; earlier_output_omitted?: boolean };
};

const control = <T,>(body: object, signal?: AbortSignal) =>
  api<T>('/api/v1/viewer/control', { method: 'POST', body: JSON.stringify(body), signal });

export const linkedSession = () => new URLSearchParams(location.hash.slice(1)).get('session') || '';

/** A stale poll must not undo an explicit takeover or return. */
export function useDesktopControl(enabled: boolean) {
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!enabled || busy) return;
    const controller = request.current = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const updated = await control<Status>({ action: 'status' }, controller.signal);
        if (controller.signal.aborted) return;
        setStatus(updated);
        setError('');
      } catch {
        if (controller.signal.aborted) return;
        setStatus(undefined);
        setError('Control status unavailable. Reconnecting…');
      }
      timer = setTimeout(poll, 2000);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [enabled, busy]);

  const change = async () => {
    request.current?.abort();
    setBusy(true);
    try {
      setStatus(await control<Status>({ action: status?.controlling ? 'return' : 'takeover' }));
      setError('');
    } catch (e) {
      setError((e as Error).message);
    } finally { setBusy(false); }
  };
  return { status, change, error, busy };
}

export function DesktopControl({ state, viewOnly }: { state: ReturnType<typeof useDesktopControl>; viewOnly: boolean }) {
  const { status, change, busy, error } = state;
  const name = status?.controlling ? 'You' : status?.human ? 'Another viewer' : status?.driver;
  return (
    <div className="flex items-center gap-3 border-b border-border bg-card px-3 py-1.5">
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground" role="status">
        {error || (!status ? 'Checking desktop control…' : name
          ? <>In control: <strong className="text-foreground">{name}</strong></>
          : 'Desktop available · Viewing only')}
        {!!status?.waiting && <> · {status.waiting} waiting</>}
      </span>
      {!viewOnly && <Button id="desktop-control" size="sm" variant={status?.controlling ? 'outline' : 'primary'}
        disabled={busy || !status} onClick={change}>
        {status?.controlling ? 'Return control' : 'Take control'}
      </Button>}
    </div>
  );
}

export function SessionsPanel({ sessions }: { sessions: Session[] }) {
  const [choice, setChoice] = useState(linkedSession);
  useEffect(() => {
    const onHash = () => setChoice(linkedSession());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const selected = choice ? sessions.find(s => s.session_id === choice) : sessions[0];
  if (!sessions.length) return <p className="m-auto text-muted-foreground">No active browser or shell sessions.</p>;
  return (
    <>
      <div className="flex flex-wrap items-center gap-3 border-b border-border bg-card px-3 py-2">
        <div className="w-96 max-w-full">
          <Select size="sm" aria-label="Worker session" value={selected?.session_id ?? ''} placeholder="Choose a session"
            options={sessions.map(s => ({ value: s.session_id, label: `${s.type === 'shell' ? 'Shell' : 'Browser'} · ${s.owner} · ${s.session_id.slice(0, 8)}` }))}
            onValueChange={id => {
              setChoice(id);
              history.replaceState(null, '', '#session=' + id);
            }} />
        </div>
        <span className="text-xs text-muted-foreground">Read-only preview</span>
      </div>
      {selected ? <SessionPreview key={selected.session_id} session={selected} />
        : <p className="m-auto text-muted-foreground">This session has ended. Choose another session.</p>}
    </>
  );
}

function SessionPreview({ session }: { session: Session }) {
  const [selected, setSelected] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState('');
  const browser = session.type === 'browser';
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const update = async () => {
      if (!document.hidden) {
        try {
          const result = await control<Preview>({
            action: 'preview', session_id: session.session_id,
            [browser ? 'page_id' : 'job_id']: selected || undefined,
          }, controller.signal);
          if (controller.signal.aborted) return;
          setPreview(result);
          setError('');
          const first = result.pages?.[0]?.page_id || result.jobs?.at(-1)?.job_id;
          if (!selected && first) return setSelected(first);
        } catch {
          if (controller.signal.aborted) return;
          setError('Preview unavailable. Retrying…');
          if (selected) {
            setPreview(undefined);
            timer = setTimeout(() => setSelected(''), 2500);
            return;
          }
        }
      }
      timer = setTimeout(update, 2500);
    };
    void update();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [session.session_id, browser, selected]);

  const options = browser
    ? preview?.pages?.map(p => ({ value: p.page_id, label: p.title || p.url }))
    : preview?.jobs?.map(j => ({ value: j.job_id, label: `Job ${j.job_id.slice(0, 8)} · ${j.state}${j.exit_code != null ? ' (' + j.exit_code + ')' : ''}` }));
  const detail = preview?.detail;
  return (
    <>
      {!!options?.length && <div className="max-w-2xl px-3 py-2">
        <Select size="sm" aria-label={browser ? 'Browser page' : 'Shell job'} value={selected} options={options}
          onValueChange={id => { if (id !== selected) { setPreview({ ...preview, detail: undefined }); setSelected(id); } }} />
      </div>}
      {error || !detail
        ? <p className="m-auto text-muted-foreground" role="status">{error || (!preview || selected ? 'Loading preview…' : browser ? 'No open pages.' : 'No jobs yet.')}</p>
        : browser
          ? <div className="min-h-0 flex-1 bg-muted p-3">
              <img className="size-full object-contain" alt="Selected browser page" src={`data:image/png;base64,${detail.data}`} />
            </div>
          : <pre className="min-h-0 flex-1 overflow-auto bg-muted p-3 text-xs break-words whitespace-pre-wrap">
              {detail.earlier_output_omitted && <span className="italic text-muted-foreground">Earlier output omitted from preview{'\n'}</span>}
              {detail.stdout}<span className="text-destructive">{detail.stderr}</span>
              {detail.truncated && <span className="italic text-muted-foreground">{'\n'}Capture limit reached. Later output was discarded.</span>}
            </pre>}
    </>
  );
}
