import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";
import { sidebarActionClass } from "./task-queue";
import { AudioLines, Mic, MicOff, PhoneOff, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RealtimeVoice, type CallState } from "../lib/realtime-voice";
import { prepareVoiceAction, confirmVoiceAction, VoiceApiError, type VoiceConfirmation, type VoiceActionResult } from "../lib/voice-data";
import { VoiceUpdates } from "../lib/voice-updates";

const callLabels: Record<CallState, string> = {
  connecting: "Connecting…",
  listening: "Listening",
  speaking: "Speaking",
  disconnected: "Disconnected",
};

export function VoiceCall({ onStart, onOpenSettings }: {
  onStart: () => void;
  onOpenSettings: () => boolean;
}) {
  const [state, setState] = useState<CallState | "closed">("closed");
  const [error, setError] = useState<Error>();
  const [muted, setMuted] = useState(false);
  const [playbackBlocked, setPlaybackBlocked] = useState(false);
  const [confirmation, setConfirmation] = useState<VoiceConfirmation | null>(null);
  const [actionResult, setActionResult] = useState<VoiceActionResult>();
  const [confirming, setConfirming] = useState(false);
  const pending = useRef<VoiceConfirmation | null>(null);
  const processing = useRef(false);
  const audio = useRef<HTMLAudioElement>(null);
  const panel = useRef<HTMLElement>(null);
  const launch = useRef<HTMLButtonElement>(null);
  const call = useRef<RealtimeVoice>(null);
  const updates = useRef<VoiceUpdates>(null);

  useEffect(() => {
    const stop = () => {
      call.current?.stop();
      call.current = null;
      updates.current = null;
    };
    const pageHide = () => {
      stop();
      pending.current = null;
      setConfirmation(null);
      setActionResult(undefined);
      setState("closed");
      setMuted(false);
    };
    window.addEventListener("pagehide", pageHide);
    return () => {
      window.removeEventListener("pagehide", pageHide);
      stop();
    };
  }, []);

  function start() {
    if (!audio.current) return;
    call.current?.stop();
    onStart();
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
        if (pending.current || processing.current) return false;
        pending.current = proposal;
        setConfirmation(proposal);
        setActionResult(undefined);
        return true;
      },
      changePending,
    );
    call.current = next;
    next.setMuted(muted);
    void next.start();
  }

  async function accept() {
    const proposal = pending.current;
    if (!proposal || processing.current) return;
    processing.current = true;
    call.current?.dismissActionPrompt(proposal.id);
    setConfirming(true);
    let result: VoiceActionResult;
    try {
      result = await confirmVoiceAction(proposal.id);
    } catch (error) {
      if (!(error instanceof VoiceApiError)) {
        if (pending.current?.id === proposal.id) {
          setActionResult({ message: "The result is unknown. Tap Confirm again to check the same action." });
        }
        return;
      }
      result = { message: error.message };
    } finally {
      processing.current = false;
      setConfirming(false);
    }
    if (pending.current?.id !== proposal.id) return;
    pending.current = null;
    setConfirmation(null);
    setActionResult(result);
    call.current?.reportActionResult(result.message);
  }

  async function changePending(args: Record<string, unknown>): ReturnType<typeof prepareVoiceAction> {
    const proposal = pending.current;
    if (!proposal || processing.current) return { error: "There is no pending confirmation available to change." };
    processing.current = true;
    call.current?.dismissActionPrompt(proposal.id);
    setConfirming(true);
    try {
      const result = await prepareVoiceAction({ ...args, pendingId: proposal.id });
      if (pending.current?.id === proposal.id && (result.confirmation || result.message)) {
        pending.current = result.confirmation ?? null;
        setConfirmation(pending.current);
        setActionResult(result.message ? { message: result.message } : undefined);
      }
      return result;
    } finally {
      processing.current = false;
      setConfirming(false);
    }
  }

  async function cancel() {
    const currentCall = call.current;
    const result = await changePending({ action: "cancel_pending" })
      .catch(() => ({ error: "Controller couldn’t cancel the action. Try again." }));
    const message = "message" in result ? result.message : result.error;
    if (message && call.current === currentCall) {
      setActionResult({ message });
      currentCall?.reportActionResult(message);
    }
  }

  function end(restoreFocus = true) {
    pending.current = null;
    setConfirmation(null);
    setActionResult(undefined);
    call.current?.stop();
    call.current = null;
    updates.current = null;
    setState("closed");
    setError(undefined);
    setMuted(false);
    if (restoreFocus) requestAnimationFrame(() => launch.current?.focus());
  }

  const active = state === "listening" || state === "speaking";
  return (
    <>
      <audio ref={audio} autoPlay playsInline />
      {state !== "closed" && createPortal(
        <section
          ref={panel}
          tabIndex={-1}
          aria-labelledby="voice-call-title"
          className="fixed inset-x-3 bottom-4 z-40 rounded-2xl border border-border bg-popover p-4 text-popover-foreground shadow-xl sm:left-auto sm:right-4 sm:w-80 md:bottom-10"
        >
          <div className="mb-4 flex items-center gap-3">
            <div className="grid size-11 shrink-0 place-items-center rounded-xl bg-accent text-accent-foreground">
              <AudioLines className="size-5" aria-hidden="true" />
            </div>
            <div className="flex-1">
              <h2 id="voice-call-title" className="text-sm font-semibold">Voice call</h2>
              <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                <span aria-hidden="true" className={`size-1.5 rounded-full ${active ? "bg-emerald-500" : state === "connecting" ? "animate-pulse bg-amber-400" : "bg-muted-foreground"}`} />
                {state === "listening" && muted ? "Microphone muted" : callLabels[state]}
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
          {confirmation && (
            <div className="mb-3 space-y-2 rounded-lg border border-border p-3" aria-label="Confirm Voice action">
              <p className="break-words text-sm font-medium">{confirmation.title}</p>
              {confirmation.detail && <p className="max-h-28 overflow-auto whitespace-pre-wrap break-words text-xs text-muted-foreground">{confirmation.detail}</p>}
              <div className="flex gap-2">
                <Button type="button" className="h-10 flex-1" disabled={confirming} onClick={() => void accept()}>
                  {confirming ? "Working…" : "Confirm"}
                </Button>
                <Button type="button" variant="outline" className="h-10 flex-1" disabled={confirming} onClick={() => void cancel()}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
          {actionResult && <p role="status" className="mb-3 break-words text-sm">{actionResult.message}</p>}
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
                <Button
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
                </Button>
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
