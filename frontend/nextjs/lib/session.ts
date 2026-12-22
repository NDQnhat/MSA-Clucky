import { getBrowserLocale } from "./i18n/locale";

export interface SessionUser {
  userId: number;
  role: "CUSTOMER" | "ADMIN" | "STORE_MANAGER" | "STAFF";
  storeId?: number;
  email: string | null;
  phone?: string | null;
  fullName: string;
}

type SessionState = { user: SessionUser | null; ready: boolean; error: unknown; revision: number };
const initialState: SessionState = { user: null, ready: false, error: null, revision: 0 };
let state = initialState;
const listeners = new Set<() => void>();
const beforeLogout = new Set<() => Promise<unknown>>();
/** Components with short-lived server leases close them before logout removes cookies. */
export function onBeforeLogout(callback: () => Promise<unknown>) {
  beforeLogout.add(callback);
  return () => { beforeLogout.delete(callback); };
}
const client = "customer";
const changeKey = `clucky-${client}-session-change`;
let refreshFlight: Promise<SessionUser> | null = null;
let loadFlight: Promise<SessionUser | null> | null = null;
let cookieCleanupFlight: Promise<void> | null = null;

export const getSessionState = () => state;
export const getServerSessionState = () => initialState;
export function subscribeSession(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(user: SessionUser | null, broadcast = false) {
  const changed = state.user?.userId !== user?.userId;
  if (changed && state.user && typeof window !== "undefined") {
    try {
      localStorage.removeItem(`clucky_profile_ui_v1:${state.user.userId}`);
      localStorage.removeItem("clucky_assistant_session_id");
      localStorage.removeItem("clucky_guest_session_id");
      sessionStorage.removeItem("clucky:checkout-draft:v1");
    } catch {}
  }
  state = { user, ready: true, error: null, revision: state.revision + (changed ? 1 : 0) };
  listeners.forEach(listener => listener());
  if (broadcast && typeof window !== "undefined") {
    try { localStorage.setItem(changeKey, crypto.randomUUID()); } catch {}
  }
}

export function expireSession() {
  publish(null, Boolean(state.user));
  // HttpOnly cookies cannot be removed by JavaScript. The auth endpoint clears
  // their exact names and paths even when the refresh token has been revoked.
  if (typeof window !== "undefined" && !cookieCleanupFlight) {
    cookieCleanupFlight = send("/api/auth/logout", { method: "POST" })
      .then(() => {}, () => {})
      .finally(() => { cookieCleanupFlight = null; });
  }
}

export async function sessionLock<T>(action: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks) {
    return await navigator.locks.request(`clucky-${client}-session`, action);
  }
  return action();
}

function baseUrl() {
  return typeof window === "undefined" ? (process.env.API_URL || process.env.INTERNAL_API_URL || process.env.NEXT_PUBLIC_API_URL || "http://localhost:8080") : (process.env.NEXT_PUBLIC_API_URL ?? "");
}

async function send<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set("X-Clucky-Client", client);
  headers.delete("Authorization");
  if (!headers.has("Accept-Language")) {
    headers.set("Accept-Language", typeof document === "undefined" ? "vi" : getBrowserLocale());
  }
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  let response: Response;
  try {
    response = await fetch(`${baseUrl()}${path}`, { ...options, headers, credentials: "include", cache: "no-store" });
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw { code: "NETWORK_ERROR" };
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw { status: response.status, code: data.code, message: data.message,
    ...(data.fieldErrors && typeof data.fieldErrors === "object" && !Array.isArray(data.fieldErrors) ? { fieldErrors: data.fieldErrors } : {}) };
  return data as T;
}

export function isSessionExpired(error: unknown, sessionEndpoint = false): boolean {
  const failure = error as { status?: number; code?: string } | null;
  return failure?.status === 401 || failure?.code === "ACCOUNT_LOCKED"
    || (sessionEndpoint && failure?.status === 403);
}

export function refreshSession(): Promise<SessionUser> {
  if (!refreshFlight) {
    const revision = state.revision;
    refreshFlight = sessionLock(async () => {
      try {
        let user: SessionUser;
        try {
          user = await send<SessionUser>("/api/auth/session");
        } catch (error) {
          if (!isSessionExpired(error, true)) throw error;
          user = await send<SessionUser>("/api/auth/refresh", { method: "POST" });
        }
        if (revision !== state.revision && state.ready) throw new DOMException("Session changed", "AbortError");
        publish(user);
        return user;
      } catch (error) {
        if (revision === state.revision && isSessionExpired(error, true)) expireSession();
        throw error;
      }
    }).finally(() => { refreshFlight = null; });
  }
  return refreshFlight;
}

