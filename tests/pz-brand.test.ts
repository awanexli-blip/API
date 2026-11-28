// Pazarama marka kapısı (K 28.11). npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { pzBrandGate } from "../worker/core/pz-brand.ts";

const exists = async (b: string) => ["sunman", "lego"].includes(b.toLowerCase());

test("gerçek marka + GTIN + listede var -> kendi markası", async () => {
  const r = await pzBrandGate({ brand: "Sunman", title: "Puzzle 100 parça", barcode: "8690000000005", verifiedNoBrand: false }, { exists });
  assert.ok(r.ok && r.path === "real" && r.brand === "Sunman");
});
test("marka Pazarama'da yoksa gönderilmez (markasız doğrulanmış olsa bile gerçek marka varsa)", async () => {
  const r = await pzBrandGate({ brand: "Bilinmez", title: "x", barcode: "8690000000005", verifiedNoBrand: true }, { exists });
  assert.equal(r.ok, false);
});
test("lisanslı marka elenir", async () => {
  const r = await pzBrandGate({ brand: "Lego", title: "Set", barcode: "8690000000005", verifiedNoBrand: false }, { exists });
  assert.equal(r.ok, false);
});
test("iç barkodlu gerçek marka elenir", async () => {
  const r = await pzBrandGate({ brand: "Sunman", title: "x", barcode: "AKYI12345", verifiedNoBrand: false }, { exists });
  assert.equal(r.ok, false);
});
test("lisanslı karakter puzzle elenir (Incredibles, Vampirina, Tomy)", async () => {
  for (const title of ["Incredibles 2 Frame Puzzle 24 Parça", "VP709 Vampirina 50 Parça Çocuk Puzzle", "Tomy Toomies Ördekler"]) {
    const r = await pzBrandGate({ brand: "Sunman", title, barcode: "8690000000005", verifiedNoBrand: false }, { exists });
    assert.equal(r.ok, false, title);
  }
});
test("yer tutucu: doğrulanmamış ret, doğrulanmış markasız yol", async () => {
  assert.equal((await pzBrandGate({ brand: "Eco Lounge", title: "x", verifiedNoBrand: false }, { exists })).ok, false);
  const r = await pzBrandGate({ brand: "NW NessiWorld", title: "x", verifiedNoBrand: true }, { exists });
  assert.ok(r.ok && r.path === "nobrand");
});
