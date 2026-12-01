// Lets the web app know it runs inside the desktop app (e.g. to hide
// "Download app" prompts) and sync the unread message badge count to the
// macOS Dock / Windows Taskbar icon.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('aibotflowDesktop', {
  platform: process.platform,
  setUnreadCount: (count, badgePngDataUrl) => {
    const safeCount =
      typeof count === 'number' && Number.isFinite(count) && count > 0
        ? Math.floor(count)
        : 0
    ipcRenderer.send('unread-count', {
      count: safeCount,
      badgePngDataUrl:
        typeof badgePngDataUrl === 'string' && badgePngDataUrl.startsWith('data:image/png;base64,')
          ? badgePngDataUrl
          : null,
    })
  },
})
