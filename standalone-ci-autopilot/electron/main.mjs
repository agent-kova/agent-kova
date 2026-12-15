import fsSync from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { app, BrowserWindow, Menu, shell, Tray } = require('electron');
import { APP_DIR, daemonManager, log } from '../autopilot-core.mjs';
import { startDesktopServer, mobileBridge } from '../desktop-server.mjs';

let mainWindow = null;
let tray = null;
let backendServer = null;
let appUrl = '';
let isQuitting = false;

app.setAppUserModelId('com.b4igo.ciautopilot');

function resolveIcon(ext) {
  const p = path.join(APP_DIR, 'assets', `icon.${ext}`);
  return fsSync.existsSync(p) ? p : undefined;
}

function createWindow() {
  const iconPath =
    process.platform === 'win32'
      ? resolveIcon('ico') || resolveIcon('png')
      : resolveIcon('png');

  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 700,
    title: 'CI Autopilot — Multi-Repo Coordinator',
    backgroundColor: '#0b0f19',
    icon: iconPath,
    autoHideMenuBar: true,
    show: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadURL(appUrl);

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting && tray) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });
}

function createTray() {
  const trayIcon = resolveIcon('png') || resolveIcon('ico');
  if (!trayIcon) return;
  tray = new Tray(trayIcon);
  tray.setToolTip('CI Autopilot — Multi-Repo Coordinator');

  const rebuildMenu = () => {
    const running = daemonManager.getState().running;
    const menu = Menu.buildFromTemplate([
      {
        label: 'Open CI Autopilot',
        click: () => {
          mainWindow?.show();
          mainWindow?.focus();
        },
      },
      {
        label: running ? 'Stop 24/7 Daemon' : 'Start 24/7 Daemon',
        click: () => {
          if (daemonManager.getState().running) daemonManager.stop();
          else daemonManager.start();
          rebuildMenu();
        },
      },
      { type: 'separator' },
      {
        label: 'Quit CI Autopilot',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray?.setContextMenu(menu);
  };

  rebuildMenu();
  tray.on('double-click', () => {
    mainWindow?.show();
    mainWindow?.focus();
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (!mainWindow.isVisible()) mainWindow.show();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      app.focus({ steal: true });
    }
  });

  app.whenReady().then(async () => {
    try {
      const started = await startDesktopServer({ openBrowser: false });
      backendServer = started.server;
      appUrl = started.url;
      if (process.env.CI_MOBILE_AUTOSTART !== 'false') {
        mobileBridge.start().catch((err) =>
          log('WARN', `Android Mobile Bridge auto-start skipped: ${err instanceof Error ? err.message : String(err)}`),
        );
      }
      createTray();
      createWindow();
    } catch (err) {
      log('FATAL', err instanceof Error ? err.message : String(err));
      app.quit();
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
    daemonManager.stop();
    mobileBridge.stop().catch(() => {});
    backendServer?.close();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && isQuitting) {
      app.quit();
    }
  });
}
