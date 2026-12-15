"use client";

import clsx from "clsx";
import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type Dispatch, type FormEvent } from "react";
import { api, ApiError } from "@/lib/client/api";
import { initialState, reducer, type Action, type AppState } from "@/lib/client/store";
import type { ConversationId, ServerEvent } from "@/lib/shared/types";
import { Sidebar } from "./Sidebar";
import { ChatView } from "./ChatView";
import { Inspector } from "./Inspector";
import { NewBotDrawer } from "./BotForms";
import { NewRoomDrawer } from "./RoomForms";
import { SettingsPanel } from "./SettingsPanel";
import { ConnectionsPanel } from "./ConnectionsPanel";
import { OperationsPanel } from "./OperationsPanel";
import { Button, inputClass } from "./ui";

/** Modal sheets. Editing an existing bot or room happens in the inspector instead. */
export type Panel = { kind: "new-bot" } | { kind: "new-room" } | { kind: "settings" } | { kind: "connections" } | { kind: "operations" } | null;

/** Bots use details/memory/browser; rooms use members/settings. */
export type InspectorTab = "details" | "memory" | "browser" | "members" | "settings";
export interface InspectorState {
  open: boolean;
  tab: InspectorTab;
}

interface AppContext {
  state: AppState;
  dispatch: Dispatch<Action>;
  open: (id: ConversationId | null) => void;
  refresh: () => Promise<void>;
  setPanel: (panel: Panel) => void;
  inspector: InspectorState;
  setInspector: (next: InspectorState) => void;
  sidebarOpen: boolean;
  setSidebarOpen: (open: boolean) => void;
  logout: () => void;
  toast: (message: string) => void;
}

const Ctx = createContext<AppContext | null>(null);

export function useApp(): AppContext {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error("useApp outside OpenCrewBotApp");
  return ctx;
}

function remember(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage may be unavailable
  }
}

function recall<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

const isWide = () => window.matchMedia("(min-width: 1280px)").matches;