export async function sessionRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const revision = state.revision;
  // Most auth routes are public login/recovery operations; password changes
  // are authenticated and must refresh an expired access cookie as well.
  const authenticatedAuthRoute = path === "/api/auth/change-password/request"
    || path === "/api/auth/change-password/confirm";
  const publicRead = (!options.method || options.method === "GET")
    && /^\/api\/(?:legal\/public\/(?:status|TERMS_OF_SERVICE|PRIVACY_POLICY)|stores(?:\/\d+)?|catalog\/(?:products|categories|combos)(?:\/\d+)?|reviews\/products\/\d+|promotions\/(?:banners|vouchers\/available)|loyalty\/policy|reports\/public\/highlights)(?:\?|$)/.test(path);
  try {
    const result = await send<T>(path, options);
    if (revision !== state.revision && path !== "/api/auth/session" && !publicRead) throw new DOMException("Session changed", "AbortError");
    return result;
  } catch (error) {
    if (typeof window === "undefined"
        || !isSessionExpired(error, path === "/api/auth/session")
        || (path.startsWith("/api/auth/") && path !== "/api/auth/session" && !authenticatedAuthRoute)) throw error;
    await refreshSession();
    if (options.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (revision !== state.revision && revision !== 0) throw { status: 401, code: "UNAUTHENTICATED" };
    const retryRevision = state.revision;
    try {
      const result = await send<T>(path, options);
      if (retryRevision !== state.revision) throw new DOMException("Session changed", "AbortError");
      return result;
    } catch (retryError) {
      if (retryRevision === state.revision && isSessionExpired(retryError)) expireSession();
      throw retryError;
    }
  }
}

export function loadSession(force = false): Promise<SessionUser | null> {
  if (state.ready && !state.error && !force) return Promise.resolve(state.user);
  if (!loadFlight) {
    const revision = state.revision;
    loadFlight = sessionRequest<SessionUser>("/api/auth/session").then(user => {
      if (revision !== state.revision && state.ready) return state.user;
      publish(user);
      return user;
    }).catch(error => {
      if (revision !== state.revision && state.ready) return state.user;
      if (isSessionExpired(error, true)) { publish(null); return null; }
      state = { ...state, ready: true, error };
      listeners.forEach(listener => listener());
      throw error;
    }).finally(() => { loadFlight = null; });
  }
  return loadFlight;
}

export async function signIn<T extends SessionUser | { status: string; pendingToken: string }>(
  path: string, body: unknown,
): Promise<T> {
  return sessionLock(async () => {
    if (cookieCleanupFlight) await cookieCleanupFlight;
    const result = await send<T>(path, { method: "POST", body: JSON.stringify(body) });
    if ("userId" in result) {
      if (typeof window !== "undefined") {
        try { window.localStorage.removeItem("clucky_dismissed_popup_banners_v1"); } catch {}
      }
      publish(result, true);
    }
    return result;
  });
}

export async function endSession(path = "/api/auth/logout", body?: unknown) {
  return sessionLock(async () => {
    if (path !== "/api/auth/logout") {
      const result = await send<{ message?: string }>(path, { method: "POST", body: JSON.stringify(body) });
      publish(null, true);
      return result;
    }
    await Promise.allSettled([...beforeLogout].map(callback => callback()));
    try {
      return await send<{ message?: string }>(path, { method: "POST", body: JSON.stringify(body) });
    } finally {
      if (typeof window !== "undefined") {
        try {
          localStorage.removeItem("clucky_guest_session_id");
          sessionStorage.removeItem("clucky:checkout-draft:v1");
        } catch {}
      }
      // A failed logout request must never leave the previous account visible.
      publish(null, true);
    }
  });
}

if (typeof window !== "undefined") {
  try {
    localStorage.removeItem("clucky_access_token");
    localStorage.removeItem("clucky_refresh_token");
  } catch {}
  window.addEventListener("storage", event => {
    if (event.key === changeKey) {
      state = { ...state, ready: false, user: null, revision: state.revision + 1 };
      listeners.forEach(listener => listener());
      void loadSession(true).catch(() => {});
    }
  });
  window.addEventListener("focus", () => { if (state.user) void loadSession(true).catch(() => {}); });
  window.setInterval(() => {
    if (!document.hidden && state.user) void loadSession(true).catch(() => {});
  }, 15000);
}
