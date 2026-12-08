
import {
  app,
  Tray,
  Menu,
  nativeImage,
  dialog,
  shell,
} from "electron";

import path from "node:path";
import { readFile } from "node:fs/promises";
import { startServer } from "./server.js";

let tray = null;
let server = null;

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {});

  app.whenReady().then(async () => {
    try {
      const userDataPath = app.getPath("userData");

      process.env.PRINTER_CONFIG_PATH = path.join(
        userDataPath,
        "config.json"
      );

      // Load the existing permanent printer token securely.
      // The token file is created during migration and is not logged.
      if (!process.env.PRINTER_TOKEN) {
        try {
          const savedToken = await readFile(
            path.join(userDataPath, "printer-token"),
            "utf8"
          );

          if (savedToken.trim()) {
            process.env.PRINTER_TOKEN = savedToken.trim();
          }
        } catch (error) {
          if (error.code !== "ENOENT") {
            throw error;
          }
        }
      }

      server = startServer();

      const icon = nativeImage.createFromDataURL(
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAAElFTkSuQmCC"
      );

      tray = new Tray(icon);
      tray.setToolTip("Pharmacy Printer Agent");

      tray.setContextMenu(
        Menu.buildFromTemplate([
          {
            label: "Pharmacy Printer Agent",
            enabled: false,
          },
          {
            label: "Open printer status",
            click: () =>
              shell.openExternal(
                "http://127.0.0.1:3333/api/status"
              ),
          },
          {
            label: "Open printer discovery",
            click: () =>
              shell.openExternal(
                "http://127.0.0.1:3333/api/printers"
              ),
          },
          { type: "separator" },
          {
            label: "Quit",
            click: () => app.quit(),
          },
        ])
      );

      if (process.platform === "darwin") {
        app.dock?.hide();
      }

      app.setLoginItemSettings({
        openAtLogin: true,
      });
    } catch (error) {
      console.error(error);

      dialog.showErrorBox(
        "Pharmacy Printer Agent",
        error.message || "Could not start printer service."
      );

      app.quit();
    }
  });

  app.on("before-quit", () => {
    if (server?.listening) {
      server.close();
    }
  });
}
