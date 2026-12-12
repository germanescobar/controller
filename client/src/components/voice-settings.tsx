import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { changeVoiceKey, voiceKeyStatus } from "../lib/voice-data";

export function VoiceSettings() {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    voiceKeyStatus(controller.signal).then(
      ({ configured }) => setConfigured(configured),
      () => { if (!controller.signal.aborted) setMessage("Couldn’t load the OpenAI key status."); },
    );
    return () => controller.abort();
  }, []);

  async function save(value: string | null) {
    setBusy(true);
    setMessage("");
    try {
      const result = await changeVoiceKey(value);
      setConfigured(result.configured);
      setKey("");
      setMessage(result.configured ? "API key saved." : "API key removed.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Couldn’t update the OpenAI API key.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="space-y-3 rounded-xl border border-border p-4" onSubmit={(event) => {
      event.preventDefault();
      if (key.trim() && !busy) void save(key);
    }}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor="voice-api-key" className="text-sm font-medium">OpenAI API key</label>
        {configured !== null && (
          <span className="text-sm text-muted-foreground">
            {configured ? "•••••••• Configured" : "No key configured"}
          </span>
        )}
      </div>
      <input
        id="voice-api-key"
        type="password"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={520}
        value={key}
        placeholder={configured ? "Enter a replacement key" : "sk-…"}
        onChange={(event) => setKey(event.target.value)}
        className="h-11 w-full rounded-md border border-input bg-background px-3 text-base focus-visible:outline-ring"
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={busy || !key.trim()} className="h-10">
          {configured ? "Replace key" : "Save key"}
        </Button>
        {configured && (
          <Button type="button" variant="outline" disabled={busy} onClick={() => void save(null)} className="h-10">
            Remove key
          </Button>
        )}
      </div>
      <p role="status" className="text-sm text-muted-foreground">{message}</p>
    </form>
  );
}
