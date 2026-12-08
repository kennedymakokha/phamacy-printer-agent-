
const ESC = 0x1b;

function command(...bytes) {
  return Buffer.from(bytes);
}

function text(value = "") {
  return Buffer.from(String(value), "ascii");
}

function money(value, currency = "KSh") {
  return `${currency} ${Number(value || 0).toFixed(2)}`;
}

function clean(value) {
  return String(value ?? "")
    .replace(/[^\x20-\x7E]/g, "")
    .trim();
}

function getPaperColumns(receipt) {
  const columns = Number(receipt.paperColumns);

  if ([32, 48, 64].includes(columns)) {
    return columns;
  }

  const profile = receipt.paperProfile;

  if (profile === "80mm") return 48;
  if (profile === "100mm") return 64;

  return 32;
}

function line(char = "-", width = 32) {
  return char.repeat(width);
}

function wrap(value, width = 32) {
  const words = clean(value).split(/\s+/);
  const lines = [];
  let current = "";

  for (const word of words) {
    if (!word) continue;

    if (word.length > width) {
      if (current) lines.push(current);
      current = "";

      for (let i = 0; i < word.length; i += width) {
        lines.push(word.slice(i, i + width));
      }
      continue;
    }

    const next = current ? `${current} ${word}` : word;

    if (next.length > width) {
      if (current) lines.push(current);
      current = word;
    } else {
      current = next;
    }
  }

  if (current) lines.push(current);
  return lines;
}

function row(left, right, width = 32) {
  left = clean(left);
  right = clean(right);

  if (right.length >= width) {
    return right.slice(0, width);
  }

  const available = width - right.length - 1;
  return `${left.slice(0, available).padEnd(available)} ${right}`;
}

