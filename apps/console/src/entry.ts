if (location.pathname === '/') {
  document.title = 'ReconPlus · Follow the last paisa'
  void import('./story')
} else {
  void import('./main')
}
