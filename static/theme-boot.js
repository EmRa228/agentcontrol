(function () {
  try {
    var saved = localStorage.getItem('agentcontrol_theme');
    document.documentElement.dataset.theme = ['dark', 'light', 'nord'].indexOf(saved) >= 0 ? saved : 'light';
  } catch (_) {
    document.documentElement.dataset.theme = 'light';
  }
})();