export function buildReceipt(receipt) {
  const pharmacy = receipt.pharmacy || {};
  const sale = receipt.sale || {};
  const items = Array.isArray(receipt.items) ? receipt.items : [];
  const width = getPaperColumns(receipt);

  const currency = pharmacy.currency === "KES"
    ? "KSh"
    : pharmacy.currency || "KSh";

  const chunks = [];

  chunks.push(command(ESC, 0x40));

  // Pharmacy heading
  chunks.push(command(ESC, 0x61, 0x01));
  chunks.push(command(ESC, 0x45, 0x01));
  chunks.push(text(clean(pharmacy.name || "PHARMACY") + "\n"));
  chunks.push(command(ESC, 0x45, 0x00));

  if (pharmacy.branding?.tagline) {
    for (const part of wrap(pharmacy.branding.tagline, width)) {
      chunks.push(text(part + "\n"));
    }
  }

  if (pharmacy.address) {
    for (const part of wrap(pharmacy.address, width)) {
      chunks.push(text(part + "\n"));
    }
  }

  if (pharmacy.phone_number) {
    chunks.push(text(`Tel: ${clean(pharmacy.phone_number)}\n`));
  }

  if (pharmacy.email) {
    for (const part of wrap(`Email: ${pharmacy.email}`, width)) {
      chunks.push(text(part + "\n"));
    }
  }

  if (pharmacy.registration_number) {
    for (const part of wrap(`Reg No: ${pharmacy.registration_number}`, width)) {
      chunks.push(text(part + "\n"));
    }
  }

  if (pharmacy.kra_pin) {
    chunks.push(text(`KRA PIN: ${clean(pharmacy.kra_pin)}\n`));
  }

  if (pharmacy.website) {
    for (const part of wrap(pharmacy.website, width)) {
      chunks.push(text(part + "\n"));
    }
  }

  chunks.push(command(ESC, 0x61, 0x00));
  chunks.push(text(line("-", width) + "\n"));

  // Sale details
  chunks.push(text(`Receipt: ${clean(sale.reference || "N/A")}\n`));

  const date = sale.createdAt ? new Date(sale.createdAt) : new Date();

  chunks.push(text(`Date: ${date.toLocaleString("en-KE")}\n`));
  chunks.push(text(`Customer: ${clean(sale.customerName || "Walk-in")}\n`));
  chunks.push(
    text(`Payment: ${clean(sale.paymentMethod || "N/A").toUpperCase()}\n`)
  );

  chunks.push(text(line("-", width) + "\n"));

  // Print item names, quantities and original unit prices.
  // Discounts are summarized once below rather than shown per item.
  let calculatedSubtotal = 0;
  let calculatedDiscount = 0;

  for (const item of items) {
    const name = clean(item.name || item.medicineName || "Item");
    const quantity = Number(item.quantity || 0);
    const price = Number(item.price ?? item.unitPrice ?? item.sellingPrice ?? 0);
    const finalUnitPrice = Number(item.finalUnitPrice ?? price);
    const discountAmount = Number(
      item.discountAmount ??
      Math.max(0, (price - finalUnitPrice) * quantity)
    );

    calculatedSubtotal += quantity * price;
    calculatedDiscount += discountAmount;

    for (const part of wrap(name, width)) {
      chunks.push(text(part + "\n"));
    }

    chunks.push(
      text(row(
        `${quantity} x ${money(price, currency)}`,
        money(quantity * price, currency),
        width
      ) + "\n")
    );
  }

  const totalAmount = Number(sale.totalAmount || 0);
  const totalDiscount = Number(
    sale.totalDiscount ?? calculatedDiscount
  );
  const subtotalBeforeDiscount = Number(
    sale.subtotalBeforeDiscount ??
    (totalAmount + totalDiscount || calculatedSubtotal)
  );

  chunks.push(text(line("-", width) + "\n"));

  // Consolidated totals.
  chunks.push(
    text(row("Subtotal", money(subtotalBeforeDiscount, currency), width) + "\n")
  );

  if (totalDiscount > 0) {
    chunks.push(
      text(row(
        "Total discount",
        `-${money(totalDiscount, currency)}`,
        width
      ) + "\n")
    );
  }

  chunks.push(command(ESC, 0x45, 0x01));
  chunks.push(text(row("TOTAL", money(totalAmount, currency), width) + "\n"));
  chunks.push(command(ESC, 0x45, 0x00));

  if (sale.amountPaid !== undefined) {
    chunks.push(text(row("Paid", money(sale.amountPaid, currency), width) + "\n"));
  }

  if (sale.changeAmount !== undefined) {
    chunks.push(text(row("Change", money(sale.changeAmount, currency), width) + "\n"));
  }

  if (sale.syncStatus === "PENDING" || sale.pendingSync === true) {
    chunks.push(text(line("=", width) + "\n"));
    chunks.push(command(ESC, 0x61, 0x01));
    chunks.push(command(ESC, 0x45, 0x01));
    chunks.push(text("PENDING SYNC\n"));
    chunks.push(command(ESC, 0x45, 0x00));
    chunks.push(text("NOT YET SYNCED TO SERVER\n"));
    chunks.push(command(ESC, 0x61, 0x00));
    chunks.push(text(line("=", width) + "\n"));
  }

  // Loyalty details: only show confirmed points after server sync.
  const isPendingSync =
    sale.syncStatus === "PENDING" || sale.pendingSync === true;

  if (isPendingSync) {
    if (sale.customer) {
      const pointsEarned = Number(sale.loyaltyPointsEarned || 0);
      const pointsBalance = Number(sale.customerPointsBalance || 0);

      chunks.push(text(row("Est. points earned", String(pointsEarned), width) + "\n"));
      chunks.push(text(row("Projected points", String(pointsBalance), width) + "\n"));
      chunks.push(text("ESTIMATED - CONFIRM AFTER SYNC\n"));
    } else {
      for (const part of wrap(
        "REGISTER AS A CUSTOMER TO EARN LOYALTY POINTS",
        width
      )) {
        chunks.push(text(part + "\n"));
      }
    }
  } else if (sale.customer) {
    const pointsEarned = Number(sale.loyaltyPointsEarned || 0);
    const pointsBalance = Number(sale.customerPointsBalance || 0);

    chunks.push(text(row("Points earned", String(pointsEarned), width) + "\n"));
    chunks.push(text(row("Total points", String(pointsBalance), width) + "\n"));
  } else {
    for (const part of wrap(
      "REGISTER AS A CUSTOMER TO EARN LOYALTY POINTS",
      width
    )) {
      chunks.push(text(part + "\n"));
    }
  }

  chunks.push(text(line("-", width) + "\n"));

  // Footer
  chunks.push(command(ESC, 0x61, 0x01));
  chunks.push(text("Thank you for shopping with us!\n"));
  chunks.push(text("Get well soon.\n\n\n"));

  // Feed paper; no cutter command
  chunks.push(command(ESC, 0x64, 0x04));

  return Buffer.concat(chunks);
}

// --------------------------------------------------
// SHARED DOCUMENT HELPERS
// --------------------------------------------------

