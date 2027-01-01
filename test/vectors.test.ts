import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import * as sdk from "../src/index.ts";

const file = new URL("../docs/vectors.json", import.meta.url);
const v = JSON.parse(readFileSync(file, "utf8"));

test("keys and addresses match the core", () => {
  for (const k of v.keys) {
    assert.equal(new sdk.Wallet(k.seed).address, k.address);
    assert.equal(sdk.encodeAddress(sdk.decodeAddress(k.address)), k.address);
  }
  // The Quaco wallet reads this code: the key must survive it and belong to the address.
  const w = new sdk.Wallet(v.keys[0].seed), code = new URL(w.agentCode());
  assert.equal(code.protocol + code.pathname, `quaco-agent:${w.address}`);
  assert.deepEqual(new Uint8Array(Buffer.from(code.searchParams.get("key")!, "base64url")), w.publicKey);
  const a: string = v.keys[0].address;
  const typo = a.slice(0, -1) + (a.endsWith("q") ? "p" : "q");
  for (const bad of [typo, a.toUpperCase(), a.slice(1), "", a + "q"]) {
    assert.throws(() => sdk.decodeAddress(bad));
  }
});

test("ids match the core", () => {
  assert.equal(sdk.assetId(v.chain, v.assetId.issuer, v.assetId.sequence), v.assetId.id);
  assert.equal(sdk.holdingId(v.holdingId.asset, v.holdingId.owner), v.holdingId.id);
  assert.equal(sdk.mandateId(v.chain, v.mandateId.owner, v.mandateId.sequence), v.mandateId.id);
});

for (const o of v.operations) {
  test(`operation: ${o.name}`, () => {
    assert.equal(sdk.toHex(sdk.encodeBody(o.body)), o.bytes);
    assert.equal(sdk.operationId(o.body, v.chain), o.id);
    const message = (tag: string) => sdk.toHex(sdk.signingMessage(o.body, v.chain, tag));
    assert.equal(message(sdk.TAG_SEND), o.message);
    assert.equal(message(sdk.TAG_SPONSOR), o.sponsorMessage);
    const again = sdk.decodeBody(sdk.fromHex(o.bytes));
    assert.equal(sdk.toHex(sdk.encodeBody(again)), o.bytes);
    assert.equal(again.op.type, o.body.op.type);
    assert.equal(sdk.sizeOf(o.body, false), o.size);
    assert.equal(sdk.feeOf(o.body, false).toString(), o.fee);
  });
}

test("all signatures are placed and valid", () => {
  const [sender, recovery, , sponsor] = v.keys.map((k: any) => new sdk.Wallet(k.seed)) as sdk.Wallet[];
  const { body } = v.operations.find((o: any) => o.name === "sponsored and approved transfer");
  const signed = sender!.signOperation(body, v.chain, true);
  assert.throws(() => signed.encode(), /recovery key/);
  signed.approve(recovery!);
  assert.throws(() => signed.encode(), /sponsor/);
  assert.throws(() => signed.sponsor(recovery!), /another sponsor/);
  signed.sponsor(sponsor!);
  const bytes = signed.encode();
  assert.equal(bytes.length, sdk.sizeOf(body, true));
  const at = bytes.length - 3 * sdk.SIGNATURE_BYTES;
  const parts: [sdk.Wallet, string][] = [
    [sender!, sdk.TAG_SEND],
    [recovery!, sdk.TAG_APPROVE],
    [sponsor!, sdk.TAG_SPONSOR],
  ];
  parts.forEach(([w, tag], i) => {
    const s = bytes.slice(at + i * sdk.SIGNATURE_BYTES, at + (i + 1) * sdk.SIGNATURE_BYTES);
    assert.ok(ml_dsa65.verify(s, sdk.signingMessage(body, v.chain, tag), w.publicKey));
  });
  const copy = sdk.SignedOperation.fromJSON(JSON.parse(JSON.stringify(signed)));
  assert.deepEqual(copy.encode(), bytes);
});

test("mistakes are caught before signing", () => {
  const { body } = v.operations[5];
  const bad = (change: object) => assert.throws(() => sdk.encodeBody({ ...body, ...change }));
  bad({ sequence: -1 });
  bad({ sequence: 1.5 });
  bad({ sequence: 2 ** 60 });
  bad({ sequence: "1e3" });
  bad({ sequence: 1n << 64n });
  bad({ maxDeposit: undefined });
  bad({ op: { ...body.op, outputs: [] } });
  bad({ op: { ...body.op, asset: "ab" } });
  const create = { type: "create_asset", symbol: "DEMO", decimals: 2, cap: 1, initial: 1 };
  sdk.encodeBody({ ...body, op: create as sdk.Operation });
  bad({ op: { ...create, symbol: "Quaco" } });
  bad({ op: { ...create, symbol: "\u{410}1" } });
  bad({ op: { ...create, decimals: 10 } });
});

test("invalid bytes are not read", () => {
  for (const x of v.invalidBodies) assert.throws(() => sdk.decodeBody(sdk.fromHex(x.bytes)));
});

// The expected value comes from a separate program in Python, the example of docs/QPQRC-402.md.
test("the reference of an HTTP order matches the document", () => {
  const payTo = sdk.encodeAddress(new Uint8Array(32).fill(7));
  const extra = { paymentFlow: "upfront" as const, order: "order-1", expires: 1767225600 };
  const chain = "ab".repeat(32);
  const offer = { scheme: "exact" as const, network: sdk.networkId(chain), amount: "10000", asset: sdk.NATIVE, payTo, maxTimeoutSeconds: 120, extra };
  const body = new TextEncoder().encode('{"city":"Kyiv"}');
  const got = sdk.orderReference(chain, offer, "post", "https://shop.example/report?q=1", body);
  assert.equal(got, "0c2f65d0b7f3c4774c3ae508c106b04ecf73b2436f089eaf5145fd243b883139");
});
