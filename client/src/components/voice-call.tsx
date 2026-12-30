import { TalkButton } from "./talk-button";
import type { TalkState } from "../lib/push-to-talk";
import { CoordinatorCall, type CallTarget } from "../lib/coordinator-call";
import { useImperativeHandle, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { sidebarActionClass } from "./task-queue";
import { AudioLines, Mic, MicOff, PhoneOff, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RealtimeVoice, type CallState } from "../lib/realtime-voice";
import { discardVoiceAction, prepareVoiceAction, confirmVoiceAction, VoiceApiError, type VoiceConfirmation, type VoiceActionResult } from "../lib/voice-data";
import { VoiceUpdates } from "../lib/voice-updates";

const callLabels: Record<CallState, string> = {
  connecting: "Connecting…",
  listening: "Listening",
  speaking: "Speaking",
  disconnected: "Disconnected",
};

function talkLabel(state: TalkState, speaking: boolean, progress?: string) {
  if (state === "recording") return "Recording…";
  if (state === "transcribing") return "Transcribing…";
  if (speaking) return "Speaking";
  if (state === "empty") return "No speech detected";
  return progress ?? "Ready to talk";
}

export function VoiceCall({ onStart, onOpenSettings, ref }: {
  ref?: React.Ref<(target: CallTarget) => void>;
  onStart: () => void;
  onOpenSettings: () => boolean;
}) {
  const [state, setState] = useState<CallState | "closed">("closed");
  const [error, setError] = useState<Error>();
  const [talk, setTalk] = useState<TalkState>("idle");
  const [progress, setProgress] = useState<string>();
  const [muted, setMuted] = useState(false);
  const [playbackBlocked, setPlaybackBlocked] = useState(false);
  const [cards, setCards] = useState<VoiceConfirmation[]>([]);
  const [actionResult, setActionResult] = useState<VoiceActionResult>();
  const [confirming, setConfirming] = useState<string>();
  // Tool calls can finish in the same render, so admission must be synchronous.
  const pending = useRef<VoiceConfirmation[]>([]);
  const processing = useRef<{ id: string; revising: boolean } | undefined>(undefined);

  function show(next: VoiceConfirmation[]) {
    pending.current = next;
    setCards(next);
  }

  function clearPending() {
    for (const card of pending.current) discardVoiceAction(card.id);
    show([]);
    processing.current = undefined;
    setConfirming(undefined);
    setActionResult(undefined);
  }

  const audio = useRef<HTMLAudioElement>(null);
  const panel = useRef<HTMLElement>(null);
  const launch = useRef<HTMLButtonElement>(null);
  const call = useRef<RealtimeVoice>(null);
  const direct = useRef<CoordinatorCall | null>(null);
  useImperativeHandle(ref, () => target => {
    if (state !== "closed") {
      panel.current?.focus();
      return;
    }
    direct.current = new CoordinatorCall(target);
    start();
  });
  const updates = useRef<VoiceUpdates>(null);

  useEffect(() => {
    const stop = () => {
      call.current?.stop();
      call.current = null;
      updates.current = null;
      direct.current?.end();
      direct.current = null;
      clearPending();
    };
    const pageHide = () => {
      stop();
      setState("closed");
      setMuted(false);
    };
    window.addEventListener("pagehide", pageHide);
    return () => {
      window.removeEventListener("pagehide", pageHide);
      stop();
    };
  }, []);

  useEffect(() => {
    const waiting = cards.filter(card => card.id !== confirming);
    if (!waiting.length) return;
    const deadline = Math.min(...waiting.map(card => card.expiresAt));
    const timer = setTimeout(() => {
      const expired = pending.current.filter(card => card.id !== processing.current?.id && card.expiresAt <= Date.now());
      if (!expired.length) return;
      for (const card of expired) call.current?.dismissActionPrompt(card.id);
      show(pending.current.filter(card => !expired.includes(card)));
      setActionResult({ message: "Confirmation expired. Ask Voice to prepare it again." });
    }, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [cards, confirming]);

  function start() {
    if (!audio.current) return;
    call.current?.stop();
    onStart();
    setTalk("idle");
    setProgress(undefined);
    setState("connecting");
    requestAnimationFrame(() => panel.current?.focus());
    setError(undefined);
    setPlaybackBlocked(false);
    const next = new RealtimeVoice(
      audio.current,
      updates.current ??= new VoiceUpdates(),
      (state, error) => { setState(state); setError(error); },
      () => setPlaybackBlocked(true),
      (proposal) => {
        const current = pending.current;
        const canQueue = proposal.doneTaskId && current.every(card =>
          card.doneTaskId && card.doneTaskId !== proposal.doneTaskId
        );
        if (processing.current?.revising || (current.length && !canQueue)) {
          setActionResult({ message: current.length === 1 ? "Review the pending action above." : "Review the pending actions above." });
          panel.current?.scrollTo({ top: 0 });
          return false;
        }
        show([...current, proposal]);
        setActionResult(undefined);
        return true;
      },
      ({ confirmationRef, ...change }) => {
        // Never fall back to the first remaining card after a delayed tool call.
        const card = pending.current.find(item => item.confirmationRef === confirmationRef);
        const target = card?.doneTaskId ?? card?.followUpTaskId;
        if (!confirmationRef || !card || card.expiresAt <= Date.now() ||
            (change.action === "cancel_pending" && change.task !== undefined && change.task !== target)) {
          return Promise.resolve({ error: "Check the live confirmation list. The requested target is missing or no longer matches." });
        }
        return resolveCard(card, change);
      },
      () => ({
        cards: pending.current,
        processingId: processing.current?.id,
      }),
      direct.current ?? undefined,
      (phase, status) => { setTalk(phase); setProgress(status); },
    );
    call.current = next;
    next.setMuted(muted);
    void next.start();
  }

  async function resolveCard(card: VoiceConfirmation | undefined, change?: Record<string, unknown>): ReturnType<typeof prepareVoiceAction> {
    if (!card || !pending.current.includes(card) || processing.current) {
      return { error: "There is no pending confirmation available to change." };
    }
    processing.current = { id: card.id, revising: change?.replacePending === true };
    setConfirming(card.id);
    call.current?.dismissActionPrompt(card.id);
    try {
      const result: Awaited<ReturnType<typeof prepareVoiceAction>> = change
        ? await prepareVoiceAction({
          ...change,
          pendingId: card.id,
          otherDoneTaskIds: pending.current.filter(item => item !== card).map(item => item.doneTaskId),
        })
        : await confirmVoiceAction(card.id);
      if (!pending.current.includes(card)) {
        if (result.confirmation) discardVoiceAction(result.confirmation.id);
        return { error: "The call ended." };
      }
      const replacement = result.confirmation;
      if (replacement) show(pending.current.map(item => item === card ? replacement : item));
      else if (result.message) show(pending.current.filter(item => item !== card));
      const message = result.message || result.error;
      setActionResult(message ? { message } : undefined);
      return result;
    } catch (error) {
      const message = error instanceof VoiceApiError ? error.message : change
        ? "Controller couldn’t change the action. Try again."
        : "The result is unknown. Tap Confirm again to check the same action.";
      if (pending.current.includes(card)) {
        if (!change && error instanceof VoiceApiError) show(pending.current.filter(item => item !== card));
        setActionResult({ message });
      }
      return { error: message };
    } finally {
      if (processing.current?.id === card.id) {
        processing.current = undefined;
        setConfirming(undefined);
      }
    }
  }

  async function decide(card: VoiceConfirmation, approve: boolean) {
    const currentCall = call.current;
    const result = await resolveCard(card, approve ? undefined : { action: "cancel_pending" });
    const message = result.message || result.error;
    if (message && call.current === currentCall) currentCall?.reportActionResult(message);
  }

  function end(restoreFocus = true) {
    clearPending();
    call.current?.stop();
    call.current = null;
    updates.current = null;
    direct.current?.end();
    direct.current = null;
    setState("closed");
    setError(undefined);
    setMuted(false);
    if (restoreFocus) requestAnimationFrame(() => launch.current?.focus());
  }

  const active = state === "listening" || state === "speaking";
  const recording = active && talk === "recording";
  const status = direct.current && active
    ? talkLabel(talk, state === "speaking", progress)
    : state === "listening" && muted ? "Microphone muted" : state !== "closed" && callLabels[state];
  return (
    <>
      <audio ref={audio} autoPlay playsInline />
      {state !== "closed" && createPortal(
        <section
          ref={panel}
          tabIndex={-1}
          aria-labelledby="voice-call-title"
          className="fixed inset-x-3 bottom-4 z-40 max-h-[calc(100dvh-4rem)] overflow-y-auto rounded-2xl border border-border bg-popover p-4 text-popover-foreground shadow-xl sm:left-auto sm:right-4 sm:w-80 md:bottom-10"
        >
          <div className="mb-4 flex items-center gap-3">
            <div className="grid size-11 shrink-0 place-items-center rounded-xl bg-accent text-accent-foreground">
              <AudioLines className="size-5" aria-hidden="true" />
            </div>
            <div className="flex-1">
              <h2 id="voice-call-title" className="text-sm font-semibold">{direct.current ? direct.current.target.project + " coordinator" : "Voice call"}</h2>
              <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                <span aria-hidden="true" className={`size-1.5 rounded-full ${recording ? "animate-pulse bg-red-500" : active ? "bg-emerald-500" : state === "connecting" ? "animate-pulse bg-amber-400" : "bg-muted-foreground"}`} />
                {status}
              </p>
            </div>
            {state === "disconnected" && (
              <Button variant="ghost" size="icon-lg" aria-label="Close voice call" onClick={() => end()}>
                <X />
              </Button>
            )}
          </div>
          {error && <p role="alert" className="mb-3 text-sm text-muted-foreground">{error.message}</p>}
          {active && playbackBlocked && (
            <Button variant="outline" className="mb-3 h-11 w-full" onClick={() => {
              void call.current?.enablePlayback().then(() => setPlaybackBlocked(false)).catch(() => {});
            }}>Enable audio</Button>
          )}
          {cards.length > 1 && (
            <p role="status" className="mb-2 text-sm">{cards.length} pending · Confirm each task separately</p>
          )}
          {cards.map(confirmation => (
            <div key={confirmation.id} role="group" className="mb-3 space-y-2 rounded-lg border border-border p-3" aria-label={confirmation.title}>
              <p className="break-words text-sm font-medium">{confirmation.title}</p>
              {confirmation.detail && <p className="max-h-28 overflow-auto whitespace-pre-wrap break-words text-xs text-muted-foreground">{confirmation.detail}</p>}
              <div className="flex gap-2">
                <Button type="button" className="h-10 flex-1" disabled={!!confirming} onClick={event => { if (event.detail < 2) void decide(confirmation, true); }}>
                  {confirming === confirmation.id ? "Working…" : "Confirm"}
                </Button>
                <Button type="button" variant="outline" className="h-10 flex-1" disabled={!!confirming} onClick={event => { if (event.detail < 2) void decide(confirmation, false); }}>
                  Cancel
                </Button>
              </div>
            </div>
          ))}
          {actionResult && <p role="status" className="mb-3 break-words text-sm">{actionResult.message}</p>}
          {direct.current && active && call.current && <TalkButton call={call.current} state={talk} />}
          {direct.current && state === "speaking" && (
            <Button variant="outline" className="mb-2 h-11 w-full" onClick={() => call.current?.interrupt()}>Stop audio</Button>
          )}
          <div className="flex gap-2">
            {state === "disconnected" ? (
              <>
                {error instanceof VoiceApiError && error.setup && (
                  <Button className="h-11 flex-1" onClick={() => { if (onOpenSettings()) end(false); }}>
                    Voice settings
                  </Button>
                )}
                <Button variant="outline" className="h-11 flex-1" onClick={start}>Reconnect</Button>
              </>
            ) : (
              <>
                {!direct.current && <Button
                  className="h-11 flex-1"
                  variant="outline"
                  aria-pressed={muted}
                  aria-label="Mute microphone"
                  onClick={() => {
                    call.current?.setMuted(!muted);
                    setMuted(!muted);
                  }}
                >
                  {muted ? <MicOff /> : <Mic />}
                  {muted ? "Unmute" : "Mute"}
                </Button>}
                <Button variant="destructive" className="h-11 flex-1" onClick={() => end()}>
                  <PhoneOff /> Hang up
                </Button>
              </>
            )}
          </div>
        </section>, document.body
      )}
      <button
        ref={launch}
        type="button"
        className={cn(
          sidebarActionClass, "mt-3",
          active || state === "connecting"
            ? "bg-destructive/10 text-destructive hover:bg-destructive/20"
            : "text-sidebar-foreground/80 hover:bg-sidebar-accent",
        )}
        onClick={active || state === "connecting" ? () => end() : start}
      >
        {active || state === "connecting"
          ? <><PhoneOff className="size-4" aria-hidden="true" /> Hang up</>
          : <><AudioLines className="size-4 text-muted-foreground" aria-hidden="true" /> Call</>}
      </button>
    </>
  );
}
