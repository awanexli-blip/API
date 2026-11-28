// Barkod sahibi denetimi (worker/core/barcode-owner.ts)
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyBarcodeOwners } from "../worker/core/barcode-owner.ts";

const owner = new Map([["8690000000012", { sku: "AKB-1", source: "xml:akillibayi" }], ["8690000000029", { sku: "BZ-2-V", source: "xml:bezos" }]]);

test("yeni ürünün barkodu başka üründe: gönderilmez, neden yazılır", () => {
  const r = applyBarcodeOwners([{ row: 1, payload: { sku: "BZ-1", variants: [{ sku: "BZ-1", barcode: "8690000000012" }] } }], owner, new Set());
  assert.equal(r.keep.length, 0);
  assert.match(r.skipped[0].error, /akillibayi/);
});

test("var olan üründe çakışan barkod yükten çıkar, ürün kaydedilir", () => {
  const it = { row: 2, payload: { sku: "BZ-3", variants: [{ sku: "BZ-3-A", barcode: "8690000000012" }, { sku: "BZ-3-B", barcode: "8690000000036" }] } };
  const r = applyBarcodeOwners([it], owner, new Set(["BZ-3"]));
  assert.equal(r.keep.length, 1); assert.equal(r.dropped, 1);
  assert.equal("barcode" in it.payload.variants[0], false);
  assert.equal(it.payload.variants[1].barcode, "8690000000036");
});

test("barkodun sahibi ürünün kendi varyantı: dokunulmaz", () => {
  const r = applyBarcodeOwners([{ row: 3, payload: { sku: "BZ-2", variants: [{ sku: "BZ-2-V", barcode: "8690000000029" }] } }], owner, new Set());
  assert.equal(r.keep.length, 1); assert.equal(r.skipped.length, 0);
});

test("stok satırı (barkodsuz) ve sahipsiz barkod geçer", () => {
  const r = applyBarcodeOwners([{ row: 4, payload: { sku: "X", variants: [{ sku: "X" }] } }, { row: 5, payload: { sku: "Y", variants: [{ sku: "Y", barcode: "8690000000043" }] } }], owner, new Set());
  assert.equal(r.keep.length, 2);
});
