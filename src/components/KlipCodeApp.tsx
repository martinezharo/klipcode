"use client";

import { startTransition, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";

import { readTrash } from "@/lib/db";
import { readInitialWorkspace } from "@/lib/seed";
import { consumeMovedWorkspace } from "@/lib/domainMoveClient";
import type { ClipboardEntry, SelectedItem, SnippetRecord, WorkspaceSnapshot } from "@/lib/types";
import { getDictionary } from "@/i18n";
import { localeHref, LOCALE_COOKIE, type Locale } from "@/lib/locale";
import { SPACE_ROOT_ID, TRASH_ROOT_ID } from "@/lib/navigation";
import { copySnippetCode } from "@/lib/utils";
import { Spinner } from "@/ui/Spinner";

import { useResponsiveSidebar } from "@/hooks/useResponsiveSidebar";
import { useAuth } from "@/hooks/useAuth";
import { useCloudSync } from "@/hooks/useCloudSync";
import { useWorkspaceMutations } from "@/hooks/useWorkspaceMutations";
import { useGlobalShortcuts } from "@/hooks/useGlobalShortcuts";
import { usePreferences } from "@/hooks/usePreferences";
import { useTheme } from "@/hooks/useTheme";
import { useTrackOncePerVisit } from "@/hooks/useTrackOncePerVisit";

import { AccountToast } from "@/components/AccountToast/AccountToast";
import { CopyToast } from "@/components/CopyToast/CopyToast";
import { Aside } from "@/components/Aside/Aside";
import type { WorkspaceShellProps } from "@/components/Aside/types";
import { MobileHome } from "@/components/MobileHome/MobileHome";
import { useMobileFeedState } from "@/components/MobileHome/useMobileFeedState";
import { ConfirmDialog } from "@/components/ConfirmDialog/ConfirmDialog";
import { MoveDialog } from "@/components/MoveDialog/MoveDialog";
import { CreateSnippetModal } from "@/components/CreateSnippetModal/CreateSnippetModal";
import { CreatedSnippetToast } from "@/components/CreatedSnippetToast/CreatedSnippetToast";
import { DragProvider } from "@/components/DragContext";
import { NewSnippet, type NewSnippetData } from "@/components/NewSnippet/NewSnippet";
import { SnippetCards } from "@/components/SnippetCards/SnippetCards";
import { TitleGenerationProvider } from "@/components/TitleGeneration";
import { SnippetEditor } from "@/components/SnippetEditor/SnippetEditor";
import { FolderView } from "@/components/FolderView/FolderView";
import { TrashView } from "@/components/TrashView/TrashView";
import { SearchPalette } from "@/components/SearchPalette/SearchPalette";
import { ShortcutsDialog } from "@/components/ShortcutsDialog/ShortcutsDialog";
import { PreferencesDialog } from "@/components/PreferencesDialog/PreferencesDialog";

const LOCALE_COOKIE_MAX_AGE = 60 * 60 * 24 * 365; // 1 year

export default function KlipCodeApp({ locale }: { locale: "en" | "es" }) {
  const copy = getDictionary(locale);
  const queryClient = useQueryClient();
  const { sidebarOpen, setSidebarOpen, isMobile } = useResponsiveSidebar();
  const { preferences, updatePreferences } = usePreferences();
  const { theme, setTheme } = useTheme();

  function refreshWorkspace() {
    startTransition(() => {
      void queryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] === "workspace" || q.queryKey[0] === "trash",
      });
    });
  }

  /**
   * Patch a single snippet in the cached workspace instead of invalidating the
   * whole query. The hot path — every debounced keystroke — would otherwise
   * re-read and re-sort the entire IndexedDB workspace; this touches only the one
   * record. Order is left untouched until the next full refresh (re-sorting on
   * each keystroke would make cards jump around mid-edit anyway).
   */
  function patchSnippetInCache(id: string, changes: Partial<SnippetRecord>) {
    startTransition(() => {
      queryClient.setQueryData<WorkspaceSnapshot>(
        ["workspace", auth.user?.id ?? "guest"],
        (old) =>
          old
            ? {
                ...old,
                snippets: old.snippets.map((s) => (s.id === id ? { ...s, ...changes } : s)),
              }
            : old
      );
    });
  }

  // onReconciled callback references sync.setSnippetStatus — safe because it's
  // only invoked asynchronously from effects, well after all hooks initialise.
  const auth = useAuth({
    copy,
    refreshWorkspace,
    onReconciled: (ids) => {
      for (const id of ids) sync.setSnippetStatus(id, "saved-cloud");
    },
  });

  const sync = useCloudSync({
    user: auth.user,
    cloudConfigured: auth.cloudConfigured,
    copy,
    refreshWorkspace,
    setAccountMessage: auth.setAccountMessage,
  });

  /* ── URL-based navigation ─────────────────────────────────────────────── */

  const searchParams = useSearchParams();
  const base = localeHref(locale, "/app");

  /**
   * View switches (?snippet= / ?folder=) only change the URL search params, which
   * are client-side state — the /app route never reads searchParams on the server.
   * Using router.push for them runs a full Next navigation and refetches the RSC
   * payload on every click (a network round-trip in production — the lag). The
   * native History API updates the URL and stays in sync with useSearchParams
   * without any server work, so view switches are instant. This is Next.js'
   * documented "shallow routing on the client".
   */
  const navigate = useCallback((url: string) => {
    window.history.pushState(null, "", url);
  }, []);
  const navigateReplace = useCallback((url: string) => {
    window.history.replaceState(null, "", url);
  }, []);

  const selectedSnippetId = searchParams.get("snippet");
  const selectedFolderId = searchParams.get("folder");

  /** Used by useWorkspaceMutations which needs a (id: string | null) => void setter. */
  function setSelectedSnippetId(id: string | null) {
    if (id !== null) navigate(`${base}?snippet=${id}`);
    else navigate(base);
  }

  /* ── Clipboard state ──────────────────────────────────────────────────── */

  const [clipboard, setClipboard] = useState<ClipboardEntry | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const [copyNonce, setCopyNonce] = useState(0);
  const [undoNonce, setUndoNonce] = useState(0);
  const [pendingEmptyTrash, setPendingEmptyTrash] = useState(false);
  /** Items waiting on a destination in the "Move to…" dialog. */
  const [pendingMove, setPendingMove] = useState<SelectedItem[] | null>(null);

  /* ── AI title generation state ────────────────────────────────────────────
     Snippets whose name Workers AI is currently inferring in the background, so
     the tree/cards/editor can shimmer a placeholder instead of "Untitled". */
  const [titleGeneratingIds, setTitleGeneratingIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const setTitleGenerating = useCallback((id: string, on: boolean) => {
    setTitleGeneratingIds((prev) => {
      if (prev.has(id) === on) return prev;
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  /* ── Create-snippet modal + "open it?" toast ─────────────────────────── */

  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [createModalFolderId, setCreateModalFolderId] = useState<string | null>(null);
  const [createModalFocusNonce, setCreateModalFocusNonce] = useState(0);
  const [createdSnippetId, setCreatedSnippetId] = useState<string | null>(null);
  const [createdSnippetNonce, setCreatedSnippetNonce] = useState(0);

  function openCreateModal(folderId: string | null) {
    setCreateModalFolderId(folderId);
    setCreateModalOpen(true);
    setCreateModalFocusNonce((n) => n + 1);
  }

  /* ── Workspace data ───────────────────────────────────────────────────── */

  const workspaceQuery = useQuery({
    queryKey: ["workspace", auth.user?.id ?? "guest"],
    queryFn: async () => {
      await consumeMovedWorkspace();
      return readInitialWorkspace(copy, auth.user?.id ?? null);
    },
    enabled: auth.authReady,
  });

  const folders = useMemo(() => workspaceQuery.data?.folders ?? [], [workspaceQuery.data]);
  const snippets = useMemo(() => workspaceQuery.data?.snippets ?? [], [workspaceQuery.data]);

  const trashQuery = useQuery({
    queryKey: ["trash", auth.user?.id ?? "guest"],
    queryFn: () => readTrash(auth.user?.id ?? null),
    enabled: auth.authReady,
  });

  const trashedFolders = useMemo(() => trashQuery.data?.folders ?? [], [trashQuery.data]);
  const trashedSnippets = useMemo(() => trashQuery.data?.snippets ?? [], [trashQuery.data]);
  const trashCount = trashedFolders.length + trashedSnippets.length;

  // The trash reuses the `?folder=` param: the root sentinel, or a trashed folder
  // id when drilling into a deleted subtree.
  const isTrashView =
    !!selectedFolderId &&
    (selectedFolderId === TRASH_ROOT_ID || trashedFolders.some((f) => f.id === selectedFolderId));

  /* ── Mutations ────────────────────────────────────────────────────────── */

  const mutations = useWorkspaceMutations({
    copy,
    user: auth.user,
    cloudConfigured: auth.cloudConfigured,
    folders,
    snippets,
    clipboard,
    setClipboard,
    selectedSnippetId,
    setSelectedSnippetId,
    refreshWorkspace,
    patchSnippetInCache,
    scheduleCloudSync: sync.scheduleCloudSync,
    settleLocally: sync.settleLocally,
    setSnippetStatus: sync.setSnippetStatus,
    setTitleGenerating,
    autoGenerateTitle: preferences.autoGenerateTitle,
  });

  /* ── Derived state & side-effects ─────────────────────────────────────── */

  const signedIn = !!auth.user;
  useTrackOncePerVisit("app_opened", signedIn ? "member" : "guest", auth.authReady);

  useEffect(() => {
    if (!workspaceQuery.isSuccess || !trashQuery.isSuccess) return;
    if (!selectedFolderId || selectedFolderId === SPACE_ROOT_ID || selectedFolderId === TRASH_ROOT_ID) return;
    const exists =
      folders.some((f) => f.id === selectedFolderId) || trashedFolders.some((f) => f.id === selectedFolderId);
    if (!exists) navigateReplace(base);
  }, [folders, trashedFolders, selectedFolderId, workspaceQuery.isSuccess, trashQuery.isSuccess, navigateReplace, base]);

  const selectedSnippet = selectedSnippetId
    ? (snippets.find((s) => s.id === selectedSnippetId) ??
        trashedSnippets.find((s) => s.id === selectedSnippetId) ??
        null)
    : null;
  // A trashed snippet opens read-only with restore / delete-permanently actions.
  const selectedSnippetTrashed = !!selectedSnippet?.deletedAt;
  // Both workspace and trash must be loaded before concluding a ?snippet= id
  // is missing rather than just not-yet-fetched (mirrors the folder-validity
  // effect above).
  const snippetNotFound =
    !!selectedSnippetId && !selectedSnippet && workspaceQuery.isSuccess && trashQuery.isSuccess;

  // The preferred default folder for new snippets, validated against the live
  // workspace — a stored id whose folder was deleted falls back to root.
  const preferredDefaultFolderId =
    preferences.defaultFolderId && folders.some((f) => f.id === preferences.defaultFolderId)
      ? preferences.defaultFolderId
      : null;

  /**
   * Creates the snippet, then hands the user straight to the full editor
   * instead of the created-snippet toast. Backs the "open in editor" action in
   * the create form, which is how you start writing in the real editor — the
   * cramped modal textarea is the wrong surface for composing, and the editor
   * autosaves while the modal discards on Esc.
   */
  async function openSnippetInEditor(data: NewSnippetData) {
    const id = await mutations.handleCreateSnippet(data);
    if (id) navigate(`${base}?snippet=${id}`);
  }

  function handleChangeLocale(next: Locale) {
    if (next === locale) {
      setPrefsOpen(false);
      return;
    }
    // Persist the explicit choice so it wins over Accept-Language (mirrors
    // LocaleSwitchLink), then hard-navigate to the same view in the new locale.
    document.cookie = `${LOCALE_COOKIE}=${next}; path=/; max-age=${LOCALE_COOKIE_MAX_AGE}; samesite=lax`;
    window.location.assign(localeHref(next, "/app") + window.location.search);
  }

  /* ── Global keyboard shortcuts ────────────────────────────────────────── */

  useGlobalShortcuts({
    onToggleSearch: () => setSearchOpen((v) => !v),
    onToggleHelp: () => setHelpOpen((v) => !v),
    onNewSnippet: () => {
      openCreateModal(selectedFolderId ?? preferredDefaultFolderId);
    },
    onCopyCurrent: () => {
      if (!selectedSnippet) return;
      void copySnippetCode(selectedSnippet).then((copied) => {
        if (copied) setCopyNonce((n) => n + 1);
      });
    },
    onToggleSidebar: () => setSidebarOpen(!sidebarOpen),
    onCloseEditor: () => navigate(base),
    onUndoDelete: () => {
      void mutations.handleUndoDelete().then((undone) => {
        if (undone) setUndoNonce((n) => n + 1);
      });
    },
    hasOpenSnippet: !!selectedSnippet,
    overlayOpen: searchOpen || helpOpen || prefsOpen || pendingEmptyTrash || createModalOpen || !!pendingMove,
  });

  /**
   * Escape hatch back to the workspace, shown in touch-layout editor / trash
   * headers. Desktop uses the aside's persistent edge tab when collapsed;
   * on touch there is no aside, so this navigates back to the mobile home.
   */
  const menuButton = isMobile ? (
    <button
      type="button"
      aria-label={copy.aside.mySpace}
      onClick={() => navigate(base)}
      className="-ml-1.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-ink/50 transition-colors hover:bg-ink/6 hover:text-ink/70 active:bg-ink/6"
    >
      <ArrowLeft size={19} />
    </button>
  ) : null;

  // Keep a stable top-bar footprint across touch and desktop views.
  const menuBar = (
    <div className="sticky top-0 z-10 flex h-11 shrink-0 items-center border-b border-transparent px-3">
      {menuButton}
    </div>
  );

  /**
   * Everything both workspace shells need. The desktop aside and the mobile
   * home render the same tree, so this is declared once and spread into
   * whichever shell is active.
   */
  const shellProps: WorkspaceShellProps = {
    user: auth.user,
    authReady: auth.authReady,
    folders,
    snippets,
    copy,
    clipboard,
    selectedSnippetId,
    selectedFolderId,
    onSelectSnippet: (id) => navigate(`${base}?snippet=${id}`),
    onSelectFolder: (folderId) => navigate(`${base}?folder=${folderId}`),
    onGoSpace: () => navigate(`${base}?folder=${SPACE_ROOT_ID}`),
    onOpenCreateModal: openCreateModal,
    onCreateFolder: mutations.handleCreateFolder,
    onDeleteFolder: mutations.handleDeleteFolder,
    onDeleteSnippet: mutations.handleDeleteSnippet,
    onDeleteMany: mutations.handleDeleteMany,
    onRenameFolder: mutations.handleRenameFolder,
    onRenameSnippet: mutations.handleRenameSnippet,
    onPinFolder: mutations.handlePinFolder,
    onPinSnippet: mutations.handlePinSnippet,
    onCut: setClipboard,
    onCopy: (entry) => setClipboard({ ...entry, type: "copy" }),
    onPaste: mutations.handlePaste,
    onMove: setPendingMove,
    onOpenSearch: () => setSearchOpen(true),
    onOpenPreferences: () => setPrefsOpen(true),
    onSignIn: auth.handleGitHubSignIn,
    onSignOut: auth.handleSignOut,
    signingIn: auth.signingIn,
    signingOut: auth.signingOut,
    onOpenTrash: () => navigate(`${base}?folder=${TRASH_ROOT_ID}`),
    onRestoreAll: () => void mutations.handleRestoreAll(),
    onEmptyTrash: () => setPendingEmptyTrash(true),
    trashCount,
  };

  /**
   * The touch layout has no folder view: the mobile home browses folders by
   * expanding them in place, so it stands in for `?folder=` too and reveals
   * the folder there. Only a snippet or the trash take the screen from it.
   */
  const showMobileHome = isMobile && !selectedSnippet && !snippetNotFound && !isTrashView;
  const mobileFeed = useMobileFeedState({
    revealFolderId: isMobile && !isTrashView ? selectedFolderId : null,
    folders,
  });

  /* ── Render ───────────────────────────────────────────────────────────── */

  // IndexedDB can be unavailable (Safari private mode, storage pressure). Surface
  // it instead of silently showing an empty workspace.
  if (workspaceQuery.isError) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-4 px-6 text-center">
        <p className="text-sm text-ink/60">{copy.workspace.loadError}</p>
        <button
          type="button"
          onClick={() => void workspaceQuery.refetch()}
          className="rounded-md bg-ink/10 px-4 py-2 text-sm text-ink/80 transition-colors hover:bg-ink/15"
        >
          {copy.error.retry}
        </button>
      </div>
    );
  }

  // First read of the local workspace from IndexedDB. Show a spinner instead of a
  // blank shell so a cold start (or a large workspace) doesn't look frozen.
  if (workspaceQuery.isPending) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 text-ink/45">
        <Spinner size={22} label={copy.workspace.loading} />
        <p className="text-sm">{copy.workspace.loading}</p>
      </div>
    );
  }

  return (
    <TitleGenerationProvider ids={titleGeneratingIds}>
    <DragProvider
      folders={folders}
      onMoveFolder={mutations.handleMoveFolder}
      onMoveSnippet={mutations.handleMoveSnippet}
      onMoveMany={mutations.handleMoveMany}
      onTrashItem={(item) => {
        if (item.type === "folder") void mutations.handleDeleteFolder(item.id);
        else void mutations.handleDeleteSnippet(item.id);
      }}
      onTrashMany={(items) => void mutations.handleDeleteMany(items)}
      onRestoreItem={(item, targetFolderId) => {
        if (item.type === "folder") void mutations.handleRestoreFolder(item.id, targetFolderId);
        else void mutations.handleRestoreSnippet(item.id, targetFolderId);
      }}
      onRestoreMany={(items, targetFolderId) => void mutations.handleRestoreMany(items, targetFolderId)}
    >
    {/* Touch layout at the workspace root: the tree is the screen, not a
        drawer over it. The editor and the trash keep the shared layout below
        and get a back button into this one. */}
    {showMobileHome ? (
      <>
        {/* Lifted clear of the create button, which owns the bottom-right corner
            of the mobile home. */}
        <AccountToast
          message={auth.accountMessage}
          className="inset-x-4 bottom-[calc(5.5rem+env(safe-area-inset-bottom))] left-auto max-w-none"
        />
        <MobileHome {...shellProps} feed={mobileFeed} />
      </>
    ) : (
    <div className="flex h-screen overflow-hidden">
      {/* Lets keyboard users jump past the sidebar tree straight to the canvas. */}
      <a href="#main-content" className="klipcode-skip-link">
        {copy.common.skipToContent}
      </a>

      {!isMobile && (
        <Aside
          {...shellProps}
          isOpen={sidebarOpen}
          onSetOpen={setSidebarOpen}
          onSetWidth={(asideWidth) => updatePreferences({ asideWidth })}
          onGoHome={() => navigate(base)}
          onOpenShortcuts={() => setHelpOpen(true)}
        />
      )}

      <div className="relative flex flex-1 flex-col overflow-hidden">
        <AccountToast message={auth.accountMessage} />

        {selectedSnippet ? (
          <div className="flex-1 overflow-hidden">
            <SnippetEditor
              key={selectedSnippet.id}
              snippet={selectedSnippet}
              // A trashed snippet's ancestors live only in the trashed set; pass
              // those so its breadcrumb resolves the (also trashed) folder path.
              folders={selectedSnippetTrashed ? trashedFolders : folders}
              copy={copy}
              syncStatus={sync.snippetStatuses[selectedSnippet.id] ?? "idle"}
              onClose={() => navigate(selectedSnippetTrashed ? `${base}?folder=${TRASH_ROOT_ID}` : base)}
              onNavigateFolder={(folderId) => navigate(`${base}?folder=${folderId}`)}
              onNavigateHome={() =>
                navigate(`${base}?folder=${selectedSnippetTrashed ? TRASH_ROOT_ID : SPACE_ROOT_ID}`)
              }
              onUpdate={mutations.handleUpdateSnippet}
              onRename={mutations.handleRenameSnippet}
              markdownPreviewByDefault={preferences.markdownPreviewByDefault}
              defaultCodeLanguage={preferences.defaultLanguage}
              codeWrap={preferences.codeWrap}
              onMarkdownPreviewChange={(open) =>
                updatePreferences({ markdownPreviewByDefault: open })
              }
              menuButton={menuButton}
              readOnly={selectedSnippetTrashed}
              trashActions={
                selectedSnippetTrashed
                  ? {
                      onRestore: () => void mutations.handleRestoreSnippet(selectedSnippet.id),
                      onDeletePermanently: () =>
                        void mutations.handlePermanentlyDeleteSnippet(selectedSnippet.id),
                    }
                  : undefined
              }
            />
          </div>
        ) : snippetNotFound ? (
          <main id="main-content" tabIndex={-1} className="flex flex-1 flex-col overflow-y-auto focus:outline-none">
            {menuBar}
            <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
              <h1 className="text-sm font-medium text-ink/70">{copy.workspace.snippetNotFoundTitle}</h1>
              <p className="max-w-sm text-sm text-ink/50">{copy.workspace.snippetNotFoundDescription}</p>
              <button
                type="button"
                onClick={() => navigate(base)}
                className="rounded-md bg-ink/10 px-4 py-2 text-sm text-ink/80 transition-colors hover:bg-ink/15"
              >
                {copy.notFound.backHome}
              </button>
            </div>
          </main>
        ) : isTrashView ? (
          <TrashView
            folderId={selectedFolderId!}
            folders={trashedFolders}
            snippets={trashedSnippets}
            copy={copy}
            onNavigateFolder={(folderId) => navigate(`${base}?folder=${folderId}`)}
            onNavigateTrashRoot={() => navigate(`${base}?folder=${TRASH_ROOT_ID}`)}
            onSelectSnippet={(id) => navigate(`${base}?snippet=${id}`)}
            onRestoreSnippet={(id) => void mutations.handleRestoreSnippet(id)}
            onPermanentlyDeleteSnippet={(id) => void mutations.handlePermanentlyDeleteSnippet(id)}
            onRestoreFolder={(id) => void mutations.handleRestoreFolder(id)}
            onPermanentlyDeleteFolder={(id) => void mutations.handlePermanentlyDeleteFolder(id)}
            onRestoreMany={(items) => void mutations.handleRestoreMany(items)}
            onPermanentlyDeleteMany={(items) => void mutations.handlePermanentlyDeleteMany(items)}
            onRestoreAll={() => void mutations.handleRestoreAll()}
            onEmptyTrash={() => setPendingEmptyTrash(true)}
            menuButton={menuButton}
          />
        ) : selectedFolderId ? (
          <FolderView
            folderId={selectedFolderId}
            folders={folders}
            snippets={snippets}
            copy={copy}
            clipboard={clipboard}
            onSelectSnippet={(id) => navigate(`${base}?snippet=${id}`)}
            onNavigateFolder={(folderId) => navigate(`${base}?folder=${folderId}`)}
            onNavigateHome={() => navigate(`${base}?folder=${SPACE_ROOT_ID}`)}
            onPinSnippet={mutations.handlePinSnippet}
            onPinFolder={mutations.handlePinFolder}
            onDeleteSnippet={mutations.handleDeleteSnippet}
            onRenameSnippet={mutations.handleRenameSnippet}
            onDeleteFolder={mutations.handleDeleteFolder}
            onRenameFolder={mutations.handleRenameFolder}
            onCut={setClipboard}
            onCopy={(entry) => setClipboard({ ...entry, type: "copy" })}
            onDeleteMany={mutations.handleDeleteMany}
            onPaste={mutations.handlePaste}
            onCreateFolder={mutations.handleCreateFolder}
            onOpenCreateModal={openCreateModal}
          />
        ) : (
          <main id="main-content" tabIndex={-1} className="flex-1 overflow-y-auto focus:outline-none">
            {menuBar}
            <div className="mx-auto flex w-full max-w-4xl flex-col gap-8 px-6 py-8">
              {/* The home canvas has no visible title, but the section headings
                  below it are h2s — this anchors the outline at h1. */}
              <h1 className="sr-only">{copy.aside.home}</h1>

              <NewSnippet
                copy={copy}
                folders={folders}
                defaultFolderId={preferredDefaultFolderId}
                defaultLanguage={preferences.defaultLanguage}
                codeWrap={preferences.codeWrap}
                onCreateSnippet={mutations.handleCreateSnippet}
                onOpenInEditor={openSnippetInEditor}
              />

              <SnippetCards
                snippets={snippets}
                folders={folders}
                copy={copy}
                clipboard={clipboard}
                onSelectSnippet={(id) => navigate(`${base}?snippet=${id}`)}
                onNavigateFolder={(folderId) => navigate(`${base}?folder=${folderId}`)}
                onPinSnippet={mutations.handlePinSnippet}
                onDeleteSnippet={mutations.handleDeleteSnippet}
                onRenameSnippet={mutations.handleRenameSnippet}
                onCutSnippet={(id) => setClipboard({ type: "cut", items: [{ itemType: "snippet", id }] })}
                onCopySnippet={(id) => setClipboard({ type: "copy", items: [{ itemType: "snippet", id }] })}
                onPaste={mutations.handlePaste}
              />
            </div>
          </main>
        )}
      </div>
    </div>
    )}

    {searchOpen && (
      <SearchPalette
        snippets={snippets}
        folders={folders}
        copy={copy}
        onSelectSnippet={(id) => navigate(`${base}?snippet=${id}`)}
        onClose={() => setSearchOpen(false)}
      />
    )}

    {helpOpen && <ShortcutsDialog copy={copy} onClose={() => setHelpOpen(false)} />}

    {prefsOpen && (
      <PreferencesDialog
        copy={copy}
        locale={locale}
        theme={theme}
        folders={folders}
        preferences={preferences}
        isAuthenticated={!!auth.user}
        onChangePreferences={updatePreferences}
        onChangeLocale={handleChangeLocale}
        onChangeTheme={setTheme}
        onClose={() => setPrefsOpen(false)}
      />
    )}

    <CopyToast nonce={copyNonce} message={copy.snippetEditor.codeCopied} />
    <CopyToast nonce={undoNonce} message={copy.trash.undoRestored} />

    {createModalOpen && (
      <CreateSnippetModal
        touchLayout={isMobile}
        copy={copy}
        folders={folders}
        defaultFolderId={createModalFolderId}
        defaultLanguage={preferences.defaultLanguage}
        codeWrap={preferences.codeWrap}
        focusNonce={createModalFocusNonce}
        onClose={() => setCreateModalOpen(false)}
        onOpenInEditor={(data) => {
          setCreateModalOpen(false);
          void openSnippetInEditor(data);
        }}
        onCreateSnippet={async (data) => {
          const id = await mutations.handleCreateSnippet(data);
          setCreateModalOpen(false);
          if (id) {
            setCreatedSnippetId(id);
            setCreatedSnippetNonce((n) => n + 1);
          }
          return id;
        }}
      />
    )}

    <CreatedSnippetToast
      nonce={createdSnippetNonce}
      snippetId={createdSnippetId}
      copy={copy}
      onOpen={(id) => navigate(`${base}?snippet=${id}`)}
    />

    {pendingMove && (
      <MoveDialog
        copy={copy}
        folders={folders}
        snippets={snippets}
        items={pendingMove}
        onMove={(targetFolderId) => void mutations.handleMoveMany(pendingMove, targetFolderId)}
        onClose={() => setPendingMove(null)}
      />
    )}

    {pendingEmptyTrash && (
      <ConfirmDialog
        title={copy.trash.emptyTitle}
        warning={copy.trash.emptyWarning}
        confirmLabel={copy.trash.emptyTrash}
        cancelLabel={copy.trash.cancel}
        folderCount={trashedFolders.length}
        snippetCount={trashedSnippets.length}
        folderCountLabel={copy.trash.folderCount}
        snippetCountLabel={copy.trash.snippetCount}
        onCancel={() => setPendingEmptyTrash(false)}
        onConfirm={() => {
          void mutations.handleEmptyTrash();
          setPendingEmptyTrash(false);
          if (isTrashView) navigate(`${base}?folder=${TRASH_ROOT_ID}`);
        }}
      />
    )}
    </DragProvider>
    </TitleGenerationProvider>
  );
}
