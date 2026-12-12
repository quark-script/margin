import { CloudOff, RefreshCw, Check, AlertCircle, HardDrive, PauseCircle } from "lucide-react";
import { pendingCount, usePages } from "../store/pages";

export function SyncStatus({ compact = false }: { compact?: boolean }) {
  const status = usePages((s) => s.status);
  const pending = usePages(pendingCount); // rows, deletions and documents not sent yet
  const lastError = usePages((s) => s.lastError);
  const sync = usePages((s) => s.sync);
  const syncOn = usePages((s) => s.syncOn);

  let icon = <Check size={13} />;
  let text = "Saved";
  let tone = "text-faint";
  let title = "All changes are synced";

  if (status === "local") {
    icon = <HardDrive size={13} />;
    text = "On this device";
    title = "No account: your pages are saved in this browser only";
  } else if (status === "paused") {
    icon = <PauseCircle size={13} />;
    text = "Sync off";
    title = "Sync all pages is off on this device: only pages you share sync";
    tone = "text-muted";
  } else if (status === "offline") {
    icon = <CloudOff size={13} />;
    text = compact || !pending || !syncOn ? "Offline" : `Offline · ${pending} unsynced`;
    title = "Changes are kept on this device and sync when you're back online";
    tone = "text-muted";
  } else if (status === "error") {
    icon = <AlertCircle size={13} />;
    text = "Sync failed";
    title = `${lastError ?? "Unknown error"}. Click to retry.`;
    tone = "text-danger";
  } else if (status === "syncing" || pending) {
    icon = <RefreshCw size={13} className="animate-spin [animation-duration:1.4s]" />;
    text = "Saving";
    title = "Saving changes";
  }

  return (
    <button
      onClick={() => void sync()}
      title={title}
      className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[12px] hover:bg-hover ${tone}`}
    >
      {icon}
      <span>{text}</span>
    </button>
  );
}
