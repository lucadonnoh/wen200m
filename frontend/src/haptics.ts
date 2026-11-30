// A short haptic "click", one per notch of the thumbwheel.
//
// - Android and most browsers: the Vibration API.
// - iPhone: Safari has no Vibration API, but since iOS 18 it plays the system haptic when a
//   switch-style checkbox (<input type="checkbox" switch>) is toggled, so we toggle a hidden one.
//   Older iOS versions simply stay silent.

const MIN_GAP_MS = 35; // fast spins still read as separate clicks, not a buzz
let last = 0;
let iosLabel: HTMLLabelElement | null = null;

function iosSwitch(): HTMLLabelElement {
  if (iosLabel) return iosLabel;
  const label = document.createElement("label");
  label.setAttribute("aria-hidden", "true");
  label.style.cssText = "position:fixed;left:-200px;top:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.setAttribute("switch", "");
  input.tabIndex = -1;
  label.appendChild(input);
  document.body.appendChild(label);
  return (iosLabel = label);
}

export function click() {
  const now = performance.now();
  if (now - last < MIN_GAP_MS) return;
  last = now;
  if ("vibrate" in navigator) {
    navigator.vibrate(8);
    return;
  }
  const keep = document.activeElement as HTMLElement | null; // don't let the hidden switch steal focus
  iosSwitch().click();
  keep?.focus?.({ preventScroll: true });
}
