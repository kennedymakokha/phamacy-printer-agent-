
import { pathToFileURL } from "node:url";
import http from "node:http";
import { randomBytes } from "node:crypto";

import {
  buildReceipt,
  buildPurchaseReceipt,
  buildPrescriptionReceipt,
} from "./receipts/receipt.js";

import {
  savePaperProfile,
  getPrinterConfig,
} from "./printer/config.js";

import {
  printBuffer,
  listPrinters,
  configurePrinter,
  listBluetoothDevices,
  configureBluetoothPrinter,
  getPrinterStatus,
} from "./printer/print.js";

// --------------------------------------------------
// SERVER CONFIGURATION
// --------------------------------------------------

const PORT = Number(process.env.PRINTER_PORT || 3333);
const HOST = "127.0.0.1";


const ALLOWED_ORIGINS = (
  process.env.PRINTER_ALLOWED_ORIGINS ||
  process.env.PRINTER_ALLOWED_ORIGIN ||
  [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "https://pharmacy.mtandao.app",
  ].join(",")
)
  .split(",")
  .map((origin) => origin.trim().replace(/\/$/, ""))

  .filter(Boolean);

// Temporary browser sessions.
const browserSessions = new Map();
const pairingAttempts = new Map();
const SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;
const PAIRING_WINDOW_MS = 60 * 1000;
const MAX_PAIRING_ATTEMPTS = 20;

// --------------------------------------------------
// RESPONSE HELPERS
// --------------------------------------------------

function sendJson(res, status, data) {
  if (res.writableEnded) return;

  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });

  res.end(JSON.stringify(data));
}

// --------------------------------------------------
// CORS
// --------------------------------------------------

function handleCors(req, res) {
  const origin = req.headers.origin;

  if (origin) {
    const normalizedOrigin = origin.replace(/\/$/, "");

    if (!ALLOWED_ORIGINS.includes(normalizedOrigin)) {
      sendJson(res, 403, {
        success: false,
        message: "Origin not allowed",
      });

      return false;
    }

    res.setHeader(
      "Access-Control-Allow-Origin",
      normalizedOrigin
    );

    res.setHeader("Vary", "Origin");
  }

  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );

  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, x-printer-token"
  );

  res.setHeader(
    "Access-Control-Max-Age",
    "86400"
  );

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();

    return false;
  }

  return true;
}

// --------------------------------------------------
// REQUEST BODY
// --------------------------------------------------

function readJson(req, maxBytes = 100_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on("data", (chunk) => {
      size += chunk.length;

      if (size > maxBytes) {
        reject(new Error("RECEIPT_TOO_LARGE"));
        req.destroy();
        return;
      }

      chunks.push(chunk);
    });

    req.on("end", () => {
      try {
        const body = Buffer.concat(chunks).toString("utf8");

        if (!body.trim()) {
          reject(new Error("INVALID_JSON"));
          return;
        }

        resolve(JSON.parse(body));
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });

    req.on("error", reject);
  });
}

// --------------------------------------------------
// AUTHENTICATION
// --------------------------------------------------

function requireToken(req, res) {
  const requestToken = req.headers["x-printer-token"];

  // Preserve permanent-token authentication for local administration.
  const expectedToken = process.env.PRINTER_TOKEN || "";

  if (expectedToken && requestToken && requestToken === expectedToken) {
    return true;
  }

  // Temporary browser sessions must be valid and match their approved origin.
  const session = requestToken
    ? browserSessions.get(requestToken)
    : null;

  if (session) {
    if (Date.now() >= session.expiresAt) {
      browserSessions.delete(requestToken);
    } else if (req.headers.origin === session.origin) {
      return true;
    }
  }

  sendJson(res, 401, {
    success: false,
    message: "Printer session is invalid or expired. Reconnect the printer.",
  });

  return false;
}

// --------------------------------------------------
// ROUTES
// --------------------------------------------------