function addDocumentHeader(chunks, pharmacy, width, title) {
  chunks.push(command(ESC, 0x40));
  chunks.push(command(ESC, 0x61, 0x01));
  chunks.push(command(ESC, 0x45, 0x01));
  chunks.push(text(clean(pharmacy.name || "PHARMACY") + "\n"));
  chunks.push(command(ESC, 0x45, 0x00));

  if (pharmacy.branding?.tagline) {
    for (const part of wrap(pharmacy.branding.tagline, width)) {
      chunks.push(text(part + "\n"));
    }
  }

  if (pharmacy.address) {
    for (const part of wrap(pharmacy.address, width)) {
      chunks.push(text(part + "\n"));
    }
  }

  if (pharmacy.phone_number) {
    for (const part of wrap(`Tel: ${pharmacy.phone_number}`, width)) {
      chunks.push(text(part + "\n"));
    }
  }

  if (pharmacy.email) {
    for (const part of wrap(`Email: ${pharmacy.email}`, width)) {
      chunks.push(text(part + "\n"));
    }
  }

  if (pharmacy.registration_number) {
    for (const part of wrap(`Reg No: ${pharmacy.registration_number}`, width)) {
      chunks.push(text(part + "\n"));
    }
  }

  if (pharmacy.kra_pin) {
    for (const part of wrap(`KRA PIN: ${pharmacy.kra_pin}`, width)) {
      chunks.push(text(part + "\n"));
    }
  }

  if (pharmacy.website) {
    for (const part of wrap(pharmacy.website, width)) {
      chunks.push(text(part + "\n"));
    }
  }

  chunks.push(command(ESC, 0x61, 0x00));
  chunks.push(text(line("-", width) + "\n"));

  chunks.push(command(ESC, 0x61, 0x01));
  chunks.push(command(ESC, 0x45, 0x01));
  chunks.push(text(clean(title) + "\n"));
  chunks.push(command(ESC, 0x45, 0x00));
  chunks.push(command(ESC, 0x61, 0x00));

  chunks.push(text(line("-", width) + "\n"));
}

function addDocumentField(chunks, label, value, width) {
  if (value === undefined || value === null || value === "") return;

  for (const part of wrap(`${label}: ${value}`, width)) {
    chunks.push(text(part + "\n"));
  }
}

function finishDocument(chunks) {
  chunks.push(text("\n"));
  chunks.push(command(ESC, 0x61, 0x01));
  chunks.push(text("Thank you.\n\n\n"));
  chunks.push(command(ESC, 0x64, 0x04));

  return Buffer.concat(chunks);
}

// --------------------------------------------------
// PURCHASE ORDER / GOODS RECEIVED NOTE
// --------------------------------------------------

export function buildPurchaseReceipt(receipt) {
  const pharmacy = receipt.pharmacy || {};
  const purchase = receipt.purchase || {};
  const width = getPaperColumns(receipt);

  const currency = pharmacy.currency === "KES"
    ? "KSh"
    : pharmacy.currency || "KSh";

  const received =
    String(purchase.status || "").toLowerCase() === "received";

  const title = received
    ? "GOODS RECEIVED NOTE"
    : "PURCHASE ORDER";

  const chunks = [];

  addDocumentHeader(chunks, pharmacy, width, title);

  const date = purchase.createdAt
    ? new Date(purchase.createdAt)
    : new Date();

  addDocumentField(
    chunks,
    "Order No",
    purchase.orderNumber || "N/A",
    width
  );

  addDocumentField(
    chunks,
    "Date",
    date.toLocaleString("en-KE"),
    width
  );

  addDocumentField(
    chunks,
    "Supplier",
    purchase.supplier || "N/A",
    width
  );

  chunks.push(text(line("-", width) + "\n"));

  chunks.push(command(ESC, 0x45, 0x01));
  chunks.push(text("ITEM DETAILS\n"));
  chunks.push(command(ESC, 0x45, 0x00));

  addDocumentField(
    chunks,
    "Medicine",
    purchase.medicineName || "N/A",
    width
  );

  addDocumentField(
    chunks,
    "Quantity",
    purchase.quantity,
    width
  );

  addDocumentField(
    chunks,
    "Unit Cost",
    purchase.unitCost !== undefined
      ? money(purchase.unitCost, currency)
      : undefined,
    width
  );

  chunks.push(text(line("-", width) + "\n"));

  chunks.push(command(ESC, 0x45, 0x01));
  chunks.push(text(
    row("TOTAL COST", money(purchase.totalCost, currency), width) + "\n"
  ));
  chunks.push(command(ESC, 0x45, 0x00));

  chunks.push(text(line("-", width) + "\n"));

  addDocumentField(
    chunks,
    "Status",
    received ? "RECEIVED" : "PENDING",
    width
  );

  if (purchase.receivedAt) {
    addDocumentField(
      chunks,
      "Received At",
      new Date(purchase.receivedAt).toLocaleString("en-KE"),
      width
    );
  }

  if (received) {
    chunks.push(text(line("-", width) + "\n"));
    chunks.push(command(ESC, 0x45, 0x01));
    chunks.push(text("DELIVERY ACKNOWLEDGEMENT\n"));
    chunks.push(command(ESC, 0x45, 0x00));

    addDocumentField(chunks, "Delivered By", "________________", width);
    addDocumentField(chunks, "Signature", "________________", width);
    addDocumentField(chunks, "Date", "________________", width);

    chunks.push(text("\n"));
  }

  return finishDocument(chunks);
}

