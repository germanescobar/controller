import { useFileIndexContext } from "../lib/useFileIndex";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ContextMenu } from "@base-ui/react/context-menu";
import { Menu } from "@base-ui/react/menu";
import { ChevronDown, FileText, Folder, FolderOpen, RefreshCw } from "lucide-react";
import { fetchSourceDirectory, mutateSourceEntry, PartialDeleteError, type SourceDirectoryEntry } from "../api";
import { fileNameError } from "../../../shared/file-name.ts";
import { shouldExcludeDirectory } from "../lib/file-excludes";
import { includesPath, remapPath } from "../lib/explorer-paths";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "./ui/alert-dialog";

// false means the user declined to discard a draft, null means deleted.
export type ChangeEntry = (entry: SourceDirectoryEntry, newName?: string) => Promise<SourceDirectoryEntry | null | false>;
type Target = { entry: SourceDirectoryEntry; parentPath: string };
type FileAction =
  | { kind: "create"; type: SourceDirectoryEntry["type"]; entry?: SourceDirectoryEntry; parentPath: string }
  | ({ kind: "rename" | "delete" } & Target);

const popup = "min-w-40 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none";
const item = "cursor-default rounded px-2 py-1.5 text-xs outline-none data-highlighted:bg-muted";

export const FileTree = memo(function FileTree({
  activePath,
  onOpenFile,
  onChangeEntry,
  projectId,
  worktreeId,
}: {
  activePath?: string;
  onOpenFile: (path: string) => void;
  onChangeEntry: ChangeEntry;
  projectId: string;
  worktreeId?: string;
}) {
  const { invalidate } = useFileIndexContext();
  const [entriesByPath, setEntriesByPath] = useState<Record<string, SourceDirectoryEntry[]>>({});
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(() => new Set([""]));
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<FileAction | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [name, setName] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const requests = useRef(new Map<string, symbol>());
  // SessionView is keyed by project/worktree. Ignore completions after
  // unmount and use the current dirty-check if the user edited meanwhile.
  const openFile = useRef<typeof onOpenFile | null>(null);
  useLayoutEffect(() => {
    openFile.current = onOpenFile;
    return () => { openFile.current = null; };
  }, [onOpenFile]);

  const loadDirectory = useCallback((dirPath: string) => {
    const token = Symbol();
    requests.current.set(dirPath, token);
    setLoadingPaths((current) => new Set(current).add(dirPath));
    fetchSourceDirectory(projectId, dirPath || undefined, worktreeId)
      .then((entries) => {
        if (requests.current.get(dirPath) !== token) return;
        setEntriesByPath((current) => ({ ...current, [dirPath]: entries }));
      })
      .catch((err) => {
        if (requests.current.get(dirPath) !== token) return;
        setError(err instanceof Error ? err.message : "Failed to list files");
      })
      .finally(() => {
        if (requests.current.get(dirPath) !== token) return;
        requests.current.delete(dirPath);
        setLoadingPaths((current) => {
          const next = new Set(current);
          next.delete(dirPath);
          return next;
        });
      });
  }, [projectId, worktreeId]);

  useEffect(() => {
    loadDirectory("");
    return () => requests.current.clear();
  }, [loadDirectory]);

  const refresh = (paths = expandedPaths) => {
    requests.current.clear();
    setLoadingPaths(new Set());
    setError(null);
    setEntriesByPath({});
    setExpandedPaths(paths);
    paths.forEach(loadDirectory);
  };

  const toggleDirectory = (entry: SourceDirectoryEntry) => {
    const next = new Set(expandedPaths);
    if (next.has(entry.path)) {
      next.delete(entry.path);
    } else {
      next.add(entry.path);
      if (!entriesByPath[entry.path] && !requests.current.has(entry.path)) loadDirectory(entry.path);
    }
    setExpandedPaths(next);
  };

  const begin = (next: FileAction) => {
    setAction(next);
    setActionError(null);
    setName(next.kind === "rename" ? next.entry.name : "");
    if (next.kind === "create" && next.entry && !expandedPaths.has(next.entry.path)) {
      toggleDirectory(next.entry);
    }
  };

  const entryType = action?.kind === "create" ? action.type : action?.entry.type;
  const isFolder = entryType === "directory";
  const submit = async () => {
    if (!action || pending) return;
    const invalid = action.kind !== "delete" && fileNameError(name, entryType);
    if (invalid) {
      setActionError(invalid);
      return;
    }
    if (action.kind !== "delete" && isFolder && shouldExcludeDirectory(name)) {
      setActionError("This folder name is hidden by the explorer. Choose another name.");
      return;
    }
    setPending(true);
    setActionError(null);
    try {
      if (action.kind === "create") {
        const created = await mutateSourceEntry(projectId, "create", {
          directory: action.entry?.relativePath ?? "", name, type: action.type,
        }, worktreeId, invalidate);
        if (created?.type === "file") openFile.current?.(created.path);
      } else {
        const changed = await onChangeEntry(action.entry, action.kind === "rename" ? name : undefined);
        if (changed === false || !openFile.current) return;
        if (action.entry.type === "directory") {
          // Drop old listings and pending reads, preserving expanded descendants under their new paths.
          const paths = [...expandedPaths].flatMap(path =>
            remapPath(path, action.entry.path, changed?.path) ?? []
          );
          setAction(null);
          refresh(new Set(paths));
          return;
        }
      }
      if (!openFile.current) return;
      setAction(null);
      setError(null);
      loadDirectory(action.parentPath);
    } catch (err) {
      if (!openFile.current) return;
      if (err instanceof PartialDeleteError && action.kind === "delete") {
        setAction(null);
        // Removed subfolders would otherwise report 404s over the warning.
        const root = action.entry.path;
        refresh(new Set([...expandedPaths].filter(path => path === root || !includesPath(root, path))));
        setError(err.message);
      } else {
        setActionError(err instanceof Error ? err.message : "File operation failed");
      }
    } finally {
      setPending(false);
    }
  };

  const actionForm = action && action.kind !== "delete" && (
    <form
      onSubmit={(event) => { event.preventDefault(); void submit(); }}
      className="mx-2 my-1 space-y-2 rounded border border-border bg-background p-2 text-xs"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !pending) {
          event.stopPropagation();
          setAction(null);
        }
      }}
    >
      <label className="block space-y-1">
        <span className="block break-all text-muted-foreground">
          {action.kind === "rename"
            ? `Rename ${action.entry.relativePath}`
            : `New ${isFolder ? "folder" : "file"} in ${action.entry?.relativePath ?? "worktree root"}`}
        </span>
        <input
          autoFocus
          aria-label={isFolder ? "Folder name" : "File name"}
          placeholder={isFolder ? "Folder name" : "File name"}
          value={name}
          disabled={pending}
          aria-invalid={!!actionError}
          onFocus={(event) => event.target.select()}
          onChange={(event) => { setName(event.target.value); setActionError(null); }}
          className="w-full rounded border border-input bg-background px-2 py-1 font-mono focus:border-primary focus:outline-none"
        />
      </label>
      {actionError && <div role="alert" className="break-words text-destructive">{actionError}</div>}
      <div className="flex justify-end gap-2">
        <button type="button" disabled={pending} onClick={() => setAction(null)}
          className="rounded px-2 py-1 text-muted-foreground hover:bg-muted">Cancel</button>
        <button type="submit" disabled={pending}
          className="rounded bg-primary px-2 py-1 text-primary-foreground disabled:opacity-50">
          {pending ? "Working…" : action.kind === "create" ? "Create" : "Rename"}
        </button>
      </div>
    </form>
  );

  const renderEntries = (dirPath: string, depth: number): React.ReactNode => {
    const entries = entriesByPath[dirPath] ?? [];
    if (loadingPaths.has(dirPath) && entries.length === 0) {
      return (
        <div className="px-3 py-1.5 text-xs text-muted-foreground">
          Loading...
        </div>
      );
    }

    return entries.map((entry) => {
      const isDirectory = entry.type === "directory";
      const expanded = isDirectory && expandedPaths.has(entry.path);
      const active = !isDirectory && activePath === entry.path;
      return (
        <div key={entry.path}>
          <button
            aria-haspopup="menu"
            data-selected={target?.entry.path === entry.path || undefined}
            onContextMenu={() => setTarget({ entry, parentPath: dirPath })}
            onTouchStart={() => setTarget({ entry, parentPath: dirPath })}
            onKeyDown={(event) => {
              if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                event.preventDefault();
                const row = event.currentTarget.getBoundingClientRect();
                event.currentTarget.dispatchEvent(new MouseEvent("contextmenu", {
                  bubbles: true, cancelable: true, clientX: row.left + 20, clientY: row.bottom,
                }));
              }
            }}
            type="button"
            disabled={pending || (isDirectory && !!action?.entry &&
              includesPath(entry.path, action.entry.path))}
            onClick={() => {
              if (isDirectory) {
                toggleDirectory(entry);
              } else {
                onOpenFile(entry.path);
              }
            }}
            className={`flex h-7 w-full min-w-0 items-center gap-1.5 px-2 pr-3 text-left text-xs transition-colors group-data-popup-open/tree:data-selected:bg-muted ${
              active
                ? "bg-accent/40 text-foreground"
                : "text-muted-foreground hover:bg-muted/40 hover:text-foreground"
            }`}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            title={entry.relativePath}
          >
            {isDirectory ? (
              expanded ? (
                <FolderOpen className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <Folder className="h-3.5 w-3.5 shrink-0" />
              )
            ) : (
              <FileText className="h-3.5 w-3.5 shrink-0" />
            )}
            <span className="min-w-0 truncate">{entry.name}</span>
          </button>
          {action?.entry?.path === entry.path && actionForm}
          {expanded ? renderEntries(entry.path, depth + 1) : null}
        </div>
      );
    });
  };

  const createItems = (folder?: SourceDirectoryEntry) => (
    <>
      <Menu.Item className={item} onClick={() => begin({ kind: "create", type: "file", entry: folder, parentPath: folder?.path ?? "" })}>
        New File
      </Menu.Item>
      <Menu.Item className={item} onClick={() => begin({ kind: "create", type: "directory", entry: folder, parentPath: folder?.path ?? "" })}>
        New Folder
      </Menu.Item>
    </>
  );

  const isLoading = loadingPaths.size > 0;
  return (
    <div className="flex min-h-full flex-col">
      <div className="flex items-center justify-between px-3 pb-2">
        <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground/70">
          Explorer
        </div>
        <Menu.Root>
          <Menu.Trigger disabled={!!action} aria-label="New file or folder"
            className="ml-auto mr-2 flex items-center gap-1 rounded px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40">
            New <ChevronDown className="h-3 w-3" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner className="z-50" sideOffset={4} align="end">
              <Menu.Popup className={popup} finalFocus={false}>{createItems()}</Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
        <button type="button" onClick={() => refresh()} disabled={isLoading || !!action}
          className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground/70 hover:bg-muted hover:text-foreground disabled:opacity-40"
          title="Refresh file tree" aria-label="Refresh file tree">
          <RefreshCw className={`h-3 w-3 ${isLoading ? "animate-spin" : ""}`} />
        </button>
      </div>
      {error && (
        <div role="alert" className="mx-2 mb-2 rounded border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
          {error}
        </div>
      )}
      {action?.kind === "delete" && (
        <AlertDialog open onOpenChange={(open) => { if (!open && !pending) setAction(null); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete {isFolder ? "folder" : "file"}?</AlertDialogTitle>
              <AlertDialogDescription>
                <span className="mb-2 block break-all font-mono text-foreground">{action.entry.relativePath}</span>
                {isFolder ? "All contents, including subfolders, will be deleted. " : ""}
                This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {actionError && <div role="alert" className="break-words text-destructive">{actionError}</div>}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
              <AlertDialogAction variant="destructive" disabled={pending} onClick={submit}>
                {pending ? "Deleting…" : "Delete"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
      {!action?.entry && actionForm}
      <ContextMenu.Root disabled={!!action}>
        <ContextMenu.Trigger className="group/tree flex-1" onContextMenuCapture={() => setTarget(null)} onTouchStartCapture={() => setTarget(null)}>
          {renderEntries("", 0)}
        </ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Positioner className="z-50">
            <ContextMenu.Popup className={popup} finalFocus={false}>
              {target?.entry.type !== "file" && createItems(target?.entry)}
              {target && (
                <>
                  {target.entry.type === "directory" && <ContextMenu.Separator className="my-1 h-px bg-border" />}
                  <ContextMenu.Item className={item} onClick={() => begin({ kind: "rename", ...target })}>Rename</ContextMenu.Item>
                  <ContextMenu.Item className={`${item} text-destructive`} onClick={() => begin({ kind: "delete", ...target })}>Delete</ContextMenu.Item>
                </>
              )}
            </ContextMenu.Popup>
          </ContextMenu.Positioner>
        </ContextMenu.Portal>
      </ContextMenu.Root>
    </div>
  );
});
