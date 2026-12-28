// Before first paint, including on reload with a dark system theme.
(() => {
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const apply = window.applyPiAppearance = () => {
    const get = k => localStorage.getItem("piweb." + k);
    const mode = get("theme") || "system";
    const night = mode === "system" ? dark.matches : mode === "dark";
    const root = document.documentElement;
    root.classList.toggle("night",night);
    document.body?.classList.toggle("dark",night);
    root.dataset.motion = get("motion") || "system";
    root.dataset.fontSize = get("fontSize") || "normal";
    root.dataset.details = get("details") || "show";
    const toggle = document.getElementById("theme");
    if (toggle) {
      toggle.title = night ? "切换到浅色" : "切换到深色";
      toggle.setAttribute("aria-label",toggle.title);
      toggle.querySelector("path").setAttribute("d", night ? "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l2 2m12 12 2 2M4 20l2-2M18 6l2-2" : "M20 14A9 9 0 0 1 10 4a9 9 0 1 0 10 10Z");
    }
    const send = document.getElementById("btn-send");
    if (send) send.title = get("sendKey")==="mod"?"发送 (⌘ / Ctrl + Enter)":"发送 (Enter)";
  };
  apply();
  dark.addEventListener("change",apply);
  addEventListener("storage",apply);
})();

// Keep the outgoing surface inert and outside the active dialog tree.
const reducedPiMotion = matchMedia("(prefers-reduced-motion: reduce)");
window.piExit = el => {
  if (!el?.isConnected || !el.animate || reducedPiMotion.matches || document.documentElement.dataset.motion==="off") {
    el?.remove(); return;
  }
  el.inert=true;
  el.setAttribute("aria-hidden","true");
  if(el.classList.contains("modal-overlay")){
    el.querySelectorAll("[id]").forEach(n=>n.removeAttribute("id"));
    document.body.append(el);
  }
  const style=getComputedStyle(el);
  const leave=el.animate([{opacity:style.opacity},{opacity:0}],{
    duration:parseFloat(style.getPropertyValue("--fast")),easing:style.getPropertyValue("--ease"),fill:"forwards"
  });
  leave.finished.then(()=>el.remove(),()=>el.remove());
};
