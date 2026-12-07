/* Runs in the feed's own world, before its scripts (the autoplay patch has to
 * beat the page's own media handling, which is why it is a preload and not an
 * injected script). */
(() => {
  try { (window as any).__piShortsPreload = true; } catch { /* not ours to write */ }
  try {
    // apply() supplies the media element as this, so detaching the method is safe.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args: any[]) {
      this.muted = true;
      this.setAttribute('playsinline', '');
      return (origPlay as any).apply(this, args).catch(() => {});
    };
  } catch { /* no media elements yet */ }
})();
