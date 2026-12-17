import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import App from "./App"
import "./index.css"

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

/** Service worker registration (src/client/sw.ts, built to /sw.js).
 * Production only — Vite HMR + SW means stale modules in dev.
 * Kill switches: build with VITE_SW_ENABLED=0 to ship no
 * registration at all, or visit any page with ?nosw=1 to unregister
 * and clear the sauce-* caches (manual recovery / QA). */
function showUpdateToast(onRefresh: () => void): void {
  if (document.getElementById("sw-update-toast")) return
  const toast = document.createElement("div")
  toast.id = "sw-update-toast"
  toast.setAttribute("role", "status")
  toast.style.cssText = [
    "position:fixed",
    "left:50%",
    "bottom:calc(16px + env(safe-area-inset-bottom))",
    "transform:translateX(-50%)",
    "z-index:9999",
    "display:flex",
    "align-items:center",
    "gap:12px",
    "padding:10px 14px",
    "border-radius:999px",
    "background:#232329",
    "color:#f5f2ee",
    "border:1px solid rgba(255,255,255,0.16)",
    "font:14px/1.3 system-ui,sans-serif",
    "box-shadow:0 8px 28px rgba(0,0,0,0.45)",
  ].join(";")
  const label = document.createElement("span")
  label.textContent = "Update available"
  const refresh = document.createElement("button")
  refresh.type = "button"
  refresh.textContent = "↻"
  refresh.setAttribute("aria-label", "Refresh")
  refresh.title = "Refresh"
  refresh.style.cssText =
    "background:#ff5a26;color:#fff;border:0;border-radius:999px;" +
    "width:var(--btn-size);height:var(--btn-size);font:inherit;font-size:calc(var(--btn-size)*0.44);font-weight:600;cursor:pointer"
  refresh.addEventListener("click", () => {
    toast.remove()
    onRefresh()
  })
  const dismiss = document.createElement("button")
  dismiss.type = "button"
  dismiss.textContent = "×"
  dismiss.title = "Later"
  dismiss.setAttribute("aria-label", "Dismiss update notice")
  dismiss.style.cssText =
    "background:transparent;color:inherit;border:0;width:var(--btn-size);height:var(--btn-size);" +
    "font:inherit;font-size:calc(var(--btn-size)*0.44);cursor:pointer;opacity:0.75"
  dismiss.addEventListener("click", () => toast.remove())
  toast.append(label, refresh, dismiss)
  document.body.append(toast)
}

async function clearServiceWorkers(): Promise<void> {
  const registrations = await navigator.serviceWorker.getRegistrations()
  await Promise.all(registrations.map((r) => r.unregister()))
  if ("caches" in window) {
    const names = await caches.keys()
    await Promise.all(
      names.filter((n) => n.startsWith("sauce-")).map((n) => caches.delete(n)),
    )
  }
}

function registerServiceWorker(): void {
  if (!import.meta.env.PROD) return
  if (!("serviceWorker" in navigator)) return

  if (new URLSearchParams(window.location.search).get("nosw") === "1") {
    void clearServiceWorkers().catch(() => undefined)
    return
  }
  if (import.meta.env.VITE_SW_ENABLED === "0") return

  // Reload once the user-approved new SW takes control. Guarded so
  // the first-install claim (no previous controller) never reloads.
  let reloading = false
  const hadController = Boolean(navigator.serviceWorker.controller)
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloading) return
    reloading = true
    window.location.reload()
  })

  const offerUpdate = (registration: ServiceWorkerRegistration): void => {
    const waiting = registration.waiting
    if (!waiting) return
    showUpdateToast(() => waiting.postMessage({ type: "SKIP_WAITING" }))
  }

  window.addEventListener("load", () => {
    void navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then((registration) => {
        if (registration.waiting && navigator.serviceWorker.controller) {
          offerUpdate(registration)
        }
        registration.addEventListener("updatefound", () => {
          const installing = registration.installing
          if (!installing) return
          installing.addEventListener("statechange", () => {
            if (
              installing.state === "installed" &&
              navigator.serviceWorker.controller
            ) {
              offerUpdate(registration)
            }
          })
        })
      })
      .catch(() => undefined)
  })
}

registerServiceWorker()
