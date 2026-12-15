(() => {
  const { events, version } = document.currentScript.dataset;
  window.addEventListener('pageshow', () => {
    const stream = new EventSource(events);
    // An edit can land while the page loads or while the browser is reconnecting.
    stream.onmessage = ({ data }) => {
      if (data === version) return;
      stream.close();
      location.reload();
    };
    window.addEventListener('pagehide', () => stream.close(), { once: true });
  });
})();
