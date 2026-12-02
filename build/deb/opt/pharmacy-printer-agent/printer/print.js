
import { spawn } from "node:child_process";
import {
  mkdtemp,
  writeFile,
  rm,
  open,
  access,
  constants,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  getPrinterConfig,
  savePrinterConfig,
  saveBluetoothConfig,
} from "./config.js";

// --------------------------------------------------
// COMMAND RUNNER
// --------------------------------------------------

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", reject);

    child.on("close", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(
          new Error(
            stderr.trim() || `${command} exited with code ${code}`
          )
        );
      }
    });
  });
}

// --------------------------------------------------
// WINDOWS PRINTER DISCOVERY
// --------------------------------------------------

async function listWindowsPrinters() {
  const script = `
$ErrorActionPreference = "Stop"
$printers = @(Get-Printer | Select-Object Name, Default)
ConvertTo-Json -InputObject $printers -Compress
`;

  const output = await run("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    script,
  ]);

  if (!output) return [];

  const parsed = JSON.parse(output);
  const printers = Array.isArray(parsed) ? parsed : [parsed];

  return printers.map((printer) => ({
    name: printer.Name,
    isDefault: Boolean(printer.Default),
  }));
}

// --------------------------------------------------
// LINUX / MACOS CUPS DISCOVERY
// --------------------------------------------------

async function listCupsPrinters() {
  const output = await run("lpstat", ["-p"]);
  const defaultOutput = await run("lpstat", ["-d"]).catch(() => "");

  const defaultMatch = defaultOutput.match(
    /system default destination:\s*(.+)$/i
  );

  const defaultName = defaultMatch?.[1]?.trim() || "";

  return output
    .split(/\r?\n/)
    .map((line) => {
      const match = line.match(
        /^printer\s+(.+?)\s+(?:is|disabled)/i
      );

      if (!match) return null;

      const name = match[1].trim();

      return {
        name,
        isDefault: name === defaultName,
      };
    })
    .filter(Boolean);
}

// --------------------------------------------------
// USB PRINTER DISCOVERY
// --------------------------------------------------

export async function listPrinters() {
  if (process.platform === "win32") {
    return listWindowsPrinters();
  }

  if (
    process.platform === "darwin" ||
    process.platform === "linux"
  ) {
    return listCupsPrinters();
  }

  throw new Error(
    `Unsupported operating system: ${process.platform}`
  );
}

// --------------------------------------------------
// USB PRINTER CONFIGURATION
// --------------------------------------------------

export async function configurePrinter(printerName) {
  const printers = await listPrinters();

  const selected = printers.find(
    (printer) =>
      printer.name === String(printerName).trim()
  );

  if (!selected) {
    throw new Error(
      "The selected printer is not installed or available"
    );
  }

  return savePrinterConfig(selected.name);
}

// --------------------------------------------------
// BLUETOOTH DEVICE DISCOVERY (LINUX)
// --------------------------------------------------

export async function listBluetoothDevices() {
  if (process.platform !== "linux") {
    throw new Error(
      "Bluetooth device discovery is currently supported on Linux only"
    );
  }

  const output = await run("bluetoothctl", ["devices"]);

  return output
    .split(/\r?\n/)
    .map((line) => {
      const match = line.match(
        /^Device\s+([0-9A-Fa-f:]{17})\s+(.+)$/
      );

      if (!match) return null;

      return {
        address: match[1].toUpperCase(),
        name: match[2].trim(),
        type: "bluetooth",
      };
    })
    .filter(Boolean);
}

// --------------------------------------------------
// BLUETOOTH PRINTER CONFIGURATION
// --------------------------------------------------

export async function configureBluetoothPrinter({
  bluetoothName,
  bluetoothAddress,
  bluetoothChannel = 1,
  bluetoothDevicePath = "/dev/rfcomm0",
}) {
  if (process.platform !== "linux") {
    throw new Error(
      "Bluetooth RFCOMM printing is currently supported on Linux only"
    );
  }

  return saveBluetoothConfig({
    bluetoothName,
    bluetoothAddress,
    bluetoothChannel,
    bluetoothDevicePath,
  });
}

// --------------------------------------------------
// USB PRINTING: LINUX / MACOS
// --------------------------------------------------

async function printWithCups(buffer, printerName) {
  await new Promise((resolve, reject) => {
    const printer = spawn("lp", [
      "-d",
      printerName,
      "-o",
      "raw",
    ]);

    let stderr = "";
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    printer.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    printer.on("error", fail);

    printer.on("close", (code) => {
      if (settled) return;
      settled = true;

      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            stderr.trim() ||
            `Printer exited with code ${code}`
          )
        );
      }
    });

    printer.stdin.on("error", fail);
    printer.stdin.end(buffer);
  });
}

// --------------------------------------------------
// USB PRINTING: WINDOWS
// --------------------------------------------------