export function startServer() {
  const server = http.createServer(async (req, res) => {
    if (!handleCors(req, res)) return;

    try {
      const pathname = new URL(
        req.url,
        `http://${HOST}:${PORT}`
      ).pathname;

      // ----------------------------------------------
      // ----------------------------------------------
      // AUTOMATIC BROWSER PAIRING
      if (req.method === "GET" && pathname === "/api/pair") {
        const origin = req.headers.origin;

        if (!origin || !ALLOWED_ORIGINS.includes(origin)) {
          return sendJson(res, 403, {
            success: false,
            message: "This website is not approved to pair with the printer.",
          });
        }

        const now = Date.now();
        const attempts = (pairingAttempts.get(origin) || [])
          .filter((time) => now - time < PAIRING_WINDOW_MS);

        if (attempts.length >= MAX_PAIRING_ATTEMPTS) {
          pairingAttempts.set(origin, attempts);
          return sendJson(res, 429, {
            success: false,
            message: "Too many pairing requests. Please try again shortly.",
          });
        }

        attempts.push(now);
        pairingAttempts.set(origin, attempts);

        for (const [key, session] of browserSessions) {
          if (now >= session.expiresAt) {
            browserSessions.delete(key);
          }
        }

        const sessionToken = randomBytes(32).toString("hex");
        const expiresAt = now + SESSION_LIFETIME_MS;

        browserSessions.set(sessionToken, { origin, expiresAt });

        return sendJson(res, 200, {
          success: true,
          token: sessionToken,
          expiresAt,
          message: "Browser paired successfully",
        });
      }

      // VERIFY PRINTER TOKEN
      // ----------------------------------------------

      if (
        req.method === "GET" &&
        pathname === "/api/auth/check"
      ) {
        if (!requireToken(req, res)) return;

        return sendJson(res, 200, {
          success: true,
          authenticated: true,
          message: "Printer connection authenticated",
        });
      }

      // ----------------------------------------------
      // GET PRINTER STATUS
      // ----------------------------------------------

      if (
        req.method === "GET" &&
        pathname === "/api/status"
      ) {
        const status = await getPrinterStatus();

        return sendJson(res, 200, {
          success: true,
          application: "Pharmacy Printer Agent",
          ...status,
        });
      }

      // ----------------------------------------------
      // GET USB PRINTERS
      // ----------------------------------------------

      if (
        req.method === "GET" &&
        pathname === "/api/printers"
      ) {
        const printers = await listPrinters();

        return sendJson(res, 200, {
          success: true,
          printers,
        });
      }

      // ----------------------------------------------
      // GET BLUETOOTH DEVICES
      // ----------------------------------------------

      if (
        req.method === "GET" &&
        pathname === "/api/bluetooth/devices"
      ) {
        const devices = await listBluetoothDevices();

        return sendJson(res, 200, {
          success: true,
          devices,
        });
      }

      // ----------------------------------------------
      // CONFIGURE PRINTER
      // ----------------------------------------------

      if (
        req.method === "POST" &&
        pathname === "/api/configure"
      ) {
        if (!requireToken(req, res)) return;

        const body = await readJson(req, 10_000);

        const connectionType = body.connectionType || "usb";

        // USB
        if (connectionType === "usb") {
          if (!body.printerName) {
            return sendJson(res, 400, {
              success: false,
              message: "Printer name is required",
            });
          }

          if (body.paperProfile !== undefined) {
            await savePaperProfile(body.paperProfile);
          }

          const config = await configurePrinter(
            body.printerName
          );

          return sendJson(res, 200, {
            success: true,
            message: "USB printer configured successfully",
            connectionType: "usb",
            printer: config.printerName,
          });
        }

        // BLUETOOTH
        if (connectionType === "bluetooth") {
          if (!body.bluetoothAddress) {
            return sendJson(res, 400, {
              success: false,
              message: "Bluetooth MAC address is required",
            });
          }

          if (body.paperProfile !== undefined) {
            await savePaperProfile(body.paperProfile);
          }

          const config = await configureBluetoothPrinter({
            bluetoothName: body.bluetoothName,
            bluetoothAddress: body.bluetoothAddress,
            bluetoothChannel: body.bluetoothChannel || 1,
            bluetoothDevicePath:
              body.bluetoothDevicePath || "/dev/rfcomm0",
          });

          return sendJson(res, 200, {
            success: true,
            message: "Bluetooth printer configured successfully",
            connectionType: "bluetooth",
            printer: config.bluetoothName,
            bluetoothAddress: config.bluetoothAddress,
            bluetoothChannel: config.bluetoothChannel,
            bluetoothDevicePath: config.bluetoothDevicePath,
          });
        }

        return sendJson(res, 400, {
          success: false,
          message: "Unsupported printer connection type",
        });
      }

      // ----------------------------------------------
      // PRINT RECEIPT
      // ----------------------------------------------

      if (
        req.method === "POST" &&
        pathname === "/api/print"
      ) {
        if (!requireToken(req, res)) return;

        const receipt = await readJson(req);

        if (
          !receipt ||
          typeof receipt !== "object" ||
          Array.isArray(receipt)
        ) {
          return sendJson(res, 400, {
            success: false,
            message: "Invalid print document data.",
          });
        }

        const type = receipt.type || "sale";

        const config = await getPrinterConfig();

        const document = {
          ...receipt,
          paperProfile: config.paperProfile || "58mm",
          paperColumns: config.paperColumns || 32,
        };

        let buffer;
        let documentName;

        if (type === "sale") {
          if (!receipt.sale || !Array.isArray(receipt.items)) {
            return sendJson(res, 400, {
              success: false,
              message: "Sales printing requires sale and items.",
            });
          }

          if (receipt.items.length === 0) {
            return sendJson(res, 400, {
              success: false,
              message: "Receipt has no items.",
            });
          }

          buffer = buildReceipt(document);
          documentName = "Sales receipt";
        } else if (type === "purchase") {
          if (!receipt.purchase || typeof receipt.purchase !== "object") {
            return sendJson(res, 400, {
              success: false,
              message: "Purchase printing requires purchase data.",
            });
          }

          buffer = buildPurchaseReceipt(document);
          documentName = "Purchase document";
        } else if (type === "prescription") {
          if (
            !receipt.prescription ||
            typeof receipt.prescription !== "object"
          ) {
            return sendJson(res, 400, {
              success: false,
              message: "Prescription printing requires prescription data.",
            });
          }

          buffer = buildPrescriptionReceipt(document);
          documentName = "Prescription";
        } else {
          return sendJson(res, 400, {
            success: false,
            message: "Unsupported document type.",
          });
        }

        if (!Buffer.isBuffer(buffer)) {
          throw new Error(
            "Document formatter did not return a valid Buffer"
          );
        }

        await printBuffer(buffer);

        return sendJson(res, 200, {
          success: true,
          message: `${documentName} sent to printer.`,
        });
      }

      // ----------------------------------------------
      // NOT FOUND
      // ----------------------------------------------

      return sendJson(res, 404, {
        success: false,
        message: "Endpoint not found",
      });

    } catch (error) {
      console.error("Printer agent error:", error);

      if (res.writableEnded) return;

      if (error.message === "RECEIPT_TOO_LARGE") {
        return sendJson(res, 413, {
          success: false,
          message: "Request is too large",
        });
      }

      if (error.message === "INVALID_JSON") {
        return sendJson(res, 400, {
          success: false,
          message: "Invalid JSON data",
        });
      }

      return sendJson(res, 500, {
        success: false,
        message:
          error.message || "Printer operation failed",
      });
    }
  });

  server.on("error", (error) => {
    console.error("Printer server error:", error);
  });

  server.listen(PORT, HOST, () => {
    console.log("--------------------------------------");
    console.log("Pharmacy Printer Agent");
    console.log("--------------------------------------");
    console.log(`Address: http://${HOST}:${PORT}`);
    console.log(`Port: ${PORT}`);
    console.log(`Platform: ${process.platform}`);
    console.log("Allowed origins:");

    ALLOWED_ORIGINS.forEach((origin) => {
      console.log(` - ${origin}`);
    });

    console.log("--------------------------------------");
  });

  return server;
}

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  startServer();
}
