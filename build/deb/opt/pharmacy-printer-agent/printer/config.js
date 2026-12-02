
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const CONFIG_PATH =
  process.env.PRINTER_CONFIG_PATH ||
  path.join(
    homedir(),
    ".pharmacy-printer-agent",
    "config.json"
  );

const DEFAULT_CONFIG = {
  connectionType: "usb",

  // Paper profile is independent of printer connection.
  paperProfile: "58mm",
  paperColumns: 32,

  // USB configuration
  printerName: process.env.PRINTER_QUEUE || "",

  // Bluetooth configuration
  bluetoothName: "",
  bluetoothAddress: "",
  bluetoothChannel: 1,
  bluetoothDevicePath: "/dev/rfcomm0",
};

const PAPER_PROFILES = {
  "58mm": 32,
  "80mm": 48,
  "100mm": 64,
};

async function persistConfig(config) {
  await mkdir(path.dirname(CONFIG_PATH), {
    recursive: true,
  });

  await writeFile(
    CONFIG_PATH,
    JSON.stringify(config, null, 2),
    "utf8"
  );

  return config;
}

export async function getPrinterConfig() {
  try {
    const contents = await readFile(CONFIG_PATH, "utf8");
    const saved = JSON.parse(contents);

    return {
      ...DEFAULT_CONFIG,
      ...saved,

      // Keep old configurations working.
      connectionType: saved.connectionType || "usb",

      // Old installations default safely to the 58mm layout.
      paperProfile: PAPER_PROFILES[saved.paperProfile]
        ? saved.paperProfile
        : "58mm",

      paperColumns: PAPER_PROFILES[saved.paperProfile]
        ? PAPER_PROFILES[saved.paperProfile]
        : 32,
    };
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error(
        "Could not read printer configuration:",
        error
      );
    }

    return { ...DEFAULT_CONFIG };
  }
}

/**
 * Configure USB printer.
 */
export async function savePrinterConfig(printerName) {
  const name = String(printerName || "").trim();

  if (!name) {
    throw new Error("A printer must be selected");
  }

  const config = {
    ...(await getPrinterConfig()),
    connectionType: "usb",
    printerName: name,
  };

  return persistConfig(config);
}

/**
 * Configure Bluetooth printer.
 */
export async function saveBluetoothConfig({
  bluetoothName,
  bluetoothAddress,
  bluetoothChannel = 1,
  bluetoothDevicePath = "/dev/rfcomm0",
}) {
  const name = String(bluetoothName || "").trim();
  const address = String(bluetoothAddress || "")
    .trim()
    .toUpperCase();

  const channel = Number(bluetoothChannel);
  const devicePath = String(bluetoothDevicePath || "").trim();

  if (!address) {
    throw new Error("Bluetooth MAC address is required");
  }

  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(address)) {
    throw new Error("Invalid Bluetooth MAC address");
  }

  if (!Number.isInteger(channel) || channel < 1 || channel > 30) {
    throw new Error("Invalid Bluetooth RFCOMM channel");
  }

  if (!devicePath.startsWith("/dev/")) {
    throw new Error("Invalid Bluetooth device path");
  }

  const config = {
    ...(await getPrinterConfig()),

    connectionType: "bluetooth",

    bluetoothName: name || address,
    bluetoothAddress: address,
    bluetoothChannel: channel,
    bluetoothDevicePath: devicePath,
  };

  return persistConfig(config);
}

/**
 * Clear printer configuration.
 */
export async function clearPrinterConfig() {
  const config = {
    ...DEFAULT_CONFIG,
    printerName: "",
    connectionType: "usb",
  };

  return persistConfig(config);
}


/**
 * Configure receipt paper width independently of USB/Bluetooth.
 */
export async function savePaperProfile(paperProfile) {
  const profile = String(paperProfile || "").trim();
  const columns = PAPER_PROFILES[profile];

  if (!columns) {
    throw new Error("Unsupported paper profile. Use 58mm, 80mm or 100mm.");
  }

  const config = {
    ...(await getPrinterConfig()),
    paperProfile: profile,
    paperColumns: columns,
  };

  return persistConfig(config);
}
