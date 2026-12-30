import { useEffect, useRef } from "react";
import { Mic, Square } from "lucide-react";
import type { RealtimeVoice } from "../lib/realtime-voice";
import type { TalkState } from "../lib/push-to-talk";
import { Button } from "./ui/button";

export function TalkButton({ call, state }: { call: RealtimeVoice; state: TalkState }) {
  const button = useRef<HTMLButtonElement>(null);
  const press = useRef<{ id: number; start: number; finishing: boolean } | null>(null);
  const space = useRef(false);
  const recording = state === "recording";
  const pending = state === "transcribing";

  function cancel() {
    press.current = null;
    space.current = false;
    call.cancelTalking();
  }

  useEffect(() => {
    const hidden = () => { if (document.hidden) cancel(); };
    const down = (event: KeyboardEvent) => {
      if (event.code !== "Space" || event.defaultPrevented || event.isComposing ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      // Scope Space to the focused call panel or talk button. Leave typing,
      // page shortcuts and activation of every other control alone.
      if (event.target !== button.current && event.target !== button.current?.closest("section")) return;
      event.preventDefault();
      if (event.repeat || press.current || recording || pending) return;
      space.current = true;
      call.startTalking();
    };
    const up = (event: KeyboardEvent) => {
      if (event.code !== "Space" || !space.current) return;
      space.current = false;
      event.preventDefault();
      call.finishTalking();
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [call, recording, pending]);

  return (
    <div className="mb-3">
      <div className="flex gap-2">
        <Button
          ref={button}
          type="button"
          variant={recording ? "destructive" : "default"}
          className="h-12 flex-1 touch-none select-none"
          aria-pressed={recording}
          aria-keyshortcuts="Space"
          aria-describedby="talk-help"
          disabled={pending}
          focusableWhenDisabled
          onContextMenu={event => event.preventDefault()}
          onPointerDown={event => {
            if (pending || event.button !== 0 || !event.isPrimary || press.current || space.current) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            press.current = { id: event.pointerId, start: event.timeStamp, finishing: recording };
            if (!recording) call.startTalking();
          }}
          onPointerUp={event => {
            const held = press.current;
            if (!held || held.id !== event.pointerId) return;
            press.current = null;
            if (held.finishing || event.timeStamp - held.start >= 300) call.finishTalking();
          }}
          onLostPointerCapture={event => { if (press.current?.id === event.pointerId) cancel(); }}
          onPointerCancel={cancel}
          onClick={event => {
            // Native keyboard and assistive activation have no pointer sequence.
            if (!pending && event.detail === 0 && !space.current && !press.current) {
              if (recording) call.finishTalking();
              else call.startTalking();
            }
          }}
        >
          {recording ? <Square className="fill-current" /> : <Mic />}
          {recording ? "Finish & send" : pending ? "Transcribing…" : "Talk"}
        </Button>
        {(recording || pending) && <Button type="button" className="h-12" variant="outline" onClick={cancel}>Cancel</Button>}
      </div>
      <p id="talk-help" className="mt-2 text-xs text-muted-foreground">
        Hold to talk and release to send, or tap to start and tap again to send.
        <span className="hidden sm:inline"> Hold Space with the call focused.</span>
      </p>
    </div>
  );
}
