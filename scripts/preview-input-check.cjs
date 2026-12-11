/* Run after starting Vite at base client port + PORT_OFFSET. Uses an isolated
 * Electron window and inert fixture; never attaches to a user's draft. */
const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 1100, height: 850,
    webPreferences: { webviewTag: true, backgroundThrottling: false } });
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'webview') contents.setWindowOpenHandler(() => {
      process.stdout.write('CHECK popup requested through native activation\n');
      return { action: 'deny' };
    });
  });
  window.webContents.on('console-message', (event) => {
    const { message } = event;
    if (message.startsWith('CHECK ')) process.stdout.write(message + '\n');
  });
  window.loadURL(`http://localhost:${4502 + Number(process.env.PORT_OFFSET || 0)}/fixtures/preview-input-host.html`);
});
app.on('window-all-closed', () => app.quit());