export function OpenCrewBotApp() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [panel, setPanel] = useState<Panel>(null);
  const [inspector, setInspectorState] = useState<InspectorState>({ open: false, tab: "details" });
  const [sidebarOpen, setSidebarState] = useState(true);
  const [toastText, setToastText] = useState<string | null>(null);
  const [accessState, setAccessState] = useState<"checking" | "ready" | "login" | "error">("checking");
  const [loginPassword, setLoginPassword] = useState("");
  const [loginError, setLoginError] = useState("");
  const [loggingIn, setLoggingIn] = useState(false);
  const activeRef = useRef<ConversationId | null>(null);
  useEffect(() => {
    const requireSignIn = () => setAccessState("login");
    window.addEventListener("opencrewbot:unauthorized", requireSignIn);
    return () => window.removeEventListener("opencrewbot:unauthorized", requireSignIn);
  }, []);
  useEffect(() => {
    activeRef.current = state.active;
  }, [state.active]);

  // Layout preferences are read after mount so the server render stays stable.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time restore from localStorage
    setInspectorState({ open: isWide() && recall("opencrewbot:inspector", true), tab: "details" });
    setSidebarState(recall("opencrewbot:sidebar", true));
  }, []);

  const setInspector = useCallback((next: InspectorState) => {
    setInspectorState(next);
    if (isWide()) remember("opencrewbot:inspector", next.open);
  }, []);

  const setSidebarOpen = useCallback((open: boolean) => {
    setSidebarState(open);
    remember("opencrewbot:sidebar", open);
  }, []);

  const toast = useCallback((message: string) => {
    setToastText(message);
    window.setTimeout(() => setToastText((t) => (t === message ? null : t)), 4000);
  }, []);

  const loadBootstrap = useCallback(async () => {
    const data = await api.bootstrap();
    dispatch({ type: "bootstrap", ...data });
    setAccessState("ready");
    return data;
  }, []);
  const refresh = useCallback(async () => {
    await loadBootstrap();
  }, [loadBootstrap]);

  const loadTranscript = useCallback(
    async (id: ConversationId) => {
      try {
        const { messages, running } = await api.messages(id);
        dispatch({ type: "transcript", id, messages, running });
      } catch (error) {
        toast(error instanceof Error ? error.message : "Couldn't load messages.");
      }
    },
    [toast],
  );

  const open = useCallback(
    (id: ConversationId | null) => {
      dispatch({ type: "open", id });
      if (id) {
        void loadTranscript(id);
        if (window.location.hash !== `#${id}`) window.history.replaceState(null, "", `#${id}`);
      } else {
        window.history.replaceState(null, "", window.location.pathname);
      }
    },
    [loadTranscript],
  );

  // First load: data, then the conversation from the URL (or the first pinned bot on wide screens).
  useEffect(() => {
    (async () => {
      try {
        const data = await loadBootstrap();
        // Back from a Composio sign-in: say so, let bots reload their app tools, tidy the URL.
        const params = new URLSearchParams(window.location.search);
        const connected = params.get("connected");
        if (connected) {
          const ok = params.get("status") !== "failed";
          toast(ok ? `${connected.charAt(0).toUpperCase()}${connected.slice(1)} connected. Switch it on for a bot in its Details.` : `Connecting ${connected} didn't finish.`);
          if (ok) void api.connectionsChanged().catch(() => {});
          window.history.replaceState(null, "", window.location.pathname + window.location.hash);
          setPanel({ kind: "connections" });
        }
        const fromHash = decodeURIComponent(window.location.hash.slice(1));
        const ids = new Set(data.conversations.map((c) => c.id));
        if (fromHash && ids.has(fromHash)) open(fromHash);
        else if (window.matchMedia("(min-width: 768px)").matches) {
          const bot = data.bots.find((b) => b.pinned) ?? data.bots[0];
          const room = data.rooms.find((r) => r.pinned) ?? data.rooms[0];
          if (bot) open(`dm:${bot.id}`);
          else if (room) open(`room:${room.id}`);
        }
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          setAccessState("login");
        } else {
          setLoginError(error instanceof Error ? error.message : "Couldn't reach the backend.");
          setAccessState("error");
        }
      }
    })();
  }, [loadBootstrap, open, toast]);

  // One live stream for everything. After a drop, resync what we may have missed.
  useEffect(() => {
    if (accessState !== "ready") return;
    let stopped = false;
    let dropped = false;
    let refetch: number | undefined;
    let reconnect: number | undefined;
    let controller: AbortController | undefined;
    const connect = async () => {
      controller = new AbortController();
      try {
        await api.streamEvents(
          controller.signal,
          (event: ServerEvent) => {
            dispatch({ type: "event", event });
            if (event.type === "bots-changed" || event.type === "rooms-changed") {
              window.clearTimeout(refetch);
              refetch = window.setTimeout(() => void refresh().catch(() => {}), 150);
            }
          },
          () => {
            if (dropped) {
              void refresh().catch(() => {});
              if (activeRef.current) void loadTranscript(activeRef.current);
            }
            dropped = false;
          },
        );
        if (!stopped) dropped = true;
      } catch (error) {
        if (stopped) return;
        if (error instanceof ApiError && error.status === 401) {
          setAccessState("login");
          return;
        }
        dropped = true;
      }
      if (!stopped) reconnect = window.setTimeout(() => void connect(), 1000);
    };
    void connect();
    return () => {
      stopped = true;
      window.clearTimeout(refetch);
      window.clearTimeout(reconnect);
      controller?.abort();
    };
  }, [accessState, refresh, loadTranscript]);

  const signIn = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoggingIn(true);
    setLoginError("");
    try {
      await api.login(loginPassword);
      await refresh();
      setLoginPassword("");
    } catch (error) {
      setLoginError(error instanceof Error ? error.message : "Sign-in failed.");
      setAccessState(error instanceof ApiError && error.status === 401 ? "login" : "error");
    } finally {
      setLoggingIn(false);
    }
  };

  const logout = useCallback(() => {
    api.logout();
    setLoginPassword("");
    setLoginError("");
    setAccessState("login");
  }, []);

  // Reading a conversation that gets new replies keeps it read on the server too.
  const activeUnreadMarker = state.active ? state.transcripts[state.active]?.length : 0;
  useEffect(() => {
    if (state.active && document.visibilityState === "visible") void api.read(state.active).catch(() => {});
  }, [state.active, activeUnreadMarker]);

  const value = useMemo(
    () => ({ state, dispatch, open, refresh, setPanel, inspector, setInspector, sidebarOpen, setSidebarOpen, logout, toast }),
    [state, open, refresh, inspector, setInspector, sidebarOpen, setSidebarOpen, logout, toast],
  );
  const showInspector = inspector.open && Boolean(state.active);

  if (accessState !== "ready") {
    return (
      <main className="flex h-full min-h-screen items-center justify-center bg-app px-5">
        <form onSubmit={(event) => void signIn(event)} className="w-full max-w-sm rounded-3xl bg-side p-6 shadow-pop ring-1 ring-line">
          <h1 className="text-xl font-semibold text-ink">OpenCrewBot</h1>
          <p className="mt-2 text-sm leading-relaxed text-mute">
            {accessState === "checking" ? "Connecting to your backend…" :
              accessState === "error" ? "Could not connect. Check the backend configuration and try again." :
                "Enter your access password to continue."}
          </p>
          {accessState === "login" && (
            <>
              <label htmlFor="access-password" className="mt-5 block text-[13px] font-medium text-mute">Access password</label>
              <input
                autoComplete="current-password"
                id="access-password"
                type="password"
                required
                value={loginPassword}
                onChange={(event) => setLoginPassword(event.target.value)}
                className={`${inputClass} mt-1.5`}
              />
            </>
          )}
          {loginError && <p role="alert" className="mt-3 text-sm text-danger">{loginError}</p>}
          {accessState === "login" ? (
            <Button type="submit" variant="primary" disabled={loggingIn} className="mt-5 w-full">
              {loggingIn ? "Signing in…" : "Sign in"}
            </Button>
          ) : accessState === "error" ? (
            <Button type="button" onClick={() => void refresh().catch((error) => setLoginError(error instanceof Error ? error.message : "Couldn't reach the backend."))} className="mt-5 w-full">
              Retry connection
            </Button>
          ) : null}
        </form>
      </main>
    );
  }

  return (
    <Ctx.Provider value={value}>
      <div className="flex h-full w-full bg-app">
        <div
          className={clsx(
            "h-full shrink-0 border-r border-line",
            state.active ? "hidden" : "flex w-full",
            sidebarOpen ? "md:flex md:w-[312px]" : "md:hidden",
          )}
        >
          <Sidebar />
        </div>
        <main className={clsx("relative h-full min-w-0 flex-1", state.active ? "flex" : "hidden md:flex")}>
          <ChatView />
        </main>
        {showInspector && (
          <>
            <button
              aria-label="Close details"
              className="fixed inset-0 z-30 bg-black/50 xl:hidden"
              onClick={() => setInspector({ ...inspector, open: false })}
            />
            <div className="fixed inset-y-0 right-0 z-30 w-full max-w-[400px] border-l border-line shadow-pop xl:static xl:z-auto xl:w-[380px] xl:max-w-none xl:shadow-none">
              <Inspector />
            </div>
          </>
        )}
      </div>
      {panel?.kind === "new-bot" && <NewBotDrawer onClose={() => setPanel(null)} />}
      {panel?.kind === "new-room" && <NewRoomDrawer onClose={() => setPanel(null)} />}
      {panel?.kind === "settings" && <SettingsPanel onClose={() => setPanel(null)} />}
      {panel?.kind === "connections" && <ConnectionsPanel onClose={() => setPanel(null)} />}
      {panel?.kind === "operations" && <OperationsPanel onClose={() => setPanel(null)} />}
      {toastText && (
        <div
          role="status"
          className="fixed bottom-24 left-1/2 z-50 -translate-x-1/2 rounded-full bg-raised-2 px-4 py-2.5 text-[13.5px] text-ink shadow-pop ring-1 ring-line-strong"
        >
          {toastText}
        </div>
      )}
    </Ctx.Provider>
  );
}