async function printWithWindows(buffer, printerName) {
  const directory = await mkdtemp(
    path.join(tmpdir(), "pharmacy-printer-")
  );

  const filePath = path.join(directory, "receipt.bin");

  try {
    await writeFile(filePath, buffer);

    const escapedPrinter = printerName.replace(/'/g, "''");
    const escapedFile = filePath.replace(/'/g, "''");

    const script = `
$ErrorActionPreference = "Stop"

$printerName = '${escapedPrinter}'
$filePath = '${escapedFile}'

Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;

public class RawPrinter
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public class DOC_INFO_1
    {
        public string pDocName;
        public string pOutputFile;
        public string pDataType;
    }

    [DllImport("winspool.drv", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool OpenPrinter(string name, out IntPtr handle, IntPtr defaults);

    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool ClosePrinter(IntPtr handle);

    [DllImport("winspool.drv", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern int StartDocPrinter(IntPtr handle, int level, [In] DOC_INFO_1 info);

    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool EndDocPrinter(IntPtr handle);

    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool StartPagePrinter(IntPtr handle);

    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool EndPagePrinter(IntPtr handle);

    [DllImport("winspool.drv", SetLastError = true)]
    public static extern bool WritePrinter(IntPtr handle, IntPtr bytes, int count, out int written);

    public static void Send(string printerName, string filePath)
    {
        IntPtr handle;

        if (!OpenPrinter(printerName, out handle, IntPtr.Zero))
            throw new Exception("Could not open printer: " + printerName);

        try
        {
            DOC_INFO_1 info = new DOC_INFO_1();
            info.pDocName = "Pharmacy Receipt";
            info.pDataType = "RAW";

            if (StartDocPrinter(handle, 1, info) == 0)
                throw new Exception("Could not start printer job.");

            try
            {
                if (!StartPagePrinter(handle))
                    throw new Exception("Could not start printer page.");

                byte[] data = File.ReadAllBytes(filePath);
                GCHandle pinned = GCHandle.Alloc(data, GCHandleType.Pinned);

                try
                {
                    int written;

                    if (!WritePrinter(handle, pinned.AddrOfPinnedObject(), data.Length, out written)
                        || written != data.Length)
                        throw new Exception("Could not write all receipt bytes.");
                }
                finally
                {
                    pinned.Free();
                    EndPagePrinter(handle);
                }
            }
            finally
            {
                EndDocPrinter(handle);
            }
        }
        finally
        {
            ClosePrinter(handle);
        }
    }
}
"@

[RawPrinter]::Send($printerName, $filePath)
`;

    await run("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      script,
    ]);
  } finally {
    await rm(directory, {
      recursive: true,
      force: true,
    });
  }
}

// --------------------------------------------------
// BLUETOOTH PRINTING: LINUX RFCOMM
// --------------------------------------------------

async function printWithBluetooth(buffer, config) {
  if (process.platform !== "linux") {
    throw new Error(
      "Bluetooth RFCOMM printing is currently supported on Linux only"
    );
  }

  const devicePath =
    config.bluetoothDevicePath || "/dev/rfcomm0";

  let file;

  try {
    // Opening the RFCOMM device initiates the Bluetooth connection.
    file = await open(devicePath, "w");

    // Send the same ESC/POS buffer used by USB printing.
    await file.writeFile(buffer);

  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(
        `Bluetooth device ${devicePath} does not exist. ` +
        "Bind the printer using rfcomm before printing."
      );
    }

    if (
      error.code === "EACCES" ||
      error.code === "EPERM"
    ) {
      throw new Error(
        `Permission denied accessing ${devicePath}. ` +
        "Add your user to the dialout group and log out and back in."
      );
    }

    if (
      error.code === "EIO" ||
      error.code === "ENODEV"
    ) {
      throw new Error(
        "Bluetooth printer is unavailable or disconnected. " +
        "Check that the printer is powered on and RFCOMM is bound."
      );
    }

    throw new Error(
      `Bluetooth printing failed: ${error.message}`
    );

  } finally {
    if (file) {
      await file.close().catch(() => {});
    }
  }
}

// --------------------------------------------------
// MAIN PRINT FUNCTION
// --------------------------------------------------

export async function printBuffer(buffer) {
  const config = await getPrinterConfig();

  if (!Buffer.isBuffer(buffer)) {
    throw new Error(
      "Invalid receipt data. Expected a Buffer."
    );
  }

  if (config.connectionType === "bluetooth") {
    if (!config.bluetoothAddress) {
      throw new Error(
        "No Bluetooth printer configured."
      );
    }

    return printWithBluetooth(buffer, config);
  }

  const printerName = config.printerName;

  if (!printerName) {
    throw new Error(
      "No USB printer selected. Configure a printer first."
    );
  }

  if (process.platform === "win32") {
    return printWithWindows(buffer, printerName);
  }

  if (
    process.platform === "darwin" ||
    process.platform === "linux"
  ) {
    return printWithCups(buffer, printerName);
  }

  throw new Error(
    `Unsupported operating system: ${process.platform}`
  );
}

// --------------------------------------------------
// PRINTER STATUS
// --------------------------------------------------

export async function getPrinterStatus() {
  const config = await getPrinterConfig();

  if (config.connectionType === "bluetooth") {
    const devicePath =
      config.bluetoothDevicePath || "/dev/rfcomm0";

    let deviceAvailable = false;
    let permissionGranted = false;

    try {
      await access(devicePath, constants.F_OK);
      deviceAvailable = true;

      await access(
        devicePath,
        constants.R_OK | constants.W_OK
      );

      permissionGranted = true;
    } catch {
      // Device may not be bound or user may lack permissions.
    }

    return {
      printer: config.bluetoothName || config.bluetoothAddress,
      configured: Boolean(config.bluetoothAddress),
      connection: "Bluetooth RFCOMM",
      connectionType: "bluetooth",
      bluetoothAddress: config.bluetoothAddress,
      bluetoothChannel: config.bluetoothChannel,
      bluetoothDevicePath: devicePath,
      paperProfile: config.paperProfile || "58mm",
      paperColumns: config.paperColumns || 32,
      deviceAvailable,
      permissionGranted,
      platform: process.platform,
    };
  }

  return {
    printer: config.printerName || null,
    configured: Boolean(config.printerName),
    connection:
      process.platform === "win32"
        ? "Windows printer spooler"
        : "CUPS",
    connectionType: "usb",
    paperProfile: config.paperProfile || "58mm",
    paperColumns: config.paperColumns || 32,
    platform: process.platform,
  };
}