// --------------------------------------------------
// PRESCRIPTION
// --------------------------------------------------

export function buildPrescriptionReceipt(receipt) {
  const pharmacy = receipt.pharmacy || {};
  const prescription = receipt.prescription || {};
  const width = getPaperColumns(receipt);
  const chunks = [];

  const frequencyMeanings = {
    OD: "Once daily",
    BD: "Twice daily",
    TID: "Three times daily",
    TDS: "Three times daily",
    QID: "Four times daily",
    PRN: "As needed",
    Mane: "In the morning",
    Nocte: "At night",
    STAT: "Immediately / once",
  };

  addDocumentHeader(chunks, pharmacy, width, "PRESCRIPTION");

  const date = prescription.createdAt
    ? new Date(prescription.createdAt)
    : new Date();

  addDocumentField(chunks, "Reference", prescription.reference || "N/A", width);
  addDocumentField(chunks, "Date", date.toLocaleString("en-KE"), width);

  chunks.push(text(line("-", width) + "\n"));

  chunks.push(command(ESC, 0x45, 0x01));
  chunks.push(text("PATIENT DETAILS\n"));
  chunks.push(command(ESC, 0x45, 0x00));

  addDocumentField(chunks, "Patient", prescription.patient || "N/A", width);

  const medicines =
    Array.isArray(prescription.medicines) && prescription.medicines.length
      ? prescription.medicines
      : [{
          medicineName:
            prescription.medicineName ||
            prescription.medicine?.name ||
            "N/A",
          dose: prescription.dose,
          frequency: prescription.frequency,
          duration: prescription.duration,
          quantity: prescription.quantity,
          instructions: prescription.instructions,
        }];

  chunks.push(text(line("-", width) + "\n"));
  chunks.push(command(ESC, 0x45, 0x01));
  chunks.push(text("PRESCRIBED MEDICINES\n"));
  chunks.push(command(ESC, 0x45, 0x00));

  medicines.forEach((medicine, index) => {
    const medicineName =
      medicine.medicineName ||
      medicine.medicine?.name ||
      "N/A";

    chunks.push(text("\n"));
    chunks.push(command(ESC, 0x45, 0x01));
    chunks.push(text(`${index + 1}. ${medicineName}\n`));
    chunks.push(command(ESC, 0x45, 0x00));

    if (medicine.dose) {
      addDocumentField(chunks, "Dose", medicine.dose, width);
    }

    if (medicine.frequency) {
      const meaning = frequencyMeanings[medicine.frequency];
      const frequencyLabel = meaning
        ? `${medicine.frequency} (${meaning})`
        : medicine.frequency;

      addDocumentField(chunks, "Frequency", frequencyLabel, width);
    }

    if (medicine.duration) {
      addDocumentField(chunks, "Duration", medicine.duration, width);
    }

    if (medicine.quantity !== undefined && medicine.quantity !== null && medicine.quantity !== "") {
      addDocumentField(chunks, "Quantity", String(medicine.quantity), width);
    }

    if (medicine.instructions) {
      addDocumentField(chunks, "Instructions", medicine.instructions, width);
    }

    if (index < medicines.length - 1) {
      chunks.push(text(line(".", width) + "\n"));
    }
  });

  if (prescription.notes) {
    chunks.push(text(line("-", width) + "\n"));
    chunks.push(command(ESC, 0x45, 0x01));
    chunks.push(text("GENERAL NOTES\n"));
    chunks.push(command(ESC, 0x45, 0x00));

    for (const part of wrap(prescription.notes, width)) {
      chunks.push(text(part + "\n"));
    }
  }

  chunks.push(text(line("-", width) + "\n"));

  addDocumentField(chunks, "Status", prescription.status || "Pending", width);

  if (prescription.verifiedAt) {
    addDocumentField(
      chunks,
      "Verified At",
      new Date(prescription.verifiedAt).toLocaleString("en-KE"),
      width
    );
  }

  return finishDocument(chunks);
}
